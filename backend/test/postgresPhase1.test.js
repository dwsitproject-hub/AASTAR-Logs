'use strict';

// Migration phase 1 end to end, on a real PostgreSQL (TEST_DATABASE_URL): the app fills
// the three SQLite files, scripts/migrate-sqlite-to-postgres.js copies and verifies them,
// then the same app code runs on PostgreSQL (DATABASE_URL) - start-up, sign-in check,
// roles, users route, Hub account linking, Sheets Config, IP security, activity log.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SKIP_POSTGRES, createTestDatabase } = require('./helpers/postgres');

test('phase 1: copy SQLite to PostgreSQL, verify it, and run the app on PostgreSQL', { skip: SKIP_POSTGRES }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'erp-phase1-'));
  process.env.DB_PATH = path.join(directory, 'erp.db');
  process.env.LOGIN_SECURITY_DB_PATH = path.join(directory, 'login_security.db');
  process.env.USER_ACTIVITY_DB_PATH = path.join(directory, 'user_activity.db');
  process.env.DATA_DATABASE_DIR = path.join(directory, 'databases');
  process.env.MATTHEW_EMAIL = 'boss@kpn-corp.com';
  delete process.env.DATABASE_URL;

  const database = await createTestDatabase('phase1');
  let server = null;
  t.after(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    }
    delete process.env.DATABASE_URL;
    require('../db/database').closeDb();
    await require('../db/pg/pool').closePool().catch(() => {});
    await database.drop();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const jwt = require('jsonwebtoken');
  const { jwtSecret } = require('../config/config');
  const db = require('../db/database');
  const roles = require('../services/roles');
  const { seedAdmin } = require('../scripts/seed-admin');
  const { LoginSecurityStore } = require('../services/loginSecurity');
  const { UserActivityStore } = require('../services/userActivity');
  const sources = require('../services/spreadsheetSources');
  const { run } = require('../scripts/migrate-sqlite-to-postgres');

  // ---- 1. The app on SQLite, as production runs today.
  await db.initDb();
  const sqlite = db.getAppDb();
  assert.equal(sqlite.kind, 'sqlite');
  await sources.initSpreadsheetSources(sqlite);
  const { user: boss } = await seedAdmin(sqlite, { email: 'boss@kpn-corp.com', username: 'Boss' });
  const desk = await roles.createRole(sqlite, { name: 'Logistics desk', tab_permissions: ['/logistics/vessel-status'] }, 'boss@kpn-corp.com');
  await sqlite.run(`
    INSERT INTO users (username, email, hub_sub, role_id, is_admin, is_approved, permissions, tab_permissions, auth_version)
    VALUES ('Ann', 'ann@kpn-corp.com', 'hub-ann', ?, 0, 1, '[]', '["/logistics/vessel-status"]', 3)
  `, [desk.id]);
  await sqlite.run("INSERT INTO users (username, email, is_admin, is_approved, permissions, tab_permissions) VALUES ('Pending', 'new@kpn-corp.com', 0, 0, '[]', '[]')");
  const fakeGoogle = { availableServiceAccounts: () => ['erp@x.iam.gserviceaccount.com'], inspectSpreadsheet: async () => ({ title: 'x', tabs: [] }) };
  await sources.updateSpreadsheetSource(sqlite, 'SHIPMENT_DETAILS', { enabled: false }, 'boss@kpn-corp.com', fakeGoogle);

  const security = new LoginSecurityStore({ failureLimit: 4 });
  for (let attempt = 0; attempt < 4; attempt += 1) await security.recordFailure('203.0.113.50', 'attacker');
  await security.allowlist('198.51.100.7', 'Office', 'Boss');
  security.close();

  const activity = new UserActivityStore({ geoLookup: () => null });
  activity.recordActivity({ user: { id: boss.id, username: 'Boss', jti: 's1' }, ip: '198.51.100.7', userAgent: 'x', path: '/api/users', login: true, at: new Date('2026-11-20T01:00:00.000Z') });
  await activity.recordAuthenticationEvent({ userId: boss.id, username: 'Boss', authMethod: 'dws-hub', result: 'success', credentialSupplied: true, credentialLength: 12, ip: '198.51.100.7', at: new Date('2026-11-20T01:00:00.000Z') });
  await activity.recordFailedLogin({ username: 'attacker', ip: 'Unknown', at: new Date('2026-11-20T02:00:00.000Z') });
  await activity.recordSessionCookieEvent({ user: { id: boss.id, username: 'Boss' }, token: 't', eventType: 'rejected', expiresAt: '', ip: '198.51.100.7', at: new Date('2026-11-20T03:00:00.000Z') });
  await activity.recordUserAction({ user: { id: boss.id, username: 'Boss' }, ip: '198.51.100.7', method: 'PUT', path: '/api/roles/2', statusCode: 200, durationMs: 5, changedFields: 'name, tab_permissions', at: new Date('2026-11-20T04:00:00.000Z') });
  await activity.flush();
  activity.close();
  db.closeDb();

  // ---- 2. The copy: dry run leaves PostgreSQL empty; the real run commits; a second run refuses.
  const env = { MIGRATION_DATABASE_URL: database.url };
  const quiet = () => {};
  const dry = await run({ from: directory, dryRun: true }, env, quiet);
  assert.equal(dry.allMatch, true, JSON.stringify(dry.report.filter(row => !row.match)));
  assert.equal((await database.executor.get('SELECT COUNT(*) AS n FROM users')).n, 0, 'a dry run keeps nothing');

  const copied = await run({ from: directory }, env, quiet);
  assert.equal(copied.allMatch, true, JSON.stringify(copied.report.filter(row => !row.match)));
  const counts = Object.fromEntries(copied.report.map(row => [row.table, row.target]));
  assert.equal(counts['app.users'], 3);
  assert.equal(counts['app.roles'], 2);
  assert.equal(counts['security.login_ip_security'], 1);
  assert.equal(counts['audit.authentication_events'], 1);
  assert.equal(counts['audit.failed_login_attempts'], 1);
  await assert.rejects(run({ from: directory }, env, quiet), /already hold rows/);
  assert.equal((await run({ from: directory, verifyOnly: true }, env, quiet)).allMatch, true);

  // ---- 3. The same app code on PostgreSQL.
  process.env.DATABASE_URL = database.url;
  await db.initDb();
  const pg = db.getAppDb();
  assert.equal(pg.kind, 'postgres');

  // New rows get fresh ids after the copied ones (sequences were reset).
  const extra = await roles.createRole(pg, { name: 'Finance', permissions: ['finance'] }, 'boss@kpn-corp.com');
  assert.ok(extra.id > desk.id);

  // Sign-in check with a session issued before the cut-over.
  const { verifySessionToken } = require('../services/sessionAuth');
  const ann = await pg.get("SELECT id, auth_version FROM users WHERE email = 'ann@kpn-corp.com'");
  const annToken = jwt.sign({ id: ann.id, auth_version: 3, jti: 'a', csrf: 'c' }, jwtSecret, { expiresIn: '5m' });
  const verified = await verifySessionToken(annToken);
  assert.deepEqual(verified.user.tab_permissions, ['/logistics/vessel-status']);
  assert.equal(verified.user.is_admin, false);

  // A role edit reaches its members, in one transaction.
  await roles.updateRole(pg, desk.id, { name: 'Logistics desk', tab_permissions: ['/logistics/vessel-status', '/logistics/vessel-update'] }, 'boss@kpn-corp.com');
  assert.deepEqual(JSON.parse((await pg.get('SELECT tab_permissions FROM users WHERE id = ?', [ann.id])).tab_permissions),
    ['/logistics/vessel-status', '/logistics/vessel-update']);

  // Hub linking: existing email links, a clashing subject is a review case, a new person is pending.
  const { provisionHubUser } = require('../services/hubSso');
  assert.equal((await provisionHubUser(pg, { subject: 'hub-boss', email: 'BOSS@kpn-corp.com' })).user.id, boss.id);
  assert.equal((await provisionHubUser(pg, { subject: 'hub-other', email: 'ann@kpn-corp.com' })).conflict, true);
  const fresh = await provisionHubUser(pg, { subject: 'hub-zed', email: 'zed@kpn-corp.com' });
  assert.equal(fresh.created, true);
  assert.equal(fresh.user.is_approved, 0);

  // The users route through the real middleware, signed in as the administrator.
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/users', require('../routes/users'));
  app.use((error, req, res, _next) => res.status(500).json({ error: error.message }));
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const bossRow = await pg.get('SELECT id, auth_version FROM users WHERE id = ?', [boss.id]);
  const bossToken = jwt.sign({ id: boss.id, auth_version: bossRow.auth_version, jti: 'b', csrf: 'c' }, jwtSecret, { expiresIn: '5m' });
  const call = (method, url, body) => fetch(`http://127.0.0.1:${server.address().port}${url}`, {
    method,
    headers: { authorization: `Bearer ${bossToken}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const listed = await (await call('GET', '/users')).json();
  assert.deepEqual(listed.map(user => user.email).sort(), ['ann@kpn-corp.com', 'boss@kpn-corp.com', 'new@kpn-corp.com', 'zed@kpn-corp.com']);
  assert.equal(listed.find(user => user.email === 'boss@kpn-corp.com').is_recovery, true);
  assert.equal((await call('POST', '/users', { email: 'Cat@kpn-corp.com', role_id: extra.id, is_approved: true })).status, 201);
  assert.equal((await call('POST', '/users', { email: 'cat@kpn-corp.com', role_id: extra.id, is_approved: true })).status, 409);
  const pending = listed.find(user => user.email === 'new@kpn-corp.com');
  assert.equal((await call('PUT', `/users/${pending.id}`, { email: 'new@kpn-corp.com', role_id: desk.id, is_approved: true })).status, 200);
  assert.equal((await call('DELETE', `/users/${boss.id}`)).status, 400, 'nobody deletes their own account');

  // Sheets Config history and settings came across, and changes keep working.
  const listedSources = await sources.listSpreadsheetSources(pg);
  const shipment = listedSources.spreadsheets.find(sheet => sheet.key === 'SHIPMENT_DETAILS');
  assert.equal(shipment.enabled, false);
  assert.ok(shipment.changes.length >= 1);
  await sources.updateSpreadsheetSource(pg, 'SHIPMENT_DETAILS', { enabled: false }, 'boss@kpn-corp.com', fakeGoogle);

  // IP security and the activity log continue where SQLite stopped.
  const pgSecurity = new LoginSecurityStore({ executor: pg, failureLimit: 4 });
  assert.equal((await pgSecurity.status('203.0.113.50')).isBlocked, true);
  assert.equal((await pgSecurity.status('198.51.100.7')).isAllowlisted, true);
  const pgActivity = new UserActivityStore({ executor: pg, geoLookup: () => null });
  const summary = await pgActivity.summary('2026-11-20');
  assert.equal(summary.rows.length, 1);
  assert.equal(summary.authEvents.length, 1);
  assert.equal(summary.authEvents[0].credential_supplied, 1);
  assert.equal(Object.hasOwn(summary.authEvents[0], 'credential_length'), false, 'credential fingerprints stay out of PostgreSQL');
  assert.equal(summary.failedLogins[0].ip_address, 'Unknown');
  assert.equal(summary.userActions[0].changed_fields, 'name, tab_permissions');

  // Start-up again: the recovery checks are idempotent on PostgreSQL.
  await db.initDb();
  assert.equal((await pg.get('SELECT COUNT(*) AS n FROM roles WHERE is_system')).n, 1);
});
