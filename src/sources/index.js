// Source registry. Built-in adapters plus optional plugin adapters dropped
// into the "sources" folder inside the app's data folder (see README).
//
// An adapter is a module exporting `function (ctx) { return adapter }` where
// adapter = {
//   id, name, homepage,
//   listChannels(): Promise<Channel[]>,
//   resolveStream(channel): Promise<{type:'hls'|'web', url, reason?}>,
//   streamHeaders?(): {hostSuffix, headers}
// }
// Channel = { id, name, number?, category, logo?, description?, nowPlaying?,
//             playable, drm?, webUrl, ...anything the adapter needs later }
const fs = require('fs');
const path = require('path');

const BUILTIN = [require('./pluto'), require('./tubi'), require('./plex'), require('./sites')];
const CACHE_MS = 30 * 60 * 1000; // re-read guides at most every 30 minutes

class Registry {
  constructor(ctx, pluginDir) {
    this.ctx = ctx;
    this.adapters = new Map();
    this.status = new Map(); // id -> {ok, count, error, updated}
    this.channels = new Map(); // `${source}:${id}` -> channel
    for (const make of BUILTIN) this.add(make(ctx), true);
    if (pluginDir) this.loadPlugins(pluginDir);
  }

  add(adapter, builtin = false) {
    if (!adapter || !adapter.id || typeof adapter.listChannels !== 'function' || typeof adapter.resolveStream !== 'function') {
      throw new Error('Adapter must have id, listChannels() and resolveStream()');
    }
    adapter.builtin = builtin;
    this.adapters.set(adapter.id, adapter);
  }

  loadPlugins(dir) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
    let files = [];
    try { files = fs.readdirSync(dir).filter(f => f.endsWith('.js')); } catch (_) {}
    for (const f of files) {
      try {
        const make = require(path.join(dir, f));
        this.add(make(this.ctx));
        this.ctx.log(`Loaded plugin source ${f}`);
      } catch (e) {
        this.status.set(`plugin:${f}`, { ok: false, error: `Plugin ${f} failed to load: ${e.message}` });
      }
    }
  }

  listSources() {
    const enabled = this.ctx.store.get('enabledSources') || {};
    return [...this.adapters.values()].map(a => ({
      id: a.id,
      name: a.name,
      homepage: a.homepage || null,
      builtin: a.builtin,
      enabled: enabled[a.id] !== false,
      status: this.status.get(a.id) || null,
    }));
  }

  setEnabled(id, on) {
    const enabled = this.ctx.store.get('enabledSources') || {};
    enabled[id] = !!on;
    this.ctx.store.set('enabledSources', enabled);
  }

  async refresh(force = false) {
    const enabled = this.ctx.store.get('enabledSources') || {};
    const cache = this.ctx.cache.get() || {};
    const jobs = [...this.adapters.values()].filter(a => enabled[a.id] !== false).map(async a => {
      const cached = cache[a.id];
      if (!force && !a.noCache && cached && Date.now() - cached.updated < CACHE_MS) {
        this.status.set(a.id, { ok: true, count: cached.channels.length, updated: cached.updated, cached: true });
        return [a.id, cached];
      }
      try {
        const list = (await a.listChannels()).filter(c => c && c.id && c.name);
        const entry = { updated: Date.now(), channels: list };
        this.status.set(a.id, { ok: true, count: list.length, updated: entry.updated });
        return [a.id, entry];
      } catch (e) {
        this.ctx.log(`${a.name} failed: ${e.message}`);
        if (/^net::|fetch failed|ENOTFOUND|ECONN/i.test(e.message)) {
          e.message = `Can't reach ${a.name}. Check your internet connection or firewall. (${e.message})`;
        }
        // Keep showing the last good list if we have one.
        this.status.set(a.id, { ok: false, error: e.message, count: cached ? cached.channels.length : 0, updated: cached && cached.updated });
        return cached ? [a.id, cached] : null;
      }
    });
    const results = (await Promise.all(jobs)).filter(Boolean);
    const newCache = Object.fromEntries(results);
    this.ctx.cache.set(newCache);

    this.channels.clear();
    for (const [sourceId, entry] of results) {
      for (const c of entry.channels) {
        const key = `${sourceId}:${c.id}`;
        this.channels.set(key, { ...c, key, source: sourceId, sourceName: this.adapters.get(sourceId).name });
      }
    }
    return [...this.channels.values()];
  }

  async resolve(key) {
    const ch = this.channels.get(key);
    if (!ch) throw new Error('Unknown channel; try refreshing the catalog');
    const adapter = this.adapters.get(ch.source);
    if (!ch.playable) {
      return { type: 'web', url: ch.webUrl, reason: ch.drm ? 'This channel is DRM protected' : 'This channel cannot be embedded' };
    }
    try {
      return await adapter.resolveStream(ch);
    } catch (e) {
      return { type: 'web', url: ch.webUrl, reason: `Could not get stream: ${e.message}` };
    }
  }

  get(id) { return this.adapters.get(id); }

  // A channel stopped playing. Find its stream again:
  //  - "My sites" scans the channel's page again for the new stream address.
  //  - Other sources reload their channel guide, then ask for the stream again.
  // Returns {type:'hls', url} or null when nothing playable was found.
  async rescan(key) {
    const ch = this.channels.get(key);
    if (!ch) return null;
    const adapter = this.adapters.get(ch.source);
    if (typeof adapter.rescan === 'function') {
      const res = await adapter.rescan(ch);
      if (res && res.url) Object.assign(ch, { streamUrl: res.url, playable: true });
      else ch.playable = false;
      return res;
    }
    const list = await adapter.listChannels();
    const fresh = list.find(c => c.id === ch.id);
    if (!fresh || !fresh.playable) return null;
    Object.assign(ch, fresh);
    const res = await adapter.resolveStream(ch);
    return res && res.type === 'hls' ? res : null;
  }

  streamHeaderRules() {
    return [...this.adapters.values()]
      .filter(a => typeof a.streamHeaders === 'function')
      .map(a => a.streamHeaders())
      .filter(Boolean);
  }
}

module.exports = { Registry };
