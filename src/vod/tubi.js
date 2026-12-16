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
  async function fetchPage(path) {
    const html = await request(`${BASE}${path}`, { headers: { Accept: 'text/html' }, timeoutMs: 30000, read: r => r.text() });
    return parseTitles(html);
  }
  return {
    id: 'tubi',
    name: 'Tubi',
    canSearch: true,
    note: "Tubi titles play in Tubi's own player. Titles protected with DRM can't play in the app and open on tubitv.com instead.",
    async collections() { return COLLECTIONS; },
    async browse(id) { return { items: await fetchPage(`/category/${encodeURIComponent(id)}`), hasMore: false }; },
    async search(q) {
      const query = String(q || '').trim();
      if (!query) return { items: [], hasMore: false };
      return { items: await fetchPage(`/search/${encodeURIComponent(query)}`), hasMore: false };
    },
    async resolve(item) {
      return item.type === 'series' ? { type: 'page', url: item.webUrl, focus: false } : { type: 'page', url: item.webUrl, drmLikely: true };
    },
  };
};

module.exports.parseTitles = parseTitles;
