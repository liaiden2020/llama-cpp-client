'use strict';

/**
 * llama:* 服务控制与 models:* 模型体检 IPC 适配层（v4.8.0 架构 P1b，自 main.js registerIpc 纯搬移）
 *   - 可变状态（win / settings / logBuffer / llamaVersion / child）一律经 ctx 实时读写
 */

const { createModelCapabilityService } = require('../model-capability-service');

function registerLlamaIpc(ctx) {
  const { ipcMain, app, dialog, shell, path, fs, state } = ctx;
  const {
    startServer, stopServer, restartServer, baseUrl, resolveLlama, probeLlamaVersion,
    scanModels, saveSettings, pushLog, buildInfo, broadcastState,
    diagnoseModelReport, scanAllModelsHealth, probeHardware
  } = ctx;

  ipcMain.handle('llama:start', () => startServer());
  ipcMain.handle('llama:stop', () => stopServer());
  ipcMain.handle('llama:restart', () => restartServer());

  ipcMain.handle('llama:clearLogs', () => {
    ctx.logBuffer = [];
    const win = ctx.win;
    if (win && !win.isDestroyed()) win.webContents.send('llama:logs-cleared');
    return true;
  });

  ipcMain.handle('llama:openWebui', () => {
    const url = state.status === 'running' && state.url ? state.url : baseUrl(ctx.settings.port);
    shell.openExternal(url);
    return url;
  });

  ipcMain.handle('llama:openModelsDir', () => {
    let dir = (ctx.settings.modelsDir || '').trim();
    if (!dir) dir = path.join(app.getPath('documents'), 'LlamaModels');
    try {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    } catch {
      /* 忽略 */
    }
    shell.openPath(dir);
    return dir;
  });

  ipcMain.handle('llama:revealExe', () => {
    const r = resolveLlama();
    if (r) shell.showItemInFolder(r.exe);
    return !!r;
  });

  ipcMain.handle('llama:scanModels', () => scanModels());

  ipcMain.handle('llama:pickModelsDir', async () => {
    const res = await dialog.showOpenDialog(ctx.win, {
      title: '选择模型目录（存放 .gguf 模型文件）',
      defaultPath: ctx.settings.modelsDir || app.getPath('documents'),
      properties: ['openDirectory', 'createDirectory']
    });
    if (res.canceled || !res.filePaths.length) return null;
    ctx.settings.modelsDir = res.filePaths[0];
    saveSettings();
    pushLog(`模型目录已设为：${ctx.settings.modelsDir}`, 'sys');
    if (ctx.child) {
      pushLog('正在重启服务以应用新的模型目录…', 'sys');
      restartServer();
    }
    return { info: buildInfo() };
  });

  ipcMain.handle('llama:pickExe', async () => {
    const r = resolveLlama();
    const res = await dialog.showOpenDialog(ctx.win, {
      title: '选择 llama.exe',
      defaultPath: r ? path.dirname(r.exe) : app.getPath('documents'),
      properties: ['openFile'],
      filters: [{ name: 'llama.cpp 启动程序', extensions: ['exe'] }]
    });
    if (res.canceled || !res.filePaths.length) return null;
    ctx.settings.llamaExe = res.filePaths[0];
    saveSettings();
    ctx.llamaVersion = await probeLlamaVersion(ctx.settings.llamaExe);
    pushLog(`llama.exe 已设为：${ctx.settings.llamaExe}`, 'sys');
    if (ctx.child) {
      pushLog('正在重启服务以应用新的 llama.exe…', 'sys');
      restartServer();
    }
    return { info: buildInfo() };
  });

  ipcMain.handle('llama:setPort', async (_e, value) => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1024 || n > 65535) {
      return { ok: false, message: '端口需为 1024–65535 之间的整数', info: buildInfo() };
    }
    if (n === ctx.settings.port) return { ok: true, message: '', info: buildInfo() };
    if (state.status === 'stopping') return { ok: false, message: '服务正在停止，请稍候再试', info: buildInfo() };
    if (state.external) return { ok: false, message: '当前接管的是外部 llama 服务，无法自动切换端口', info: buildInfo() };

    const wasActive = !!ctx.child && (state.status === 'running' || state.status === 'starting');
    ctx.settings.port = n;
    saveSettings();
    pushLog(`服务端口已设为 ${n}`, 'sys');
    if (wasActive) {
      pushLog('正在重启服务以应用新的端口…', 'sys');
      await restartServer();
      return { ok: true, message: `端口已改为 ${n}，服务正在重启`, info: buildInfo() };
    }
    state.port = n;
    broadcastState();
    return { ok: true, message: '端口已保存', info: buildInfo() };
  });

  // 模型智能体检（无需启动 llama 服务也可运行）
  ipcMain.handle('models:diagnose', async (_e, payload) => {
    try {
      const report = await diagnoseModelReport(payload || {});
      pushLog(`模型诊断：${report.fileName} → ${report.verdict}`, report.severity === 'error' ? 'warn' : 'info');
      return { ok: true, report };
    } catch (err) {
      return { ok: false, message: (err && err.message) || String(err) };
    }
  });

  ipcMain.handle('models:scanHealth', async () => {
    try {
      const data = await scanAllModelsHealth();
      pushLog(`模型目录体检完成：共 ${data.total} 个主模型（正常 ${data.okCount} / 注意 ${data.warnCount} / 异常 ${data.errorCount}）`, data.errorCount ? 'warn' : 'sys');
      return data;
    } catch (err) {
      return { ok: false, message: (err && err.message) || String(err) };
    }
  });

  ipcMain.handle('models:hardware', async () => {
    try {
      const hw = await probeHardware(true);
      return { ok: true, hardware: hw };
    } catch (err) {
      return { ok: false, message: (err && err.message) || String(err) };
    }
  });

  ipcMain.handle('models:revealFile', (_e, filePath) => {
    const dir = (ctx.settings.modelsDir || '').trim();
    const fp = String(filePath || '');
    try {
      if (!dir || !fp || !fp.toLowerCase().startsWith(dir.toLowerCase())) return { ok: false, message: '只允许打开模型目录内的文件' };
      if (!fs.existsSync(fp)) return { ok: false, message: '文件不存在' };
      shell.showItemInFolder(fp);
      return { ok: true };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  });

  // v4.8.0 P8：模型工具调用能力检测（静态模板 + 动态极短探测 + 文件缓存）
  let capabilityService = null;
  function getCapabilityService() {
    if (!capabilityService) {
      capabilityService = createModelCapabilityService({
        getUserDataDir: () => app.getPath('userData'),
        scanModels: () => scanModels(),
        isServiceRunning: () => state.status === 'running' && !!(state.url || (ctx.settings && ctx.settings.port)),
        getBaseUrl: () => (state.status === 'running' ? state.url || baseUrl(state.port) : ''),
        getEngineVersion: () => ctx.llamaVersion || ''
      });
    }
    return capabilityService;
  }
  ipcMain.handle('models:capabilities', async (_e, payload) => {
    try {
      return await getCapabilityService().getCapabilities(payload || {});
    } catch (err) {
      return { ok: false, toolCalling: 'unknown', error: { code: 'CAPABILITY_FAILED', message: (err && err.message) || String(err) } };
    }
  });
}

module.exports = { registerLlamaIpc };
