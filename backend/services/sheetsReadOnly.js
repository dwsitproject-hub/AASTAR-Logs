'use strict';

// SHEETS_READ_ONLY=1: this backend may READ Google Sheets but never write to them.
// For the Zone B HA pilot, which syncs production's spreadsheets live
// (docs/HA-READINESS.md §5): every write method of every Sheets client the app
// creates through google.sheets() is refused before any request leaves the server,
// so no code path - sync, Match ID repair, a page's save button, a legacy route -
// can change a spreadsheet. Reads (values.get, values.batchGet, spreadsheets.get)
// work as usual.

const WRITE_METHODS = {
  spreadsheets: ['batchUpdate', 'create'],
  'spreadsheets.values': ['update', 'append', 'clear', 'batchUpdate', 'batchClear', 'batchUpdateByDataFilter', 'batchClearByDataFilter'],
  'spreadsheets.sheets': ['copyTo'],
  'spreadsheets.developerMetadata': [],
};

function sheetsReadOnly(env = process.env) {
  return ['1', 'true', 'on'].includes(String(env.SHEETS_READ_ONLY || '').trim().toLowerCase());
}

function readOnlyError(method) {
  return Object.assign(
    new Error('Google Sheets are read-only on this server (SHEETS_READ_ONLY): changes are not saved here.'),
    { statusCode: 403, code: 'SHEETS_READ_ONLY', method },
  );
}

function guardClient(client) {
  for (const [path, methods] of Object.entries(WRITE_METHODS)) {
    const target = path.split('.').reduce((node, key) => node?.[key], client);
    if (!target) continue;
    for (const method of methods) {
      if (typeof target[method] !== 'function') continue;
      target[method] = async () => { throw readOnlyError(`${path}.${method}`); };
    }
  }
  return client;
}

let installed = false;

// Wraps google.sheets() once, process-wide (every module shares the googleapis instance).
function installSheetsReadOnlyGuard(google = require('googleapis').google, env = process.env) {
  if (!sheetsReadOnly(env) || installed) return false;
  const original = google.sheets.bind(google);
  google.sheets = (...args) => guardClient(original(...args));
  installed = true;
  console.warn('Google Sheets are READ-ONLY on this server (SHEETS_READ_ONLY): no spreadsheet will be written.');
  return true;
}

module.exports = { guardClient, installSheetsReadOnlyGuard, readOnlyError, sheetsReadOnly };
