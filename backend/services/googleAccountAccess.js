'use strict';

const { isUniqueViolation } = require('../db/sql');

// Accepts the stored JSON text or an already-parsed list. /auth/me passes the
// session user (whose lists verifySessionToken has already parsed) through
// publicUser; JSON.parse on a list throws, which used to drop every page of a
// non-administrator on each page load.
function parseJsonList(value) {
  if (Array.isArray(value)) return value.filter(item => typeof item === 'string');
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function isAllowedGoogleIdentity(payload, allowedDomain) {
  const domain = String(allowedDomain || '').trim().toLowerCase();
  const email = String(payload?.email || '').trim().toLowerCase();
  const hostedDomain = String(payload?.hd || '').trim().toLowerCase();
  const subject = String(payload?.sub || '').trim();
  return Boolean(
    domain
    && payload?.email_verified
    && subject
    && hostedDomain === domain
    && email.endsWith(`@${domain}`)
  );
}

function hasAssignedAccess(user) {
  if (user?.is_admin === true || Number(user?.is_admin) === 1) return true;
  return parseJsonList(user?.permissions).length > 0 || parseJsonList(user?.tab_permissions).length > 0;
}

// `x` is the app store (db/sql.js): SQLite or PostgreSQL.
async function provisionGoogleUser(x, { email, subject }) {
  let user = await x.get('SELECT * FROM users WHERE google_sub = ?', [subject]);
  if (!user) user = await x.get('SELECT * FROM users WHERE LOWER(email) = LOWER(?)', [email]);

  if (!user) {
    let created;
    try {
      created = await x.get(`
        INSERT INTO users (
          username, email, google_sub, is_admin, is_approved,
          permissions, tab_permissions, auth_version
        ) VALUES (?, ?, ?, ?, ?, '[]', '[]', 1)
        RETURNING id
      `, [email, email, subject, 0, 0]);
    } catch (error) {
      if (isUniqueViolation(error)) return { created: false, conflict: true, user: null };
      throw error;
    }
    return {
      created: true,
      conflict: false,
      user: await x.get('SELECT * FROM users WHERE id = ?', [created.id]),
    };
  }

  if (user.google_sub && user.google_sub !== subject) {
    return { created: false, conflict: true, user: null };
  }

  try {
    await x.run(`
      UPDATE users
      SET email = ?, google_sub = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `, [email, subject, user.id]);
  } catch (error) {
    if (isUniqueViolation(error)) return { created: false, conflict: true, user: null };
    throw error;
  }

  return {
    created: false,
    conflict: false,
    user: await x.get('SELECT * FROM users WHERE id = ?', [user.id]),
  };
}

module.exports = {
  hasAssignedAccess,
  isAllowedGoogleIdentity,
  parseJsonList,
  provisionGoogleUser,
};
