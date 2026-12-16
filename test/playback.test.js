const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const playback = require('../src/iptv/playback');
const util = require('../src/sources/util');

async function test() {
  const resolve = name => playback.register({
    type: 'hls', url: 'https://cdn.example/' + name, alts: 1,
    headerRule: { hostSuffix: 'cdn.example', headers: { Referer: name } },
  });
  const a = resolve('first');
  const b = resolve('second');
  function headers(id, stream, host = 'cdn.example') {
    const requestHeaders = { Accept: stream ? 'application/x-sc-' + stream.playbackToken : '*/*' };
    playback.apply({ id, requestHeaders }, host);
    assert.equal(requestHeaders.Accept, '*/*');
    return requestHeaders;
  }
  assert.equal(headers(1, a).Referer, 'first');
  assert.equal(headers(2, b).Referer, 'second');
  assert.equal(headers(3, a, 'other.example').Referer, undefined);
  assert.equal(headers(4).Referer, undefined);
  const url = 'https://cdn.example/movie.mp4?signature=abc%2F123';
  assert.equal(playback.redirect({ id: 5, resourceType: 'media', url: url + '&scplay=' + b.playbackToken }).redirectURL, url);
  assert.equal(headers(5).Referer, 'second');
  playback.finish(5);
  assert.equal(headers(5).Referer, undefined);
  playback.release(a.playbackToken);
  assert.equal(headers(6, a).Referer, undefined);
  assert.equal(headers(7, b).Referer, 'second');

  // Exercise the real tile handlers with a simulated fatal error and a late timer.
  const code = fs.readFileSync(require.resolve('../src/renderer/app.js'), 'utf8');
  const section = (from, to) => code.slice(code.indexOf(from), code.indexOf(to, code.indexOf(from)));
  const noop = () => {};
  let fatal, timer, cleared;
  const reports = [];
  const w = { video: { removeAttribute: noop, load: noop, readyState: 0 }, key: 'iptv:example', muted: true };
  class Hls {
    static Events = { ERROR: 'error' };
    static ErrorTypes = { NETWORK_ERROR: 'net' };
    static isSupported() { return true; }
    constructor(options) {
      const xhr = { readyState: 1, setRequestHeader(k, v) { this[k] = v; } };
      options.xhrSetup(xhr, b.url);
      assert.equal(xhr.Accept, 'application/x-sc-' + b.playbackToken);
    }
    on(event, fn) { if (event === 'error') fatal = fn; }
    loadSource() {}
    attachMedia() {}
    destroy() {}
  }
  const ctx = {
    Hls, window: { Hls }, state: { watching: [w] },
    api: { iptvResolve: async () => b, iptvReport: (...args) => reports.push(args), iptvRelease: playback.release },
    isIptvKey: () => true, isVodKey: () => false, channelFor: noop,
    el: noop, overlay: noop, destroyPage: noop,
    setTimeout(fn) { timer = fn; return 123; }, clearTimeout(id) { cleared = id; },
  };
  vm.runInNewContext(section('function showFallback', 'function startFile') +
    section('async function tryRescan', '/* ---------- Page tiles'), ctx);
  await ctx.startPlayback(w);
  const error = { fatal: true, type: 'net', response: { code: 404 } };
  fatal(null, error);
  assert.equal(cleared, 123);
  timer();
  fatal(null, error);
  assert.equal(reports.length, 1);
  assert.equal(reports[0][2], false);
  assert.equal(headers(8, b).Referer, undefined);

  const titleUrl = 'https://watch.plex.tv/movie/example';
  const actions = new Map();
  let opened;
  ctx.channelFor = () => ({ vod: { source: 'plex', type: 'movie' }, webUrl: titleUrl });
  ctx.el = (tag, attrs, text) => { if (tag === 'button') actions.set(text, attrs.onclick); };
  ctx.startPage = (tile, url, gen, focus) => { opened = { url, gen, focus }; };
  ctx.showFallback(w, 'Plex could not load the video.');
  actions.get('Plex page in tile')();
  assert.deepEqual(opened, { url: titleUrl, gen: w.gen, focus: false });
  assert.equal(w.pageFail, null);
  assert.ok(actions.has('Open in browser ↗') && actions.has('Retry'));

  let signal;
  util.setFetch(async (_, opts) => {
    signal = opts.signal;
    return { ok: true, json: () => new Promise(resolve => setTimeout(resolve, 80)) };
  });
  await assert.rejects(util.getJson('https://cdn.example/list', { timeoutMs: 10 }), /Timed out/);
  assert.equal(signal.aborted, true);
  console.log('Playback isolation, failure reporting and timeout tests passed');
}

test().catch(e => { console.error(e); process.exitCode = 1; });
