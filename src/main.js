const { app, BrowserWindow, ipcMain, shell, net, session } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const util = require('./sources/util');
const { Registry } = require('./sources');
const { VodRegistry } = require('./vod');

function jsonFile(file) {
  return {
    get() { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; } },
    set(v) { try { fs.writeFileSync(file, JSON.stringify(v)); } catch (_) {} },
  };
}

let registry;
let win;

function createStore(dir) {
  const file = jsonFile(path.join(dir, 'settings.json'));
  let data = file.get() || {};
  return {
    get: k => data[k],
    set: (k, v) => { data[k] = v; file.set(data); },
  };
}

function setupNetwork() {
  const ses = session.defaultSession;

  // Add the headers an adapter asks for (e.g. Plex's guest token) to that
  // adapter's own hosts only.
  ses.webRequest.onBeforeSendHeaders((details, cb) => {
    let host = '';
    try { host = new URL(details.url).hostname; } catch (_) {}
    const headers = details.requestHeaders;
    for (const rule of registry.streamHeaderRules()) {
      if (host === rule.hostSuffix || host.endsWith('.' + rule.hostSuffix)) Object.assign(headers, rule.headers);
    }
    cb({ requestHeaders: headers });
  });

  // The UI is a local page, so some stream servers' CORS rules don't list it.
  // Allow it to read playlist/video responses (this only affects this app).
  ses.webRequest.onHeadersReceived((details, cb) => {
    const h = details.responseHeaders || {};
    const has = Object.keys(h).some(k => k.toLowerCase() === 'access-control-allow-origin');
    if (!has && /^https?:/.test(details.url) && (details.resourceType === 'xhr' || details.resourceType === 'media' || details.resourceType === 'other')) {
      h['Access-Control-Allow-Origin'] = ['*'];
    }
    cb({ responseHeaders: h });
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#0f1115',
    title: 'Stream Collector',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      autoplayPolicy: 'no-user-gesture-required',
      webviewTag: true, // page tiles (a service's own web player)
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // Links clicked inside the app open in the normal browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

if (process.env.SC_USER_DATA) app.setPath('userData', process.env.SC_USER_DATA);
// Lets automated UI tests swap in canned network responses.
if (process.env.SC_TEST_HOOKS) global.scTest = { util };

// Page tiles load a service's own website. Lock them down: no Node, no
// preload, sandboxed, their own cookie jar, web addresses only, no pop-ups.
app.on('web-contents-created', (_e, contents) => {
  contents.on('will-attach-webview', (event, prefs, params) => {
    delete prefs.preload;
    prefs.nodeIntegration = false;
    prefs.nodeIntegrationInSubFrames = false;
    prefs.contextIsolation = true;
    prefs.sandbox = true;
    prefs.partition = 'persist:pages';
    prefs.autoplayPolicy = 'no-user-gesture-required';
    if (!/^https?:\/\//.test(params.src || '')) event.preventDefault();
  });
  contents.on('did-attach-webview', (_ev, guest) => {
    guest.setWindowOpenHandler(() => ({ action: 'deny' }));
  });
});

app.whenReady().then(() => {
  const dataDir = app.getPath('userData');
  const store = createStore(dataDir);
  if (!store.get('deviceId')) store.set('deviceId', crypto.randomUUID());
  // Use the plain Chromium user agent (without the "Electron" and app tokens)
  // so services send the same pages they send a normal browser.
  const ses = session.defaultSession;
  ses.setUserAgent(ses.getUserAgent().replace(/\s(stream-collector|Electron)\/\S+/gi, ''));
  util.setFetch((url, opts) => net.fetch(url, opts));

  const ctx = {
    deviceId: store.get('deviceId'),
    sessionId: crypto.randomUUID(),
    store,
    cache: jsonFile(path.join(dataDir, 'catalog-cache.json')),
    log: (...a) => console.log('[sources]', ...a),
    scanner: {
      loadPage: url => require('./scan/pageLoader').loadPage(url),
      fetchText: url => util.request(url, { headers: { Accept: '*/*' } }).then(r => r.text()),
    },
  };
  registry = new Registry(ctx, path.join(dataDir, 'sources'));
  setupNetwork();

  ipcMain.handle('sources:list', () => registry.listSources());
  ipcMain.handle('sources:setEnabled', (_e, id, on) => { registry.setEnabled(id, on); return registry.listSources(); });
  ipcMain.handle('catalog:load', async (_e, force) => {
    const channels = await registry.refresh(!!force);
    return { channels, sources: registry.listSources() };
  });
  ipcMain.handle('stream:resolve', (_e, key) => registry.resolve(key));
  ipcMain.handle('open:external', (_e, url) => {
    if (typeof url === 'string' && /^https?:\/\//.test(url)) return shell.openExternal(url);
  });
  ipcMain.handle('open:pluginFolder', () => shell.openPath(path.join(dataDir, 'sources')));

  // "My sites": one scan at a time, so the app never hammers a site.
  let scanQueue = Promise.resolve();
  const queued = fn => (scanQueue = scanQueue.then(fn, fn));
  const sites = () => registry.get('sites');
  const progress = sender => msg => { if (!sender.isDestroyed()) sender.send('scan:progress', msg); };
  ipcMain.handle('sites:list', () => sites().listSites());
  ipcMain.handle('sites:add', (e, url, follow) => queued(async () => {
    try { await sites().addSite(url, follow, progress(e.sender)); return { ok: true, sites: sites().listSites() }; }
    catch (err) { return { ok: false, error: err.message }; }
  }));
  ipcMain.handle('sites:rescan', (e, id) => queued(async () => {
    await sites().rescanSite(id, progress(e.sender));
    return sites().listSites();
  }));
  ipcMain.handle('sites:remove', (_e, id) => { sites().removeSite(id); return sites().listSites(); });
  ipcMain.handle('stream:rescan', (_e, key) => queued(async () => {
    try { return await registry.rescan(key); } catch (err) { ctx.log(`Rescan failed: ${err.message}`); return null; }
  }));

  // On Demand: movies and episodes from public catalogs.
  const vod = new VodRegistry(ctx);
  ipcMain.handle('vod:providers', () => vod.list());
  ipcMain.handle('vod:collections', (_e, id) => vod.collections(id));
  ipcMain.handle('vod:browse', (_e, id, coll, page) => vod.browse(id, coll, page));
  ipcMain.handle('vod:search', (_e, id, q, page) => vod.search(id, q, page));
  ipcMain.handle('vod:episodes', (_e, item) => vod.episodes(item));
  ipcMain.handle('vod:resolve', (_e, item) => vod.resolve(item));
  ipcMain.handle('vod:channelItem', (_e, id, coll, index) => vod.channelItem(id, coll, index));

  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
