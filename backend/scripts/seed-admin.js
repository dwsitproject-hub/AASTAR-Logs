'use strict';

// Creates (or promotes) one approved administrator, for a fresh local or staging
// database where nobody can approve the first account through the UI.
//   npm run seed:admin -- someone@example.com [--username "Display Name"]
// Sign-in still goes through Google, the DWS Hub, or the local dev sign-in;
// an existing google_sub / hub_sub link on the account is left untouched.
require('dotenv').config();
const { closeDb, getAppDb, initDb } = require('../db/database');
const { closePool } = require('../db/pg/pool');
const { administratorRoleId } = require('../services/roles');

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// `x` is the app store (db/sql.js): erp.db, or PostgreSQL when DATABASE_URL is set.
async function seedAdmin(x, { email, username = '' }) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!EMAIL_PATTERN.test(normalizedEmail)) throw new Error('A valid email address is required');
  const name = String(username || '').trim().slice(0, 120) || normalizedEmail;

  return x.tx(async t => {
    const adminRoleId = await administratorRoleId(t);
    const existing = await t.get('SELECT * FROM users WHERE LOWER(email) = LOWER(?)', [normalizedEmail]);
    if (existing) {
      await t.run(`
        UPDATE users SET role_id = ?, is_admin = ?, is_approved = ?, permissions = '[]', tab_permissions = '[]',
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `, [adminRoleId, 1, 1, existing.id]);
      return { created: false, user: await t.get('SELECT * FROM users WHERE id = ?', [existing.id]) };
    }
    if (await t.get('SELECT 1 AS taken FROM users WHERE LOWER(username) = LOWER(?)', [name])) {
      throw new Error(`Username "${name}" is already taken; pass a different --username`);
    }
    const created = await t.get(`
      INSERT INTO users (
        username, email, role_id, is_admin, is_approved,
        permissions, tab_permissions, auth_version
      ) VALUES (?, ?, ?, ?, ?, '[]', '[]', 1)
      RETURNING id
    `, [name, normalizedEmail, adminRoleId, 1, 1]);
    return { created: true, user: await t.get('SELECT * FROM users WHERE id = ?', [created.id]) };
  });
}

function parseArgs(argv) {
  const args = { email: '', username: '' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--username') args.username = argv[++i] || '';
    else if (!args.email) args.email = argv[i];
  }
  return args;
}

if (require.main === module) {
  (async () => {
    const args = parseArgs(process.argv.slice(2));
    await initDb();
    const { created, user } = await seedAdmin(getAppDb(), args);
    console.log(`${created ? 'Created' : 'Updated'} administrator #${user.id} ${user.username} <${user.email}> (approved)`);
  })().catch(error => {
    console.error(`seed:admin failed: ${error.message}`);
    process.exitCode = 1;
  }).finally(async () => {
    closeDb();
    await closePool().catch(() => {});
  });
}

module.exports = { parseArgs, seedAdmin };
