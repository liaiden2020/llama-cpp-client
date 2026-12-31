'use strict';

/**
 * win:* 窗口控制 IPC 适配层（v4.8.0 架构 P1b，自 main.js registerIpc 纯搬移）
 *   - 关闭前先问引擎更新中心：正在替换引擎/重启服务时拒绝关闭，忙碌时先取消任务
 */

function registerWindowIpc(ctx) {
  const { ipcMain, getEngineUpdater } = ctx;

  ipcMain.handle('win:minimize', () => ctx.win && ctx.win.minimize());
  ipcMain.handle('win:maximize', () => {
    const win = ctx.win;
    if (!win) return false;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
    return win.isMaximized();
  });
  ipcMain.handle('win:close', () => {
    const updater = getEngineUpdater();
    if (updater.isMutating()) return { ok: false, blocked: true, message: '正在替换引擎或重启服务，请稍候再关闭' };
    if (updater.isBusy()) updater.cancel();
    const win = ctx.win;
    if (win) win.close();
    return { ok: true };
  });
}

module.exports = { registerWindowIpc };
