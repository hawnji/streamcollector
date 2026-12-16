// Offline tests for the On Demand sources, using canned responses shaped like
// each service's public pages and APIs. Run with: npm test
const assert = require('assert');
const util = require('../src/sources/util');
const { VodRegistry } = require('../src/vod');

const routes = {
  'tubitv.com/search/': () => '<script>window.__data={"video":{"byId":{}}}</script>',
  'tubitv.com/category/recommended_tv': () => '<script>window.__data={"video":{"byId":{"0200002":{"title":"Tubi Show","type":"s"},"0300003":{"title":"Another Show","type":"s"}}}}</script>',
  'archive.org/advancedsearch.php': u => ({ response: { numFound: 100, docs: [
    { identifier: 'night_of_the_living_dead', title: 'Night of the Living Dead', year: '1968', runtime: '1:36:00' },
    { identifier: `item_${u.searchParams.get('page')}`, title: ['Other'] },
  ] } }),
  'archive.org/metadata/night_of_the_living_dead': () => ({ metadata: { title: 'Night of the Living Dead' }, files: [
    { name: 'night.ogv', format: 'Ogg Video' },
    { name: 'night_512kb.mp4', format: '512Kb MPEG4' },
    { name: 'sub dir/night.mp4', format: 'h.264' },
  ] }),
  'archive.org/metadata/item_1': () => ({ files: [{ name: 'x.avi', format: 'AVI' }] }),
  'boot.pluto.tv': () => ({ sessionToken: 'TOK', stitcherParams: 'a=1', servers: { stitcher: 'https://stitch.example' }, refreshInSec: 3600 }),
  'service-vod.clusters.pluto.tv/v4/vod/categories/c1/items': () => ({ totalItemsCount: 100, items: [
    { _id: 'm1', name: 'A Movie', type: 'movie', slug: 'a-movie', rating: 'PG', genre: 'Drama', duration: 5400000, covers: [{ aspectRatio: '347:500', url: 'https://img/m1.jpg' }] },
    { _id: 's1', name: 'A Show', type: 'series', slug: 'a-show' },
  ] }),
  'service-vod.clusters.pluto.tv/v4/vod/categories': () => ({ categories: [{ _id: 'c1', name: 'Drama' }, { _id: 'c2', name: 'Office', plutoOfficeOnly: true }] }),
  'service-vod.clusters.pluto.tv/v4/vod/series/s1/seasons': () => ({ seasons: [{ number: 1, episodes: [{ _id: 'e1', name: 'Pilot', number: 1, season: 1, duration: 1800000 }] }] }),
  'service-media-search.clusters.pluto.tv/v1/search': () => ({ data: [{ id: 'm1', name: 'A Movie', type: 'movie' }, { id: 'ch', name: 'A Channel', type: 'channel' }] }),
  'watch.plex.tv/api/luma': u => {
    const grid = new URL(decodeURIComponent(u.searchParams.get('url')));
    const vod = grid.searchParams.get('url');
    const cursor = grid.searchParams.get('cursor');
    if (!/sections\/movies\/all\?/.test(vod) || /genre=action/.test(vod)) return { content: [] };
    return { title: 'All', pagination: cursor === '1' ? { nextUrl: 'x' } : {}, content: [
      { id: 'tv.plex.provider.vod-5d776b59ad5437001f79c6f8', metricsID: '5d776b59ad5437001f79c6f8', link: { url: '/movie/the-film' }, label: 'The Film & Co', accessibilityLabel: 'The Film & Co (2001)', image: { url: 'https://img/f.jpg' } },
      { id: 'tv.plex.provider.vod-aaaaaaaaaaaaaaaaaaaaaaaa', metricsID: 'aaaaaaaaaaaaaaaaaaaaaaaa', link: { url: '/show/a-series' }, label: 'A Series', image: {} },
      { id: 'junk', link: { url: '/person/x' }, label: 'Nobody' },
    ] };
  },
  'tubitv.com/category/action': () => '<script>window.__data={"video":{"byId":{"0100001":{"title":"Tubi Film","type":"v","year":1999,"posterarts":["//img/t.jpg"]},"0200002":{"title":"Tubi Show","detailed_type":"series","type":"s"},"x":{"type":"v"}}}};</script>',
};
util.setFetch(async url => {
  const u = new URL(url);
  const keys = Object.keys(routes).filter(k => (u.host + u.pathname).startsWith(k)).sort((a, b) => b.length - a.length);
  if (!keys.length) return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
  const body = routes[keys[0]](u);
  return { ok: true, status: 200, json: async () => body, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
});

const ctx = { deviceId: 'dev', sessionId: 'sid', log: () => {}, store: { get: () => undefined, set: () => {} } };

(async () => {
  const vod = new VodRegistry(ctx);
  assert.deepEqual(vod.list().map(p => p.id), ['archive', 'pluto', 'plex', 'tubi']);

  // Internet Archive: browse, pick the best MP4, back-to-back channel.
  const ia = await vod.browse('archive', 'feature_films', 1);
  assert.equal(ia.items[0].title, 'Night of the Living Dead');
  assert.equal(ia.items[0].subtitle, '1968 · 1:36:00');
  assert.equal(ia.items[1].title, 'Other');
  assert.equal(ia.hasMore, true);
  const iaRes = await vod.resolve(ia.items[0]);
  assert.equal(iaRes.type, 'file');
  assert.equal(iaRes.url, 'https://archive.org/download/night_of_the_living_dead/sub%20dir/night.mp4');
  const noVideo = await vod.resolve(ia.items[1]);
  assert.equal(noVideo.type, 'web');
  const ch = await vod.channelItem('archive', 'feature_films', 0);
  assert.equal(ch.type, 'file');
  assert.equal(ch.total, 100);
  assert.ok((await vod.channelItem('archive', 'feature_films', 1)).skip, 'items without video are skipped');
  assert.equal((await vod.search('archive', '  ', 1)).items.length, 0);
  assert.equal((await vod.collections('archive')).find(c => c.id === 'classic_tv').kind, 'show');
  assert.equal((await vod.browse('archive', 'classic_tv', 1, 'show')).items[0].type, 'episode');
  assert.equal((await vod.search('archive', 'Classic', 1, 'show')).items[0].type, 'episode');

  // Pluto TV: categories, items, episodes, search, HLS address.
  const pc = await vod.collections('pluto');
  assert.deepEqual(pc.map(c => c.name), ['Drama']);
  const pb = await vod.browse('pluto', 'c1', 1);
  assert.equal(pb.items[0].image, 'https://img/m1.jpg');
  assert.equal(pb.items[0].subtitle, 'Drama · PG · 90 min');
  assert.equal(pb.items[1].playable, false, 'series open their episodes');
  assert.equal(pb.hasMore, true);
  const eps = await vod.episodes(pb.items[1]);
  assert.equal(eps[0].items[0].title, 'S1E1 · Pilot');
  const pr = await vod.resolve(eps[0].items[0]);
  assert.equal(pr.type, 'hls');
  assert.ok(pr.url.startsWith('https://stitch.example/v2/stitch/hls/episode/e1/master.m3u8?a=1&jwt=TOK'));
  const ps = await vod.search('pluto', 'movie', 1);
  assert.deepEqual(ps.items.map(i => i.id), ['m1'], 'channels left out of on-demand search');

  // Plex: titles from its public pages, played in its web player.
  assert.equal((await vod.collections('plex'))[0].name, 'Popular');
  const px = await vod.browse('plex', 'popular', 1);
  assert.equal(px.items.length, 2);
  assert.equal(px.hasMore, true);
  assert.equal(px.items[0].subtitle, '2001');
  assert.equal((await vod.browse('plex', 'popular', 2)).hasMore, false);
  assert.equal(px.items[0].title, 'The Film & Co');
  const pxr = await vod.resolve(px.items[0]);
  assert.equal(pxr.type, 'page');
  assert.doesNotMatch(pxr.failReason, /DRM|Widevine/);
  assert.equal(pxr.url, 'https://watch.plex.tv/watch/movie/the-film?uri=provider%3A%2F%2Ftv.plex.provider.vod%2Flibrary%2Fmetadata%2F5d776b59ad5437001f79c6f8');
  assert.equal((await vod.resolve(px.items[1])).focus, false, 'shows open their page');
  assert.deepEqual((await vod.search('plex', 'film', 1)).items.map(i => i.id), ['the-film']);

  // Tubi: plays in Tubi's own player in a tile.
  const tb = await vod.browse('tubi', 'action', 1);
  assert.deepEqual(tb.items.map(i => i.title), ['Tubi Film', 'Tubi Show']);
  assert.equal(tb.items[0].webUrl, 'https://tubitv.com/movies/100001');
  assert.equal(tb.items[0].image, 'https://img/t.jpg');
  assert.equal(tb.items[1].webUrl, 'https://tubitv.com/series/200002');
  const tr = await vod.resolve(tb.items[0]);
  assert.deepEqual([tr.type, tr.url], ['page', 'https://tubitv.com/movies/100001']);
  assert.equal((await vod.resolve(tb.items[1])).focus, false, 'series open their page');
  assert.ok((await vod.collections('tubi')).some(c => c.id === 'recommended_tv'));
  const tubiShows = await vod.search('tubi', 'show', 1, 'show');
  assert.deepEqual(tubiShows.items.map(i => i.title), ['Tubi Show', 'Another Show']);
  assert.equal((await vod.search('tubi', 'show', 1, 'movie')).items.length, 0);

  for (const [source, collection] of [['pluto', 'c1'], ['plex', 'popular'], ['tubi', 'action']]) {
    const movies = await vod.browse(source, collection, 1, 'movie');
    const shows = await vod.browse(source, collection, 1, 'show');
    assert.deepEqual(movies.items.map(i => i.type), ['movie'], source);
    assert.deepEqual(shows.items.map(i => i.type), ['series'], source);
  }
  assert.deepEqual((await vod.search('plex', 'series', 1, 'show')).items.map(i => i.id), ['a-series']);
  assert.equal((await vod.search('plex', 'series', 1, 'movie')).items.length, 0);
  vod.providers.set('mixed', { browse: async (_, page) => ({
    items: [{ type: page === 5 ? 'series' : 'movie' }], hasMore: page < 5,
  }) });
  const first = await vod.browse('mixed', 'popular', 1, 'show');
  assert.deepEqual(first, { items: [], hasMore: true, page: 3 });
  const next = await vod.browse('mixed', 'popular', first.page + 1, 'show');
  assert.deepEqual(next, { items: [{ type: 'series' }], hasMore: false, page: 5 });
  console.log('All on-demand tests passed');
})().catch(e => { console.error(e); process.exit(1); });
