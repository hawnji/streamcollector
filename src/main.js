const { app, BrowserWindow, ipcMain, shell, net, session, dialog, webContents } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const util = require('./sources/util');
const { Registry } = require('./sources');
const { VodRegistry } = require('./vod');
const { IptvManager } = require('./iptv');
const { decodeGuide } = require('./iptv/xmltv');
const { setupUpdates } = require('./updater');
const { createAdBlocker } = require('./adblock');

function jsonFile(file) {
  return {
    get() { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; } },
    set(v) { try { fs.writeFileSync(file, JSON.stringify(v)); } catch (_) {} },
  };
}

let registry;
let iptv;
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
    for (const rule of [...registry.streamHeaderRules(), ...(iptv ? iptv.headerRules : [])]) {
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

  // IPTV tab: iptv-org channels and the user's own M3U playlists.
  iptv = new IptvManager({ ...ctx, notify: (ch, data) => { if (win && !win.isDestroyed()) win.webContents.send(ch, data); } }, path.join(dataDir, 'iptv'));
  const wrap = fn => async (...a) => { try { return { ok: true, ...(await fn(...a)) }; } catch (e) { return { ok: false, error: e.message }; } };
  ipcMain.handle('iptv:load', (_e, force) => iptv.load(!!force));
  ipcMain.handle('iptv:orgOptions', wrap((_e, force) => iptv.orgOptions(!!force)));
  ipcMain.handle('iptv:setOrg', wrap((_e, patch) => ({ filters: iptv.setOrg(patch || {}) })));
  ipcMain.handle('iptv:addPlaylist', wrap((_e, opts) => iptv.addPlaylist({ name: opts.name, url: opts.url, epgUrl: opts.epgUrl })));
  ipcMain.handle('iptv:addPlaylistFile', wrap(async (e, opts) => {
    const pick = await dialog.showOpenDialog(BrowserWindow.fromWebContents(e.sender), {
      title: 'Choose an M3U playlist', properties: ['openFile'],
      filters: [{ name: 'Playlists', extensions: ['m3u', 'm3u8', 'txt', 'gz'] }, { name: 'All files', extensions: ['*'] }],
    });
    if (pick.canceled || !pick.filePaths[0]) return { canceled: true };
    const file = pick.filePaths[0];
    if (fs.statSync(file).size > 50 * 1024 * 1024) throw new Error('That file is too large for a playlist.');
    return iptv.addPlaylist({ name: opts.name, text: decodeGuide(fs.readFileSync(file)), fileName: path.basename(file), epgUrl: opts.epgUrl });
  }));
  ipcMain.handle('iptv:updatePlaylist', wrap((_e, id, patch) => ({ playlist: iptv.updatePlaylist(id, patch || {}) })));
  ipcMain.handle('iptv:removePlaylist', wrap((_e, id) => { iptv.removePlaylist(id); return {}; }));
  ipcMain.handle('iptv:export', wrap(async (e, opts = {}) => {
    const pick = await dialog.showSaveDialog(BrowserWindow.fromWebContents(e.sender), {
      title: 'Export IPTV playlist', defaultPath: 'Stream Collector.m3u',
      filters: [{ name: 'M3U playlist', extensions: ['m3u', 'm3u8'] }],
    });
    if (pick.canceled || !pick.filePath) return { canceled: true };
    const file = pick.filePath;
    const base = path.basename(file).replace(/\.m3u8?$/i, '');
    const guideFile = opts.guide ? path.join(path.dirname(file), `${base}.xml.gz`) : null;
    const out = iptv.exportPlaylist({ keys: Array.isArray(opts.keys) ? opts.keys : [], backups: !!opts.backups, guideName: guideFile ? path.basename(guideFile) : '' });
    if (!out.count) throw new Error('None of those channels can be exported (dead or without an address).');
    fs.writeFileSync(file, out.m3u);
    if (guideFile) fs.writeFileSync(guideFile, require('zlib').gzipSync(Buffer.from(out.guide)));
    return { file, guideFile, count: out.count, backups: out.backups, programs: out.programs };
  }));
  ipcMain.handle('iptv:playlistGroups', wrap((_e, id) => iptv.playlistGroups(id)));
  ipcMain.handle('iptv:setHealth', wrap((_e, patch) => ({ health: iptv.setHealth(patch || {}) })));
  ipcMain.handle('iptv:checkHealth', wrap(async (_e, force) => { iptv.checkHealth({ force: !!force }); return { started: true }; }));
  ipcMain.handle('iptv:report', (_e, key, alt, ok, error) => iptv.report(key, Number(alt) || 0, !!ok, error));
  ipcMain.handle('iptv:resolve', (_e, key, alt) => iptv.resolve(key, Number(alt) || 0));

  // Ad blocker for page tiles (uBlock Origin's filter lists).
  const adblock = createAdBlocker({
    lib: require('@ghostery/adblocker-electron'),
    session: session.fromPartition('persist:pages'),
    ipcMain,
    webContents,
    fetch: url => net.fetch(url),
    store,
    dataDir,
    log: (...a) => console.log('[adblock]', ...a),
  });
  adblock.start();
  adblock.onChange(st => { if (win && !win.isDestroyed()) win.webContents.send('adblock:status', st); });
  ipcMain.handle('adblock:status', () => adblock.status());
  ipcMain.handle('adblock:set', (_e, patch) => adblock.set(patch || {}));
  ipcMain.handle('adblock:update', () => adblock.update(true));

  setupUpdates(() => win, (...a) => console.log('[update]', ...a));

  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
