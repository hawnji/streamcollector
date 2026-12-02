// Tubi live channels adapter.
// Reads Tubi's public live-TV guide (the one tubitv.com/live uses, no login).
// Some Tubi channels are DRM protected (they carry a license server). We never
// try to get around that: those channels are listed but open in the browser.
const { getJson, chunk, currentProgram } = require('./util');

const GENRE_URLS = [
  'https://tubitv.com/oz/epg/genre?isKidsMode=false',
];
const PROGRAMMING_URLS = [
  ids => `https://tubitv.com/oz/epg/programming?content_id=${ids.join(',')}`,
  ids => `https://epg-cdn.production-public.tubi.io/content/epg/programming?platform=web&lookahead=1&content_id=${ids.join(',')}`,
];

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
  for (const k of ['thumbnail', 'landscape', 'poster']) {
    const v = im[k];
    if (Array.isArray(v) && v[0]) return v[0];
    if (typeof v === 'string') return v;
  }
  return null;
}

module.exports = function createTubi(ctx) {
  async function fetchProgramming(ids) {
    let lastErr;
    for (const make of PROGRAMMING_URLS) {
      try {
        const data = await getJson(make(ids));
        return data.rows || data.items || [];
      } catch (e) { lastErr = e; }
    }
    throw lastErr;
  }

  return {
    id: 'tubi',
    name: 'Tubi',
    homepage: 'https://tubitv.com/live',

    async listChannels() {
      let genres;
      for (const u of GENRE_URLS) {
        try { genres = await getJson(u); break; } catch (e) { ctx.log(`Tubi genre list failed: ${e.message}`); }
      }
      if (!genres) throw new Error('Tubi live guide is not reachable (Tubi is only available in some countries)');
      const list = Array.isArray(genres) ? genres : (genres.containers || genres.genres || []);

      const genreOf = new Map();
      for (const g of list) {
        const name = g.name || g.title || g.container_name || 'Live';
        for (const id of g.content_ids || g.contents || []) {
          const key = String(id);
          if (!genreOf.has(key)) genreOf.set(key, name);
        }
      }
      const ids = [...genreOf.keys()];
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
