const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  finderStart: url => ipcRenderer.invoke('finder:start', url),
  finderRescan: id => ipcRenderer.invoke('finder:rescan', id),
  finderAdd: (id, list) => ipcRenderer.send('finder:add', id, list),
  finderStop: id => ipcRenderer.send('finder:stop', id),
  onFinderItems: fn => { ipcRenderer.on('finder:items', (_e, id, items) => fn(id, items)); },
  listSources: () => ipcRenderer.invoke('sources:list'),
  setSourceEnabled: (id, on) => ipcRenderer.invoke('sources:setEnabled', id, on),
  loadCatalog: force => ipcRenderer.invoke('catalog:load', force),
  resolveStream: key => ipcRenderer.invoke('stream:resolve', key),
  rescanStream: key => ipcRenderer.invoke('stream:rescan', key),
  openExternal: url => ipcRenderer.invoke('open:external', url),
  openPluginFolder: () => ipcRenderer.invoke('open:pluginFolder'),
  listSites: () => ipcRenderer.invoke('sites:list'),
  addSite: (url, followLinks) => ipcRenderer.invoke('sites:add', url, followLinks),
  rescanSite: id => ipcRenderer.invoke('sites:rescan', id),
  removeSite: id => ipcRenderer.invoke('sites:remove', id),
  vodProviders: () => ipcRenderer.invoke('vod:providers'),
  vodCollections: id => ipcRenderer.invoke('vod:collections', id),
  vodBrowse: (id, coll, page, kind) => ipcRenderer.invoke('vod:browse', id, coll, page, kind),
  vodSearch: (id, q, page, kind) => ipcRenderer.invoke('vod:search', id, q, page, kind),
  vodEpisodes: item => ipcRenderer.invoke('vod:episodes', item),
  vodResolve: item => ipcRenderer.invoke('vod:resolve', item),
  vodChannelItem: (id, coll, index) => ipcRenderer.invoke('vod:channelItem', id, coll, index),
  iptvLoad: force => ipcRenderer.invoke('iptv:load', force),
  iptvOrgOptions: force => ipcRenderer.invoke('iptv:orgOptions', force),
  iptvSetOrg: patch => ipcRenderer.invoke('iptv:setOrg', patch),
  iptvAddPlaylist: opts => ipcRenderer.invoke('iptv:addPlaylist', opts),
  iptvAddPlaylistFile: opts => ipcRenderer.invoke('iptv:addPlaylistFile', opts),
  iptvUpdatePlaylist: (id, patch) => ipcRenderer.invoke('iptv:updatePlaylist', id, patch),
  iptvRemovePlaylist: id => ipcRenderer.invoke('iptv:removePlaylist', id),
  iptvRelease: token => ipcRenderer.send('iptv:release', token),
  iptvResolve: (key, alt) => ipcRenderer.invoke('iptv:resolve', key, alt),
  iptvExport: opts => ipcRenderer.invoke('iptv:export', opts),
  iptvPlaylistGroups: id => ipcRenderer.invoke('iptv:playlistGroups', id),
  iptvSetHealth: patch => ipcRenderer.invoke('iptv:setHealth', patch),
  iptvCheckHealth: force => ipcRenderer.invoke('iptv:checkHealth', force),
  iptvReport: (key, alt, ok, error) => ipcRenderer.invoke('iptv:report', key, alt, ok, error),
  onIptvHealth: fn => ipcRenderer.on('iptv:health', (_e, p) => fn(p)),
  updateStatus: () => ipcRenderer.invoke('update:status'),
  checkForUpdates: () => ipcRenderer.invoke('update:check'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  openRelease: () => ipcRenderer.invoke('update:openRelease'),
  onUpdateStatus: fn => {
    const h = (_e, s) => fn(s);
    ipcRenderer.on('update:status', h);
    return () => ipcRenderer.removeListener('update:status', h);
  },
  onScanProgress: fn => {
    const h = (_e, msg) => fn(msg);
    ipcRenderer.on('scan:progress', h);
    return () => ipcRenderer.removeListener('scan:progress', h);
  },
});
