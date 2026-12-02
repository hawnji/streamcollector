// Plex free live TV adapter.
//
// Plex now only hands out guest (no account) tokens to its own apps, and its
// streams need such a token. This app doesn't pretend to be a Plex app.
// Instead we read the channel list from Plex's public live TV page
// (watch.plex.tv/live-tv), and each channel plays in a "page tile": Plex's
// own channel page and player, shown inside the grid. "Open in browser"
// stays available.
const { request, toPrograms } = require('./util');

const LIVE_PAGE = 'https://watch.plex.tv/live-tv';
// Schedule entries that follow a channel in the page ("airings").
const AIRING_RE = /"title":"([^"]+)","subtitle":"[^"]*","data":\{"guid":"[^"]*","duration":\d+,"beginsAt":(\d+),"endsAt":(\d+)/g;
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
  const marks = [];
  for (const m of text.matchAll(CHANNEL_RE)) {
    marks.push({ id: m[1], at: m.index });
    if (seen.has(m[1])) continue;
    seen.set(m[1], { id: m[1], slug: m[2], title: decode(m[3]), thumb: decode(m[4]), airings: [] });
  }
  // Plex's public page includes schedules for some channels (the rest need a
  // Plex sign-in). Each airing belongs to the channel listed just before it.
  let k = -1;
  for (const a of text.matchAll(AIRING_RE)) {
    while (k + 1 < marks.length && marks[k + 1].at < a.index) k++;
    if (k < 0) continue;
    seen.get(marks[k].id).airings.push({ title: decode(a[1]), start: Number(a[2]) * 1000, end: Number(a[3]) * 1000 });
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
        programs: toPrograms(c.airings, a => ({ title: a.title, subtitle: '', start: a.start, end: a.end })),
        playable: true,
        playsInPage: true,
        webUrl: `https://watch.plex.tv/live-tv/channel/${c.slug}`,
      }));
    },

    async resolveStream(channel) {
      return { type: 'page', url: channel.webUrl };
    },
  };
};

module.exports.parseChannels = parseChannels;
