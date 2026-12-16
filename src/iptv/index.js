// IPTV tab: iptv-org channels (filtered by country, category and language)
// and M3U playlists the user adds by web address or file, each with an
// optional XMLTV guide.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { request, GUIDE_HOURS } = require('../sources/util');
const org = require('./iptvorg');
const { parseM3U } = require('./m3u');
const { parseXmltv, decodeGuide } = require('./xmltv');
const { BUILTIN } = require('./builtin');
const { HealthStore } = require('./health');
const { buildM3U, buildXmltv } = require('./export');
const builtinOf = pl => (pl && pl.builtin ? BUILTIN.find(b => b.builtin === pl.builtin) : null);

const ORG_TTL = 24 * 3600 * 1000; // iptv-org updates its lists daily
const INDEX_FORMAT = 2; // bump when buildIndex's output changes
const PLAYLIST_TTL = 3 * 3600 * 1000;
const GUIDE_TTL = 3 * 3600 * 1000;
const MAX_GUIDE_BYTES = 300 * 1024 * 1024;

const BUILTIN_TTL = 12 * 3600 * 1000; // built-in lists change slowly; don't hammer GitHub

// github.com page and /raw/ links are rate-limited much harder than the raw
// file host, so point them straight at raw.githubusercontent.com.
function directUrl(url) {
  const m = String(url).trim().match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/(?:blob|raw)\/(.+?)(?:\?.*)?$/i);
  return m ? `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}` : String(url).trim();
}

const wait = ms => new Promise(r => setTimeout(r, ms));
// Download, waiting and retrying (twice at most) when the server says it is
// busy or rate-limited (HTTP 429/503), as its Retry-After header asks.
async function download(url, opts, { waits = [2000, 6000], maxWait = 15000 } = {}) {
  for (let i = 0; ; i++) {
    try {
      return await request(url, opts);
    } catch (e) {
      if (![429, 503].includes(e.status) || i >= waits.length) throw friendly(e);
      await wait(Math.min(e.retryAfter || waits[i], maxWait));
    }
  }
}
function friendly(e) {
  if (e.status === 429) {
    const err = new Error(`${e.message.replace(/^HTTP 429 from /, '')} is limiting how often lists can be downloaded right now (HTTP 429). Try again in a few minutes.`);
    err.status = 429;
    return err;
  }
  return e;
}

// Duplicate detection. Two listings are the same channel when they share a
// guide ID (tvg-id), or when their cleaned-up names match: case, punctuation,
// quality tags (HD, FHD, 4K, 720p...), labels in brackets ([Geo-blocked],
// (Poland)...) and a trailing country code are ignored. Names only match
// when the two listings don't name different countries.
const QUALITY = /\b(hd|sd|fhd|uhd|hevc|h265|4k|8k|\d{3,4}[pi])\b/g;
const COUNTRY_CODES = new Set('us usa uk gb ca au nz ie in de at ch fr be nl lu it es pt br mx ar cl co pe ve pl cz sk hu ro bg gr tr ru ua by se no dk fi is ee lv lt hr si rs ba mk al me cy mt il ae sa qa kw eg ma dz tn ng za ke jp kr cn tw hk sg my ph id th vn pk bd'.split(' '));
function normName(name) {
  let n = String(name || '').toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/[Ⓐ-ⓩ]/g, ' ') // Ⓖ Ⓢ Ⓨ marks
    .replace(/\bnot 24\/7\b|\bgeo[- ]?blocked\b/g, ' ')
    .replace(QUALITY, ' ')
    .replace(/\.[a-z]{2}\b/g, ' ') // "cnn.us"
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  const words = n.split(' ');
  if (words.length > 1 && COUNTRY_CODES.has(words[words.length - 1])) words.pop();
  n = words.join('');
  return n;
}
// Where a listing is from: its country, or a playlist group that names a
// place (Free-TV groups by country, mjh by city) rather than a topic.
const TOPIC = /news|business|music|movie|film|cinema|documentar|kids|child|cartoon|anim|sport|entertain|relig|vod|general|lifestyle|cook|food|comedy|weather|shop|radio|cultur|educat|series|classic|outdoor|travel|auto|legislat|science|other|undefined|uncategor|\((en|ar|es|fr|de)\)/i;
const countryOf = c => {
  const place = c.country || (c.category && !TOPIC.test(c.category) ? c.category : '');
  return String(place).toLowerCase().replace(/^[^\p{L}]+/u, '').trim();
};

// Groups listings into channels: by tvg-id first, then by cleaned-up name.
function groupDuplicates(all) {
  const parent = all.map((_, i) => i);
  const find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const countries = all.map(c => new Set(countryOf(c) ? [countryOf(c)] : []));
  const join = (a, b, checkCountry) => {
    a = find(a); b = find(b);
    if (a === b) return;
    if (checkCountry && countries[a].size && countries[b].size && ![...countries[a]].some(x => countries[b].has(x))) return;
    if (b < a) [a, b] = [b, a]; // keep the first listing as the root
    parent[b] = a;
    countries[b].forEach(x => countries[a].add(x));
  };
  const byId = new Map();
  all.forEach((c, i) => {
    const id = String(c.tvgId || '').trim().toLowerCase().replace(/@.*$/, '');
    if (!id) return;
    if (byId.has(id)) join(byId.get(id), i, false); else byId.set(id, i);
  });
  const byName = new Map();
  all.forEach((c, i) => {
    const n = normName(c.name);
    if (n.length < 2) return;
    if (byName.has(n)) join(byName.get(n), i, true); else byName.set(n, i);
  });
  const groups = new Map();
  all.forEach((c, i) => {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(c);
  });
  return [...groups.keys()].sort((a, b) => a - b).map(r => groups.get(r));
}

const hash = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
const isWeb = u => typeof u === 'string' && /^https?:\/\//i.test(u.trim());
const titleCase = s => s.charAt(0).toUpperCase() + s.slice(1);

class IptvManager {
  constructor(ctx, dir) {
    this.ctx = ctx;
    this.dir = dir;
    try { fs.mkdirSync(path.join(dir, 'playlists'), { recursive: true }); } catch (_) {}
    this.index = null; // iptv-org index
    this.indexUpdated = 0;
    this.playlistCache = new Map(); // id -> {at, parsed}
    this.guideCache = new Map(); // url -> {at, text}
    this.byKey = new Map();
    this.status = {};
    this.health = new HealthStore(path.join(dir, 'health.json'), { log: m => ctx.log(m) });
    this.allChannels = []; // everything listed, dead channels included
    this.healthTimer = null;
  }

  settings() {
    const s = this.ctx.store.get('iptv') || {};
    const personal = (s.playlists || []).filter(p => !p.builtin);
    // Keep existing imports editable with their original IDs, guide and groups.
    const imported = new Set(personal.filter(p => p.url).map(p => directUrl(p.url)));
    return {
      org: { enabled: true, countries: [], categories: [], languages: [], nsfw: false, epgUrl: '', ...(s.org || {}) },
      // A personal copy takes precedence over its community preset.
      health: { auto: true, showDead: false, merge: true, interval: 6, ...(s.health || {}) },
      playlists: [
        ...BUILTIN.filter(b => !b.optIn || !imported.has(b.url)).map(b => {
          const saved = (s.playlists || []).find(p => p.builtin === b.builtin) || {};
          const enabled = b.optIn ? saved.enabled === true : saved.enabled !== false;
          return { id: b.id, builtin: b.builtin, name: b.name, url: b.url, about: b.about, fileName: null, epgUrl: '', enabled, groups: saved.groups || [] };
        }),
        ...personal,
      ],
    };
  }
  save(s) { this.ctx.store.set('iptv', s); }

  /* ----- iptv-org ----- */
  async loadIndex(force = false) {
    const file = path.join(this.dir, 'iptv-org.json');
    if (!this.index) {
      try {
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        // A list saved by an older version lacks newer fields (such as the
        // Adult category), so it is downloaded again.
        if (saved.format === INDEX_FORMAT) {
          this.index = saved.index;
          this.indexUpdated = saved.updated;
        }
      } catch (_) {}
    }
    if (this.index && !force && Date.now() - this.indexUpdated < ORG_TTL) return this.index;
    try {
      const data = await org.fetchApi();
      this.index = org.buildIndex(data);
      this.indexUpdated = Date.now();
      try { fs.writeFileSync(file, JSON.stringify({ format: INDEX_FORMAT, updated: this.indexUpdated, index: this.index })); } catch (_) {}
    } catch (e) {
      if (!this.index) throw e;
      this.ctx.log(`iptv-org refresh failed, using saved list: ${e.message}`);
      this.status.orgStale = e.message;
    }
    return this.index;
  }

  async orgOptions(force = false) {
    const index = await this.loadIndex(force);
    const s = this.settings().org;
    return {
      countries: index.countries, categories: index.categories, languages: index.languages,
      adultCategory: index.adultCategory || null,
      filters: s, updated: this.indexUpdated, channelCount: index.entries.length, blockedCount: index.blockedCount,
    };
  }

  setOrg(patch) {
    const s = this.settings();
    const clean = a => (Array.isArray(a) ? a.filter(x => typeof x === 'string').slice(0, 300) : undefined);
    const next = { ...s.org };
    if (patch.countries) next.countries = clean(patch.countries);
    if (patch.categories) next.categories = clean(patch.categories);
    if (patch.languages) next.languages = clean(patch.languages);
    if (typeof patch.nsfw === 'boolean') next.nsfw = patch.nsfw;
    if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
    if (typeof patch.epgUrl === 'string') {
      if (patch.epgUrl && !isWeb(patch.epgUrl)) throw new Error('The guide address must start with http:// or https://');
      next.epgUrl = patch.epgUrl.trim();
    }
    s.org = next;
    this.save(s);
    return next;
  }

  async orgChannels(force) {
    const s = this.settings().org;
    if (!s.enabled) return { channels: [], status: { id: 'org', name: 'iptv-org', ok: true, count: 0, off: true } };
    // Nothing chosen yet: don't download iptv-org's lists at all.
    const cats = s.nsfw ? s.categories : s.categories.filter(c => c !== org.ADULT);
    if (!(s.countries.length || cats.length || s.languages.length)) {
      return { channels: [], status: { id: 'org', name: 'iptv-org', ok: true, count: 0, needsFilter: true } };
    }
    const index = await this.loadIndex(force);
    const { list, total, capped, needsFilter } = org.filterEntries(index, s);
    const catName = new Map(index.categories.map(c => [c.id, c.name]));
    const countryName = new Map(index.countries.map(c => [c.id, c.name]));
    const channels = list.map(e => ({
      key: `iptv:org:${e.id}`,
      id: e.id,
      source: 'iptv-org',
      sourceName: 'iptv-org',
      name: e.name,
      category: e.nsfw ? org.ADULT_NAME : catName.get(e.categories[0]) || (e.categories[0] ? titleCase(e.categories[0]) : 'Other'),
      country: countryName.get(e.country) || e.country,
      logo: e.logo,
      tvgId: e.id,
      streams: e.streams,
      notes: [...new Set(e.streams[0] ? e.streams[0].labels : [])],
      playable: true,
      webUrl: e.website || 'https://iptv-org.github.io/',
    }));
    return {
      channels,
      epgUrl: s.epgUrl,
      status: { id: 'org', name: 'iptv-org', ok: true, count: channels.length, total, capped, needsFilter, stale: this.status.orgStale || null },
    };
  }

  /* ----- Playlists ----- */
  async readPlaylist(pl, force) {
    const hit = this.playlistCache.get(pl.id);
    const ttl = pl.builtin ? BUILTIN_TTL : PLAYLIST_TTL;
    // Built-in lists can't be refreshed by hand more than once every 10 minutes.
    const minAge = pl.builtin && force ? 10 * 60 * 1000 : ttl;
    if (hit && Date.now() - hit.at < minAge && (!force || pl.builtin)) return hit.parsed;
    const file = path.join(this.dir, 'playlists', `${pl.id}.m3u`);
    const saved = () => { try { return { text: fs.readFileSync(file, 'utf8'), at: fs.statSync(file).mtimeMs }; } catch (_) { return null; } };
    let text;
    let at = Date.now();
    let stale = null;
    if (pl.url) {
      const copy = saved();
      if (copy && !force && Date.now() - copy.at < ttl) ({ text, at } = copy); // saved copy still fresh (e.g. after a restart)
      else {
        try {
          const res = await download(directUrl(pl.url), { headers: { Accept: '*/*' }, timeoutMs: 60000, read: r => r.arrayBuffer() });
          text = decodeGuide(Buffer.from(res)); // plain or gzip (.m3u.gz)
          try { fs.writeFileSync(file, text); } catch (_) {}
        } catch (e) {
          if (!copy) throw e;
          ({ text, at } = copy); // keep using the last good copy
          stale = e.message;
        }
      }
    } else {
      text = fs.readFileSync(file, 'utf8');
    }
    const parsed = parseM3U(text);
    parsed.stale = stale;
    this.playlistCache.set(pl.id, { at: stale ? Date.now() - ttl + 5 * 60 * 1000 : at, parsed }); // after a failure, retry in 5 minutes
    return parsed;
  }

  // Add a playlist from a web address, or from a file's text.
  async addPlaylist({ name, url, text, fileName, epgUrl }) {
    const id = hash(`${url || fileName || ''}${Date.now()}`);
    const pl = { id, name: '', url: null, fileName: null, epgUrl: '' };
    if (epgUrl) {
      if (!isWeb(epgUrl)) throw new Error('The guide address must start with http:// or https://');
      pl.epgUrl = epgUrl.trim();
    }
    let parsed;
    if (url) {
      if (!isWeb(url)) throw new Error('The playlist address must start with http:// or https://');
      pl.url = directUrl(url);
      try { parsed = await this.readPlaylist(pl, true); } catch (e) { throw new Error(`Couldn't download the playlist: ${e.message}`); }
    } else if (typeof text === 'string') {
      parsed = parseM3U(text);
      if (parsed.entries.length) fs.writeFileSync(path.join(this.dir, 'playlists', `${id}.m3u`), text);
      pl.fileName = String(fileName || 'playlist.m3u');
      this.playlistCache.set(id, { at: Date.now(), parsed });
    } else throw new Error('Give a playlist address or choose a file.');
    if (!parsed.entries.length) throw new Error('No channels were found in that playlist. Check that it is an M3U playlist.');
    pl.name = String(name || '').trim() || (pl.url ? new URL(pl.url).hostname : pl.fileName.replace(/\.gz$/i, '').replace(/\.m3u8?$/i, ''));
    const s = this.settings();
    s.playlists.push(pl);
    this.save(s);
    return { playlist: pl, count: parsed.entries.length };
  }

  updatePlaylist(id, patch) {
    const s = this.settings();
    const pl = s.playlists.find(p => p.id === id);
    if (!pl) throw new Error('Playlist not found');
    if (Array.isArray(patch.groups)) pl.groups = patch.groups.filter(g => typeof g === 'string').slice(0, 500);
    if (pl.builtin) {
      if (typeof patch.enabled === 'boolean') pl.enabled = patch.enabled;
      this.save(s);
      return pl;
    }
    if (typeof patch.name === 'string' && patch.name.trim()) pl.name = patch.name.trim().slice(0, 100);
    if (typeof patch.epgUrl === 'string') {
      if (patch.epgUrl && !isWeb(patch.epgUrl)) throw new Error('The guide address must start with http:// or https://');
      pl.epgUrl = patch.epgUrl.trim();
    }
    if (typeof patch.enabled === 'boolean') pl.enabled = patch.enabled;
    if (typeof patch.url === 'string' && pl.url && directUrl(patch.url) !== pl.url) {
      if (!isWeb(patch.url)) throw new Error('The playlist address must start with http:// or https://');
      pl.url = directUrl(patch.url);
      this.playlistCache.delete(pl.id);
      try { fs.unlinkSync(path.join(this.dir, 'playlists', `${pl.id}.m3u`)); } catch (_) {}
    }
    this.save(s);
    return pl;
  }

  // The groups (group-title) in a playlist, for its ⚙ settings.
  async playlistGroups(id) {
    const pl = this.settings().playlists.find(p => p.id === id);
    if (!pl) throw new Error('Playlist not found');
    const parsed = await this.readPlaylist(pl, false);
    const b = builtinOf(pl);
    const counts = new Map();
    for (const e of parsed.entries) {
      if (b && !b.keep(e)) continue;
      const g = e.group || 'Other';
      counts.set(g, (counts.get(g) || 0) + 1);
    }
    return { playlist: pl, groups: [...counts].map(([name, count]) => ({ name, count })).sort((a, c) => a.name.localeCompare(c.name)) };
  }

  removePlaylist(id) {
    const s = this.settings();
    if (s.playlists.some(p => p.id === id && p.builtin)) throw new Error('Built-in playlists can be turned off but not removed.');
    s.playlists = s.playlists.filter(p => p.id !== id);
    this.save(s);
    this.playlistCache.delete(id);
    try { fs.unlinkSync(path.join(this.dir, 'playlists', `${id}.m3u`)); } catch (_) {}
  }

  async playlistChannels(pl, force) {
    const parsed = await this.readPlaylist(pl, force);
    const b = builtinOf(pl);
    const only = new Set(pl.groups || []); // groups picked with ⚙ (none = all)
    const seen = new Set();
    const channels = [];
    for (const e of parsed.entries) {
      const key = `iptv:pl:${pl.id}:${hash(e.url)}`;
      if (seen.has(key) || (b && !b.keep(e)) || (only.size && !only.has(e.group || 'Other'))) continue;
      seen.add(key);
      channels.push({
        key,
        id: key,
        source: `pl-${pl.id}`,
        sourceName: pl.name,
        name: e.name,
        category: e.group || 'Other',
        logo: isWeb(e.logo) ? e.logo : null,
        tvgId: e.tvgId,
        streams: [{ url: e.url, quality: '', labels: [], userAgent: e.userAgent, referrer: e.referrer }],
        playable: true,
        webUrl: null, // a playlist entry has no web page of its own
      });
    }
    // A guide address list (comma-separated) isn't supported; use the first.
    const epgUrl = b && b.noGuide ? '' : (pl.epgUrl || parsed.epgUrl || '').split(',')[0].trim();
    return { channels, epgUrl: isWeb(epgUrl) ? epgUrl : '', status: parsed.stale ? { stale: parsed.stale } : null };
  }

  /* ----- Guides ----- */
  async guideText(url, force) {
    const hit = this.guideCache.get(url);
    if (hit && !force && Date.now() - hit.at < GUIDE_TTL) return hit.text;
    const res = await request(url, { headers: { Accept: '*/*' }, timeoutMs: 180000, read: r => r.arrayBuffer() });
    const buf = Buffer.from(res);
    if (buf.length > MAX_GUIDE_BYTES) throw new Error('The guide file is too large');
    const text = decodeGuide(buf);
    this.guideCache.set(url, { at: Date.now(), text });
    return text;
  }

  async addPrograms(channels, epgUrl, force) {
    if (!epgUrl || !channels.length) return null;
    const text = await this.guideText(epgUrl, force);
    const wanted = new Set();
    const names = new Map();
    for (const c of channels) {
      const id = c.tvgId || c.key;
      wanted.add(id);
      names.set(c.name.toLowerCase(), id);
    }
    const now = Date.now();
    const progs = parseXmltv(text, { wanted, names, from: now - 3600 * 1000, to: now + (GUIDE_HOURS + 1) * 3600 * 1000 });
    let n = 0;
    for (const c of channels) {
      const p = progs.get(c.tvgId || c.key);
      if (p && p.length) { c.programs = p.slice(0, 40); n++; }
    }
    return n;
  }

  /* ----- Everything for the IPTV tab ----- */
  async load(force = false) {
    const s = this.settings();
    const sources = [];
    const all = [];
    const withGuide = async (job, base) => {
      let channels = [];
      try {
        const r = await job();
        channels = r.channels;
        const st = { ...base, ...(r.status || {}), ok: true, count: channels.length };
        if (base.kind === 'playlist') st.groupsPicked = ((s.playlists.find(p => p.id === base.id) || {}).groups || []).length;
        if (r.epgUrl && channels.length) {
          try { st.guideCount = await this.addPrograms(channels, r.epgUrl, force); } catch (e) { st.guideError = e.message; }
        }
        sources.push(st);
      } catch (e) {
        sources.push({ ...base, ok: false, count: 0, error: e.message });
      }
      all.push(...channels);
    };
    await Promise.all([
      withGuide(() => this.orgChannels(force), { id: 'org', name: 'iptv-org', kind: 'org', enabled: s.org.enabled }),
      ...s.playlists.map(pl => (pl.enabled === false
        ? Promise.resolve(sources.push({ id: pl.id, name: pl.name, kind: 'playlist', builtin: pl.builtin || null, about: pl.about || null, enabled: false, ok: true, count: 0, url: pl.url, fileName: pl.fileName, epgUrl: pl.epgUrl }))
        : withGuide(() => this.playlistChannels(pl, force), { id: pl.id, name: pl.name, kind: 'playlist', builtin: pl.builtin || null, about: pl.about || null, enabled: true, url: pl.url, fileName: pl.fileName, epgUrl: pl.epgUrl }))),
    ]);
    const order = ['org', ...s.playlists.map(p => p.id)];
    sources.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    all.sort((a, b) => order.indexOf(a.source === 'iptv-org' ? 'org' : a.source.slice(3)) - order.indexOf(b.source === 'iptv-org' ? 'org' : b.source.slice(3)));
    this.allChannels = all;
    this.health.touch(all.flatMap(c => c.streams.map(x => x.url)));
    const shown = this.applyHealth(all, s.health);
    for (const src of sources) src.deadCount = shown.dead.filter(c => c.sources.includes(src.name)).length;
    this.scheduleHealth();
    return { channels: shown.channels, sources, health: this.healthSummary(shown) };
  }

  /* ----- Stream health ----- */
  // Merge the same channel from several sources (one card, all its stream
  // addresses), put the healthiest address first, and hide dead channels
  // unless they're asked for.
  applyHealth(all, opts = this.settings().health) {
    const list = opts.merge ? groupDuplicates(all) : all.map(c => [c]);
    const byKey = new Map();
    const channels = [];
    const dead = [];
    let working = 0;
    let failing = 0;
    let unknown = 0;
    for (const g of list) {
      const streams = [];
      const seen = new Set();
      for (const c of g) for (const st of c.streams) {
        if (seen.has(st.url)) continue;
        seen.add(st.url);
        streams.push({ ...st, from: c.sourceName });
      }
      // Healthiest first; keep each source's own order among equals.
      const scored = streams.map((st, i) => ({ st, i, score: this.health.score(st.url) }));
      scored.sort((a, b) => b.score - a.score || a.i - b.i);
      const best = scored[0].st;
      // Name, key and logo stay those of the first source listing it, so the
      // card (and favorites or Multiview tiles) doesn't change between checks.
      const owner = g[0];
      const statuses = scored.map(x => this.health.status(x.st.url));
      const info = this.health.info(best.url);
      const merged = {
        ...owner,
        logo: owner.logo || (g.find(c => c.logo) || {}).logo || null,
        programs: owner.programs || (g.find(c => c.programs) || {}).programs,
        country: owner.country || (g.find(c => c.country) || {}).country,
        streams: scored.map(x => x.st),
        aliases: g.map(c => c.key),
        sources: [...new Set(g.map(c => c.sourceName))],
        health: {
          ...info,
          working: statuses.filter(x => x === 'ok').length,
          dead: statuses.filter(x => x === 'dead').length,
          total: statuses.length,
          from: best.from,
        },
      };
      merged.health.status = statuses.every(x => x === 'dead') ? 'dead' : info.status;
      if (merged.health.status === 'ok') working++;
      else if (merged.health.status === 'failing') failing++;
      else if (merged.health.status === 'unknown') unknown++;
      if (merged.health.status === 'dead') dead.push(merged);
      if (merged.health.status !== 'dead' || opts.showDead) channels.push(merged);
      for (const k of merged.aliases) byKey.set(k, merged);
    }
    this.byKey = byKey;
    return { channels, dead, working, failing, unknown, merged: all.length - list.length };
  }

  healthSummary(shown) {
    const s = this.settings().health;
    return {
      ...s,
      working: shown.working, failing: shown.failing, unknown: shown.unknown, dead: shown.dead.length,
      merged: shown.merged, progress: this.health.progress,
    };
  }

  setHealth(patch) {
    const s = this.settings();
    const h = { ...s.health };
    for (const k of ['auto', 'showDead', 'merge']) if (typeof patch[k] === 'boolean') h[k] = patch[k];
    if (patch.interval != null) h.interval = Math.min(12, Math.max(6, Math.round(Number(patch.interval)) || 6));
    const intervalChanged = h.interval !== s.health.interval;
    s.health = h;
    this.save(s);
    if (intervalChanged) { clearTimeout(this.healthTimer); this.healthTimer = null; }
    this.scheduleHealth();
    return h;
  }

  // Check due streams now (or every listed stream with force).
  async checkHealth({ force = false } = {}) {
    const streams = this.allChannels.flatMap(c => c.streams);
    const every = this.settings().health.interval * 3600 * 1000;
    return this.health.run(streams, { force, every, onProgress: p => this.ctx.notify && this.ctx.notify('iptv:health', p) });
  }

  // One merged playlist (and guide) of the given channels, for other players.
  // Dead channels and dead addresses are left out.
  exportPlaylist({ keys = [], backups = false, guideName = '' } = {}) {
    const seen = new Set();
    const channels = [];
    for (const k of keys) {
      const c = this.byKey.get(k);
      if (!c || seen.has(c) || (c.health && c.health.status === 'dead')) continue;
      seen.add(c);
      channels.push(c);
    }
    const isDead = url => this.health.status(url) === 'dead';
    const m3u = buildM3U(channels, { backups, guideName, isDead });
    const guide = guideName ? buildXmltv(channels.filter(c => c.streams.some(s => !isDead(s.url)))) : null;
    return { m3u: m3u.text, count: m3u.count, backups: m3u.backups, guide: guide && guide.text, programs: guide ? guide.programs : 0 };
  }

  // Playback in a tile counts as a check too.
  report(key, alt, ok, error) {
    const c = this.byKey.get(key);
    const st = c && c.streams[alt || 0];
    if (!st) return null;
    return this.health.record(st.url, { ok: !!ok, error: error ? String(error).slice(0, 200) : 'did not play here' }, 'play');
  }

  // Automatic checks: 2 minutes after the list loads, then every 6–12 hours
  // (the Stream health setting). Each run checks the streams that are due.
  scheduleHealth() {
    const auto = this.settings().health.auto;
    if (!auto) { clearTimeout(this.healthTimer); this.healthTimer = null; this.health.stop(); return; }
    if (this.healthTimer || this.ctx.noHealthTimer) return;
    const tick = async () => {
      try { if (this.allChannels.length) await this.checkHealth(); } catch (e) { this.ctx.log(`health check failed: ${e.message}`); }
      this.healthTimer = setTimeout(tick, this.settings().health.interval * 3600 * 1000);
    };
    this.healthTimer = setTimeout(tick, 2 * 60 * 1000);
  }

  // Stream number `alt` of a channel (channels can have several).
  resolve(key, alt = 0) {
    const c = this.byKey.get(key);
    if (!c) return { type: 'web', reason: 'This channel is no longer in the list. Refresh the IPTV tab.' };
    const s = c.streams[alt];
    if (!s) return { type: 'web', url: c.webUrl, reason: 'None of the stream addresses for this channel worked.' };
    let host = '';
    try { host = new URL(s.url).hostname; } catch (_) { return { type: 'web', url: c.webUrl, reason: 'The stream address is not valid.' }; }
    const headers = {};
    if (s.userAgent) headers['User-Agent'] = s.userAgent;
    if (s.referrer) { headers.Referer = s.referrer; try { headers.Origin = new URL(s.referrer).origin; } catch (_) {} }
    const type = /\.(mp4|webm|ogv|mkv)(\?|$)/i.test(s.url) ? 'file' : 'hls';
    return { type, url: s.url, alt, alts: c.streams.length, headerRule: Object.keys(headers).length ? { hostSuffix: host, headers } : null };
  }
}

module.exports = { IptvManager, groupDuplicates, normName };
