'use strict';

/**
 * hf:* Hugging Face 在线检索 / 下载 / 预检 IPC 适配层（v4.8.0 架构 P1b，自 main.js registerIpc 纯搬移）
 */

function safeHfCall(fn, fallbackMsg = '操作失败') {
  return Promise.resolve()
    .then(fn)
    .catch((err) => ({ ok: false, error: (err && err.message) || fallbackMsg, code: (err && err.code) || '' }));
}

function registerHfIpc(ctx) {
  const { ipcMain, probeHardware, getHfService } = ctx;

  ipcMain.handle('hf:testNetwork', () =>
    safeHfCall(async () => {
      await probeHardware().catch(() => null);
      const r = await getHfService().testNetwork();
      return { ok: true, ...r };
    })
  );

  ipcMain.handle('hf:search', (_e, payload) =>
    safeHfCall(async () => {
      const r = await getHfService().searchModels(payload || {});
      return { ok: true, ...r };
    })
  );

  ipcMain.handle('hf:detail', (_e, repoId) =>
    safeHfCall(async () => {
      await probeHardware(false);
      const r = await getHfService().getRepoDetail(String(repoId || ''));
      return { ok: true, ...r };
    })
  );

  ipcMain.handle('hf:preflight', (_e, payload) =>
    safeHfCall(async () => {
      const r = await getHfService().preflightRemoteFile(payload || {});
      return { ok: true, ...r };
    })
  );

  ipcMain.handle('hf:startDownload', (_e, payload) =>
    safeHfCall(async () => {
      await probeHardware(false);
      return getHfService().startDownload(payload || {});
    })
  );

  ipcMain.handle('hf:cancelDownload', (_e, taskId) => {
    try {
      return getHfService().cancelDownload(String(taskId || ''));
    } catch (err) {
      return { ok: false, message: err.message };
    }
  });

  ipcMain.handle('hf:listDownloads', () => {
    try {
      return { ok: true, tasks: getHfService().getActiveDownloads(), base: getHfService().getLastUsedBase() };
    } catch {
      return { ok: true, tasks: [] };
    }
  });

  ipcMain.handle('hf:recommend', (_e, payload) =>
    safeHfCall(async () => {
      await probeHardware(false);
      const r = await getHfService().recommendModels(payload || {});
      return { ok: true, ...r };
    })
  );
}

module.exports = { registerHfIpc, safeHfCall };
