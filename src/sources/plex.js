// Plex free live TV adapter.
//
// Plex now only hands out guest (no account) tokens to its own apps, and its
// streams need such a token. This app doesn't pretend to be a Plex app.
// Instead we read the channel list from Plex's public live TV page
// (watch.plex.tv/live-tv), and each channel plays in a "page tile": Plex's
// own channel page and player, shown inside the grid. "Open in browser"
// stays available.
const { request, toPrograms, GUIDE_HOURS } = require('./util');

const LIVE_PAGE = 'https://watch.plex.tv/live-tv';
// Schedule entries that follow a channel in the page ("airings").
const AIRING_RE = /"title":"([^"]+)","subtitle":"[^"]*","data":\{"guid":"[^"]*","duration":\d+,"beginsAt":(\d+),"endsAt":(\d+)/g;
// The guide's categories ("Movies", "News"...), named in the page.
const CATEGORY_RE = /key=(%2Flineups%2Fplex%2Fchannels[^"&\\]*)","title":"([^"]+)"/g;
const LUMA = 'https://watch.plex.tv/api/luma';
const SCHEDULE_TTL = 60 * 60 * 1000;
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
  const categories = [];
  for (const m of text.matchAll(CATEGORY_RE)) {
    const key = decodeURIComponent(m[1]);
    if (!categories.some(c => c.key === key)) categories.push({ key, title: decode(m[2]) });
  }
  const channels = [...seen.values()];
  channels.categories = categories;
  return channels;
}

// One guide category as Plex's own site loads it for visitors who aren't
// signed in: the category's channels with their airings for a day.
function parseCategory(list) {
  return (Array.isArray(list) ? list : []).filter(c => c && c.id).map(c => ({
    id: c.id,
    airings: (c.airings || []).filter(a => a && a.data && a.data.beginsAt).map(a => {
      const sub = a.previewData && a.previewData.subtitle;
      return {
        title: a.title,
        subtitle: sub && sub !== a.title ? sub : '',
        start: a.data.beginsAt * 1000,
        end: a.data.endsAt * 1000,
      };
    }),
  }));
}

const localDay = t => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

module.exports = function createPlex(ctx) {
  let schedule = { at: 0, byId: new Map(), catOf: new Map() };

  async function fetchCategory(key, day) {
    const luma = `https://luma.plex.tv/api/fragment/live-tv/category?key=${encodeURIComponent(key)}&startDate=${day}`;
    const res = await request(`${LUMA}?lumaCache=static-when-signed-out&url=${encodeURIComponent(encodeURIComponent(luma))}`, {
      method: 'POST', headers: { Accept: 'application/json', Origin: 'https://watch.plex.tv', Referer: LIVE_PAGE }, timeoutMs: 45000,
    });
    return parseCategory(await res.json());
  }

  // Schedules for every channel in Plex's guide categories (refreshed hourly).
  // If this fails, the few schedules embedded in the page are used.
  let inflight = null;
  function loadSchedules(categories) {
    if (Date.now() - schedule.at < SCHEDULE_TTL && schedule.byId.size) return Promise.resolve(schedule);
    if (!inflight) inflight = fetchSchedules(categories).finally(() => { inflight = null; });
    return inflight;
  }

  async function fetchSchedules(categories) {
    const now = Date.now();
    const days = [localDay(now)];
    if (localDay(now + (GUIDE_HOURS + 1) * 3600 * 1000) !== days[0]) days.push(localDay(now + (GUIDE_HOURS + 1) * 3600 * 1000));
    const jobs = [];
    for (const cat of categories) for (const day of days) jobs.push({ cat, day });
    const byId = new Map();
    const catOf = new Map();
    let ok = 0;
    for (let i = 0; i < jobs.length; i += 4) {
      await Promise.all(jobs.slice(i, i + 4).map(async ({ cat, day }) => {
        try {
          const rows = await fetchCategory(cat.key, day);
          ok++;
          for (const r of rows) {
            if (!/featured/i.test(cat.key) && !catOf.has(r.id)) catOf.set(r.id, cat.title);
            byId.set(r.id, (byId.get(r.id) || []).concat(r.airings));
          }
        } catch (e) { ctx.log(`Plex schedule ${cat.title}: ${e.message}`); }
      }));
    }
    if (ok) schedule = { at: Date.now(), byId, catOf };
    return schedule;
  }

  return {
    id: 'plex',
    name: 'Plex',
    homepage: LIVE_PAGE,

    async listChannels() {
      const html = await (await request(LIVE_PAGE, { headers: { Accept: 'text/html' }, timeoutMs: 45000 })).text();
      const chans = parseChannels(html);
      if (!chans.length) throw new Error('Could not read the channel list from watch.plex.tv (Plex may have changed its site)');
      ctx.log(`Plex: ${chans.length} channels`);
      let sched = { byId: new Map(), catOf: new Map() };
      // Don't hold up the channel list for long: if the schedules are slow,
      // they keep loading and are used on the next refresh.
      const pending = loadSchedules(chans.categories).catch(e => { ctx.log(`Plex schedules: ${e.message}`); return sched; });
      sched = await Promise.race([pending, new Promise(r => setTimeout(() => r(schedule), 20000))]);
      return chans.map(c => ({
        id: c.id,
        name: c.title,
        number: null,
        category: sched.catOf.get(c.id) || 'Plex Live TV',
        logo: c.thumb || null,
        description: '',
        nowPlaying: null,
        programs: toPrograms((sched.byId.get(c.id) || []).concat(c.airings), a => a),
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
module.exports.parseCategory = parseCategory;
