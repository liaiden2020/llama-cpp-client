'use strict';

/**
 * theme:* IPC 适配层（v4.8.0 架构 P1b，自 main.js registerIpc 纯搬移）
 *   - theme:sync 为同步通道（ipcMain.on + event.returnValue），preload 首帧同步读取主题防闪烁
 */

function registerThemeIpc(ctx) {
  const { ipcMain } = ctx;

  // 第三轮 B · L4 首屏防闪烁：preload 同步取初始主题（settings.theme + 系统外观 → light | dark）
  ipcMain.on('theme:sync', (event) => {
    try {
      event.returnValue = { mode: ctx.normalizedThemeMode(), resolved: ctx.resolvedTheme() };
    } catch {
      event.returnValue = { mode: 'light', resolved: 'light' };
    }
  });
}

module.exports = { registerThemeIpc };
