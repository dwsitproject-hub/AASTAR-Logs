'use strict';

// A throw-away PostgreSQL database with every migration applied, for tests that run the
// same scenario on SQLite and PostgreSQL. Needs TEST_DATABASE_URL pointing at a server
// where the user may CREATE DATABASE, e.g. (CI and docker-compose.yml):
//   TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/postgres npm test
// Without it the PostgreSQL variants are skipped.
const crypto = require('node:crypto');
const { Client, Pool } = require('pg');
const { migrate } = require('../../db/postgres/migrate');
const { PgExecutor } = require('../../db/sql');
const { typeParsers } = require('../../db/pg/pool');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL || '';
const SKIP_POSTGRES = TEST_DATABASE_URL ? false : 'TEST_DATABASE_URL not set';

// Creates the database, migrates it and returns { executor, url, drop() }.
async function createTestDatabase(label = 'store') {
  const name = `erp_test_${label}_${crypto.randomBytes(4).toString('hex')}`.toLowerCase().replace(/[^a-z0-9_]/g, '_');
  const admin = new Client({ connectionString: TEST_DATABASE_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();

  const url = new URL(TEST_DATABASE_URL);
  url.pathname = `/${name}`;
  const migrator = new Client({ connectionString: url.toString() });
  await migrator.connect();
  try {
    await migrate(migrator);
  } finally {
    await migrator.end();
  }

  const pool = new Pool({
    connectionString: url.toString(),
    max: 4,
    options: '-c search_path=app,security,audit,public',
    types: typeParsers,
  });
  const executor = new PgExecutor(pool);
  return {
    executor,
    url: url.toString(),
    async drop() {
      await pool.end().catch(() => {});
      const cleanup = new Client({ connectionString: TEST_DATABASE_URL });
      await cleanup.connect();
      await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await cleanup.end();
    },
  };
}

module.exports = { SKIP_POSTGRES, TEST_DATABASE_URL, createTestDatabase };
