'use strict';
const { AD_HOSTS, isDrm } = require('./siteScan');

function webAddress(value, base) {
  try {
    const u = new URL(value, base);
    if (/^https?:$/.test(u.protocol) && !u.username && !u.password) return u.href;
  } catch (_) {}
}

function format(url, mime = '') {
  const u = new URL(url);
  if (AD_HOSTS.test(u.hostname)) return;
  if (/mpegurl/i.test(mime) || /\.m3u8(?:$|\/)/i.test(u.pathname) ||
      /[?&](?:format|type|ext)=(?:hls|m3u8)(?:&|$)/i.test(u.search)) return 'HLS';
  if (/\.(m4s|ts|cmfv|cmfa|m4a)$|\/(init|segment|chunk|frag)[-_.\d]*\.mp4$/i.test(u.pathname)) return;
  if (/^video\/webm/i.test(mime) || /\.webm$/i.test(u.pathname)) return 'WebM';
  if (/^video\/mp4/i.test(mime) || /\.mp4$/i.test(u.pathname)) return 'MP4';
  if (/^video\/(?:quicktime|ogg|x-m4v|unknown)\b/i.test(mime) || /\.(mov|ogv|m4v)$/i.test(u.pathname)) return 'Video';
}

// Runs separately in each frame, including third-party embedded players.
function frameSources() {
  const list = [];
  for (const v of document.querySelectorAll('video')) {
    const label = v.title || v.getAttribute('aria-label') || '';
    for (const s of [v, ...v.querySelectorAll('source')]) {
      const url = s.currentSrc || s.src;
      if (/^https?:/i.test(url)) list.push({ url, label, mime: s.type || 'video/unknown' });
      if (list.length >= 60) return list;
    }
  }
  // Cached and worker-served playlists may only appear in Resource Timing.
  for (const entry of performance.getEntriesByType('resource').slice(-300)) {
    if (/\.m3u8(?:[/?#]|$)|\.webm(?:[?#]|$)|\.mp4(?:[?#]|$)/i.test(entry.name)) {
      list.push({ url: entry.name });
      if (list.length >= 60) break;
    }
  }
  return list;
}

async function collectFrame(frame, scan) {
  try {
    const rows = await frame.executeJavaScript('(' + frameSources.toString() + ')()');
    if (!Array.isArray(rows)) return false;
    for (const row of rows.slice(0, 60)) {
      if (typeof row?.url === 'string') scan.add(row.url, String(row.mime || ''), String(row.label || '').slice(0, 100));
    }
    return true;
  } catch (_) { return false; } // A frame may have navigated or been removed.
}

// Report results from responsive frames even when another player never loads.
function frameCollector(guest, scan, waitMs = 1800) {
  const pending = new WeakMap();
  function check(frame) {
    if (pending.has(frame)) return pending.get(frame);
    let timer;
    const task = Promise.race([
      collectFrame(frame, scan),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), waitMs); }),
    ]).finally(() => {
      clearTimeout(timer);
      pending.delete(frame);
    });
    pending.set(frame, task);
    return task;
  }
  return async () => {
    if (guest.isDestroyed()) return 'detached';
    try {
      const root = guest.mainFrame;
      const frames = new Set([root, ...root.framesInSubtree]);
      const results = await Promise.all([...frames].map(check));
      if (results.every(Boolean)) return 'complete';
      return results.some(Boolean) ? 'partial' : 'unavailable';
    } catch (_) { return 'unavailable'; }
  };
}

function parseManifest(text, base) {
  if (!/^\s*#EXTM3U/.test(text)) throw Error('Invalid playlist');
  const variants = [], tracks = [], heights = new Set();
  let pending;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('#EXT-X-STREAM-INF:')) pending = line;
    else if (line.startsWith('#EXT-X-MEDIA:')) {
      const uri = line.match(/\bURI="([^"]+)"/)?.[1];
      if (uri) tracks.push(webAddress(uri, base));
    } else if (pending && line && !line.startsWith('#')) {
      const url = webAddress(line, base);
      if (url) {
        variants.push(url);
        const height = Number(pending.match(/\bRESOLUTION=\d+x(\d+)/i)?.[1]);
        if (height) heights.add(height);
      }
      pending = null;
    }
  }
  const master = /#EXT-X-STREAM-INF:/.test(text);
  return {
    variants, tracks: tracks.filter(Boolean), heights: [...heights].sort((a,b) => b-a),
    kind: master ? 'Adaptive' : /#EXT-X-ENDLIST/.test(text) ? 'Recorded' : 'Live',
    blocked: isDrm(text),
  };
}

// Inspect only manifests, never buffer an entire video in the main process.
async function inspect(url, fetch, signal) {
  const res = await fetch(url, { signal, credentials: 'omit' });
  if (!res.ok || !res.body) throw Error('Playlist unavailable');
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 1024 * 1024) throw Error('Playlist too large');
      chunks.push(value);
    }
    return parseManifest(Buffer.concat(chunks).toString(), res.url || url);
  } finally { await reader.cancel().catch(() => {}); }
}

function createFinder(fetch, publish) {
  const items = new Map(), children = new Set(), queue = [];
  const active = new Set();
  let closed = false;

  function update() {
    if (!closed) publish([...items.values()].filter(i => !children.has(i.url)));
  }
  async function next() {
    if (closed || !queue.length || active.size >= 4) return;
    const item = queue.shift();
    const ctrl = new AbortController();
    active.add(ctrl);
    const timeout = setTimeout(() => ctrl.abort(), 10000);
    try {
      const { variants, tracks, ...meta } = await inspect(item.url, fetch, ctrl.signal);
      for (const url of [...variants, ...tracks]) if (url !== item.url) children.add(url);
      if (variants.length && !meta.blocked) {
        try {
          const child = await inspect(variants[0], fetch, ctrl.signal);
          meta.kind = child.kind;
          meta.blocked = child.blocked;
        } catch (_) { /* Keep the master available for preview. */ }
      }
      Object.assign(item, meta);
    } catch (_) { item.kind = 'Unverified'; }
    finally {
      clearTimeout(timeout);
      active.delete(ctrl);
      update();
      next();
    }
  }
  function add(value, mime = '', label = '') {
    const url = webAddress(value);
    if (!url || closed || children.has(url)) return;
    if (items.has(url)) {
      if (label && !items.get(url).label) { items.get(url).label = label; update(); }
      return;
    }
    const fmt = format(url, mime);
    if (!fmt || items.size >= 60) return;
    const item = { url, label, format: fmt, type: fmt === 'HLS' ? 'hls' : 'file',
      kind: fmt === 'HLS' ? 'Checking…' : 'File', heights: [] };
    items.set(url, item);
    update();
    if (item.type === 'hls') { queue.push(item); next(); }
  }
  function retryUnverified() {
    for (const item of items.values()) {
      if (item.kind !== 'Unverified' || children.has(item.url)) continue;
      item.kind = 'Checking…';
      queue.push(item);
      next();
    }
    update();
  }
  return { add, retryUnverified, close() { closed = true; for (const c of active) c.abort(); } };
}
module.exports = { createFinder, webAddress, format, parseManifest, frameCollector };
