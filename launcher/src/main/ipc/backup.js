'use strict';

/**
 * backup:* 一键备份 / 恢复 IPC 适配层（v4.8.0 P7）
 *   - backup:pickExportPath / backup:pickImportPath：系统文件对话框（测试可用 LLAMA_BACKUP_EXPORT_PATH / LLAMA_BACKUP_IMPORT_PATH 注入）
 *   - backup:export({ destPath, includeSecrets, rendererData })：由渲染层收集 localStorage 数据，主进程统一打 zip
 *   - backup:importPreview(filePath)：只校验并返回将覆盖的条目与条数，不改任何文件
 *   - backup:import(filePath, { confirm:true })：二次确认后事务式写回设置/技能/账本/归档；
 *       同步更新主进程内存设置、按需应用主题 / 重启服务、热重载编排账本，并把会话/智能体数据交还渲染层写回 localStorage
 */

const path = require('node:path');
const { createBackupService } = require('../backup-service');

function backupStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function registerBackupIpc(ctx) {
  const { ipcMain, app, dialog } = ctx;

  let backupService = null;
  function getBackupService() {
    if (!backupService) {
      backupService = createBackupService({
        userDataDir: app.getPath('userData'),
        appVersion: app.getVersion(),
        getSettings: () => ctx.settings
      });
    }
    return backupService;
  }

  ipcMain.handle('backup:pickExportPath', async () => {
    if (process.env.LLAMA_BACKUP_EXPORT_PATH) return process.env.LLAMA_BACKUP_EXPORT_PATH;
    try {
      const res = await dialog.showSaveDialog(ctx.win, {
        title: '导出备份',
        defaultPath: path.join(app.getPath('documents'), `Llama启动台-备份-${backupStamp()}.zip`),
        filters: [{ name: 'ZIP 备份包', extensions: ['zip'] }]
      });
      if (res.canceled || !res.filePath) return null;
      return /\.zip$/i.test(res.filePath) ? res.filePath : `${res.filePath}.zip`;
    } catch {
      return null;
    }
  });

  ipcMain.handle('backup:pickImportPath', async () => {
    if (process.env.LLAMA_BACKUP_IMPORT_PATH) return process.env.LLAMA_BACKUP_IMPORT_PATH;
    try {
      const res = await dialog.showOpenDialog(ctx.win, {
        title: '选择要恢复的备份包',
        defaultPath: app.getPath('documents'),
        properties: ['openFile'],
        filters: [{ name: 'ZIP 备份包', extensions: ['zip'] }]
      });
      if (res.canceled || !res.filePaths.length) return null;
      return res.filePaths[0];
    } catch {
      return null;
    }
  });

  ipcMain.handle('backup:export', async (_e, payload) => {
    try {
      const r = getBackupService().exportBackup(payload || {});
      if (r.ok) {
        ctx.pushLog(
          `已导出备份：${r.path}（${r.files} 个条目，${r.includeSecrets ? '含密钥明文，请妥善保管' : '已剔除 HF Token 与代理设置'}）`,
          'sys'
        );
      } else if (r.error) {
        ctx.pushLog(`导出备份失败：${r.error.message}`, 'warn');
      }
      return r;
    } catch (err) {
      return { ok: false, error: { code: 'BACKUP_INTERNAL_ERROR', message: (err && err.message) || String(err) } };
    }
  });

  ipcMain.handle('backup:importPreview', async (_e, filePath) => {
    try {
      return getBackupService().preview(filePath);
    } catch (err) {
      return { ok: false, error: { code: 'BACKUP_INTERNAL_ERROR', message: (err && err.message) || String(err) } };
    }
  });

  ipcMain.handle('backup:import', async (_e, filePath, opts) => {
    if (!opts || opts.confirm !== true) {
      return { ok: false, error: { code: 'BACKUP_CONFIRM_REQUIRED', message: '恢复会覆盖本机对应数据，请先确认备份预览' } };
    }
    let res;
    try {
      res = getBackupService().importBackup(filePath);
    } catch (err) {
      return { ok: false, error: { code: 'BACKUP_INTERNAL_ERROR', message: (err && err.message) || String(err) } };
    }
    if (!res.ok) {
      if (res.error) ctx.pushLog(`恢复备份失败：${res.error.message}`, 'warn');
      return res;
    }

    const prev = { ...ctx.settings };
    const next = res.settings;
    const serverChanged = ctx.SERVER_SETTING_KEYS.some((k) => next[k] !== prev[k]);
    const themeChanged = next.theme !== prev.theme;
    ctx.settings = next;
    if (themeChanged) ctx.applyNativeTheme();

    const warnings = Array.isArray(res.warnings) ? res.warnings.slice() : [];
    let ledgerReloaded = false;
    if (res.ledgerRestored) {
      try {
        ctx.getOrchestratorService().reloadLedger();
        ledgerReloaded = true;
      } catch (err) {
        warnings.push(`编排账本已写回磁盘，但热重载失败（重启客户端后生效）：${(err && err.message) || err}`);
      }
    }

    let serviceRestarting = false;
    if (serverChanged && ctx.child) {
      ctx.pushLog('备份恢复：服务端推理参数已变化，正在重启服务以应用恢复的设置…', 'sys');
      serviceRestarting = true;
      ctx.restartServer();
    }
    try {
      ctx.broadcastState();
    } catch {
      /* 状态广播失败不影响恢复结果 */
    }
    ctx.pushLog(
      `已从备份恢复：${res.summary.conversations} 个会话 / ${res.summary.agents} 个自定义智能体 / ${res.summary.skills} 个技能 / 账本操作 ${res.summary.ledgerOperations} 条` +
        (res.includeSecrets ? '（含密钥明文）' : '（已保留本机原 HF Token 与代理设置）'),
      'sys'
    );
    return { ...res, warnings, ledgerReloaded, serviceRestarting };
  });
}

module.exports = { registerBackupIpc };
