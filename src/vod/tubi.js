// Tubi on demand: titles listed on Tubi's public category and search pages.
// Like Plex, a title plays in a page tile showing Tubi's own web player (ads
// included). Many Tubi titles use DRM (Widevine), which this app's built-in
// browser doesn't have; those don't start in the tile and open on
// tubitv.com in your browser instead.
const { request, extractJsonAfter } = require('../sources/util');

const BASE = 'https://tubitv.com';
const COLLECTIONS = [
  ['most_popular', 'Most Popular'], ['recently_added', 'Recently Added'], ['action', 'Action'],
  ['comedy', 'Comedy'], ['drama', 'Drama'], ['horror', 'Horror'], ['thrillers', 'Thrillers'],
  ['classics', 'Classics'], ['documentary', 'Documentary'], ['family_movies', 'Family Movies'],
  ['sci_fi_and_fantasy', 'Sci-Fi & Fantasy'], ['westerns', 'Westerns'], ['anime', 'Anime'],
  ['reality_tv', 'Reality TV'], ['true_crime', 'True Crime'], ['crime_tv', 'Crime TV'],
  ['recommended_tv', 'Recommended TV'], ['british_tv', 'British TV'], ['docuseries', 'Docuseries'],
  ['family_series', 'Family Series'], ['lifestyle_tv', 'Lifestyle TV'], ['mystery_tv', 'Mystery TV'],
].map(([id, name]) => ({ id, name }));

function parseTitles(html) {
  const byId = extractJsonAfter(html, '"byId":');
  if (!byId || typeof byId !== 'object') return [];
  return Object.entries(byId)
    .filter(([, v]) => v && v.title && (v.detailed_type === 'movie' || v.detailed_type === 'series' || v.type === 's' || v.type === 'v'))
    .map(([id, v]) => {
      const series = v.detailed_type === 'series' || v.type === 's';
      const img = (v.posterarts && v.posterarts[0]) || (v.thumbnails && v.thumbnails[0]) || null;
      const cleanId = String(id).replace(/^0+(?=\d)/, '');
      return {
        id: cleanId,
        source: 'tubi',
        sourceName: 'Tubi',
        title: v.title,
        subtitle: [v.year, v.ratings && v.ratings[0] && v.ratings[0].value, series ? 'Series' : null].filter(Boolean).join(' · '),
        image: img ? (img.startsWith('//') ? `https:${img}` : img) : null,
        imageShape: 'poster',
        type: series ? 'series' : 'movie',
        playable: true,
        playsInPage: true,
        webUrl: `${BASE}/${series ? 'series' : 'movies'}/${cleanId}`,
      };
    });
}

module.exports = function createTubiVod() {
  const categories = new Map();
  async function fetchPage(path) {
    const html = await request(`${BASE}${path}`, { headers: { Accept: 'text/html' }, timeoutMs: 30000, read: r => r.text() });
    return parseTitles(html);
  }
  function category(id) {
    const hit = categories.get(id);
    if (hit && Date.now() - hit.at < 30 * 60 * 1000) return hit.items;
    const items = fetchPage('/category/' + encodeURIComponent(id)).catch(err => {
      categories.delete(id);
      throw err;
    });
    categories.set(id, { at: Date.now(), items });
    return items;
  }
  // Tubi can return an empty search shell and populate it in the browser.
  // In that case, search a bounded set of public categories plus browsed ones.
  async function searchCategories(query, kind) {
    const ids = new Set(['most_popular', 'recently_added']);
    if (kind !== 'movie') {
      for (const id of ['recommended_tv', 'crime_tv', 'reality_tv', 'docuseries', 'family_series', 'lifestyle_tv', 'mystery_tv', 'british_tv']) ids.add(id);
    }
    for (const [id, entry] of categories) if (Date.now() - entry.at < 30 * 60 * 1000) ids.add(id);
    const terms = query.toLowerCase().match(/[\p{L}\p{N}]+/gu);
    if (!terms) return [];
    const hits = new Map();
    let loaded = false;
    const queue = [...ids];
    while (queue.length) {
      const pages = await Promise.allSettled(queue.splice(0, 4).map(category));
      for (const page of pages) {
        if (page.status !== 'fulfilled' || !page.value.length) continue;
        loaded = true;
        for (const item of page.value) {
          if (terms.every(term => item.title.toLowerCase().includes(term))) hits.set(item.id, item);
        }
      }
    }
    if (!loaded) throw Error('Could not load Tubi categories for search.');
    return [...hits.values()];
  }
  return {
    id: 'tubi',
    name: 'Tubi',
    canSearch: true,
    note: "Tubi titles play in Tubi's own player. Titles protected with DRM can't play in the app and open on tubitv.com instead.",
    async collections() { return COLLECTIONS; },
    async browse(id) { return { items: await category(id), hasMore: false }; },
    async search(q, page = 1, kind = 'all') {
      const query = String(q || '').trim();
      if (!query || page > 1) return { items: [], hasMore: false };
      const items = await fetchPage(`/search/${encodeURIComponent(query)}`);
      return { items: items.length ? items : await searchCategories(query, kind), hasMore: false };
    },
    async resolve(item) {
      return item.type === 'series' ? { type: 'page', url: item.webUrl, focus: false } : { type: 'page', url: item.webUrl, drmLikely: true };
    },
  };
};

module.exports.parseTitles = parseTitles;
