'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { webAddress, format, parseManifest, createFinder, frameCollector } = require('../src/scan/finder');

const base = 'https://cdn.example/live/';
const master = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,URI="audio.m3u8"\n' +
  '#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1280x720\nlow.m3u8?sig=abc%2F1\n' +
  '#EXT-X-STREAM-INF:RESOLUTION=1920x1080\n/high.m3u8\n' +
  '#EXT-X-STREAM-INF:RESOLUTION=1280x720\nother.m3u8';
const child = '#EXTM3U\n#EXTINF:4,\n1.ts\n#EXT-X-ENDLIST';

// Exercise the window hooks and IPC together. Loading an embedded page
// must not shut down the active scanner or remove its network listeners.
async function checkWindowLifecycle() {
  const app = new EventEmitter(), ipcMain = new EventEmitter(), host = new EventEmitter();
  const handlers = new Map();
  ipcMain.handle = (name, fn) => handlers.set(name, fn);
  app.whenReady = () => ({ then() {} });
  let requests, rows;
  const ses = Object.assign(new EventEmitter(), {
    setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, clearStorageData: async () => {},
    webRequest: { onBeforeRequest(fn) { requests = fn; }, onHeadersReceived() {} },
    fetch: async () => new Response(child),
  });
  class BrowserWindow {
    constructor() { this.webContents = host; app.emit('web-contents-created', {}, host); }
    loadFile() {}
  }
  host.setWindowOpenHandler = () => {};
  host.isDestroyed = () => false;
  host.send = (_, id, list) => { rows = list; };
  const ctx = {
    require(name) {
      if (name === 'electron') return { app, BrowserWindow, ipcMain, session: { fromPartition: () => ses } };
      if (name === './scan/finder') return require('../src/scan/finder');
      if (name === './iptv/playback') return { clear() {} };
      return name.startsWith('.') ? {} : require(name);
    },
    process: { env: {} }, __dirname, setInterval, clearInterval,
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/main'), 'utf8'), ctx);
  ctx.createWindow();
  const event = { sender: host };
  const { partition } = handlers.get('finder:start')(event, base);
  const guest = Object.assign(new EventEmitter(), {
    session: ses, setWindowOpenHandler() {}, setAudioMuted() {}, isDestroyed: () => false,
    mainFrame: { framesInSubtree: [], executeJavaScript: async () => [] },
  });
  try {
    host.emit('did-start-loading');
    host.emit('did-attach-webview', {}, guest);
    host.emit('did-start-loading');
    requests({ method: 'GET', url: base + 'live.m3u8' }, () => {});
    assert.equal(await handlers.get('finder:rescan')(event, partition), 'complete');
    assert.equal(rows[0].url, base + 'live.m3u8');
    host.emit('did-navigate');
    assert.equal(requests, null);
    assert.equal(await handlers.get('finder:rescan')(event, partition), 'closed');
  } finally { host.emit('destroyed'); }
}

async function run() {
  await checkWindowLifecycle();
  for (const url of ['javascript:alert(1)', 'file:///x', 'https://user:pw@host/', 'blob:abc']) assert.equal(webAddress(url), undefined);
  assert.equal(format(base + 'seg.m4s', 'video/mp4'), undefined);
  assert.equal(format(base + 'stream', 'application/vnd.apple.mpegurl'), 'HLS');
  assert.equal(format(base + 'stream?format=hls'), 'HLS');
  assert.equal(format(base + 'live.m3u8/token'), 'HLS');
  assert.equal(format('https://doubleclick.net/ad.mp4'), undefined);
  assert.equal(parseManifest('#EXTM3U\n#EXTINF:2,\na.ts', base).kind, 'Live');
  assert.ok(parseManifest('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES', base).blocked);
  const data = parseManifest(master, base);
  assert.deepEqual(data.heights, [1080, 720]);
  assert.equal(data.variants[0], base + 'low.m3u8?sig=abc%2F1');
  assert.equal(data.variants[1], 'https://cdn.example/high.m3u8');
  let results;
  const finder = createFinder(async url => new Response(url.endsWith('master.m3u8') ? master : child), list => { results = list; });
  finder.add(data.variants[0]);
  finder.add(base + 'master.m3u8');
  finder.add(base + 'audio.m3u8');
  finder.add(base + 'another.m3u8');
  finder.add(base + 'movie.mp4');
  finder.add(base + 'movie.mp4');
  finder.add(base + 'movie', 'video/webm');
  await new Promise(resolve => setImmediate(resolve));
  finder.add(data.variants[1]);
  assert.deepEqual(results.map(i => i.format), ['HLS', 'HLS', 'MP4', 'WebM']);
  assert.equal(results[0].kind, 'Recorded');
  assert.deepEqual(results[0].heights, [1080, 720]);
  finder.close();
  finder.add(base + 'late.mp4');
  assert.equal(results.length, 4);

  // A script-driven page with no top-level video, and an iframe using a
  // blob player, a cached playlist and an extensionless video source.
  let frameResults;
  const embedded = createFinder(async () => new Response(child), rows => { frameResults = rows; });
  const frame = (videos, resources) => ({
    executeJavaScript: code => vm.runInNewContext(code, {
      document: { querySelectorAll: () => videos },
      performance: { getEntriesByType: () => resources },
    }),
  });
  const embeddedPlayer = { currentSrc: 'blob:example', title: 'Embedded',
    querySelectorAll: () => [{ src: base + 'stream' }, { src: base + 'seg.m4s' }] };
  const frames = [frame([], []), { executeJavaScript() { throw Error('removed'); } },
    frame([embeddedPlayer], [{ name: base + 'cached.m3u8?x=1' }])];
  let stalled = true;
  const slow = { executeJavaScript: () => stalled ? new Promise(() => {}) : [{ url: base + 'late.mp4' }] };
  const guest = { isDestroyed: () => false, mainFrame: frames[0] };
  guest.mainFrame.framesInSubtree = [...frames, slow];
  const collect = frameCollector(guest, embedded, 20);
  assert.equal(await collect(), 'partial');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(frameResults.map(r => r.url), [base + 'stream', base + 'cached.m3u8?x=1']);
  assert.equal(frameResults[1].kind, 'Recorded');
  stalled = false;
  guest.mainFrame.framesInSubtree = [frames[0], slow];
  assert.equal(await collect(), 'complete');
  assert.equal(frameResults.at(-1).url, base + 'late.mp4');
  guest.isDestroyed = () => true;
  assert.equal(await collect(), 'detached');
  embedded.close();
  let attempts = 0, retryItems;
  const retry = createFinder(async () => {
    if (++attempts === 1) throw Error('not ready yet');
    return new Response(child);
  }, rows => { retryItems = rows; });
  retry.add(base + 'retry.m3u8');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(retryItems[0].kind, 'Unverified');
  retry.retryUnverified();
  retry.retryUnverified();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 2);
  assert.equal(retryItems[0].kind, 'Recorded');
  retry.close();

  // Exercise the real picker against a tiny in-memory dialog and IPC bridge.
  const nodes = new Map(), foundVideos = new Map(), state = { watching: Array(7).fill({}) };
  function el(tag, attrs, ...kids) {
    return { tag, ...attrs, kids, replaceChildren(...children) { this.kids = children; },
      append(child) { this.kids.push(child); }, setAttribute(k,v) { this[k] = v; },
      addEventListener(k, fn) { this[k] = fn; }, canGoBack() { return !!this.previous; }, canGoForward() { return false; },
      getURL() { return this.src; }, getTitle() { return 'My videos'; },
      loadURL(url) { this.previous = this.src; this.src = url; this['did-navigate']({ url }); },
      goBack() { this.loadURL(this.previous); },
      removeAttribute() {}, load() {}, close() { this.onclose(); } };
  }
  function $(id) {
    if (!nodes.has(id)) nodes.set(id, el(id));
    return nodes.get(id);
  }
  let publish;
  const api = { onFinderItems(fn) { publish = fn; }, finderStart: async url => ({ partition: 'test', direct: url.endsWith('.m3u8') }),
    finderAdd() {}, finderStop() {} };
  const storage = new Map();
  const ctx = { $, el, state, api, URL, crypto, foundVideos, clearInterval, setInterval() {}, MAX_TILES: 9,
    localStorage: { getItem: k => storage.get(k), setItem: (k,v) => storage.set(k,v) },
    addTile(key) { state.watching.push({ key }); }, toast() {} };
  const script = fs.readFileSync(require.resolve('../src/renderer/finder'), 'utf8');
  vm.runInNewContext(script, ctx);
  assert.equal(ctx.finderAddress('example.org/path').href, 'https://example.org/path');
  for (const bad of ['file:///video.mp4', 'javascript:alert(1)', 'https://user:pw@mail.example/', 'https://']) {
    assert.equal(ctx.finderAddress(bad), null);
  }
  const submit = async value => {
    $('#finderUrl').value = value;
    await $('#finderForm').onsubmit({ preventDefault() {} });
  };
  await submit('live wildlife & birds');
  const view = $('#finderPage').kids[0];
  assert.equal(new URL(view.src).searchParams.get('q'), 'live wildlife & birds');
  view['dom-ready']();
  publish('test', results);
  $('#finderAll').onclick();
  api.finderRescan = async id => {
    assert.equal(id, 'test');
    publish(id, [...results, ...frameResults]);
    return 'partial';
  };
  assert.equal($('#finderRescan').disabled, false);
  await $('#finderRescan').onclick();
  assert.match($('#finderStatus').textContent, /Some frames.*Found 3 new videos/);
  assert.equal($('#finderPage').kids[0], view);
  assert.equal($('#finderAdd').textContent, 'Add 2 to Multiview');
  await submit('example.org');
  assert.equal($('#finderAdd').textContent, 'Add 2 to Multiview');
  assert.equal($('#finderBack').disabled, false);
  $('#finderStar').onclick();
  assert.deepEqual(JSON.parse(storage.get('finderBookmarks')), [['https://example.org/', 'My videos']]);
  $('#finderBack').onclick();
  assert.equal(new URL($('#finderUrl').value).hostname, 'html.duckduckgo.com');
  $('#finder').close();
  nodes.clear();
  vm.runInNewContext(script, { ...ctx });
  const bookmark = $('#finderBookmarks').kids[1];
  await bookmark.kids[0].onclick();
  assert.equal($('#finderUrl').value, 'https://example.org/');
  bookmark.kids[1].onclick();
  assert.equal(storage.get('finderBookmarks'), '[]');
  $('#finder').close();
  $('#finderUrl').value = base + 'master.m3u8';
  await $('#finderForm').onsubmit({ preventDefault() {} });
  publish('stale', results);
  assert.equal($('#finderList').kids.length, 0);
  publish('test', results);
  $('#finderAll').onclick();
  assert.equal($('#finderAdd').textContent, 'Add 2 to Multiview');
  const select = $('#finderList').kids[0].kids[2].kids[0];
  select.onchange({ target: { value: '720' } });
  $('#finderAdd').onclick();
  assert.equal(state.watching.length, 9);
  assert.equal(foundVideos.size, 2);
  assert.equal([...foundVideos.values()][0].media.height, 720);
  state.watching.pop();
  await submit('example.org/watch');
  const page = $('#finderPage').kids[0];
  page['dom-ready']();
  page['media-started-playing']();
  assert.match($('#finderStatus').textContent, /Add page as tile/);
  assert.equal($('#finderCount').textContent, '1 web player');
  assert.equal($('#finderList').kids.length, 1);
  api.finderRescan = async () => 'partial';
  await $('#finderRescan').onclick();
  assert.match($('#finderStatus').textContent, /Some frames.*Add page as tile/);
  api.finderRescan = async () => 'closed';
  await $('#finderRescan').onclick();
  assert.match($('#finderStatus').textContent, /Scanner disconnected/);
  assert.equal($('#finderPageTile').hidden, false);
  $('#finderPageTile').onclick();
  const fallback = foundVideos.get(state.watching.at(-1).key);
  assert.equal(fallback.media.type, 'page');
  assert.equal(fallback.media.focus, false);
  assert.equal(fallback.media.url, 'https://example.org/watch');
  const player = { levels: [{height: 720}, {height: 1080}], autoLevelEnabled: false };
  ctx.applyQuality(player, 720);
  assert.equal(player.currentLevel, 0);
  ctx.applyQuality(player, 0);
  assert.equal(player.currentLevel, -1);
  assert.equal(player.capLevelToPlayerSize, true);
  console.log('Video Finder detection, grouping, selection and quality tests passed');
}
run().catch(err => { console.error(err); process.exitCode = 1; });
