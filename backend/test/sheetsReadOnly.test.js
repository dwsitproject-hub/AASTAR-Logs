'use strict';

// SHEETS_READ_ONLY (Zone B pilot reading production's spreadsheets): every write method
// of a Sheets client is refused before any request leaves the server; reads still work.
const test = require('node:test');
const assert = require('node:assert/strict');
const { google } = require('googleapis');
const { guardClient, sheetsReadOnly } = require('../services/sheetsReadOnly');

test('the switch reads 1 / true / on, and is off by default', () => {
  assert.equal(sheetsReadOnly({}), false);
  assert.equal(sheetsReadOnly({ SHEETS_READ_ONLY: '1' }), true);
  assert.equal(sheetsReadOnly({ SHEETS_READ_ONLY: 'true' }), true);
  assert.equal(sheetsReadOnly({ SHEETS_READ_ONLY: '0' }), false);
});

test('a guarded Sheets client refuses every write without contacting Google, and keeps its reads', async () => {
  const client = guardClient(google.sheets({ version: 'v4' }));
  const writes = [
    () => client.spreadsheets.batchUpdate({ spreadsheetId: 'x', requestBody: {} }),
    () => client.spreadsheets.create({ requestBody: {} }),
    () => client.spreadsheets.values.update({ spreadsheetId: 'x', range: 'A1', requestBody: {} }),
    () => client.spreadsheets.values.append({ spreadsheetId: 'x', range: 'A1', requestBody: {} }),
    () => client.spreadsheets.values.batchUpdate({ spreadsheetId: 'x', requestBody: {} }),
    () => client.spreadsheets.values.clear({ spreadsheetId: 'x', range: 'A1' }),
    () => client.spreadsheets.values.batchClear({ spreadsheetId: 'x', requestBody: {} }),
    () => client.spreadsheets.sheets.copyTo({ spreadsheetId: 'x', sheetId: 1, requestBody: {} }),
  ];
  for (const write of writes) {
    await assert.rejects(write(), error => error.code === 'SHEETS_READ_ONLY' && error.statusCode === 403);
  }
  for (const read of ['get']) assert.equal(typeof client.spreadsheets[read], 'function');
  for (const read of ['get', 'batchGet']) assert.equal(typeof client.spreadsheets.values[read], 'function');
  assert.notEqual(client.spreadsheets.values.batchGet.toString(), client.spreadsheets.values.update.toString(), 'reads are not replaced');
});

test('with SHEETS_READ_ONLY=1 the process-wide guard covers clients made anywhere in the app', async () => {
  const { spawnSync } = require('node:child_process');
  const script = `
    const { installSheetsReadOnlyGuard } = require('./services/sheetsReadOnly');
    installSheetsReadOnlyGuard();
    const { google } = require('googleapis');
    google.sheets({ version: 'v4' }).spreadsheets.values.update({ spreadsheetId: 'x', range: 'A1' })
      .then(() => { console.log('WROTE'); process.exit(1); })
      .catch(error => { console.log(error.code); process.exit(0); });
  `;
  const child = spawnSync(process.execPath, ['-e', script], {
    cwd: require('node:path').join(__dirname, '..'),
    env: { ...process.env, SHEETS_READ_ONLY: '1' },
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /SHEETS_READ_ONLY/);
});
