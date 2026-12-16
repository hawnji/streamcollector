/* global api, Hls, $, el, foundVideos, state, MAX_TILES, addTile, toast */
'use strict';

function qualityOptions(heights, selected) {
  return [0, ...heights].map(h => el('option', { value: String(h), selected: h === selected }, h ? h + 'p' : 'Auto'));
}

function applyQuality(hls, height) {
  const index = height ? hls.levels.findIndex(l => l.height === height) : -1;
  hls.capLevelToPlayerSize = index < 0;
  if (index >= 0 || !hls.autoLevelEnabled) hls.currentLevel = index;
}

function finderAddress(value) {
  const text = value.trim();
  if (!text) return null;
  const host = /^(?:localhost|\[[0-9a-f:]+\]|[^\s/:?#@]+\.[^\s/:?#@]+)(?::\d+)?(?:[/?#]|$)/i;
  try {
    if (host.test(text)) return new URL('https://' + text);
    if (/^https?:\/\//i.test(text)) {
      const u = new URL(text);
      return u.username || u.password ? null : u;
    }
    if (/^[a-z][\w+.-]*:/i.test(text) || /^(?:\/\/|[^\s]+@[^\s]+$)/.test(text)) return null;
    const url = new URL('https://html.duckduckgo.com/html/');
    url.searchParams.set('q', text);
    return url;
  } catch (_) { return null; }
}

function openVideoFinder(url) {
  $('#finder').showModal();
  $('#finderUrl').focus();
  if (url) {
    $('#finderUrl').value = url;
    $('#finderForm').requestSubmit();
  }
}

(() => {
  const dialog = $('#finder'), page = $('#finderPage'), input = $('#finderUrl');
  const video = $('#finderPreview video'), status = $('#finderStatus');
  const chosen = new Set(), quality = new Map();
  let generation = 0, partition, browser, preview, previewHls, source, items = [];
  let ready = false, playingPage = null;
  const star = $('#finderStar'), back = $('#finderBack'), forward = $('#finderForward');
  const reload = $('#finderReload'), bar = $('#finderBookmarks');
  const rescan = $('#finderRescan');
  let rescanning = false;
  const bookmarks = new Map();
  try {
    for (const [url, name] of JSON.parse(localStorage.getItem('finderBookmarks') || '[]')) {
      if (typeof url === 'string' && finderAddress(url)?.href === url && typeof name === 'string') bookmarks.set(url, name);
    }
  } catch (_) { /* Storage may be unavailable. */ }

  function navigation() {
    rescan.disabled = !ready || rescanning;
    $('#finderPageTile').hidden = !ready || !source;
    $('#finderPageTile').disabled = !remaining() || existing(source);
    back.disabled = !ready || !browser.canGoBack();
    forward.disabled = !ready || !browser.canGoForward();
    reload.disabled = !source;
    star.disabled = !source;
    const saved = bookmarks.has(source);
    star.textContent = saved ? '★' : '☆';
    star.title = saved ? 'Remove bookmark' : 'Bookmark this page';
    star.setAttribute('aria-label', star.title);
    star.setAttribute('aria-pressed', String(saved));
  }

  function drawBookmarks() {
    bar.replaceChildren('Bookmarks');
    if (!bookmarks.size) bar.append(el('small', {}, 'Use ☆ to save a page on this device.'));
    for (const [url, name] of bookmarks) {
      bar.append(el('span', {},
        el('button', { class: 'ghost', title: url, onclick: () => go(url) }, name),
        el('button', { class: 'icon-btn', title: 'Remove ' + name, 'aria-label': 'Remove ' + name,
          onclick: () => toggleBookmark(url) }, '✕')));
    }
    navigation();
  }

  function toggleBookmark(url) {
    if (!url) return;
    if (bookmarks.has(url)) bookmarks.delete(url);
    else {
      const name = ready ? browser.getTitle().trim().slice(0, 100) : '';
      bookmarks.set(url, name || new URL(url).hostname);
    }
    try { localStorage.setItem('finderBookmarks', JSON.stringify([...bookmarks])); }
    catch (_) { status.textContent = 'Bookmark changes could not be saved to this device.'; }
    drawBookmarks();
    if (bookmarks.has(url)) bar.scrollLeft = bar.scrollWidth;
  }
  star.onclick = () => toggleBookmark(source);
  back.onclick = () => { endPreview(); browser.goBack(); };
  forward.onclick = () => { endPreview(); browser.goForward(); };
  reload.onclick = () => { endPreview(); if (ready) browser.reload(); else go(source); };
  rescan.onclick = async () => {
    if (!ready || rescanning) return;
    const id = partition, before = new Set(items.map(i => i.url));
    rescanning = rescan.disabled = true;
    status.textContent = 'Checking the page and embedded players…';
    let result = 'unavailable';
    try { result = await api.finderRescan(id); } catch (_) { /* page closed */ }
    if (partition !== id) return;
    rescanning = false;
    navigation();
    const added = items.filter(i => !before.has(i.url)).length;
    const note = result === 'partial' ? 'Some frames didn’t respond. ' : '';
    if (added) status.textContent = note + 'Found ' + added + (added === 1 ? ' new video.' : ' new videos.');
    else if (result === 'closed' || result === 'detached') {
      status.textContent = 'Scanner disconnected. Reopen Video Finder to reconnect, or use “Add page as tile”.';
    } else if (result === 'unavailable') {
      status.textContent = 'The page didn’t respond to the scan. You can still use “Add page as tile”.';
    } else if (playingPage === source) {
      status.textContent = note + 'No new direct links. Use the site’s player in Multiview with “Add page as tile”.';
    } else status.textContent = note + 'No new links yet. Press Play and rescan, or use “Add page as tile”.';
  };
  input.onfocus = () => input.select();
  const remaining = () => MAX_TILES - state.watching.length;
  const existing = url => [...foundVideos.values()].some(c => c.media.url === url);
  const available = i => !existing(i.url) && !i.blocked && i.kind !== 'Checking…';
  const title = i => i.label || new URL(i.url).pathname.split('/').pop() || new URL(i.url).hostname;

  function endPreview() {
    preview = null;
    previewHls?.destroy();
    previewHls = null;
    video.onerror = null;
    video.removeAttribute('src');
    video.load();
    $('#finderPreview').hidden = true;
  }

  function play(item) {
    endPreview();
    preview = item;
    $('#finderPreview').hidden = false;
    video.muted = true;
    const failed = () => {
      if (preview !== item) return;
      endPreview();
      status.textContent = 'Preview failed. The video may require the original player.';
    };
    video.onerror = failed;
    if (item.type === 'hls' && window.Hls && Hls.isSupported()) {
      const hls = previewHls = new Hls({ maxBufferLength: 10 });
      hls.on(Hls.Events.ERROR, (_, data) => { if (data.fatal) failed(); });
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (previewHls !== hls) return;
        applyQuality(hls, quality.get(item.url));
        video.play().catch(() => {});
      });
      hls.loadSource(item.url);
      hls.attachMedia(video);
    } else {
      video.src = item.url;
      video.play().catch(() => {});
    }
  }

  function controls() {
    const count = chosen.size, free = remaining();
    const all = $('#finderAll'), add = $('#finderAdd');
    const total = items.filter(available).length;
    all.disabled = !free || !total;
    all.textContent = count && count === Math.min(total, free) ? 'Deselect all' :
      total > free ? 'Select first ' + free : 'Select all';
    add.disabled = !count || count > free || items.some(i => chosen.has(i.url) && !available(i));
    add.textContent = !free ? 'Multiview full' : count ? 'Add ' + count + ' to Multiview' : 'Add to Multiview';
  }

  function render() {
    for (const url of chosen) if (!items.some(i => i.url === url && !i.blocked && !existing(url))) chosen.delete(url);
    $('#finderCount').textContent = items.length + (items.length === 1 ? ' video' : ' videos');
    const rows = items.map((item, index) => {
      const url = item.url, ok = available(item);
      const check = el('input', { type: 'checkbox', checked: chosen.has(url), disabled: !ok,
        onchange: () => {
          if (check.checked && chosen.size >= remaining()) { check.checked = false; status.textContent = 'No more free tiles.'; return; }
          if (check.checked) chosen.add(url); else chosen.delete(url);
          controls();
        } });
      const select = item.heights.length ? el('select', { class: 'finder-quality', 'aria-label': 'Video quality',
        onchange: e => {
          quality.set(url, Number(e.target.value));
          if (preview?.url === url && previewHls) applyQuality(previewHls, quality.get(url));
        } }, qualityOptions(item.heights, quality.get(url) || 0)) : null;
      const kind = existing(url) ? 'Already added' : item.blocked ? 'DRM protected' : item.kind;
      return el('div', { class: 'finder-item' },
        el('label', {}, check, el('b', { title: title(item) }, (index + 1) + '. ' + title(item))),
        el('small', {}, [item.format, kind, new URL(url).hostname].join(' · ')),
        el('div', { class: 'finder-actions' }, select, el('button', { class: 'ghost small',
          disabled: !ok, onclick: () => play(item) }, '▷ Preview')));
    });
    if (playingPage && playingPage === source && !items.some(i => i.page === source && !i.blocked)) {
      if (!items.length) $('#finderCount').textContent = '1 web player';
      rows.unshift(el('div', { class: 'finder-item' },
        el('b', {}, browser.getTitle() || new URL(source).hostname),
        el('small', {}, 'Site player · ' + new URL(source).hostname),
        el('p', {}, 'No direct video link detected. “Add page as tile” reopens this player in Multiview. You may need to press Play again.')));
    }
    $('#finderList').replaceChildren(...rows);
    controls();
  }

  function reset() {
    generation++;
    endPreview();
    browser = null;
    playingPage = null;
    ready = false;
    rescanning = false;
    source = null;
    navigation();
    page.replaceChildren(el('p', {}, 'Search the web, enter an address or open a bookmark. Press Play on a page to find its videos.'));
    if (partition) api.finderStop(partition);
    partition = null;
    items = [];
    chosen.clear();
    quality.clear();
    status.textContent = 'Videos added here last until you remove them or quit the app.';
    render();
  }

  api.onFinderItems((id, results) => {
    if (id !== partition) return;
    const origins = new Map(items.map(i => [i.url, i.page]));
    items = results.map(i => ({ ...i, page: origins.get(i.url) || source }));
    render();
  });
  $('#finderForm').onsubmit = e => {
    e.preventDefault();
    return go(input.value);
  };
  async function go(value) {
    const url = finderAddress(value);
    if (!url) {
      status.textContent = 'Use an HTTP or HTTPS address without embedded credentials.';
      return;
    }
    input.value = url.href;
    if (ready && !/\.(m3u8|mp4|webm)$/i.test(url.pathname)) {
      endPreview();
      status.textContent = 'Opening…';
      const view = browser;
      try { await view.loadURL(url.href); }
      catch (_) { if (browser === view) status.textContent = 'Could not open that page.'; }
      return;
    }
    reset();
    const current = generation;
    source = url.href;
    status.textContent = 'Opening…';
    let result;
    try { result = await api.finderStart(source); }
    catch (_) { if (current === generation) status.textContent = 'Could not start the scan.'; return; }
    if (current !== generation) { api.finderStop(result.partition); return; }
    partition = result.partition;
    if (result.direct) {
      navigation();
      api.finderAdd(partition, [{ url: source }]);
      page.replaceChildren(el('p', {}, 'Direct video link. Choose Preview to check playback.'));
      status.textContent = 'Select the video to add it to Multiview.';
      return;
    }
    const view = browser = el('webview', { partition, src: source });
    function navigated(e) {
      if (browser !== view || e.isMainFrame === false || !/^https?:/.test(e.url)) return;
      input.value = e.url;
      source = finderAddress(e.url)?.href;
      if (playingPage !== source) { playingPage = null; render(); }
      navigation();
    }
    view.addEventListener('did-navigate', navigated);
    view.addEventListener('did-navigate-in-page', navigated);
    view.addEventListener('media-started-playing', () => {
      if (browser !== view || !source) return;
      playingPage = source;
      render();
      if (!items.length) status.textContent = 'Playback detected. If no direct video appears, use “Add page as tile” to reopen the site in Multiview.';
    });
    view.addEventListener('did-fail-load', e => {
      if (browser === view && e.isMainFrame && e.errorCode !== -3) status.textContent = 'Page failed to load. Check the URL or try a direct video link.';
    });
    view.addEventListener('dom-ready', () => {
      if (browser !== view) return;
      ready = true;
      navigated({ url: view.getURL() });
      status.textContent = 'Listening for videos. Press Play on the page to detect more.';
    });
    page.replaceChildren(view);
  }

  $('#finderPageTile').onclick = () => {
    if (!ready || !source || existing(source) || !remaining()) return;
    const key = 'finder:' + crypto.randomUUID();
    foundVideos.set(key, {
      name: browser.getTitle() || new URL(source).hostname, sourceName: 'Web player', webUrl: source,
      media: { type: 'page', url: source, focus: false },
    });
    addTile(key, { quiet: true });
    dialog.close();
    toast('Page added. Press Play in the tile if needed.');
  };

  $('#finderAll').onclick = () => {
    const options = items.filter(available).slice(0, remaining());
    const clear = chosen.size === options.length;
    chosen.clear();
    if (!clear) for (const i of options) chosen.add(i.url);
    render();
  };
  $('#finderAdd').onclick = () => {
    if ($('#finderAdd').disabled) return;
    let count = 0;
    for (const i of items) {
      if (!remaining() || !chosen.has(i.url) || !available(i)) continue;
      const key = 'finder:' + crypto.randomUUID();
      foundVideos.set(key, { name: title(i), sourceName: new URL(i.url).hostname, webUrl: i.page,
        media: { type: i.type, url: i.url, height: quality.get(i.url) || 0 } });
      addTile(key, { quiet: true });
      count++;
    }
    dialog.close();
    if (Number(state.layout) < state.watching.length) {
      toast('Videos added. Choose Auto layout to see all tiles.');
    } else toast('Added ' + count + (count === 1 ? ' video' : ' videos') + ' to Multiview');
  };
  $('#openFinder').onclick = () => openVideoFinder();
  $('#finderClose').onclick = () => dialog.close();
  $('#endPreview').onclick = endPreview;
  dialog.onclose = () => { input.value = ''; reset(); };
  drawBookmarks();
  reset();
})();
