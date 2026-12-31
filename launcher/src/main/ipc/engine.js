'use strict';

/**
 * engine:* 引擎更新中心 IPC 适配层（v4.8.0 架构 P1b，自 main.js registerIpc 纯搬移）
 *   - 版本探测 / 一键升级 / 取消 / 手动 zip 导入 / 回滚 / 客户端更新提示（v3.7）
 */

function registerEngineIpc(ctx) {
  const { ipcMain, app, dialog, shell, path, fs, resolveLlama, getEngineUpdater } = ctx;

  ipcMain.handle('engine:status', () => getEngineUpdater().getStatus());
  ipcMain.handle('engine:proxyInfo', () => getEngineUpdater().getProxyInfo());
  ipcMain.handle('engine:testSources', (_e, payload) => getEngineUpdater().testSources(payload || {}));
  ipcMain.handle('engine:check', (_e, opts) => getEngineUpdater().check(opts || {}));
  ipcMain.handle('engine:upgrade', (_e, payload) => getEngineUpdater().upgrade(payload || {}));
  ipcMain.handle('engine:cancel', () => getEngineUpdater().cancel());
  ipcMain.handle('engine:pickZip', async () => {
    // 自动化测试注入：LLAMA_PICK_ZIP 指定固定 zip 路径（与 LLAMA_PICK_FILES 同约定）
    if (process.env.LLAMA_PICK_ZIP) return process.env.LLAMA_PICK_ZIP;
    const res = await dialog.showOpenDialog(ctx.win, {
      title: '选择 llama.cpp 引擎压缩包（Windows Vulkan x64）',
      defaultPath: app.getPath('downloads'),
      properties: ['openFile'],
      filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }]
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });
  ipcMain.handle('engine:importZip', (_e, payload) => getEngineUpdater().importZip(payload || {}));
  ipcMain.handle('engine:rollback', (_e, backupId) => getEngineUpdater().rollback(String(backupId || '')));
  ipcMain.handle('engine:checkAppUpdate', () => getEngineUpdater().checkAppUpdate());
  ipcMain.handle('engine:openDir', () => {
    const r = resolveLlama();
    if (r) shell.showItemInFolder(r.exe);
    return !!r;
  });
  ipcMain.handle('engine:openBackupsDir', async () => {
    const dir = path.join(app.getPath('userData'), 'engine-backups');
    fs.mkdirSync(dir, { recursive: true });
    await shell.openPath(dir);
    return dir;
  });
}

module.exports = { registerEngineIpc };
