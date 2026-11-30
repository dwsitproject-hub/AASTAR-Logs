'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { LoginSecurityStore } = require('../services/loginSecurity');
const { SKIP_POSTGRES, createTestDatabase } = require('./helpers/postgres');

// Every scenario runs on SQLite (login_security.db) and, with TEST_DATABASE_URL, on PostgreSQL.
const engines = [
  {
    name: 'SQLite',
    skip: false,
    async open(t) {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'erp-login-security-'));
      const options = {
        databasePath: path.join(directory, 'security.db'),
        activityDatabasePath: path.join(directory, 'missing-activity.db'),
        failureLimit: 4,
      };
      const store = new LoginSecurityStore(options);
      t.after(() => {
        store.close();
        fs.rmSync(directory, { recursive: true, force: true });
      });
      return { store, reopen: () => { store.close(); return store; } };
    },
  },
  {
    name: 'PostgreSQL',
    skip: SKIP_POSTGRES,
    async open(t) {
      const database = await createTestDatabase('security');
      t.after(() => database.drop());
      const store = new LoginSecurityStore({ executor: database.executor, failureLimit: 4 });
      return { store, reopen: () => new LoginSecurityStore({ executor: database.executor, failureLimit: 4 }) };
    },
  },
];

for (const engine of engines) {
  test(`${engine.name}: an IP is persistently blocked on its fourth failed login`, { skip: engine.skip }, async t => {
    const { store } = await engine.open(t);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const status = await store.recordFailure('203.0.113.18', 'Admin');
      assert.equal(status.failedAttempts, attempt);
      assert.equal(status.isBlocked, false);
    }
    const blocked = await store.recordFailure('203.0.113.18', 'Admin');
    assert.equal(blocked.failedAttempts, 4);
    assert.equal(blocked.isBlocked, true);

    await store.recordSuccess('203.0.113.18');
    assert.equal((await store.status('203.0.113.18')).isBlocked, true);
    assert.equal((await store.listBlocked()).length, 1);
  });

  test(`${engine.name}: unlocking clears the block and starts a fresh failure count`, { skip: engine.skip }, async t => {
    const { store } = await engine.open(t);
    for (let attempt = 0; attempt < 4; attempt += 1) await store.recordFailure('198.51.100.9', 'test');
    assert.equal(await store.unlock('198.51.100.9', 'Matthew'), true);
    assert.equal((await store.status('198.51.100.9')).isBlocked, false);
    assert.equal((await store.status('198.51.100.9')).failedAttempts, 0);
    assert.equal((await store.recordFailure('198.51.100.9', 'test')).failedAttempts, 1);
  });

  test(`${engine.name}: whitelisted IPs remain unblocked and persist across store reopen`, { skip: engine.skip }, async t => {
    const { store, reopen } = await engine.open(t);
    const ip = '203.0.113.77';
    const entry = await store.allowlist(ip, 'Singapore office', 'Matthew');
    assert.equal(entry.ip_address, ip);
    assert.equal(entry.label, 'Singapore office');

    for (let attempt = 0; attempt < 10; attempt += 1) {
      const status = await store.recordFailure(ip, 'dummy');
      assert.equal(status.isAllowlisted, true);
      assert.equal(status.isBlocked, false);
      assert.equal(status.failedAttempts, 0);
    }

    const reopened = reopen();
    assert.equal((await reopened.status(ip)).isAllowlisted, true);
    assert.equal((await reopened.listAllowlisted()).length, 1);
  });

  test(`${engine.name}: whitelisting clears an existing block and removal restores lockout counting`, { skip: engine.skip }, async t => {
    const { store } = await engine.open(t);
    const ip = '198.51.100.28';
    for (let attempt = 0; attempt < 4; attempt += 1) await store.recordFailure(ip, 'dummy');
    assert.equal((await store.status(ip)).isBlocked, true);

    await store.allowlist(ip, '', 'Matthew');
    assert.equal((await store.status(ip)).isBlocked, false);
    assert.equal((await store.listBlocked()).length, 0);
    assert.equal(await store.removeAllowlist(ip), true);
    assert.equal((await store.recordFailure(ip, 'dummy')).failedAttempts, 1);
  });

  test(`${engine.name}: a value that is not an IP address is never tracked`, { skip: engine.skip }, async t => {
    const { store } = await engine.open(t);
    const status = await store.recordFailure('not-an-ip, 10.0.0.1', 'dummy');
    assert.equal(status.ipAddress, 'Unknown');
    assert.equal(status.isBlocked, false);
    assert.equal((await store.listBlocked()).length, 0);
  });
}

test('historical IPs with at least four failures are imported once (SQLite)', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'erp-login-history-'));
  const activityPath = path.join(directory, 'activity.db');
  const activityDb = new Database(activityPath);
  activityDb.exec(`
    CREATE TABLE failed_login_attempts (
      occurred_at TEXT NOT NULL,
      username TEXT,
      ip_address TEXT NOT NULL
    );
  `);
  const insert = activityDb.prepare('INSERT INTO failed_login_attempts VALUES (?, ?, ?)');
  for (let attempt = 0; attempt < 5; attempt += 1) {
    insert.run(`2026-08-28T00:0${attempt}:00.000Z`, 'Admin', '192.0.2.44');
  }
  activityDb.close();

  const store = new LoginSecurityStore({
    databasePath: path.join(directory, 'security.db'),
    activityDatabasePath: activityPath,
    failureLimit: 4,
  });
  t.after(() => {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  assert.equal((await store.status('192.0.2.44')).isBlocked, true);
  assert.equal((await store.status('192.0.2.44')).failedAttempts, 5);
  await store.unlock('192.0.2.44', 'Matthew');
  store.close();
  assert.equal((await store.status('192.0.2.44')).isBlocked, false);
});
