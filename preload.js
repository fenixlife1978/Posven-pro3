const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  printTicket: (data) => ipcRenderer.send('print-ticket', data),
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  selectBackupFile: () => ipcRenderer.invoke('select-backup-file'),
  getNetworkInfo: () => ipcRenderer.invoke('get-network-info'),
  openNetworkSettings: () => ipcRenderer.invoke('open-network-settings'),
  discoverLanServers: () => ipcRenderer.invoke('discover-lan-servers'),
  restoreWindowFocus: () => ipcRenderer.invoke('restore-window-focus'),
  saveNetworkConfig: (config) => ipcRenderer.invoke('save-network-config', config),
});

console.log('POSVEN3 preload listo');
