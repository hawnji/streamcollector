// iptv-org (https://github.com/iptv-org/iptv): a community list of publicly
// available TV streams. We read its public API (iptv-org.github.io/api) and
// keep only channels that:
//   - are not on iptv-org's blocklist (channels removed for copyright/DMCA or
//     adult content),
//   - have not closed,
//   - are not marked adult (NSFW), unless the user turns that on.
const { request } = require('../sources/util');

const API = 'https://iptv-org.github.io/api';
const FILES = ['channels', 'streams', 'feeds', 'logos', 'blocklist', 'countries', 'categories', 'languages'];

async function fetchApi() {
  const out = {};
  await Promise.all(FILES.map(async f => {
    const res = await request(`${API}/${f}.json`, { headers: { Accept: 'application/json' }, timeoutMs: 90000 });
    out[f] = await res.json();
  }));
  return out;
}

const qualityRank = q => parseInt(q, 10) || 0;

// Turn the API files into a compact list of channels with their streams.
function buildIndex(d, now = Date.now()) {
  const blocked = new Set((d.blocklist || []).map(b => b.channel));
  const feeds = new Map(); // `${channel}@${feed}` -> feed, plus `${channel}@` -> main feed
  for (const f of d.feeds || []) {
    feeds.set(`${f.channel}@${f.id}`, f);
    if (f.is_main || !feeds.has(`${f.channel}@`)) feeds.set(`${f.channel}@`, f);
  }
  const logos = new Map();
  for (const l of d.logos || []) {
    if (l.feed || !l.url || l.in_use === false) continue;
    const prev = logos.get(l.channel);
    // Prefer wide PNG logos, which fit the cards.
    const score = (l.format === 'PNG' || l.format === 'SVG' ? 2 : 1) + ((l.width || 0) >= (l.height || 0) ? 1 : 0);
    if (!prev || score > prev.score) logos.set(l.channel, { url: l.url, score });
  }
  const channels = new Map((d.channels || []).map(c => [c.id, c]));
  const byChannel = new Map();
  for (const s of d.streams || []) {
    if (!s.channel || !s.url || blocked.has(s.channel) || !/^https?:\/\//i.test(s.url)) continue;
    const c = channels.get(s.channel);
    if (!c) continue;
    if (c.closed && Date.parse(c.closed) < now) continue;
    let e = byChannel.get(c.id);
    if (!e) {
      const main = feeds.get(`${c.id}@`);
      e = {
        id: c.id,
        name: c.name,
        country: c.country || '',
        categories: c.categories || [],
        languages: new Set(main ? main.languages || [] : []),
        nsfw: !!c.is_nsfw,
        logo: (logos.get(c.id) || {}).url || null,
        website: c.website || null,
        streams: [],
      };
      byChannel.set(c.id, e);
    }
    const feed = feeds.get(`${c.id}@${s.feed || ''}`);
    if (feed) (feed.languages || []).forEach(l => e.languages.add(l));
    e.streams.push({
      url: s.url,
      quality: s.quality || '',
      labels: s.labels || [],
      userAgent: s.user_agent || '',
      referrer: s.referrer || '',
    });
  }
  const entries = [...byChannel.values()].map(e => {
    e.languages = [...e.languages];
    // Best first: not geo-blocked, 24/7, highest quality.
    e.streams.sort((a, b) =>
      (a.labels.includes('Geo-blocked') - b.labels.includes('Geo-blocked')) ||
      (a.labels.includes('Not 24/7') - b.labels.includes('Not 24/7')) ||
      qualityRank(b.quality) - qualityRank(a.quality));
    return e;
  }).sort((a, b) => a.name.localeCompare(b.name));

  const used = { countries: new Map(), categories: new Map(), languages: new Map() };
  let adultCount = 0;
  for (const e of entries) {
    if (e.nsfw) { adultCount++; continue; } // counts shown for the default (adult channels hidden)
    used.countries.set(e.country, (used.countries.get(e.country) || 0) + 1);
    e.categories.forEach(c => used.categories.set(c, (used.categories.get(c) || 0) + 1));
    e.languages.forEach(l => used.languages.set(l, (used.languages.get(l) || 0) + 1));
  }
  const pick = (list, key, map, label) => (list || []).filter(x => map.has(x[key]))
    .map(x => ({ id: x[key], name: label(x), count: map.get(x[key]) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return {
    entries,
    countries: pick(d.countries, 'code', used.countries, x => `${x.flag ? `${x.flag} ` : ''}${x.name}`),
    categories: pick(d.categories, 'id', used.categories, x => x.name),
    languages: pick(d.languages, 'code', used.languages, x => x.name),
    adultCategory: { id: ADULT, name: ADULT_NAME, count: adultCount, adult: true },
    blockedCount: blocked.size,
  };
}

const MAX_CHANNELS = 3000;
// Adult channels are grouped under this pseudo category (only offered and
// loaded when "Show adult (NSFW) channels" is ticked).
const ADULT = 'adult-nsfw';
const ADULT_NAME = 'Adult (NSFW)';

// Channels matching the user's filters. With no filter chosen, nothing loads.
function filterEntries(index, f = {}) {
  const countries = new Set(f.countries || []);
  const categories = new Set(f.categories || []);
  const languages = new Set(f.languages || []);
  if (!f.nsfw) categories.delete(ADULT);
  if (!countries.size && !categories.size && !languages.size) return { list: [], needsFilter: true };
  const list = index.entries.filter(e =>
    (f.nsfw || !e.nsfw) &&
    (!countries.size || countries.has(e.country)) &&
    (!categories.size || e.categories.some(c => categories.has(c)) || (e.nsfw && categories.has(ADULT))) &&
    (!languages.size || e.languages.some(l => languages.has(l))));
  return { list: list.slice(0, MAX_CHANNELS), total: list.length, capped: list.length > MAX_CHANNELS };
}

module.exports = { fetchApi, buildIndex, filterEntries, MAX_CHANNELS, ADULT, ADULT_NAME };
