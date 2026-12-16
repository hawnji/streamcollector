// Internet Archive: public-domain and freely licensed films, TV and cartoons.
// Uses archive.org's public search and metadata APIs. Videos are plain MP4
// files and play in the app.
const { getJson } = require('../sources/util');

const COLLECTIONS = [
  { id: 'feature_films', name: 'Feature Films' },
  { id: 'classic_tv', name: 'Classic TV' },
  { id: 'animationandcartoons', name: 'Animation & Cartoons' },
  { id: 'SciFi_Horror', name: 'Sci-Fi / Horror' },
  { id: 'Comedy_Films', name: 'Comedy Films' },
  { id: 'Film_Noir', name: 'Film Noir' },
  { id: 'silent_films', name: 'Silent Films' },
  { id: 'short_films', name: 'Short Films' },
  { id: 'prelinger', name: 'Prelinger Archives' },
];
const PAGE = 48;
// Search only within the collections above, not everything people upload.
const SCOPE = `collection:(${COLLECTIONS.map(c => c.id).join(' OR ')})`;
// Best formats for in-app playback, in order of preference.
const FORMATS = ['h.264', 'MPEG4', 'h.264 IA', '512Kb MPEG4'];

function searchUrl(q, page, rows = PAGE) {
  const p = new URLSearchParams({ q, rows: String(rows), page: String(page), output: 'json' });
  for (const f of ['identifier', 'title', 'year', 'runtime', 'description', 'collection']) p.append('fl[]', f);
  p.append('sort[]', 'downloads desc');
  return `https://archive.org/advancedsearch.php?${p}`;
}

function toItem(d, collection) {
  const year = Array.isArray(d.year) ? d.year[0] : d.year;
  const title = Array.isArray(d.title) ? d.title[0] : d.title;
  return {
    id: d.identifier,
    source: 'archive',
    sourceName: 'Internet Archive',
    title: title || d.identifier,
    subtitle: [year, d.runtime].filter(Boolean).join(' · '),
    image: `https://archive.org/services/img/${encodeURIComponent(d.identifier)}`,
    imageShape: 'wide',
    type: collection === 'classic_tv' || [].concat(d.collection || []).includes('classic_tv') ? 'episode' : 'movie',
    collection,
    playable: true,
    webUrl: `https://archive.org/details/${encodeURIComponent(d.identifier)}`,
  };
}

function cleanQuery(q) {
  return String(q || '').replace(/[^\p{L}\p{N}\s'-]/gu, ' ').trim().split(/\s+/).filter(Boolean).slice(0, 8).join(' ');
}

module.exports = function createArchive() {
  async function list(q, page, collection) {
    const data = await getJson(searchUrl(q, page));
    const r = data.response || {};
    return { items: (r.docs || []).map(d => toItem(d, collection)), hasMore: page * PAGE < (r.numFound || 0), total: r.numFound || 0 };
  }

  async function bestFile(identifier) {
    const md = await getJson(`https://archive.org/metadata/${encodeURIComponent(identifier)}`);
    const files = (md.files || []).filter(f => /\.mp4$/i.test(f.name));
    files.sort((a, b) => {
      const fa = FORMATS.indexOf(a.format), fb = FORMATS.indexOf(b.format);
      return (fa < 0 ? 99 : fa) - (fb < 0 ? 99 : fb) || a.name.localeCompare(b.name);
    });
    if (!files.length) return null;
    return {
      url: `https://archive.org/download/${encodeURIComponent(identifier)}/${files[0].name.split('/').map(encodeURIComponent).join('/')}`,
      title: (md.metadata && [].concat(md.metadata.title)[0]) || identifier,
    };
  }

  return {
    id: 'archive',
    name: 'Internet Archive',
    canSearch: true,
    canPlayCollectionAsChannel: true,
    async collections() { return COLLECTIONS.map(c => ({ ...c, kind: c.id === 'classic_tv' ? 'show' : 'movie' })); },
    browse(collectionId, page = 1) { return list(`collection:(${collectionId}) AND mediatype:(movies)`, page, collectionId); },
    search(q, page = 1, kind) {
      const query = cleanQuery(q);
      if (!query) return { items: [], hasMore: false };
      const scope = kind === 'show' ? 'collection:(classic_tv)' : kind === 'movie' ? SCOPE + ' AND NOT collection:(classic_tv)' : SCOPE;
      return list(`(${query}) AND mediatype:(movies) AND ${scope}`, page, kind === 'show' ? 'classic_tv' : undefined);
    },
    async resolve(item) {
      const f = await bestFile(item.id);
      if (!f) return { type: 'web', url: item.webUrl, reason: 'This item has no video file the app can play' };
      return { type: 'file', url: f.url };
    },
    // Back-to-back channel: the n-th most popular title in a collection.
    async channelItem(collectionId, index) {
      const page = Math.floor(index / PAGE) + 1;
      const res = await this.browse(collectionId, page);
      if (!res.items.length) return null;
      const item = res.items[index % PAGE] || res.items[0];
      const f = await bestFile(item.id);
      return f ? { type: 'file', url: f.url, title: item.title, webUrl: item.webUrl, total: res.total } : { skip: true, total: res.total };
    },
  };
};
