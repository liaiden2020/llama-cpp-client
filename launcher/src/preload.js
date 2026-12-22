'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('launcher', {
  info: () => ipcRenderer.invoke('app:info'),
  copyText: (text) => ipcRenderer.invoke('app:copyText', text),
  saveText: (payload) => ipcRenderer.invoke('app:saveText', payload),
  pickFiles: () => ipcRenderer.invoke('app:pickFiles'),
  start: () => ipcRenderer.invoke('llama:start'),
  stop: () => ipcRenderer.invoke('llama:stop'),
  restart: () => ipcRenderer.invoke('llama:restart'),
  pickModelsDir: () => ipcRenderer.invoke('llama:pickModelsDir'),
  pickExe: () => ipcRenderer.invoke('llama:pickExe'),
  setPort: (port) => ipcRenderer.invoke('llama:setPort', port),
  updateSettings: (patch) => ipcRenderer.invoke('settings:update', patch),
  openWebui: () => ipcRenderer.invoke('llama:openWebui'),
  openModelsDir: () => ipcRenderer.invoke('llama:openModelsDir'),
  revealExe: () => ipcRenderer.invoke('llama:revealExe'),
  scanModels: () => ipcRenderer.invoke('llama:scanModels'),
  clearLogs: () => ipcRenderer.invoke('llama:clearLogs'),
  win: {
    minimize: () => ipcRenderer.invoke('win:minimize'),
    maximize: () => ipcRenderer.invoke('win:maximize'),
    close: () => ipcRenderer.invoke('win:close')
  },
  onState: (cb) => ipcRenderer.on('llama:state', (_e, s) => cb(s)),
  onLog: (cb) => ipcRenderer.on('llama:log', (_e, l) => cb(l)),
  onLogsCleared: (cb) => ipcRenderer.on('llama:logs-cleared', () => cb()),
  onMaximized: (cb) => ipcRenderer.on('win:maximized', (_e, v) => cb(v))
});