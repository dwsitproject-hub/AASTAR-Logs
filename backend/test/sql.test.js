'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { SqliteExecutor, isUniqueViolation, normalizeRow, toPgPlaceholders } = require('../db/sql');
const { SKIP_POSTGRES, createTestDatabase } = require('./helpers/postgres');

test('? placeholders become $n, but never inside literals, quoted names or comments', () => {
  assert.equal(
    toPgPlaceholders("SELECT * FROM t WHERE a = ? AND b = '?' AND \"c?\" = ? -- why?\nAND d = ?"),
    "SELECT * FROM t WHERE a = $1 AND b = '?' AND \"c?\" = $2 -- why?\nAND d = $3",
  );
});

test('PostgreSQL rows take the SQLite shape', () => {
  assert.deepEqual(
    normalizeRow({ ok: true, no: false, list: ['a'], at: new Date('2026-11-30T01:02:03.004Z'), n: 5, s: 'x', nil: null }),
    { ok: 1, no: 0, list: '["a"]', at: '2026-11-30T01:02:03.004Z', n: 5, s: 'x', nil: null },
  );
});

function memory() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT UNIQUE)');
  return new SqliteExecutor(db);
}

test('SQLite: a failed transaction leaves nothing behind', async () => {
  const x = memory();
  await assert.rejects(x.tx(async t => {
    await t.run('INSERT INTO t (name) VALUES (?)', ['a']);
    throw new Error('boom');
  }), /boom/);
  assert.equal((await x.get('SELECT COUNT(*) AS n FROM t')).n, 0);
});

test('SQLite: other callers wait until a transaction has finished', async () => {
  const x = memory();
  const order = [];
  const tx = x.tx(async t => {
    await t.run('INSERT INTO t (name) VALUES (?)', ['in-tx']);
    await new Promise(resolve => setTimeout(resolve, 30));
    order.push('tx done');
  });
  const outside = x.get('SELECT COUNT(*) AS n FROM t').then(row => { order.push(`outside saw ${row.n}`); });
  await Promise.all([tx, outside]);
  assert.deepEqual(order, ['tx done', 'outside saw 1']);
});

test('SQLite: a nested transaction joins the outer one instead of waiting for it', async () => {
  const x = memory();
  await x.tx(async t => {
    await t.tx(async inner => inner.run('INSERT INTO t (name) VALUES (?)', ['nested']));
  });
  assert.equal((await x.get('SELECT name FROM t')).name, 'nested');
});

test('SQLite: a transaction that cannot begin still releases the lock', async () => {
  const x = memory();
  x.database.exec('BEGIN'); // someone else holds an open transaction on this handle
  await assert.rejects(x.tx(async () => {}), /within a transaction/);
  x.database.exec('ROLLBACK');
  assert.equal((await x.get('SELECT COUNT(*) AS n FROM t')).n, 0, 'later calls are not stuck');
});

test('SQLite: RETURNING ids and unique violations are reported the same way as PostgreSQL', async () => {
  const x = memory();
  assert.equal((await x.get('INSERT INTO t (name) VALUES (?) RETURNING id', ['a'])).id, 1);
  await assert.rejects(x.run('INSERT INTO t (name) VALUES (?)', ['a']), error => isUniqueViolation(error));
});

test('PostgreSQL: the same statements, booleans, JSON and unique violations', { skip: SKIP_POSTGRES }, async t => {
  const database = await createTestDatabase('sql');
  t.after(() => database.drop());
  const x = database.executor;
  const role = await x.get(`
    INSERT INTO roles (name, description, is_admin, is_system, permissions, tab_permissions, created_at, updated_at, updated_by)
    VALUES (?, '', ?, ?, ?, '[]', ?, ?, 'test') RETURNING id
  `, ['Desk', 0, 0, '["finance"]', '2026-11-30T00:00:00.000Z', '2026-11-30T00:00:00.000Z']);
  const row = await x.get('SELECT * FROM roles WHERE id = ? AND NOT is_admin', [role.id]);
  assert.equal(row.is_admin, 0);
  assert.equal(row.permissions, '["finance"]');
  assert.equal(row.created_at, '2026-11-30T00:00:00.000Z');
  assert.equal(typeof row.id, 'number');
  await assert.rejects(x.run("INSERT INTO roles (name, updated_by) VALUES ('desk', 'x')"), error => isUniqueViolation(error));
  await assert.rejects(x.tx(async inner => {
    await inner.run("INSERT INTO roles (name, updated_by) VALUES ('Rolled back', 'x')");
    throw new Error('boom');
  }), /boom/);
  assert.equal((await x.get("SELECT COUNT(*) AS n FROM roles WHERE name = 'Rolled back'")).n, 0);
});
