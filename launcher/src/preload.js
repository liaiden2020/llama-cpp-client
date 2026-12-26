'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('launcher', {
  info: () => ipcRenderer.invoke('app:info'),
  copyText: (text) => ipcRenderer.invoke('app:copyText', text),
  saveText: (payload) => ipcRenderer.invoke('app:saveText', payload),
  pickFiles: () => ipcRenderer.invoke('app:pickFiles'),
  loadImage: (imageId) => ipcRenderer.invoke('app:loadImage', imageId),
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
  openExternal: (url) => ipcRenderer.invoke('app:openExternal', url),
  diagnoseModel: (payload) => ipcRenderer.invoke('models:diagnose', payload),
  scanModelHealth: () => ipcRenderer.invoke('models:scanHealth'),
  getHardware: () => ipcRenderer.invoke('models:hardware'),
  revealModelFile: (filePath) => ipcRenderer.invoke('models:revealFile', filePath),
  hf: {
    testNetwork: () => ipcRenderer.invoke('hf:testNetwork'),
    search: (payload) => ipcRenderer.invoke('hf:search', payload),
    detail: (repoId) => ipcRenderer.invoke('hf:detail', repoId),
    preflight: (payload) => ipcRenderer.invoke('hf:preflight', payload),
    startDownload: (payload) => ipcRenderer.invoke('hf:startDownload', payload),
    cancelDownload: (taskId) => ipcRenderer.invoke('hf:cancelDownload', taskId),
    listDownloads: () => ipcRenderer.invoke('hf:listDownloads'),
    recommend: (payload) => ipcRenderer.invoke('hf:recommend', payload),
    onProgress: (cb) => {
      const listener = (_e, task) => cb(task);
      ipcRenderer.on('hf:progress', listener);
      return () => ipcRenderer.removeListener('hf:progress', listener);
    }
  },
  skills: {
    list: () => ipcRenderer.invoke('skills:list'),
    importUrl: (payload) => ipcRenderer.invoke('skills:importUrl', payload),
    importText: (payload) => ipcRenderer.invoke('skills:importText', payload),
    remove: (id) => ipcRenderer.invoke('skills:remove', id)
  },
  win: {
    minimize: () => ipcRenderer.invoke('win:minimize'),
    maximize: () => ipcRenderer.invoke('win:maximize'),
    close: () => ipcRenderer.invoke('win:close')
  },
  onState: (cb) => ipcRenderer.on('llama:state', (_e, s) => cb(s)),
  onLog: (cb) => ipcRenderer.on('llama:log', (_e, l) => cb(l)),
  onLogsCleared: (cb) => ipcRenderer.on('llama:logs-cleared', () => cb()),
  onLockFallback: (cb) => ipcRenderer.on('llama:lock-fallback', (_e, payload) => cb(payload)),
  onMaximized: (cb) => ipcRenderer.on('win:maximized', (_e, v) => cb(v))
});