'use strict';

// Migration phase 2 (docs/MIGRATION-POSTGRES.md): the Google Sheets copies in PostgreSQL.
//
//   syncing node:  Google Sheets -> local copy DBn.db (bulkDataSync, unchanged) -> publishDatabase()
//   every node:    mirror.snapshots version changed -> loadDatabase() -> local copy DBn.db
//
// The pages keep reading the local SQLite copies, so their code does not change; the copies
// are a cache that every node rebuilds from PostgreSQL, never from Google. Only the holder
// of the sync lock (one PostgreSQL advisory lock) reads Google, so two nodes never double
// the Sheets API reads, and all nodes serve the same version.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { Client } = require('pg');

// Any constant works; this one is only for the Sheets sync (the migration runner uses another).
const SYNC_LOCK_KEY = 726473112;
const PG_IDENTIFIER_MAX = 63;
const SKIPPED_TABLES = new Set(['_columns', '_database_meta']);
const META_COLUMNS = [
  'database_name', 'layout', 'source_sheet_id', 'service_account_email', 'source_tab',
  'source_range', 'row_count', 'column_count', 'source_hash', 'pulled_at',
];

// PostgreSQL names are at most 63 bytes; a longer sheet header keeps a readable start plus a hash.
function fitIdentifier(name, used) {
  let candidate = name.length <= PG_IDENTIFIER_MAX
    ? name
    : `${name.slice(0, PG_IDENTIFIER_MAX - 9)}_${crypto.createHash('sha1').update(name).digest('hex').slice(0, 8)}`;
  let suffix = 2;
  while (used.has(candidate)) {
    const tail = `_${suffix++}`;
    candidate = `${candidate.slice(0, PG_IDENTIFIER_MAX - tail.length)}${tail}`;
  }
  used.add(candidate);
  return candidate;
}

function quote(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

// Everything the copy holds, read from the local SQLite file the sync just built.
function readLocalCopy(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const hasColumns = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_columns'").get());
    const columnRows = hasColumns ? db.prepare('SELECT table_name, ordinal, sqlite_name, source_label FROM _columns ORDER BY rowid').all() : [];
    const meta = db.prepare(`SELECT ${META_COLUMNS.join(', ')} FROM _database_meta ORDER BY rowid`).all();
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY rowid").all()
      .map(row => row.name)
      .filter(name => !SKIPPED_TABLES.has(name))
      .map(name => ({
        name,
        columns: db.prepare(`PRAGMA table_info(${quote(name)})`).all().map(column => column.name),
        rows: db.prepare(`SELECT * FROM ${quote(name)} ORDER BY rowid`).raw().all(),
        columnRows: columnRows.filter(row => row.table_name === name),
      }));
    return { meta, tables, hasColumns };
  } finally {
    db.close();
  }
}

// Publishes one local copy (syncing node only). One transaction: the copy's tables are
// replaced and its version moves on together, so a loading node sees all or nothing.
async function publishDatabase(x, databaseName, file, { publishedBy = os.hostname() } = {}) {
  const copy = readLocalCopy(file);
  const sourceHash = copy.meta[0]?.source_hash || '';
  const usedTables = new Set();
  const described = copy.tables.map(table => {
    const usedColumns = new Set(['_mirror_ordinal']);
    return {
      sqlite: table.name,
      pg: fitIdentifier(`${databaseName.toLowerCase()}__${table.name}`, usedTables),
      columns: table.columns.map(name => ({ sqlite: name, pg: fitIdentifier(name, usedColumns) })),
      columnRows: table.columnRows,
      hasColumns: copy.hasColumns,
    };
  });

  return x.tx(async t => {
    const previous = await t.get('SELECT version, tables FROM mirror.snapshots WHERE database_name = ? FOR UPDATE', [databaseName]);
    const readRole = await t.get("SELECT 1 AS present FROM pg_roles WHERE rolname = 'astar_erp_read'");
    let rowCount = 0;
    for (const [index, table] of described.entries()) {
      const source = copy.tables[index];
      const target = `mirror.${quote(table.pg)}`;
      await t.exec(`DROP TABLE IF EXISTS ${target}`);
      await t.exec(`CREATE TABLE ${target} (_mirror_ordinal integer NOT NULL, ${table.columns.map(column => `${quote(column.pg)} text`).join(', ')})`);
      if (readRole) await t.exec(`GRANT SELECT ON ${target} TO astar_erp_read`);
      const width = table.columns.length + 1;
      const batch = Math.max(1, Math.floor(60000 / width));
      const columnList = ['_mirror_ordinal', ...table.columns.map(column => column.pg)].map(quote).join(', ');
      for (let start = 0; start < source.rows.length; start += batch) {
        const slice = source.rows.slice(start, start + batch);
        const values = [];
        const tuples = slice.map((row, offset) => {
          values.push(start + offset, ...row.map(value => (value === null || value === undefined ? null : String(value))));
          return `(${new Array(width).fill('?').join(', ')})`;
        });
        await t.run(`INSERT INTO ${target} (${columnList}) VALUES ${tuples.join(', ')}`, values);
      }
      rowCount += source.rows.length;
    }
    // Tables of the previous version that this one no longer has.
    const current = new Set(described.map(table => table.pg));
    for (const old of JSON.parse(previous?.tables || '[]')) {
      if (!current.has(old.pg)) await t.exec(`DROP TABLE IF EXISTS mirror.${quote(old.pg)}`);
    }
    const version = Number(previous?.version || 0) + 1;
    await t.run(`
      INSERT INTO mirror.snapshots (database_name, version, source_hash, tables, meta, published_at, published_by)
      VALUES (?, ?, ?, ?, ?, now(), ?)
      ON CONFLICT (database_name) DO UPDATE SET
        version = excluded.version, source_hash = excluded.source_hash, tables = excluded.tables,
        meta = excluded.meta, published_at = excluded.published_at, published_by = excluded.published_by
    `, [databaseName, version, sourceHash, JSON.stringify(described), JSON.stringify(copy.meta), publishedBy]);
    return { databaseName, version, tables: described.length, rows: rowCount };
  });
}

async function snapshotVersions(x) {
  const rows = await x.all('SELECT database_name, version FROM mirror.snapshots');
  return new Map(rows.map(row => [row.database_name, Number(row.version)]));
}

// Rebuilds one local copy from PostgreSQL, byte-for-byte the tables the sync would have
// built, and swaps it in (the readers notice the new file). Returns the loaded version.
async function loadDatabase(x, databaseName, file) {
  const loaded = await x.tx(async t => {
    // One consistent view of the snapshot row and its tables.
    await t.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    const snapshot = await t.get('SELECT version, tables, meta FROM mirror.snapshots WHERE database_name = ?', [databaseName]);
    if (!snapshot) return null;
    const tables = JSON.parse(snapshot.tables);
    for (const table of tables) {
      const columns = ['_mirror_ordinal', ...table.columns.map(column => column.pg)].map(quote).join(', ');
      table.rows = await t.all(`SELECT ${columns} FROM mirror.${quote(table.pg)} ORDER BY _mirror_ordinal`);
    }
    return { version: Number(snapshot.version), tables, meta: JSON.parse(snapshot.meta) };
  });
  if (!loaded) return null;

  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.load-${process.pid}`;
  for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(`${temp}${suffix}`, { force: true });
  const db = new Database(temp);
  try {
    db.pragma('journal_mode = DELETE');
    db.transaction(() => {
      db.exec(`CREATE TABLE _database_meta (
    database_name TEXT, layout TEXT, source_sheet_id TEXT, service_account_email TEXT,
    source_tab TEXT, source_range TEXT, row_count INTEGER, column_count INTEGER,
    source_hash TEXT, pulled_at TEXT
  )`);
      const insertMeta = db.prepare(`INSERT INTO _database_meta VALUES (${META_COLUMNS.map(() => '?').join(', ')})`);
      for (const row of loaded.meta) insertMeta.run(META_COLUMNS.map(column => row[column] ?? null));
      let insertColumn = null;
      for (const table of loaded.tables) {
        db.exec(`CREATE TABLE ${quote(table.sqlite)} (${table.columns.map(column => `${quote(column.sqlite)} TEXT`).join(', ')})`);
        if (table.hasColumns && !insertColumn) {
          db.exec('CREATE TABLE IF NOT EXISTS _columns (table_name TEXT, ordinal INTEGER, sqlite_name TEXT, source_label TEXT)');
          insertColumn = db.prepare('INSERT INTO _columns (table_name, ordinal, sqlite_name, source_label) VALUES (?, ?, ?, ?)');
        }
        for (const row of table.columnRows || []) insertColumn?.run(row.table_name, row.ordinal, row.sqlite_name, row.source_label);
        const insert = db.prepare(`INSERT INTO ${quote(table.sqlite)} VALUES (${table.columns.map(() => '?').join(', ')})`);
        for (const row of table.rows) insert.run(table.columns.map(column => row[column.pg] ?? null));
      }
    })();
  } finally {
    db.close();
  }
  if (process.platform === 'win32' && fs.existsSync(file)) fs.rmSync(file, { force: true });
  fs.renameSync(temp, file);
  for (const suffix of ['-wal', '-shm']) fs.rmSync(`${file}${suffix}`, { force: true });
  return loaded.version;
}

async function writeSyncState(x, { databases, lastSuccessAt, updatedBy = os.hostname() }) {
  await x.run(`
    UPDATE mirror.sync_state
    SET databases = ?, last_success_at = COALESCE(?, last_success_at), updated_at = now(), updated_by = ?
    WHERE id = 1
  `, [JSON.stringify(databases || {}), lastSuccessAt ? new Date(lastSuccessAt).toISOString() : null, updatedBy]);
}

async function readSyncState(x) {
  const row = await x.get('SELECT databases, last_success_at, write_seq, synced_write_seq FROM mirror.sync_state WHERE id = 1');
  if (!row) return null;
  return {
    databases: JSON.parse(row.databases || '{}'),
    lastSuccessAt: row.last_success_at ? Date.parse(row.last_success_at) : 0,
    writeSeq: Number(row.write_seq || 0),
    syncedWriteSeq: Number(row.synced_write_seq || 0),
  };
}

// ---- Order of Google Sheets writes across nodes (migration 0006, HA-READINESS §3 A, F) ----

const SYNC_CHANNEL = 'astar_erp_sync';

// +1 before a sheet write on any node; returns the new number.
async function nextWriteSeq(x) {
  return Number((await x.get('UPDATE mirror.sync_state SET write_seq = write_seq + 1 WHERE id = 1 RETURNING write_seq')).write_seq);
}

async function readWriteOrder(x) {
  const row = await x.get('SELECT write_seq, synced_write_seq FROM mirror.sync_state WHERE id = 1');
  return { writeSeq: Number(row?.write_seq || 0), syncedWriteSeq: Number(row?.synced_write_seq || 0) };
}

// The syncing node's copies include every write up to `seq` (never moves backwards).
async function markSynced(x, seq) {
  await x.run('UPDATE mirror.sync_state SET synced_write_seq = GREATEST(synced_write_seq, ?) WHERE id = 1', [seq]);
}

// Asks the syncing node to sync now instead of at its next 15 s turn.
async function requestSync(x) {
  await x.run('UPDATE mirror.sync_state SET sync_requested_at = now() WHERE id = 1');
  await x.run(`SELECT pg_notify('${SYNC_CHANNEL}', '')`);
}

// The sync lock: a session advisory lock on a connection of its own. Whoever holds it is
// the syncing node; if that connection drops, the lock is released and another node takes over.
class SyncLock {
  constructor(clientConfig, { key = SYNC_LOCK_KEY } = {}) {
    this.clientConfig = clientConfig;
    this.key = key;
    this.client = null;
    this.held = false;
    this.listeners = new Map();
  }

  // PostgreSQL notifications on the same connection (every node keeps one, holder or not).
  onNotify(channel, handler) {
    this.listeners.set(channel, handler);
    if (this.client) this.client.query(`LISTEN ${channel}`).catch(() => {});
  }

  async tryAcquire() {
    if (this.held) return true;
    try {
      if (!this.client) {
        const client = new Client(this.clientConfig);
        client.on('error', () => this.lose());
        client.on('end', () => this.lose());
        client.on('notification', message => {
          const handler = this.listeners.get(message.channel);
          if (handler) {
            try { handler(message.payload); } catch (error) { console.error(`Notification ${message.channel} failed:`, error.message); }
          }
        });
        await client.connect();
        this.client = client;
        for (const channel of this.listeners.keys()) await client.query(`LISTEN ${channel}`);
      }
      const row = (await this.client.query('SELECT pg_try_advisory_lock($1) AS held', [this.key])).rows[0];
      this.held = Boolean(row?.held);
    } catch {
      this.lose();
    }
    return this.held;
  }

  lose() {
    this.held = false;
    const client = this.client;
    this.client = null;
    client?.end().catch(() => {});
  }

  async release() {
    if (this.client && this.held) await this.client.query('SELECT pg_advisory_unlock($1)', [this.key]).catch(() => {});
    this.lose();
  }
}

module.exports = {
  SYNC_CHANNEL,
  SYNC_LOCK_KEY,
  SyncLock,
  fitIdentifier,
  loadDatabase,
  markSynced,
  nextWriteSeq,
  publishDatabase,
  readSyncState,
  readWriteOrder,
  requestSync,
  snapshotVersions,
  writeSyncState,
};
