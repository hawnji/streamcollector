/* global Hls, api */
'use strict';

const MAX_TILES = 9;
const $ = sel => document.querySelector(sel);

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (_) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) {} },
};

const state = {
  channels: [],
  byKey: new Map(),
  sources: [],
  filter: 'all',
  category: null,
  query: '',
  favorites: new Set(store.get('favorites', [])),
  watching: [], // [{key, tile, hls, el}]
  audioKey: null,
  layout: store.get('layout', 'auto'),
  // On Demand titles and collection channels added to Multiview, by tile key.
  vodItems: new Map(Object.entries(store.get('vodTiles', {}))),
};

// A tile's channel: a live channel, an on-demand title or a collection channel.
const channelFor = key => state.byKey.get(key) || state.vodItems.get(key) || iptv.byKey.get(key);
const isVodKey = key => /^vod(ch)?:/.test(key);
const isIptvKey = key => key.startsWith('iptv:');
// IPTV tab state (declared early: the tile code looks channels up here).
const iptv = { channels: [], byKey: new Map(), sources: [], group: null, query: '', loaded: false, loading: false };

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 2600);
}

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null) e.append(kid);
  return e;
}

/* ---------- Tabs ---------- */
function showView(name) {
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.view === name));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === name));
  state.view = name;
  if (name === 'guide') renderGuide(true);
  if (name === 'ondemand') initVod();
  if (name === 'iptv' && !iptv.loaded && !iptv.loading) loadIptv(false);
}
document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => showView(t.dataset.view)));

/* ---------- Catalog ---------- */
async function loadCatalog(force = false) {
  $('#catalogStatus').textContent = force ? 'Refreshing every source…' : 'Loading channels…';
  state.catalogLoading = true;
  if (state.view === 'guide') renderGuide();
  $('#refresh').disabled = true;
  try {
    const { channels, sources } = await api.loadCatalog(force);
    state.channels = channels.sort((a, b) =>
      a.sourceName.localeCompare(b.sourceName) || (a.number || 9999) - (b.number || 9999) || a.name.localeCompare(b.name));
    state.byKey = new Map(channels.map(c => [c.key, c]));
    state.sources = sources;
    renderSources();
    renderCategories();
    renderCatalog();
    fillGuideFilters();
    if (state.view === 'guide') renderGuide();
    restoreWatching();
  } catch (e) {
    $('#catalogStatus').textContent = `Could not load channels: ${e.message}`;
  } finally {
    state.catalogLoading = false;
    $('#refresh').disabled = false;
    if (state.view === 'guide') renderGuide();
  }
}

function renderSources() {
  const ul = $('#sourceList');
  ul.replaceChildren();
  for (const s of state.sources) {
    const st = s.status;
    const dotClass = !s.enabled ? 'off' : st ? (st.ok ? 'ok' : 'bad') : '';
    const meta = !s.enabled ? 'off' : st ? `${st.count || 0}` : '…';
    const box = el('input', { type: 'checkbox', checked: s.enabled, title: s.enabled ? 'Turn off' : 'Turn on',
      onchange: async e => { await api.setSourceEnabled(s.id, e.target.checked); loadCatalog(false); } });
    ul.append(el('li', {}, box, el('span', { class: `dot ${dotClass}` }), el('span', { class: 'name' }, s.name), el('span', { class: 'meta' }, meta)));
    if (s.enabled && st && !st.ok) {
      ul.append(el('li', { class: 'source-err' }, st.count ? `Offline, showing saved list. ${st.error}` : st.error));
    }
  }
}

function visibleChannels() {
  const q = state.query.trim().toLowerCase();
  const terms = q ? q.split(/\s+/) : [];
  return state.channels.filter(c => {
    if (state.filter === 'favorites' && !state.favorites.has(c.key)) return false;
    if (state.filter === 'playable' && !c.playable) return false;
    if (state.category && c.category !== state.category) return false;
    if (terms.length) {
      const p = programAt(c);
      const hay = `${c.name} ${c.category} ${c.sourceName} ${p ? p.title : c.nowPlaying || ''} ${c.description || ''}`.toLowerCase();
      return terms.every(t => hay.includes(t));
    }
    return true;
  });
}

function renderCategories() {
  const counts = new Map();
  for (const c of state.channels) counts.set(c.category, (counts.get(c.category) || 0) + 1);
  const cats = [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const ul = $('#categoryList');
  ul.replaceChildren();
  const mk = (label, value, n) => el('li', {}, el('button', {
    class: `filter ${state.category === value ? 'active' : ''}`,
    onclick: () => { state.category = state.category === value ? null : value; renderCategories(); renderCatalog(); },
  }, el('span', {}, label), el('span', { class: 'count' }, String(n))));
  ul.append(mk('Any category', null, state.channels.length));
  for (const [name, n] of cats) ul.append(mk(name, name, n));
}

function initials(name) {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase();
}

/* ---------- Schedules ---------- */
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const fmtTime = ms => timeFmt.format(new Date(ms));

function programAt(c, t = Date.now()) {
  return (c.programs || []).find(p => p.start <= t && t < p.end) || null;
}
function nextProgram(c, t = Date.now()) {
  return (c.programs || []).find(p => p.start > t) || null;
}

// Fill a card's "on now" / "up next" lines.
function fillNow(card, c) {
  const nowEl = card.querySelector('.now');
  const nextEl = card.querySelector('.next');
  const p = programAt(c);
  const title = p ? p.title : c.nowPlaying;
  nowEl.textContent = title ? (p ? `${title} · until ${fmtTime(p.end)}` : title) : '';
  nowEl.title = title ? `On now: ${title}${p && p.subtitle ? ` (${p.subtitle})` : ''}` : '';
  nowEl.style.display = title ? '' : 'none';
  const n = nextProgram(c);
  nextEl.textContent = n ? `Next: ${n.title} at ${fmtTime(n.start)}` : '';
  nextEl.style.display = n ? '' : 'none';
}

// Keep "on now" current without rebuilding the catalog.
setInterval(() => {
  document.querySelectorAll('#catalog .card[data-key]').forEach(card => {
    const c = state.byKey.get(card.dataset.key);
    if (c) fillNow(card, c);
  });
}, 60 * 1000);

function channelCard(c) {
  const watching = state.watching.some(w => w.key === c.key);
  const fav = state.favorites.has(c.key);
  const art = el('div', { class: 'art' });
  if (c.logo) {
    const img = el('img', { src: c.logo, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
    img.addEventListener('error', () => img.replaceWith(el('span', { class: 'fallback' }, initials(c.name))));
    art.append(img);
  } else {
    art.append(el('span', { class: 'fallback' }, initials(c.name)));
  }
  art.append(el('span', { class: `badge ${c.source}` }, c.sourceName));
  if (c.playsInPage) art.append(el('span', { class: 'badge web', title: "Plays in the service's own web player inside the tile" }, 'Web player'));
  if (!c.playable) art.append(el('span', { class: 'badge web', title: c.drm ? 'DRM protected, plays on the service website' : 'Plays on the service website' }, c.drm ? 'Protected' : 'Browser'));
  art.append(el('button', {
    class: `star ${fav ? 'on' : ''}`, title: fav ? 'Remove from favorites' : 'Add to favorites',
    onclick: () => toggleFavorite(c.key),
  }, fav ? '★' : '☆'));

  const actions = c.playable
    ? el('button', { class: `btn ${watching ? 'added' : ''}`, onclick: () => (watching ? removeTile(c.key) : addTile(c.key)) }, watching ? '✓ Watching' : '＋ Watch')
    : el('button', { class: 'btn', onclick: () => api.openExternal(c.webUrl) }, 'Open in browser ↗');

  const card = el('div', { class: `card ${c.playable ? '' : 'has-web'}`, 'data-key': c.key },
    art,
    el('div', { class: 'body' },
      el('div', { class: 'title', title: c.name }, c.number ? `${c.number} · ${c.name}` : c.name),
      el('div', { class: 'sub' }, c.category),
      el('div', { class: 'srcline' }, [c.sourceName, c.playsInPage ? 'Web player' : null, !c.playable ? (c.drm ? 'Protected, opens in browser' : 'Opens in browser') : null].filter(Boolean).join(' · ')),
      el('div', { class: 'now', 'data-now': c.key }),
      el('div', { class: 'next', 'data-next': c.key })),
    el('div', { class: 'actions' },
      actions,
      c.playable ? el('button', { class: 'btn secondary', title: 'Open on the service website', onclick: () => api.openExternal(c.webUrl) }, '↗') : null));
  fillNow(card, c);
  return card;
}

let renderToken = 0;
function renderCatalog() {
  const list = visibleChannels();
  const total = state.channels.length;
  $('#catalogStatus').textContent = total
    ? `${list.length} of ${total} channels${state.category ? ` in ${state.category}` : ''}`
    : 'No channels loaded. Check that at least one source is turned on, then press Refresh.';
  const root = $('#catalog');
  root.replaceChildren();
  // Render in chunks so the window stays responsive with 1000+ channels.
  const token = ++renderToken;
  let i = 0;
  const step = () => {
    if (token !== renderToken) return;
    const frag = document.createDocumentFragment();
    for (const end = Math.min(i + 120, list.length); i < end; i++) frag.append(channelCard(list[i]));
    root.append(frag);
    if (i < list.length) requestAnimationFrame(step);
  };
  step();
}

function toggleFavorite(key) {
  if (state.favorites.has(key)) state.favorites.delete(key); else state.favorites.add(key);
  store.set('favorites', [...state.favorites]);
  renderCatalog();
  if (isIptvKey(key)) renderIptv();
}

/* ---------- Multiview ---------- */
function updateWatchUi() {
  const n = state.watching.length;
  $('#watchCount').textContent = n;
  $('#emptyWatch').style.display = n ? 'none' : 'flex';
  $('#grid').style.display = n ? 'grid' : 'none';
  applyLayout();
  store.set('watching', [...state.watching.map(w => w.key), ...pendingRestore]);
  const vodTiles = {};
  for (const w of state.watching) if (isVodKey(w.key) && state.vodItems.has(w.key)) vodTiles[w.key] = state.vodItems.get(w.key);
  store.set('vodTiles', vodTiles);
}

function applyLayout() {
  const n = Math.max(1, state.watching.length);
  let cols, rows;
  const L = state.layout;
  if (L === 'auto') { cols = Math.ceil(Math.sqrt(n)); rows = Math.ceil(n / cols); }
  else if (L === '1') { cols = 1; rows = 1; }
  else if (L === '2') { cols = 2; rows = 1; }
  else if (L === '4') { cols = 2; rows = 2; }
  else if (L === '6') { cols = 3; rows = 2; }
  else { cols = 3; rows = 3; }
  const grid = $('#grid');
  grid.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
  grid.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
  // Tiles beyond the chosen layout are hidden (and paused) rather than removed.
  state.watching.forEach((w, idx) => {
    const show = idx < cols * rows;
    w.el.style.display = show ? '' : 'none';
    if (!show) w.video.pause(); else if (w.video.paused && w.ready) w.video.play().catch(() => {});
  });
}
document.querySelectorAll('#layoutSeg button').forEach(b => {
  b.classList.toggle('active', b.dataset.layout === state.layout);
  b.addEventListener('click', () => {
    state.layout = b.dataset.layout;
    store.set('layout', state.layout);
    document.querySelectorAll('#layoutSeg button').forEach(x => x.classList.toggle('active', x === b));
    applyLayout();
  });
});

/* ---------- Sound ----------
   Each tile has its own mute button and volume slider, so several channels
   can be heard at once. Clicking a tile "solos" it (mutes the others). */
const volumes = store.get('volumes', {}); // channel key -> 0..1, remembered
const anyAudible = except => state.watching.some(x => x !== except && !x.muted);
// Master volume scales every tile; master mute silences all of them.
const master = { volume: store.get('masterVolume', 1), muted: store.get('masterMuted', false) };
const volumeScript = v => `document.querySelectorAll('video,audio').forEach(m => { m.volume = ${v}; }); true`;

function applyAudio(w) {
  const on = !w.muted;
  const heard = on && !master.muted;
  const level = w.volume * master.volume;
  w.video.muted = !heard;
  w.video.volume = level;
  if (w.webview && w.pageReady) {
    try { w.webview.setAudioMuted(!heard); } catch (_) {}
    w.webview.executeJavaScript(volumeScript(level)).catch(() => {});
  }
  w.el.classList.toggle('audio', on);
  w.audioBtn.textContent = !on || w.volume === 0 ? '🔇' : w.volume < 0.5 ? '🔉' : '🔊';
  w.audioBtn.title = on ? 'Mute this channel' : 'Unmute this channel';
  w.slider.value = String(Math.round(w.volume * 100));
}

// Solo: hear only this tile (null mutes everything).
function setAudio(key) {
  state.audioKey = key;
  for (const w of state.watching) { w.muted = w.key !== key; applyAudio(w); }
}

function renderMaster() {
  $('#masterVol').value = String(Math.round(master.volume * 100));
  $('#masterPct').textContent = master.muted ? 'Muted' : `${Math.round(master.volume * 100)}%`;
  $('#masterMute').textContent = master.muted || master.volume === 0 ? '🔇' : master.volume < 0.5 ? '🔉' : '🔊';
  $('#masterMute').title = master.muted ? 'Unmute all' : 'Mute all';
  document.querySelector('.master').classList.toggle('off', master.muted);
  state.watching.forEach(applyAudio);
}
$('#masterVol').addEventListener('input', e => {
  master.volume = Number(e.target.value) / 100;
  if (master.volume > 0) master.muted = false;
  store.set('masterVolume', master.volume);
  store.set('masterMuted', master.muted);
  renderMaster();
});
$('#masterMute').addEventListener('click', () => {
  master.muted = !master.muted;
  if (!master.muted && master.volume === 0) master.volume = 0.5;
  store.set('masterMuted', master.muted);
  store.set('masterVolume', master.volume);
  renderMaster();
});
renderMaster();

function toggleMute(w) {
  w.muted = !w.muted;
  if (!w.muted && w.volume === 0) w.volume = 0.5;
  applyAudio(w);
}

function setVolume(w, v) {
  w.volume = Math.max(0, Math.min(1, v));
  volumes[w.key] = w.volume;
  store.set('volumes', volumes);
  if (w.volume > 0) w.muted = false; // moving the slider turns the sound on
  applyAudio(w);
}

function overlay(w, content) {
  w.el.querySelector('.overlay')?.remove();
  if (content) w.el.append(el('div', { class: 'overlay' }, content));
}

function showFallback(w, reason) {
  const c = channelFor(w.key);
  const blockedBy = w.webview && adblockActiveFor(w.pageUrl);
  // Hand the sound to a tile that is actually playing.
  if (!w.muted && !anyAudible(w)) {
    const other = state.watching.find(x => x !== w && x.ready);
    if (other) setAudio(other.key);
  }
  destroyPlayer(w);
  overlay(w, [
    el('div', {}, el('b', {}, c ? c.name : 'Channel')),
    el('div', { class: 'msg' }, `${reason || 'This stream could not play in the app.'}${c && c.webUrl ? " You can still try the service's own website." : ''}`),
    blockedBy ? el('div', { class: 'msg small' }, `The ad blocker is on for ${blockedBy.name}. If this keeps happening, turn it off for ${blockedBy.name} under 🛡 Ad blocker.`) : null,
    el('div', { class: 'row' },
      c && c.webUrl ? el('button', { class: 'btn', onclick: () => api.openExternal(c.webUrl) }, 'Open in browser ↗') : null,
      el('button', { class: 'btn secondary', onclick: () => { w.rescanned = false; w.alt = 0; startPlayback(w); } }, 'Retry')),
  ]);
}

function destroyPlayer(w) {
  if (w.hls) { try { w.hls.destroy(); } catch (_) {} w.hls = null; }
  destroyPage(w);
  w.ready = false;
  w.video.onended = null;
  w.video.onerror = null;
  w.video.controls = false;
  w.video.removeAttribute('src');
  try { w.video.load(); } catch (_) {}
}

async function startPlayback(w) {
  const gen = (w.gen = (w.gen || 0) + 1);
  destroyPlayer(w);
  overlay(w, el('div', { class: 'spinner' }));
  const c = channelFor(w.key);
  let res;
  try {
    if (c && c.vodChannel) res = await nextChannelItem(w, c);
    else if (c && c.vod) res = await api.vodResolve(c.vod);
    else if (isIptvKey(w.key)) res = await api.iptvResolve(w.key, w.alt || 0);
    else res = await api.resolveStream(w.key);
  } catch (e) { res = { type: 'web', reason: e.message }; }
  if (!state.watching.includes(w) || w.gen !== gen) return; // removed or restarted while loading
  if (!res) return showFallback(w, 'Nothing in this collection could play.');
  if (res.type === 'page') {
    w.pageFail = res.failText ? { text: res.failText, reason: res.failReason || 'The player could not play this here.' } : null;
    return startPage(w, res.url, gen, res.focus !== false);
  }
  w.alts = res.alts || 0;
  if (res.type === 'file') return startFile(w, res.url, gen);
  if (res.type !== 'hls') return showFallback(w, res.reason);
  w.video.controls = !!(c && c.vod); // on-demand titles can be paused and seeked

  const video = w.video;
  const onPlaying = () => {
    overlay(w, null);
    w.ready = true;
    w.rescanned = false;
    if (isIptvKey(w.key)) api.iptvReport(w.key, w.alt || 0, true);
    // If the tile that has the sound failed, give the sound to this one.
    const heard = state.watching.filter(x => !x.muted);
    if (!heard.length || heard.every(x => !x.ready && !x.hls && !x.webview)) setAudio(w.key);
  };
  video.addEventListener('playing', onPlaying, { once: true });

  if (window.Hls && Hls.isSupported()) {
    let recovered = { net: 0, media: 0 };
    const hls = new Hls({
      capLevelToPlayerSize: true, // small tiles fetch small renditions, saving bandwidth/CPU
      startLevel: -1,
      maxBufferLength: 20,
      liveSyncDurationCount: 3,
      enableWorker: true,
    });
    w.hls = hls;
    hls.on(Hls.Events.ERROR, (_evt, data) => {
      if (!data.fatal) return;
      const code = data.response && data.response.code;
      const refused = code >= 400 && code < 500; // retrying won't help
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR && !refused && recovered.net++ < 2) return hls.startLoad();
      if (data.type === Hls.ErrorTypes.MEDIA_ERROR && recovered.media++ < 2) return hls.recoverMediaError();
      const why = data.details === 'keySystemNoKeys' || /key/i.test(data.details || '')
        ? 'This stream is DRM protected.'
        : code === 403 || code === 401
          ? 'The service refused the stream here (it may be limited to its own player or your region).'
          : code === 404 || code === 410
            ? 'This stream is not available right now.'
            : `Playback failed (${data.details}).`;
      if (/DRM/.test(why)) showFallback(w, why); else tryRescan(w, why);
    });
    hls.loadSource(res.url);
    hls.attachMedia(video);
    hls.on(Hls.Events.MANIFEST_PARSED, () => video.play().catch(() => {}));
  } else {
    video.src = res.url;
    video.play().catch(() => showFallback(w, 'This stream format is not supported here.'));
  }
  // If nothing has started after 25 s, offer the fallback.
  setTimeout(() => {
    if (state.watching.includes(w) && w.gen === gen && !w.ready && video.readyState < 2) tryRescan(w, 'The stream took too long to start.');
  }, 25000);
}

// Plain video files (Internet Archive): play directly, with seek controls.
function startFile(w, url, gen) {
  const video = w.video;
  const c = channelFor(w.key);
  video.controls = true;
  video.addEventListener('playing', () => {
    if (w.gen !== gen) return;
    overlay(w, null);
    w.ready = true;
    if (!anyAudible()) setAudio(w.key);
  }, { once: true });
  video.onerror = () => {
    if (w.gen !== gen) return;
    if (c && c.vodChannel) { toast('Skipping a video that would not play.'); return advanceChannel(w); }
    tryRescan(w, 'This video file could not play in the app.');
  };
  video.onended = () => { if (w.gen === gen && c && c.vodChannel) advanceChannel(w); };
  video.src = url;
  video.play().catch(() => {});
}

/* ---------- Collection channels ----------
   An Internet Archive collection played back to back, most popular first,
   like a TV channel. The position is remembered between launches. */
const channelPos = store.get('vodChannelPos', {});

async function nextChannelItem(w, c) {
  const ch = c.vodChannel;
  let index = channelPos[w.key] || 0;
  for (let tries = 0; tries < 6; tries++) {
    const r = await api.vodChannelItem(ch.source, ch.collection, index);
    if (!r) return null;
    if (r.total && index >= r.total) { index = 0; continue; }
    if (r.skip) { index++; continue; }
    channelPos[w.key] = index;
    store.set('vodChannelPos', channelPos);
    w.nowTitle = r.title;
    w.nameEl.textContent = `${c.name} · ${r.title}`;
    w.nameEl.title = `Now: ${r.title}`;
    c.webUrl = r.webUrl || c.webUrl;
    return r;
  }
  return null;
}

function advanceChannel(w) {
  channelPos[w.key] = (channelPos[w.key] || 0) + 1;
  store.set('vodChannelPos', channelPos);
  startPlayback(w);
}

// The stream failed. Before giving up, look for it again once: "My sites"
// pages are scanned again, other sources reload their guide.
async function tryRescan(w, why) {
  if (isVodKey(w.key)) return showFallback(w, why);
  if (isIptvKey(w.key)) {
    api.iptvReport(w.key, w.alt || 0, false, why);
    // IPTV channels often have several addresses: try the next one.
    if ((w.alt || 0) + 1 < (w.alts || 0)) {
      w.alt = (w.alt || 0) + 1;
      toast(`Trying another address for this channel (${w.alt + 1} of ${w.alts}).`);
      return startPlayback(w);
    }
    return showFallback(w, `${why} IPTV streams often go offline, move, or only work in some countries.`);
  }
  if (w.rescanned) return showFallback(w, why);
  w.rescanned = true;
  const gen = w.gen;
  destroyPlayer(w);
  overlay(w, [el('div', { class: 'spinner' }), el('div', { class: 'msg' }, 'Stream stopped. Looking for it again…')]);
  let res = null;
  try { res = await api.rescanStream(w.key); } catch (_) {}
  if (!state.watching.includes(w) || w.gen !== gen) return;
  if (res && res.url) {
    if (res.changed) toast('Found the new stream address. Reconnecting.');
    return startPlayback(w);
  }
  showFallback(w, `${why} Scanning again didn't find a working stream.`);
}

/* ---------- Page tiles ----------
   Some channels only play in the service's own web player (for example
   Plex). Those tiles load the service's page in an embedded browser view and
   zoom its video to fill the tile. The page, its player and its ads run
   unchanged; "▣" shows the whole page when you need its controls. */
const FOCUS_CSS = `
html.sc-focus-on, html.sc-focus-on body { overflow: hidden !important; background: #000 !important; }
video.sc-focus { position: fixed !important; inset: 0 !important; width: 100vw !important; height: 100vh !important;
  max-width: none !important; max-height: none !important; z-index: 2147483647 !important;
  background: #000 !important; object-fit: contain !important; transform: none !important; visibility: visible !important; }
/* Everything except the video (and the elements it sits in) is hidden, and
   the elements around it lose transforms and effects, which would otherwise
   pin the video inside the page layout under menus and info panels. */
html.sc-focus-on body *:not(.sc-focus-path):not(.sc-focus) { visibility: hidden !important; }
html.sc-focus-on .sc-focus-path { visibility: visible !important; transform: none !important; filter: none !important;
  perspective: none !important; contain: none !important; will-change: auto !important; backdrop-filter: none !important;
  clip-path: none !important; mask: none !important; z-index: auto !important; }`;

const focusScript = (on, failText = '') => `(() => {
  const root = document.documentElement;
  if (!document.getElementById('sc-focus-style')) {
    const st = document.createElement('style'); st.id = 'sc-focus-style'; st.textContent = ${JSON.stringify(FOCUS_CSS)};
    root.appendChild(st);
  }
  const vids = [...document.querySelectorAll('video')];
  const failText = ${JSON.stringify(failText || '')};
  if (failText && (document.body && document.body.innerText || '').includes(failText)) return 'failed';
  if (!${on}) { vids.forEach(v => v.classList.remove('sc-focus')); root.classList.remove('sc-focus-on'); return vids.some(v => !v.paused) ? 'playing' : 'none'; }
  let best = null, score = 0;
  for (const v of vids) {
    if (!v.classList.contains('sc-focus') && v.clientWidth * v.clientHeight === 0) continue;
    const s = (v.videoWidth || 1) * (v.videoHeight || 1) * (v.paused ? 0.1 : 1);
    if (s > score) { score = s; best = v; }
  }
  vids.forEach(v => { if (v !== best) v.classList.remove('sc-focus'); });
  const path = new Set();
  for (let p = best && best.parentElement; p && p !== document.documentElement; p = p.parentElement) path.add(p);
  document.querySelectorAll('.sc-focus-path').forEach(p => { if (!path.has(p)) p.classList.remove('sc-focus-path'); });
  if (!best) { root.classList.remove('sc-focus-on'); return 'none'; }
  path.forEach(p => p.classList.add('sc-focus-path'));
  best.classList.add('sc-focus'); root.classList.add('sc-focus-on');
  if (best.paused) best.play().catch(() => {});
  return best.paused ? 'paused' : 'playing';
})()`;

function destroyPage(w) {
  if (w.pageTimer) { clearInterval(w.pageTimer); w.pageTimer = null; }
  if (w.webview) { w.webview.remove(); w.webview = null; }
  w.pageUrl = null;
  w.pageReady = false;
  w.video.style.display = '';
  if (w.pageBtn) w.pageBtn.style.display = 'none';
}

function startPage(w, url, gen, focus = true) {
  const wv = document.createElement('webview');
  wv.setAttribute('partition', 'persist:pages');
  wv.setAttribute('src', url);
  wv.className = 'page-view';
  w.webview = wv;
  w.pageUrl = url;
  w.pageFocus = focus;
  w.pageBtn.title = focus ? 'Show the whole page (to use its controls)' : 'Show only the video';
  w.video.style.display = 'none';
  w.pageBtn.style.display = '';
  w.el.insertBefore(wv, w.el.firstChild);

  const started = Date.now();
  const tick = async () => {
    if (w.webview !== wv || w.gen !== gen) return;
    let status = 'none';
    try { status = await wv.executeJavaScript(focusScript(w.pageFocus, w.pageFail && w.pageFail.text)); } catch (_) { return; }
    // The service's own player says it can't play this here.
    if (status === 'failed') return showFallback(w, w.pageFail.reason);
    // Web players sometimes reset their volume; keep the tile's setting.
    if (!w.muted && w.volume * master.volume < 1) wv.executeJavaScript(volumeScript(w.volume * master.volume)).catch(() => {});
    if (status === 'playing' && !w.ready) {
      w.ready = true;
      w.rescanned = false;
      overlay(w, null);
    } else if (!w.ready && Date.now() - started > 20000) {
      // Nothing playing yet: show the page itself so it can be clicked.
      w.ready = true;
      overlay(w, null);
      if (status === 'none') { w.pageFocus = false; toast('The player needs a click. Use the page in the tile, or open it in your browser.'); }
    }
  };
  wv.addEventListener('dom-ready', () => {
    w.pageReady = true;
    if (!w.pageFocus && !w.ready) { w.ready = true; overlay(w, null); }
    applyAudio(w);
    if (!w.pageTimer) w.pageTimer = setInterval(tick, 2000);
    tick();
  });
  wv.addEventListener('did-fail-load', e => {
    if (e.isMainFrame && e.errorCode !== -3 && w.webview === wv) showFallback(w, `The page didn't load (${e.errorDescription || e.errorCode}).`);
  });
  wv.addEventListener('render-process-gone', () => { if (w.webview === wv) showFallback(w, 'The page stopped working.'); });
}

function togglePageFocus(w) {
  if (!w.webview) return;
  w.pageFocus = !w.pageFocus;
  w.pageBtn.title = w.pageFocus ? 'Show the whole page (to use its controls)' : 'Show only the video';
  w.webview.executeJavaScript(focusScript(w.pageFocus)).catch(() => {});
}

function addTile(key, { quiet = false } = {}) {
  if (state.watching.some(w => w.key === key)) return;
  if (state.watching.length >= MAX_TILES) { toast(`Multiview holds up to ${MAX_TILES} channels. Remove one first.`); return; }
  const c = channelFor(key);
  if (!c) return;
  const video = el('video', { playsinline: true, muted: true, autoplay: true });
  video.muted = true;
  const w = { key, video, hls: null, ready: false };
  w.volume = typeof volumes[key] === 'number' ? volumes[key] : 1;
  w.muted = true;
  w.audioBtn = el('button', { onclick: e => { e.stopPropagation(); toggleMute(w); } }, '🔇');
  w.slider = el('input', { type: 'range', min: '0', max: '100', step: '1', class: 'vol', title: 'Volume',
    oninput: e => { e.stopPropagation(); setVolume(w, Number(e.target.value) / 100); },
    onclick: e => e.stopPropagation(), ondblclick: e => e.stopPropagation() });
  w.el = el('div', { class: 'tile', onclick: () => setAudio(w.key), ondblclick: () => toggleFullscreen(w) },
    video,
    el('div', { class: 'bar' },
      w.nameEl = el('span', { class: 'name' }, `${c.name} · ${c.sourceName}`),
      w.audioBtn,
      w.slider,
      w.pageBtn = el('button', { title: 'Show the whole page (to use its controls)', style: 'display:none', onclick: e => { e.stopPropagation(); togglePageFocus(w); } }, '▣'),
      el('button', { title: 'Reload', onclick: e => { e.stopPropagation(); w.rescanned = false; startPlayback(w); } }, '↻'),
      el('button', { title: 'Full screen', onclick: e => { e.stopPropagation(); toggleFullscreen(w); } }, '⛶'),
      el('button', { title: 'Open on the service website', onclick: e => { e.stopPropagation(); api.openExternal(c.webUrl); } }, '↗'),
      c.vodChannel ? el('button', { title: 'Skip to the next video', onclick: e => { e.stopPropagation(); advanceChannel(w); } }, '⏭') : null,
      el('button', { title: 'Remove', onclick: e => { e.stopPropagation(); removeTile(w.key); } }, '✕')));
  state.watching.push(w);
  $('#grid').append(w.el);
  if (!anyAudible(w)) setAudio(key); else applyAudio(w);
  updateWatchUi();
  startPlayback(w);
  if (!quiet) { toast(`Added ${c.name} to Multiview`); renderCatalog(); if (isIptvKey(key)) renderIptv(); }
}

function removeTile(key) {
  const idx = state.watching.findIndex(w => w.key === key);
  if (idx < 0) return;
  const [w] = state.watching.splice(idx, 1);
  destroyPlayer(w);
  w.el.remove();
  if (!w.muted && !anyAudible() && state.watching[0]) setAudio(state.watching[0].key);
  updateWatchUi();
  renderCatalog();
  if (isVodKey(key)) { state.vodItems.delete(key); renderVodGrid(); }
  if (isIptvKey(key)) renderIptv();
}

function toggleFullscreen(w) {
  if (document.fullscreenElement) document.exitFullscreen();
  else w.el.requestFullscreen().catch(() => {});
}

// Tiles from last time. Live channels come back once the catalog loads,
// IPTV channels once the IPTV lists load.
const pendingRestore = new Set(store.get('watching', []));
const restoreDone = { live: false, iptv: false };
function restoreWatching(part = 'live') {
  const keys = [...pendingRestore].filter(k => channelFor(k) && channelFor(k).playable);
  for (const k of keys) { pendingRestore.delete(k); addTile(k, { quiet: true }); }
  if (keys.length) renderCatalog();
  restoreDone[part] = true;
  if (restoreDone.live && restoreDone.iptv) pendingRestore.clear();
}

$('#clearAll').addEventListener('click', () => [...state.watching].forEach(w => removeTile(w.key)));

/* ---------- Guide ----------
   A TV-style schedule: one row per channel, programs laid out on a timeline
   starting at the current half hour. Click a program to watch the channel. */
const GUIDE_HOURS = 6;
const PX_PER_MIN = 5;
const GUIDE_NAME_W = 220;

function guideStart() {
  const d = new Date();
  d.setMinutes(d.getMinutes() < 30 ? 0 : 30, 0, 0);
  return d.getTime();
}

function fillGuideFilters() {
  const srcSel = $('#guideSource');
  const catSel = $('#guideCategory');
  const keepSrc = srcSel.value, keepCat = catSel.value;
  const sources = [...new Map(state.channels.map(c => [c.source, c.sourceName])).entries()];
  srcSel.replaceChildren(el('option', { value: '' }, 'All sources'), ...sources.map(([id, name]) => el('option', { value: id }, name)));
  const cats = [...new Set(state.channels.map(c => c.category))].sort((a, b) => a.localeCompare(b));
  catSel.replaceChildren(el('option', { value: '' }, 'All categories'), ...cats.map(c => el('option', { value: c }, c)));
  srcSel.value = keepSrc; catSel.value = keepCat;
}

function guideChannels() {
  const src = $('#guideSource').value;
  const cat = $('#guideCategory').value;
  const only = $('#guideOnlySched').checked;
  const q = state.query.trim().toLowerCase();
  const terms = q ? q.split(/\s+/) : [];
  const t0 = guideStart(), t1 = t0 + GUIDE_HOURS * 3600 * 1000;
  return state.channels.filter(c => {
    if (src && c.source !== src) return false;
    if (cat && c.category !== cat) return false;
    const progs = (c.programs || []).filter(p => p.end > t0 && p.start < t1);
    if (only && !progs.length) return false;
    if (terms.length) {
      const hay = `${c.name} ${c.category} ${c.sourceName} ${progs.map(p => p.title).join(' ')}`.toLowerCase();
      if (!terms.every(t => hay.includes(t))) return false;
    }
    return true;
  });
}

function watchFromGuide(c) {
  if (!c.playable) return api.openExternal(c.webUrl);
  addTile(c.key);
  showView('watch');
}

let guideToken = 0;
function renderGuide(scrollToNow = false) {
  const list = guideChannels();
  const t0 = guideStart();
  const width = GUIDE_HOURS * 60 * PX_PER_MIN;
  const grid = $('#guideGrid');
  grid.replaceChildren();
  grid.style.width = `${GUIDE_NAME_W + width}px`;
  const withSched = state.channels.filter(c => (c.programs || []).length).length;
  $('#guideStatus').textContent = state.catalogLoading && !state.channels.length
    ? 'Loading channels and schedules… the first load can take a minute.'
    : `${list.length} channels · ${withSched} of ${state.channels.length} have a schedule${state.catalogLoading ? ' · updating…' : ''}`;

  // Header: times every half hour.
  const head = el('div', { class: 'g-row g-head' }, el('div', { class: 'g-name' }, new Date(t0).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })));
  const times = el('div', { class: 'g-line', style: `width:${width}px` });
  for (let m = 0; m < GUIDE_HOURS * 60; m += 30) {
    times.append(el('div', { class: 'g-time', style: `left:${m * PX_PER_MIN}px;width:${30 * PX_PER_MIN}px` }, fmtTime(t0 + m * 60000)));
  }
  head.append(times);
  grid.append(head);
  grid.append(el('div', { class: 'g-nowline', id: 'guideNowLine' }));
  positionNowLine();

  if (!list.length) {
    grid.append(el('div', { class: 'g-empty' }, state.channels.length
      ? 'No channels match. Try another source or category, or untick "Only channels with a schedule".'
      : state.catalogLoading ? 'Loading channels…' : 'No channels loaded. Check that a source is turned on in Live, then press Refresh.'));
    return;
  }

  const token = ++guideToken;
  let i = 0;
  const step = () => {
    if (token !== guideToken) return;
    const frag = document.createDocumentFragment();
    for (const end = Math.min(i + 60, list.length); i < end; i++) frag.append(guideRow(list[i], t0, width));
    grid.append(frag);
    if (i < list.length) requestAnimationFrame(step);
  };
  step();
  if (scrollToNow) $('#guideScroll').scrollLeft = 0;
}

function guideRow(c, t0, width) {
  const t1 = t0 + GUIDE_HOURS * 3600 * 1000;
  const now = Date.now();
  const logo = c.logo ? el('img', { src: c.logo, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }) : null;
  if (logo) logo.addEventListener('error', () => logo.remove());
  const name = el('button', { class: 'g-name', title: c.playable ? `Watch ${c.name}` : `Open ${c.name} in your browser`, onclick: () => watchFromGuide(c) },
    logo, el('span', { class: 'g-chan' }, el('b', {}, c.name), el('small', {}, c.sourceName)));
  const line = el('div', { class: 'g-line', style: `width:${width}px` });
  const progs = (c.programs || []).filter(p => p.end > t0 && p.start < t1);
  if (!progs.length) line.append(el('div', { class: 'g-none' }, c.nowPlaying ? `On now: ${c.nowPlaying}` : 'No schedule from this source'));
  for (const p of progs) {
    const left = Math.max(0, (p.start - t0) / 60000) * PX_PER_MIN;
    const right = Math.min(GUIDE_HOURS * 60, (p.end - t0) / 60000) * PX_PER_MIN;
    const live = p.start <= now && now < p.end;
    line.append(el('button', {
      class: `g-prog ${live ? 'live' : ''} ${p.end <= now ? 'past' : ''}`,
      style: `left:${left}px;width:${Math.max(2, right - left - 2)}px`,
      title: `${p.title}${p.subtitle ? ` (${p.subtitle})` : ''}\n${fmtTime(p.start)} - ${fmtTime(p.end)}\n${c.name} · ${c.sourceName}`,
      onclick: () => watchFromGuide(c),
    }, el('span', { class: 'g-title' }, p.title), el('span', { class: 'g-times' }, `${fmtTime(p.start)} - ${fmtTime(p.end)}`)));
  }
  return el('div', { class: 'g-row' }, name, line);
}

function positionNowLine() {
  const line = $('#guideNowLine');
  if (!line) return;
  const x = (Date.now() - guideStart()) / 60000 * PX_PER_MIN;
  line.style.left = `${GUIDE_NAME_W + x}px`;
}

let lastGuideStart = guideStart();
setInterval(() => {
  // Move the "now" line each minute; rebuild when a new half hour starts.
  if (guideStart() !== lastGuideStart) { lastGuideStart = guideStart(); if (state.view === 'guide') renderGuide(); }
  else positionNowLine();
}, 60 * 1000);

['#guideSource', '#guideCategory', '#guideOnlySched'].forEach(s => $(s).addEventListener('change', () => renderGuide()));
$('#guideNow').addEventListener('click', () => { $('#guideScroll').scrollLeft = 0; $('#guideScroll').scrollTop = 0; });

/* ---------- Blocks / List view ---------- */
function setCatalogMode(mode) {
  state.catalogMode = mode === 'list' ? 'list' : 'grid';
  store.set('catalogMode', state.catalogMode);
  $('#catalog').classList.toggle('list', state.catalogMode === 'list');
  $('#iptvGrid').classList.toggle('list', state.catalogMode === 'list');
  document.querySelectorAll('#viewSeg button').forEach(b => b.classList.toggle('active', b.dataset.mode === state.catalogMode));
}
document.querySelectorAll('#viewSeg button').forEach(b => b.addEventListener('click', () => setCatalogMode(b.dataset.mode)));
setCatalogMode(store.get('catalogMode', 'grid'));

/* ---------- Search, filters, misc ---------- */
let searchTimer;
$('#search').addEventListener('input', e => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.query = e.target.value;
    if (state.view === 'guide') renderGuide(); else { showView('browse'); renderCatalog(); }
  }, 150);
});
document.querySelectorAll('.filter[data-filter]').forEach(b => b.addEventListener('click', () => {
  state.filter = b.dataset.filter;
  document.querySelectorAll('.filter[data-filter]').forEach(x => x.classList.toggle('active', x === b));
  renderCatalog();
}));
$('#refresh').addEventListener('click', () => loadCatalog(true));
$('#pluginFolder').addEventListener('click', () => { api.openPluginFolder(); toast('Put source plugin .js files in this folder, then restart the app.'); });
document.addEventListener('keydown', e => {
  if (e.ctrlKey && e.key.toLowerCase() === 'f') { e.preventDefault(); $('#search').focus(); }
});

/* ---------- My sites ---------- */
let scanning = false;

function timeAgo(ms) {
  if (!ms) return 'never';
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h} h ago` : `${Math.round(h / 24)} d ago`;
}

async function renderSites(list) {
  const sites = list || await api.listSites();
  const ul = $('#siteList');
  ul.replaceChildren();
  if (!sites.length) {
    ul.append(el('li', { class: 'msg' }, el('span', { class: 'muted small' }, 'No sites yet.')));
    return;
  }
  for (const s of sites) {
    const dot = s.status === 'ok' ? 'ok' : s.status === 'error' ? 'bad' : '';
    const rescanBtn = el('button', { class: 'icon-btn', title: 'Scan this site again', disabled: scanning, onclick: () => rescanSite(s.id, rescanBtn) }, '↻');
    ul.append(el('li', {},
      el('div', { class: 'row' },
        el('span', { class: `dot ${dot}` }),
        el('span', { class: 'name', title: s.url }, s.title || s.url),
        rescanBtn,
        el('button', { class: 'icon-btn', title: 'Open the site in your browser', onclick: () => api.openExternal(s.url) }, '↗'),
        el('button', { class: 'icon-btn', title: 'Remove this site', onclick: async () => { await api.removeSite(s.id); renderSites(); loadCatalog(false); } }, '✕')),
      el('div', { class: `msg ${s.status === 'ok' ? '' : 'bad'}` },
        `${s.message || ''}${s.followLinks ? ' · checks linked pages' : ''} · scanned ${timeAgo(s.lastScan)}`)));
  }
}

async function rescanSite(id, btn) {
  if (scanning) return;
  scanning = true;
  btn.textContent = '…';
  const off = api.onScanProgress(msg => toast(msg));
  try {
    const sites = await api.rescanSite(id);
    await loadCatalog(false);
    renderSites(sites);
    const s = sites.find(x => x.id === id);
    if (s) toast(`${s.title}: ${s.message}`);
  } finally {
    off();
    scanning = false;
    renderSites();
  }
}

const dlg = $('#siteDialog');
$('#addSite').addEventListener('click', () => {
  $('#siteUrl').value = '';
  $('#siteFollow').checked = false;
  $('#siteProgress').textContent = '';
  $('#siteProgress').className = 'progress';
  $('#siteScan').disabled = false;
  dlg.showModal();
  $('#siteUrl').focus();
});
$('#siteCancel').addEventListener('click', () => { if (!scanning) dlg.close(); });
dlg.addEventListener('cancel', e => { if (scanning) e.preventDefault(); });
$('#siteForm').addEventListener('submit', async e => {
  e.preventDefault();
  if (scanning) return;
  scanning = true;
  const prog = $('#siteProgress');
  prog.className = 'progress';
  prog.textContent = 'Starting scan…';
  $('#siteScan').disabled = true;
  $('#siteCancel').disabled = true;
  const off = api.onScanProgress(msg => { prog.textContent = msg; });
  try {
    const res = await api.addSite($('#siteUrl').value, $('#siteFollow').checked);
    if (!res.ok) {
      prog.className = 'progress bad';
      prog.textContent = res.error;
      return;
    }
    await loadCatalog(false);
    renderSites(res.sites);
    const added = res.sites[res.sites.length - 1];
    dlg.close();
    toast(added ? `${added.title}: ${added.message}` : 'Site added');
  } finally {
    off();
    scanning = false;
    $('#siteScan').disabled = false;
    $('#siteCancel').disabled = false;
    renderSites();
  }
});

/* ---------- On Demand ----------
   Movies and episodes from every on-demand source in one list, like Live.
   Tick sources on or off; genres with the same name are merged across
   sources. Internet Archive and Pluto TV play in the app; Plex and Tubi play
   in their own web players inside the tile. */
const vod = {
  providers: [], enabled: new Set(store.get('vodSources', ['archive', 'pluto', 'plex', 'tubi'])),
  collections: new Map(), // provider id -> [{id, name}]
  groups: [], group: null, // merged collections
  mode: 'browse', query: '', items: [], parts: [], loading: false,
  series: null, token: 0, errors: [],
};

// Collections whose names mean the same thing are shown as one.
const VOD_GENRES = [
  ['popular', 'Popular', /^(popular|most popular|trending( now)?|feature films|featured|free to watch|recently added|new( releases)?)$/i],
  ['action', 'Action', /action|adventure/i],
  ['comedy', 'Comedy', /comed/i],
  ['drama', 'Drama', /drama/i],
  ['horror', 'Horror', /horror/i],
  ['thriller', 'Thrillers', /thrill|suspense|mystery/i],
  ['scifi', 'Sci-Fi & Fantasy', /sci-?fi|science fiction|fantasy/i],
  ['crime', 'Crime', /crime/i],
  ['documentary', 'Documentaries', /documentar/i],
  ['animation', 'Animation & Cartoons', /animat|cartoon|anime/i],
  ['kids', 'Kids & Family', /kid|family|children/i],
  ['classics', 'Classics', /classic|silent|noir/i],
  ['western', 'Westerns', /western/i],
  ['romance', 'Romance', /romance|romantic/i],
  ['reality', 'Reality', /reality/i],
  ['music', 'Music & Musicals', /music/i],
  ['spanish', 'En Español', /espa[nñ]ol|latino/i],
];

async function initVod() {
  if (vod.providers.length) return;
  try { vod.providers = await api.vodProviders(); } catch (e) { $('#vodStatus').textContent = `Could not load: ${e.message}`; return; }
  renderVodSources();
  await Promise.all(vod.providers.map(async p => {
    try { vod.collections.set(p.id, await api.vodCollections(p.id)); } catch (e) { vod.collections.set(p.id, []); vod.errors.push(`${p.name}: ${e.message}`); }
  }));
  buildVodGroups();
  selectVodGroup(store.get('vodGroup', 'popular'));
}

const vodProvById = id => vod.providers.find(p => p.id === id) || {};

function renderVodSources() {
  $('#vodSources').replaceChildren(...vod.providers.map(p => el('li', {},
    el('input', { type: 'checkbox', checked: vod.enabled.has(p.id), title: vod.enabled.has(p.id) ? 'Turn off' : 'Turn on', onchange: e => {
      if (e.target.checked) vod.enabled.add(p.id); else vod.enabled.delete(p.id);
      store.set('vodSources', [...vod.enabled]);
      buildVodGroups();
      if (vod.mode === 'search') vodSearch(vod.query); else selectVodGroup(vod.group);
    } }),
    el('span', { class: `dot ${vod.enabled.has(p.id) ? 'ok' : 'off'}` }),
    el('span', { class: 'name' }, p.name))));
  const notes = vod.providers.filter(p => vod.enabled.has(p.id) && p.note).map(p => p.note);
  $('#vodNote').textContent = notes.join(' ');
  $('#vodNote').style.display = notes.length ? '' : 'none';
}

// Merge the enabled sources' collections into one list of groups.
function buildVodGroups() {
  const groups = new Map();
  for (const p of vod.providers) {
    if (!vod.enabled.has(p.id)) continue;
    for (const c of vod.collections.get(p.id) || []) {
      const g = VOD_GENRES.find(([, , re]) => re.test(c.name));
      const key = g ? g[0] : `${p.id}:${c.id}`;
      if (!groups.has(key)) groups.set(key, { key, name: g ? g[1] : c.name, only: g ? null : p.name, parts: [], order: g ? VOD_GENRES.indexOf(g) : 100 });
      groups.get(key).parts.push({ source: p.id, collection: c.id, name: c.name });
    }
  }
  vod.groups = [...groups.values()].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  renderVodGroups();
}

function renderVodGroups() {
  $('#vodCollections').replaceChildren(...vod.groups.map(g => {
    const sources = [...new Set(g.parts.map(x => vodProvById(x.source).name))];
    const channel = g.parts.find(x => vodProvById(x.source).canPlayCollectionAsChannel);
    return el('li', { class: 'vod-coll' },
      el('button', {
        class: `filter ${vod.mode === 'browse' && g.key === vod.group ? 'active' : ''}`,
        title: `From ${sources.join(', ')}`,
        onclick: () => { $('#vodQuery').value = ''; selectVodGroup(g.key); },
      }, el('span', {}, g.name), el('span', { class: 'count' }, g.only ? g.only : String(sources.length))),
      channel ? el('button', { class: 'icon-btn', title: `Play Internet Archive's ${channel.name} back to back as a channel in Multiview`, onclick: () => addCollectionChannel(channel) }, '📺') : null);
  }));
}

function selectVodGroup(key) {
  const g = vod.groups.find(x => x.key === key) || vod.groups[0];
  vod.mode = 'browse';
  vod.group = g ? g.key : null;
  vod.series = null;
  if (g) store.set('vodGroup', g.key);
  renderVodGroups();
  vod.parts = g ? g.parts.map(x => ({ ...x, page: 0, hasMore: true, kind: 'browse' })) : [];
  loadVodList(true);
}

function vodSearch(q) {
  vod.mode = 'search';
  vod.query = q;
  vod.series = null;
  renderVodGroups();
  vod.parts = vod.providers.filter(p => vod.enabled.has(p.id) && p.canSearch).map(p => ({ source: p.id, page: 0, hasMore: true, kind: 'search' }));
  loadVodList(true);
}

// Ask every source in this view for its next page, then interleave them so
// one source doesn't fill the whole screen.
async function loadVodList(reset) {
  const token = ++vod.token;
  if (reset) { vod.items = []; vod.errors = []; $('#vodGrid').replaceChildren(); }
  vod.loading = true;
  $('#vodBack').style.display = 'none';
  $('#vodMore').style.display = 'none';
  showChannelButton();
  const g = vod.groups.find(x => x.key === vod.group);
  const label = vod.mode === 'search' ? `"${vod.query}"` : g ? g.name : '';
  if (!vod.parts.length) {
    $('#vodStatus').textContent = vod.enabled.size ? 'None of the ticked sources have this.' : 'Tick at least one source.';
    vod.loading = false;
    return;
  }
  $('#vodStatus').textContent = vod.mode === 'search' ? `Searching for ${label}…` : `Loading ${label}…`;
  const want = vod.parts.filter(x => x.hasMore);
  const results = await Promise.all(want.map(async part => {
    part.page++;
    try {
      const r = part.kind === 'search'
        ? await api.vodSearch(part.source, vod.query, part.page)
        : await api.vodBrowse(part.source, part.collection, part.page);
      part.hasMore = !!r.hasMore && (r.items || []).length > 0;
      return r.items || [];
    } catch (e) {
      part.hasMore = false;
      vod.errors.push(`${vodProvById(part.source).name} (${String(e.message).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')})`);
      return [];
    }
  }));
  if (token !== vod.token) return;
  vod.loading = false;
  const seen = new Set(vod.items.map(vodKey));
  const fresh = [];
  for (let i = 0; results.some(r => i < r.length); i++) {
    for (const r of results) if (r[i] && !seen.has(vodKey(r[i]))) { seen.add(vodKey(r[i])); fresh.push(r[i]); }
  }
  vod.items.push(...fresh);
  const more = vod.parts.some(x => x.hasMore);
  updateVodStatus();
  const frag = document.createDocumentFragment();
  fresh.forEach(i => frag.append(vodCard(i)));
  $('#vodGrid').append(frag);
  $('#vodMore').style.display = more ? '' : 'none';
}

function updateVodStatus() {
  const n = vod.items.length;
  const more = vod.parts.some(x => x.hasMore);
  const g = vod.groups.find(x => x.key === vod.group);
  const counts = new Map();
  vod.items.forEach(i => counts.set(i.sourceName, (counts.get(i.sourceName) || 0) + 1));
  const by = [...counts.entries()].map(([k, v]) => `${k} ${v}`).join(', ');
  let text = vod.mode === 'search'
    ? (n ? `${n} results for "${vod.query}"` : `Nothing found for "${vod.query}".`)
    : `${n}${more ? '+' : ''} titles in ${g ? g.name : 'this collection'}`;
  if (n && counts.size > 1) text += ` (${by})`;
  if (vod.errors.length) text += ` · Couldn't load ${vod.errors.join('; ')}`;
  $('#vodStatus').textContent = text;
}

const vodKey = item => `vod:${item.source}:${item.id}`;

function vodCard(item) {
  const prov = vodProvById(item.source);
  const art = el('div', { class: `art ${item.imageShape === 'wide' ? 'wide' : 'poster'}` });
  const fallback = () => el('span', { class: 'fallback' }, initials(item.title || '?'));
  if (item.image) {
    const img = el('img', { src: item.image, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
    img.addEventListener('error', () => img.replaceWith(fallback()));
    art.append(img);
  } else art.append(fallback());
  art.append(el('span', { class: `badge ${item.source}` }, item.sourceName));
  const seriesWithEpisodes = item.type === 'series' && prov.hasEpisodes;
  if (item.opensInBrowser) art.append(el('span', { class: 'badge web', title: 'Plays on the service website' }, 'Opens in browser'));
  else if (item.playsInPage) art.append(el('span', { class: 'badge web', title: "Plays in the service's own web player inside the tile" }, 'Web player'));

  let main;
  if (seriesWithEpisodes) main = el('button', { class: 'btn', onclick: () => openSeries(item) }, 'Episodes');
  else if (item.playable) {
    const watching = state.watching.some(w => w.key === vodKey(item));
    main = el('button', { class: `btn ${watching ? 'added' : ''}`, onclick: () => playVod(item) }, watching ? '✓ Playing' : item.type === 'series' ? '▶ Open' : '▶ Play');
  } else main = el('button', { class: 'btn', onclick: () => api.openExternal(item.webUrl) }, `Open on ${item.sourceName} ↗`);

  return el('div', { class: 'card vod-card', 'data-vod': vodKey(item) },
    art,
    el('div', { class: 'body' },
      el('div', { class: 'title', title: item.title }, item.title),
      el('div', { class: 'sub', title: item.description || '' }, item.subtitle || (item.type === 'series' ? 'Series' : ''))),
    el('div', { class: 'actions' },
      main,
      item.playable || seriesWithEpisodes ? el('button', { class: 'btn secondary', title: `Open on ${item.sourceName}`, onclick: () => api.openExternal(item.webUrl) }, '↗') : null));
}

function playVod(item) {
  const key = vodKey(item);
  if (!state.watching.some(w => w.key === key)) {
    state.vodItems.set(key, { key, name: item.showTitle ? `${item.showTitle} ${item.title}` : item.title, sourceName: item.sourceName, webUrl: item.webUrl, playable: true, vod: item });
    addTile(key, { quiet: true });
    if (!state.watching.some(w => w.key === key)) { state.vodItems.delete(key); return; } // Multiview is full
    toast(`Playing ${item.title}`);
  }
  renderVodGrid();
  showView('watch');
}

function addCollectionChannel(part) {
  const key = `vodch:${part.source}:${part.collection}`;
  if (!state.watching.some(w => w.key === key)) {
    state.vodItems.set(key, { key, name: `${part.name} channel`, sourceName: vodProvById(part.source).name, webUrl: 'https://archive.org', playable: true, vodChannel: { source: part.source, collection: part.collection } });
    addTile(key, { quiet: true });
    if (!state.watching.some(w => w.key === key)) { state.vodItems.delete(key); return; }
    toast(`${part.name} is playing back to back. Use ⏭ on the tile to skip.`);
  }
  showView('watch');
}

// Refresh the Play / Playing buttons after Multiview changes.
function renderVodGrid() {
  document.querySelectorAll('#vodGrid .vod-card[data-vod]').forEach(card => {
    const item = vod.items.find(i => vodKey(i) === card.dataset.vod) ||
      (vod.series && vod.series.all.find(i => vodKey(i) === card.dataset.vod));
    if (item) card.replaceWith(vodCard(item));
  });
}

function channelPart() {
  if (vod.mode !== 'browse' || vod.series) return null;
  const g = vod.groups.find(x => x.key === vod.group);
  return g ? g.parts.find(x => vod.enabled.has(x.source) && vodProvById(x.source).canPlayCollectionAsChannel) : null;
}
function showChannelButton() {
  const part = channelPart();
  $('#vodChannel').style.display = part ? '' : 'none';
  if (part) $('#vodChannel').title = `Play Internet Archive's ${part.name} back to back, like a TV channel, in Multiview`;
}
$('#vodChannel').addEventListener('click', () => { const part = channelPart(); if (part) addCollectionChannel(part); });

async function openSeries(item) {
  const token = ++vod.token;
  vod.series = { item, all: [] };
  showChannelButton();
  $('#vodMore').style.display = 'none';
  $('#vodBack').style.display = '';
  $('#vodStatus').textContent = `Loading episodes of ${item.title}…`;
  const grid = $('#vodGrid');
  grid.replaceChildren();
  let seasons;
  try { seasons = await api.vodEpisodes(item); } catch (e) {
    if (token === vod.token) $('#vodStatus').textContent = `Could not load episodes: ${e.message}`;
    return;
  }
  if (token !== vod.token) return;
  const total = seasons.reduce((n, s) => n + s.items.length, 0);
  $('#vodStatus').textContent = total ? `${item.title} · ${total} episodes` : `${item.title} has no free episodes right now.`;
  for (const s of seasons) {
    if (!s.items.length) continue;
    vod.series.all.push(...s.items);
    grid.append(el('h3', { class: 'vod-season' }, s.name));
    s.items.forEach(e => grid.append(vodCard(e)));
  }
}

$('#vodBack').addEventListener('click', () => {
  vod.series = null;
  vod.token++;
  $('#vodBack').style.display = 'none';
  $('#vodGrid').replaceChildren(...vod.items.map(vodCard));
  showChannelButton();
  $('#vodMore').style.display = vod.parts.some(x => x.hasMore) ? '' : 'none';
  updateVodStatus();
});
$('#vodMore').addEventListener('click', () => { if (!vod.loading) loadVodList(false); });
$('#vodSearchForm').addEventListener('submit', e => {
  e.preventDefault();
  const q = $('#vodQuery').value.trim();
  if (q) vodSearch(q); else selectVodGroup(vod.group);
});
$('#vodQuery').addEventListener('search', () => { if (!$('#vodQuery').value && vod.mode === 'search') selectVodGroup(vod.group); });

/* ---------- IPTV (test tab) ----------
   iptv-org's public channel list (only the countries, categories and
   languages you choose) plus your own M3U playlists. Kept apart from Live
   and Guide while it's being tested. */
async function loadIptv(force) {
  if (iptv.loading) return;
  iptv.loading = true;
  $('#iptvStatus').textContent = force ? 'Downloading lists and guides again…' : 'Loading IPTV channels…';
  $('#iptvRefresh').disabled = true;
  try {
    const { channels, sources, health } = await api.iptvLoad(force);
    iptv.channels = channels.sort((a, b) => a.sourceName.localeCompare(b.sourceName) || a.name.localeCompare(b.name));
    // A merged channel answers to the keys of all the sources it came from.
    iptv.byKey = new Map(channels.flatMap(c => (c.aliases || [c.key]).map(k => [k, c])));
    iptv.sources = sources;
    iptv.health = health || null;
    renderHealth();
    iptv.loaded = true;
    if (iptv.group && !channels.some(c => c.category === iptv.group)) iptv.group = null;
    renderIptvSources();
    renderIptvGroups();
    renderIptv();
    restoreWatching('iptv');
  } catch (e) {
    $('#iptvStatus').textContent = `Could not load IPTV channels: ${e.message}`;
  } finally {
    iptv.loading = false;
    $('#iptvRefresh').disabled = false;
  }
}

function renderIptvSources() {
  const ul = $('#iptvSources');
  ul.replaceChildren();
  for (const s of iptv.sources) {
    const dot = !s.enabled ? 'off' : s.ok ? (s.needsFilter ? '' : 'ok') : 'bad';
    const box = el('input', { type: 'checkbox', checked: s.enabled, title: s.enabled ? 'Turn off' : 'Turn on',
      onchange: async e => {
        if (s.kind === 'org') await api.iptvSetOrg({ enabled: e.target.checked });
        else await api.iptvUpdatePlaylist(s.id, { enabled: e.target.checked });
        loadIptv(false);
      } });
    const row = el('li', {}, box, el('span', { class: `dot ${dot}` }), el('span', { class: 'name', title: s.about || s.url || s.fileName || '' }, s.name),
      el('span', { class: 'meta' }, s.enabled ? String(s.count || 0) : 'off'));
    if (s.kind === 'org') row.append(el('button', { class: 'icon-btn', title: 'Choose countries, categories and languages', onclick: openOrgDialog }, '⚙'));
    else row.append(el('button', { class: 'icon-btn', title: s.builtin ? 'Choose groups' : 'Settings: name, address, guide, groups, remove', onclick: () => openPlaylistDialog(s) }, '⚙'));
    const notes = [];
    let bad = false;
    if (!s.ok) { notes.push(s.error); bad = true; }
    if (s.kind === 'org' && s.enabled && s.ok) {
      if (s.needsFilter) notes.push('Pick channels with ⚙ to load some.');
      else if (s.capped) notes.push(`Showing the first ${s.count} of ${s.total}. Narrow your choices to see the rest.`);
    }
    if (s.kind === 'playlist' && s.enabled && s.ok && s.groupsPicked) notes.push(`${s.groupsPicked} group${s.groupsPicked === 1 ? '' : 's'} picked with ⚙.`);
    if (s.enabled && s.deadCount) notes.push(`${s.deadCount} dead channel${s.deadCount === 1 ? '' : 's'} ${iptv.health && iptv.health.showDead ? 'shown' : 'hidden'}.`);
    if (s.enabled && s.ok && s.stale) notes.push(`Couldn't update, using the saved list (${s.stale}).`);
    if (s.guideError) { notes.push(`Guide: ${s.guideError}`); bad = true; } else if (s.guideCount != null && s.enabled) notes.push(`Guide for ${s.guideCount} channel${s.guideCount === 1 ? '' : 's'}`);
    if (notes.length) row.append(el('span', { class: `sub ${bad ? 'bad' : ''}` }, notes.join(' ')));
    ul.append(row);
  }
}

function renderIptvGroups() {
  const counts = new Map();
  for (const c of iptv.channels) counts.set(c.category, (counts.get(c.category) || 0) + 1);
  const ul = $('#iptvGroups');
  const mk = (label, value, n) => el('li', {}, el('button', {
    class: `filter ${iptv.group === value ? 'active' : ''}`,
    onclick: () => { iptv.group = iptv.group === value ? null : value; renderIptvGroups(); renderIptv(); },
  }, el('span', {}, label), el('span', { class: 'count' }, String(n))));
  ul.replaceChildren(mk('Any group', null, iptv.channels.length),
    ...[...counts.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([g, n]) => mk(g, g, n)));
}

let iptvToken = 0;
function renderIptv() {
  if (!iptv.loaded) return;
  const terms = iptv.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const list = iptv.channels.filter(c => {
    if (iptv.group && c.category !== iptv.group) return false;
    if (!terms.length) return true;
    const p = programAt(c);
    const hay = `${c.name} ${c.category} ${c.sourceName} ${c.country || ''} ${p ? p.title : ''}`.toLowerCase();
    return terms.every(t => hay.includes(t));
  });
  iptv.visible = list;
  const org = iptv.sources.find(s => s.kind === 'org');
  const needsPick = !iptv.channels.length && org && org.enabled && org.needsFilter;
  $('#iptvEmpty').style.display = needsPick ? '' : 'none';
  $('#iptvStatus').textContent = iptv.channels.length
    ? `${list.length} of ${iptv.channels.length} IPTV channels${iptv.group ? ` in ${iptv.group}` : ''}`
    : needsPick ? '' : 'No IPTV channels yet. Pick iptv-org channels with ⚙ or add a playlist.';
  const root = $('#iptvGrid');
  root.classList.toggle('list', state.catalogMode === 'list');
  root.replaceChildren();
  const token = ++iptvToken;
  let i = 0;
  const step = () => {
    if (token !== iptvToken) return;
    const frag = document.createDocumentFragment();
    for (const end = Math.min(i + 120, list.length); i < end; i++) frag.append(iptvCard(list[i]));
    root.append(frag);
    if (i < list.length) requestAnimationFrame(step);
  };
  step();
}

const HEALTH_LABEL = { ok: 'Working', failing: 'Having trouble', dead: 'Dead', unknown: 'Not checked yet' };
function ago(t) {
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
}
function healthText(h) {
  const parts = [HEALTH_LABEL[h.status] || h.status];
  if (h.checkedAt) parts.push(`checked ${ago(h.checkedAt)}`);
  if (h.error && h.status !== 'ok') parts.push(h.error);
  if (h.status !== 'ok' && h.okAt) parts.push(`last worked ${ago(h.okAt)}`);
  if (h.total > 1) parts.push(`${h.working} of ${h.total} addresses working${h.from ? `, best from ${h.from}` : ''}`);
  return parts.join(' · ');
}
function iptvCard(c) {
  const card = channelCard(c);
  const extra = [c.country, ...(c.notes || [])].filter(Boolean).join(' · ');
  if (extra) card.querySelector('.sub').textContent = `${c.category} · ${extra}`;
  if (c.health) {
    card.querySelector('.art').append(el('span', { class: `health-dot ${c.health.status}`, title: healthText(c.health) }));
    if (c.health.status === 'dead') card.classList.add('dead');
  }
  if (c.sources && c.sources.length > 1) card.querySelector('.srcline').textContent = c.sources.join(' + ');
  if (!c.webUrl) card.querySelector('.actions .secondary')?.remove();
  return card;
}

let iptvSearchTimer;
$('#iptvQuery').addEventListener('input', e => {
  clearTimeout(iptvSearchTimer);
  iptvSearchTimer = setTimeout(() => { iptv.query = e.target.value; renderIptv(); }, 150);
});
$('#iptvRefresh').addEventListener('click', () => loadIptv(true));

// iptv-org channel picker.
const orgPick = { countries: new Set(), categories: new Set(), languages: new Set(), options: null };
function renderOrgList(kind) {
  const box = $(`#orgList-${kind}`);
  const q = (document.querySelector(`.org-filter[data-list="${kind}"]`).value || '').toLowerCase();
  let all = orgPick.options[kind] || [];
  // "Adult (NSFW)" is only offered while adult channels are allowed.
  if (kind === 'categories' && orgPick.options.adultCategory && $('#orgNsfw').checked) all = [orgPick.options.adultCategory, ...all];
  const items = all.filter(x => !q || x.name.toLowerCase().includes(q) || x.id.toLowerCase() === q);
  // Picked ones first, so they're easy to see and untick.
  items.sort((a, b) => orgPick[kind].has(b.id) - orgPick[kind].has(a.id));
  box.replaceChildren(...items.map(x => {
    const on = orgPick[kind].has(x.id);
    return el('label', { class: on ? 'picked' : '' },
      el('input', { type: 'checkbox', checked: on, onchange: e => {
        if (e.target.checked) orgPick[kind].add(x.id); else orgPick[kind].delete(x.id);
        e.target.parentElement.classList.toggle('picked', e.target.checked);
        $(`#orgCountN-${kind}`).textContent = orgPick[kind].size ? `${orgPick[kind].size} chosen` : '';
      } }),
      el('span', { title: x.name }, x.name), el('small', {}, String(x.count)));
  }));
  $(`#orgCountN-${kind}`).textContent = orgPick[kind].size ? `${orgPick[kind].size} chosen` : '';
}

// "Select all" ticks everything listed (only what matches the filter, if one
// is typed); "Clear" unticks the whole column.
function orgVisible(kind) {
  const q = (document.querySelector(`.org-filter[data-list="${kind}"]`).value || '').toLowerCase();
  let all = orgPick.options[kind] || [];
  if (kind === 'categories' && orgPick.options.adultCategory && $('#orgNsfw').checked) all = [orgPick.options.adultCategory, ...all];
  return all.filter(x => !q || x.name.toLowerCase().includes(q) || x.id.toLowerCase() === q);
}
document.querySelectorAll('[data-all]').forEach(b => b.addEventListener('click', () => {
  const kind = b.dataset.all;
  if (!orgPick.options) return;
  orgVisible(kind).forEach(x => orgPick[kind].add(x.id));
  renderOrgList(kind);
}));
document.querySelectorAll('[data-none]').forEach(b => b.addEventListener('click', () => {
  const kind = b.dataset.none;
  orgPick[kind].clear();
  if (orgPick.options) renderOrgList(kind);
}));

async function openOrgDialog() {
  const dlgOrg = $('#orgDialog');
  $('#orgMsg').className = 'progress';
  $('#orgMsg').textContent = 'Loading iptv-org lists…';
  ['countries', 'categories', 'languages'].forEach(k => { $(`#orgList-${k}`).replaceChildren(); });
  document.querySelectorAll('.org-filter').forEach(i => { i.value = ''; });
  dlgOrg.showModal();
  const res = await api.iptvOrgOptions(false);
  if (!res.ok) { $('#orgMsg').className = 'progress bad'; $('#orgMsg').textContent = `Couldn't load iptv-org's lists: ${res.error}`; return; }
  orgPick.options = res;
  for (const k of ['countries', 'categories', 'languages']) { orgPick[k] = new Set(res.filters[k] || []); renderOrgList(k); }
  $('#orgNsfw').checked = !!res.filters.nsfw;
  renderOrgList('categories');
  $('#orgEpg').value = res.filters.epgUrl || '';
  $('#orgUpdated').textContent = `${res.channelCount} channels with streams, ${res.blockedCount} blocked channels left out. List from ${new Date(res.updated).toLocaleString()}.`;
  $('#orgMsg').textContent = '';
}
document.querySelectorAll('.org-filter').forEach(i => i.addEventListener('input', () => orgPick.options && renderOrgList(i.dataset.list)));
$('#orgNsfw').addEventListener('change', e => {
  if (!orgPick.options) return;
  if (!e.target.checked && orgPick.options.adultCategory) orgPick.categories.delete(orgPick.options.adultCategory.id);
  renderOrgList('categories');
});
$('#orgCancel').addEventListener('click', () => $('#orgDialog').close());
$('#orgClear').addEventListener('click', () => {
  if (!orgPick.options) return;
  for (const k of ['countries', 'categories', 'languages']) { orgPick[k].clear(); renderOrgList(k); }
});
$('#orgForm').addEventListener('submit', async e => {
  e.preventDefault();
  if (!orgPick.options) return;
  const res = await api.iptvSetOrg({
    countries: [...orgPick.countries], categories: [...orgPick.categories], languages: [...orgPick.languages],
    nsfw: $('#orgNsfw').checked, epgUrl: $('#orgEpg').value.trim(), enabled: true,
  });
  if (!res.ok) { $('#orgMsg').className = 'progress bad'; $('#orgMsg').textContent = res.error; return; }
  $('#orgDialog').close();
  loadIptv(false);
});
$('#iptvChooseFirst').addEventListener('click', openOrgDialog);

// Add or edit a playlist.
let plEditing = null;
const plGroups = { list: [], picked: new Set() };
function renderPlGroups() {
  const q = $('#plGroupsFilter').value.trim().toLowerCase();
  const items = plGroups.list.filter(g => !q || g.name.toLowerCase().includes(q))
    .sort((a, b) => plGroups.picked.has(b.name) - plGroups.picked.has(a.name));
  $('#plGroups').replaceChildren(...items.map(g => el('label', { class: plGroups.picked.has(g.name) ? 'picked' : '' },
    el('input', { type: 'checkbox', checked: plGroups.picked.has(g.name), onchange: e => {
      if (e.target.checked) plGroups.picked.add(g.name); else plGroups.picked.delete(g.name);
      e.target.parentElement.classList.toggle('picked', e.target.checked);
      $('#plGroupsN').textContent = plGroups.picked.size ? `${plGroups.picked.size} chosen` : 'all shown';
    } }),
    el('span', { title: g.name }, g.name), el('small', {}, String(g.count)))));
  $('#plGroupsN').textContent = plGroups.picked.size ? `${plGroups.picked.size} chosen` : 'all shown';
}
$('#plGroupsFilter').addEventListener('input', renderPlGroups);
$('#plGroupsAll').addEventListener('click', () => {
  const q = $('#plGroupsFilter').value.trim().toLowerCase();
  plGroups.list.filter(g => !q || g.name.toLowerCase().includes(q)).forEach(g => plGroups.picked.add(g.name));
  renderPlGroups();
});
$('#plGroupsNone').addEventListener('click', () => { plGroups.picked.clear(); renderPlGroups(); });

async function openPlaylistDialog(existing = null) {
  plEditing = existing;
  const builtin = !!(existing && existing.builtin);
  $('#plTitle').textContent = existing ? `${existing.name} settings` : 'Add a playlist';
  $('#plSourceFields').style.display = existing ? 'none' : '';
  $('#plNameField').style.display = builtin ? 'none' : '';
  $('#plEpgField').style.display = builtin ? 'none' : '';
  $('#plEditUrlField').style.display = existing && !builtin && existing.url ? '' : 'none';
  $('#plEditUrl').value = existing && existing.url ? existing.url : '';
  $('#plAbout').style.display = builtin && existing.about ? '' : 'none';
  $('#plAbout').textContent = builtin ? existing.about || '' : '';
  $('#plRemove').style.display = existing && !builtin ? '' : 'none';
  $('#plSave').textContent = existing ? 'Save' : 'Add';
  $('#plName').value = existing ? existing.name : '';
  $('#plUrl').value = '';
  $('#plEpg').value = existing ? existing.epgUrl || '' : '';
  $('#plMsg').className = 'progress';
  $('#plMsg').textContent = '';
  $('#plGroupsBox').style.display = existing ? '' : 'none';
  $('#plGroupsFilter').value = '';
  plGroups.list = [];
  plGroups.picked = new Set();
  $('#plGroups').replaceChildren();
  $('#plDialog').showModal();
  if (existing) {
    $('#plGroupsN').textContent = 'loading…';
    const res = await api.iptvPlaylistGroups(existing.id);
    if (plEditing !== existing) return;
    if (!res.ok) { $('#plGroupsN').textContent = res.error; return; }
    plGroups.list = res.groups;
    plGroups.picked = new Set((res.playlist.groups || []).filter(g => res.groups.some(x => x.name === g)));
    renderPlGroups();
  }
}
$('#plRemove').addEventListener('click', async () => {
  if (!plEditing) return;
  const res = await api.iptvRemovePlaylist(plEditing.id);
  if (res && res.ok === false) { $('#plMsg').className = 'progress bad'; $('#plMsg').textContent = res.error; return; }
  toast(`Removed ${plEditing.name}`);
  $('#plDialog').close();
  loadIptv(false);
});
$('#iptvAddPlaylist').addEventListener('click', () => openPlaylistDialog());
$('#plCancel').addEventListener('click', () => $('#plDialog').close());
async function finishPlaylist(res) {
  if (res.canceled) { $('#plMsg').textContent = ''; return; }
  if (!res.ok) { $('#plMsg').className = 'progress bad'; $('#plMsg').textContent = res.error; return; }
  $('#plDialog').close();
  if (res.playlist && res.count != null) toast(`Added ${res.playlist.name}: ${res.count} channel${res.count === 1 ? '' : 's'}`);
  await loadIptv(false);
}
$('#plForm').addEventListener('submit', async e => {
  e.preventDefault();
  const name = $('#plName').value.trim(), epgUrl = $('#plEpg').value.trim();
  if (plEditing) {
    const patch = { groups: [...plGroups.picked] };
    if (!plEditing.builtin) Object.assign(patch, { name, epgUrl, url: plEditing.url ? $('#plEditUrl').value.trim() : undefined });
    return finishPlaylist(await api.iptvUpdatePlaylist(plEditing.id, patch));
  }
  const url = $('#plUrl').value.trim();
  if (!url) { $('#plMsg').className = 'progress bad'; $('#plMsg').textContent = 'Paste a playlist address, or choose a file.'; return; }
  $('#plMsg').className = 'progress';
  $('#plMsg').textContent = 'Downloading the playlist…';
  finishPlaylist(await api.iptvAddPlaylist({ name, url, epgUrl }));
});
$('#plFile').addEventListener('click', async () => {
  $('#plMsg').className = 'progress';
  $('#plMsg').textContent = 'Choose a file…';
  finishPlaylist(await api.iptvAddPlaylistFile({ name: $('#plName').value.trim(), epgUrl: $('#plEpg').value.trim() }));
});

// Export one merged M3U (and guide) for other players.
const exportable = c => !(c.health && c.health.status === 'dead');
function exportKeys(which) {
  const list = which === 'shown' ? iptv.visible || [] : iptv.channels;
  return list.filter(c => exportable(c) && (which !== 'favorites' || (c.aliases || [c.key]).some(k => state.favorites.has(k)))).map(c => c.key);
}
$('#iptvExport').addEventListener('click', () => {
  if (!iptv.loaded) return;
  $('#exportNAll').textContent = `(${exportKeys('all').length})`;
  $('#exportNShown').textContent = `(${exportKeys('shown').length})`;
  $('#exportNFav').textContent = `(${exportKeys('favorites').length})`;
  $('#exportMsg').className = 'progress';
  $('#exportMsg').textContent = '';
  $('#exportDialog').showModal();
});
$('#exportCancel').addEventListener('click', () => $('#exportDialog').close());
$('#exportForm').addEventListener('submit', async e => {
  e.preventDefault();
  const which = (document.querySelector('input[name=exportWhich]:checked') || {}).value || 'all';
  const keys = exportKeys(which);
  if (!keys.length) { $('#exportMsg').className = 'progress bad'; $('#exportMsg').textContent = 'No channels to export with that choice.'; return; }
  $('#exportMsg').className = 'progress';
  $('#exportMsg').textContent = 'Choose where to save…';
  const res = await api.iptvExport({ keys, backups: $('#exportBackups').checked, guide: $('#exportGuide').checked });
  if (res.canceled) { $('#exportMsg').textContent = ''; return; }
  if (!res.ok) { $('#exportMsg').className = 'progress bad'; $('#exportMsg').textContent = res.error; return; }
  $('#exportDialog').close();
  toast(`Saved ${res.count} channel${res.count === 1 ? '' : 's'}${res.backups ? ` (+${res.backups} backups)` : ''}${res.guideFile ? `, guide with ${res.programs} programs` : ''}.`);
});

// Stream health panel.
function renderHealth(progress) {
  const h = iptv.health;
  if (!h) return;
  $('#healthAuto').checked = h.auto;
  $('#healthInterval').value = String(h.interval || 6);
  $('#healthInterval').disabled = !h.auto;
  $('#healthShowDead').checked = h.showDead;
  $('#healthMerge').checked = h.merge;
  const bits = [`${h.working} working`, `${h.failing} having trouble`, `${h.dead} dead`];
  if (h.unknown) bits.push(`${h.unknown} not checked yet`);
  $('#healthSummary').textContent = bits.join(' · ') + (h.merged ? `. ${h.merged} duplicate${h.merged === 1 ? '' : 's'} merged.` : '.');
  const p = progress || h.progress;
  $('#healthProgress').textContent = p && p.running
    ? `Checking streams: ${p.done} of ${p.total}…`
    : p && p.lastRun ? `Last check ${ago(p.lastRun)}${p.total ? ` (${p.ok || 0} worked, ${p.failed || 0} failed)` : ''}.` : '';
  $('#healthCheck').disabled = !!(p && p.running);
}
api.onIptvHealth(p => {
  if (iptv.health) iptv.health.progress = p;
  renderHealth(p);
  if (!p.running && p.total) loadIptv(false); // show the new results
});
const setHealth = async patch => { await api.iptvSetHealth(patch); loadIptv(false); };
$('#healthAuto').addEventListener('change', e => setHealth({ auto: e.target.checked }));
$('#healthInterval').addEventListener('change', e => setHealth({ interval: Number(e.target.value) }));
$('#healthShowDead').addEventListener('change', e => setHealth({ showDead: e.target.checked }));
$('#healthMerge').addEventListener('change', e => setHealth({ merge: e.target.checked }));
$('#healthCheck').addEventListener('click', async () => {
  $('#healthCheck').disabled = true;
  $('#healthProgress').textContent = 'Starting…';
  await api.iptvCheckHealth(false);
});

/* ---------- Updates ----------
   Follows published releases. The installed app downloads a new version in
   the background, then this button restarts into it. The portable app links
   to the release page instead. */
function renderUpdate(st) {
  const b = $('#updateBtn');
  if (!st) return;
  let text = '', title = '', show = true, busy = false;
  if (st.state === 'available') { text = `⬆ Update to ${st.version}`; title = 'A new version is out. Opens the download page (the portable app can\'t update itself).'; }
  else if (st.state === 'downloading') { text = `⬇ Downloading update${st.percent ? ` ${st.percent}%` : '…'}`; title = `Version ${st.version || ''} is downloading in the background.`; busy = true; }
  else if (st.state === 'ready') { text = `⟳ Restart to update to ${st.version}`; title = 'The new version is downloaded. Restart now to install it (or it installs when you close the app).'; }
  else show = false;
  b.style.display = show ? '' : 'none';
  b.textContent = text;
  b.title = title;
  b.disabled = busy;
  b.classList.toggle('ready', st.state === 'ready' || st.state === 'available');
}
$('#updateBtn').addEventListener('click', async () => {
  const st = await api.updateStatus();
  if (st.state === 'ready') { toast('Restarting to install the update…'); api.installUpdate(); }
  else if (st.state === 'available') api.installUpdate();
});
api.onUpdateStatus(st => {
  renderUpdate(st);
  if (st.state === 'ready') toast(`Version ${st.version} is ready. Press "Restart to update" at the top.`);
});
api.updateStatus().then(renderUpdate).catch(() => {});

updateWatchUi();
renderSites();
loadCatalog(false);
loadIptv(false); // quietly, so saved IPTV tiles come back

/* ---------- Ad blocker ---------- */
let adblock = null;
const AD_SERVICE_HOSTS = { plex: ['plex.tv', 'plex.direct', 'plex.com'], tubi: ['tubitv.com', 'tubi.tv', 'tubi.video'] };
function adServiceFor(url) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch (_) {}
  for (const [id, hosts] of Object.entries(AD_SERVICE_HOSTS)) if (hosts.some(h => host === h || host.endsWith('.' + h))) return id;
  return 'sites';
}
// The service whose ad blocking applies to this page, if it is on.
function adblockActiveFor(url) {
  if (!adblock || !adblock.enabled || !adblock.ready || !url) return null;
  const id = adServiceFor(url);
  if (!adblock.services[id]) return null;
  const s = adblock.serviceList.find(x => x.id === id);
  return { id, name: id === 'sites' ? 'web pages' : (s ? s.name : id) };
}
function ago(t) {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} hour${h === 1 ? '' : 's'} ago` : `${Math.round(h / 24)} days ago`;
}
function renderAdblock() {
  const st = adblock;
  if (!st) return;
  const btn = $('#adblockBtn');
  btn.classList.toggle('off', !st.enabled);
  btn.title = st.enabled ? `Ad blocker is on${st.blocked.total ? ` (${st.blocked.total.toLocaleString()} blocked this session)` : ''}` : 'Ad blocker is off';
  $('#adEnabled').checked = st.enabled;
  const box = $('#adServices');
  box.classList.toggle('off', !st.enabled);
  box.replaceChildren(...st.serviceList.map(s => el('label', { class: 'check' },
    el('input', { type: 'checkbox', 'data-svc': s.id, checked: st.services[s.id], disabled: !st.enabled,
      onchange: e => setAdblock({ services: { [s.id]: e.target.checked } }) }),
    el('span', {}, s.name, st.blocked[s.id] ? el('small', { class: 'muted' }, `  ${st.blocked[s.id].toLocaleString()} blocked`) : null))));
  let info;
  if (st.updating) info = st.ready ? 'Updating the filter lists…' : 'Downloading the filter lists…';
  else if (st.error) info = st.error;
  else if (st.ready) info = `Filter lists updated ${ago(st.updated)}. They refresh once a day.`;
  else info = st.enabled ? 'The filter lists haven\'t been downloaded yet.' : '';
  if (st.ready && st.blocked.total) info += ` Blocked this session: ${st.blocked.total.toLocaleString()}.`;
  $('#adInfo').textContent = info;
  $('#adUpdate').disabled = st.updating;
}
async function setAdblock(patch) {
  const before = adblock;
  adblock = await api.adblockSet(patch);
  renderAdblock();
  // Reload open web-page tiles whose blocking changed, so it applies now.
  for (const w of state.watching) {
    if (!w.webview || !w.pageUrl) continue;
    const id = adServiceFor(w.pageUrl);
    const was = before && before.enabled && before.services[id];
    const now = adblock.enabled && adblock.services[id];
    if (!!was !== !!now) { try { w.webview.reload(); } catch (_) {} }
  }
}
$('#adblockBtn').addEventListener('click', async () => {
  try { adblock = await api.adblockStatus(); } catch (_) {}
  renderAdblock();
  $('#adDialog').showModal();
});
$('#adEnabled').addEventListener('change', e => setAdblock({ enabled: e.target.checked }));
$('#adUpdate').addEventListener('click', () => { api.adblockUpdate(); });
api.onAdblockStatus(st => { adblock = st; renderAdblock(); });
api.adblockStatus().then(st => { adblock = st; renderAdblock(); }).catch(() => {});
