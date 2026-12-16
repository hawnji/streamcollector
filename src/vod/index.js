// On Demand providers: individual movies and episodes (not live channels).
//
// A provider is { id, name, canSearch, note?, canPlayCollectionAsChannel?,
//   collections(): [{id, name}],
//   browse(collectionId, page): {items, hasMore},
//   search(query, page): {items, hasMore},
//   episodes?(item): [{name, items}],
//   resolve(item): {type:'hls'|'file'|'page'|'web', url, reason?, focus?},
//   channelItem?(collectionId, index): {type, url, title, webUrl, total} | {skip, total} | null }
const PROVIDERS = [require('./archive'), require('./pluto'), require('./plex'), require('./tubi')];

const okUrl = u => typeof u === 'string' && /^https?:\/\//.test(u);

class VodRegistry {
  constructor(ctx) {
    this.ctx = ctx;
    this.providers = new Map(PROVIDERS.map(make => { const p = make(ctx); return [p.id, p]; }));
  }

  list() {
    return [...this.providers.values()].map(p => ({
      id: p.id, name: p.name, canSearch: !!p.canSearch, note: p.note || null,
      canPlayCollectionAsChannel: !!p.canPlayCollectionAsChannel, hasEpisodes: typeof p.episodes === 'function',
    }));
  }

  get(id) {
    const p = this.providers.get(id);
    if (!p) throw new Error(`Unknown on-demand source ${id}`);
    return p;
  }

  collections(id) { return this.get(id).collections(); }

  async browse(id, collectionId, page = 1, kind) {
    return this.listPage(this.get(id), 'browse', String(collectionId), page, kind);
  }

  async search(id, q, page = 1, kind) {
    const p = this.get(id);
    if (!p.canSearch) return { items: [], hasMore: false };
    return this.listPage(p, 'search', String(q || '').slice(0, 200), page, kind);
  }

  async listPage(provider, method, value, page, kind) {
    const filter = ['movie', 'show'].includes(kind) ? kind : 'all';
    let cursor = Math.max(1, Number(page) || 1);
    // A mixed catalog can have entire pages of only movies. Bound the
    // lookahead and let Load more continue from the last page examined.
    for (let attempt = 0; ; attempt++, cursor++) {
      const result = await provider[method](value, cursor, filter);
      if (filter === 'all') return result;
      const items = result.items.filter(i => filter === 'movie'
        ? i.type === 'movie' : i.type === 'series' || i.type === 'episode');
      if (items.length || !result.hasMore || attempt >= 2) {
        return { items, hasMore: !!result.hasMore, page: cursor };
      }
    }
  }

  async episodes(item) {
    const p = this.get(item && item.source);
    return p.episodes ? p.episodes(item) : [];
  }

  async resolve(item) {
    const p = this.get(item && item.source);
    try {
      const res = await p.resolve(item);
      if (!res || (!okUrl(res.url) && res.type !== 'web')) return { type: 'web', url: item.webUrl, reason: 'No playable video was found for this title.' };
      return res;
    } catch (e) {
      this.ctx.log(`On demand ${item.source} ${item.id}: ${e.message}`);
      return { type: 'web', url: item.webUrl, reason: `Couldn't load this title (${e.message}).` };
    }
  }

  async channelItem(id, collectionId, index) {
    const p = this.get(id);
    if (!p.channelItem) return null;
    return p.channelItem(String(collectionId), Math.max(0, Number(index) || 0));
  }
}

module.exports = { VodRegistry };
