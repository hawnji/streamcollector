// Loads a page in a hidden, muted, throw-away browser window and records the
// HLS playlists (.m3u8) the page's own player asks for.
const { BrowserWindow, session } = require('electron');

const M3U8 = /\.m3u8(\?|#|$)/i;
let counter = 0;

async function loadPage(url, { waitMs = 15000 } = {}) {
  const partition = `scan-${Date.now()}-${counter++}`; // in-memory, discarded afterwards
  const ses = session.fromPartition(partition, { cache: false });
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));

  const candidates = new Set();
  ses.webRequest.onBeforeRequest((d, cb) => { if (M3U8.test(d.url)) candidates.add(d.url); cb({}); });
  ses.webRequest.onHeadersReceived((d, cb) => {
    const ct = Object.entries(d.responseHeaders || {}).find(([k]) => k.toLowerCase() === 'content-type');
    if (ct && /mpegurl/i.test(String(ct[1]))) candidates.add(d.url);
    cb({});
  });

  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 720,
    webPreferences: {
      partition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  win.webContents.setAudioMuted(true);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' })); // no pop-ups
  win.webContents.on('will-prevent-unload', e => e.preventDefault());

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  try {
    await Promise.race([
      win.loadURL(url).catch(e => { if (!/ERR_ABORTED/.test(e.message)) throw e; }),
      sleep(20000),
    ]);

    // Nudge players that wait for a click: start any <video> in every frame.
    const nudge = `(() => { const out = [];
      for (const v of document.querySelectorAll('video')) { try { v.muted = true; v.play().catch(() => {}); } catch (_) {}
        for (const s of [v.currentSrc, v.src, ...[...v.querySelectorAll('source')].map(x => x.src)]) if (s && /\\.m3u8/i.test(s)) out.push(s); }
      return out; })()`;
    const deadline = Date.now() + waitMs;
    let firstFound = 0;
    while (Date.now() < deadline) {
      for (const frame of win.webContents.mainFrame.framesInSubtree) {
        try { (await frame.executeJavaScript(nudge)).forEach(s => candidates.add(s)); } catch (_) {}
      }
      if (candidates.size && !firstFound) firstFound = Date.now();
      if (firstFound && Date.now() - firstFound > 3000) break; // give the player a moment to pick its final stream
      await sleep(1000);
    }

    const info = await win.webContents.executeJavaScript(`({
      title: document.title,
      links: [...document.querySelectorAll('a[href]')].slice(0, 2000).map(a => ({ href: a.href, text: (a.textContent || '').trim().slice(0, 80) }))
    })`).catch(() => ({ title: '', links: [] }));

    return { title: info.title || new URL(url).hostname, links: info.links, candidates: [...candidates] };
  } finally {
    if (!win.isDestroyed()) win.destroy();
    ses.clearStorageData().catch(() => {});
  }
}

module.exports = { loadPage };
