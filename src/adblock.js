// Built-in ad blocker for page tiles (a service's own web player or a
// "My sites" page). It uses Ghostery's adblocker engine with the same filter
// lists uBlock Origin ships with (uBO filters, badware, privacy, quick fixes,
// unbreak, EasyList, EasyPrivacy, Peter Lowe's list), plus uBO's scriptlets
// and cosmetic (element hiding) rules.
//
// It only runs in the page tiles' session. Streams the app plays itself
// (live channels, IPTV, On Demand HLS) have no web page around them, and
// Pluto/Tubi/Plex stitch their ads into the video on their servers, so those
// ads can't be blocked by anyone.
const fs = require('fs');
const path = require('path');

const MAX_AGE = 24 * 60 * 60 * 1000; // refresh the filter lists once a day
const CACHE_VERSION = 1;

const SERVICES = [
  { id: 'plex', name: 'Plex', hosts: ['plex.tv', 'plex.direct', 'plex.com'] },
  { id: 'tubi', name: 'Tubi', hosts: ['tubitv.com', 'tubi.tv', 'tubi.video'] },
  { id: 'sites', name: 'My sites and other web pages', hosts: [] },
];

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch (_) { return ''; }
}

// Which switch a page belongs to, by the address of the page in the tile.
function serviceFor(url) {
  const host = hostOf(url);
  for (const s of SERVICES) {
    if (s.hosts.some(h => host === h || host.endsWith('.' + h))) return s.id;
  }
  return 'sites';
}

// The page script that applies element hiding. It is a dependency of
// @ghostery/adblocker-electron, so look it up from there (the packaged app
// may keep it inside that package's own node_modules).
function preloadPath() {
  const from = path.dirname(require.resolve('@ghostery/adblocker-electron'));
  return require.resolve('@ghostery/adblocker-electron-preload', { paths: [from] });
}

function normalizeSettings(v) {
  const out = { enabled: true, services: {} };
  if (v && typeof v === 'object') {
    if (v.enabled === false) out.enabled = false;
    for (const s of SERVICES) out.services[s.id] = !(v.services && v.services[s.id] === false);
  } else {
    for (const s of SERVICES) out.services[s.id] = true;
  }
  return out;
}

/**
 * deps: { lib, session, ipcMain, webContents, fetch, store, dataDir, log }
 *   lib: require('@ghostery/adblocker-electron') (swappable in tests)
 *   session: the Electron session the page tiles use
 */
function createAdBlocker(deps) {
  const { lib, store, dataDir } = deps;
  const log = deps.log || (() => {});
  const cacheFile = path.join(dataDir, 'adblock-engine.bin');
  const metaFile = path.join(dataDir, 'adblock-engine.json');

  let settings = normalizeSettings(store.get('adblock'));
  let engine = null;
  let updated = 0;
  let updating = null;
  let error = null;
  const blocked = { total: 0 };
  const listeners = new Set();

  const status = () => ({
    enabled: settings.enabled,
    services: { ...settings.services },
    serviceList: SERVICES.map(s => ({ id: s.id, name: s.name })),
    ready: !!engine,
    updating: !!updating,
    updated,
    error,
    blocked: { ...blocked },
  });
  const changed = () => { const s = status(); listeners.forEach(fn => { try { fn(s); } catch (_) {} }); };

  // The page in the tile that made a request (its top-level address).
  function pageUrlOf(details) {
    let wc = details.webContents;
    if (!wc && details.webContentsId && deps.webContents) {
      try { wc = deps.webContents.fromId(details.webContentsId); } catch (_) {}
    }
    try { if (wc && !wc.isDestroyed()) { const u = wc.getURL(); if (u) return u; } } catch (_) {}
    return details.referrer || '';
  }

  function activeFor(pageUrl) {
    if (!engine || !settings.enabled) return null;
    const svc = serviceFor(pageUrl);
    return settings.services[svc] ? svc : null;
  }

  function onBeforeRequest(details, cb) {
    const svc = activeFor(pageUrlOf(details));
    if (!svc) return cb({});
    engine.onBeforeRequest(details, res => {
      if (res && (res.cancel || res.redirectURL)) {
        blocked.total++;
        blocked[svc] = (blocked[svc] || 0) + 1;
      }
      cb(res || {});
    });
  }

  function onHeadersReceived(details, cb) {
    const page = details.resourceType === 'mainFrame' ? details.url : pageUrlOf(details);
    if (!activeFor(page)) return cb({});
    engine.onHeadersReceived(details, cb);
  }

  async function onInjectCosmeticFilters(event, url, msg) {
    let page = url;
    try { page = event.sender.getURL() || url; } catch (_) {}
    if (!activeFor(page)) return undefined;
    return engine.onInjectCosmeticFilters(event, url, msg);
  }

  function attach() {
    const ses = deps.session;
    ses.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, onBeforeRequest);
    ses.webRequest.onHeadersReceived({ urls: ['<all_urls>'] }, onHeadersReceived);
    // Element hiding and scriptlets: a small script runs in each page and asks
    // the main process which rules apply to it.
    const preload = deps.preloadPath || preloadPath();
    if (typeof ses.registerPreloadScript === 'function') {
      ses.registerPreloadScript({ type: 'frame', filePath: preload });
    } else {
      ses.setPreloads([...ses.getPreloads(), preload]);
    }
    deps.ipcMain.handle('@ghostery/adblocker/inject-cosmetic-filters', onInjectCosmeticFilters);
    deps.ipcMain.handle('@ghostery/adblocker/is-mutation-observer-enabled', () => !!(engine && settings.enabled && engine.config.enableMutationObserver));
  }

  function loadCache() {
    try {
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      if (meta.version !== CACHE_VERSION) return false;
      engine = lib.ElectronBlocker.deserialize(new Uint8Array(fs.readFileSync(cacheFile)));
      updated = meta.updated || 0;
      return true;
    } catch (_) {
      return false;
    }
  }

  function update(force = false) {
    if (updating) return updating;
    if (!force && engine && Date.now() - updated < MAX_AGE) return Promise.resolve(status());
    updating = (async () => {
      try {
        const fresh = await lib.ElectronBlocker.fromLists(deps.fetch, lib.adsAndTrackingLists, {
          enableCompression: true,
          loadCosmeticFilters: true,
          loadNetworkFilters: true,
          enableMutationObserver: true,
        });
        engine = fresh;
        updated = Date.now();
        error = null;
        try {
          fs.writeFileSync(cacheFile, Buffer.from(fresh.serialize()));
          fs.writeFileSync(metaFile, JSON.stringify({ version: CACHE_VERSION, updated }));
        } catch (e) { log(`Couldn't save the filter lists: ${e.message}`); }
        log('Filter lists updated');
      } catch (e) {
        error = engine ? `Couldn't update the filter lists (${e.message}). Using the saved ones.` : `Couldn't download the filter lists (${e.message}).`;
        log(error);
      } finally {
        updating = null;
        changed();
      }
      return status();
    })();
    changed();
    return updating;
  }

  function set(patch = {}) {
    const next = normalizeSettings(settings);
    if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
    if (patch.services && typeof patch.services === 'object') {
      for (const s of SERVICES) if (typeof patch.services[s.id] === 'boolean') next.services[s.id] = patch.services[s.id];
    }
    settings = next;
    store.set('adblock', settings);
    if (settings.enabled && !engine) update(false);
    changed();
    return status();
  }

  function start() {
    attach();
    loadCache();
    if (settings.enabled) update(false);
    // Keep the lists fresh while the app stays open.
    const t = setInterval(() => { if (settings.enabled) update(false); }, 60 * 60 * 1000);
    if (t.unref) t.unref();
  }

  return {
    start,
    update,
    set,
    status,
    onChange: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    // for tests
    _onBeforeRequest: onBeforeRequest,
    _setEngine: e => { engine = e; updated = Date.now(); },
  };
}

module.exports = { createAdBlocker, serviceFor, normalizeSettings, SERVICES };
