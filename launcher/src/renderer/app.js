(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const api = window.launcher;

  const els = {
    brandSub: $('brandSub'),
    heroPanel: $('heroPanel'),
    statusBadge: $('statusBadge'),
    statusText: $('statusText'),
    heroTitle: $('heroTitle'),
    heroDesc: $('heroDesc'),
    btnToggle: $('btnToggle'),
    btnToggleLabel: $('btnToggleLabel'),
    btnWebui: $('btnWebui'),
    valUrl: $('valUrl'),
    valModels: $('valModels'),
    orbitState: $('orbitState'),
    orbitCap: $('orbitCap'),
    inputPort: $('inputPort'),
    btnPortSave: $('btnPortSave'),
    portTip: $('portTip'),
    btnOpenModels: $('btnOpenModels'),
    valModelsDir: $('valModelsDir'),
    btnPickModels: $('btnPickModels'),
    modelChip: $('modelChip'),
    btnRevealExe: $('btnRevealExe'),
    valExe: $('valExe'),
    btnPickExe: $('btnPickExe'),
    exeChip: $('exeChip'),
    logView: $('logView'),
    logCount: $('logCount'),
    btnClearLogs: $('btnClearLogs'),
    toast: $('toast'),
    winMin: $('winMin'),
    winMax: $('winMax'),
    winClose: $('winClose')
  };

  let state = { status: 'stopped', port: 9931, pid: null, external: false, url: '', message: '', startedAt: 0, canStop: false };
  let shownPort = 9931;
  let shownModels = { dir: '', exists: false, files: [] };
  let logTotal = 0;

  const MAX_LOG_DOM = 800;

  // ------------------------------------------------------------------
  // 小工具
  // ------------------------------------------------------------------

  const pad2 = (n) => String(n).padStart(2, '0');
  const fmtClock = (ts) => {
    const d = new Date(ts);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  };
  const fmtDur = (ms) => {
    let s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600);
    s -= h * 3600;
    const m = Math.floor(s / 60);
    s -= m * 60;
    return `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
  };
  const fmtSize = (bytes) => {
    if (!bytes) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let v = bytes;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i += 1;
    }
    return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
  };

  let toastTimer = 0;
  function toast(message, isError = false) {
    if (!message) return;
    els.toast.textContent = message;
    els.toast.classList.toggle('is-error', !!isError);
    els.toast.classList.add('is-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove('is-show'), 2400);
  }

  const STATUS_META = {
    stopped: {
      badge: '待机',
      title: '服务未启动',
      desc: '点击「一键启动」，拉起 llama.cpp 本地推理服务。',
      toggle: '一键启动',
      orbitCap: '待机'
    },
    starting: {
      badge: '启动中',
      title: '正在启动服务…',
      desc: '正在拉起 llama-server 路由服务…',
      toggle: '启动中…',
      orbitCap: '启动中'
    },
    running: {
      badge: '运行中',
      title: '服务运行中',
      desc: '路由服务已就绪，打开 WebUI 即可对话。',
      toggle: '停止服务',
      orbitCap: '运行中'
    },
    stopping: {
      badge: '停止中',
      title: '正在停止服务…',
      desc: '正在结束 llama 进程，稍候即可重新启动。',
      toggle: '正在停止…',
      orbitCap: '停止中'
    },
    error: {
      badge: '异常',
      title: '启动失败',
      desc: '请查看下方日志了解原因。',
      toggle: '重新启动',
      orbitCap: '异常'
    }
  };

  // ------------------------------------------------------------------
  // 状态渲染
  // ------------------------------------------------------------------

  function currentUrl() {
    if (state.status === 'running' && state.url) return state.url;
    return `http://127.0.0.1:${shownPort}`;
  }

  function applyState(next) {
    if (!next) return;
    state = next;
    const status = STATUS_META[state.status] ? state.status : 'stopped';
    const meta = STATUS_META[status];

    els.heroPanel.dataset.status = status;
    els.statusBadge.dataset.status = status;
    els.statusText.textContent = meta.badge;
    els.heroTitle.textContent = meta.title;
    els.heroDesc.textContent = status === 'error' && state.message ? state.message : status === 'running' && state.external ? state.message : meta.desc;

    // 主按钮
    els.btnToggleLabel.textContent = meta.toggle;
    els.btnToggle.className = 'btn ' + (status === 'running' ? 'btn-danger-ghost' : 'btn-primary');
    els.btnToggle.disabled = status === 'starting' || status === 'stopping';

    // WebUI 按钮
    els.btnWebui.className = 'btn ' + (status === 'running' ? 'btn-primary' : 'btn-ghost');
    els.btnWebui.disabled = status !== 'running';

    // 底部字段
    els.valUrl.textContent = currentUrl();

    // 轨道
    els.orbitCap.textContent = status === 'running' && state.external ? '已接管' : meta.orbitCap;
    if (status !== 'running') {
      els.orbitState.classList.remove('is-timer');
      els.orbitState.textContent = status === 'error' ? 'ERR' : 'OFF';
    } else {
      tickUptime();
    }
  }

  function tickUptime() {
    if (state.status === 'running' && state.startedAt) {
      els.orbitState.classList.add('is-timer');
      els.orbitState.textContent = fmtDur(Date.now() - state.startedAt);
    }
  }

  // ------------------------------------------------------------------
  // 配置信息渲染
  // ------------------------------------------------------------------

  function applyInfo(info) {
    if (!info) return;

    // 品牌副标
    const tag = info.llama && info.llama.tag ? info.llama.tag : '';
    els.brandSub.textContent = `llama.cpp${tag ? ' ' + tag : ''} · Vulkan ×64 · 本机推理`;

    // 端口
    shownPort = info.settings.port;
    if (document.activeElement !== els.inputPort && !portDirty) {
      els.inputPort.value = String(info.settings.port);
    }

    // 模型目录
    shownModels = info.models || { dir: '', exists: false, files: [] };
    const dir = shownModels.dir;
    els.valModelsDir.textContent = dir || '未设置 — 选择一个存放 .gguf 的文件夹';
    els.valModelsDir.title = dir || '';
    els.valModelsDir.classList.toggle('is-empty', !dir);

    const n = shownModels.files.length;
    els.modelChip.className = 'chip';
    if (!dir) {
      els.modelChip.textContent = '未设置';
      els.modelChip.title = '';
    } else if (!shownModels.exists) {
      els.modelChip.textContent = '目录不存在';
      els.modelChip.classList.add('is-bad');
      els.modelChip.title = dir;
    } else if (n === 0) {
      els.modelChip.textContent = '0 个模型';
      els.modelChip.classList.add('is-warn');
      els.modelChip.title = '目录里还没有 .gguf 模型文件';
    } else {
      els.modelChip.textContent = `${n} 个模型`;
      els.modelChip.classList.add('is-ok');
      els.modelChip.title = shownModels.files.map((f) => `${f.name}（${fmtSize(f.size)}）`).join('\n');
    }

    if (n > 0) {
      els.valModels.textContent = shownModels.files[0].name;
      els.valModels.title = shownModels.files.map((f) => `${f.name}（${fmtSize(f.size)}）`).join('\n');
    } else {
      els.valModels.textContent = '未发现模型';
      els.valModels.title = '';
    }

    // llama.exe
    if (info.llama) {
      els.valExe.textContent = info.llama.exe;
      els.valExe.title = info.llama.exe;
      els.valExe.classList.remove('is-empty');
      const sourceLabel = info.llama.source === 'custom' ? '自定义' : '内置';
      els.exeChip.textContent = `${info.llama.tag || 'llama.cpp'} · ${sourceLabel}`;
      els.exeChip.className = 'chip is-ok';
      els.exeChip.title = info.llama.version || '';
    } else {
      els.valExe.textContent = '未找到 llama.exe — 点击「更换…」指定位置';
      els.valExe.title = '';
      els.valExe.classList.add('is-empty');
      els.exeChip.textContent = '缺失';
      els.exeChip.className = 'chip is-bad';
      els.exeChip.title = '';
    }

    // 状态栏里的模型字段与端口可能变化
    els.valUrl.textContent = currentUrl();
  }

  // ------------------------------------------------------------------
  // 日志
  // ------------------------------------------------------------------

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

  function stickToBottom() {
    els.logView.scrollTop = els.logView.scrollHeight;
  }

  function isNearBottom() {
    return els.logView.scrollHeight - els.logView.scrollTop - els.logView.clientHeight < 48;
  }

  function removeLogEmpty() {
    const empty = els.logView.querySelector('.log-empty');
    if (empty) empty.remove();
  }

  function showLogEmpty() {
    els.logView.textContent = '';
    const empty = document.createElement('div');
    empty.className = 'log-empty';
    empty.textContent = '点击「一键启动」后，llama-server 的输出会出现在这里';
    els.logView.append(empty);
  }

  function appendLog(entry) {
    removeLogEmpty();
    const stick = isNearBottom();
    els.logView.append(logLineElement(entry));
    while (els.logView.children.length > MAX_LOG_DOM) els.logView.firstElementChild.remove();
    logTotal += 1;
    els.logCount.textContent = `${logTotal} 行`;
    if (stick) stickToBottom();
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
    stickToBottom();
  }

  // ------------------------------------------------------------------
  // 交互
  // ------------------------------------------------------------------

  let portDirty = false;

  async function refreshInfo() {
    const info = await api.info();
    applyInfo(info);
    return info;
  }

  function bindEvents() {
    // 窗口控制
    els.winMin.addEventListener('click', () => api.win.minimize());
    els.winMax.addEventListener('click', () => api.win.maximize());
    els.winClose.addEventListener('click', () => api.win.close());

    // 主按钮：启动 / 停止
    els.btnToggle.addEventListener('click', async () => {
      if (els.btnToggle.disabled) return;
      if (state.status === 'running') {
        applyState(await api.stop());
      } else if (state.status === 'stopped' || state.status === 'error') {
        applyState(await api.start());
      }
    });

    // 打开 WebUI
    els.btnWebui.addEventListener('click', async () => {
      if (els.btnWebui.disabled) return;
      try {
        await api.openWebui();
      } catch (err) {
        toast(`打不开 WebUI：${err.message}`, true);
      }
    });

    // 端口
    els.inputPort.addEventListener('input', () => {
      portDirty = true;
    });
    els.inputPort.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        els.btnPortSave.click();
      }
      if (e.key === 'Escape') {
        portDirty = false;
        els.inputPort.value = String(shownPort);
        els.inputPort.blur();
      }
    });
    els.btnPortSave.addEventListener('click', async () => {
      const r = await api.setPort(els.inputPort.value);
      applyInfo(r.info);
      if (r.ok) {
        portDirty = false;
        els.inputPort.value = String(r.info.settings.port);
        toast(r.message || '端口已保存');
      } else {
        toast(r.message || '端口无效', true);
      }
    });

    // 模型目录
    els.btnPickModels.addEventListener('click', async () => {
      const r = await api.pickModelsDir();
      if (!r) return;
      applyInfo(r.info);
      toast('模型目录已更新');
    });
    els.btnOpenModels.addEventListener('click', async () => {
      const dir = await api.openModelsDir();
      toast(`已打开：${dir}`);
    });

    // llama.exe
    els.btnPickExe.addEventListener('click', async () => {
      const r = await api.pickExe();
      if (!r) return;
      applyInfo(r.info);
      toast(r.info.llama ? 'llama.exe 已更新' : '未找到有效的 llama.exe', !r.info.llama);
    });
    els.btnRevealExe.addEventListener('click', async () => {
      const ok = await api.revealExe();
      if (!ok) toast('没有找到 llama.exe', true);
    });

    // 日志
    els.btnClearLogs.addEventListener('click', async () => {
      await api.clearLogs();
      loadLogs([]);
    });
  }

  // ------------------------------------------------------------------
  // 启动
  // ------------------------------------------------------------------

  async function init() {
    bindEvents();

    api.onState((s) => applyState(s));
    api.onLog((entry) => appendLog(entry));
    api.onLogsCleared(() => loadLogs([]));

    let info = null;
    try {
      info = await api.info();
    } catch (err) {
      console.error('app:info failed', err);
    }

    if (info) {
      applyInfo(info);
      loadLogs(info.logs);
      applyState(info.state);
    }

    setInterval(tickUptime, 500);
  }

  window.addEventListener('DOMContentLoaded', init);
})();