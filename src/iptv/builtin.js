// Built-in playlists in the IPTV tab. Each can be turned off but not removed.
//
// The original two lists were checked by hand (2026-12-03). Free-TV aims for free-to-air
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

// Only public playlist addresses ship with the app. Do not fetch community
// lists at startup unless the user has opted in.
const nexonic = 'https://nexonic-technologies.github.io/nexonic-iptv/playlists';
const generated = 'https://raw.githubusercontent.com/BuddyChewChew/app-m3u-generator/refs/heads/main/playlists';
const doms9 = 'https://raw.githubusercontent.com/doms9/iptv/refs/heads/default/M3U8';
const dearbulut = 'https://dearbulut.github.io/iptv/playlists';
const aria = 'https://raw.githubusercontent.com/aria-tv/aria/refs/heads/main';
const community = [
  ['nexonic', 'Nexonic', `${nexonic}/all.m3u`],
  ['nexonic-radio', 'Nexonic Radio', `${nexonic}/radio/all.m3u`],
  ['nexonic-verified', 'Nexonic Verified', `${nexonic}/verified.m3u`],
  ['nexonic-untested', 'Nexonic Untested', `${nexonic}/community/untested.m3u`],
  ['freecasthub', 'FreeCastHub', 'https://raw.githubusercontent.com/freecasthub/public-iptv/main/playlist.m3u'],
  ['roku', 'Roku', `${generated}/roku_all.m3u`],
  ['pluto-us', 'Pluto TV US', `${generated}/plutotv_us.m3u`],
  ['tubi', 'Tubi', `${generated}/tubi_all.m3u`],
  ['doms9-tv', 'Doms9 TV', `${doms9}/TV.m3u8`],
  ['doms9-base', 'Doms9 Base', `${doms9}/base.m3u8`],
  ['doms9-events', 'Doms9 Events', `${doms9}/events.m3u8`],
  ['dearbulut', 'Dearbulut', `${dearbulut}/online.m3u`],
  ['dearbulut-sports', 'Dearbulut Sports', `${dearbulut}/category/sports.m3u`],
  ['shovo', 'Shovo', 'https://shovo127.github.io/IPTV-By-Shovo/index.m3u'],
  ['aria-plus', 'Aria+', `${aria}/aria%2B.m3u`],
  ['aria', 'Aria', `${aria}/aria.m3u`],
].map(([id, name, url]) => ({
  id, builtin: id, name, url, optIn: true,
  about: `Community playlist from ${url}. Channel availability and content may change.`,
  keep: entry => /^https?:\/\//i.test(entry.url),
}));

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
  ...community,
];

module.exports = { BUILTIN, freeTvKeep };
