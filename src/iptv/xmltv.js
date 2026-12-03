// XMLTV guide reader: programs for the channels we show, for the next few
// hours only (guides are often hundreds of megabytes).
const zlib = require('zlib');

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescape = s => String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENT[e.toLowerCase()] || m;
  }).trim();

// "20261203143000 +0100" -> ms
function parseTime(s) {
  const m = String(s || '').match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*([+-]\d{2}):?(\d{2})?/);
  if (!m) {
    const m2 = String(s || '').match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?$/);
    if (!m2) return NaN;
    return Date.UTC(+m2[1], +m2[2] - 1, +m2[3], +m2[4], +m2[5], +(m2[6] || 0));
  }
  const utc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  const sign = m[7][0] === '-' ? -1 : 1;
  const off = sign * (Math.abs(parseInt(m[7], 10)) * 60 + parseInt(m[8] || '0', 10));
  return utc - off * 60000;
}

function attr(text, name) {
  const m = text.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`)) || text.match(new RegExp(`\\b${name}\\s*=\\s*'([^']*)'`));
  return m ? unescape(m[1]) : '';
}

// Returns Map(channelId -> [{title, subtitle, start, end}]) for wanted ids,
// covering [from, to]. Also matches guide channels by display name, so
// playlists without tvg-id still get schedules: names maps lowercased
// display-name -> wanted id.
function parseXmltv(xml, { wanted, names = new Map(), from, to }) {
  const text = typeof xml === 'string' ? xml : xml.toString('utf8');
  const alias = new Map(); // guide channel id -> our id
  for (const m of text.matchAll(/<channel\b([^>]*)>([\s\S]*?)<\/channel>/g)) {
    const id = attr(m[1], 'id');
    if (!id) continue;
    if (wanted.has(id)) { alias.set(id, id); continue; }
    for (const d of m[2].matchAll(/<display-name[^>]*>([\s\S]*?)<\/display-name>/g)) {
      const hit = names.get(unescape(d[1]).toLowerCase());
      if (hit) { alias.set(id, hit); break; }
    }
  }
  for (const id of wanted) if (!alias.has(id)) alias.set(id, id);
  const out = new Map();
  for (const m of text.matchAll(/<programme\b([^>]*)>([\s\S]*?)<\/programme>/g)) {
    const ours = alias.get(attr(m[1], 'channel'));
    if (!ours) continue;
    const start = parseTime(attr(m[1], 'start'));
    const end = parseTime(attr(m[1], 'stop'));
    if (!(start < to) || !(end > from)) continue;
    const t = m[2].match(/<title[^>]*>([\s\S]*?)<\/title>/);
    const st = m[2].match(/<sub-title[^>]*>([\s\S]*?)<\/sub-title>/);
    if (!t) continue;
    if (!out.has(ours)) out.set(ours, []);
    out.get(ours).push({ title: unescape(t[1]), subtitle: st ? unescape(st[1]) : '', start, end });
  }
  for (const list of out.values()) list.sort((a, b) => a.start - b.start);
  return out;
}

// Guides are often gzipped (.xml.gz).
function decodeGuide(buf) {
  const b = Buffer.from(buf);
  if (b[0] === 0x1f && b[1] === 0x8b) return zlib.gunzipSync(b, { maxOutputLength: 400 * 1024 * 1024 }).toString('utf8');
  return b.toString('utf8');
}

module.exports = { parseXmltv, parseTime, decodeGuide };
