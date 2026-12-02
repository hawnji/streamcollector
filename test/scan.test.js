// Offline tests for the site scanner and "My sites" rescan.
const assert = require('assert');
const { scanSite, parseRobots, robotsAllows, sameSite } = require('../src/scan/siteScan');
const createSites = require('../src/sources/sites');

const LIVE = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\na.ts\n';
const VOD = LIVE + '#EXT-X-ENDLIST\n';
const MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow/index.m3u8\n';
const DRM = '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x",KEYFORMAT="com.apple.streamingkeydelivery"\n#EXTINF:4,\na.ts\n';

let files;
let pages;
const fetchText = async url => { if (!(url in files)) throw new Error('HTTP 404'); return files[url]; };
const loadPage = async url => { if (!pages[url]) throw new Error('not found'); return pages[url]; };
const noSleep = async () => {};

function reset() {
  files = {
    'https://tv.example/robots.txt': 'User-agent: *\nDisallow: /private\n',
    'https://cdn.example/news/master.m3u8': MASTER,
    'https://cdn.example/news/low/index.m3u8': LIVE,
    'https://cdn.example/news/low/index2.m3u8': LIVE, // variant of the same channel
    'https://ads.doubleclick.net/ad.m3u8': LIVE,
    'https://cdn.example/trailer.m3u8': VOD,
    'https://cdn.example/sports.m3u8': LIVE,
    'https://cdn.example/premium.m3u8': DRM,
  };
  pages = {
    'https://tv.example/live': {
      title: 'Example TV Live',
      candidates: ['https://cdn.example/news/master.m3u8', 'https://cdn.example/news/low/index2.m3u8', 'https://ads.doubleclick.net/ad.m3u8', 'https://cdn.example/trailer.m3u8'],
      links: [
        { href: '/channel/sports', text: 'Sports channel' },
        { href: 'https://www.tv.example/channel/premium', text: 'Premium' },
        { href: '/private/secret', text: 'Private' },
        { href: 'https://other.example/live', text: 'Other site' },
        { href: '/about', text: 'About us' },
        { href: '/logo.png', text: '' },
      ],
    },
    'https://tv.example/channel/sports': { title: 'Sports', candidates: ['https://cdn.example/sports.m3u8', 'https://cdn.example/news/master.m3u8'], links: [] },
    'https://www.tv.example/channel/premium': { title: 'Premium', candidates: ['https://cdn.example/premium.m3u8'], links: [] },
    'https://tv.example/about': { title: 'About', candidates: [], links: [] },
  };
}

(async () => {
  // robots.txt
  const rules = parseRobots('User-agent: googlebot\nDisallow: /\n\nUser-agent: *\nDisallow: /private\nAllow: /private/ok\nDisallow: /*.php$\n');
  assert.ok(robotsAllows(rules, 'https://x/live'));
  assert.ok(!robotsAllows(rules, 'https://x/private/a'));
  assert.ok(robotsAllows(rules, 'https://x/private/ok/1'));
  assert.ok(!robotsAllows(rules, 'https://x/page.php'));
  assert.ok(robotsAllows(parseRobots('User-agent: *\nDisallow:\n'), 'https://x/anything'));
  assert.ok(sameSite('https://www.tv.example/a', 'https://tv.example/b'));
  assert.ok(!sameSite('https://other.example/a', 'https://tv.example/b'));

  // Single page: keeps the live master only (no ads, no VOD trailer, no duplicate variant).
  reset();
  const one = await scanSite('https://tv.example/live', { followLinks: false, loadPage, fetchText, sleep: noSleep });
  assert.deepEqual(one.pages.map(p => p.streams), [['https://cdn.example/news/master.m3u8']]);

  // Following links: same site only, robots respected, DRM skipped, duplicates dropped.
  const visited = [];
  const many = await scanSite('https://tv.example/live', { followLinks: true, fetchText, sleep: noSleep, loadPage: async u => { visited.push(u); return loadPage(u); } });
  assert.ok(!visited.some(u => u.includes('other.example')), 'never leaves the site');
  assert.ok(!visited.some(u => u.includes('/private')), 'obeys robots.txt');
  assert.ok(!visited.some(u => u.endsWith('.png')), 'skips files');
  assert.equal(many.skippedByRobots, 1);
  const all = many.pages.flatMap(p => p.streams);
  assert.deepEqual(all.sort(), ['https://cdn.example/news/master.m3u8', 'https://cdn.example/sports.m3u8']);
  assert.ok(many.pages.find(p => p.title === 'Premium').drm, 'DRM page flagged');

  // Link cap
  pages['https://tv.example/live'].links = Array.from({ length: 60 }, (_, i) => ({ href: `/p${i}`, text: `Page ${i}` }));
  for (let i = 0; i < 60; i++) pages[`https://tv.example/p${i}`] = { title: 'p', candidates: [], links: [] };
  const capped = await scanSite('https://tv.example/live', { followLinks: true, loadPage, fetchText, sleep: noSleep });
  assert.equal(capped.pages.length, 26, 'start page + 25 linked pages');

  // "My sites": add, list, then the site changes its stream address and rescan finds it.
  reset();
  const mem = {};
  const sites = createSites({ store: { get: k => mem[k], set: (k, v) => { mem[k] = v; } }, scanner: { loadPage, fetchText }, log: () => {} });
  await sites.addSite('tv.example/live', true);
  let chans = await sites.listChannels();
  assert.equal(chans.filter(c => c.playable).length, 2);
  const news = chans.find(c => c.streamUrl === 'https://cdn.example/news/master.m3u8');
  assert.equal(news.webUrl, 'https://tv.example/live');
  await assert.rejects(() => sites.addSite('https://tv.example/live', false), /already/);

  files['https://cdn.example/news-v2/master.m3u8'] = MASTER;
  files['https://cdn.example/news-v2/low/index.m3u8'] = LIVE;
  pages['https://tv.example/live'].candidates = ['https://cdn.example/news-v2/master.m3u8'];
  const res = await sites.rescan(news);
  assert.equal(res.url, 'https://cdn.example/news-v2/master.m3u8');
  assert.equal(res.changed, true);
  chans = await sites.listChannels();
  const again = chans.find(c => c.id === news.id);
  assert.equal(again.streamUrl, 'https://cdn.example/news-v2/master.m3u8', 'same channel id, new address');

  // Page no longer has a stream: rescan reports nothing.
  pages['https://tv.example/live'].candidates = [];
  assert.equal(await sites.rescan(again), null);

  // Plex: schedule entries that follow a channel in the public page.
  const { parseChannels } = require('../src/sources/plex');
  const b = Math.floor(Date.now() / 1000) - 600;
  const page = `{"id":"${'a'.repeat(24)}-${'b'.repeat(24)}","slug":"one","title":"One","thumb":"x"} "airings":[{"id":"1","title":"Show A","subtitle":"x","data":{"guid":"g","duration":1,"beginsAt":${b},"endsAt":${b + 1800}}}] ` +
    `{"id":"${'c'.repeat(24)}-${'d'.repeat(24)}","slug":"two","title":"Two","thumb":"y"}`;
  const pc = parseChannels(page);
  assert.equal(pc[0].airings.length, 1);
  assert.equal(pc[0].airings[0].title, 'Show A');
  assert.equal(pc[1].airings.length, 0);

  console.log('All scanner tests passed');
})().catch(e => { console.error(e); process.exit(1); });
