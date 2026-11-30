'use strict';

// One async SQL interface over SQLite (better-sqlite3, today) and PostgreSQL (pg, from
// migration phase 1). Repositories write ONE portable statement and both engines run it:
//
//   await db.get(sql, params)   first row or null      await db.all(sql, params)  rows
//   await db.run(sql, params)   { changes }            await db.tx(async t => …)  transaction
//
// Portable SQL rules (docs/MIGRATION-POSTGRES.md, phase 1):
//   - `?` placeholders (rewritten to $1, $2 … for PostgreSQL; never put `?` in a string literal);
//   - unqualified table names (PostgreSQL resolves them through search_path app, security, audit);
//   - booleans as bare conditions (`WHERE is_admin`, `WHERE NOT is_approved`) and as 1/0 PARAMETERS,
//     never as 0/1 literals; JSON lists as JSON text parameters;
//   - LOWER(x) = LOWER(?) instead of COLLATE NOCASE; RETURNING id instead of lastInsertRowid;
//   - ON CONFLICT … DO NOTHING / DO UPDATE SET x = excluded.x; db.greatest()/db.least() for MAX/MIN of two values.
//
// Rows come back in the SQLite shape on both engines, so callers do not care which one runs:
// booleans as 1/0, JSON columns as JSON text, timestamps as ISO strings, dates as 'YYYY-MM-DD',
// bigint ids and counts as numbers.

class SqliteExecutor {
  constructor(database) {
    this.kind = 'sqlite';
    this.database = database;
    this.lock = Promise.resolve();
    this.inTransaction = false;
  }

  // better-sqlite3 is synchronous: a statement never yields, but an async transaction
  // body does, between its statements. Other callers wait until it has finished, so they
  // can never run inside it.
  async ready() { await this.lock; }

  async get(sql, params = []) { await this.ready(); return this.getNow(sql, params); }
  async all(sql, params = []) { await this.ready(); return this.allNow(sql, params); }
  async run(sql, params = []) { await this.ready(); return this.runNow(sql, params); }
  async exec(sql) { await this.ready(); this.database.exec(sql); }

  getNow(sql, params) { return this.database.prepare(sql).get(...params) ?? null; }
  allNow(sql, params) { return this.database.prepare(sql).all(...params); }
  runNow(sql, params) {
    const statement = this.database.prepare(sql);
    if (statement.reader) return { changes: statement.all(...params).length };
    return { changes: statement.run(...params).changes };
  }

  async tx(body) {
    const previous = this.lock;
    let release;
    this.lock = new Promise(resolve => { release = resolve; });
    await previous;
    const handle = {
      kind: 'sqlite',
      get: async (sql, params = []) => this.getNow(sql, params),
      all: async (sql, params = []) => this.allNow(sql, params),
      run: async (sql, params = []) => this.runNow(sql, params),
      exec: async sql => { this.database.exec(sql); },
      // A helper that opens its own transaction joins this one instead of waiting for it.
      tx: async inner => inner(handle),
      greatest: this.greatest,
      least: this.least,
    };
    let begun = false;
    try {
      // Inside the try: if BEGIN itself fails (database busy), the lock is still released.
      this.database.exec('BEGIN IMMEDIATE');
      begun = true;
      const result = await body(handle);
      this.database.exec('COMMIT');
      return result;
    } catch (error) {
      // Only a transaction this call started is rolled back.
      if (begun && this.database.inTransaction) this.database.exec('ROLLBACK');
      throw error;
    } finally {
      release();
    }
  }

  greatest(a, b) { return `MAX(${a}, ${b})`; }
  least(a, b) { return `MIN(${a}, ${b})`; }

  async close() { await this.ready(); this.database.close(); }
}

// `?` -> `$n`, skipping string literals, quoted identifiers and comments.
function toPgPlaceholders(sql) {
  let out = '';
  let index = 0;
  for (let i = 0; i < sql.length; i += 1) {
    const char = sql[i];
    if (char === "'" || char === '"') {
      const end = sql.indexOf(char, i + 1);
      const stop = end === -1 ? sql.length : end + 1;
      out += sql.slice(i, stop);
      i = stop - 1;
    } else if (char === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i);
      const stop = end === -1 ? sql.length : end;
      out += sql.slice(i, stop);
      i = stop - 1;
    } else if (char === '?') {
      index += 1;
      out += `$${index}`;
    } else {
      out += char;
    }
  }
  return out;
}

function normalizeValue(value) {
  if (value === true) return 1;
  if (value === false) return 0;
  if (value instanceof Date) return value.toISOString();
  if (value !== null && typeof value === 'object' && !Buffer.isBuffer(value)) return JSON.stringify(value);
  return value;
}

function normalizeRow(row) {
  if (!row) return null;
  const out = {};
  for (const [key, value] of Object.entries(row)) out[key] = normalizeValue(value);
  return out;
}

// A JS boolean parameter is sent as 1/0 to SQLite; PostgreSQL accepts '1'/'0' for boolean.
function pgParams(params) {
  return params.map(value => (value === true ? 1 : value === false ? 0 : value));
}

class PgExecutor {
  constructor(queryable, { pool = queryable } = {}) {
    this.kind = 'postgres';
    this.queryable = queryable;
    this.pool = pool;
  }

  async query(sql, params) {
    return this.queryable.query(toPgPlaceholders(sql), pgParams(params));
  }

  async get(sql, params = []) { return normalizeRow((await this.query(sql, params)).rows[0]); }
  async all(sql, params = []) { return (await this.query(sql, params)).rows.map(normalizeRow); }
  async run(sql, params = []) { return { changes: (await this.query(sql, params)).rowCount ?? 0 }; }
  async exec(sql) { await this.queryable.query(sql); }

  async tx(body) {
    if (this.queryable !== this.pool) return body(this); // already inside a transaction
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await body(new PgExecutor(client, { pool: this.pool }));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  greatest(a, b) { return `GREATEST(${a}, ${b})`; }
  least(a, b) { return `LEAST(${a}, ${b})`; }

  async close() { if (this.queryable === this.pool) await this.pool.end(); }
}

function isUniqueViolation(error) {
  return error?.code === 'SQLITE_CONSTRAINT_UNIQUE' || error?.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || error?.code === '23505';
}

module.exports = { PgExecutor, SqliteExecutor, isUniqueViolation, normalizeRow, toPgPlaceholders };
