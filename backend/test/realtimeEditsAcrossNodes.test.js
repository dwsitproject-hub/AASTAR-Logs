'use strict';

// HA (docs/HA-READINESS.md §3 D): users on different backend nodes see each other's open
// edits. Another node's edit arrives as a PostgreSQL notification; it shows in the snapshot,
// disappears when that node ends it, and expires when that node stops announcing it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { SKIP_POSTGRES, createTestDatabase } = require('./helpers/postgres');

const otherNodeEdit = (type, extra = {}) => JSON.stringify({
  node: 'other-node',
  message: {
    type,
    resource: 'vessel-update',
    department: 'logistics',
    sessionId: 'session-abcdef12',
    editKey: 'vessel-update::12:4',
    row: 12,
    col: 4,
    vslId: 'VSL-0012',
    username: 'Ann',
    ...extra,
  },
});

test('another node\'s open edit shows, ends, and expires', () => {
  const realtime = require('../services/realtime');
  const logistics = { is_admin: false, permissions: [], tab_permissions: ['/logistics/vessel-update'] };
  const outsider = { is_admin: false, permissions: [], tab_permissions: ['/finance/cash-flow'] };

  realtime._receiveSharedEdit(otherNodeEdit('edit.updated'));
  assert.deepEqual(realtime._visibleEditSessions(logistics).map(session => session.sessionId), ['session-abcdef12']);
  assert.equal(realtime._visibleEditSessions(logistics)[0].node, undefined, 'internal fields stay internal');
  assert.deepEqual(realtime._visibleEditSessions(outsider), [], 'page access still applies');

  realtime._receiveSharedEdit(otherNodeEdit('edit.ended'));
  assert.deepEqual(realtime._visibleEditSessions(logistics), []);

  realtime._receiveSharedEdit(otherNodeEdit('edit.updated'));
  realtime._expireRemoteEdits(Date.now() + 76 * 1000);
  assert.deepEqual(realtime._visibleEditSessions(logistics), [], 'a node that stops announcing leaves nothing behind');

  realtime._receiveSharedEdit('not json');
  realtime._receiveSharedEdit(JSON.stringify({ node: 'other-node' }));
  assert.deepEqual(realtime._visibleEditSessions(logistics), [], 'bad notifications are ignored');
});

test('PostgreSQL: an edit notified on one connection reaches a node listening on another', { skip: SKIP_POSTGRES }, async t => {
  const database = await createTestDatabase('edits');
  const { SyncLock } = require('../services/mirrorStore');
  const listener = new SyncLock({ connectionString: database.url });
  t.after(async () => {
    await listener.release();
    await database.drop();
  });
  const received = new Promise(resolve => listener.onNotify('astar_erp_edits', resolve));
  await listener.tryAcquire();
  await database.executor.run('SELECT pg_notify(?, ?)', ['astar_erp_edits', otherNodeEdit('edit.updated')]);
  const payload = await Promise.race([received, new Promise((_, reject) => setTimeout(() => reject(new Error('no notification')), 5000))]);
  assert.equal(JSON.parse(payload).message.sessionId, 'session-abcdef12');
});
