// "My sites": web pages the user adds. The app scans each page (and, if asked,
// up to 25 linked pages on the same site) for live streams. When a stream
// stops working, the page is scanned again to find its new address.
const crypto = require('crypto');
const { scanSite } = require('../scan/siteScan');

const hash = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);

function normalizeUrl(input) {
  let s = String(input || '').trim();
  if (!s) throw new Error('Enter a web address');
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  const u = new URL(s);
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http and https addresses work');
  u.hash = '';
  return u.toString();
}

module.exports = function createSites(ctx) {
  const load = () => ctx.store.get('sites') || [];
  const save = sites => ctx.store.set('sites', sites);

  function channelsFromScan(site, scan) {
    const out = [];
    for (const page of scan.pages) {
      const base = (page.linkText && page.linkText.length > 2 ? page.linkText : page.title) || new URL(page.pageUrl).hostname;
      page.streams.forEach((url, i) => {
        out.push({
          id: `${hash(page.pageUrl)}-${i}`,
          name: page.streams.length > 1 ? `${base} (${i + 1})` : base,
          pageUrl: page.pageUrl,
          streamUrl: url,
          playable: true,
        });
      });
      // A page that clearly has a player we can't use still gets a card, so
      // the user can open it in the browser.
      if (!page.streams.length && (page.drm || page.blocked) && page.pageUrl === site.url) {
        out.push({ id: `${hash(page.pageUrl)}-web`, name: base, pageUrl: page.pageUrl, streamUrl: null, playable: false, drm: !!page.drm });
      }
    }
    return out;
  }

  function summarize(scan, chans) {
    const n = chans.filter(c => c.playable).length;
    if (n) return { status: 'ok', message: `${n} stream${n > 1 ? 's' : ''} found` };
    const p = scan.pages[0] || {};
    if (p.drm) return { status: 'none', message: 'Its streams are DRM protected, so they open in the browser' };
    if (p.blocked) return { status: 'none', message: 'The site only lets its own page play the stream, so it opens in the browser' };
    return { status: 'none', message: 'No live stream found on this page' };
  }

  async function runScan(site, onProgress) {
    const scan = await scanSite(site.url, {
      followLinks: site.followLinks,
      loadPage: ctx.scanner.loadPage,
      fetchText: ctx.scanner.fetchText,
      onProgress,
    });
    const chans = channelsFromScan(site, scan);
    // Keep ids stable so favorites and Multiview survive a rescan.
    site.channels = chans;
    site.title = (scan.pages[0] && scan.pages[0].title) || site.title || new URL(site.url).hostname;
    site.lastScan = Date.now();
    site.skippedByRobots = scan.skippedByRobots;
    Object.assign(site, summarize(scan, chans));
    return site;
  }

  return {
    id: 'sites',
    name: 'My sites',
    noCache: true,

    listSites() {
      return load().map(s => ({
        id: s.id, url: s.url, title: s.title, followLinks: s.followLinks, status: s.status, message: s.message,
        lastScan: s.lastScan, count: (s.channels || []).filter(c => c.playable).length, skippedByRobots: s.skippedByRobots || 0,
      }));
    },

    async addSite(input, followLinks, onProgress) {
      const url = normalizeUrl(input);
      const sites = load();
      if (sites.some(s => s.url === url)) throw new Error('That site is already in your list');
      const site = { id: hash(url), url, followLinks: !!followLinks, channels: [] };
      await runScan(site, onProgress);
      save([...load().filter(s => s.id !== site.id), site]);
      return site;
    },

    async rescanSite(id, onProgress) {
      const site = load().find(s => s.id === id);
      if (!site) throw new Error('Site not found');
      try {
        await runScan(site, onProgress);
      } catch (e) {
        site.status = 'error';
        site.message = `Scan failed: ${e.message}`;
      }
      save(load().map(s => (s.id === id ? site : s)));
      return site;
    },

    removeSite(id) { save(load().filter(s => s.id !== id)); },

    async listChannels() {
      return load().flatMap(site => (site.channels || []).map(c => ({
        ...c,
        siteId: site.id,
        category: site.title || new URL(site.url).hostname,
        description: c.pageUrl,
        webUrl: c.pageUrl,
        // A page whose stream only plays in its own player (not DRM) plays
        // in a page tile instead.
        playable: c.playable || !c.drm,
        playsInPage: !c.streamUrl && !c.drm,
      })));
    },

    async resolveStream(channel) {
      if (channel.streamUrl) return { type: 'hls', url: channel.streamUrl };
      return channel.drm ? { type: 'web', url: channel.pageUrl, reason: 'This stream is DRM protected' } : { type: 'page', url: channel.pageUrl };
    },

    // Called when a stream fails: scan just that page again and update it.
    async rescan(channel) {
      const sites = load();
      const site = sites.find(s => s.id === channel.siteId);
      if (!site) throw new Error('Site not found');
      const scan = await scanSite(channel.pageUrl, { followLinks: false, loadPage: ctx.scanner.loadPage, fetchText: ctx.scanner.fetchText });
      const page = scan.pages[0];
      const idx = Number(String(channel.id).split('-').pop()) || 0;
      const newUrl = page.streams[idx] || page.streams[0] || null;
      const stored = (site.channels || []).find(c => c.id === channel.id);
      if (stored) {
        stored.streamUrl = newUrl;
        stored.playable = !!newUrl;
        stored.drm = !newUrl && !!page.drm;
      }
      site.lastScan = Date.now();
      save(sites.map(s => (s.id === site.id ? site : s)));
      return newUrl ? { type: 'hls', url: newUrl, changed: newUrl !== channel.streamUrl } : null;
    },
  };
};

module.exports.normalizeUrl = normalizeUrl;
