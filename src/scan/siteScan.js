// Finds live HLS streams on a web page the user supplies, and optionally on
// up to MAX_LINKED pages of the SAME site that page links to.
//
// This file has no Electron code so it can be tested on its own. The caller
// passes in:
//   loadPage(url) -> { title, candidates: [m3u8 urls the page requested], links: [{href, text}] }
//   fetchText(url) -> string   (throws on HTTP errors)
//
// Rules it keeps:
//   - Never follows links to other sites.
//   - Obeys the site's robots.txt for every page it follows.
//   - Pauses between pages and stops after MAX_LINKED pages.
//   - Skips DRM-protected streams and on-demand clips (ads, trailers).

const MAX_LINKED = 25;
const PAUSE_MS = 1500;

const AD_HOSTS = /(doubleclick|googlesyndication|imasdk|googleads|springserve|adsrvr|amazon-adsystem|freewheel|fwmrm|spotx|teads|innovid|moatads|serving-sys|adnxs|pubmatic|tremorhub|vidazoo|aniview|connatix|primis|jwpltx)\./i;
const LIVE_HINT = /live|channel|watch|stream|tv|broadcast|now|player/i;

function sameSite(a, b) {
  const h = u => new URL(u).hostname.replace(/^www\./, '').toLowerCase();
  try { return h(a) === h(b); } catch (_) { return false; }
}

// ---------- robots.txt ----------
function parseRobots(text, agent = 'streamcollector') {
  const groups = [];
  let cur = null;
  let lastWasAgent = false;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === 'user-agent') {
      if (!lastWasAgent) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(val.toLowerCase());
      lastWasAgent = true;
    } else {
      lastWasAgent = false;
      if (cur && (key === 'allow' || key === 'disallow')) cur.rules.push({ allow: key === 'allow', path: val });
    }
  }
  const mine = groups.filter(g => g.agents.some(a => a !== '*' && agent.includes(a)));
  const chosen = mine.length ? mine : groups.filter(g => g.agents.includes('*'));
  return chosen.flatMap(g => g.rules);
}

function robotsAllows(rules, url) {
  const u = new URL(url);
  const path = u.pathname + u.search;
  let best = null;
  for (const r of rules) {
    if (!r.path) continue; // "Disallow:" with nothing means allow all
    const re = new RegExp('^' + r.path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$'));
    if (re.test(path) && (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow))) best = r;
  }
  return !best || best.allow;
}

// ---------- playlist checks ----------
function absolute(base, ref) { try { return new URL(ref, base).toString(); } catch (_) { return null; } }

function isDrm(text) {
  return /#EXT-X-(SESSION-)?KEY:[^\n]*(METHOD=SAMPLE-AES|KEYFORMAT="(urn:uuid|com\.apple\.streamingkeydelivery|com\.microsoft))/i.test(text);
}

// Returns { ok, live, drm, master, reason }
async function inspectPlaylist(url, fetchText) {
  let text;
  try { text = await fetchText(url); } catch (e) { return { ok: false, reason: `the stream refused outside players (${e.message})` }; }
  if (!/^\s*#EXTM3U/.test(text)) return { ok: false, reason: 'not a video playlist' };
  if (isDrm(text)) return { ok: false, drm: true, reason: 'DRM protected' };
  const master = /#EXT-X-STREAM-INF/i.test(text);
  if (!master) return { ok: true, master: false, live: !/#EXT-X-ENDLIST/i.test(text), drm: false };
  // Look at the first variant to learn whether it is live and unprotected.
  const lines = text.split(/\r?\n/);
  const idx = lines.findIndex(l => /^#EXT-X-STREAM-INF/i.test(l));
  const variant = lines.slice(idx + 1).find(l => l.trim() && !l.startsWith('#'));
  if (!variant) return { ok: true, master: true, live: true, drm: false };
  try {
    const v = await fetchText(absolute(url, variant.trim()));
    if (isDrm(v)) return { ok: false, drm: true, reason: 'DRM protected' };
    return { ok: true, master: true, live: !/#EXT-X-ENDLIST/i.test(v), drm: false };
  } catch (_) {
    return { ok: true, master: true, live: true, drm: false };
  }
}

// From the playlists one page requested, keep the real live channel(s).
async function pickStreams(candidates, fetchText) {
  const unique = [...new Set(candidates)].filter(u => {
    try { return !AD_HOSTS.test(new URL(u).hostname); } catch (_) { return false; }
  });
  const checked = [];
  for (const url of unique.slice(0, 12)) checked.push({ url, ...(await inspectPlaylist(url, fetchText)) });
  const live = checked.filter(c => c.ok && c.live);
  // Prefer master playlists; drop variants that sit in the same folder as a master.
  const masters = live.filter(c => c.master);
  const dir = u => { const x = new URL(u); return x.host + x.pathname.replace(/[^/]*$/, ''); };
  const kept = [...masters];
  for (const c of live.filter(c => !c.master)) {
    if (!kept.some(k => dir(k.url) === dir(c.url) || dir(c.url).startsWith(dir(k.url)))) kept.push(c);
  }
  return {
    streams: kept.map(k => k.url),
    drm: checked.some(c => c.drm),
    blocked: checked.find(c => !c.ok && !c.drm && /refused/.test(c.reason || '')) ? true : false,
  };
}

// ---------- main entry ----------
async function scanSite(startUrl, { followLinks, loadPage, fetchText, onProgress = () => {}, sleep = ms => new Promise(r => setTimeout(r, ms)), maxLinked = MAX_LINKED }) {
  const results = []; // { pageUrl, title, streams[], drm, blocked }
  onProgress(`Opening ${startUrl}`);
  const first = await loadPage(startUrl);
  const firstPick = await pickStreams(first.candidates, fetchText);
  results.push({ pageUrl: startUrl, title: first.title, linkText: null, ...firstPick });

  let skippedByRobots = 0;
  if (followLinks) {
    let rules = [];
    try { rules = parseRobots(await fetchText(new URL('/robots.txt', startUrl).toString())); } catch (_) { /* no robots.txt = allowed */ }
    const seen = new Set([startUrl.replace(/#.*$/, '')]);
    const links = [];
    for (const l of first.links || []) {
      const href = absolute(startUrl, l.href);
      if (!href || !/^https?:/.test(href)) continue;
      const clean = href.replace(/#.*$/, '');
      if (seen.has(clean) || !sameSite(clean, startUrl)) continue;
      if (/\.(jpg|jpeg|png|gif|svg|pdf|zip|mp3|css|js)(\?|$)/i.test(clean)) continue;
      seen.add(clean);
      if (!robotsAllows(rules, clean)) { skippedByRobots++; continue; }
      links.push({ href: clean, text: (l.text || '').trim() });
    }
    // Check the links most likely to be channel pages first.
    links.sort((a, b) => (LIVE_HINT.test(b.href + ' ' + b.text) ? 1 : 0) - (LIVE_HINT.test(a.href + ' ' + a.text) ? 1 : 0));
    const todo = links.slice(0, maxLinked);
    for (let i = 0; i < todo.length; i++) {
      await sleep(PAUSE_MS);
      onProgress(`Checking linked page ${i + 1} of ${todo.length}`);
      try {
        const page = await loadPage(todo[i].href);
        const pick = await pickStreams(page.candidates, fetchText);
        results.push({ pageUrl: todo[i].href, title: page.title, linkText: todo[i].text, ...pick });
      } catch (e) {
        results.push({ pageUrl: todo[i].href, title: null, streams: [], error: e.message });
      }
    }
  }

  // Drop the same stream found on several pages.
  const seenStreams = new Set();
  for (const r of results) {
    r.streams = r.streams.filter(s => {
      const key = s.replace(/\?.*$/, '');
      if (seenStreams.has(key)) return false;
      seenStreams.add(key);
      return true;
    });
  }
  return { pages: results, skippedByRobots };
}

module.exports = { scanSite, pickStreams, inspectPlaylist, parseRobots, robotsAllows, sameSite, MAX_LINKED, AD_HOSTS, isDrm };
