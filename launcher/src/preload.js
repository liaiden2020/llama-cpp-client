'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

// 第三轮 B · L4：首帧前同步取主进程解析好的主题（light | dark）；theme-boot.js 用它写 html[data-theme] 防闪烁
const themeBoot = (() => {
  try {
    const r = ipcRenderer.sendSync('theme:sync');
    return {
      mode: r && ['light', 'dark', 'system'].includes(r.mode) ? r.mode : 'light',
      resolved: r && r.resolved === 'dark' ? 'dark' : 'light'
    };
  } catch (err) {
    return { mode: 'light', resolved: 'light' };
  }
})();

contextBridge.exposeInMainWorld('launcher', {
  themeBoot,
  info: () => ipcRenderer.invoke('app:info'),
  copyText: (text) => ipcRenderer.invoke('app:copyText', text),
  saveText: (payload) => ipcRenderer.invoke('app:saveText', payload),
  pickFiles: () => ipcRenderer.invoke('app:pickFiles'),
  readFiles: (paths) => ipcRenderer.invoke('app:readFiles', paths),
  clipboardInfo: () => ipcRenderer.invoke('app:clipboardInfo'),
  readClipboardText: () => ipcRenderer.invoke('app:readClipboardText'),
  readClipboardImage: () => ipcRenderer.invoke('app:readClipboardImage'),
  readClipboardVideo: () => ipcRenderer.invoke('app:readClipboardVideo'),
  importImageData: (payload) => ipcRenderer.invoke('app:importImageData', payload),
  importVideoData: (payload) => ipcRenderer.invoke('app:importVideoData', payload),
  getPathForFile: (file) => {
    try {
      return file ? webUtils.getPathForFile(file) || '' : '';
    } catch {
      return '';
    }
  },
  loadImage: (imageId) => ipcRenderer.invoke('app:loadImage', imageId),
  loadVideoData: (videoId) => ipcRenderer.invoke('app:loadVideoData', videoId),
  chatMediaStats: (payload) => ipcRenderer.invoke('app:chatMediaStats', payload || {}),
  cleanupChatMedia: (payload) => ipcRenderer.invoke('app:cleanupChatMedia', payload || {}),
  pickFfmpeg: () => ipcRenderer.invoke('app:pickFfmpeg'),
  probeFfmpeg: (payload) => ipcRenderer.invoke('app:probeFfmpeg', payload || {}),
  mediaToolsStatus: () => ipcRenderer.invoke('app:mediaToolsStatus'),
  mediaJobCancel: (jobId) => ipcRenderer.invoke('app:mediaJobCancel', jobId),
  ffmpegProbeVideo: (payload) => ipcRenderer.invoke('app:ffmpegProbeVideo', payload || {}),
  ffmpegProbeFrames: (payload) => ipcRenderer.invoke('app:ffmpegProbeFrames', payload || {}),
  ffmpegExtractFrames: (payload) => ipcRenderer.invoke('app:ffmpegExtractFrames', payload || {}),
  whisperStatus: () => ipcRenderer.invoke('app:whisperStatus'),
  whisperDownloadModel: (payload) => ipcRenderer.invoke('app:whisperDownloadModel', payload || {}),
  whisperCancelDownload: () => ipcRenderer.invoke('app:whisperCancelDownload'),
  whisperRemoveModel: (payload) => ipcRenderer.invoke('app:whisperRemoveModel', payload || {}),
  transcribeAudio: (payload) => ipcRenderer.invoke('app:transcribeAudio', payload || {}),
  extractAudioWav: (payload) => ipcRenderer.invoke('app:extractAudioWav', payload || {}),
  onWhisperProgress: (cb) => {
    const listener = (_e, evt) => cb(evt);
    ipcRenderer.on('whisper:progress', listener);
    return () => ipcRenderer.removeListener('whisper:progress', listener);
  },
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
  modelCapabilities: (payload) => ipcRenderer.invoke('models:capabilities', payload || {}),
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
  orchestrator: {
    runRead: (payload) => ipcRenderer.invoke('orchestrator:runRead', payload || {}),
    status: () => ipcRenderer.invoke('orchestrator:status'),
    listToolDefinitions: () => ipcRenderer.invoke('orchestrator:listToolDefinitions'),
    planWrite: (payload) => ipcRenderer.invoke('orchestrator:planWrite', payload || {}),
    decideApproval: (payload) => ipcRenderer.invoke('orchestrator:decideApproval', payload || {}),
    operationState: (operationId) => ipcRenderer.invoke('orchestrator:operationState', { operationId }),
    recoveryList: () => ipcRenderer.invoke('orchestrator:recoveryList'),
    reconcileOperation: (operationId) => ipcRenderer.invoke('orchestrator:reconcileOperation', { operationId }),
    handoffOperation: (operationId) => ipcRenderer.invoke('orchestrator:handoffOperation', { operationId }),
    onEvent: (cb) => {
      const listener = (_e, evt) => cb(evt || {});
      ipcRenderer.on('orchestrator:event', listener);
      return () => ipcRenderer.removeListener('orchestrator:event', listener);
    }
  },
  engine: {
    status: () => ipcRenderer.invoke('engine:status'),
    proxyInfo: () => ipcRenderer.invoke('engine:proxyInfo'),
    testSources: (payload) => ipcRenderer.invoke('engine:testSources', payload || {}),
    check: (opts) => ipcRenderer.invoke('engine:check', opts || {}),
    upgrade: (payload) => ipcRenderer.invoke('engine:upgrade', payload || {}),
    cancel: () => ipcRenderer.invoke('engine:cancel'),
    pickZip: () => ipcRenderer.invoke('engine:pickZip'),
    importZip: (payload) => ipcRenderer.invoke('engine:importZip', payload || {}),
    rollback: (backupId) => ipcRenderer.invoke('engine:rollback', backupId),
    checkAppUpdate: () => ipcRenderer.invoke('engine:checkAppUpdate'),
    openDir: () => ipcRenderer.invoke('engine:openDir'),
    openBackupsDir: () => ipcRenderer.invoke('engine:openBackupsDir'),
    onProgress: (cb) => {
      const listener = (_e, evt) => cb(evt);
      ipcRenderer.on('engine:progress', listener);
      return () => ipcRenderer.removeListener('engine:progress', listener);
    }
  },
  backup: {
    pickExportPath: () => ipcRenderer.invoke('backup:pickExportPath'),
    pickImportPath: () => ipcRenderer.invoke('backup:pickImportPath'),
    export: (payload) => ipcRenderer.invoke('backup:export', payload || {}),
    importPreview: (filePath) => ipcRenderer.invoke('backup:importPreview', filePath),
    import: (filePath, opts) => ipcRenderer.invoke('backup:import', filePath, opts || {})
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