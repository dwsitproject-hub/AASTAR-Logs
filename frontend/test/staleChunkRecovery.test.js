import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RELOAD_WINDOW_MS,
  installStaleChunkRecovery,
  shouldReloadForStaleChunk,
} from '../src/services/staleChunkRecovery.js';

function fakeWindow({ storage = new Map(), storageThrows = false } = {}) {
  const listeners = {};
  const win = {
    reloads: 0,
    addEventListener: (name, fn) => { listeners[name] = fn; },
    location: { reload: () => { win.reloads += 1; } },
    sessionStorage: {
      getItem: key => { if (storageThrows) throw new Error('blocked'); return storage.has(key) ? storage.get(key) : null; },
      setItem: (key, value) => { if (storageThrows) throw new Error('blocked'); storage.set(key, value); },
    },
    fire() {
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      listeners['vite:preloadError'](event);
      return event;
    },
  };
  return win;
}

test('reloads when no reload happened recently', () => {
  assert.equal(shouldReloadForStaleChunk(null, 1_000_000), true);
  assert.equal(shouldReloadForStaleChunk('garbage', 1_000_000), true);
  assert.equal(shouldReloadForStaleChunk(String(1_000_000 - RELOAD_WINDOW_MS - 1), 1_000_000), true);
});

test('does not reload again right after a reload', () => {
  assert.equal(shouldReloadForStaleChunk(String(1_000_000 - 5_000), 1_000_000), false);
});

test('a stale chunk reloads the page once and suppresses the error', () => {
  const win = fakeWindow();
  installStaleChunkRecovery(win);
  const first = win.fire();
  assert.equal(win.reloads, 1);
  assert.equal(first.defaultPrevented, true);

  // Still missing after the reload: let the error reach the page's error screen.
  const second = win.fire();
  assert.equal(win.reloads, 1);
  assert.equal(second.defaultPrevented, false);
});

test('without sessionStorage it never reloads, so it cannot loop', () => {
  const win = fakeWindow({ storageThrows: true });
  installStaleChunkRecovery(win);
  const event = win.fire();
  assert.equal(win.reloads, 0);
  assert.equal(event.defaultPrevented, false);
});
