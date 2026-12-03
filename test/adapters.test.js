// Offline tests for the source adapters, using canned responses shaped like
// each service's public API. Run with: npm test
const assert = require('assert');
const util = require('../src/sources/util');
const { Registry } = require('../src/sources');

const now = Date.now();
const iso = ms => new Date(now + ms).toISOString();
const routes = {
  'boot.pluto.tv': () => ({ sessionToken: 'TOK', stitcherParams: 'a=1&b=2', servers: { stitcher: 'https://stitch.example' }, refreshInSec: 3600 }),
  'service-channels.clusters.pluto.tv/v2/guide/channels': () => ({ data: [
    { id: 'p1', slug: 'pluto-news', name: 'Pluto News', number: 100, summary: 'News', images: [{ type: 'colorLogoPNG', url: 'https://img/p1.png' }] },
  ] }),
  'service-channels.clusters.pluto.tv/v2/guide/categories': () => ({ data: [{ name: 'News', channelIDs: ['p1'] }] }),
  'service-channels.clusters.pluto.tv/v2/guide/timelines': () => ({ data: [{ channelId: 'p1', timelines: [{ title: 'Morning Show', start: iso(-60000), stop: iso(60000) }] }] }),
  'tubitv.com/live': () => '<script>window.__data={"a":undefined,"epg":{"contentIdsByContainer":[{"name":"Featured","contents":["12"]},{"name":"News","contents":["11","12"]},{"name":"Odd \\"quoted\\" ]","contents":[]}]}};</script>',
  'epg-cdn.production-public.tubi.io/content/epg/programming': () => ({ rows: [
    { content_id: 11, title: 'Tubi Clear', images: { thumbnail: ['https://img/t11.png'] }, video_resources: [{ type: 'hlsv3', manifest: { url: 'https://tubi/11.m3u8' } }], programs: [{ title: 'Live Now', start_time: iso(-1000), end_time: iso(1000) }] },
    { content_id: 12, title: 'Tubi DRM', images: {}, video_resources: [{ type: 'hlsv6_widevine', license_server: { url: 'x' }, manifest: { url: 'https://tubi/12.m3u8' } }] },
  ] }),
  'watch.plex.tv/api/luma': u => {
    const luma = decodeURIComponent(u.searchParams.get('url'));
    if (!/key=%2Flineups%2Fplex%2Fchannels%3Fgenre%3Dmovies/.test(luma)) return [];
    return [{ id: '6a1610bebdf296985fd95603-5fb84bc1b7ad2d002dcb735f', airings: [
      { title: 'Big Movie', subtitle: '4:00 PM - 6:00 PM', data: { beginsAt: Math.floor((now - 600000) / 1000), endsAt: Math.floor((now + 3600000) / 1000) }, previewData: { title: 'Big Movie', subtitle: 'Part 2' } },
    ] }];
  },
  'watch.plex.tv/live-tv': () => 'self.__next_f.push([1,"{\\"key\\":\\"x?key=%2Flineups%2Fplex%2Fchannels%3Fgenre%3Dmovies\\",\\"title\\":\\"Movies\\",\\"channels\\":[]} {\\"id\\":\\"6a1610bebdf296985fd95603-5fb84bc1b7ad2d002dcb735f\\",\\"slug\\":\\"moviesphere\\",\\"title\\":\\"Movies \\\\u0026 More\\",\\"thumb\\":\\"https://img/x1.png\\",\\"url\\":\\"x\\"} {\\"id\\":\\"6a1610bebdf296985fd95603-5fb84bc1b7ad2d002dcb735f\\",\\"slug\\":\\"moviesphere\\",\\"title\\":\\"dup\\",\\"thumb\\":\\"\\"}"])',
};
util.setFetch(async url => {
  const u = new URL(url);
  const key = Object.keys(routes).find(k => (u.host + u.pathname).startsWith(k));
  if (!key) return { ok: false, status: 404, json: async () => ({}) };
  return { ok: true, status: 200, json: async () => routes[key](u), text: async () => routes[key](u) };
});

const mem = {};
const ctx = {
  deviceId: 'dev', sessionId: 'sid', log: () => {},
  store: { get: k => mem[k], set: (k, v) => { mem[k] = v; } },
  cache: { v: null, get() { return this.v; }, set(v) { this.v = v; } },
};

(async () => {
  const reg = new Registry(ctx, null);
  const chans = await reg.refresh(true);
  const by = k => chans.find(c => c.key === k);

  const p = by('pluto:p1');
  assert.equal(p.category, 'News');
  assert.equal(p.nowPlaying, 'Morning Show');
  assert.equal(p.programs.length, 1);
  assert.equal(p.programs[0].title, 'Morning Show');
  assert.ok(p.programs[0].end > p.programs[0].start);
  const ps = await reg.resolve('pluto:p1');
  assert.equal(ps.type, 'hls');
  assert.ok(ps.url.startsWith('https://stitch.example/v2/stitch/hls/channel/p1/master.m3u8?a=1&b=2&jwt=TOK'));

  assert.equal(by('tubi:11').playable, true);
  assert.equal(by('tubi:11').nowPlaying, 'Live Now');
  assert.equal(by('tubi:11').programs[0].title, 'Live Now');
  assert.equal((await reg.resolve('tubi:11')).url, 'https://tubi/11.m3u8');
  const drm = by('tubi:12');
  assert.equal(drm.playable, false);
  assert.equal(drm.drm, true);
  const drmRes = await reg.resolve('tubi:12');
  assert.equal(drmRes.type, 'web');
  assert.equal(drmRes.url, 'https://tubitv.com/live/12');

  assert.equal(by('tubi:12').category, 'News', 'real genre wins over Featured');
  const plexChans = chans.filter(c => c.source === 'plex');
  assert.equal(plexChans.length, 1, 'duplicates removed');
  const x = plexChans[0];
  assert.equal(x.name, 'Movies & More');
  assert.equal(x.playable, true);
  const xr = await reg.resolve(x.key);
  assert.equal(xr.type, 'page');
  assert.equal(xr.url, 'https://watch.plex.tv/live-tv/channel/moviesphere');
  assert.equal(x.category, 'Movies', 'category from the Plex guide');
  assert.equal(x.programs[0].title, 'Big Movie', 'schedule from the Plex guide category');
  assert.equal(x.programs[0].subtitle, 'Part 2');

  // A source that is down keeps its last good list and reports the error.
  delete routes['tubitv.com/live'];
  const again = await reg.refresh(true);
  assert.ok(again.some(c => c.key === 'tubi:11'), 'cached Tubi list kept');
  const tubiStatus = reg.listSources().find(s => s.id === 'tubi').status;
  assert.equal(tubiStatus.ok, false);

  // Turning a source off removes its channels.
  reg.setEnabled('plex', false);
  assert.ok(!(await reg.refresh(true)).some(c => c.source === 'plex'));

  console.log('All adapter tests passed');
})().catch(e => { console.error(e); process.exit(1); });
