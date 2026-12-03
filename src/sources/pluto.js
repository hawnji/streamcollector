// Pluto TV adapter.
// Uses the same public, login-free endpoints the pluto.tv web player uses:
// a "boot" call that hands out a session token, then the guide service for
// channels/categories/timelines. Streams are plain HLS (no DRM).
const { getJson, chunk, currentProgram, toPrograms, GUIDE_HOURS } = require('./util');

const BOOT_URL = 'https://boot.pluto.tv/v4/start';
const CHANNELS_HOST = 'https://service-channels.clusters.pluto.tv';
const LEGACY_URL = 'https://api.pluto.tv/v2/channels';

module.exports = function createPluto(ctx) {
  let session = null; // { token, stitcher, stitcherParams, expires }
  let legacyStreams = new Map(); // used only when the v4 API fails

  async function getSession(force = false) {
    if (!force && session && Date.now() < session.expires) return session;
    const params = new URLSearchParams({
      appName: 'web',
      appVersion: '9.0.0',
      deviceVersion: '120.0.0',
      deviceModel: 'web',
      deviceMake: 'chrome',
      deviceType: 'web',
      clientID: ctx.deviceId,
      clientModelNumber: '1.0.0',
      serverSideAds: 'false',
    });
    const data = await getJson(`${BOOT_URL}?${params}`);
    if (!data || !data.sessionToken) throw new Error('Pluto TV did not return a session');
    const refresh = Number(data.refreshInSec) || 3600;
    session = {
      token: data.sessionToken,
      stitcher: (data.servers && data.servers.stitcher) || 'https://cfd-v4-service-channel-stitcher-use1-1.prd.pluto.tv',
      stitcherParams: data.stitcherParams || '',
      expires: Date.now() + Math.max(300, refresh - 120) * 1000,
    };
    return session;
  }

  async function listV4() {
    const s = await getSession();
    const auth = { Authorization: `Bearer ${s.token}` };
    const [chRes, catRes] = await Promise.all([
      getJson(`${CHANNELS_HOST}/v2/guide/channels?channelIds=&offset=0&limit=1000&sort=number%3Aasc`, { headers: auth }),
      getJson(`${CHANNELS_HOST}/v2/guide/categories`, { headers: auth }).catch(() => ({ data: [] })),
    ]);
    const chans = chRes.data || [];
    const catOf = new Map();
    for (const cat of catRes.data || []) {
      for (const id of cat.channelIDs || []) if (!catOf.has(id)) catOf.set(id, cat.name);
    }

    // Schedules from the guide, in batches. Failure here is non-fatal.
    const nowOf = new Map();
    const progOf = new Map();
    try {
      const start = new Date(Date.now() - 30 * 60 * 1000).toISOString();
      for (const ids of chunk(chans.map(c => c.id), 100)) {
        const tl = await getJson(
          `${CHANNELS_HOST}/v2/guide/timelines?start=${encodeURIComponent(start)}&channelIds=${ids.join(',')}&duration=${(GUIDE_HOURS + 1) * 60}`,
          { headers: auth }
        );
        for (const row of tl.data || []) {
          const timeline = row.timelines || row.timeline || [];
          const p = currentProgram(timeline, 'start', 'stop');
          if (p) nowOf.set(row.channelId, p.title || (p.episode && p.episode.name));
          progOf.set(row.channelId, toPrograms(timeline, t => ({
            title: t.title || (t.episode && t.episode.name),
            subtitle: t.episode && t.episode.name && t.episode.name !== t.title ? t.episode.name : '',
            start: Date.parse(t.start),
            end: Date.parse(t.stop),
          })));
        }
      }
    } catch (_) { /* guide is optional */ }

    return chans.map(c => {
      const logo = (c.images || []).find(i => i.type === 'colorLogoPNG') || (c.images || [])[0];
      return {
        id: c.id,
        name: c.name,
        number: c.number,
        category: catOf.get(c.id) || 'Other',
        logo: logo ? logo.url : null,
        description: c.summary || '',
        nowPlaying: nowOf.get(c.id) || null,
        programs: progOf.get(c.id) || [],
        playable: true,
        webUrl: `https://pluto.tv/live-tv/${c.slug || c.id}`,
      };
    });
  }

  // Older public endpoint, kept as a fallback in case the v4 API changes.
  async function listLegacy() {
    const now = new Date();
    const stop = new Date(now.getTime() + 2 * 3600 * 1000);
    const data = await getJson(`${LEGACY_URL}?start=${now.toISOString()}&stop=${stop.toISOString()}`);
    legacyStreams = new Map();
    return (Array.isArray(data) ? data : []).filter(c => c.isStitched !== false).map(c => {
      const url = c.stitched && c.stitched.urls && c.stitched.urls[0] && c.stitched.urls[0].url;
      if (url) legacyStreams.set(c._id, url);
      const p = currentProgram(c.timelines, 'start', 'stop');
      return {
        id: c._id,
        name: c.name,
        number: c.number,
        category: c.category || 'Other',
        logo: (c.colorLogoPNG && c.colorLogoPNG.path) || (c.logo && c.logo.path) || null,
        description: c.summary || '',
        nowPlaying: p ? p.title : null,
        programs: toPrograms(c.timelines, t => ({ title: t.title, subtitle: '', start: Date.parse(t.start), end: Date.parse(t.stop) })),
        playable: !!url,
        webUrl: `https://pluto.tv/live-tv/${c.slug || c._id}`,
      };
    });
  }

  return {
    id: 'pluto',
    name: 'Pluto TV',
    homepage: 'https://pluto.tv',

    async listChannels() {
      try {
        return await listV4();
      } catch (e) {
        ctx.log(`Pluto v4 API failed (${e.message}); trying legacy API`);
        return await listLegacy();
      }
    },

    async resolveStream(channel) {
      if (legacyStreams.has(channel.id)) {
        const u = new URL(legacyStreams.get(channel.id));
        u.searchParams.set('deviceId', ctx.deviceId);
        u.searchParams.set('sid', ctx.sessionId);
        return { type: 'hls', url: u.toString() };
      }
      const s = await getSession();
      const url = `${s.stitcher}/v2/stitch/hls/channel/${channel.id}/master.m3u8?${s.stitcherParams}` +
        `&jwt=${encodeURIComponent(s.token)}&masterJWTPassthrough=true`;
      return { type: 'hls', url };
    },
  };
};
