(() => {
  'use strict';
  /**
   * v4.8.0 P4b 设置切片（自 app.js 迁出）：
   *   - 设置页导航/打开关闭/网络备注同步（setSettingsSection / renderSettingsNotes / openSettings / closeSettings）
   *   - 外观主题 applyTheme / bindThemeWatcher
   *   - 日志视图 loadLogs / appendLog 及事件订阅
   *   - 运行参数抽屉（表单校验/预设/保存/性能提示）
   *   - 设置与运行参数相关 DOM 事件绑定（在 init 中完成）
   * 跨域协作通过 ctx 回调与 LT 命令；分区状态镜像到 LT.store('settings.section')。
   */
  const LT = window.LT;
  if (!LT) throw new Error('kernel.js 必须在 features/settings.js 之前加载');
  LT.registerFeature('settings', function initSettings(ctx) {
    const els = ctx.els;
    const api = ctx.api;
    const toast = ctx.toast;
    const AgentCore = ctx.AgentCore;
    const onUpdateSettings = ctx.onUpdateSettings;
    const isImeComposing = ctx.isImeComposing;

  let setSection = 'service';
  let lastFocusBeforeDrawer = null;
  let themeMode = 'light';

  function setSettingsSection(key) {
    const keys = ['service', 'inference', 'general', 'network', 'media', 'logs', 'engine', 'about'];
    const next = keys.includes(key) ? key : 'service';
    setSection = next;
    LT.store.set('settings.section', next);
    if (els.setNav) {
      for (const btn of els.setNav.querySelectorAll('.set-nav-item')) {
        const on = btn.dataset.set === next;
        btn.classList.toggle('is-active', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
      }
    }
    if (els.drawerBody) {
      for (const sec of els.drawerBody.querySelectorAll('.set-section')) {
        sec.hidden = sec.dataset.set !== next;
      }
      els.drawerBody.scrollTop = 0;
    }
    if (els.settingsDrawer) els.settingsDrawer.dataset.section = next;
    renderSettingsNotes();
    if (next === 'logs' && els.logView) {
      requestAnimationFrame(() => {
        els.logView.scrollTop = els.logView.scrollHeight;
      });
    }
    if (next === 'engine' && LT.hasCommand('engine.refreshEngineStatus')) LT.call('engine.refreshEngineStatus');
    if (next === 'media') ctx.syncMediaSettingsUI();
  }

  function renderSettingsNotes() {
    if (!els.noteNetSource) return;
    const val = (id, fallback) => {
      const node = document.getElementById(id);
      const v = node && typeof node.value === 'string' ? node.value.trim() : '';
      return v || fallback;
    };
    const source = val('selectEngineSource', 'official');
    const route = val('selectHfRoute', 'auto');
    const proxy = val('inputHfProxy', '');
    const sourceLabel = source === 'custom' ? '自定义加速源' : 'GitHub 官方直连';
    const routeMap = { auto: '自动优选', mirror: 'hf-mirror 镜像', official: 'Hugging Face 官方', custom: '自定义镜像' };
    els.noteNetSource.textContent = sourceLabel;
    els.noteNetRoute.textContent = routeMap[route] || '自动优选';
    if (proxy) {
      els.noteNetProxy.textContent = proxy;
      els.noteNetProxy.title = proxy;
    } else {
      els.noteNetProxy.textContent = '跟随系统代理…';
      els.noteNetProxy.title = '读取 Windows 系统代理设置';
      if (api && api.engine && typeof api.engine.proxyInfo === 'function') {
        api.engine.proxyInfo().then((info) => {
          const stillEmpty = !(els.inputHfProxy && els.inputHfProxy.value.trim());
          if (!stillEmpty) return;
          if (info && info.source === 'system' && info.masked) {
            els.noteNetProxy.textContent = `自动 · ${info.masked.replace(/^https?:\/\//i, '')}`;
            els.noteNetProxy.title = `留空时自动使用系统代理 ${info.masked}`;
          } else {
            els.noteNetProxy.textContent = '未设置（直连）';
            els.noteNetProxy.title = '未检测到系统代理，留空时直连';
          }
        }).catch(() => {
          els.noteNetProxy.textContent = '未设置（直连）';
        });
      } else {
        els.noteNetProxy.textContent = '未设置（直连）';
        els.noteNetProxy.title = '未设置代理';
      }
    }
  }

  function openSettings(scrollToLogs = false) {
    if (document.body.dataset.drawer === 'open' && ctx.getCurrentView() === 'settings') {
      if (scrollToLogs) setSettingsSection('logs');
      return;
    }
    lastFocusBeforeDrawer = document.activeElement;
    ctx.closeModelMenu();
    ctx.closeAgentMenu();
    const target = scrollToLogs ? 'logs' : setSection || 'service';
    document.body.dataset.drawer = 'open';
    if (els.settingsDrawer) {
      els.settingsDrawer.classList.add('is-open');
      els.settingsDrawer.setAttribute('aria-hidden', 'false');
    }
    setSection = target;
    ctx.switchView('settings');
    if (scrollToLogs) setTimeout(scrollLogsIntoView, 120);
  }

  function closeSettings() {
    if (ctx.getCurrentView() === 'settings') {
      ctx.switchView('chat');
    }
    if (document.body.dataset.drawer === 'closed' && !(els.settingsDrawer && els.settingsDrawer.classList.contains('is-open'))) {
      return;
    }
    document.body.dataset.drawer = 'closed';
    if (els.settingsDrawer) {
      els.settingsDrawer.classList.remove('is-open');
      els.settingsDrawer.setAttribute('aria-hidden', 'true');
    }
    if (lastFocusBeforeDrawer && document.contains(lastFocusBeforeDrawer)) {
      try {
        lastFocusBeforeDrawer.focus();
      } catch {
        /* 忽略 */
      }
    }
    lastFocusBeforeDrawer = null;
  }

  function scrollLogsIntoView() {
    if (!els.logView) return;
    els.logView.scrollTop = els.logView.scrollHeight;
    const sec = els.logView.closest('.set-section');
    if (sec && sec.scrollIntoView) sec.scrollIntoView({ block: 'nearest' });
  }

  // ------------------------------------------------------------------
  // 外观主题（第三轮 B · 2026-12-31）：light | dark | system
  //   · settings.theme 由主进程持久化并写进 nativeTheme.themeSource；
  //   · 渲染层只负责把解析结果写 html[data-theme]（CSS 据此命中的 tokens.css 深色块）与分段控件状态；
  //   · 「跟随系统」的实现：nativeTheme.themeSource = 'system' 后，Chromium 的 prefers-color-scheme 跟随 OS，
  //     这里监听 matchMedia('(prefers-color-scheme: dark)') 的 change 事件即时重解析，无需主进程再推 IPC。
  // ------------------------------------------------------------------
  const THEME_MODES = ['light', 'dark', 'system'];

  function themeMediaQuery() {
    return typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  }

  function resolvedThemeFor(mode) {
    const m = THEME_MODES.includes(mode) ? mode : 'light';
    if (m !== 'system') return m;
    const mq = themeMediaQuery();
    return mq && mq.matches ? 'dark' : 'light';
  }

  function applyTheme(mode) {
    const m = THEME_MODES.includes(mode) ? mode : 'light';
    themeMode = m;
    const resolved = resolvedThemeFor(m);
    document.documentElement.dataset.theme = resolved;
    if (els.themeSeg) {
      els.themeSeg.querySelectorAll('button[data-theme-opt]').forEach((btn) => {
        const on = btn.dataset.themeOpt === m;
        btn.classList.toggle('is-on', on);
        btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    }
    return resolved;
  }

  function bindThemeWatcher() {
    const mq = themeMediaQuery();
    if (!mq) return;
    const onChange = () => {
      if (themeMode === 'system') applyTheme('system');
    };
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onChange);
    else if (typeof mq.addListener === 'function') mq.addListener(onChange);
  }

  // 日志（设置抽屉里；v4.8.0 P4b 随 settings 切片迁出）
  let logTotal = 0;
  const MAX_LOG_DOM = ctx.maxLogDom;
  const fmtClock = ctx.fmtClock;

  function logLineElement(entry) {
    const row = document.createElement('div');
    row.className = `log-line level-${entry.level || 'info'}`;
    const time = document.createElement('span');
    time.className = 'log-time';
    time.textContent = fmtClock(entry.time);
    const text = document.createElement('span');
    text.className = 'log-text';
    text.textContent = entry.line;
    row.append(time, text);
    return row;
  }

  const logIsNearBottom = () => els.logView.scrollHeight - els.logView.scrollTop - els.logView.clientHeight < 48;

  function showLogEmpty() {
    els.logView.textContent = '';
    const empty = document.createElement('div');
    empty.className = 'log-empty';
    empty.textContent = '启动 llama 服务后，输出会出现在这里';
    els.logView.append(empty);
  }

  function loadLogs(logs) {
    els.logView.textContent = '';
    logTotal = 0;
    if (!logs || !logs.length) {
      showLogEmpty();
      els.logCount.textContent = '0 行';
      return;
    }
    const frag = document.createDocumentFragment();
    for (const entry of logs.slice(-MAX_LOG_DOM)) {
      frag.append(logLineElement(entry));
      logTotal += 1;
    }
    els.logView.append(frag);
    els.logCount.textContent = `${logTotal} 行`;
    els.logView.scrollTop = els.logView.scrollHeight;
  }

  function appendLog(entry) {
    const empty = els.logView.querySelector('.log-empty');
    if (empty) empty.remove();
    const stick = logIsNearBottom();
    els.logView.append(logLineElement(entry));
    while (els.logView.children.length > MAX_LOG_DOM) els.logView.firstElementChild.remove();
    logTotal += 1;
    els.logCount.textContent = `${logTotal} 行`;
    if (stick) els.logView.scrollTop = els.logView.scrollHeight;
  }

  const byIdFallback = (key, id) => els[key] || document.getElementById(id || key);
  let rpSaving = false;
  let runParamsDraft = null;
  let runParamsContextModelId = '';

  function setRpStatus(text, isErr) {
    const node = byIdFallback('rpStatusMsg');
    if (!node) return;
    node.textContent = text || '';
    node.classList.toggle('is-err', !!isErr);
  }

  function syncGpuControls(s) {
    const st = s || {};
    const gpuStr = String(st.gpuLayers == null ? 'auto' : st.gpuLayers).trim().toLowerCase();
    if (els.selectGpu) {
      // 清理旧的自定义数字 option，保留当前非预设数字（如 35）并选中它，绝不误回显成 auto
      for (const opt of Array.from(els.selectGpu.querySelectorAll('option[data-gpu-custom="1"]'))) opt.remove();
      if (!['auto', 'all', '0'].includes(gpuStr) && /^\d+$/.test(gpuStr)) {
        const opt = document.createElement('option');
        opt.value = gpuStr;
        opt.textContent = `自定义 · ${gpuStr} 层`;
        opt.dataset.gpuCustom = '1';
        els.selectGpu.append(opt);
      }
      if (document.activeElement !== els.selectGpu) els.selectGpu.value = gpuStr;
      else if (Array.from(els.selectGpu.options).some((o) => o.value === gpuStr)) els.selectGpu.value = gpuStr;
    }
    if (els.inputGpuCustom && document.activeElement !== els.inputGpuCustom) {
      els.inputGpuCustom.value = ['auto', 'all'].includes(gpuStr) || gpuStr === '0' ? '' : gpuStr;
    }
  }

  function ensureSelectOption(sel, val) {
    if (!sel) return;
    const s = String(val);
    if (!Array.from(sel.options).some((o) => o.value === s)) {
      const opt = document.createElement('option');
      opt.value = s;
      opt.textContent = s;
      sel.append(opt);
    }
    sel.value = s;
  }

  function getRpModelInfo() {
    const infoNow = ctx.getInfo();
    const s = (infoNow && infoNow.settings) || {};
    const mid = runParamsContextModelId || ctx.getSelectedModel() || '';
    if (mid) {
      const mfi = ctx.modelFileInfo(mid);
      if (mfi && (mfi.nativeCtx || mfi.name)) {
        return { id: mid, name: mfi.name || mid, nativeCtx: Number(mfi.nativeCtx) || 0 };
      }
      return { id: mid, name: mid, nativeCtx: 0 };
    }
    const g = (ctx.getLocalGroups() || [])[0];
    const fallbackNative = Number(s.nativeCtx || (infoNow && infoNow.nativeCtx) || (infoNow && infoNow.effectiveCtxSize) || 0);
    if (g) {
      const gid = g.id || g.baseId || '';
      const mfi = ctx.modelFileInfo(gid);
      return { id: gid, name: gid, nativeCtx: Number((mfi && mfi.nativeCtx) || g.nativeCtx || 0) || fallbackNative };
    }
    return { id: '', name: '当前推理服务', nativeCtx: fallbackNative || Number(s.ctxSize) || 16384 };
  }

  function syncCtxChips() {
    if (!els.runParamsDrawer) return;
    const cur = Number(els.rpCtx ? els.rpCtx.value : NaN);
    for (const chip of els.runParamsDrawer.querySelectorAll('.rp-ctx-chip[data-ctx]')) {
      chip.classList.toggle('is-active', Number(chip.dataset.ctx) === cur);
    }
  }

  function syncRpLiveLabels() {
    const fmt = (el, fallback) => (el && el.value !== '' && Number.isFinite(Number(el.value)) ? Number(el.value) : fallback);
    if (els.rpTempVal) els.rpTempVal.textContent = fmt(els.rpTemp, 0.7).toFixed(2);
    if (els.rpTopPVal) els.rpTopPVal.textContent = fmt(els.rpTopP, 0.95).toFixed(2);
    if (els.rpRepeatPenaltyVal) els.rpRepeatPenaltyVal.textContent = fmt(els.rpRepeatPenalty, 1.05).toFixed(2);
  }

  function updateRpThreadsTip() {
    const el = els.rpThreadsTip;
    if (!el) return;
    const cores = ctx.getHardwareInfo() && Number(ctx.getHardwareInfo().physicalCores);
    const raw = els.rpThreads ? String(els.rpThreads.value).trim() : '';
    const n = Number(raw);
    if (raw !== '' && raw !== '-1' && Number.isFinite(n) && cores > 0 && n > cores) {
      el.textContent = `⚠ ${n} 线程超过本机物理核心 ${cores} 核：A/B 实测会抢占资源并导致输出异常/降质，请改回 -1（自动）或不超过 ${cores}。`;
      el.classList.add('is-warn');
      return;
    }
    el.textContent = `推荐保持 -1（自动${cores > 0 ? `按物理核心 ${cores} 核` : '按物理核心'}分配）。实测线程数超过物理核心数会抢占资源并引发输出异常/降质，不建议手动调高。`;
    el.classList.remove('is-warn');
  }

  function updateRpPerfNote() {
    const el = els.rpPerfNote;
    if (!el) return;
    const mi = getRpModelInfo();
    const mfi = ctx.modelFileInfo(mi.id || ctx.getSelectedModel() || '');
    const gb = (n) => (Number(n) / 1073741824).toFixed(1);
    const parts = [];
    if (mfi && Number(mfi.size) > 0) parts.push(`参考模型体积 ${gb(mfi.size)}GB`);
    const hw = ctx.getHardwareInfo();
    if (hw) {
      if (Number(hw.vramTotalMiB) > 0) parts.push(`显存 ${(Number(hw.vramTotalMiB) / 1024).toFixed(0)}GB（空闲 ${(Number(hw.vramFreeMiB || 0) / 1024).toFixed(1)}GB）`);
      if (Number(hw.ramTotalBytes) > 0) parts.push(`内存 ${gb(hw.ramTotalBytes)}GB`);
      if (Number(hw.physicalCores) > 0) parts.push(`CPU 物理核心 ${Number(hw.physicalCores)} 核`);
    }
    if (!parts.length) {
      el.hidden = true;
      return;
    }
    let body = '模型加载耗时主要取决于模型体积与硬盘读取速度；生成速度会受显存容量、内存余量与后台程序影响。';
    if (mfi && Number(mfi.size) > 0 && hw && Number(hw.ramTotalBytes) > 0 && Number(mfi.size) > Number(hw.ramTotalBytes) * 0.9) {
      body =
        '模型体积接近或超过物理内存：无法整块常驻显存，显存装不下的权重走内存映射（mmap）按需从硬盘读取，因此首次加载约 45–150 秒（SSD 冷读，视模型体积与硬盘速度而定，系统缓存较热时约 15–45 秒），后台程序多、页缓存被挤出后生成速度会明显下降（同一台机器实测可从 24+ 跌到 8–13 tok/s）。建议保持 Flash Attention on / 8 线程 / lazy auto 等默认参数，并把「模型载入方式」保持为「锁定内存（mmap+mlock）」：把映射的模型页锁在物理内存里不被换出，安静环境实测 24.7–25.9 tok/s；内存余量不足时 llama 会警告并自动退回普通 mmap，不会报错（代价是内存紧张时可能变慢）。聊天时关闭游戏或大内存程序。注意：本机实测 none / mlock 两种模式生成速度虽达 32+ tok/s，但输出退化为整屏斜杠，不可用，故不提供。';
    }
    el.hidden = false;
    el.textContent = `本机参考：${parts.join(' · ')}。${body}`;
  }

  function fillRpForm(s) {
    const src = s || {};
    if (els.rpCtx) els.rpCtx.value = String(src.ctxSize != null ? src.ctxSize : 16384);
    if (els.rpGpuLayers) els.rpGpuLayers.value = String(src.gpuLayers != null ? src.gpuLayers : 'auto');
    ensureSelectOption(els.rpParallelSlots, src.parallelSlots != null ? src.parallelSlots : 1);
    ensureSelectOption(els.rpFlashAttn, src.flashAttn || 'on');
    ensureSelectOption(els.rpKvCacheType, src.kvCacheType || 'f16');
    if (els.rpLoadMode) ensureSelectOption(els.rpLoadMode, src.loadMode || (runParamsDraft && runParamsDraft.loadMode) || 'mmap+mlock');
    if (els.rpThreads) els.rpThreads.value = String(src.threads != null ? src.threads : -1);
    if (els.rpTemp) els.rpTemp.value = String(src.temperature != null ? src.temperature : 0.7);
    if (els.rpTopP) els.rpTopP.value = String(src.topP != null ? src.topP : 0.95);
    if (els.rpTopK) els.rpTopK.value = String(src.topK != null ? src.topK : 20);
    if (els.rpRepeatPenalty) els.rpRepeatPenalty.value = String(src.repeatPenalty != null ? src.repeatPenalty : 1.05);
    if (els.rpMaxTokens) els.rpMaxTokens.value = String(src.maxTokens != null ? src.maxTokens : 2048);
    ensureSelectOption(els.rpThinkingLevel, src.thinkingLevel || 'auto');
    runParamsDraft = { ...src };
    syncRpLiveLabels();
    syncCtxChips();
    updateRpThreadsTip();
    updateRpSaveLabel();
  }

  function syncRunParamsLiveFromInfo() {
    if (!els.runParamsDrawer || els.runParamsDrawer.hidden || !ctx.getInfo()) return;
    const s = (ctx.getInfo() && ctx.getInfo().settings) || {};
    const ae = document.activeElement;
    if (!els.runParamsDrawer.contains(ae)) {
      fillRpForm(s);
      return;
    }
    const put = (el, val) => {
      if (el && document.activeElement !== el) el.value = String(val);
    };
    put(els.rpCtx, s.ctxSize);
    put(els.rpGpuLayers, s.gpuLayers);
    if (els.rpParallelSlots && document.activeElement !== els.rpParallelSlots) ensureSelectOption(els.rpParallelSlots, s.parallelSlots);
    if (els.rpFlashAttn && document.activeElement !== els.rpFlashAttn) ensureSelectOption(els.rpFlashAttn, s.flashAttn);
    if (els.rpKvCacheType && document.activeElement !== els.rpKvCacheType) ensureSelectOption(els.rpKvCacheType, s.kvCacheType);
    if (els.rpLoadMode && document.activeElement !== els.rpLoadMode) ensureSelectOption(els.rpLoadMode, s.loadMode || 'mmap+mlock');
    put(els.rpThreads, s.threads);
    put(els.rpTemp, s.temperature);
    put(els.rpTopP, s.topP);
    put(els.rpTopK, s.topK);
    put(els.rpRepeatPenalty, s.repeatPenalty);
    put(els.rpMaxTokens, s.maxTokens);
    if (els.rpThinkingLevel && document.activeElement !== els.rpThinkingLevel) ensureSelectOption(els.rpThinkingLevel, s.thinkingLevel || 'auto');
    syncRpLiveLabels();
    syncCtxChips();
    updateRpSaveLabel();
  }

  function readRpForm() {
    const val = (el) => (el ? String(el.value).trim() : '');
    const intIn = (raw, min, max, allowMinusOne) => {
      if (raw === '' || !/^-?\d+$/.test(raw)) return null;
      const n = Number(raw);
      if (!Number.isInteger(n)) return null;
      if (allowMinusOne && n === -1) return n;
      return n >= min && n <= max ? n : null;
    };
    const floatIn = (raw, min, max) => {
      if (raw === '') return null;
      const n = Number(raw);
      return Number.isFinite(n) && n >= min && n <= max ? n : null;
    };
    const fail = (message) => ({ ok: false, message });
    const ctxSize = intIn(val(els.rpCtx), 0, 1048576, false);
    if (ctxSize === null) return fail('上下文长度需为 0–1048576 的整数（0 = 跟随模型原生上下文）');
    const gpuLayers = val(els.rpGpuLayers).toLowerCase() || 'auto';
    if (!/^(auto|all|\d{1,4})$/.test(gpuLayers)) return fail('GPU 卸载层数请填 auto、all 或 0–9999 的整数');
    if (gpuLayers !== 'auto' && gpuLayers !== 'all' && Number(gpuLayers) > 9999) return fail('GPU 卸载层数超出合理范围（最大 9999）');
    const parallelSlots = intIn(val(els.rpParallelSlots), 1, 64, true);
    if (parallelSlots === null) return fail('并行槽位需为 1–64 或 -1（自动）');
    const flashAttn = val(els.rpFlashAttn) || 'on';
    if (!['on', 'auto', 'off'].includes(flashAttn)) return fail('Flash Attention 仅支持 on / auto / off');
    const kvCacheType = val(els.rpKvCacheType) || 'f16';
    if (!['f16', 'q8_0', 'q4_0'].includes(kvCacheType)) return fail('KV 缓存精度仅支持 f16 / q8_0 / q4_0');
    const loadMode = val(els.rpLoadMode) || 'mmap+mlock';
    if (!['auto', 'mmap+mlock', 'mmap'].includes(loadMode)) return fail('模型载入方式仅支持 auto / mmap+mlock（锁定内存）/ mmap');
    const threads = intIn(val(els.rpThreads) || '-1', 1, 128, true);
    if (threads === null) return fail('CPU 线程数需为 -1（自动）或 1–128');
    const hwCores = ctx.getHardwareInfo() && Number(ctx.getHardwareInfo().physicalCores);
    if (threads > 0 && hwCores > 0 && threads > hwCores) {
      return fail(`CPU 线程数 ${threads} 超过本机物理核心数 ${hwCores}：A/B 实测会导致输出异常/降质，请改为 -1（自动）或不超过 ${hwCores}`);
    }
    const temperature = floatIn(val(els.rpTemp), 0, 2);
    if (temperature === null) return fail('温度需在 0–2 之间');
    const topP = floatIn(val(els.rpTopP), 0.01, 1);
    if (topP === null) return fail('Top-P 需在 0.01–1 之间');
    const topK = intIn(val(els.rpTopK), 0, 200, false);
    if (topK === null) return fail('Top-K 需为 0–200 的整数（0 表示关闭）');
    const repeatPenalty = floatIn(val(els.rpRepeatPenalty), 0.5, 2);
    if (repeatPenalty === null) return fail('重复惩罚需在 0.5–2 之间');
    const maxTokens = intIn(val(els.rpMaxTokens), 0, 32768, false);
    if (maxTokens === null) return fail('单次最大回复长度需为 0–32768 的整数（0 = 不限制）');
    const thinkingLevel = val(els.rpThinkingLevel) || 'auto';
    if (!AgentCore.THINKING_LEVELS.includes(thinkingLevel)) return fail('思考强度仅支持 auto / off / low / medium / high');

    const patch = {
      ctxSize,
      gpuLayers,
      parallelSlots,
      flashAttn,
      kvCacheType,
      loadMode,
      threads,
      temperature,
      topP,
      topK,
      repeatPenalty,
      maxTokens,
      thinkingLevel
    };
    const infoNow = ctx.getInfo();
    const s = (infoNow && infoNow.settings) || {};
    const drawerServerKeys = ['ctxSize', 'gpuLayers', 'parallelSlots', 'flashAttn', 'kvCacheType', 'loadMode', 'threads'];
    const serverChanged = drawerServerKeys.some((k) => patch[k] !== s[k]);
    return { ok: true, patch, serverChanged };
  }

  function updateRpSaveLabel() {
    const btn = els.btnRpSave;
    if (!btn) return;
    const r = readRpForm();
    const infoNow = ctx.getInfo();
    const s = (infoNow && infoNow.settings) || {};
    if (!r.ok) {
      btn.textContent = '保存';
      btn.dataset.serverChanged = '0';
      return;
    }
    const samplingDirty = ['temperature', 'topP', 'topK', 'repeatPenalty', 'maxTokens', 'thinkingLevel'].some((k) => r.patch[k] !== s[k]);
    btn.textContent = r.serverChanged ? '保存并重启服务' : samplingDirty ? '保存（即时生效）' : '保存';
    btn.dataset.serverChanged = r.serverChanged ? '1' : '0';
  }

  function applyRpPreset(kind) {
    const preset = kind === 'deep'
      ? { ctxSize: 32768, parallelSlots: 1, gpuLayers: 'auto', flashAttn: 'on', kvCacheType: 'f16', threads: -1, temperature: 0.7, topP: 0.95, topK: 20, repeatPenalty: 1.05, maxTokens: 8192, thinkingLevel: 'high' }
      : { ctxSize: 16384, parallelSlots: 1, gpuLayers: 'auto', flashAttn: 'on', kvCacheType: 'f16', threads: -1, temperature: 0.7, topP: 0.95, topK: 20, repeatPenalty: 1.05, maxTokens: 2048, thinkingLevel: 'off' };
    fillRpForm(preset);
    setRpStatus(kind === 'deep' ? '已填入「深度思考」预设，确认后点下方保存生效' : '已填入「极速秒回」预设，确认后点下方保存生效', false);
  }

  let runParamsLastFocus = null;

  function openRunParams(opts = {}) {
    if (!els.runParamsDrawer || !ctx.getInfo()) return;
    runParamsContextModelId = (opts && opts.modelId) || '';
    if (document.body.dataset.drawer === 'open' && typeof closeSettings === 'function') closeSettings();
    const prevFocus = document.activeElement;
    if (prevFocus && prevFocus !== document.body && !els.runParamsDrawer.contains(prevFocus)) {
      runParamsLastFocus = prevFocus;
    }
    const mi = getRpModelInfo();
    if (els.rpModelHint) {
      const rawName = String(mi.name || '').trim();
      const shortName = rawName.length <= 24 ? rawName : `${rawName.replace(/\.gguf$/i, '').slice(0, 14)}…${rawName.slice(-11)}`;
      const ncText = mi.nativeCtx > 0 ? `原生上下文 ${Number(mi.nativeCtx).toLocaleString('zh-CN')}` : '原生上下文未标注';
      els.rpModelHint.textContent = `${shortName ? `参考 ${shortName} · ` : ''}${ncText} · 改采样免重启，改服务参数需重启`;
    }
    if (els.rpThinkingHint) {
      const prof = ctx.thinkingProfileForModel(mi.id);
      els.rpThinkingHint.textContent = `参考模型：${prof.note || '按模板默认'}；只影响新会话，保存后无需重启。`;
    }
    fillRpForm((ctx.getInfo() && ctx.getInfo().settings) || {});
    updateRpPerfNote();
    ctx.ensureHardwareLoaded().then(() => {
      updateRpPerfNote();
      updateRpThreadsTip();
    }).catch(() => {});
    setRpStatus('', false);
    els.runParamsScrim.hidden = false;
    els.runParamsDrawer.hidden = false;
    // 兜底同步主进程最新持久化设置（覆盖外部设置变更/恢复场景，已聚焦编辑的输入框不打扰）
    api.info().then((fresh) => {
      if (!fresh || !fresh.settings || !els.runParamsDrawer || els.runParamsDrawer.hidden) return;
      ctx.setInfo(fresh);
      syncRunParamsLiveFromInfo();
    }).catch(() => {});
    els.runParamsDrawer.classList.add('is-open');
    els.runParamsDrawer.setAttribute('aria-hidden', 'false');
    if (els.btnRunParams) {
      els.btnRunParams.classList.add('is-active');
      els.btnRunParams.setAttribute('aria-expanded', 'true');
    }
    if (els.btnRpClose) els.btnRpClose.focus();
  }

  function closeRunParams() {
    if (!els.runParamsDrawer || els.runParamsDrawer.hidden) return;
    els.runParamsDrawer.hidden = true;
    els.runParamsDrawer.classList.remove('is-open');
    els.runParamsDrawer.setAttribute('aria-hidden', 'true');
    if (els.runParamsScrim) els.runParamsScrim.hidden = true;
    if (els.btnRunParams) {
      els.btnRunParams.classList.remove('is-active');
      els.btnRunParams.setAttribute('aria-expanded', 'false');
    }
    runParamsDraft = null;
    runParamsContextModelId = '';
    // 关闭后把焦点还给触发元素；触发元素不可用（被隐藏/禁用）时退回「运行参数」按钮
    const active = document.activeElement;
    const needRestore = !active || active === document.body || active === els.runParamsScrim || els.runParamsDrawer.contains(active);
    const back = runParamsLastFocus;
    runParamsLastFocus = null;
    if (!needRestore) return;
    const fallback = els.btnRunParams && !els.btnRunParams.hidden && !els.btnRunParams.closest('[hidden]') ? els.btnRunParams : null;
    const target = back && document.contains(back) && !back.closest('[hidden]') && !back.disabled ? back : fallback;
    if (target && typeof target.focus === 'function') {
      try {
        target.focus();
      } catch {
        /* 忽略 */
      }
    }
  }

  async function saveRunParams() {
    if (rpSaving) return;
    const r = readRpForm();
    if (!r.ok) {
      setRpStatus(r.message, true);
      return;
    }
    rpSaving = true;
    if (els.btnRpSave) els.btnRpSave.disabled = true;
    setRpStatus(r.serverChanged ? '正在保存并重启本地推理服务…' : '正在保存采样参数…', false);
    try {
      const res = await api.updateSettings(r.patch);
      if (!res || !res.ok) {
        setRpStatus((res && res.message) || '参数校验未通过，已保留原设置', true);
        return;
      }
      if (res.info) ctx.applyInfo(res.info);
      if (ctx.getService().status === 'running') {
        ctx.invalidateContextLimit();
        ctx.refreshContextLimit(true);
      }
      closeRunParams();
      toast(res.message || '运行参数已保存');
      if (res.info && res.info.state && res.info.state.status === 'running') {
        setTimeout(() => ctx.refreshModels(true), 1800);
      }
    } catch (err) {
      setRpStatus(`保存失败：${(err && err.message) || err}`, true);
    } finally {
      rpSaving = false;
      if (els.btnRpSave) els.btnRpSave.disabled = false;
      updateRpSaveLabel();
    }
  }


    function bindSettingsEvents() {
      // 抽屉关闭 / 设置导航 / 网络备注同步
      els.btnCloseDrawer.addEventListener('click', closeSettings);
      els.drawerScrim.addEventListener('click', closeSettings);
      if (els.btnOpenLogs) els.btnOpenLogs.addEventListener('click', () => openSettings(true));
      if (els.btnPeekParams) els.btnPeekParams.addEventListener('click', openRunParams);
      if (els.btnLibRunParams) els.btnLibRunParams.addEventListener('click', openRunParams);
      if (els.drawerBody) {
        els.drawerBody.addEventListener('input', (e) => {
          if (e.target && e.target.closest && e.target.closest('[data-set="network"]')) renderSettingsNotes();
        });
        els.drawerBody.addEventListener('change', (e) => {
          if (e.target && e.target.closest && e.target.closest('[data-set="network"]')) renderSettingsNotes();
        });
      }
      if (els.setNav) {
        els.setNav.addEventListener('click', (e) => {
          const btn = e.target.closest('.set-nav-item');
          if (btn && btn.dataset.set) setSettingsSection(btn.dataset.set);
        });
      }

    // 运行参数抽屉
    if (els.btnRunParams) {
      els.btnRunParams.setAttribute('aria-expanded', 'false');
      els.btnRunParams.addEventListener('click', () => {
        if (els.runParamsDrawer && !els.runParamsDrawer.hidden) closeRunParams();
        else openRunParams();
      });
    }
    for (const b of [els.btnRpClose, els.btnRpCancel]) {
      if (b) b.addEventListener('click', () => closeRunParams());
    }
    if (els.runParamsScrim) els.runParamsScrim.addEventListener('click', () => closeRunParams());
    if (els.btnRpPresetFast) els.btnRpPresetFast.addEventListener('click', () => applyRpPreset('fast'));
    if (els.btnRpPresetDeep) els.btnRpPresetDeep.addEventListener('click', () => applyRpPreset('deep'));
    if (els.btnRpResetDefault) els.btnRpResetDefault.addEventListener('click', () => applyRpPreset('fast'));
    if (els.btnRpSave) els.btnRpSave.addEventListener('click', saveRunParams);
    if (els.rpCtx) els.rpCtx.addEventListener('input', () => { syncCtxChips(); updateRpSaveLabel(); });
    if (els.btnRpCtxNative) {
      els.btnRpCtxNative.addEventListener('click', () => {
        const mi = getRpModelInfo();
        const nc = Number(mi.nativeCtx) || 0;
        els.rpCtx.value = String(nc);
        syncCtxChips();
        updateRpSaveLabel();
        setRpStatus(nc > 0 ? `已填入模型原生上下文 ${nc}` : '该模型未标注原生上下文，已填入 0（启动时自动解析）', false);
      });
    }
    if (els.runParamsDrawer) {
      for (const chip of els.runParamsDrawer.querySelectorAll('.rp-ctx-chip[data-ctx]')) {
        chip.addEventListener('click', () => {
          els.rpCtx.value = chip.dataset.ctx;
          syncCtxChips();
          updateRpSaveLabel();
        });
      }
      els.runParamsDrawer.addEventListener('input', (e) => {
        if ([els.rpTemp, els.rpTopP, els.rpRepeatPenalty].includes(e.target)) syncRpLiveLabels();
        if (e.target === els.rpThreads) updateRpThreadsTip();
        updateRpSaveLabel();
      });
      els.runParamsDrawer.addEventListener('change', (e) => {
        if (e.target === els.rpThreads) updateRpThreadsTip();
        updateRpSaveLabel();
      });
    }


    // 设置：端口
    els.inputPort.addEventListener('input', () => {
      ctx.setPortDirty(true);
    });
    els.inputPort.addEventListener('keydown', (e) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        els.btnPortSave.click();
      } else if (e.key === 'Escape') {
        e.stopPropagation();
        ctx.setPortDirty(false);
        els.inputPort.value = String(ctx.getShownPort());
        els.inputPort.blur();
      }
    });
    els.btnPortSave.addEventListener('click', async () => {
      const r = await api.setPort(els.inputPort.value);
      ctx.applyInfo(r.info);
      if (r.ok) {
        ctx.setPortDirty(false);
        els.inputPort.value = String((r.info && r.info.settings && r.info.settings.port) || ctx.getShownPort());
        if (r.message) toast(r.message);
        if (r.info.state && r.info.state.status === 'running') ctx.refreshModels(true);
      } else {
        ctx.setPortDirty(false);
        els.inputPort.value = String((r.info && r.info.settings && r.info.settings.port) || ctx.getShownPort());
        toast(r.message || '端口无效', true);
      }
    });

    // 设置：模型目录 / llama.exe
    els.btnPickModels.addEventListener('click', () => ctx.pickModelsDirFlow());
    els.btnOpenModels.addEventListener('click', () => ctx.openModelsDirFlow());
    els.btnPickExe.addEventListener('click', async () => {
      const r = await api.pickExe();
      if (!r) return;
      ctx.applyInfo(r.info);
      toast(r.info.llama ? 'llama.exe 已更新' : '未找到有效的 llama.exe', !r.info.llama);
    });
    els.btnRevealExe.addEventListener('click', async () => {
      const ok = await api.revealExe();
      if (!ok) toast('没有找到 llama.exe', true);
    });

    // 设置：推理参数
    els.inputCtx.addEventListener('change', async () => {
      if (!ctx.getInfo()) return;
      const curInfo = ctx.getInfo();
      const raw = els.inputCtx.value.trim();
      const n = Number(raw);
      if (raw === '' || !Number.isInteger(n) || n < 0 || n > 1048576) {
        els.inputCtx.value = String(curInfo.settings.ctxSize);
        toast('上下文长度需为 0–1048576 的整数（0 = 跟随模型原生上下文）', true);
        return;
      }
      if (n === curInfo.settings.ctxSize) return;
      await onUpdateSettings({ ctxSize: n });
    });
    els.selectGpu.addEventListener('change', async () => {
      const chosen = els.selectGpu.value;
      const r = await onUpdateSettings({ gpuLayers: chosen });
      const curInfo = ctx.getInfo();
      if (curInfo) syncGpuControls(r && r.ok === false ? curInfo.settings : { ...((curInfo && curInfo.settings) || {}), gpuLayers: chosen });
    });
    els.inputTemp.addEventListener('input', () => {
      els.tempVal.textContent = Number(els.inputTemp.value).toFixed(2);
    });
    els.inputTemp.addEventListener('change', async () => {
      await onUpdateSettings({ temperature: Number(els.inputTemp.value) });
    });
    els.inputSystem.addEventListener('change', async () => {
      await onUpdateSettings({ systemPrompt: els.inputSystem.value });
    });
    els.toggleAutoStart.addEventListener('change', async () => {
      await onUpdateSettings({ autoStart: els.toggleAutoStart.checked });
    });

    // 外观主题分段控件（第三轮 B · L2）：点击即保存 settings.theme → 主进程切 nativeTheme → applyInfo 回写 dataset.theme
    if (els.themeSeg) {
      els.themeSeg.addEventListener('click', async (e) => {
        const btn = e.target && e.target.closest ? e.target.closest('button[data-theme-opt]') : null;
        if (!btn || btn.disabled) return;
        const val = btn.dataset.themeOpt;
        if (!THEME_MODES.includes(val) || val === themeMode) return;
        await onUpdateSettings({ theme: val });
      });
    }

    // 日志
    els.btnClearLogs.addEventListener('click', async () => {
      await api.clearLogs();
      loadLogs([]);
    });

    }

    bindThemeWatcher();
    if (api.onLog) api.onLog((entry) => appendLog(entry));
    if (api.onLogsCleared) api.onLogsCleared(() => loadLogs([]));
    bindSettingsEvents();

    return {
      setSettingsSection,
      renderSettingsNotes,
      openSettings,
      closeSettings,
      applyTheme,
      bindThemeWatcher,
      loadLogs,
      appendLog,
      openRunParams,
      closeRunParams,
      syncGpuControls,
      syncRunParamsLiveFromInfo,
      saveRunParams,
      applyRpPreset
    };
  });
})();

