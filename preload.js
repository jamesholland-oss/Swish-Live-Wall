const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('swish', {
  getStreams: () => ipcRenderer.invoke('streams:get'),
  saveStreams: (streams) => ipcRenderer.invoke('streams:save', streams),
  getAppConfig: () => ipcRenderer.invoke('app:get-config'),
  saveAppConfig: (patch) => ipcRenderer.invoke('app:save-config', patch),
  controlFetch: (request) => ipcRenderer.invoke('control:fetch', request),
  openMonitor: () => ipcRenderer.invoke('app:open-monitor'),
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
  restartApp: () => ipcRenderer.invoke('app:restart')
});
