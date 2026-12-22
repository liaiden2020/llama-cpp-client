(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const api = window.launcher;
  const core = window.ChatCore;

  const STORAGE_CONVS = 'llamaLauncher.conversations.v2';
  const STORAGE_MODEL = 'llamaLauncher.model.v2';

  const els = {
    brandSub: $('brandSub'),
    topStatus: $('topStatus'),
    topStatusText: $('topStatusText'),
    btnSettings: $('btnSettings'),
    winMin: $('winMin'),
    winMax: $('winMax'),
    winClose: $('winClose'),

    btnNewChat: $('btnNewChat'),
    convCount: $('convCount'),
    convList: $('convList'),
    serviceCard: $('serviceCard'),
    svcStatus: $('svcStatus'),
    svcUptime: $('svcUptime'),
    svcUrl: $('svcUrl'),
    btnSvcToggle: $('btnSvcToggle'),
    btnOpenLogs: $('btnOpenLogs'),

    btnModelPicker: $('btnModelPicker'),
    modelDot: $('modelDot'),
    modelName: $('modelName'),
    modelMenu: $('modelMenu'),
    btnClearChat: $('btnClearChat'),
    btnWebui: $('btnWebui'),
    chatBanner: $('chatBanner'),
    bannerText: $('bannerText'),
    bannerAction: $('bannerAction'),

    messages: $('messages'),
    emptyState: $('emptyState'),
    emptySub: $('emptySub'),
    suggestGrid: $('suggestGrid'),
    msgStream: $('msgStream'),

    input: $('input'),
    btnSend: $('btnSend'),
    composerHint: $('composerHint'),
    genParams: $('genParams'),

    drawerScrim: $('drawerScrim'),
    settingsDrawer: $('settingsDrawer'),
    btnCloseDrawer: $('btnCloseDrawer'),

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

    inputCtx: $('inputCtx'),
    selectGpu: $('selectGpu'),
    inputTemp: $('inputTemp'),
    tempVal: $('tempVal'),
    inputSystem: $('inputSystem'),
    toggleAutoStart: $('toggleAutoStart'),

    logCount: $('logCount'),
    logView: $('logView'),
    btnClearLogs: $('btnClearLogs'),

    aboutApp: $('aboutApp'),
    aboutLlama: $('aboutLlama'),
    btnWebui2: $('btnWebui2'),

    toast: $('toast')
  };

  // ------------------------------------------------------------------
  // 应用状态
  // ------------------------------------------------------------------

  let info = null;
  let service = { status: 'stopped', port: 9931, url: '', startedAt: 0, message: '', external: false, canStop: false };
  let models = [];
  let modelsSig = '';
  let conversations = [];
  let activeId = '';
  let selectedModel = '';
  let stream = null; // { convId, msg, controller }
  let streamRenderQueued = false;
  let shownPort = 9931;
  let portDirty = false;
  let modelMenuOpen = false;
  let lastFocusBeforeDrawer = null;
  let lastStatus = '';
  let logTotal = 0;
  let toastTimer = 0;
  let modelsTimer = null;

  const MAX_LOG_DOM = 800;

  // ------------------------------------------------------------------
  // 小工具
  // ------------------------------------------------------------------

  const pad2 = (n) => String(n).padStart(2, '0');
  const fmtClock = (ts) => {
    const d = new Date(ts);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  };

  function toast(message, isError = false) {
    if (!message) return;
    els.toast.textContent = message;
    els.toast.classList.toggle('is-error', !!isError);
    els.toast.classList.add('is-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove('is-show'), 2600);
  }

  async function copyText(text) {
    try {
      await api.copyText(text);
      return true;
    } catch {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        toast('复制失败', true);
        return false;
      }
    }
  }

  function storageGet(key) {
    try {
      return localStorage.getItem(key) || '';
    } catch {
      return '';
    }
  }

  function storageSet(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      /* 存储不可用时忽略 */
    }
  }

  // ------------------------------------------------------------------
  // 会话
  // ------------------------------------------------------------------

  function loadConversations() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_CONVS) || '[]');
      conversations = Array.isArray(raw)
        ? raw.filter((c) => c && typeof c.id === 'string' && Array.isArray(c.messages)).map((c) => ({ ...c, messages: Array.isArray(c.messages) ? c.messages : [] }))
        : [];
    } catch {
      conversations = [];
    }
  }

  function saveConversations() {
    try {
      localStorage.setItem(STORAGE_CONVS, JSON.stringify(conversations.slice(0, 80)));
    } catch (err) {
      console.warn('保存会话失败', err);
    }
  }

  const activeConv = () => conversations.find((c) => c.id === activeId) || null;
  const newConvId = () => `c_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

  function renderConversations() {
    els.convList.textContent = '';
    els.convCount.textContent = String(conversations.length);
    if (!conversations.length) {
      const empty = document.createElement('div');
      empty.className = 'conv-empty';
      empty.textContent = '还没有会话。发送第一条消息后，会话会保存在这里。';
      els.convList.append(empty);
      return;
    }
    const frag = document.createDocumentFragment();
    for (const conv of conversations) {
      const item = document.createElement('div');
      item.className = 'conv-item' + (conv.id === activeId ? ' is-active' : '');
      item.dataset.id = conv.id;
      item.setAttribute('role', 'listitem');
      item.tabIndex = 0;

      const title = document.createElement('span');
      title.className = 'conv-title';
      title.textContent = conv.title || '新对话';
      title.title = conv.title || '新对话';

      const del = document.createElement('button');
      del.className = 'conv-del';
      del.type = 'button';
      del.dataset.del = '1';
      del.title = '删除会话';
      del.setAttribute('aria-label', '删除会话');
      del.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M5.5 5.5l13 13M18.5 5.5l-13 13"/></svg>';

      item.append(title, del);
      frag.append(item);
    }
    els.convList.append(frag);
  }

  function selectConversation(id) {
    if (stream) {
      toast('正在生成回复，请先停止生成再切换会话');
      return;
    }
    if (id === activeId) return;
    activeId = id;
    const conv = activeConv();
    if (conv && conv.modelId && models.some((m) => m.id === conv.modelId)) {
      selectedModel = conv.modelId;
      storageSet(STORAGE_MODEL, selectedModel);
      renderModelUI();
    }
    renderConversations();
    renderMessages();
    updateComposer();
    scrollMessagesToBottom();
  }

  function deleteConversation(id) {
    if (stream) {
      toast('正在生成回复，请先停止生成');
      return;
    }
    conversations = conversations.filter((c) => c.id !== id);
    if (activeId === id) activeId = '';
    saveConversations();
    renderConversations();
    renderMessages();
    updateComposer();
    toast('已删除会话');
  }

  function startNewChat() {
    if (stream) {
      toast('正在生成回复，请先停止生成');
      return;
    }
    activeId = '';
    renderConversations();
    renderMessages();
    updateComposer();
    els.input.focus();
  }

  function clearActiveChat() {
    if (stream) {
      toast('正在生成回复，请先停止生成');
      return;
    }
    const conv = activeConv();
    if (!conv || !conv.messages.length) {
      toast('当前没有可清空的对话');
      return;
    }
    conversations = conversations.filter((c) => c.id !== conv.id);
    activeId = '';
    saveConversations();
    renderConversations();
    renderMessages();
    updateComposer();
    toast('已清空当前对话');
  }

  // ------------------------------------------------------------------
  // 模型列表（/v1/models，router 模式返回目录里的全部 gguf）
  // ------------------------------------------------------------------

  const modelStatusLabel = (s) => (s === 'loaded' ? '已加载' : s === 'loading' ? '加载中' : s === 'failed' ? '加载失败' : '未加载');
  const currentModel = () => models.find((m) => m.id === selectedModel) || null;

  function reconcileModel() {
    if (!models.length) {
      selectedModel = '';
      return;
    }
    const conv = activeConv();
    const candidates = [conv && conv.modelId, selectedModel, storageGet(STORAGE_MODEL), models[0].id];
    for (const c of candidates) {
      if (c && models.some((m) => m.id === c)) {
        selectedModel = c;
        return;
      }
    }
    selectedModel = models[0].id;
  }

  function setSelectedModel(id) {
    selectedModel = id;
    storageSet(STORAGE_MODEL, id);
    const conv = activeConv();
    if (conv) {
      conv.modelId = id;
      saveConversations();
    }
    renderModelUI();
    updateComposer();
  }

  function renderModelUI() {
    const model = currentModel();
    document.body.dataset.models = String(models.length);
    if (!model) {
      els.modelName.textContent = service.status === 'running' ? '未发现模型' : '未选择模型';
      els.modelDot.dataset.status = 'none';
      els.modelName.title = '';
    } else {
      els.modelName.textContent = model.id;
      els.modelDot.dataset.status = model.status || 'unloaded';
      els.modelName.title = `${model.id} · ${modelStatusLabel(model.status)}`;
    }
    if (modelMenuOpen) renderModelMenu();
  }

  function renderModelMenu() {
    els.modelMenu.textContent = '';
    if (!models.length) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'm-manage';
      item.textContent = service.status === 'running' ? '未发现模型 — 打开「设置 → 模型目录」' : '服务未启动 — 先启动服务';
      item.addEventListener('click', () => {
        closeModelMenu();
        openSettings();
      });
      els.modelMenu.append(item);
      return;
    }
    const frag = document.createDocumentFragment();
    for (const m of models) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'm-item' + (m.id === selectedModel ? ' is-selected' : '');
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', m.id === selectedModel ? 'true' : 'false');
      btn.dataset.model = m.id;

      const dot = document.createElement('span');
      dot.className = 'model-dot';
      dot.dataset.status = m.status || 'unloaded';
      const name = document.createElement('span');
      name.className = 'm-name';
      name.textContent = m.id;
      name.title = m.id;
      const st = document.createElement('span');
      st.className = 'm-status is-' + (m.status || 'unloaded');
      st.textContent = modelStatusLabel(m.status);

      btn.append(dot, name, st);
      frag.append(btn);
    }
    const sep = document.createElement('div');
    sep.className = 'm-sep';
    frag.append(sep);
    const manage = document.createElement('button');
    manage.type = 'button';
    manage.className = 'm-manage';
    manage.textContent = '管理模型目录…';
    manage.addEventListener('click', () => {
      closeModelMenu();
      openSettings();
    });
    frag.append(manage);
    els.modelMenu.append(frag);
  }

  function openModelMenu() {
    modelMenuOpen = true;
    els.modelMenu.hidden = false;
    els.btnModelPicker.setAttribute('aria-expanded', 'true');
    renderModelMenu();
  }

  function closeModelMenu() {
    if (!modelMenuOpen) return;
    modelMenuOpen = false;
    els.modelMenu.hidden = true;
    els.btnModelPicker.setAttribute('aria-expanded', 'false');
  }

  async function fetchModels() {
    if (service.status !== 'running') return [];
    const base = service.url || `http://127.0.0.1:${service.port}`;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4000);
      let res;
      try {
        res = await fetch(base + '/v1/models', { signal: ctrl.signal, cache: 'no-store' });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      return (data.data || []).map((m) => ({
        id: m.id,
        status: (m.status && m.status.value) || 'unloaded'
      }));
    } catch (err) {
      console.warn('[models] 获取模型列表失败', err);
      return null;
    }
  }

  async function refreshModels() {
    if (service.status !== 'running') {
      if (models.length) {
        models = [];
        modelsSig = '';
        reconcileModel();
        renderModelUI();
        updateBanner();
        updateComposer();
      }
      return;
    }
    const list = await fetchModels();
    if (list === null) return; // 拉取失败：保留上次结果
    if (service.status !== 'running') return; // 回来时服务已停，丢弃过期结果
    const sig = JSON.stringify(list);
    if (sig === modelsSig) return;
    modelsSig = sig;
    models = list;
    reconcileModel();
    renderModelUI();
    updateBanner();
    updateComposer();
  }

  // ------------------------------------------------------------------
  // 状态 / 提示条 / 输入区
  // ------------------------------------------------------------------

  const STATUS_BADGE = { stopped: '待机', starting: '启动中', running: '运行中', stopping: '停止中', error: '异常' };

  function applyState(next) {
    if (!next) return;
    service = next;
    const status = STATUS_BADGE[service.status] ? service.status : 'stopped';
    document.body.dataset.service = status;

    els.topStatus.dataset.status = status;
    els.topStatusText.textContent = STATUS_BADGE[status];

    els.serviceCard.dataset.status = status;
    els.svcStatus.textContent = STATUS_BADGE[status];
    els.svcUrl.textContent = service.url || `http://127.0.0.1:${service.port || shownPort}`;

    if (status === 'running') els.btnSvcToggle.textContent = '停止服务';
    else if (status === 'starting') els.btnSvcToggle.textContent = '启动中…';
    else if (status === 'stopping') els.btnSvcToggle.textContent = '停止中…';
    else if (status === 'error') els.btnSvcToggle.textContent = '重试启动';
    else els.btnSvcToggle.textContent = '启动服务';
    const externalRunning = status === 'running' && service.external;
    els.btnSvcToggle.disabled = status === 'starting' || status === 'stopping' || externalRunning;
    els.btnSvcToggle.title = externalRunning ? '当前为接管的已运行服务，本客户端不负责停止' : '';

    if (status === 'running' && lastStatus !== 'running') refreshModels();
    if (status !== 'running' && lastStatus === 'running') {
      models = [];
      modelsSig = '';
      reconcileModel();
      renderModelUI();
    }
    lastStatus = status;

    if (status !== 'running') els.svcUptime.textContent = '';
    else tickUptime();

    updateBanner();
    updateComposer();
  }

  function tickUptime() {
    if (service.status === 'running' && service.startedAt) {
      els.svcUptime.textContent = core.formatDuration(Date.now() - service.startedAt);
    }
  }

  function updateBanner() {
    const status = service.status;
    let kind = 'info';
    let text = '';
    let action = '';
    let actionLabel = '';
    if (status === 'stopped') {
      text = '服务未启动 — 启动 llama 服务后即可开始对话';
      action = 'start';
      actionLabel = '启动服务';
    } else if (status === 'starting') {
      text = '正在启动 llama 服务…';
    } else if (status === 'stopping') {
      text = '正在停止服务…';
    } else if (status === 'error') {
      kind = 'error';
      text = service.message ? `服务异常：${service.message}` : '服务启动失败，请查看运行日志';
      action = 'start';
      actionLabel = '重试启动';
    } else if (status === 'running' && models.length === 0) {
      kind = 'warn';
      text = '未发现模型 — 请在「设置 → 模型目录」选择存放 .gguf 的文件夹';
      action = 'settings';
      actionLabel = '打开设置';
    }
    if (!text) {
      els.chatBanner.hidden = true;
      return;
    }
    els.chatBanner.hidden = false;
    els.chatBanner.dataset.kind = kind;
    els.bannerText.textContent = text;
    els.bannerAction.hidden = !action;
    els.bannerAction.dataset.action = action;
    els.bannerAction.textContent = actionLabel;
  }

  function updateGenParams() {
    const s = (info && info.settings) || {};
    const temp = typeof s.temperature === 'number' ? s.temperature : 0.8;
    els.genParams.textContent = `温度 ${temp.toFixed(2)} · 上下文 ${s.ctxSize ? s.ctxSize : '默认'}`;
  }

  function updateComposer() {
    const isStreaming = !!stream;
    els.btnSend.classList.toggle('is-stop', isStreaming);
    els.btnSend.setAttribute('aria-label', isStreaming ? '停止生成' : '发送');
    els.btnSend.title = isStreaming ? '停止生成' : '发送';
    els.btnSend.disabled = isStreaming ? false : !(service.status === 'running' && !!selectedModel && els.input.value.trim().length > 0);

    const ready = service.status === 'running';
    if (!ready) els.input.placeholder = '服务未启动 — 点击左侧「启动服务」';
    else if (!selectedModel) els.input.placeholder = '未发现模型 — 请先在「设置 → 模型目录」添加 .gguf 模型';
    else els.input.placeholder = '输入消息，Enter 发送 · Shift+Enter 换行';
    els.composerHint.textContent = isStreaming ? '正在生成回复…' : '本地推理 · 对话仅保存在本机';

    const usable = ready && !!selectedModel && !isStreaming;
    for (const card of els.suggestGrid.querySelectorAll('.suggest-card')) card.disabled = !usable;

    const modelReady = ready && !!selectedModel;
    if (modelReady) els.emptySub.textContent = '本地模型已就绪，所有对话只保存在这台电脑上。';
    else if (ready) els.emptySub.textContent = '先到「设置 → 模型目录」选择存放 .gguf 的文件夹，回来就能开始对话。';
    else els.emptySub.textContent = '启动 llama 服务后，就能在这里和本地模型对话。';

    updateGenParams();
  }

  // ------------------------------------------------------------------
  // 消息渲染
  // ------------------------------------------------------------------

  function buildReasoningEl(text) {
    const d = document.createElement('details');
    d.className = 'reasoning';
    const s = document.createElement('summary');
    s.textContent = '思考过程';
    const body = document.createElement('div');
    body.className = 'reasoning-body';
    body.textContent = text;
    d.append(s, body);
    return d;
  }

  function buildMessageEl(msg, idx) {
    if (msg.role === 'user') {
      const row = document.createElement('div');
      row.className = 'msg msg-user';
      row.dataset.idx = String(idx);
      const bubble = document.createElement('div');
      bubble.className = 'msg-bubble';
      bubble.textContent = msg.content;
      row.append(bubble);
      return row;
    }

    const isStreaming = !!(stream && stream.msg === msg);
    const row = document.createElement('div');
    row.className = 'msg msg-assistant' + (isStreaming ? ' is-streaming' : '');
    row.dataset.idx = String(idx);

    const avatar = document.createElement('div');
    avatar.className = 'msg-avatar';
    const aimg = document.createElement('img');
    aimg.src = '../assets/icon-64.png';
    aimg.alt = '';
    aimg.draggable = false;
    avatar.append(aimg);

    const main = document.createElement('div');
    main.className = 'msg-main';

    const meta = document.createElement('div');
    meta.className = 'msg-meta';
    const mModel = document.createElement('span');
    mModel.className = 'm-model';
    mModel.textContent = msg.model || '';
    const mTime = document.createElement('span');
    mTime.textContent = fmtClock(msg.ts);
    meta.append(mModel, mTime);
    if (msg.tps) {
      const t = document.createElement('span');
      t.className = 'mono';
      t.textContent = `${Number(msg.tps).toFixed(1)} tok/s`;
      meta.append(t);
    }
    main.append(meta);

    if (msg.reasoning) main.append(buildReasoningEl(msg.reasoning));

    const content = document.createElement('div');
    content.className = 'msg-content';
    if (isStreaming && !msg.content && !msg.reasoning) {
      content.innerHTML = '<span class="typing" aria-label="正在生成"><i></i><i></i><i></i></span>';
    } else {
      content.innerHTML = core.renderMarkdown(msg.content || '');
    }
    main.append(content);

    if (msg.error) {
      const err = document.createElement('div');
      err.className = 'msg-error';
      err.textContent = msg.error;
      main.append(err);
    }
    if (msg.stopped) {
      const st = document.createElement('div');
      st.className = 'msg-stopped';
      st.textContent = '已停止生成';
      main.append(st);
    }

    if (msg.content && !isStreaming) {
      const actions = document.createElement('div');
      actions.className = 'msg-actions';
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'msg-action';
      copy.dataset.copy = '1';
      copy.innerHTML =
        '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="8" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg><span>复制</span>';
      actions.append(copy);
      main.append(actions);
    }

    row.append(avatar, main);
    return row;
  }

  function renderMessages() {
    const conv = activeConv();
    const hasMsgs = !!(conv && conv.messages.length);
    els.emptyState.hidden = hasMsgs;
    els.msgStream.textContent = '';
    if (!hasMsgs) return;
    const frag = document.createDocumentFragment();
    conv.messages.forEach((msg, idx) => frag.append(buildMessageEl(msg, idx)));
    els.msgStream.append(frag);
  }

  const isNearBottom = () => els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight < 90;
  function scrollMessagesToBottom() {
    els.messages.scrollTop = els.messages.scrollHeight;
  }

  function updateStreamingMessageDom() {
    if (!stream) return;
    const conv = activeConv();
    if (!conv || conv.id !== stream.convId) return;
    const row = els.msgStream.querySelector('.msg-assistant.is-streaming');
    if (!row) return;
    const stick = isNearBottom();
    const msg = stream.msg;

    let reasoningEl = row.querySelector('.reasoning');
    const content = row.querySelector('.msg-content');
    if (msg.reasoning && !reasoningEl && content) {
      reasoningEl = buildReasoningEl(msg.reasoning);
      content.parentNode.insertBefore(reasoningEl, content);
    } else if (reasoningEl && msg.reasoning) {
      const body = reasoningEl.querySelector('.reasoning-body');
      if (body) body.textContent = msg.reasoning;
    }
    if (content) {
      if (msg.content) content.innerHTML = core.renderMarkdown(msg.content);
      else if (!msg.reasoning) content.innerHTML = '<span class="typing" aria-label="正在生成"><i></i><i></i><i></i></span>';
    }
    if (stick) scrollMessagesToBottom();
  }

  function scheduleStreamRender() {
    if (streamRenderQueued) return;
    streamRenderQueued = true;
    requestAnimationFrame(() => {
      streamRenderQueued = false;
      updateStreamingMessageDom();
    });
  }

  // ------------------------------------------------------------------
  // 发送 / 流式生成
  // ------------------------------------------------------------------

  function autoGrowTextarea() {
    els.input.style.height = 'auto';
    const h = Math.min(els.input.scrollHeight, 168);
    els.input.style.height = `${Math.max(34, h)}px`;
  }

  function stopGeneration() {
    if (!stream) return;
    try {
      stream.controller.abort();
    } catch {
      /* 忽略 */
    }
  }

  async function runCompletion(conv, msg) {
    const controller = new AbortController();
    stream = { convId: conv.id, msg, controller };
    renderMessages();
    updateComposer();
    scrollMessagesToBottom();

    const settings = (info && info.settings) || {};
    const base = service.url || `http://127.0.0.1:${service.port}`;
    const payloadMessages = [];
    const sys = (settings.systemPrompt || '').trim();
    if (sys) payloadMessages.push({ role: 'system', content: sys });
    for (const m of conv.messages) {
      if (m === msg) continue;
      if (m.role === 'user') payloadMessages.push({ role: 'user', content: m.content });
      else if (m.role === 'assistant' && m.content && !m.error) payloadMessages.push({ role: 'assistant', content: m.content });
    }
    const body = {
      model: msg.model,
      messages: payloadMessages,
      stream: true,
      temperature: typeof settings.temperature === 'number' ? settings.temperature : 0.8
    };

    let finalTimings = null;
    try {
      const res = await fetch(base + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      if (!res.ok) {
        let emsg = `请求失败（HTTP ${res.status}）`;
        try {
          const j = await res.json();
          if (j && j.error && j.error.message) emsg = j.error.message;
        } catch {
          /* 非 JSON 错误体 */
        }
        throw new Error(emsg);
      }
      if (!res.body) throw new Error('服务没有返回内容流');

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      const parser = core.createSseParser();
      const handleEvents = (events) => {
        for (const ev of events) {
          if (ev.kind === 'error') throw new Error(ev.message);
          if (ev.kind === 'chunk') {
            if (ev.reasoning) msg.reasoning += ev.reasoning;
            if (ev.content) msg.content += ev.content;
            if (ev.timings) finalTimings = ev.timings;
            if (ev.content || ev.reasoning) scheduleStreamRender();
          }
        }
      };
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        handleEvents(parser.push(decoder.decode(value, { stream: true })));
      }
      handleEvents(parser.push(decoder.decode()));
      handleEvents(parser.flush());
    } catch (err) {
      if (err && err.name === 'AbortError') msg.stopped = true;
      else msg.error = (err && err.message) || String(err);
    } finally {
      const tps = finalTimings && Number(finalTimings.predicted_per_second);
      if (tps && Number.isFinite(tps) && tps > 0) msg.tps = Math.round(tps * 10) / 10;
      stream = null;
      conv.updatedAt = Date.now();
      saveConversations();
      if (activeId === conv.id) {
        renderMessages();
        scrollMessagesToBottom();
      }
      updateComposer();
      refreshModels();
      if (msg.error) toast(`生成失败：${msg.error}`, true);
    }
  }

  async function sendMessage(rawText) {
    const text = String(rawText == null ? '' : rawText).trim();
    if (!text || stream) return;
    if (service.status !== 'running') {
      toast('服务未启动 — 先点击左侧「启动服务」', true);
      return;
    }
    if (!selectedModel) {
      toast('请先在「设置 → 模型目录」添加 .gguf 模型', true);
      openSettings();
      return;
    }

    let conv = activeConv();
    if (!conv) {
      conv = { id: newConvId(), title: core.makeTitle(text), createdAt: Date.now(), updatedAt: Date.now(), modelId: selectedModel, messages: [] };
      conversations.unshift(conv);
      activeId = conv.id;
    } else {
      conv.modelId = selectedModel;
      conv.updatedAt = Date.now();
      if (!conv.title || conv.title === '新对话') conv.title = core.makeTitle(text);
      const i = conversations.indexOf(conv);
      if (i > 0) {
        conversations.splice(i, 1);
        conversations.unshift(conv);
      }
    }

    conv.messages.push({ role: 'user', content: text, ts: Date.now() });
    const msg = { role: 'assistant', content: '', reasoning: '', ts: Date.now(), model: selectedModel };
    conv.messages.push(msg);
    conv.updatedAt = Date.now();

    els.input.value = '';
    autoGrowTextarea();

    saveConversations();
    renderConversations();
    updateComposer();

    await runCompletion(conv, msg);
  }

  // ------------------------------------------------------------------
  // 设置抽屉
  // ------------------------------------------------------------------

  function openSettings(scrollToLogs = false) {
    if (document.body.dataset.drawer === 'open') {
      if (scrollToLogs) scrollLogsIntoView();
      return;
    }
    lastFocusBeforeDrawer = document.activeElement;
    closeModelMenu();
    document.body.dataset.drawer = 'open';
    els.settingsDrawer.classList.add('is-open');
    els.settingsDrawer.setAttribute('aria-hidden', 'false');
    els.btnCloseDrawer.focus();
    if (scrollToLogs) setTimeout(scrollLogsIntoView, 380);
  }

  function closeSettings() {
    if (document.body.dataset.drawer !== 'open') return;
    document.body.dataset.drawer = 'closed';
    els.settingsDrawer.classList.remove('is-open');
    els.settingsDrawer.setAttribute('aria-hidden', 'true');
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
    const sec = els.logView.closest('.set-section');
    if (sec && sec.scrollIntoView) sec.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  function applyInfo(next) {
    if (!next) return;
    info = next;
    const s = info.settings;
    const tag = info.llama && info.llama.tag ? ` ${info.llama.tag}` : '';
    els.brandSub.textContent = `llama.cpp${tag} · Vulkan ×64 · 本机推理`;

    // 端口
    shownPort = s.port;
    if (document.activeElement !== els.inputPort && !portDirty) els.inputPort.value = String(s.port);

    // 模型目录（手动扫描结果）
    const m = info.models || { dir: '', exists: false, files: [] };
    els.valModelsDir.textContent = m.dir || '未设置 — 选择一个存放 .gguf 的文件夹';
    els.valModelsDir.title = m.dir || '';
    els.valModelsDir.classList.toggle('is-empty', !m.dir);
    const n = m.files.length;
    els.modelChip.className = 'chip';
    if (!m.dir) {
      els.modelChip.textContent = '未设置';
      els.modelChip.title = '';
    } else if (!m.exists) {
      els.modelChip.textContent = '目录不存在';
      els.modelChip.classList.add('is-bad');
      els.modelChip.title = m.dir;
    } else if (n === 0) {
      els.modelChip.textContent = '0 个模型';
      els.modelChip.classList.add('is-warn');
      els.modelChip.title = '目录里还没有 .gguf 模型文件';
    } else {
      els.modelChip.textContent = `${n} 个模型`;
      els.modelChip.classList.add('is-ok');
      els.modelChip.title = m.files.map((f) => `${f.name}（${core.formatBytes(f.size)}）`).join('\n');
    }

    // llama.exe
    if (info.llama) {
      els.valExe.textContent = info.llama.exe;
      els.valExe.title = info.llama.exe;
      els.valExe.classList.remove('is-empty');
      els.exeChip.textContent = `${info.llama.tag || 'llama.cpp'} · ${info.llama.source === 'custom' ? '自定义' : '内置'}`;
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

    // 推理参数 / 偏好
    els.inputCtx.value = String(s.ctxSize);
    els.selectGpu.value = ['auto', 'all', '0'].includes(String(s.gpuLayers)) ? String(s.gpuLayers) : 'auto';
    els.inputTemp.value = String(s.temperature);
    els.tempVal.textContent = Number(s.temperature).toFixed(2);
    if (document.activeElement !== els.inputSystem) els.inputSystem.value = s.systemPrompt || '';
    els.toggleAutoStart.checked = !!s.autoStart;

    // 关于
    els.aboutApp.textContent = `${info.appName} v${info.appVersion}`;
    els.aboutLlama.textContent = info.llama
      ? `llama.cpp ${info.llama.tag || ''}${info.llama.source === 'custom' ? ' · 自定义路径' : ' · 内置'}`.replace(/\s+/g, ' ').replace(' ·', ' ·')
      : '未找到 llama.exe';
    if (info.llama && info.llama.version) els.aboutLlama.title = info.llama.version;

    els.svcUrl.textContent = service.url || `http://127.0.0.1:${s.port}`;
    updateGenParams();
  }

  // ------------------------------------------------------------------
  // 日志（设置抽屉里）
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

  // ------------------------------------------------------------------
  // 事件绑定
  // ------------------------------------------------------------------

  async function openWebui() {
    try {
      await api.openWebui();
    } catch (err) {
      toast(`打不开 WebUI：${err.message}`, true);
    }
  }

  async function onUpdateSettings(patch) {
    const r = await api.updateSettings(patch);
    if (r && r.info) applyInfo(r.info);
    if (r && r.message) toast(r.message, !r.ok);
    if (r && r.ok && service.status === 'running') setTimeout(() => refreshModels(), 1500);
    return r;
  }

  function bindEvents() {
    // 窗口控制
    els.winMin.addEventListener('click', () => api.win.minimize());
    els.winMax.addEventListener('click', () => api.win.maximize());
    els.winClose.addEventListener('click', () => api.win.close());

    // 设置抽屉
    els.btnSettings.addEventListener('click', () => openSettings());
    els.btnCloseDrawer.addEventListener('click', closeSettings);
    els.drawerScrim.addEventListener('click', closeSettings);
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (modelMenuOpen) {
        closeModelMenu();
        els.btnModelPicker.focus();
        return;
      }
      if (document.body.dataset.drawer === 'open') closeSettings();
    });

    // 侧边栏
    els.btnNewChat.addEventListener('click', startNewChat);
    els.btnOpenLogs.addEventListener('click', () => openSettings(true));
    els.btnSvcToggle.addEventListener('click', async () => {
      if (els.btnSvcToggle.disabled) return;
      if (service.status === 'running') applyState(await api.stop());
      else if (service.status === 'stopped' || service.status === 'error') applyState(await api.start());
    });

    // 模型选择器
    els.btnModelPicker.addEventListener('click', (e) => {
      e.stopPropagation();
      if (modelMenuOpen) closeModelMenu();
      else openModelMenu();
    });
    els.modelMenu.addEventListener('click', (e) => {
      const item = e.target.closest('.m-item');
      if (item && item.dataset.model) {
        setSelectedModel(item.dataset.model);
        closeModelMenu();
        els.btnModelPicker.focus();
      }
    });
    document.addEventListener('click', (e) => {
      if (modelMenuOpen && !e.target.closest('#modelMenu') && !e.target.closest('#btnModelPicker')) closeModelMenu();
    });

    // 聊天头部
    els.btnClearChat.addEventListener('click', clearActiveChat);
    els.btnWebui.addEventListener('click', openWebui);
    els.btnWebui2.addEventListener('click', openWebui);
    els.bannerAction.addEventListener('click', async () => {
      const act = els.bannerAction.dataset.action;
      if (act === 'start') applyState(await api.start());
      else if (act === 'settings') openSettings();
    });

    // 建议卡
    els.suggestGrid.addEventListener('click', (e) => {
      const card = e.target.closest('.suggest-card');
      if (!card || card.disabled) return;
      sendMessage(card.dataset.prompt || '');
    });

    // 输入框 / 发送
    els.input.addEventListener('input', () => {
      autoGrowTextarea();
      updateComposer();
    });
    els.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        if (stream) return;
        const text = els.input.value;
        if (text.trim()) sendMessage(text);
      }
    });
    els.btnSend.addEventListener('click', () => {
      if (stream) {
        stopGeneration();
        return;
      }
      const text = els.input.value;
      if (text.trim()) sendMessage(text);
    });

    // 消息操作：复制代码块 / 复制整条回复
    els.msgStream.addEventListener('click', async (e) => {
      const codeBtn = e.target.closest('.code-copy');
      if (codeBtn) {
        const pre = codeBtn.closest('.code-block');
        const code = pre ? pre.querySelector('code') : null;
        const ok = await copyText(code ? code.textContent : '');
        if (ok) {
          const old = codeBtn.textContent;
          codeBtn.textContent = '已复制';
          setTimeout(() => {
            codeBtn.textContent = old;
          }, 1400);
        }
        return;
      }
      const copyBtn = e.target.closest('[data-copy]');
      if (copyBtn) {
        const row = copyBtn.closest('.msg');
        const conv = activeConv();
        const idx = row ? Number(row.dataset.idx) : -1;
        const msg = conv && conv.messages[idx];
        if (msg && msg.content) {
          const ok = await copyText(msg.content);
          if (ok) toast('已复制');
        }
      }
    });

    // 会话列表
    els.convList.addEventListener('click', (e) => {
      const item = e.target.closest('.conv-item');
      if (!item) return;
      if (e.target.closest('.conv-del')) {
        deleteConversation(item.dataset.id);
        return;
      }
      selectConversation(item.dataset.id);
    });
    els.convList.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const item = e.target.closest('.conv-item');
      if (item && e.target === item) {
        e.preventDefault();
        selectConversation(item.dataset.id);
      }
    });

    // 设置：端口
    els.inputPort.addEventListener('input', () => {
      portDirty = true;
    });
    els.inputPort.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        els.btnPortSave.click();
      } else if (e.key === 'Escape') {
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
        if (r.message) toast(r.message);
        if (r.info.state && r.info.state.status === 'running') refreshModels();
      } else {
        toast(r.message || '端口无效', true);
      }
    });

    // 设置：模型目录 / llama.exe
    els.btnPickModels.addEventListener('click', async () => {
      const r = await api.pickModelsDir();
      if (!r) return;
      applyInfo(r.info);
      toast('模型目录已更新');
      if (service.status === 'running') setTimeout(() => refreshModels(), 800);
    });
    els.btnOpenModels.addEventListener('click', async () => {
      const dir = await api.openModelsDir();
      toast(`已打开：${dir}`);
    });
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

    // 设置：推理参数
    els.inputCtx.addEventListener('change', async () => {
      if (!info) return;
      const raw = els.inputCtx.value.trim();
      const n = Number(raw);
      if (raw === '' || !Number.isInteger(n) || n < 0 || n > 1048576) {
        els.inputCtx.value = String(info.settings.ctxSize);
        toast('上下文长度需为 0–1048576 的整数（0 = 跟随模型默认）', true);
        return;
      }
      if (n === info.settings.ctxSize) return;
      await onUpdateSettings({ ctxSize: n });
    });
    els.selectGpu.addEventListener('change', async () => {
      await onUpdateSettings({ gpuLayers: els.selectGpu.value });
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

    loadConversations();
    selectedModel = storageGet(STORAGE_MODEL);

    let snapshot = null;
    try {
      snapshot = await api.info();
    } catch (err) {
      console.error('app:info failed', err);
    }

    if (snapshot) {
      applyInfo(snapshot);
      loadLogs(snapshot.logs);
      applyState(snapshot.state);
    }

    renderConversations();
    renderMessages();
    renderModelUI();
    updateComposer();

    setInterval(tickUptime, 500);
    modelsTimer = setInterval(() => {
      if (service.status === 'running' && !document.hidden) refreshModels();
    }, 4000);
  }

  window.addEventListener('DOMContentLoaded', init);
})();