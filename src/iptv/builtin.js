// Built-in playlists in the IPTV tab. Each can be turned off but not removed.
//
// Both lists were checked by hand (2026-12-03). Free-TV aims for free-to-air
// channels only, but some of its entries are restreams of pay channels from
// private servers, so those are dropped here:
//   - streams on a bare IP address or a known restream/reseller host,
//   - pay-TV brands (HBO, Canal+, Eleven Sports, FilmBox, AXN, Viasat, ...),
//   - Pluto TV entries (already in the Live tab), YouTube links and rtmp.
// mjh (i.mjh.nz) lists the free-to-air channels of Australian and New Zealand
// broadcasters' own free apps, so it is used as is. Most of it only plays in
// Australia or New Zealand.

const BAD_HOSTS = [
  'mxnticek.eu', 'mcquack.net', 'tvkaista.net', 'hotiptv.site', 'skygo.mn', 'lsn.lv', 'antik.sk', 'sky4k.top', 'netplus.ch', 'sason.top', 'canlitv.fun',
];
const PAY_BRANDS = new RegExp([
  'hbo', 'canal\\s*\\+', 'canal plus', 'eleven sports?', 'film ?box', 'axn', 'viasat', 'viaplay',
  'eurosport', 'disney', 'nickelodeon', 'nat ?geo', 'national geographic', 'history', 'amc',
  'cinemax', 'showtime', 'starz', 'dazn', 'espn', 'bein', 'sky (sport|cinema|atlantic|showcase)',
  'polsat sport', 'canal sport', 'cartoon network', 'star channel', 'nova (cinema|action|fun|gold|lady)',
  'prima (krimi|max)', 'joj cinema', 'cs (film|history|mystery)', 'epic drama', 'tv1000', 'playboy',
].map(s => `\\b${s}\\b`).join('|'), 'i');
// Official free streams that happen to carry one of those brand names.
const PAY_BRAND_OK_HOSTS = ['enhanced.live', 'shahid.net', 'mangomolo.com', 'cnnindonesia.com', 'jio.com'];

const hostOf = u => { try { return new URL(u).hostname.toLowerCase(); } catch (_) { return ''; } };
const onHost = (h, list) => list.some(d => h === d || h.endsWith(`.${d}`));

function freeTvKeep(e) {
  const h = hostOf(e.url);
  if (!h || !/^https?:/i.test(e.url)) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.startsWith('[')) return false;
  if (onHost(h, BAD_HOSTS)) return false;
  if (onHost(h, ['youtube.com', 'youtu.be', 'pluto.tv'])) return false;
  if (h === 'jmp2.uk' && /\/plu-/.test(e.url)) return false; // Pluto TV again
  if (PAY_BRANDS.test(e.name) && !onHost(h, PAY_BRAND_OK_HOSTS)) return false;
  return true;
}

const BUILTIN = [
  {
    builtin: 'freetv',
    id: 'freetv',
    name: 'Free-TV',
    url: 'https://raw.githubusercontent.com/Free-TV/IPTV/master/playlist.m3u8',
    about: 'Free-to-air channels from around the world (github.com/Free-TV/IPTV).',
    keep: freeTvKeep,
    // Its header names dozens of very large guide files; none are loaded.
    noGuide: true,
  },
  {
    builtin: 'mjh',
    id: 'mjh',
    name: 'Australia & NZ (mjh)',
    url: 'https://i.mjh.nz/all/raw-tv.m3u8',
    about: 'Free-to-air channels from Australian and New Zealand broadcasters (i.mjh.nz). Most only play in Australia or New Zealand.',
    keep: e => /^https:\/\/[ic]\.mjh\.nz\//i.test(e.url),
  },
];

module.exports = { BUILTIN, freeTvKeep };
