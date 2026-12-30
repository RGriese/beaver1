// Exposes a small, explicit API to the renderer as window.bf
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bf', {
  isElectron: true,
  openFiles: opts => ipcRenderer.invoke('file:open', opts),
  saveFile: opts => ipcRenderer.invoke('file:save', opts),
  listFonts: () => ipcRenderer.invoke('fonts:list'),
  readFont: p => ipcRenderer.invoke('fonts:read', p),
  fontFolders: () => ipcRenderer.invoke('fonts:folders'),
  addFontFolder: () => ipcRenderer.invoke('fonts:addFolder'),
  removeFontFolder: f => ipcRenderer.invoke('fonts:removeFolder', f),
  appInfo: () => ipcRenderer.invoke('app:info'),
  uninstall: () => ipcRenderer.invoke('app:uninstall'),
  setDirty: d => ipcRenderer.send('app:dirty', d),
  setTitle: t => ipcRenderer.send('app:title', t),
  powerBlock: on => ipcRenderer.send('power:block', on),
  chooseSerialPort: portId => ipcRenderer.send('serial:choose', portId),
  onSerialPorts: cb => ipcRenderer.on('serial:ports', (_e, list) => cb(list)),
  onSerialPortAdded: cb => ipcRenderer.on('serial:port-added', (_e, p) => cb(p)),
  onSerialPortRemoved: cb => ipcRenderer.on('serial:port-removed', (_e, p) => cb(p)),
  onOpenFile: cb => ipcRenderer.on('app:open-file', (_e, f) => cb(f)),
});
