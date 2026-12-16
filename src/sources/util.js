// Shared helpers for source adapters.
const crypto = require('crypto');

// The fetch function is injected by the main process (Electron's net.fetch,
// which uses Windows' own network/proxy settings). Tests inject a mock.
let fetchImpl = (...args) => fetch(...args);
function setFetch(fn) { fetchImpl = fn; }

async function request(url, { method = 'GET', headers = {}, body, timeoutMs = 15000, read = res => res.json() } = {}) {
  const ctrl = new AbortController();
  // Use a single deadline for response headers and body consumption.
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('Timed out contacting ' + new URL(url).host));
      ctrl.abort();
    }, timeoutMs);
  });
  async function download() {
    const res = await fetchImpl(url, { method, headers, body, signal: ctrl.signal });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} from ${new URL(url).host}`);
      err.status = res.status;
      const ra = res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
      if (ra) err.retryAfter = /^\d+$/.test(ra) ? Number(ra) * 1000 : Math.max(0, Date.parse(ra) - Date.now()) || null;
      throw err;
    }
    return read(res);
  }
  try {
    return await Promise.race([download(), deadline]);
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`Timed out contacting ${new URL(url).host}`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function getJson(url, opts = {}) {
  return request(url, { ...opts, headers: { Accept: 'application/json', ...(opts.headers || {}) } });
}

function uuid() { return crypto.randomUUID(); }

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// Pick the program airing "now" from a list with start/stop times.
function currentProgram(programs, startKey, stopKey, now = Date.now()) {
  if (!Array.isArray(programs)) return null;
  return programs.find(p => {
    const s = Date.parse(p[startKey]);
    const e = Date.parse(p[stopKey]);
    return s <= now && now < e;
  }) || null;
}

// Find `marker` in a page and parse the JSON array/object that follows it.
function extractJsonAfter(text, marker) {
  const at = text.indexOf(marker);
  if (at < 0) return null;
  let i = at + marker.length;
  while (/\s/.test(text[i])) i++;
  const start = i;
  let depth = 0;
  let inStr = false;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (ch === '\\') i++;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(text.slice(start, i + 1)); } catch (_) { return null; }
      }
    }
  }
  return null;
}

// Normalize a schedule to [{title, subtitle, start, end}] (times in ms),
// keeping programs that end after `from` and start before `to`, sorted.
const GUIDE_HOURS = 6;
function toPrograms(items, pick, { from = Date.now() - 60 * 60 * 1000, to = Date.now() + (GUIDE_HOURS + 1) * 3600 * 1000 } = {}) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  return items.map(pick)
    .filter(p => p && p.title && Number.isFinite(p.start) && Number.isFinite(p.end) && p.end > p.start && p.end > from && p.start < to)
    .filter(p => (seen.has(p.start) ? false : seen.add(p.start)))
    .sort((a, b) => a.start - b.start)
    .slice(0, 40);
}

module.exports = { toPrograms, GUIDE_HOURS, extractJsonAfter, setFetch, request, getJson, uuid, chunk, currentProgram };
