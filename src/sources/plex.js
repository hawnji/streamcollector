// Plex free live TV adapter.
// Plex lets anyone watch its free live channels without an account. Like the
// Plex web player, we ask Plex for an anonymous token (identifying this app by
// its own name) and read the public channel lineup. Streams are plain HLS.
const { getJson, request } = require('./util');

const EPG = 'https://epg.provider.plex.tv';
const ANON_URL = 'https://clients.plex.tv/api/v2/users/anonymous';

module.exports = function createPlex(ctx) {
  const baseHeaders = () => ({
    'X-Plex-Product': 'Stream Collector',
    'X-Plex-Version': '1.0.0',
    'X-Plex-Client-Identifier': ctx.deviceId,
    'X-Plex-Platform': 'Windows',
    'X-Plex-Device': 'PC',
  });

  async function token(force = false) {
    const cached = ctx.store.get('plexToken');
    if (cached && !force) return cached;
    const res = await request(ANON_URL, { method: 'POST', headers: { ...baseHeaders(), Accept: 'application/json' } });
    const data = await res.json();
    if (!data.authToken) throw new Error('Plex did not return a guest token');
    ctx.store.set('plexToken', data.authToken);
    return data.authToken;
  }

  function genreOf(c) {
    const g = c.Genre || c.genre || c.genres;
    if (Array.isArray(g) && g[0]) return g[0].tag || g[0].title || String(g[0]);
    if (typeof g === 'string') return g;
    return 'Live TV';
  }

  async function fetchChannels(tok) {
    return getJson(`${EPG}/lineups/plex/channels?X-Plex-Token=${encodeURIComponent(tok)}`, { headers: baseHeaders() });
  }

  return {
    id: 'plex',
    name: 'Plex',
    homepage: 'https://watch.plex.tv/live-tv',

    // Plex segment requests need our guest token; main.js adds these headers
    // only to requests going to *.plex.tv.
    streamHeaders() {
      const tok = ctx.store.get('plexToken');
      return { hostSuffix: 'plex.tv', headers: tok ? { ...baseHeaders(), 'X-Plex-Token': tok } : baseHeaders() };
    },

    async listChannels() {
      let data;
      try {
        data = await fetchChannels(await token());
      } catch (e) {
        if (e.status === 401 || e.status === 403) data = await fetchChannels(await token(true));
        else throw e;
      }
      const chans = (data.MediaContainer && data.MediaContainer.Channel) || [];
      return chans.map(c => {
        const part = c.Media && c.Media[0] && c.Media[0].Part && c.Media[0].Part[0];
        return {
          id: c.id || c.gridKey || c.slug,
          name: c.title,
          number: null,
          category: genreOf(c),
          logo: c.thumb || null,
          description: c.summary || c.callSign || '',
          nowPlaying: null,
          playable: !!(part && part.key),
          partKey: part ? part.key : null,
          webUrl: c.slug ? `https://watch.plex.tv/live-tv/channel/${c.slug}` : 'https://watch.plex.tv/live-tv',
        };
      });
    },

    async resolveStream(channel) {
      if (!channel.partKey) return { type: 'web', url: channel.webUrl, reason: 'No playable stream' };
      const tok = await token();
      const sep = channel.partKey.includes('?') ? '&' : '?';
      return { type: 'hls', url: `${EPG}${channel.partKey}${sep}X-Plex-Token=${encodeURIComponent(tok)}` };
    },
  };
};
