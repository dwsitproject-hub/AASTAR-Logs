'use strict';

// The runtime PostgreSQL connection (migration phase 1). Set DATABASE_URL to the
// application account (astar_erp_app); the password may sit in DATABASE_PASSWORD so it
// needs no URL encoding. Without DATABASE_URL the app keeps using SQLite.
const { Pool, types } = require('pg');
const { parse: parseConnectionString } = require('pg-connection-string');

const INT8 = 20;
const DATE = 1082;

// Ids and COUNT(*) are bigint: numbers, as in SQLite (the ERP never nears 2^53).
// A DATE stays 'YYYY-MM-DD', never shifted into a local-midnight Date.
const typeParsers = {
  getTypeParser(oid, format) {
    if (oid === INT8) return value => (value === null ? null : Number(value));
    if (oid === DATE) return value => value;
    return types.getTypeParser(oid, format);
  },
};

function postgresEnabled(env = process.env) {
  return Boolean(String(env.DATABASE_URL || '').trim());
}

function poolConfig(env = process.env) {
  const connectionString = String(env.DATABASE_URL || '').trim();
  if (!connectionString) throw new Error('DATABASE_URL is not set');
  let parsed;
  try {
    parsed = parseConnectionString(connectionString);
  } catch {
    // Never echo the URL: it may contain the password.
    throw new Error('DATABASE_URL is not a valid URL. In the password, / ? # must be URL-encoded, or put the password in DATABASE_PASSWORD.');
  }
  const base = {
    application_name: env.DATABASE_APPLICATION_NAME || 'astar-erp',
    max: Math.max(1, Number(env.DATABASE_POOL_MAX) || 10),
    connectionTimeoutMillis: 15000,
    idleTimeoutMillis: 30000,
    statement_timeout: Math.max(1000, Number(env.DATABASE_STATEMENT_TIMEOUT_MS) || 15000),
    // Unqualified table names resolve to the phase-1 schemas.
    options: '-c search_path=app,security,audit,public',
    types: typeParsers,
  };
  const password = String(env.DATABASE_PASSWORD || '');
  if (password) return { ...parsed, password, ...base };
  return { connectionString, ...base };
}

let pool = null;

function getPool(env = process.env) {
  if (!pool) {
    pool = new Pool(poolConfig(env));
    // An idle client losing its connection must not crash the process; the pool replaces it.
    pool.on('error', error => console.error('PostgreSQL idle client error:', error.message));
  }
  return pool;
}

async function closePool() {
  if (!pool) return;
  const current = pool;
  pool = null;
  await current.end();
}

module.exports = { closePool, getPool, poolConfig, postgresEnabled, typeParsers };
