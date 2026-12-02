// Plex free live TV adapter.
//
// Plex now only hands out guest (no account) tokens to its own apps, and its
// streams need such a token. This app doesn't pretend to be a Plex app, so
// Plex channels can't play inside Stream Collector. Instead we read the
// channel list from Plex's public live TV page (watch.plex.tv/live-tv) and
// each channel opens on watch.plex.tv in your browser.
const { request } = require('./util');

const LIVE_PAGE = 'https://watch.plex.tv/live-tv';
const CHANNEL_RE = /\{"id":"([0-9a-f]{24}-[0-9a-f]{24})","slug":"([^"]+)","title":"([^"]+)","thumb":"([^"]*)"/g;

function decode(s) {
  return s
    .replace(/\\+u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\+\//g, "/");
}

// The page embeds its data as escaped JSON text; strip the escaping around
// quotes, then pick out each channel's id, slug, title and logo.
function parseChannels(html) {
  const text = html.replace(/\\+"/g, '"');
  const seen = new Map();
  for (const m of text.matchAll(CHANNEL_RE)) {
    if (seen.has(m[1])) continue;
    seen.set(m[1], { id: m[1], slug: m[2], title: decode(m[3]), thumb: decode(m[4]) });
  }
  return [...seen.values()];
}

module.exports = function createPlex(ctx) {
  return {
    id: 'plex',
    name: 'Plex',
    homepage: LIVE_PAGE,

    async listChannels() {
      const html = await (await request(LIVE_PAGE, { headers: { Accept: 'text/html' }, timeoutMs: 45000 })).text();
      const chans = parseChannels(html);
      if (!chans.length) throw new Error('Could not read the channel list from watch.plex.tv (Plex may have changed its site)');
      ctx.log(`Plex: ${chans.length} channels`);
      return chans.map(c => ({
        id: c.id,
        name: c.title,
        number: null,
        category: 'Plex Live TV',
        logo: c.thumb || null,
        description: '',
        nowPlaying: null,
        playable: false,
        webOnlyReason: 'Plex only plays its free channels in its own apps and website',
        webUrl: `https://watch.plex.tv/live-tv/channel/${c.slug}`,
      }));
    },

    async resolveStream(channel) {
      return { type: 'web', url: channel.webUrl, reason: channel.webOnlyReason };
    },
  };
};

module.exports.parseChannels = parseChannels;
