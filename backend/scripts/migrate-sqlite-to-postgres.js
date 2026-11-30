'use strict';

// Migration phase 1, cut-over (docs/MIGRATION-POSTGRES.md): copies the data that exists
// only in SQLite - accounts, roles, Sheets Config, IP security, activity log - into
// PostgreSQL, then proves the copy row by row. The Google Sheets copies (DB*.db, links)
// are NOT copied: the sync rebuilds them.
//
//   node scripts/migrate-sqlite-to-postgres.js --dry-run     copy inside a transaction, verify, roll back
//   node scripts/migrate-sqlite-to-postgres.js               copy, verify, commit
//   node scripts/migrate-sqlite-to-postgres.js --verify-only compare the two stores, change nothing
//   ... --replace          empty the target tables first (refused otherwise when they hold rows)
//   ... --from /app/data   folder with erp.db, login_security.db, user_activity.db
//
// Connects with MIGRATION_DATABASE_URL (+ MIGRATION_DATABASE_PASSWORD): the owner account,
// because resetting the id sequences needs it. Run it with the backend STOPPED, so the
// SQLite files do not change underneath. Exit code 0 only when every table matches.
require('dotenv').config();
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isIP } = require('node:net');
const Database = require('better-sqlite3');
const { Client } = require('pg');
const { connectionConfig } = require('../db/postgres/migrate');
const { typeParsers } = require('../db/pg/pool');

// Copy order respects the foreign keys (roles before users, sources before their history).
const PLAN = [
  { file: 'erp.db', table: 'app_migrations', schema: 'app', key: ['name'] },
  { file: 'erp.db', table: 'roles', schema: 'app', key: ['id'], identity: true },
  { file: 'erp.db', table: 'users', schema: 'app', key: ['id'], identity: true },
  { file: 'erp.db', table: 'spreadsheet_sources', schema: 'app', key: ['key'] },
  { file: 'erp.db', table: 'spreadsheet_source_changes', schema: 'app', key: ['id'], identity: true },
  { file: 'erp.db', table: 'sheets_config', schema: 'app', key: ['id'], identity: true },
  { file: 'login_security.db', table: 'login_ip_security', schema: 'security', key: ['ip_address'] },
  { file: 'login_security.db', table: 'login_ip_allowlist', schema: 'security', key: ['ip_address'] },
  { file: 'user_activity.db', table: 'daily_user_activity', schema: 'audit', key: ['activity_date', 'session_id'] },
  { file: 'user_activity.db', table: 'activity_time_buckets', schema: 'audit', key: ['bucket_start', 'session_id'] },
  { file: 'user_activity.db', table: 'failed_login_attempts', schema: 'audit', key: ['id'], identity: true },
  { file: 'user_activity.db', table: 'authentication_events', schema: 'audit', key: ['id'], identity: true },
  { file: 'user_activity.db', table: 'page_visit_events', schema: 'audit', key: ['id'], identity: true },
  { file: 'user_activity.db', table: 'user_action_events', schema: 'audit', key: ['id'], identity: true },
  { file: 'user_activity.db', table: 'session_cookie_events', schema: 'audit', key: ['id'], identity: true },
  { file: 'user_activity.db', table: 'report_runs', schema: 'audit', key: ['activity_date'] },
  { file: 'user_activity.db', table: 'periodic_report_runs', schema: 'audit', key: ['window_end'] },
];

const TIME_TYPES = new Set(['timestamp with time zone', 'timestamp without time zone', 'date']);

function parseArgs(argv) {
  const options = { from: '/app/data', dryRun: false, replace: false, verifyOnly: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--replace') options.replace = true;
    else if (arg === '--verify-only') options.verifyOnly = true;
    else if (arg === '--from') options.from = argv[++i] || '';
    else throw new Error(`unknown option: ${arg}`);
  }
  return options;
}

// SQLite keeps 'YYYY-MM-DD HH:MM:SS' (UTC) or ISO strings; one instant, one spelling.
function canonicalTime(value, type) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return type === 'date' ? value.toISOString().slice(0, 10) : value.toISOString();
  if (type === 'date') return String(value).slice(0, 10);
  const text = String(value);
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text) ? `${text.replace(' ', 'T')}Z` : text;
  const time = Date.parse(iso);
  return Number.isNaN(time) ? text : new Date(time).toISOString();
}

// One comparable spelling per value, whichever store it came from.
function canonical(value, type) {
  if (value === undefined) value = null;
  if (TIME_TYPES.has(type)) return canonicalTime(value, type);
  if (type === 'boolean') return value === null ? null : (value === true || Number(value) === 1 ? 1 : 0);
  if (type === 'jsonb') {
    if (value === null) return null;
    try { return JSON.stringify(typeof value === 'string' ? JSON.parse(value) : value); } catch { return String(value); }
  }
  if (['bigint', 'integer', 'smallint'].includes(type)) return value === null ? null : Number(value);
  if (value instanceof Date) return value.toISOString();
  return value === null ? null : String(value);
}

// Converts a SQLite value into what the PostgreSQL column accepts; null = cannot be copied.
function toTarget(value, type) {
  if (value === undefined || value === null) return { value: null };
  if (TIME_TYPES.has(type)) return { value: canonicalTime(value, type) };
  if (type === 'boolean') return { value: Number(value) === 1 || value === true };
  if (type === 'jsonb') {
    try { return { value: JSON.stringify(typeof value === 'string' ? JSON.parse(value || 'null') : value) }; } catch { return { error: 'not JSON' }; }
  }
  if (type === 'inet') return isIP(String(value)) ? { value: String(value) } : { error: 'not an IP address' };
  return { value };
}

function checksum(rows) {
  const hash = crypto.createHash('sha256');
  for (const row of rows) hash.update(`${JSON.stringify(row)}\n`);
  return hash.digest('hex').slice(0, 16);
}

async function targetColumns(client, schema, table) {
  const { rows } = await client.query(`
    SELECT column_name, data_type FROM information_schema.columns
    WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position
  `, [schema, table]);
  return new Map(rows.map(row => [row.column_name, row.data_type]));
}

function sqliteTableExists(db, table) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

// The rows of one table, columns both stores have, canonical and ordered by key.
function canonicalRows(rows, columns, key) {
  return rows
    .map(row => Object.fromEntries(columns.map(([name, type]) => [name, canonical(row[name], type)])))
    .sort((a, b) => {
      for (const column of key) {
        const left = a[column] ?? '';
        const right = b[column] ?? '';
        if (left < right) return -1;
        if (left > right) return 1;
      }
      return 0;
    });
}

async function copyTable(client, db, item, report, { insert }) {
  const target = await targetColumns(client, item.schema, item.table);
  if (!target.size) throw new Error(`${item.schema}.${item.table} does not exist: run the migrations first`);
  if (!db || !sqliteTableExists(db, item.table)) {
    report.push({ table: `${item.schema}.${item.table}`, source: 0, copied: 0, skipped: 0, note: 'not in the SQLite file' });
    return;
  }
  const sourceNames = db.prepare(`PRAGMA table_info(${item.table})`).all().map(column => column.name);
  const columns = sourceNames.filter(name => target.has(name)).map(name => [name, target.get(name)]);
  const sourceRows = db.prepare(`SELECT * FROM ${item.table}`).all();
  let copied = 0;
  const skipped = [];
  if (insert) {
    const names = columns.map(([name]) => name);
    const sql = `INSERT INTO ${item.schema}.${item.table} (${names.join(', ')}) OVERRIDING SYSTEM VALUE VALUES (${names.map((_, index) => `$${index + 1}`).join(', ')})`;
    for (const row of sourceRows) {
      const values = [];
      let problem = '';
      for (const [name, type] of columns) {
        const converted = toTarget(row[name], type);
        if (converted.error) { problem = `${name}: ${converted.error}`; break; }
        values.push(converted.value);
      }
      if (problem) { skipped.push(problem); continue; }
      await client.query(sql, values);
      copied += 1;
    }
    if (item.identity) {
      await client.query(`
        SELECT setval(pg_get_serial_sequence('${item.schema}.${item.table}', 'id'), COALESCE(MAX(id), 1), MAX(id) IS NOT NULL)
        FROM ${item.schema}.${item.table}
      `);
    }
  }
  const { rows: targetRows } = await client.query(`SELECT ${columns.map(([name]) => name).join(', ')} FROM ${item.schema}.${item.table}`);
  const expected = canonicalRows(sourceRows, columns, item.key);
  const actual = canonicalRows(targetRows, columns, item.key);
  report.push({
    table: `${item.schema}.${item.table}`,
    source: sourceRows.length,
    copied: insert ? copied : null,
    target: targetRows.length,
    skipped: skipped.length,
    sourceSum: checksum(expected),
    targetSum: checksum(actual),
    match: skipped.length === 0 && checksum(expected) === checksum(actual),
    note: skipped.length ? `skipped: ${[...new Set(skipped)].join('; ')}` : '',
  });
}

async function run(options, env = process.env, log = console.log) {
  const files = {};
  for (const file of ['erp.db', 'login_security.db', 'user_activity.db']) {
    const full = path.join(options.from, file);
    files[file] = fs.existsSync(full) ? new Database(full, { readonly: true, fileMustExist: true }) : null;
  }
  if (!files['erp.db']) throw new Error(`${path.join(options.from, 'erp.db')} not found (use --from)`);

  const client = new Client({ ...connectionConfig(env, 'astar-erp-copy'), types: typeParsers });
  await client.connect();
  const report = [];
  try {
    await client.query("SET TimeZone = 'UTC'");
    if (!options.verifyOnly) {
      await client.query('BEGIN');
      const targets = [...PLAN].reverse().map(item => `${item.schema}.${item.table}`);
      const { rows } = await client.query(targets.map(name => `SELECT '${name}' AS name, COUNT(*)::int AS n FROM ${name}`).join(' UNION ALL '));
      const filled = rows.filter(row => row.n > 0);
      if (filled.length && !options.replace) {
        throw new Error(`target tables already hold rows (${filled.map(row => `${row.name}: ${row.n}`).join(', ')}); pass --replace to empty them first`);
      }
      if (filled.length) await client.query(`TRUNCATE ${targets.join(', ')} CASCADE`);
    }
    for (const item of PLAN) {
      await copyTable(client, files[item.file], item, report, { insert: !options.verifyOnly });
    }
    const allMatch = report.every(row => row.match !== false);
    if (!options.verifyOnly) {
      if (options.dryRun || !allMatch) await client.query('ROLLBACK');
      else await client.query('COMMIT');
    }
    for (const row of report) {
      log(`${row.match === false ? 'DIFF' : 'ok  '} ${row.table.padEnd(34)} source ${String(row.source).padStart(6)}  target ${String(row.target ?? 0).padStart(6)}  ${row.sourceSum || ''} ${row.note || ''}`);
    }
    const outcome = options.verifyOnly ? 'verified, nothing changed'
      : options.dryRun ? 'dry run: copied, verified and rolled back'
        : allMatch ? 'copied and committed' : 'NOT committed: some tables differ';
    log(`${allMatch ? 'OK' : 'STOP'} - ${outcome}`);
    return { allMatch, report };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end();
    for (const db of Object.values(files)) db?.close();
  }
}

if (require.main === module) {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
  run(options).then(({ allMatch }) => { process.exitCode = allMatch ? 0 : 1; }).catch(error => {
    console.error(`STOP - ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { PLAN, canonical, parseArgs, run, toTarget };
