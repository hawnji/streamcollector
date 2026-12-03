// Offline tests for IPTV stream health: checks, dead vs temporary, polite runs.
// Run with: npm test
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('../src/sources/util');
const { HealthStore, probe, DEAD_FAILS } = require('../src/iptv/health');

const HOUR = 3600 * 1000;
const hits = [];
const pages = {
  'https://a.example/master.m3u8': '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow/index.m3u8\n',
  'https://a.example/low/index.m3u8': '#EXTM3U\n#EXTINF:6,\nseg1.ts\n',
  'https://a.example/low/seg1.ts': 'x'.repeat(200000),
  'https://b.example/plain.m3u8': '#EXTM3U\n#EXTINF:6,\nhttps://cdn.example/s.ts\n',
  'https://cdn.example/s.ts': 'video',
  'https://c.example/empty.m3u8': '#EXTM3U\n#EXT-X-ENDLIST\n',
  'https://d.example/stream.mpd': '<MPD/>',
};
util.setFetch(async (url, opts) => {
  hits.push({ url, headers: opts.headers });
  if (!(url in pages)) return { ok: false, status: 404 };
  const body = Buffer.from(pages[url]);
  return { ok: true, status: 200, arrayBuffer: async () => body };
});

(async () => {
  // --- probe ---
  let r = await probe({ url: 'https://a.example/master.m3u8', userAgent: 'UA/2', referrer: 'https://ref.example/' });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(hits.map(h => h.url), ['https://a.example/master.m3u8', 'https://a.example/low/index.m3u8', 'https://a.example/low/seg1.ts'], 'master, variant, first segment');
  assert.equal(hits[0].headers['User-Agent'], 'UA/2');
  assert.equal(hits[2].headers.Range, 'bytes=0-65535', 'only the start of a segment');
  assert.equal((await probe({ url: 'https://b.example/plain.m3u8' })).ok, true, 'absolute segment address');
  r = await probe({ url: 'https://x.example/gone.m3u8' });
  assert.deepEqual([r.ok, r.error], [false, 'HTTP 404']);
  assert.match((await probe({ url: 'https://c.example/empty.m3u8' })).error, /no video segments/);
  assert.equal((await probe({ url: 'https://d.example/stream.mpd' })).ok, true, 'non-HLS answer is enough');

  // --- dead vs temporary ---
  let now = Date.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-health-'));
  const file = path.join(dir, 'health.json');
  const h = new HealthStore(file, { now: () => now });
  const U = 'https://x.example/live.m3u8';
  assert.equal(h.status(U), 'unknown');
  assert.ok(h.due(U));
  h.record(U, { ok: true, ms: 800 });
  assert.equal(h.status(U), 'ok');
  assert.ok(!h.due(U), 'a working stream waits before the next check');
  now += 13 * HOUR;
  assert.ok(h.due(U));
  for (let i = 0; i < DEAD_FAILS; i++) { h.record(U, { ok: false, error: 'HTTP 404' }); now += HOUR; }
  assert.equal(h.status(U), 'failing', 'many failures within a few hours are still temporary');
  now += 48 * HOUR;
  h.record(U, { ok: false, error: 'HTTP 404' });
  assert.equal(h.status(U), 'dead', 'failing for days in a row is dead');
  assert.equal(h.info(U).error, 'HTTP 404');
  assert.ok(h.info(U).okAt, 'remembers when it last worked');
  h.record(U, { ok: true }, 'play');
  assert.equal(h.status(U), 'ok', 'one success brings it back');
  assert.ok(h.get(U).history.length <= 12);
  assert.ok(h.score('https://new.example/x.m3u8') < h.score(U), 'working ranks above unknown');

  // --- polite runs ---
  const live = [];
  let maxPerHost = 0;
  let maxAll = 0;
  const fake = async s => {
    const host = new URL(s.url).hostname;
    live.push(host);
    maxPerHost = Math.max(maxPerHost, live.filter(x => x === host).length);
    maxAll = Math.max(maxAll, live.length);
    await new Promise(res => setTimeout(res, 5));
    live.splice(live.indexOf(host), 1);
    return { ok: !s.url.includes('bad'), ms: 5, error: 'HTTP 500' };
  };
  const streams = [];
  for (let i = 0; i < 6; i++) streams.push({ url: `https://one.example/${i}.m3u8` });
  for (let i = 0; i < 4; i++) streams.push({ url: `https://two.example/bad${i}.m3u8` });
  streams.push({ url: 'https://one.example/0.m3u8' }); // listed twice
  const h2 = new HealthStore(path.join(dir, 'h2.json'));
  const p = await h2.run(streams, { probeFn: fake, gap: 0, limit: 8 });
  assert.equal(p.total, 8, 'run limit');
  assert.equal(maxPerHost, 1, 'one check at a time per host');
  assert.ok(maxAll <= 3);
  const p2 = await h2.run(streams, { probeFn: fake, gap: 0 });
  assert.equal(p2.total, 2, 'only streams that are due (the rest were just checked)');
  assert.equal(h2.status('https://two.example/bad0.m3u8'), 'failing');
  const timed = new HealthStore(path.join(dir, 'h3.json'));
  const t0 = Date.now();
  await timed.run([{ url: 'https://g.example/1' }, { url: 'https://g.example/2' }], { probeFn: async () => ({ ok: true }), gap: 120 });
  assert.ok(Date.now() - t0 >= 110, 'pause between requests to the same host');

  // Saved to disk and read back.
  h.save(true);
  assert.equal(new HealthStore(file).status(U), 'ok');

  // --- the IPTV tab: healthiest address first, dead channels hidden ---
  const { IptvManager } = require('../src/iptv');
  const mem = { iptv: { playlists: [{ builtin: 'freetv', enabled: false }, { builtin: 'mjh', enabled: false }, { id: 'p1', name: 'Mine', url: 'https://lists.example/a.m3u' }] } };
  const lists = {
    'https://lists.example/a.m3u': '#EXTM3U\n#EXTINF:-1 tvg-id="Same.us",Same Channel\nhttps://s1.example/a.m3u8\n#EXTINF:-1 tvg-id="Same.us",Same Channel HD\nhttps://s2.example/b.m3u8\n#EXTINF:-1,Gone TV\nhttps://s3.example/gone.m3u8\n',
  };
  util.setFetch(async url => (url in lists ? { ok: true, status: 200, arrayBuffer: async () => Buffer.from(lists[url]) } : { ok: false, status: 404 }));
  const ctx = { noHealthTimer: true, log: () => {}, store: { get: k => mem[k], set: (k, v) => { mem[k] = v; } } };
  const m = new IptvManager(ctx, fs.mkdtempSync(path.join(os.tmpdir(), 'sc-iptvh-')));
  m.health.now = () => now;
  m.health.record('https://s1.example/a.m3u8', { ok: false, error: 'HTTP 500' });
  m.health.record('https://s2.example/b.m3u8', { ok: true, ms: 300 });
  for (let i = 0; i < 5; i++) { m.health.record('https://s3.example/gone.m3u8', { ok: false, error: 'HTTP 404' }); now += 13 * HOUR; }
  let out = await m.load();
  assert.deepEqual(out.channels.map(c => c.name), ['Same Channel'], 'merged, dead one hidden');
  const same = out.channels[0];
  assert.deepEqual(same.streams.map(s => s.url), ['https://s2.example/b.m3u8', 'https://s1.example/a.m3u8'], 'working address first');
  assert.equal(same.health.status, 'ok');
  assert.deepEqual([same.health.working, same.health.total], [1, 2]);
  assert.equal(m.resolve(same.aliases[0], 0).url, 'https://s2.example/b.m3u8', 'either key plays the best address');
  assert.deepEqual([out.health.dead, out.health.merged], [1, 1]);
  assert.equal(out.sources.find(s => s.id === 'p1').deadCount, 1);
  m.setHealth({ showDead: true });
  out = await m.load();
  assert.equal(out.channels.find(c => c.name === 'Gone TV').health.status, 'dead');
  m.setHealth({ merge: false });
  assert.equal((await m.load()).channels.length, 3);
  m.setHealth({ merge: true });
  out = await m.load();
  // Playback counts: the address that just played moves back up.
  assert.equal(m.report(same.key, 1, true), 'ok');
  assert.equal(m.report('iptv:pl:nope', 0, false), null);

  // Export: one entry per channel, best address first, dead left out.
  m.setHealth({ showDead: true });
  out = await m.load();
  const keys = out.channels.map(c => c.key);
  let ex = m.exportPlaylist({ keys: [...keys, ...out.channels[0].aliases], guideName: 'My.xml.gz' });
  assert.equal(ex.count, 1, 'dead channel and repeated keys left out');
  assert.match(ex.m3u, /^#EXTM3U url-tvg="My\.xml\.gz"/);
  assert.match(ex.m3u, /#EXTINF:-1 tvg-id="Same\.us" tvg-name="Same Channel" group-title="Other",Same Channel\nhttps:\/\/s2\.example\/b\.m3u8\n/);
  assert.ok(!/gone/.test(ex.m3u));
  assert.match(ex.guide, /<channel id="Same\.us"><display-name>Same Channel<\/display-name><\/channel>/);
  ex = m.exportPlaylist({ keys, backups: true });
  assert.equal(ex.backups, 1);
  assert.match(ex.m3u, /,Same Channel \(backup 1\)\nhttps:\/\/s1\.example\/a\.m3u8/);
  assert.ok(!/url-tvg/.test(ex.m3u) && ex.guide === null);
  m.setHealth({ showDead: false });
  const { buildM3U, buildXmltv } = require('../src/iptv/export');
  const one = buildM3U([{ key: 'iptv:pl:x:1', name: 'A, "B"', category: 'News', logo: 'https://l/a.png', streams: [{ url: 'https://h/a.m3u8', userAgent: 'UA/1', referrer: 'https://r/' }] }]);
  assert.equal(one.text, '#EXTM3U\n#EXTINF:-1 tvg-id="sc.iptv.pl.x.1" tvg-name="A, B" tvg-logo="https://l/a.png" group-title="News",A "B"\n#EXTVLCOPT:http-user-agent=UA/1\n#EXTVLCOPT:http-referrer=https://r/\nhttps://h/a.m3u8\n');
  const gx = buildXmltv([{ key: 'k', tvgId: 'X.us', name: 'X & Y', programs: [{ title: 'Late <News>', start: Date.UTC(2026, 0, 2, 3, 4, 5), end: Date.UTC(2026, 0, 2, 4, 0, 0) }] }]);
  assert.match(gx.text, /<programme start="20260102030405 \+0000" stop="20260102040000 \+0000" channel="X\.us"><title>Late &lt;News&gt;<\/title><\/programme>/);
  const { parseM3U } = require('../src/iptv/m3u');
  assert.deepEqual(parseM3U(one.text).entries.map(e => [e.name, e.userAgent, e.referrer]), [['A "B"', 'UA/1', 'https://r/']], 'readable by our own importer');

  // Groups picked with ⚙.
  const g = await m.playlistGroups('p1');
  assert.deepEqual(g.groups, [{ name: 'Other', count: 3 }]);
  m.updatePlaylist('p1', { groups: ['Nothing'] });
  assert.equal((await m.load()).channels.length, 0);
  m.updatePlaylist('p1', { groups: [], url: 'https://github.com/a/b/blob/main/c.m3u' });
  assert.equal(mem.iptv.playlists.find(x => x.id === 'p1').url, 'https://raw.githubusercontent.com/a/b/main/c.m3u');

  // Duplicate detection: tvg-id first, then cleaned-up names.
  const { groupDuplicates, normName } = require('../src/iptv');
  assert.equal(normName('Rai 1 (1080p) [Geo-blocked]'), normName('RAI 1 HD'));
  assert.equal(normName('CNN US'), normName('cnn.us'));
  assert.equal(normName('Now 80\'s FHD'), normName('Now 80s'));
  assert.notEqual(normName('CNN International'), normName('CNN'));
  const dup = groupDuplicates([
    { key: 'a', name: 'Rai 1', country: 'Italy', tvgId: 'Rai1.it' },
    { key: 'b', name: 'RAI 1 HD', category: 'Italy' },
    { key: 'c', name: 'Rai Uno', tvgId: 'rai1.it@SD' },
    { key: 'd', name: 'ABC News', category: 'Australia' },
    { key: 'e', name: 'ABC News', category: 'USA' },
    { key: 'f', name: 'ABC News (720p)', category: 'News' },
  ]).map(g => g.map(c => c.key).join(''));
  assert.deepEqual(dup, ['abc', 'df', 'e'], 'different countries are kept apart; a topic group is not a country');

  // Check interval: a setting from 6 to 12 hours.
  assert.equal(m.settings().health.interval, 6, 'every 6 hours by default');
  assert.equal(m.setHealth({ interval: 24 }).interval, 12);
  assert.equal(m.setHealth({ interval: 3 }).interval, 6);
  assert.equal(m.setHealth({ interval: 8 }).interval, 8);
  const h4 = new HealthStore(path.join(dir, 'h4.json'), { now: () => now });
  h4.record('https://i.example/a', { ok: true });
  now += 7 * HOUR;
  assert.ok(h4.due('https://i.example/a', 6 * HOUR) && !h4.due('https://i.example/a', 12 * HOUR));

  console.log('All health tests passed');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
