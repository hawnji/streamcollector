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
  'service-channels.clusters.pluto.tv/v2/guide/timelines': () => ({ data: [{ channelId: 'p1', timeline: [{ title: 'Morning Show', start: iso(-60000), stop: iso(60000) }] }] }),
  'tubitv.com/oz/epg/genre': () => ([{ name: 'News', content_ids: [11, 12] }]),
  'tubitv.com/oz/epg/programming': () => ({ rows: [
    { content_id: 11, title: 'Tubi Clear', images: { thumbnail: ['https://img/t11.png'] }, video_resources: [{ type: 'hlsv3', manifest: { url: 'https://tubi/11.m3u8' } }], programs: [{ title: 'Live Now', start_time: iso(-1000), end_time: iso(1000) }] },
    { content_id: 12, title: 'Tubi DRM', images: {}, video_resources: [{ type: 'hlsv6_widevine', license_server: { url: 'x' }, manifest: { url: 'https://tubi/12.m3u8' } }] },
  ] }),
  'clients.plex.tv/api/v2/users/anonymous': () => ({ authToken: 'PLEXTOK' }),
  'epg.provider.plex.tv/lineups/plex/channels': () => ({ MediaContainer: { Channel: [
    { id: 'x1', title: 'Plex Movies', slug: 'plex-movies', thumb: 'https://img/x1.png', Genre: [{ tag: 'Movies' }], Media: [{ Part: [{ key: '/library/parts/x1.m3u8' }] }] },
  ] } }),
};
util.setFetch(async url => {
  const u = new URL(url);
  const key = Object.keys(routes).find(k => (u.host + u.pathname).startsWith(k));
  if (!key) return { ok: false, status: 404, json: async () => ({}) };
  return { ok: true, status: 200, json: async () => routes[key]() };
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
  const ps = await reg.resolve('pluto:p1');
  assert.equal(ps.type, 'hls');
  assert.ok(ps.url.startsWith('https://stitch.example/v2/stitch/hls/channel/p1/master.m3u8?a=1&b=2&jwt=TOK'));

  assert.equal(by('tubi:11').playable, true);
  assert.equal(by('tubi:11').nowPlaying, 'Live Now');
  assert.equal((await reg.resolve('tubi:11')).url, 'https://tubi/11.m3u8');
  const drm = by('tubi:12');
  assert.equal(drm.playable, false);
  assert.equal(drm.drm, true);
  const drmRes = await reg.resolve('tubi:12');
  assert.equal(drmRes.type, 'web');
  assert.equal(drmRes.url, 'https://tubitv.com/live/12');

  const x = by('plex:x1');
  assert.equal(x.category, 'Movies');
  assert.equal((await reg.resolve('plex:x1')).url, 'https://epg.provider.plex.tv/library/parts/x1.m3u8?X-Plex-Token=PLEXTOK');
  assert.equal(reg.streamHeaderRules()[0].headers['X-Plex-Token'], 'PLEXTOK');

  // A source that is down keeps its last good list and reports the error.
  routes['tubitv.com/oz/epg/genre'] = () => { throw new Error('down'); };
  const old = routes['tubitv.com/oz/epg/genre'];
  delete routes['tubitv.com/oz/epg/genre'];
  const again = await reg.refresh(true);
  assert.ok(again.some(c => c.key === 'tubi:11'), 'cached Tubi list kept');
  const tubiStatus = reg.listSources().find(s => s.id === 'tubi').status;
  assert.equal(tubiStatus.ok, false);

  // Turning a source off removes its channels.
  reg.setEnabled('plex', false);
  assert.ok(!(await reg.refresh(true)).some(c => c.source === 'plex'));

  console.log('All adapter tests passed');
})().catch(e => { console.error(e); process.exit(1); });
