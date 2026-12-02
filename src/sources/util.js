// Shared helpers for source adapters.
const crypto = require('crypto');

// The fetch function is injected by the main process (Electron's net.fetch,
// which uses Windows' own network/proxy settings). Tests inject a mock.
let fetchImpl = (...args) => fetch(...args);
function setFetch(fn) { fetchImpl = fn; }

async function request(url, { method = 'GET', headers = {}, body, timeoutMs = 15000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { method, headers, body, signal: ctrl.signal });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} from ${new URL(url).host}`);
      err.status = res.status;
      throw err;
    }
    return res;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`Timed out contacting ${new URL(url).host}`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function getJson(url, opts = {}) {
  const res = await request(url, { ...opts, headers: { Accept: 'application/json', ...(opts.headers || {}) } });
  return res.json();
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

module.exports = { setFetch, request, getJson, uuid, chunk, currentProgram };
