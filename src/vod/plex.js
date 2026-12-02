// Plex on demand: titles listed on Plex's public "Free to watch" pages
// (watch.plex.tv/on-demand). Plex only plays them in its own player, so a
// title plays in a page tile showing Plex's own watch page (ads included).
const { request } = require('../sources/util');

const BASE = 'https://watch.plex.tv';
const COLLECTIONS = [
  ['free-to-watch', 'Free to Watch'], ['list/trending', 'Trending'], ['list/expiring', 'Leaving Soon'],
  ['category/action', 'Action'], ['category/animation', 'Animation'], ['category/comedy', 'Comedy'],
  ['category/crime', 'Crime'], ['category/documentary', 'Documentary'], ['category/drama', 'Drama'],
  ['category/horror', 'Horror'], ['category/romance', 'Romance'], ['category/sci-fi', 'Sci-Fi'],
  ['category/thriller', 'Thriller'], ['category/western', 'Western'], ['category/musical', 'Musical'],
  ['category/en-espanol', 'En Español'],
].map(([id, name]) => ({ id, name }));

const CAST_RE = /"cast":\{"guid":"https:\/\/watch\.plex\.tv\/(movie|show)\/([a-z0-9-]+)","title":"([^"]+)","subtitle":"([^"]*)","image":\{"url":"([^"]*)"/g;
const decode = s => s.replace(/\\+u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\+\//g, '/');

function parseTitles(html) {
  const text = html.replace(/\\+"/g, '"');
  const seen = new Map();
  for (const m of text.matchAll(CAST_RE)) {
    const slug = m[2];
    if (seen.has(slug)) continue;
    const near = text.slice(m.index, m.index + 1200);
    const key = (near.match(/tv\.plex\.provider\.vod\/library\/metadata\/([0-9a-f]{16,32})/) || [])[1] || null;
    const type = m[1] === 'show' ? 'series' : 'movie';
    seen.set(slug, {
      id: slug,
      source: 'plex',
      sourceName: 'Plex',
      title: decode(m[3]),
      subtitle: decode(m[4]),
      image: decode(m[5]) || null,
      imageShape: 'poster',
      type,
      ratingKey: key,
      playable: true,
      playsInPage: true,
      webUrl: `${BASE}/${m[1]}/${slug}`,
    });
  }
  return [...seen.values()];
}

module.exports = function createPlexVod() {
  const cache = new Map(); // path -> {at, items}
  async function page(path) {
    const hit = cache.get(path);
    if (hit && Date.now() - hit.at < 30 * 60 * 1000) return hit.items;
    const html = await (await request(`${BASE}/on-demand/${path}`, { headers: { Accept: 'text/html' }, timeoutMs: 45000 })).text();
    const items = parseTitles(html);
    cache.set(path, { at: Date.now(), items });
    return items;
  }
  return {
    id: 'plex',
    name: 'Plex',
    canSearch: true,
    async collections() { return COLLECTIONS; },
    async browse(id) { return { items: await page(id), hasMore: false }; },
    // Plex's search needs its app, so search the titles on its public pages.
    async search(q) {
      const terms = String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
      if (!terms.length) return { items: [], hasMore: false };
      const lists = await Promise.all(['free-to-watch', 'category/all', 'list/trending'].map(p => page(p).catch(() => [])));
      const all = new Map();
      lists.flat().forEach(i => all.set(i.id, i));
      return { items: [...all.values()].filter(i => terms.every(t => i.title.toLowerCase().includes(t))), hasMore: false };
    },
    async resolve(item) {
      if (item.type === 'movie' && item.ratingKey) {
        const uri = encodeURIComponent(`provider://tv.plex.provider.vod/library/metadata/${item.ratingKey}`);
        return { type: 'page', url: `${BASE}/watch/movie/${item.id}?uri=${uri}` };
      }
      // Shows: open the show's page in the tile so an episode can be picked.
      return { type: 'page', url: item.webUrl, focus: false };
    },
  };
};

module.exports.parseTitles = parseTitles;
