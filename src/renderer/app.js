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
  // Hand the sound to a tile that is actually playing.
  if (!w.muted && !anyAudible(w)) {
    const other = state.watching.find(x => x !== w && x.ready);
    if (other) setAudio(other.key);
  }
  destroyPlayer(w);
  overlay(w, [
    el('div', {}, el('b', {}, c ? c.name : 'Channel')),
    el('div', { class: 'msg' }, `${reason || 'This stream could not play in the app.'}${c && c.webUrl ? " You can still try the service's own website." : ''}`),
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
  if (res.type === 'page') return startPage(w, res.url, gen, res.focus !== false);
  w.alts = res.alts || 0;
  if (res.type === 'file') return startFile(w, res.url, gen);
  if (res.type !== 'hls') return showFallback(w, res.reason);
  w.video.controls = !!(c && c.vod); // on-demand titles can be paused and seeked

  const video = w.video;
  const onPlaying = () => {
    overlay(w, null);
    w.ready = true;
    w.rescanned = false;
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
  background: #000 !important; object-fit: contain !important; transform: none !important; }`;

const focusScript = on => `(() => {
  const root = document.documentElement;
  if (!document.getElementById('sc-focus-style')) {
    const st = document.createElement('style'); st.id = 'sc-focus-style'; st.textContent = ${JSON.stringify(FOCUS_CSS)};
    root.appendChild(st);
  }
  const vids = [...document.querySelectorAll('video')];
  if (!${on}) { vids.forEach(v => v.classList.remove('sc-focus')); root.classList.remove('sc-focus-on'); return vids.some(v => !v.paused) ? 'playing' : 'none'; }
  let best = null, score = 0;
  for (const v of vids) {
    if (!v.classList.contains('sc-focus') && v.clientWidth * v.clientHeight === 0) continue;
    const s = (v.videoWidth || 1) * (v.videoHeight || 1) * (v.paused ? 0.1 : 1);
    if (s > score) { score = s; best = v; }
  }
  vids.forEach(v => { if (v !== best) v.classList.remove('sc-focus'); });
  if (!best) { root.classList.remove('sc-focus-on'); return 'none'; }
  best.classList.add('sc-focus'); root.classList.add('sc-focus-on');
  if (best.paused) best.play().catch(() => {});
  return best.paused ? 'paused' : 'playing';
})()`;

function destroyPage(w) {
  if (w.pageTimer) { clearInterval(w.pageTimer); w.pageTimer = null; }
  if (w.webview) { w.webview.remove(); w.webview = null; }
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
  w.pageFocus = focus;
  w.pageBtn.title = focus ? 'Show the whole page (to use its controls)' : 'Show only the video';
  w.video.style.display = 'none';
  w.pageBtn.style.display = '';
  w.el.insertBefore(wv, w.el.firstChild);

  const started = Date.now();
  const tick = async () => {
    if (w.webview !== wv || w.gen !== gen) return;
    let status = 'none';
    try { status = await wv.executeJavaScript(focusScript(w.pageFocus)); } catch (_) { return; }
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
   Movies and episodes from public catalogs. Internet Archive and Pluto TV
   play in the app, Plex plays in its own web player inside a tile, and Tubi
   titles open on tubitv.com (Tubi uses DRM). */
const vod = {
  providers: [], provider: null, collections: [], collection: null,
  mode: 'browse', query: '', page: 1, items: [], hasMore: false, loading: false,
  series: null, saved: null, token: 0,
};

async function initVod() {
  if (vod.providers.length) return;
  try { vod.providers = await api.vodProviders(); } catch (e) { $('#vodStatus').textContent = `Could not load: ${e.message}`; return; }
  const last = store.get('vodProvider', 'archive');
  selectVodProvider(vod.providers.some(p => p.id === last) ? last : vod.providers[0].id);
}

const vodProv = () => vod.providers.find(p => p.id === vod.provider) || {};

function renderVodSources() {
  $('#vodSources').replaceChildren(...vod.providers.map(p => el('li', {}, el('button', {
    class: `filter ${p.id === vod.provider ? 'active' : ''}`, onclick: () => selectVodProvider(p.id),
  }, el('span', {}, p.name)))));
  $('#vodNote').textContent = vodProv().note || '';
  $('#vodNote').style.display = vodProv().note ? '' : 'none';
}

async function selectVodProvider(id) {
  vod.provider = id;
  store.set('vodProvider', id);
  vod.collections = [];
  vod.series = null;
  vod.collection = null;
  showChannelButton();
  renderVodSources();
  renderVodCollections();
  $('#vodStatus').textContent = 'Loading collections…';
  $('#vodGrid').replaceChildren();
  try { vod.collections = await api.vodCollections(id); } catch (e) {
    if (vod.provider === id) $('#vodStatus').textContent = `Could not load ${vodProv().name}: ${e.message}`;
    return;
  }
  if (vod.provider !== id) return;
  renderVodCollections();
  const q = $('#vodQuery').value.trim();
  if (q) return vodSearch(q);
  if (vod.collections[0]) selectVodCollection(vod.collections[0].id);
  else $('#vodStatus').textContent = 'This source has no collections right now.';
}

function renderVodCollections() {
  const prov = vodProv();
  $('#vodCollections').replaceChildren(...vod.collections.map(c => el('li', { class: 'vod-coll' },
    el('button', {
      class: `filter ${vod.mode === 'browse' && c.id === vod.collection ? 'active' : ''}`,
      onclick: () => { $('#vodQuery').value = ''; selectVodCollection(c.id); },
    }, el('span', {}, c.name)),
    prov.canPlayCollectionAsChannel ? el('button', {
      class: 'icon-btn', title: `Play ${c.name} back to back as a channel in Multiview`,
      onclick: () => addCollectionChannel(c),
    }, '📺') : null)));
}

function selectVodCollection(id) {
  vod.mode = 'browse';
  vod.collection = id;
  vod.series = null;
  renderVodCollections();
  loadVodList(true);
}

function vodSearch(q) {
  vod.mode = 'search';
  vod.query = q;
  vod.series = null;
  renderVodCollections();
  loadVodList(true);
}

async function loadVodList(reset) {
  const token = ++vod.token;
  if (reset) { vod.page = 1; vod.items = []; $('#vodGrid').replaceChildren(); }
  else vod.page++;
  vod.loading = true;
  $('#vodBack').style.display = 'none';
  $('#vodMore').style.display = 'none';
  showChannelButton();
  const prov = vodProv();
  const coll = vod.collections.find(c => c.id === vod.collection);
  $('#vodStatus').textContent = vod.mode === 'search' ? `Searching ${prov.name} for "${vod.query}"…` : `Loading ${coll ? coll.name : ''}…`;
  let res;
  try {
    res = vod.mode === 'search'
      ? await api.vodSearch(vod.provider, vod.query, vod.page)
      : await api.vodBrowse(vod.provider, vod.collection, vod.page);
  } catch (e) {
    if (token === vod.token) $('#vodStatus').textContent = `Could not load from ${prov.name}: ${e.message}`;
    vod.loading = false;
    return;
  }
  if (token !== vod.token) return;
  vod.loading = false;
  const seen = new Set(vod.items.map(i => i.id));
  const fresh = (res.items || []).filter(i => !seen.has(i.id));
  vod.items.push(...fresh);
  vod.hasMore = !!res.hasMore && fresh.length > 0;
  const n = vod.items.length;
  $('#vodStatus').textContent = vod.mode === 'search'
    ? (n ? `${n} result${n === 1 ? '' : 's'} on ${prov.name} for "${vod.query}"` : `Nothing found on ${prov.name} for "${vod.query}".`)
    : `${n}${vod.hasMore ? '+' : ''} titles in ${coll ? coll.name : 'this collection'}`;
  const frag = document.createDocumentFragment();
  fresh.forEach(i => frag.append(vodCard(i)));
  $('#vodGrid').append(frag);
  $('#vodMore').style.display = vod.hasMore ? '' : 'none';
}

const vodKey = item => `vod:${item.source}:${item.id}`;

function vodCard(item) {
  const prov = vod.providers.find(p => p.id === item.source) || {};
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

function addCollectionChannel(c) {
  const key = `vodch:${vod.provider}:${c.id}`;
  if (!state.watching.some(w => w.key === key)) {
    state.vodItems.set(key, { key, name: `${c.name} channel`, sourceName: vodProv().name, webUrl: 'https://archive.org', playable: true, vodChannel: { source: vod.provider, collection: c.id } });
    addTile(key, { quiet: true });
    if (!state.watching.some(w => w.key === key)) { state.vodItems.delete(key); return; }
    toast(`${c.name} is playing back to back. Use ⏭ on the tile to skip.`);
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

function showChannelButton() {
  const on = vodProv().canPlayCollectionAsChannel && vod.mode === 'browse' && !vod.series && vod.collection;
  $('#vodChannel').style.display = on ? '' : 'none';
}
$('#vodChannel').addEventListener('click', () => {
  const c = vod.collections.find(x => x.id === vod.collection);
  if (c) addCollectionChannel(c);
});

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
  $('#vodMore').style.display = vod.hasMore ? '' : 'none';
  const coll = vod.collections.find(c => c.id === vod.collection);
  $('#vodStatus').textContent = vod.mode === 'search' ? `${vod.items.length} results for "${vod.query}"` : `${vod.items.length}${vod.hasMore ? '+' : ''} titles in ${coll ? coll.name : 'this collection'}`;
});
$('#vodMore').addEventListener('click', () => { if (!vod.loading) loadVodList(false); });
$('#vodSearchForm').addEventListener('submit', e => {
  e.preventDefault();
  const q = $('#vodQuery').value.trim();
  if (q) vodSearch(q); else if (vod.collection) selectVodCollection(vod.collection);
});
$('#vodQuery').addEventListener('search', () => { if (!$('#vodQuery').value && vod.mode === 'search' && vod.collection) selectVodCollection(vod.collection); });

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
    const { channels, sources } = await api.iptvLoad(force);
    iptv.channels = channels.sort((a, b) => a.sourceName.localeCompare(b.sourceName) || a.name.localeCompare(b.name));
    iptv.byKey = new Map(channels.map(c => [c.key, c]));
    iptv.sources = sources;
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
    const row = el('li', {}, box, el('span', { class: `dot ${dot}` }), el('span', { class: 'name', title: s.url || s.fileName || '' }, s.name),
      el('span', { class: 'meta' }, s.enabled ? String(s.count || 0) : 'off'));
    if (s.kind === 'org') row.append(el('button', { class: 'icon-btn', title: 'Choose countries, categories and languages', onclick: openOrgDialog }, '⚙'));
    else {
      row.append(el('button', { class: 'icon-btn', title: 'Edit name and guide', onclick: () => openPlaylistDialog(s) }, '✎'));
      row.append(el('button', { class: 'icon-btn', title: 'Remove this playlist', onclick: async () => {
        await api.iptvRemovePlaylist(s.id);
        toast(`Removed ${s.name}`);
        loadIptv(false);
      } }, '✕'));
    }
    const notes = [];
    let bad = false;
    if (!s.ok) { notes.push(s.error); bad = true; }
    if (s.kind === 'org' && s.enabled && s.ok) {
      if (s.needsFilter) notes.push('Pick channels with ⚙ to load some.');
      else if (s.capped) notes.push(`Showing the first ${s.count} of ${s.total}. Narrow your choices to see the rest.`);
      if (s.stale) notes.push(`Couldn't update, using the saved list (${s.stale}).`);
    }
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

function iptvCard(c) {
  const card = channelCard(c);
  const extra = [c.country, ...(c.notes || [])].filter(Boolean).join(' · ');
  if (extra) card.querySelector('.sub').textContent = `${c.category} · ${extra}`;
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
function openPlaylistDialog(existing = null) {
  plEditing = existing;
  $('#plTitle').textContent = existing ? `Edit ${existing.name}` : 'Add a playlist';
  $('#plSourceFields').style.display = existing ? 'none' : '';
  $('#plSave').textContent = existing ? 'Save' : 'Add';
  $('#plName').value = existing ? existing.name : '';
  $('#plUrl').value = '';
  $('#plEpg').value = existing ? existing.epgUrl || '' : '';
  $('#plMsg').className = 'progress';
  $('#plMsg').textContent = '';
  $('#plDialog').showModal();
}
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
  if (plEditing) return finishPlaylist(await api.iptvUpdatePlaylist(plEditing.id, { name, epgUrl }));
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
