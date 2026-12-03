// Plex on demand: Plex's free movies, listed the way watch.plex.tv lists
// them for visitors who aren't signed in (its "grid" of free titles per
// genre, 50 at a time). Plex only plays them in its own player, so a title
// plays in a page tile showing Plex's own watch page (ads included).
const { request } = require('../sources/util');

const BASE = 'https://watch.plex.tv';
const LUMA = `${BASE}/api/luma`;
const PAGE = 50;
const GENRES = [
  ['', 'Popular'], ['action', 'Action'], ['animation', 'Animation'], ['comedy', 'Comedy'], ['crime', 'Crime'],
  ['documentary', 'Documentary'], ['drama', 'Drama'], ['horror', 'Horror'], ['romance', 'Romance'],
  ['sci-fi', 'Sci-Fi'], ['thriller', 'Thriller'], ['western', 'Western'], ['musical', 'Musical'], ['en-espanol', 'En Español'],
];
const COLLECTIONS = GENRES.map(([id, name]) => ({ id: id || 'popular', name }));

function gridUrl(genre, page) {
  const q = `${genre ? `genre=${encodeURIComponent(genre)}&` : ''}type=99&sort=ratingCount%3Adesc&availabilityType=free&includePricing=1`;
  const vod = `https://vod.provider.plex.tv/library/sections/movies/all?${q}`;
  return `https://luma.plex.tv/api/fragment/grid?screen.type=List&url=${encodeURIComponent(vod)}&cursor=${page}&groupID=${genre || 'all'}&indexOffset=${(page - 1) * PAGE}`;
}

// One grid page: {content: [ArtworkTile...], pagination: {nextUrl}}
function parseGrid(json) {
  const items = [];
  for (const t of (json && json.content) || []) {
    const link = (t.link && t.link.url) || '';
    const m = link.match(/^\/(movie|show)\/([a-z0-9-]+)/);
    if (!m || !t.label) continue;
    const key = t.metricsID || String(t.id || '').replace(/^tv\.plex\.provider\.vod-/, '');
    const year = ((t.accessibilityLabel || '').match(/\((\d{4})\)\s*$/) || [])[1] || '';
    items.push({
      id: m[2],
      source: 'plex',
      sourceName: 'Plex',
      title: t.label,
      subtitle: [year, m[1] === 'show' ? 'Series' : null].filter(Boolean).join(' · '),
      image: (t.image && t.image.url) || null,
      imageShape: 'poster',
      type: m[1] === 'show' ? 'series' : 'movie',
      ratingKey: /^[0-9a-f]{16,32}$/.test(key) ? key : null,
      playable: true,
      playsInPage: true,
      webUrl: `${BASE}/${m[1]}/${m[2]}`,
    });
  }
  return { items, hasMore: !!(json && json.pagination && json.pagination.nextUrl) };
}

module.exports = function createPlexVod() {
  const cache = new Map(); // `${genre}:${page}` -> {at, res}
  async function page(genre, n) {
    const k = `${genre}:${n}`;
    const hit = cache.get(k);
    if (hit && Date.now() - hit.at < 30 * 60 * 1000) return hit.res;
    const res = await request(`${LUMA}?lumaCache=static-when-signed-out&url=${encodeURIComponent(encodeURIComponent(gridUrl(genre, n)))}`, {
      method: 'POST', headers: { Accept: 'application/json', Origin: BASE, Referer: `${BASE}/on-demand` }, timeoutMs: 30000,
    });
    const parsed = parseGrid(await res.json());
    cache.set(k, { at: Date.now(), res: parsed });
    return parsed;
  }
  const genreOf = id => (id === 'popular' ? '' : id);
  return {
    id: 'plex',
    name: 'Plex',
    canSearch: true,
    async collections() { return COLLECTIONS; },
    browse(id, n = 1) { return page(genreOf(id), n); },
    // Plex's own search needs its app, so search its most popular free titles.
    async search(q, n = 1) {
      const terms = String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
      if (!terms.length || n > 1) return { items: [], hasMore: false };
      const pages = await Promise.all([1, 2, 3, 4, 5, 6].map(p => page('', p).catch(() => ({ items: [] }))));
      const all = new Map();
      pages.forEach(r => r.items.forEach(i => all.set(i.id, i)));
      return { items: [...all.values()].filter(i => terms.every(t => i.title.toLowerCase().includes(t))), hasMore: false };
    },
    async resolve(item) {
      if (item.type === 'movie' && item.ratingKey) {
        const uri = encodeURIComponent(`provider://tv.plex.provider.vod/library/metadata/${item.ratingKey}`);
        return {
          type: 'page',
          url: `${BASE}/watch/movie/${item.id}?uri=${uri}`,
          // Many Plex movies are protected with Widevine DRM, which this app
          // (stock Electron) doesn't have: Plex's player then shows this.
          failText: 'There was an error loading the video',
          failReason: "Plex couldn't play this title in the app. Plex protects many of its movies with DRM (Widevine), which the app doesn't include, so it plays on Plex's website instead.",
        };
      }
      // Shows: open the show's page in the tile so an episode can be picked.
      return { type: 'page', url: item.webUrl, focus: false };
    },
  };
};

module.exports.parseGrid = parseGrid;
module.exports.gridUrl = gridUrl;
