// Export the IPTV channels as one M3U playlist (and optionally an XMLTV
// guide), for use in other players.
//
// Each channel appears once, with its healthiest stream address. Backup
// addresses can be added as extra entries right after it (same tvg-id, name
// marked "backup"), since M3U has no standard way to list alternatives.
// Dead channels and dead addresses are left out.

const attr = v => String(v == null ? '' : v).replace(/["\r\n]/g, ' ').replace(/\s+/g, ' ').trim();
const xml = v => String(v == null ? '' : v).replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
const line = v => String(v == null ? '' : v).replace(/[\r\n,]+/g, ' ').replace(/\s+/g, ' ').trim(); // no commas: players split on them

// A guide ID for channels that don't have one.
const idFor = c => c.tvgId || `sc.${String(c.key).replace(/[^A-Za-z0-9]+/g, '.').replace(/^\.|\.$/g, '')}`;

function pad(n) { return String(n).padStart(2, '0'); }
function xmltvTime(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())} +0000`;
}

function buildM3U(channels, { backups = false, guideName = '', isDead = () => false } = {}) {
  const out = [`#EXTM3U${guideName ? ` url-tvg="${attr(guideName)}" x-tvg-url="${attr(guideName)}"` : ''}`];
  let count = 0;
  let extra = 0;
  for (const c of channels) {
    const streams = (c.streams || []).filter(s => s && /^https?:\/\//i.test(s.url) && !isDead(s.url));
    if (!streams.length) continue;
    const use = backups ? streams : streams.slice(0, 1);
    use.forEach((s, i) => {
      const name = i ? `${line(c.name)} (backup ${i})` : line(c.name);
      const a = [`tvg-id="${attr(idFor(c))}"`, `tvg-name="${attr(c.name)}"`];
      if (c.logo) a.push(`tvg-logo="${attr(c.logo)}"`);
      a.push(`group-title="${attr(c.category || 'Other')}"`);
      out.push(`#EXTINF:-1 ${a.join(' ')},${name}`);
      if (s.userAgent) out.push(`#EXTVLCOPT:http-user-agent=${line(s.userAgent)}`);
      if (s.referrer) out.push(`#EXTVLCOPT:http-referrer=${line(s.referrer)}`);
      out.push(s.url);
      if (i) extra++; else count++;
    });
  }
  return { text: `${out.join('\n')}\n`, count, backups: extra };
}

function buildXmltv(channels) {
  const out = ['<?xml version="1.0" encoding="UTF-8"?>', '<tv generator-info-name="Stream Collector">'];
  const progs = [];
  const seen = new Set();
  let n = 0;
  for (const c of channels) {
    const id = idFor(c);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(`  <channel id="${xml(id)}"><display-name>${xml(c.name)}</display-name>${c.logo ? `<icon src="${xml(c.logo)}"/>` : ''}</channel>`);
    for (const p of c.programs || []) {
      if (!p || !p.start || !p.end) continue;
      progs.push(`  <programme start="${xmltvTime(p.start)}" stop="${xmltvTime(p.end)}" channel="${xml(id)}"><title>${xml(p.title)}</title>${p.subtitle ? `<sub-title>${xml(p.subtitle)}</sub-title>` : ''}</programme>`);
      n++;
    }
  }
  return { text: `${[...out, ...progs, '</tv>'].join('\n')}\n`, programs: n };
}

module.exports = { buildM3U, buildXmltv, idFor };
