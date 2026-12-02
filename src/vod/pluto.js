// Pluto TV on demand: the same public, login-free catalog pluto.tv uses.
// Movies and episodes are plain HLS and play in the app (with Pluto's ads).
const { getJson } = require('../sources/util');

const BOOT_URL = 'https://boot.pluto.tv/v4/start';
const VOD = 'https://service-vod.clusters.pluto.tv';
const SEARCH = 'https://service-media-search.clusters.pluto.tv';
const PAGE = 48;

module.exports = function createPlutoVod(ctx) {
  let session = null;
  async function getSession() {
    if (session && Date.now() < session.expires) return session;
    const params = new URLSearchParams({
      appName: 'web', appVersion: '9.0.0', deviceVersion: '120.0.0', deviceModel: 'web', deviceMake: 'chrome',
      deviceType: 'web', clientID: ctx.deviceId, clientModelNumber: '1.0.0', serverSideAds: 'false',
    });
    const b = await getJson(`${BOOT_URL}?${params}`);
    if (!b.sessionToken) throw new Error('Pluto TV did not return a session');
    session = {
      token: b.sessionToken,
      stitcher: (b.servers && b.servers.stitcher) || 'https://cfd-v4-service-channel-stitcher-use1-1.prd.pluto.tv',
      vod: (b.servers && b.servers.vod) || VOD,
      search: (b.servers && b.servers.search) || SEARCH,
      stitcherParams: b.stitcherParams || '',
      expires: Date.now() + Math.max(300, (Number(b.refreshInSec) || 3600) - 120) * 1000,
    };
    return session;
  }
  const auth = s => ({ headers: { Authorization: `Bearer ${s.token}` } });

  function cover(x, shape) {
    const covers = x.covers || [];
    const want = shape === 'poster' ? '347:500' : '16:9';
    const c = covers.find(c => c.aspectRatio === want) || covers[0];
    return (c && c.url) || (x.featuredImage && x.featuredImage.path) || null;
  }

  function toItem(x) {
    const type = x.type === 'series' ? 'series' : x.type === 'episode' ? 'episode' : 'movie';
    const mins = x.originalContentDuration || x.duration ? Math.round((x.originalContentDuration || x.duration) / 60000) : null;
    const id = x._id || x.id;
    const imgBase = type === 'series' ? 'series' : 'episodes';
    return {
      id,
      source: 'pluto',
      sourceName: 'Pluto TV',
      title: x.name,
      subtitle: [x.genre, x.rating, type === 'series' ? 'Series' : mins ? `${mins} min` : null].filter(Boolean).join(' · '),
      description: x.summary || x.description || '',
      image: cover(x, 'poster') || `https://images.pluto.tv/${imgBase}/${id}/poster.jpg`,
      imageShape: 'poster',
      type,
      slug: x.slug,
      playable: type !== 'series',
      webUrl: type === 'series' ? `https://pluto.tv/on-demand/series/${x.slug || id}` : `https://pluto.tv/on-demand/movies/${x.slug || id}`,
    };
  }

  return {
    id: 'pluto',
    name: 'Pluto TV',
    canSearch: true,
    async collections() {
      const s = await getSession();
      const data = await getJson(`${s.vod}/v4/vod/categories?includeItems=false&offset=500&page=1`, auth(s));
      return (data.categories || []).filter(c => !c.plutoOfficeOnly).map(c => ({ id: c._id, name: c.name }));
    },
    async browse(categoryId, page = 1) {
      const s = await getSession();
      const data = await getJson(`${s.vod}/v4/vod/categories/${categoryId}/items?offset=${PAGE}&page=${page}`, auth(s));
      const items = (data.items || []).map(toItem);
      return { items, hasMore: page * PAGE < (data.totalItemsCount || 0) };
    },
    async search(q, page = 1) {
      const query = String(q || '').trim();
      if (!query || page > 1) return { items: [], hasMore: false };
      const s = await getSession();
      const data = await getJson(`${s.search}/v1/search?q=${encodeURIComponent(query)}&limit=60`, auth(s));
      return { items: (data.data || []).filter(x => x.type === 'movie' || x.type === 'series').map(toItem), hasMore: false };
    },
    async episodes(item) {
      const s = await getSession();
      const data = await getJson(`${s.vod}/v4/vod/series/${item.id}/seasons?offset=1000&page=1`, auth(s));
      return (data.seasons || []).map(season => ({
        name: `Season ${season.number || ''}`.trim(),
        items: (season.episodes || []).map(e => {
          const it = toItem({ ...e, type: 'episode' });
          it.title = `S${e.season || season.number || ''}E${e.number || ''} · ${e.name}`;
          it.showTitle = item.title;
          it.webUrl = item.webUrl;
          return it;
        }),
      }));
    },
    async resolve(item) {
      const s = await getSession();
      return {
        type: 'hls',
        url: `${s.stitcher}/v2/stitch/hls/episode/${item.id}/master.m3u8?${s.stitcherParams}&jwt=${encodeURIComponent(s.token)}&masterJWTPassthrough=true`,
      };
    },
  };
};
