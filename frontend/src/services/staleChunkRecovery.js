// Recovers a tab that is still running an older release. Each release replaces the
// hashed files in /assets/, so a tab opened before a deploy (or one that hit a brief
// outage while the container restarted) fails to load the next lazy page's JS or CSS:
// "Unable to preload CSS for …" / "Failed to fetch dynamically imported module".
// Vite reports both as a cancelable `vite:preloadError` event. Reloading fetches the
// current index.html (served no-cache) and lands on the page the user opened, since
// the router has already changed the address.
//
// One reload per RELOAD_WINDOW_MS: if the file is still missing right after a reload
// (a real 404, the server down), the error goes through as before - the page's error
// screen shows and the Hub SDK records it for Sentinel - instead of reloading in a loop.

export const RELOAD_WINDOW_MS = 30_000;
const STORAGE_KEY = 'erp:stale-chunk-reload-at';

export function shouldReloadForStaleChunk(lastReloadAt, now = Date.now()) {
  const last = Number(lastReloadAt);
  return !Number.isFinite(last) || last <= 0 || now - last > RELOAD_WINDOW_MS || now < last;
}

export function installStaleChunkRecovery(win = window) {
  win.addEventListener('vite:preloadError', event => {
    let last = null;
    try { last = win.sessionStorage.getItem(STORAGE_KEY); } catch {}
    const now = Date.now();
    if (!shouldReloadForStaleChunk(last, now)) return;
    try { win.sessionStorage.setItem(STORAGE_KEY, String(now)); } catch { return; }
    event.preventDefault();
    win.location.reload();
  });
}
