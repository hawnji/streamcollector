// In-app updates from the published GitHub releases (never test builds).
//
// Installed app: electron-updater checks the latest release, downloads it in
// the background, and the "Restart to update" button installs it.
// Portable app: it can't replace itself, so it only says a new version is out
// and opens the release page.
const { app, ipcMain, shell, net } = require('electron');

const OWNER = 'hawnji';
const REPO = 'streamcollector';
const RELEASES = `https://github.com/${OWNER}/${REPO}/releases`;
const CHECK_EVERY = 6 * 3600 * 1000;

// "1.10.0" > "1.9.2"
function newer(a, b) {
  const pa = String(a).replace(/^v/, '').split(/[.-]/).map(n => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/, '').split(/[.-]/).map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}

function setupUpdates(getWindow, log = () => {}) {
  const portable = !!process.env.PORTABLE_EXECUTABLE_FILE;
  let status = { state: 'idle', current: app.getVersion(), portable };
  const send = patch => {
    status = { ...status, ...patch };
    const w = getWindow();
    if (w && !w.isDestroyed()) w.webContents.send('update:status', status);
  };

  ipcMain.handle('update:status', () => status);
  ipcMain.handle('update:openRelease', () => shell.openExternal(status.url || `${RELEASES}/latest`));

  // Only packaged builds update (not `npm start`).
  if (!app.isPackaged && !process.env.SC_UPDATE_TEST) {
    ipcMain.handle('update:check', () => status);
    ipcMain.handle('update:install', () => false);
    return;
  }

  if (portable) {
    const check = async () => {
      try {
        const res = await net.fetch(`https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'StreamCollector' },
        });
        if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
        const rel = await res.json();
        if (rel.draft || rel.prerelease) return send({ state: 'none' });
        const version = String(rel.tag_name || '').replace(/^v/, '');
        if (newer(version, app.getVersion())) send({ state: 'available', version, url: rel.html_url });
        else send({ state: 'none' });
      } catch (e) {
        log(`Update check failed: ${e.message}`);
        send({ state: 'error', error: e.message });
      }
      return status;
    };
    ipcMain.handle('update:check', () => check());
    ipcMain.handle('update:install', () => shell.openExternal(status.url || `${RELEASES}/latest`));
    setTimeout(check, 8000);
    setInterval(check, CHECK_EVERY);
    return;
  }

  const { autoUpdater } = require('electron-updater');
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true; // also installs when the app is closed normally
  autoUpdater.allowPrerelease = false;
  autoUpdater.logger = { info: m => log(String(m)), warn: m => log(String(m)), error: m => log(String(m)), debug: () => {} };
  autoUpdater.on('checking-for-update', () => send({ state: 'checking' }));
  autoUpdater.on('update-available', info => send({ state: 'downloading', version: info.version, percent: 0, url: `${RELEASES}/tag/v${info.version}` }));
  autoUpdater.on('update-not-available', () => send({ state: 'none' }));
  autoUpdater.on('download-progress', p => send({ state: 'downloading', percent: Math.round(p.percent || 0) }));
  autoUpdater.on('update-downloaded', info => send({ state: 'ready', version: info.version }));
  autoUpdater.on('error', e => {
    log(`Update failed: ${e && e.message}`);
    // Keep a finished download usable even if a later check fails.
    if (status.state !== 'ready') send({ state: 'error', error: (e && e.message) || 'Update failed' });
  });
  const check = () => autoUpdater.checkForUpdates().then(() => status).catch(e => { log(`Update check failed: ${e.message}`); return status; });
  ipcMain.handle('update:check', () => check());
  ipcMain.handle('update:install', () => {
    if (status.state !== 'ready') return false;
    setImmediate(() => autoUpdater.quitAndInstall(false, true)); // install, then start the new version
    return true;
  });
  setTimeout(check, 8000);
  setInterval(check, CHECK_EVERY);
}

module.exports = { setupUpdates, newer };
