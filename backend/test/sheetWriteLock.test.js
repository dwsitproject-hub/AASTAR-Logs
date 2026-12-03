'use strict';

// HA (docs/HA-READINESS.md §3 A): Google Sheets writes from two backend nodes. Two real
// processes run concurrent "writes" (read a counter, wait, write it + 1: the pattern that
// loses updates without a lock) through runSheetMutation. This process plays the syncing
// node: it holds the sync lock and confirms a sync when asked. Without that confirmation a
// node whose copy may be stale must refuse to write (409) instead of guessing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { SKIP_POSTGRES, createTestDatabase } = require('./helpers/postgres');

const BACKEND = path.join(__dirname, '..');

function runNode(env, writes) {
  const script = `
    const { runSheetMutation } = require('./services/sheetMutations');
    const { getAppDb } = require('./db/database');
    (async () => {
      const x = getAppDb();
      const result = { ok: 0, busy: 0, waitedMax: 0 };
      await Promise.all(Array.from({ length: ${writes} }, () => runSheetMutation(async () => {
        const row = await x.get('SELECT n FROM public.ha_counter WHERE id = 1');
        await new Promise(resolve => setTimeout(resolve, 15));
        await x.run('UPDATE public.ha_counter SET n = ? WHERE id = 1', [row.n + 1]);
      }, { maxWaitMs: 60000 }).then(() => { result.ok += 1; }, error => {
        if (error.code === 'SHEET_BUSY') result.busy += 1; else { console.error(error); process.exit(2); }
      })));
      console.log(JSON.stringify(result));
      process.exit(0);
    })().catch(error => { console.error(error); process.exit(3); });
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], { cwd: BACKEND, env: { ...process.env, ...env } });
    let out = '';
    let err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('exit', code => {
      if (code !== 0) return reject(new Error(`node exited ${code}: ${err}`));
      try { resolve(JSON.parse(out.trim().split('\n').pop())); } catch { reject(new Error(`no result: ${out} ${err}`)); }
    });
  });
}

test('PostgreSQL: two nodes write one at a time, and only from a copy that includes every earlier write', { skip: SKIP_POSTGRES }, async t => {
  const database = await createTestDatabase('writes');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'erp-writes-'));
  const mirror = require('../services/mirrorStore');
  const leader = new mirror.SyncLock({ connectionString: database.url });
  t.after(async () => {
    await leader.release();
    await database.drop();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  await database.executor.exec('CREATE TABLE public.ha_counter (id int PRIMARY KEY, n int NOT NULL); INSERT INTO public.ha_counter VALUES (1, 0)');

  // The syncing node: on every request, its next "sync" includes all writes so far.
  let syncs = 0;
  leader.onNotify(mirror.SYNC_CHANNEL, () => {
    setTimeout(async () => {
      const { writeSeq } = await mirror.readWriteOrder(database.executor);
      await mirror.markSynced(database.executor, writeSeq);
      syncs += 1;
    }, 50);
  });
  assert.equal(await leader.tryAcquire(), true);

  const env = node => ({
    DATABASE_URL: database.url,
    DATA_DATABASE_DIR: path.join(directory, node),
    DB_PATH: path.join(directory, node, 'erp.db'),
    JWT_SECRET: 'test-only-jwt-secret-at-least-32-characters-long',
  });
  const [a, b] = await Promise.all([runNode(env('a'), 12), runNode(env('b'), 12)]);
  assert.deepEqual([a.ok + b.ok, a.busy + b.busy], [24, 0], JSON.stringify({ a, b }));
  assert.equal((await database.executor.get('SELECT n FROM public.ha_counter WHERE id = 1')).n, 24, 'no write was lost');
  const order = await mirror.readWriteOrder(database.executor);
  assert.equal(order.writeSeq, 24, 'every write was numbered');
  assert.ok(syncs > 0, 'writes asked the syncing node for a sync');

  // All writes confirmed by a sync: a fresh node writes without waiting.
  assert.deepEqual(await runNode(env('c'), 1), { ok: 1, busy: 0, waitedMax: 0 });

  // Another node wrote and no sync confirms it (the syncing node still holds the lock but its
  // syncs fail, e.g. Google is down): this node refuses (409) instead of writing from a stale copy.
  leader.listeners.delete(mirror.SYNC_CHANNEL);
  await database.executor.run('UPDATE mirror.sync_state SET write_seq = write_seq + 1 WHERE id = 1');
  const stale = await runNode({ ...env('d'), SHEET_FRESH_MAX_WAIT_MS: '1500' }, 1);
  assert.deepEqual(stale, { ok: 0, busy: 1, waitedMax: 0 });
  assert.equal((await database.executor.get('SELECT n FROM public.ha_counter WHERE id = 1')).n, 25, 'nothing written from a stale copy');
});
