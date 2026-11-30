'use strict';

// Migration phase 2: the Google Sheets copies shared through PostgreSQL. The copies are
// built by the sync's own code (every layout: side-by-side, separate, raw grid), published,
// loaded back into another folder, and compared table by table with the original.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { SKIP_POSTGRES, createTestDatabase } = require('./helpers/postgres');
const { fitIdentifier } = require('../services/mirrorStore');

test('long sheet headers fit PostgreSQL names without colliding', () => {
  const used = new Set();
  const long = 'a'.repeat(80);
  const first = fitIdentifier(long, used);
  const second = fitIdentifier(`${long}b`, used);
  assert.ok(first.length <= 63 && second.length <= 63);
  assert.notEqual(first, second);
  assert.equal(fitIdentifier('vsl_id', used), 'vsl_id');
  assert.equal(fitIdentifier('vsl_id', used), 'vsl_id_2');
});

// Everything a reader could see in a copy, in order.
function dump(file) {
  const db = new Database(file, { readonly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(row => row.name);
    return Object.fromEntries(tables.map(name => [name, {
      columns: db.prepare(`PRAGMA table_info("${name}")`).all().map(column => `${column.name}:${column.type}`),
      rows: db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).raw().all(),
    }]));
  } finally {
    db.close();
  }
}

function sampleRows(width, rows, headerFor = index => `Header ${index + 1}`) {
  const header = Array.from({ length: width }, (_, index) => headerFor(index));
  const body = Array.from({ length: rows }, (_, row) => Array.from({ length: width }, (_, column) => {
    if ((row + column) % 7 === 0) return '';
    if (column % 5 === 0) return row * 10 + column;
    return `r${row}c${column} "quoted" ?`;
  }));
  return [header, ...body];
}

test('PostgreSQL: copies of every layout publish, load back identically, and version on change', { skip: SKIP_POSTGRES }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'erp-mirror-'));
  const syncDir = path.join(directory, 'sync');
  const followerDir = path.join(directory, 'follower');
  process.env.DATA_DATABASE_DIR = syncDir;
  const database = await createTestDatabase('mirror');
  t.after(async () => {
    await database.drop();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const { DATA_DATABASES } = require('../config/dataSources');
  const bulk = require('../services/bulkDataSync');
  const mirror = require('../services/mirrorStore');
  const x = database.executor;
  const pick = name => ({ ...DATA_DATABASES.find(definition => definition.name === name), sheetId: 'sheet-test', serviceAccountEmail: 'sa@test' });

  // DB1 side-by-side (with a header longer than 63 characters), DB6 separate, DB9 raw grid.
  const builds = {
    DB1: pick('DB1'),
    DB6: pick('DB6'),
    DB9: pick('DB9'),
  };
  const fetchedFor = (definition, rows) => Object.fromEntries(definition.sources.map((source, index) => [
    bulk._sourceKey(source),
    sampleRows(index === 0 ? 12 : 3, rows, column => (column === 2 ? `A very long contract header that keeps going well past sixty three characters ${column}` : `Col ${column}`)),
  ]));

  for (const [name, definition] of Object.entries(builds)) {
    bulk._writeDatabase(definition, fetchedFor(definition, 40), `hash-${name}-1`);
    const published = await mirror.publishDatabase(x, name, bulk.dbPath(name), { publishedBy: 'test-node' });
    assert.equal(published.version, 1);
  }

  for (const name of Object.keys(builds)) {
    const target = path.join(followerDir, `${name}.db`);
    assert.equal(await mirror.loadDatabase(x, name, target), 1);
    assert.deepEqual(dump(target), dump(bulk.dbPath(name)), `${name} loads back identically`);
  }
  assert.equal(await mirror.loadDatabase(x, 'DB99', path.join(followerDir, 'DB99.db')), null, 'an unpublished copy loads nothing');

  // A changed sheet: new version, the same tables replaced, readable by the read-only role.
  bulk._writeDatabase(builds.DB6, fetchedFor(builds.DB6, 5), 'hash-DB6-2');
  assert.equal((await mirror.publishDatabase(x, 'DB6', bulk.dbPath('DB6'))).version, 2);
  assert.equal(await mirror.loadDatabase(x, 'DB6', path.join(followerDir, 'DB6.db')), 2);
  assert.deepEqual(dump(path.join(followerDir, 'DB6.db')), dump(bulk.dbPath('DB6')));
  const versions = await mirror.snapshotVersions(x);
  assert.deepEqual(Object.fromEntries(versions), { DB1: 1, DB6: 2, DB9: 1 });
  const db6 = await x.get('SELECT source_hash, tables FROM mirror.snapshots WHERE database_name = ?', ['DB6']);
  assert.equal(db6.source_hash, 'hash-DB6-2');
  const db6Table = JSON.parse(db6.tables)[0].pg;
  assert.equal((await x.get(`SELECT COUNT(*) AS n FROM mirror."${db6Table}"`)).n, 5);
  assert.equal((await x.get(`SELECT has_table_privilege('astar_erp_read', 'mirror."${db6Table}"', 'SELECT') AS ok`)).ok, 1);

  // The syncing node's state reaches every node.
  await mirror.writeSyncState(x, { databases: { DB6: { ok: true, changed: true } }, lastSuccessAt: Date.parse('2026-11-30T08:00:00Z') });
  const state = await mirror.readSyncState(x);
  assert.deepEqual(state.databases, { DB6: { ok: true, changed: true } });
  assert.equal(state.lastSuccessAt, Date.parse('2026-11-30T08:00:00Z'));
});

test('PostgreSQL: exactly one node holds the sync lock, and it passes on when that node goes', { skip: SKIP_POSTGRES }, async t => {
  const database = await createTestDatabase('lock');
  t.after(() => database.drop());
  const { SyncLock } = require('../services/mirrorStore');
  const config = { connectionString: database.url };
  const nodeA = new SyncLock(config);
  const nodeB = new SyncLock(config);
  t.after(async () => { await nodeA.release(); await nodeB.release(); });
  assert.equal(await nodeA.tryAcquire(), true);
  assert.equal(await nodeB.tryAcquire(), false);
  assert.equal(await nodeA.tryAcquire(), true, 'the holder keeps it');
  await nodeA.release();
  assert.equal(await nodeB.tryAcquire(), true, 'the other node takes over');
  assert.equal(await nodeA.tryAcquire(), false);
});

test('PostgreSQL: a node with an empty folder fills it from the shared copies and follows new versions', { skip: SKIP_POSTGRES }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'erp-follower-'));
  const database = await createTestDatabase('follow');
  t.after(async () => {
    delete process.env.DATABASE_URL;
    require('../db/database').closeDb();
    await require('../db/pg/pool').closePool().catch(() => {});
    await database.drop();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const mirror = require('../services/mirrorStore');
  const bulk = require('../services/bulkDataSync');

  // Another node published DB8 (a small separate copy) from its own folder.
  const publisherFile = path.join(directory, 'publisher', 'DB8.db');
  fs.mkdirSync(path.dirname(publisherFile), { recursive: true });
  const db = new Database(publisherFile);
  db.exec(`
    CREATE TABLE _database_meta (database_name TEXT, layout TEXT, source_sheet_id TEXT, service_account_email TEXT,
      source_tab TEXT, source_range TEXT, row_count INTEGER, column_count INTEGER, source_hash TEXT, pulled_at TEXT);
    INSERT INTO _database_meta VALUES ('DB8', 'separate', 's', 'sa', 'ABV', 'A:C', 1, 3, 'h1', '2026-11-30T00:00:00.000Z');
    CREATE TABLE abv ("_sheet_row" TEXT, "vessel" TEXT, "abv" TEXT);
    CREATE TABLE _columns (table_name TEXT, ordinal INTEGER, sqlite_name TEXT, source_label TEXT);
    INSERT INTO _columns VALUES ('abv', 0, '_sheet_row', '_sheet_row'), ('abv', 1, 'vessel', 'Vessel'), ('abv', 2, 'abv', 'ABV');
    INSERT INTO abv VALUES ('2', 'MT Example', '1.5');
  `);
  db.close();
  await mirror.publishDatabase(database.executor, 'DB8', publisherFile, { publishedBy: 'node-a' });
  await mirror.writeSyncState(database.executor, { databases: { DB8: { ok: true, changed: true, error: '' } }, lastSuccessAt: Date.now() });

  // This node: empty folder, DATABASE_URL set.
  process.env.DATABASE_URL = database.url;
  const followerFile = bulk.dbPath('DB8');
  fs.rmSync(followerFile, { force: true });
  assert.deepEqual(await bulk.followPublishedCopies(), ['DB8']);
  assert.deepEqual(dump(followerFile), dump(publisherFile));
  assert.equal(bulk.databaseSyncStates().DB8.ok, true, 'the sync state comes along');
  assert.ok(bulk.bulkSyncStatus().lastSuccessAt > 0, '/api/ready sees the syncing node\'s last success');
  assert.deepEqual(await bulk.followPublishedCopies(), [], 'nothing new, nothing loaded');

  const update = new Database(publisherFile);
  update.exec("INSERT INTO abv VALUES ('3', 'MT Second', '2.0'); UPDATE _database_meta SET source_hash = 'h2'");
  update.close();
  await mirror.publishDatabase(database.executor, 'DB8', publisherFile, { publishedBy: 'node-a' });
  assert.deepEqual(await bulk.followPublishedCopies(), ['DB8']);
  assert.deepEqual(dump(followerFile), dump(publisherFile));
  fs.rmSync(followerFile, { force: true });
});
