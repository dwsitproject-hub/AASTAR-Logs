'use strict';

// Sign-in protection per IP address (Admin -> IP Security): failed attempts, blocks and
// the allowlist. Stored in login_security.db, or in PostgreSQL (schema `security`) when
// DATABASE_URL is set (migration phase 1). Every method is async (db/sql.js).
const fs = require('node:fs');
const path = require('node:path');
const { isIP } = require('node:net');
const Database = require('better-sqlite3');
const { normalizeIp, requestIp } = require('./userActivity');
const { SqliteExecutor } = require('../db/sql');

const DEFAULT_DB_PATH = path.join(__dirname, '../data/login_security.db');
const DEFAULT_ACTIVITY_DB_PATH = path.join(__dirname, '../data/user_activity.db');
const DEFAULT_FAILURE_LIMIT = 4;

// Only a real IPv4/IPv6 address is tracked; anything else (a garbled header) counts as unknown.
function securityIp(value) {
  const ip = normalizeIp(value);
  return isIP(ip) ? ip : 'Unknown';
}

class LoginSecurityStore {
  constructor({
    databasePath = process.env.LOGIN_SECURITY_DB_PATH || DEFAULT_DB_PATH,
    activityDatabasePath = process.env.USER_ACTIVITY_DB_PATH || DEFAULT_ACTIVITY_DB_PATH,
    failureLimit = Number(process.env.LOGIN_FAILURE_LIMIT || DEFAULT_FAILURE_LIMIT),
    executor = null,
  } = {}) {
    this.databasePath = databasePath;
    this.activityDatabasePath = activityDatabasePath;
    this.failureLimit = Math.max(1, Number(failureLimit) || DEFAULT_FAILURE_LIMIT);
    this.executor = executor;
    this.db = null;
  }

  // The SQLite file is opened (and its tables created) on first use; a PostgreSQL
  // executor arrives ready, with the tables from migration 0001.
  store() {
    if (this.executor) return this.executor;
    fs.mkdirSync(path.dirname(this.databasePath), { recursive: true });
    this.db = new Database(this.databasePath);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS login_ip_security (
        ip_address TEXT PRIMARY KEY,
        failed_attempts INTEGER NOT NULL DEFAULT 0,
        first_failed_at TEXT,
        last_failed_at TEXT,
        last_username TEXT,
        is_blocked INTEGER NOT NULL DEFAULT 0,
        blocked_at TEXT,
        blocked_reason TEXT,
        unlocked_at TEXT,
        unlocked_by TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_login_ip_security_blocked
        ON login_ip_security (is_blocked, blocked_at DESC);
      CREATE TABLE IF NOT EXISTS login_ip_allowlist (
        ip_address TEXT PRIMARY KEY,
        label TEXT,
        created_at TEXT NOT NULL,
        created_by TEXT NOT NULL
      );
    `);
    this.importHistoricalFailures();
    this.executor = new SqliteExecutor(this.db);
    return this.executor;
  }

  // SQLite only: blocks addresses that failed often before this table existed.
  importHistoricalFailures() {
    if (!this.activityDatabasePath || !fs.existsSync(this.activityDatabasePath)) return 0;
    let activityDb;
    try {
      activityDb = new Database(this.activityDatabasePath, { readonly: true, fileMustExist: true });
      const rows = activityDb.prepare(`
        SELECT
          ip_address,
          COUNT(*) AS failed_attempts,
          MIN(occurred_at) AS first_failed_at,
          MAX(occurred_at) AS last_failed_at,
          MAX(username) AS last_username
        FROM failed_login_attempts
        WHERE ip_address IS NOT NULL AND TRIM(ip_address) <> ''
        GROUP BY ip_address
        HAVING COUNT(*) >= ?
      `).all(this.failureLimit);
      const allowlisted = this.db.prepare('SELECT 1 FROM login_ip_allowlist WHERE ip_address = ?');
      const insert = this.db.prepare(`
        INSERT OR IGNORE INTO login_ip_security (
          ip_address, failed_attempts, first_failed_at, last_failed_at,
          last_username, is_blocked, blocked_at, blocked_reason
        ) VALUES (?, ?, ?, ?, ?, 1, ?, 'historical-login-failures')
      `);
      this.db.transaction(items => {
        for (const row of items) {
          const ip = normalizeIp(row.ip_address);
          if (ip === 'Unknown' || allowlisted.get(ip)) continue;
          insert.run(
            ip,
            Number(row.failed_attempts) || this.failureLimit,
            row.first_failed_at,
            row.last_failed_at,
            String(row.last_username || '').slice(0, 120),
            row.last_failed_at,
          );
        }
      })(rows);
      return rows.length;
    } catch (error) {
      console.error('Historical login security import skipped:', error.message);
      return 0;
    } finally {
      activityDb?.close();
    }
  }

  async status(ipAddress) {
    const ip = securityIp(ipAddress);
    if (ip === 'Unknown') return { ipAddress: ip, failedAttempts: 0, isBlocked: false, isAllowlisted: false };
    const x = this.store();
    const allowlisted = await x.get('SELECT label FROM login_ip_allowlist WHERE ip_address = ?', [ip]);
    if (allowlisted) {
      return {
        ipAddress: ip,
        failedAttempts: 0,
        isBlocked: false,
        isAllowlisted: true,
        label: allowlisted.label || null,
      };
    }
    const row = await x.get('SELECT * FROM login_ip_security WHERE ip_address = ?', [ip]);
    return {
      ipAddress: ip,
      failedAttempts: Number(row?.failed_attempts || 0),
      isBlocked: row?.is_blocked === 1,
      isAllowlisted: false,
      blockedAt: row?.blocked_at || null,
      reason: row?.blocked_reason || null,
    };
  }

  async isAllowlisted(ipAddress) {
    const ip = securityIp(ipAddress);
    if (ip === 'Unknown') return false;
    return Boolean(await this.store().get('SELECT 1 AS found FROM login_ip_allowlist WHERE ip_address = ?', [ip]));
  }

  async recordFailure(ipAddress, username, reason = 'invalid-credentials', at = new Date()) {
    const ip = securityIp(ipAddress);
    if (ip === 'Unknown') return this.status(ip);
    if (await this.isAllowlisted(ip)) return this.status(ip);
    const timestamp = at.toISOString();
    const safeUsername = String(username || '').slice(0, 120);
    await this.store().tx(async t => {
      const current = await t.get('SELECT failed_attempts, is_blocked FROM login_ip_security WHERE ip_address = ?', [ip]);
      if (current?.is_blocked === 1) return;
      const attempts = Number(current?.failed_attempts || 0) + 1;
      const shouldBlock = attempts >= this.failureLimit;
      await t.run(`
        INSERT INTO login_ip_security (
          ip_address, failed_attempts, first_failed_at, last_failed_at,
          last_username, is_blocked, blocked_at, blocked_reason,
          unlocked_at, unlocked_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
        ON CONFLICT (ip_address) DO UPDATE SET
          failed_attempts = excluded.failed_attempts,
          first_failed_at = COALESCE(login_ip_security.first_failed_at, excluded.first_failed_at),
          last_failed_at = excluded.last_failed_at,
          last_username = excluded.last_username,
          is_blocked = excluded.is_blocked,
          blocked_at = excluded.blocked_at,
          blocked_reason = excluded.blocked_reason,
          unlocked_at = NULL,
          unlocked_by = NULL
      `, [
        ip, attempts, timestamp, timestamp, safeUsername,
        shouldBlock ? 1 : 0,
        shouldBlock ? timestamp : null,
        shouldBlock ? String(reason || 'invalid-credentials').slice(0, 120) : null,
      ]);
    });
    return this.status(ip);
  }

  async recordSuccess(ipAddress) {
    const ip = securityIp(ipAddress);
    if (ip === 'Unknown') return;
    await this.store().run(`
      UPDATE login_ip_security
      SET failed_attempts = 0,
          first_failed_at = NULL,
          last_failed_at = NULL,
          last_username = NULL
      WHERE ip_address = ? AND NOT is_blocked
    `, [ip]);
  }

  async listBlocked() {
    const rows = await this.store().all(`
      SELECT
        ip_address, failed_attempts, first_failed_at, last_failed_at,
        last_username, blocked_at, blocked_reason
      FROM login_ip_security
      WHERE is_blocked
        AND NOT EXISTS (
          SELECT 1 FROM login_ip_allowlist
          WHERE login_ip_allowlist.ip_address = login_ip_security.ip_address
        )
      ORDER BY blocked_at DESC, ip_address
    `);
    return rows.map(row => ({
      ip_address: row.ip_address,
      failed_attempts: Number(row.failed_attempts || 0),
      first_failed_at: row.first_failed_at,
      last_failed_at: row.last_failed_at,
      last_username: row.last_username,
      blocked_at: row.blocked_at,
      blocked_reason: row.blocked_reason,
    }));
  }

  async unlock(ipAddress, username, at = new Date()) {
    const ip = securityIp(ipAddress);
    if (ip === 'Unknown' || !isIP(ip)) return false;
    const result = await this.store().run(`
      UPDATE login_ip_security
      SET failed_attempts = 0,
          first_failed_at = NULL,
          last_failed_at = NULL,
          last_username = NULL,
          is_blocked = ?,
          blocked_at = NULL,
          blocked_reason = NULL,
          unlocked_at = ?,
          unlocked_by = ?
      WHERE ip_address = ? AND is_blocked
    `, [0, at.toISOString(), String(username || '').slice(0, 120), ip]);
    return result.changes > 0;
  }

  async listAllowlisted() {
    return this.store().all(`
      SELECT ip_address, label, created_at, created_by
      FROM login_ip_allowlist
      ORDER BY created_at DESC, ip_address
    `);
  }

  async allowlist(ipAddress, label, username, at = new Date()) {
    const ip = securityIp(ipAddress);
    if (!isIP(ip)) return null;
    const timestamp = at.toISOString();
    const safeLabel = String(label || '').trim().slice(0, 120) || null;
    const safeUsername = String(username || '').trim().slice(0, 120) || 'Matthew';
    const x = this.store();
    await x.tx(async t => {
      await t.run(`
        INSERT INTO login_ip_allowlist (ip_address, label, created_at, created_by)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (ip_address) DO UPDATE SET
          label = excluded.label,
          created_at = excluded.created_at,
          created_by = excluded.created_by
      `, [ip, safeLabel, timestamp, safeUsername]);
      await t.run('DELETE FROM login_ip_security WHERE ip_address = ?', [ip]);
    });
    return x.get(`
      SELECT ip_address, label, created_at, created_by
      FROM login_ip_allowlist WHERE ip_address = ?
    `, [ip]);
  }

  async removeAllowlist(ipAddress) {
    const ip = securityIp(ipAddress);
    if (!isIP(ip)) return false;
    return (await this.store().run('DELETE FROM login_ip_allowlist WHERE ip_address = ?', [ip])).changes > 0;
  }

  close() {
    this.db?.close();
    this.db = null;
    if (this.executor?.kind === 'sqlite') this.executor = null;
  }
}

let singleton;

function getLoginSecurityStore() {
  if (!singleton) {
    const { getAppDb } = require('../db/database');
    const { postgresEnabled } = require('../db/pg/pool');
    singleton = postgresEnabled() ? new LoginSecurityStore({ executor: getAppDb() }) : new LoginSecurityStore();
  }
  singleton.store();
  return singleton;
}

async function securityStatusForRequest(request) {
  return getLoginSecurityStore().status(requestIp(request));
}

module.exports = {
  DEFAULT_FAILURE_LIMIT,
  LoginSecurityStore,
  getLoginSecurityStore,
  securityStatusForRequest,
};
