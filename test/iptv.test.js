// Offline tests for the IPTV tab: iptv-org filtering, M3U and XMLTV parsing.
// Run with: npm test
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const util = require('../src/sources/util');
const { parseM3U } = require('../src/iptv/m3u');
const { parseXmltv, parseTime, decodeGuide } = require('../src/iptv/xmltv');
const org = require('../src/iptv/iptvorg');
const { IptvManager } = require('../src/iptv');
const { BUILTIN } = require('../src/iptv/builtin');

const now = Date.now();
const xt = ms => { const d = new Date(now + ms); const p = n => String(n).padStart(2, '0'); return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}00 +0000`; };

// --- M3U ---
const m3u = parseM3U(`﻿#EXTM3U url-tvg="https://epg.example/guide.xml.gz"
#EXTINF:-1 tvg-id="News1.us" tvg-logo="https://img/n1.png" group-title="News;Local",News One
#EXTVLCOPT:http-referrer=https://news.example/
https://cdn.example/news1.m3u8
#EXTINF:-1 tvg-name="Movie, Channel" group-title="Movies, Classic",Movies
https://cdn.example/movies.m3u8|User-Agent=Foo%2F1&Referer=https://m.example/
#EXTINF:-1,Local file
/home/user/file.ts
#EXTINF:-1,
https://cdn.example/nameless.m3u8
`);
assert.equal(m3u.epgUrl, 'https://epg.example/guide.xml.gz');
assert.equal(m3u.entries.length, 3, 'local files skipped');
assert.deepEqual([m3u.entries[0].name, m3u.entries[0].tvgId, m3u.entries[0].group, m3u.entries[0].referrer], ['News One', 'News1.us', 'News', 'https://news.example/']);
assert.equal(m3u.entries[1].group, 'Movies, Classic', 'comma inside quotes');
assert.equal(m3u.entries[1].url, 'https://cdn.example/movies.m3u8');
assert.equal(m3u.entries[1].userAgent, 'Foo/1');
assert.equal(m3u.entries[1].referrer, 'https://m.example/');
assert.equal(m3u.entries[2].name, 'cdn.example');

// --- XMLTV ---
assert.equal(parseTime('20261203143000 +0100'), Date.UTC(2026, 11, 3, 13, 30));
assert.equal(parseTime('20261203143000 -0500'), Date.UTC(2026, 11, 3, 19, 30));
const xml = `<?xml version="1.0"?><tv>
<channel id="News1.us"><display-name>News One</display-name></channel>
<channel id="other.id"><display-name lang="en">Movies</display-name></channel>
<programme start="${xt(-30 * 60000)}" stop="${xt(30 * 60000)}" channel="News1.us"><title lang="en">Morning &amp; News</title><sub-title>Part 1</sub-title></programme>
<programme start="${xt(30 * 60000)}" stop="${xt(90 * 60000)}" channel="News1.us"><title><![CDATA[Later <News>]]></title></programme>
<programme start="${xt(-5 * 3600000)}" stop="${xt(-4 * 3600000)}" channel="News1.us"><title>Old</title></programme>
<programme start="${xt(0)}" stop="${xt(3600000)}" channel="other.id"><title>Film</title></programme>
<programme start="${xt(0)}" stop="${xt(3600000)}" channel="nobody"><title>X</title></programme>
</tv>`;
const progs = parseXmltv(xml, { wanted: new Set(['News1.us', 'iptv:pl:x:movies']), names: new Map([['movies', 'iptv:pl:x:movies']]), from: now - 3600000, to: now + 7 * 3600000 });
assert.deepEqual(progs.get('News1.us').map(p => p.title), ['Morning & News', 'Later <News>']);
assert.equal(progs.get('News1.us')[0].subtitle, 'Part 1');
assert.deepEqual(progs.get('iptv:pl:x:movies').map(p => p.title), ['Film'], 'matched by display name');
assert.ok(!progs.has('nobody'));
assert.equal(decodeGuide(zlib.gzipSync(Buffer.from('<tv/>'))), '<tv/>');

// --- iptv-org ---
const api = {
  channels: [
    { id: 'News1.us', name: 'News One', country: 'US', categories: ['news'], is_nsfw: false, website: 'https://news.example' },
    { id: 'Pirate.us', name: 'Pirated Sports', country: 'US', categories: ['sports'], is_nsfw: false },
    { id: 'Adult.us', name: 'Adult', country: 'US', categories: ['xxx'], is_nsfw: true },
    { id: 'Gone.fr', name: 'Gone', country: 'FR', categories: ['news'], is_nsfw: false, closed: '2020-01-01' },
    { id: 'Info.fr', name: 'Info', country: 'FR', categories: ['news'], is_nsfw: false },
  ],
  streams: [
    { channel: 'News1.us', feed: 'SD', url: 'https://cdn/n1-480.m3u8', quality: '480p', labels: [] },
    { channel: 'News1.us', feed: 'SD', url: 'https://cdn/n1-1080.m3u8', quality: '1080p', labels: [], referrer: 'https://news.example/', user_agent: 'UA/1' },
    { channel: 'News1.us', feed: 'SD', url: 'https://cdn/n1-geo.m3u8', quality: '1080p', labels: ['Geo-blocked'] },
    { channel: 'Pirate.us', url: 'https://cdn/p.m3u8' },
    { channel: 'Adult.us', url: 'https://cdn/a.m3u8' },
    { channel: 'Gone.fr', url: 'https://cdn/g.m3u8' },
    { channel: 'Info.fr', feed: 'SD', url: 'https://cdn/i.m3u8' },
    { channel: null, url: 'https://cdn/unknown.m3u8', title: 'Unknown' },
    { channel: 'Info.fr', url: 'rtmp://cdn/i' },
  ],
  feeds: [
    { channel: 'News1.us', id: 'SD', is_main: true, languages: ['eng'] },
    { channel: 'Info.fr', id: 'SD', is_main: true, languages: ['fra'] },
  ],
  logos: [{ channel: 'News1.us', feed: null, in_use: true, width: 300, height: 100, format: 'PNG', url: 'https://img/n1.png' }],
  blocklist: [{ channel: 'Pirate.us', reason: 'dmca' }],
  countries: [{ code: 'US', name: 'United States', flag: '🇺🇸' }, { code: 'FR', name: 'France', flag: '🇫🇷' }, { code: 'DE', name: 'Germany' }],
  categories: [{ id: 'news', name: 'News' }, { id: 'sports', name: 'Sports' }, { id: 'xxx', name: 'XXX' }],
  languages: [{ code: 'eng', name: 'English' }, { code: 'fra', name: 'French' }, { code: 'deu', name: 'German' }],
};
const index = org.buildIndex(api);
assert.deepEqual(index.entries.map(e => e.id), ['Adult.us', 'Info.fr', 'News1.us'], 'blocklisted, closed and unknown channels left out');
assert.deepEqual(index.countries.map(c => c.id), ['FR', 'US']);
assert.deepEqual(index.categories.map(c => c.id), ['news'], 'adult-only category not offered by default');
const n1 = index.entries.find(e => e.id === 'News1.us');
assert.deepEqual(n1.streams.map(s => s.url), ['https://cdn/n1-1080.m3u8', 'https://cdn/n1-480.m3u8', 'https://cdn/n1-geo.m3u8'], 'best stream first');
assert.equal(n1.logo, 'https://img/n1.png');
assert.ok(org.filterEntries(index, {}).needsFilter, 'nothing loads without a filter');
assert.deepEqual(org.filterEntries(index, { countries: ['US'] }).list.map(e => e.id), ['News1.us'], 'adult hidden by default');
assert.deepEqual(org.filterEntries(index, { countries: ['US'], nsfw: true }).list.map(e => e.id), ['Adult.us', 'News1.us']);
assert.deepEqual(org.filterEntries(index, { languages: ['fra'] }).list.map(e => e.id), ['Info.fr']);
assert.deepEqual(org.filterEntries(index, { categories: ['news'], countries: ['FR'] }).list.map(e => e.id), ['Info.fr']);
assert.deepEqual([index.adultCategory.name, index.adultCategory.count], ['Adult (NSFW)', 1]);
assert.ok(org.filterEntries(index, { categories: [org.ADULT] }).needsFilter, 'adult category ignored unless adult channels are allowed');
assert.deepEqual(org.filterEntries(index, { categories: [org.ADULT], nsfw: true }).list.map(e => e.id), ['Adult.us']);
assert.deepEqual(org.filterEntries(index, { categories: ['news', org.ADULT], nsfw: true }).list.map(e => e.id), ['Adult.us', 'Info.fr', 'News1.us']);

// --- Manager (playlists, guides, headers) ---
const guideXml = xml;
let busy = 0;
const routes = {
  'iptv-org.github.io/api/': u => api[u.pathname.split('/').pop().replace('.json', '')],
  'lists.example/my.m3u': () => `#EXTM3U x-tvg-url="https://epg.example/g.xml.gz"\n#EXTINF:-1 tvg-id="News1.us",News One\nhttps://cdn/n1.m3u8\n#EXTINF:-1,Movies\nhttps://cdn/movies.mp4\n`,
  'epg.example/g.xml.gz': () => zlib.gzipSync(Buffer.from(guideXml)),
  'raw.githubusercontent.com/Free-TV/IPTV/': () => [
    '#EXTM3U x-tvg-url="https://epg.example/a.xml.gz, https://epg.example/b.xml.gz"',
    '#EXTINF:-1 group-title="Italy",Rai 1', 'https://mediapolis.rai.it/rai1.m3u8',
    '#EXTINF:-1 group-title="Poland",HBO 2 (Poland) (1080p)', 'https://hbo.example/hbo2.m3u8',
    '#EXTINF:-1 group-title="Poland",TVP Info', 'http://185.227.34.179:8080/tvp/index.m3u8',
    '#EXTINF:-1 group-title="Czech",Nova Cinema', 'https://sktv.mxnticek.eu/new/stream.php?ch=NovaCinema',
    '#EXTINF:-1 group-title="Movies",Pluto TV Action', 'http://service-stitcher.clusters.pluto.tv/stitch/hls/channel/x/master.m3u8',
    '#EXTINF:-1 group-title="Italy",Discovery Channel', 'https://streaming.aurora.enhanced.live/live/disc.m3u8',
    '#EXTINF:-1 group-title="UK",Some Channel', 'https://www.youtube.com/@x/live',
  ].join('\n'),
  'i.mjh.nz/all/raw-tv.m3u8': () => '#EXTM3U x-tvg-url="https://i.mjh.nz/all/epg.xml.gz"\n#EXTINF:-1 tvg-id="mjh-seven-syd" group-title="Sydney",Seven\n#EXTVLCOPT:http-user-agent=otg/1.5.1\nhttps://i.mjh.nz/.r/seven-syd.m3u8\n',
  'lists.example/packed.m3u.gz': () => zlib.gzipSync(Buffer.from('#EXTM3U\n#EXTINF:-1,Packed One\nhttps://cdn/p1.m3u8\n')),
  'raw.githubusercontent.com/someone/lists/main/busy.m3u': () => (busy-- > 0 ? { status429: true } : '#EXTM3U\n#EXTINF:-1,Busy One\nhttps://cdn/b1.m3u8\n'),
  'i.mjh.nz/all/epg.xml.gz': () => zlib.gzipSync(Buffer.from('<tv></tv>')),
};
util.setFetch(async url => {
  const u = new URL(url);
  const key = Object.keys(routes).find(k => (u.host + u.pathname).startsWith(k));
  if (!key) return { ok: false, status: 404 };
  const body = routes[key](u);
  if (body && body.status429) return { ok: false, status: 429, headers: { get: h => (h === 'retry-after' ? '0' : null) } };
  return {
    ok: true, status: 200,
    json: async () => body,
    text: async () => (Buffer.isBuffer(body) ? body.toString() : typeof body === 'string' ? body : JSON.stringify(body)),
    arrayBuffer: async () => (Buffer.isBuffer(body) ? body : Buffer.from(String(body))),
  };
});

(async () => {
  const mem = {};
  const ctx = { noHealthTimer: true, log: () => {}, store: { get: k => mem[k], set: (k, v) => { mem[k] = v; } } };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-iptv-'));
  const m = new IptvManager(ctx, dir);
  const community = BUILTIN.filter(b => b.optIn);
  assert.equal(community.length, 16);
  assert.equal(new Set(BUILTIN.map(b => b.id)).size, BUILTIN.length);
  assert.equal(new Set(BUILTIN.map(b => b.url)).size, BUILTIN.length);
  for (const b of community) {
    const u = new URL(b.url);
    assert.equal(u.protocol, 'https:');
    assert.ok(!u.search && !u.username && !u.password);
  }
  let downloads = 0;
  const roku = community.find(b => b.id === 'roku');
  const rokuUrl = new URL(roku.url);
  routes[rokuUrl.host + rokuUrl.pathname] = () => {
    downloads++;
    return '#EXTM3U\n#EXTINF:-1 group-title="Movies",Example\nhttps://cdn.example/movie.m3u8\n';
  };
  let r = await m.load();
  assert.equal(downloads, 0);
  assert.equal(r.sources.filter(s => s.builtin && !s.enabled).length, 16);
  m.updatePlaylist('roku', { enabled: true, groups: ['Movies'] });
  const restarted = new IptvManager(ctx, dir);
  const enabled = (await restarted.load()).sources.find(s => s.id === 'roku');
  assert.equal(enabled.count, 1);
  assert.equal(enabled.groupsPicked, 1);
  assert.equal(downloads, 1);
  m.updatePlaylist('roku', { enabled: false, groups: [] });
  const personal = { id: 'prior', name: 'My list', url: roku.url, enabled: false, groups: ['Movies'], epgUrl: 'https://guide.example/a.xml' };
  const previous = new IptvManager({ ...ctx, store: { get: () => ({ playlists: [personal] }) } }, dir);
  assert.deepEqual(previous.settings().playlists.filter(p => p.url === roku.url), [personal]);
  assert.equal(r.sources[0].needsFilter, true);
  assert.equal(r.channels.filter(c => c.key.startsWith('iptv:org:')).length, 0);
  const opts = await m.orgOptions();
  assert.deepEqual(opts.countries.map(c => c.name), ['🇫🇷 France', '🇺🇸 United States']);
  m.setOrg({ categories: [org.ADULT], nsfw: true });
  r = await m.load();
  assert.deepEqual(r.channels.filter(c => c.key.startsWith('iptv:org:')).map(c => [c.name, c.category]), [['Adult', 'Adult (NSFW)']]);
  m.setOrg({ nsfw: false });
  assert.equal((await m.load()).sources[0].needsFilter, true);
  m.setOrg({ countries: ['US'], categories: [] });
  assert.throws(() => m.setOrg({ epgUrl: 'file:///etc/passwd' }));

  await assert.rejects(m.addPlaylist({ url: 'https://lists.example/missing.m3u' }));
  await assert.rejects(m.addPlaylist({ text: 'not a playlist', fileName: 'x.m3u' }), /No channels/);
  // github.com links go to the raw file host; a 429 is waited out and retried.
  busy = 1;
  const gh = await m.addPlaylist({ url: 'https://github.com/someone/lists/blob/main/busy.m3u' });
  assert.equal(gh.playlist.url, 'https://raw.githubusercontent.com/someone/lists/main/busy.m3u');
  assert.equal(gh.count, 1, 'retried after HTTP 429');
  // Still rate-limited after the retries: the saved copy is used.
  busy = 9;
  r = await m.load(true);
  const ghSrc = r.sources.find(x => x.id === gh.playlist.id);
  assert.equal(ghSrc.count, 1);
  assert.match(ghSrc.stale, /limiting how often/);
  m.removePlaylist(gh.playlist.id);
  busy = 9;
  await assert.rejects(m.addPlaylist({ url: 'https://raw.githubusercontent.com/someone/lists/main/busy.m3u' }), /Try again in a few minutes/);
  busy = 0;
  const packed = await m.addPlaylist({ url: 'https://lists.example/packed.m3u.gz' });
  assert.equal(packed.count, 1, 'gzip playlist by address');
  m.removePlaylist(packed.playlist.id);
  const added = await m.addPlaylist({ url: 'https://lists.example/my.m3u' });
  assert.equal(added.count, 2);
  assert.equal(added.playlist.name, 'lists.example');
  const fromFile = await m.addPlaylist({ text: '#EXTM3U\n#EXTINF:-1 group-title="Kids",Cartoons\nhttps://cdn/c.m3u8\n', fileName: 'family.m3u' });
  assert.equal(fromFile.playlist.name, 'family');

  r = await m.load();
  assert.deepEqual(r.sources.filter(s => s.enabled !== false).map(s => [s.name, s.count]), [['iptv-org', 1], ['Free-TV', 2], ['Australia & NZ (mjh)', 1], ['lists.example', 2], ['family', 1]]);
  assert.deepEqual(r.channels.filter(c => c.source === 'pl-freetv').map(c => c.name), ['Rai 1', 'Discovery Channel'], 'pay restreams, Pluto and YouTube left out');
  assert.ok(!r.sources[1].guideError && r.sources[1].guideCount == null, "Free-TV's guide files are not loaded");
  assert.equal(r.channels.find(c => c.source === 'pl-mjh').streams[0].userAgent, 'otg/1.5.1');
  assert.throws(() => m.removePlaylist('freetv'), /turned off/);
  m.updatePlaylist('freetv', { enabled: false, name: 'x' });
  const offList = await m.load();
  assert.deepEqual(offList.sources.find(s => s.id === 'freetv'), { ...offList.sources.find(s => s.id === 'freetv'), enabled: false, name: 'Free-TV', count: 0 });
  m.updatePlaylist('freetv', { enabled: true });
  // News One is in iptv-org and in the playlist (same guide ID): one card, all addresses.
  const plNews = r.channels.find(c => c.name === 'News One');
  assert.deepEqual(plNews.sources, ['iptv-org', 'lists.example'], 'duplicates merged');
  assert.equal(r.channels.filter(c => c.name === 'News One').length, 1);
  assert.equal(plNews.streams.length, 4);
  assert.ok(plNews.aliases.some(k => k.startsWith('iptv:pl:')) && plNews.aliases.includes('iptv:org:News1.us'));
  assert.equal(plNews.programs[0].title, 'Morning & News', 'guide from the playlist header');
  assert.equal(r.sources.find(s => s.name === 'lists.example').guideCount, 2, 'News One by id, Movies by name');
  assert.equal(r.channels.find(c => c.name === 'Cartoons').category, 'Kids');

  const orgNews = r.channels.find(c => c.key === 'iptv:org:News1.us');
  const res0 = m.resolve(orgNews.key, 0);
  assert.deepEqual([res0.type, res0.url, res0.alts], ['hls', 'https://cdn/n1-1080.m3u8', 4]);
  assert.deepEqual(res0.headerRule, { hostSuffix: 'cdn', headers: { 'User-Agent': 'UA/1', Referer: 'https://news.example/', Origin: 'https://news.example' } });
  assert.equal(m.resolve(orgNews.key, 1).headerRule, null, 'headers only for the stream that needs them');
  assert.equal(m.resolve(orgNews.key, 3).url, 'https://cdn/n1.m3u8', "the playlist's address comes after iptv-org's");
  assert.equal(m.resolve(orgNews.key, 4).type, 'web', 'out of alternatives');
  assert.equal(m.resolve(r.channels.find(c => c.name === 'Movies').key).type, 'file');

  // Playlist from a file survives a restart; removing deletes it.
  const m2 = new IptvManager(ctx, dir);
  r = await m2.load();
  assert.ok(r.channels.some(c => c.name === 'Cartoons'));
  m2.removePlaylist(fromFile.playlist.id);
  assert.ok(!(await m2.load()).channels.some(c => c.name === 'Cartoons'));

  // A list saved by an older version (no Adult category) is downloaded again.
  const saved = path.join(dir, 'iptv-org.json');
  const cur = JSON.parse(fs.readFileSync(saved, 'utf8'));
  assert.ok(cur.format);
  delete cur.index.adultCategory;
  fs.writeFileSync(saved, JSON.stringify({ updated: Date.now(), index: cur.index }));
  assert.equal((await new IptvManager(ctx, dir).orgOptions()).adultCategory.name, 'Adult (NSFW)');
  assert.ok(JSON.parse(fs.readFileSync(saved, 'utf8')).format, 'saved again in the new format');

  // iptv-org offline: the saved list is used.
  delete routes['iptv-org.github.io/api/'];
  const m3 = new IptvManager(ctx, dir);
  r = await m3.load(true);
  assert.equal(r.sources[0].ok, true);
  assert.equal(r.sources[0].count, 1);
  assert.ok(r.sources[0].stale);
  assert.ok(mem.iptv.playlists.some(p => p.builtin === 'freetv'), 'built-in on/off is saved');

  console.log('All IPTV tests passed');
})().catch(e => { console.error(e); process.exit(1); });
