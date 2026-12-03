'use strict';

// Serializes interactive Google Sheets mutations (vessel create/save/delete,
// vessel matching, contract unlink, demurrage records). These endpoints read the
// local copy of the sheet, check it, then write by row number; without
// serialization two users can be handed the same VSL ID / target row, or delete a
// row that another request just shifted.
//
// One queue per process orders the writes of one backend. With PostgreSQL
// (DATABASE_URL) the backend may run on several nodes (docs/HA-READINESS.md §3 A):
// each write then also takes a cross-node advisory lock, makes sure this node's
// copy already includes every earlier write from any node (bulkDataSync
// ensureFreshForWrite), numbers itself, and asks for an immediate sync afterwards.

const { postgresEnabled, getPool } = require('../db/pg/pool');

const DEFAULT_MAX_WAIT_MS = Number(process.env.SHEET_MUTATION_MAX_WAIT_MS || 10 * 1000);
// Any constant; distinct from the Sheets sync lock (services/mirrorStore.js).
const WRITE_LOCK_KEY = 726473113;

let tail = Promise.resolve();
let pending = 0;

function busyError() {
  const error = new Error('Another change is being saved to the sheet. Please try again in a moment.');
  error.statusCode = 409;
  error.code = 'SHEET_BUSY';
  return error;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// The cross-node part: a session advisory lock held on one pool connection for the write.
async function withWriteLock(task, maxWaitMs) {
  const sync = require('./bulkDataSync');
  const client = await getPool().connect();
  let locked = false;
  try {
    const deadline = Date.now() + maxWaitMs;
    while (!locked) {
      locked = (await client.query('SELECT pg_try_advisory_lock($1) AS locked', [WRITE_LOCK_KEY])).rows[0].locked;
      if (locked) break;
      if (Date.now() >= deadline) throw busyError();
      await sleep(100);
    }
    await sync.ensureFreshForWrite();
    await sync.noteSheetWrite();
    try {
      return await task();
    } finally {
      sync.announceSheetWrite().catch(error => console.error('Sync request after a sheet write failed:', error.message));
    }
  } finally {
    if (locked) await client.query('SELECT pg_advisory_unlock($1)', [WRITE_LOCK_KEY]).catch(() => {});
    client.release();
  }
}

// Runs `task` after every previously queued mutation has finished (and, with PostgreSQL,
// after the other nodes' writes). Rejects with SHEET_BUSY (409) when the wait exceeds
// `maxWaitMs`, so the browser's request timeout is not reached while the server would
// still write later.
function runSheetMutation(task, { maxWaitMs = DEFAULT_MAX_WAIT_MS } = {}) {
  const previous = tail;
  let release;
  tail = new Promise(resolve => { release = resolve; });
  pending += 1;

  return new Promise((resolve, reject) => {
    let abandoned = false;
    const queuedAt = Date.now();
    const timer = setTimeout(() => {
      abandoned = true;
      reject(busyError());
    }, maxWaitMs);

    previous.then(async () => {
      clearTimeout(timer);
      let outcome;
      if (!abandoned) {
        try {
          const remaining = Math.max(1000, maxWaitMs - (Date.now() - queuedAt));
          outcome = { value: postgresEnabled() ? await withWriteLock(task, remaining) : await task() };
        } catch (error) {
          outcome = { error };
        }
      }
      pending -= 1;
      release();
      if (outcome?.error) reject(outcome.error);
      else if (outcome) resolve(outcome.value);
    });
  });
}

function sheetMutationStats() {
  return { pending };
}

module.exports = { WRITE_LOCK_KEY, runSheetMutation, sheetMutationStats };
