// Tubi live channels adapter.
// Reads Tubi's public live-TV guide (the one tubitv.com/live uses, no login).
// Some Tubi channels are DRM protected (they carry a license server). We never
// try to get around that: those channels are listed but open in the browser.
const { getJson, request, chunk, currentProgram, extractJsonAfter, toPrograms } = require('./util');

// The channel list (grouped by genre) is part of the public tubitv.com/live
// page. The programming feed then gives each channel's details and stream.
const LIVE_PAGE = 'https://tubitv.com/live';
const PROGRAMMING_URL = (ids, deviceId) =>
  `https://epg-cdn.production-public.tubi.io/content/epg/programming?platform=web&device_id=${encodeURIComponent(deviceId)}&lookahead=1&content_id=${ids.join(',')}`;
// Rows Tubi shows at the top of its guide; real genres come after them.
const NOT_GENRES = /^(favorites|recommended|featured|recently added)$/i;

function parseGenres(html) {
  const list = extractJsonAfter(html, '"contentIdsByContainer":');
  if (!Array.isArray(list)) return null;
  return list.map(g => ({ name: g.name || 'Live', ids: (g.contents || []).map(String) }));
}

function pickStream(resources) {
  if (!Array.isArray(resources)) return { url: null, drm: false };
  const withUrl = resources.filter(r => r && r.manifest && r.manifest.url);
  const clear = withUrl.filter(r => !r.license_server && !/widevine|playready|fairplay/i.test(r.type || ''));
  const preferred = clear.find(r => /hls/i.test(r.type || '')) || clear[0];
  if (preferred) return { url: preferred.manifest.url, drm: false };
  return { url: null, drm: withUrl.length > 0 };
}

function imageOf(row) {
  const im = row.images || {};
  for (const k of ['thumbnail', 'landscape', 'poster', 'hero']) {
    const v = im[k];
    if (Array.isArray(v) && v[0]) return v[0];
    if (typeof v === 'string') return v;
  }
  return null;
}

module.exports = function createTubi(ctx) {
  async function fetchProgramming(ids) {
    const data = await getJson(PROGRAMMING_URL(ids, ctx.deviceId));
    return data.rows || data.items || [];
  }

  return {
    id: 'tubi',
    name: 'Tubi',
    homepage: 'https://tubitv.com/live',

    async listChannels() {
      const html = await request(LIVE_PAGE, { headers: { Accept: 'text/html' }, read: r => r.text() });
      const genres = parseGenres(html);
      if (!genres) throw new Error('Could not read the channel list from tubitv.com/live (Tubi may have changed its site, or isn\'t available in your country)');

      // Use a channel's first real genre; fall back to "Featured" etc. only if it has none.
      const genreOf = new Map();
      for (const pass of [false, true]) {
        for (const g of genres) {
          if (NOT_GENRES.test(g.name) !== pass) continue;
          for (const id of g.ids) if (!genreOf.has(id)) genreOf.set(id, g.name);
        }
      }
      const ids = [...genreOf.keys()];
      if (!ids.length) throw new Error('Tubi listed no live channels for your region');
      const rows = [];
      for (const part of chunk(ids, 100)) rows.push(...await fetchProgramming(part));

      return rows.map(r => {
        const id = String(r.content_id || r.id);
        const stream = pickStream(r.video_resources);
        const p = currentProgram(r.programs, 'start_time', 'end_time');
        return {
          id,
          name: r.title,
          number: null,
          category: genreOf.get(id) || 'Live',
          logo: imageOf(r),
          description: r.description || '',
          nowPlaying: p ? p.title : null,
          programs: toPrograms(r.programs, t => ({
            title: t.title,
            subtitle: t.episode_title || '',
            start: Date.parse(t.start_time),
            end: Date.parse(t.end_time),
          })),
          playable: !!stream.url,
          drm: stream.drm,
          webUrl: `https://tubitv.com/live/${id}`,
        };
      });
    },

    async resolveStream(channel) {
      // Manifests are signed and short-lived, so fetch a fresh one each time.
      const [row] = await fetchProgramming([channel.id]);
      const stream = pickStream(row && row.video_resources);
      if (!stream.url) {
        return { type: 'web', url: channel.webUrl, reason: stream.drm ? 'This channel is DRM protected' : 'No playable stream' };
      }
      return { type: 'hls', url: stream.url };
    },
  };
};

module.exports.parseGenres = parseGenres;
