const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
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
  onScanProgress: fn => {
    const h = (_e, msg) => fn(msg);
    ipcRenderer.on('scan:progress', h);
    return () => ipcRenderer.removeListener('scan:progress', h);
  },
});
