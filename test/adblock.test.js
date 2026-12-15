// Offline tests for the page-tile ad blocker: per-service switches, the
// on/off setting, saved filter lists. Run with: npm test
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const lib = require('@ghostery/adblocker-electron');
const { createAdBlocker, serviceFor, normalizeSettings } = require('../src/adblock');

const LIST = [
  '||ads.example^',
  '||tracker.example^$third-party',
  'example.org##.ad-banner',
].join('\n');

function fakeSession() {
  const s = { handlers: {}, preloads: [] };
  s.webRequest = {
    onBeforeRequest: (_f, fn) => { s.handlers.before = fn; },
    onHeadersReceived: (_f, fn) => { s.handlers.headers = fn; },
  };
  s.getPreloads = () => s.preloads;
  s.setPreloads = p => { s.preloads = p; };
  return s;
}
function fakeStore() { const d = {}; return { get: k => d[k], set: (k, v) => { d[k] = v; }, d }; }
const wc = url => ({ getURL: () => url, isDestroyed: () => false });
const ask = (ab, pageUrl, url, resourceType = 'script') => new Promise(r =>
  ab._onBeforeRequest({ id: 1, url, resourceType, referrer: pageUrl, webContents: wc(pageUrl) }, r));

(async () => {
  // --- which switch a page belongs to ---
  assert.strictEqual(serviceFor('https://watch.plex.tv/live-tv/channel/x'), 'plex');
  assert.strictEqual(serviceFor('https://app.plex.tv/desktop'), 'plex');
  assert.strictEqual(serviceFor('https://tubitv.com/movies/123'), 'tubi');
  assert.strictEqual(serviceFor('https://example.org/live'), 'sites');
  assert.strictEqual(serviceFor('https://notplex.tv/'), 'sites');
  assert.deepStrictEqual(normalizeSettings(undefined), { enabled: true, services: { plex: true, tubi: true, sites: true } });
  assert.deepStrictEqual(normalizeSettings({ enabled: false, services: { tubi: false } }), { enabled: false, services: { plex: true, tubi: false, sites: true } });

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-adblock-'));
  const store = fakeStore();
  const ses = fakeSession();
  const ipc = {};
  let fetched = 0;
  const fakeLib = {
    ...lib,
    ElectronBlocker: {
      deserialize: b => lib.ElectronBlocker.deserialize(b),
      fromLists: async () => { fetched++; return lib.ElectronBlocker.parse(LIST, { loadCosmeticFilters: true }); },
    },
  };
  const ab = createAdBlocker({ lib: fakeLib, session: ses, ipcMain: { handle: (ch, fn) => { ipc[ch] = fn; } }, fetch: null, store, dataDir, preloadPath: '/x/preload.cjs' });
  ab.start();
  assert.ok(ses.handlers.before && ses.handlers.headers, 'hooks the tiles session');
  assert.deepStrictEqual(ses.preloads, ['/x/preload.cjs']);
  assert.ok(ipc['@ghostery/adblocker/inject-cosmetic-filters']);
  await ab.update();
  assert.strictEqual(fetched, 1);
  assert.ok(ab.status().ready);

  // --- blocking ---
  let r = await ask(ab, 'https://example.org/live', 'https://ads.example/banner.js');
  assert.strictEqual(r.cancel, true, 'ad blocked on a My sites page');
  r = await ask(ab, 'https://example.org/live', 'https://cdn.example.org/player.js');
  assert.ok(!r.cancel, 'other requests pass');
  r = await ask(ab, 'https://example.org/live', 'https://ads.example/', 'mainFrame');
  assert.ok(!r.cancel, 'the page itself is never blocked');
  r = await ask(ab, 'https://tubitv.com/movies/1', 'https://ads.example/vast.xml', 'xhr');
  assert.strictEqual(r.cancel, true, 'ad blocked in the Tubi player');

  // --- per-service switch ---
  ab.set({ services: { tubi: false } });
  assert.strictEqual(store.d.adblock.services.tubi, false, 'saved');
  r = await ask(ab, 'https://tubitv.com/movies/1', 'https://ads.example/vast.xml', 'xhr');
  assert.ok(!r.cancel, 'Tubi switched off');
  r = await ask(ab, 'https://watch.plex.tv/live-tv', 'https://ads.example/x.js');
  assert.strictEqual(r.cancel, true, 'Plex still on');
  const ev = { sender: { getURL: () => 'https://tubitv.com/x', insertCSS: () => { throw new Error('should not inject'); } } };
  assert.strictEqual(await ipc['@ghostery/adblocker/inject-cosmetic-filters'](ev, 'https://tubitv.com/x'), undefined);

  // --- global switch ---
  ab.set({ enabled: false });
  r = await ask(ab, 'https://example.org/live', 'https://ads.example/banner.js');
  assert.ok(!r.cancel, 'everything off');
  const st = ab.status();
  assert.strictEqual(st.blocked.total, 3);
  assert.strictEqual(st.blocked.sites, 1);
  assert.strictEqual(st.blocked.tubi, 1);
  assert.strictEqual(st.blocked.plex, 1);

  // --- saved lists are used on the next start, without downloading ---
  const ab2 = createAdBlocker({ lib: fakeLib, session: fakeSession(), ipcMain: { handle() {} }, fetch: null, store: fakeStore(), dataDir, preloadPath: '/x/p.cjs' });
  ab2.start();
  assert.ok(ab2.status().ready, 'loaded from the saved copy');
  assert.strictEqual(fetched, 1, 'no new download while the lists are fresh');
  r = await ask(ab2, 'https://example.org/live', 'https://ads.example/banner.js');
  assert.strictEqual(r.cancel, true);

  fs.rmSync(dataDir, { recursive: true, force: true });
  console.log('adblock tests passed');
})().catch(e => { console.error(e); process.exit(1); });
