// IPTV stream health: checks streams in the background, keeps a short history
// per stream address, and tells temporary trouble apart from dead links.
//
// A check is small and polite: the playlist (.m3u8), one variant playlist if
// it is a master playlist, and the first 64 KB of one segment. At most
// CONCURRENCY checks run at once, never two on the same host at a time, with
// a pause between requests to a host, and each run checks at most RUN_LIMIT
// streams that are due. A stream is due again after the check interval (6–12
// hours, a setting); dead streams only every 2 days.
//
// Status of a stream:
//   ok       - the last check (or playback) worked
//   failing  - it failed recently, but not long enough to call it dead
//   dead     - it failed DEAD_FAILS times in a row over at least DEAD_AFTER
//   unknown  - not checked yet
const fs = require('fs');
const crypto = require('crypto');
const { request } = require('../sources/util');

const HOUR = 3600 * 1000;
const DEAD_FAILS = 4;
const DEAD_AFTER = 48 * HOUR;
const RECHECK = { dead: 48 * HOUR, unknown: 0 };
const DEFAULT_EVERY = 6 * HOUR;
const FORGET_AFTER = 30 * 24 * HOUR; // drop records of streams no longer listed
const CONCURRENCY = 3;
const HOST_GAP = 1500;
const RUN_LIMIT = 5000;
const TIMEOUT = 12000;
const MAX_BYTES = 64 * 1024;

const idOf = url => crypto.createHash('sha1').update(url).digest('hex').slice(0, 16);
const hostOf = u => { try { return new URL(u).hostname; } catch (_) { return ''; } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Read at most `max` bytes of a response, then stop the download.
async function readSome(res, max = MAX_BYTES) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const parts = [];
    let n = 0;
    while (n < max) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(Buffer.from(value));
      n += value.length;
    }
    try { await reader.cancel(); } catch (_) {}
    return Buffer.concat(parts).slice(0, max);
  }
  if (typeof res.arrayBuffer === 'function') return Buffer.from(await res.arrayBuffer()).slice(0, max);
  return Buffer.from(String(await res.text())).slice(0, max);
}

function reasonOf(e) {
  if (e.status === 403 || e.status === 401) return `refused (HTTP ${e.status}, may be region-limited)`;
  if (e.status) return `HTTP ${e.status}`;
  if (/timed out/i.test(e.message)) return 'no answer (timed out)';
  return e.message || 'network error';
}

// One check of one stream. Resolves to {ok, ms, error?}.
async function probe(stream, fetchOpts = {}) {
  const headers = { Accept: '*/*' };
  if (stream.userAgent) headers['User-Agent'] = stream.userAgent;
  if (stream.referrer) headers.Referer = stream.referrer;
  const get = (url, extra) => request(url, { headers: { ...headers, ...extra }, timeoutMs: fetchOpts.timeoutMs || TIMEOUT });
  const started = Date.now();
  try {
    if (/\.(mp4|webm|mkv|ogv|mp3|aac)(\?|$)/i.test(stream.url)) {
      await readSome(await get(stream.url, { Range: 'bytes=0-65535' }));
      return { ok: true, ms: Date.now() - started };
    }
    let url = stream.url;
    let text = (await readSome(await get(url))).toString('utf8');
    if (!/#EXTM3U/.test(text.slice(0, 1024))) {
      // Not an HLS playlist (e.g. DASH or a plain stream): an answer is enough.
      return { ok: true, ms: Date.now() - started };
    }
    const uris = t => t.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
    if (/#EXT-X-STREAM-INF/.test(text)) {
      const variant = uris(text)[0];
      if (!variant) throw new Error('empty playlist');
      url = new URL(variant, url).href;
      text = (await readSome(await get(url))).toString('utf8');
    }
    const seg = uris(text)[0];
    if (!seg) throw new Error('playlist has no video segments');
    await readSome(await get(new URL(seg, url).href, { Range: 'bytes=0-65535' }), 16 * 1024);
    return { ok: true, ms: Date.now() - started };
  } catch (e) {
    return { ok: false, ms: Date.now() - started, error: reasonOf(e) };
  }
}

class HealthStore {
  constructor(file, { now = () => Date.now(), log = () => {} } = {}) {
    this.file = file;
    this.now = now;
    this.log = log;
    this.data = {};
    try { this.data = JSON.parse(fs.readFileSync(file, 'utf8')).streams || {}; } catch (_) {}
    this.saveTimer = null;
    this.running = false;
    this.progress = { running: false, done: 0, total: 0, lastRun: null };
  }

  save(now = false) {
    clearTimeout(this.saveTimer);
    const write = () => { try { fs.writeFileSync(this.file, JSON.stringify({ streams: this.data })); } catch (e) { this.log(`health save failed: ${e.message}`); } };
    if (now) write(); else this.saveTimer = setTimeout(write, 2000);
  }

  get(url) { return this.data[idOf(url)] || null; }

  status(url) {
    const r = this.get(url);
    if (!r) return 'unknown';
    if (!r.fails) return 'ok';
    if (r.fails >= DEAD_FAILS && this.now() - r.firstFailAt >= DEAD_AFTER) return 'dead';
    return 'failing';
  }

  // What the UI shows for one stream.
  info(url) {
    const r = this.get(url);
    const status = this.status(url);
    if (!r) return { status };
    return { status, checkedAt: r.checkedAt, okAt: r.okAt || null, error: r.fails ? r.error : null, fails: r.fails, ms: r.ms || null };
  }

  // 0 (dead) to 3 (working); faster answers rank higher among equals.
  score(url) {
    const s = this.status(url);
    const base = { ok: 3, unknown: 2, failing: 1, dead: 0 }[s];
    const r = this.get(url);
    return base + (s === 'ok' && r && r.ms ? Math.max(0, 0.5 - r.ms / 40000) : 0);
  }

  record(url, result, via = 'check') {
    const id = idOf(url);
    const now = this.now();
    const r = this.data[id] || { url, fails: 0, history: [] };
    r.url = url;
    r.checkedAt = now;
    r.seenAt = now;
    if (result.ok) {
      r.fails = 0;
      r.firstFailAt = null;
      r.okAt = now;
      r.error = null;
      if (result.ms) r.ms = result.ms;
    } else {
      if (!r.fails) r.firstFailAt = now;
      r.fails += 1;
      r.error = result.error || 'failed';
    }
    r.history = [...(r.history || []), [now, result.ok ? 1 : 0, via === 'play' ? 'p' : 'c']].slice(-12);
    this.data[id] = r;
    this.save();
    return this.status(url);
  }

  // Due for a check: after `every` (minus 10 minutes, so a run on schedule
  // picks it up), dead ones only every 2 days.
  due(url, every = DEFAULT_EVERY) {
    const r = this.get(url);
    if (!r) return true;
    const st = this.status(url);
    const gap = st in RECHECK ? RECHECK[st] : every - 10 * 60 * 1000;
    return this.now() - r.checkedAt >= gap;
  }

  // Mark streams that are still listed, forget old ones that are not.
  touch(urls) {
    const now = this.now();
    for (const u of urls) { const r = this.get(u); if (r) r.seenAt = now; }
    for (const [id, r] of Object.entries(this.data)) if (now - (r.seenAt || 0) > FORGET_AFTER) delete this.data[id];
    this.save();
  }

  // Check the streams that are due (oldest first), politely.
  async run(streams, { limit = RUN_LIMIT, every = DEFAULT_EVERY, force = false, onProgress = () => {}, probeFn = probe, gap = HOST_GAP } = {}) {
    if (this.running) return this.progress;
    const seen = new Set();
    const todo = [];
    for (const s of streams) {
      if (!s || !s.url || seen.has(s.url)) continue;
      seen.add(s.url);
      if (force || this.due(s.url, every)) todo.push(s);
    }
    todo.sort((a, b) => ((this.get(a.url) || {}).checkedAt || 0) - ((this.get(b.url) || {}).checkedAt || 0));
    const list = todo.slice(0, limit);
    this.running = true;
    this.progress = { running: true, done: 0, total: list.length, lastRun: this.progress.lastRun, ok: 0, failed: 0 };
    onProgress(this.progress);
    const busy = new Set();
    const lastHit = new Map();
    let i = 0;
    const worker = async () => {
      while (this.running) {
        // Next stream whose host isn't being checked right now.
        const at = list.findIndex((s, k) => k >= i && s && !busy.has(hostOf(s.url)));
        if (at < 0) { if (i >= list.length || list.slice(i).every(x => !x)) return; await sleep(200); continue; }
        const s = list[at];
        list[at] = null;
        while (i < list.length && !list[i]) i++;
        const host = hostOf(s.url);
        busy.add(host);
        const wait = (lastHit.get(host) || 0) + gap - Date.now();
        if (wait > 0) await sleep(wait);
        const res = await probeFn(s);
        lastHit.set(host, Date.now());
        busy.delete(host);
        this.record(s.url, res);
        this.progress.done++;
        this.progress[res.ok ? 'ok' : 'failed']++;
        onProgress(this.progress);
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    this.running = false;
    this.progress = { ...this.progress, running: false, lastRun: this.now() };
    this.save(true);
    onProgress(this.progress);
    return this.progress;
  }

  stop() { this.running = false; }
}

module.exports = { HealthStore, probe, readSome, DEAD_FAILS, DEAD_AFTER, RECHECK };
