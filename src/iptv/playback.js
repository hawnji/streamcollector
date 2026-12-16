// Headers belong to a playback attempt, never to every tile on a CDN.
const { randomUUID } = require('crypto');
const rules = new Map();
const requests = new Map();

function register({ headerRule, ...result }) {
  if (!headerRule) return result;
  const token = randomUUID();
  rules.set(token, headerRule);
  return { ...result, playbackToken: token };
}

function redirect({ id, url, resourceType }) {
  if (resourceType !== 'media') return {};
  const match = /[?&]scplay=([a-f0-9-]{36})$/.exec(url);
  if (!match || !rules.has(match[1])) return {};
  requests.set(id, match[1]);
  return { redirectURL: url.slice(0, match.index) };
}

function apply({ id, requestHeaders }, host) {
  // Accept is CORS-safelisted. Remove the internal marker before sending.
  const key = Object.keys(requestHeaders).find(k => k.toLowerCase() === 'accept');
  const match = key && /^application\/x-sc-([a-f0-9-]{36})$/.exec(requestHeaders[key]);
  if (match) {
    requestHeaders[key] = '*/*';
    requests.set(id, match[1]);
  }
  const rule = rules.get(requests.get(id));
  if (!rule || !(host === rule.hostSuffix || host.endsWith('.' + rule.hostSuffix))) return;
  for (const [name, value] of Object.entries(rule.headers)) {
    const existing = Object.keys(requestHeaders).find(k => k.toLowerCase() === name.toLowerCase());
    requestHeaders[existing || name] = value;
  }
}

module.exports = {
  register, redirect, apply,
  finish: id => requests.delete(id),
  release: token => rules.delete(token),
  clear() { rules.clear(); requests.clear(); },
};
