'use strict';

/**
 * settings:update IPC 适配层（v4.8.0 架构 P1b，自 main.js registerIpc 纯搬移）
 *   - 白名单原子校验 → 保存 → 仅服务端参数变化时重启服务；变更提示由 settings-store.describeSettingsChange 生成
 *   - 唯一写 ctx.settings（setter 同步回 main.js 的 settings 绑定）
 */

function registerSettingsIpc(ctx) {
  const { ipcMain } = ctx;
  const {
    buildInfo, validateSettingsPatch, SERVER_SETTING_KEYS, describeSettingsChange,
    saveSettings, applyNativeTheme, resolveEffectiveCtxSize, THEME_LABELS, normalizedThemeMode,
    pushLog, restartServer, broadcastState
  } = ctx;

  // 设置抽屉里的推理参数 / 偏好：白名单原子校验 → 保存 → 仅服务端参数变化时重启服务
  ipcMain.handle('settings:update', async (_e, patch) => {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return { ok: false, message: '无效的设置', info: buildInfo() };
    }
    const validated = validateSettingsPatch(patch);
    if (!validated.ok) {
      return { ok: false, message: validated.message, info: buildInfo() };
    }
    const prev = { ...ctx.settings };
    const next = { ...ctx.settings, ...validated.value };
    if (next.engineDownloadSource === 'custom' && !(next.engineCustomSources && next.engineCustomSources.length)) {
      return { ok: false, message: '开启自定义加速源前请先填写至少一个加速源地址（https:// 开头）', info: buildInfo() };
    }
    const changed = Object.keys(validated.value).filter((k) => next[k] !== prev[k]);
    if (!changed.length) return { ok: true, message: '', info: buildInfo() };

    const serverChanged = SERVER_SETTING_KEYS.some((k) => changed.includes(k));
    const themeChanged = changed.includes('theme');
    ctx.settings = next;
    saveSettings();
    if (themeChanged) applyNativeTheme();

    // v3.6.3（Q-RP-001）：提示只列出本次实际发生变化的字段（changed）——文案实现移至 main/settings-store.js describeSettingsChange（P1a）
    let message = describeSettingsChange(changed, next, {
      effectiveCtxSize: resolveEffectiveCtxSize,
      themeLabel: () => THEME_LABELS[normalizedThemeMode()] || '浅色'
    });

    if (serverChanged) {
      const settings = ctx.settings;
      pushLog(
        `服务端推理参数已更新：ctx=${settings.ctxSize > 0 ? settings.ctxSize : `原生(${resolveEffectiveCtxSize()})`}，np=${settings.parallelSlots}，ngl=${settings.gpuLayers}，fa=${settings.flashAttn}，kv=${settings.kvCacheType}，lm=${settings.loadMode}，threads=${settings.threads}`,
        'sys'
      );
      if (ctx.child) {
        pushLog('正在重启服务以应用新的推理参数…', 'sys');
        message += ' · 服务重启中';
        restartServer();
      }
    }
    broadcastState();
    return { ok: true, message, info: buildInfo() };
  });
}

module.exports = { registerSettingsIpc };
