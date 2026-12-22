(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const api = window.launcher;
  const core = window.ChatCore;
  const AgentCore = window.AgentCore;

  const STORAGE_CONVS = 'llamaLauncher.conversations.v2';
  const STORAGE_MODEL = 'llamaLauncher.model.v2';
  const STORAGE_AGENTS = 'llamaLauncher.agents.v3';
  const STORAGE_AGENT = 'llamaLauncher.agent.v3';

  const MODEL_GLYPH_SVG =
    '<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z"/><path d="M4 7.5l8 4.5 8-4.5M12 12v9"/></svg>';

  const els = {
    brandSub: $('brandSub'),
    topStatus: $('topStatus'),
    topStatusText: $('topStatusText'),
    btnSettings: $('btnSettings'),
    winMin: $('winMin'),
    winMax: $('winMax'),
    winClose: $('winClose'),

    // 导航与侧边栏
    navChat: $('navChat'),
    navModels: $('navModels'),
    navAgents: $('navAgents'),
    sideChat: $('sideChat'),
    sideModels: $('sideModels'),
    sideAgents: $('sideAgents'),
    sideModelsDir: $('sideModelsDir'),
    sidePickModels: $('sidePickModels'),
    sideOpenModels: $('sideOpenModels'),
    sideModelsChip: $('sideModelsChip'),
    agentCount: $('agentCount'),
    agentList: $('agentList'),

    btnNewChat: $('btnNewChat'),
    convCount: $('convCount'),
    convList: $('convList'),
    serviceCard: $('serviceCard'),
    svcStatus: $('svcStatus'),
    svcUptime: $('svcUptime'),
    svcUrl: $('svcUrl'),
    btnSvcToggle: $('btnSvcToggle'),
    btnOpenLogs: $('btnOpenLogs'),

    // 视图
    viewChat: $('viewChat'),
    viewModels: $('viewModels'),
    viewAgents: $('viewAgents'),

    // 对话
    btnModelPicker: $('btnModelPicker'),
    modelDot: $('modelDot'),
    modelName: $('modelName'),
    modelMenu: $('modelMenu'),
    btnAgentChip: $('btnAgentChip'),
    agentChipIcon: $('agentChipIcon'),
    agentChipName: $('agentChipName'),
    btnExportChat: $('btnExportChat'),
    btnClearChat: $('btnClearChat'),
    btnWebui: $('btnWebui'),
    chatBanner: $('chatBanner'),
    bannerText: $('bannerText'),
    bannerAction: $('bannerAction'),

    messages: $('messages'),
    emptyState: $('emptyState'),
    emptyGlyph: $('emptyGlyph'),
    emptyTitle: $('emptyTitle'),
    emptySub: $('emptySub'),
    suggestGrid: $('suggestGrid'),
    msgStream: $('msgStream'),

    input: $('input'),
    btnSend: $('btnSend'),
    composerHint: $('composerHint'),
    genParams: $('genParams'),

    // 模型工作区
    btnModelsPick: $('btnModelsPick'),
    btnModelsOpen: $('btnModelsOpen'),
    btnModelsRefresh: $('btnModelsRefresh'),
    statDir: $('statDir'),
    statTotal: $('statTotal'),
    statLoaded: $('statLoaded'),
    statBackend: $('statBackend'),
    modelsGrid: $('modelsGrid'),
    modelsEmpty: $('modelsEmpty'),
    modelsEmptyGlyph: $('modelsEmptyGlyph'),
    modelsEmptyTitle: $('modelsEmptyTitle'),
    modelsEmptyDesc: $('modelsEmptyDesc'),
    btnModelsPickEmpty: $('btnModelsPickEmpty'),

    // 智能体工作区
    btnNewAgent: $('btnNewAgent'),
    btnNewAgent2: $('btnNewAgent2'),
    agentsGrid: $('agentsGrid'),

    // 智能体弹窗
    agentModal: $('agentModal'),
    agentModalScrim: $('agentModalScrim'),
    agentModalTitle: $('agentModalTitle'),
    btnAgentCancelX: $('btnAgentCancelX'),
    inputAgentName: $('inputAgentName'),
    agentIconRow: $('agentIconRow'),
    inputAgentDesc: $('inputAgentDesc'),
    inputAgentPrompt: $('inputAgentPrompt'),
    inputAgentTemp: $('inputAgentTemp'),
    agentTempVal: $('agentTempVal'),
    inputAgentSuggest: $('inputAgentSuggest'),
    agentFormError: $('agentFormError'),
    btnAgentCancel: $('btnAgentCancel'),
    btnAgentSave: $('btnAgentSave'),

    // 设置抽屉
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
  let modelBusy = {}; // id -> 'load' | 'unload'
  let conversations = [];
  let activeId = '';
  let customAgents = [];
  let activeAgentId = 'general';
  let pendingDeleteAgent = '';
  let pendingDeleteTimer = 0;
  let currentView = 'chat';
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
  let fastPollTimer = null;

  const agentModalState = { mode: 'create', editingId: '', selectedIcon: 'spark', lastFocus: null };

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

  const clampChars = (text, max) => Array.from(String(text)).slice(0, max).join('');

  function truncateText(text, max) {
    const chars = Array.from(String(text));
    return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
  }

  function sanitizeFileName(name) {
    return (
      String(name || '对话')
        .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 48) || '对话'
    );
  }

  // ------------------------------------------------------------------
  // 智能体：数据与解析
  // ------------------------------------------------------------------

  function allAgents() {
    return [...AgentCore.BUILTIN_AGENTS.map((a) => ({ ...a, builtin: true })), ...customAgents];
  }

  function agentById(id) {
    return allAgents().find((a) => a.id === id) || AgentCore.defaultAgent();
  }

  function activeAgent() {
    return agentById(activeAgentId);
  }

  /** 当前对话上下文对应的智能体：已有会话跟随会话，否则跟随「新对话」的当前智能体。 */
  function chatAgent() {
    const conv = activeConv();
    if (conv && conv.agentId) return agentById(conv.agentId);
    return activeAgent();
  }

  function loadCustomAgents() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_AGENTS) || '[]');
      customAgents = AgentCore.normalizeCustomAgents(raw).map((a) => ({ ...a, builtin: false }));
    } catch {
      customAgents = [];
    }
  }

  function saveCustomAgents() {
    try {
      localStorage.setItem(STORAGE_AGENTS, JSON.stringify(customAgents.slice(0, 100)));
    } catch (err) {
      console.warn('保存自定义智能体失败', err);
    }
  }

  // ------------------------------------------------------------------
  // 视图切换
  // ------------------------------------------------------------------

  const VIEWS = ['chat', 'models', 'agents'];

  function switchView(view) {
    if (!VIEWS.includes(view)) view = 'chat';
    const changed = view !== currentView;
    currentView = view;
    document.body.dataset.view = view;

    const tabs = [
      [els.navChat, 'chat'],
      [els.navModels, 'models'],
      [els.navAgents, 'agents']
    ];
    for (const [tab, name] of tabs) {
      const on = name === view;
      tab.classList.toggle('is-active', on);
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
    }
    els.viewChat.hidden = view !== 'chat';
    els.viewModels.hidden = view !== 'models';
    els.viewAgents.hidden = view !== 'agents';
    els.sideChat.hidden = view !== 'chat';
    els.sideModels.hidden = view !== 'models';
    els.sideAgents.hidden = view !== 'agents';

    if (view !== 'chat') closeModelMenu();

    if (view === 'models') {
      renderModelsView();
      if (changed && service.status === 'running') refreshModels(true);
    } else if (view === 'agents') {
      renderAgentsView();
    } else if (view === 'chat') {
      renderAgentChrome();
      updateComposer();
    }
  }

  // ------------------------------------------------------------------
  // 会话
  // ------------------------------------------------------------------

  function loadConversations() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_CONVS) || '[]');
      conversations = Array.isArray(raw)
        ? raw
            .filter((c) => c && typeof c.id === 'string' && Array.isArray(c.messages))
            .map((c) => ({ ...c, messages: Array.isArray(c.messages) ? c.messages : [] }))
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

      const agent = agentById(conv.agentId);
      const glyph = document.createElement('span');
      glyph.className = 'conv-agent';
      glyph.dataset.agent = agent.id;
      glyph.title = `智能体：${agent.name}`;
      glyph.innerHTML = AgentCore.iconSvg(agent.icon, 14);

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
      del.innerHTML =
        '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M5.5 5.5l13 13M18.5 5.5l-13 13"/></svg>';

      item.append(glyph, title, del);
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
    if (conv) {
      if (conv.agentId) {
        const agent = agentById(conv.agentId);
        if (agent.id !== activeAgentId) {
          activeAgentId = agent.id;
          storageSet(STORAGE_AGENT, activeAgentId);
        }
      }
      if (conv.modelId && models.some((m) => m.id === conv.modelId)) {
        selectedModel = conv.modelId;
        storageSet(STORAGE_MODEL, selectedModel);
        renderModelUI();
      }
    }
    renderConversations();
    renderMessages();
    renderAgentChrome();
    renderAgentLists();
    renderAgentsView();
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
    renderAgentChrome();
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
    renderAgentChrome();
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
    renderAgentChrome();
    updateComposer();
    toast('已清空当前对话');
  }

  // ------------------------------------------------------------------
  // 智能体：渲染（chip / 欢迎页 / 侧栏列表 / 卡片网格）
  // ------------------------------------------------------------------

  function welcomeTitle(agent) {
    if (agent.welcome) return agent.welcome;
    return `和「${agent.name}」聊聊吧`;
  }

  function renderSuggestions(agent) {
    els.suggestGrid.textContent = '';
    const list =
      Array.isArray(agent.suggestions) && agent.suggestions.length
        ? agent.suggestions.slice(0, 3)
        : ['你好，请用三句话介绍一下你自己。'];
    const tones = ['is-cinnabar', 'is-gold', 'is-bamboo'];
    list.forEach((text, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'suggest-card';
      btn.dataset.prompt = text;
      const idx = document.createElement('span');
      idx.className = `s-index ${tones[i % tones.length]}`;
      idx.textContent = `0${i + 1}`;
      const title = document.createElement('span');
      title.className = 's-title';
      title.textContent = text;
      btn.append(idx, title);
      els.suggestGrid.append(btn);
    });
  }

  function renderAgentChrome() {
    const agent = chatAgent();
    els.agentChipIcon.innerHTML = AgentCore.iconSvg(agent.icon, 15);
    els.agentChipName.textContent = agent.name;
    els.btnAgentChip.title = `当前智能体：${agent.name} — 点击管理智能体`;
    els.emptyGlyph.innerHTML = AgentCore.iconSvg(agent.icon, 36);
    els.emptyTitle.textContent = welcomeTitle(agent);
    renderSuggestions(agent);
  }

  function renderAgentLists() {
    const list = allAgents();
    els.agentCount.textContent = String(list.length);
    els.agentList.textContent = '';
    const frag = document.createDocumentFragment();
    for (const agent of list) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'agent-list-item' + (agent.id === activeAgentId ? ' is-active' : '');
      btn.dataset.id = agent.id;
      btn.title = agent.desc || agent.name;

      const ico = document.createElement('span');
      ico.className = 'ali-ico';
      ico.innerHTML = AgentCore.iconSvg(agent.icon, 15);

      const text = document.createElement('span');
      text.className = 'ali-text';
      const name = document.createElement('span');
      name.className = 'ali-name';
      name.textContent = agent.name;
      text.append(name);

      const tag = document.createElement('span');
      tag.className = 'ali-tag';
      tag.textContent = agent.id === activeAgentId ? '当前' : agent.builtin ? '内置' : '自定义';

      btn.append(ico, text, tag);
      frag.append(btn);
    }
    els.agentList.append(frag);
  }

  function renderAgentsView() {
    const settings = (info && info.settings) || {};
    const globalTemp = typeof settings.temperature === 'number' ? settings.temperature : 0.8;
    const list = allAgents();
    els.agentsGrid.textContent = '';
    const frag = document.createDocumentFragment();

    for (const agent of list) {
      const isActive = agent.id === activeAgentId;
      const card = document.createElement('article');
      card.className = 'agent-card' + (isActive ? ' is-active' : '');
      card.dataset.id = agent.id;

      const top = document.createElement('div');
      top.className = 'ac-top';
      const ico = document.createElement('span');
      ico.className = 'ac-ico';
      ico.innerHTML = AgentCore.iconSvg(agent.icon, 20);
      const nameWrap = document.createElement('div');
      nameWrap.className = 'ac-name-wrap';
      const name = document.createElement('span');
      name.className = 'ac-name';
      name.textContent = agent.name;
      name.title = agent.name;
      nameWrap.append(name);
      if (isActive) {
        const cur = document.createElement('span');
        cur.className = 'ac-badge is-active';
        cur.textContent = '当前';
        nameWrap.append(cur);
      }
      if (!agent.builtin) {
        const badge = document.createElement('span');
        badge.className = 'ac-badge is-custom';
        badge.textContent = '自定义';
        nameWrap.append(badge);
      }
      top.append(ico, nameWrap);

      const desc = document.createElement('p');
      desc.className = 'ac-desc';
      desc.textContent = agent.desc || '还没有写简介。';

      const prompt = document.createElement('div');
      prompt.className = 'ac-prompt';
      prompt.textContent = agent.prompt || '（未设置系统提示词）';

      const meta = document.createElement('div');
      meta.className = 'ac-meta';
      const tempChip = document.createElement('span');
      tempChip.className = 'chip';
      tempChip.textContent =
        agent.temperature == null
          ? `温度跟随设置（${globalTemp.toFixed(2)}）`
          : `温度 ${Number(agent.temperature).toFixed(2)}`;
      const sugChip = document.createElement('span');
      sugChip.className = 'chip';
      sugChip.textContent = `${(agent.suggestions || []).length} 条建议开场`;
      meta.append(tempChip, sugChip);

      const actions = document.createElement('div');
      actions.className = 'ac-actions';
      const startBtn = document.createElement('button');
      startBtn.type = 'button';
      startBtn.className = 'btn btn-mini is-primary';
      startBtn.dataset.act = 'start';
      startBtn.textContent = '开始对话';
      actions.append(startBtn);

      if (agent.builtin) {
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'btn btn-mini';
        copyBtn.dataset.act = 'copy';
        copyBtn.title = '复制一份提示词，改成你自己的智能体';
        copyBtn.textContent = '复制为我的';
        actions.append(copyBtn);
      } else {
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'btn btn-mini';
        editBtn.dataset.act = 'edit';
        editBtn.textContent = '编辑';
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn btn-mini is-danger';
        delBtn.dataset.act = 'delete';
        delBtn.textContent = pendingDeleteAgent === agent.id ? '再点一次确认' : '删除';
        actions.append(editBtn, delBtn);
      }

      card.append(top, desc, prompt, meta, actions);
      frag.append(card);
    }
    els.agentsGrid.append(frag);
  }

  function startWithAgent(id) {
    if (stream) {
      toast('正在生成回复，请先停止生成再切换智能体');
      return;
    }
    const agent = agentById(id);
    activeAgentId = agent.id;
    storageSet(STORAGE_AGENT, activeAgentId);
    activeId = '';
    pendingDeleteAgent = '';
    switchView('chat');
    renderConversations();
    renderMessages();
    renderAgentChrome();
    renderAgentLists();
    renderAgentsView();
    updateComposer();
    els.input.focus();
    toast(`已切换到「${agent.name}」`);
  }

  function deleteCustomAgent(id) {
    const target = customAgents.find((a) => a.id === id);
    if (!target) return;
    if (stream && activeConv() && activeConv().agentId === id) {
      toast('这个智能体正在生成回复，请先停止生成');
      return;
    }
    customAgents = customAgents.filter((a) => a.id !== id);
    saveCustomAgents();
    pendingDeleteAgent = '';
    if (activeAgentId === id) {
      activeAgentId = 'general';
      storageSet(STORAGE_AGENT, activeAgentId);
    }
    renderAgentLists();
    renderAgentsView();
    renderAgentChrome();
    renderConversations();
    updateComposer();
    toast(`已删除「${target.name}」`);
  }

  // ------------------------------------------------------------------
  // 智能体编辑弹窗
  // ------------------------------------------------------------------

  function renderIconRow() {
    els.agentIconRow.textContent = '';
    for (const key of AgentCore.ICON_KEYS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'icon-opt' + (key === agentModalState.selectedIcon ? ' is-selected' : '');
      btn.dataset.icon = key;
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-checked', key === agentModalState.selectedIcon ? 'true' : 'false');
      btn.setAttribute('aria-label', `图标 ${key}`);
      btn.title = key;
      btn.innerHTML = AgentCore.iconSvg(key, 19);
      els.agentIconRow.append(btn);
    }
  }

  function showFormError(message) {
    els.agentFormError.textContent = message;
    els.agentFormError.hidden = false;
  }

  function clearFormError() {
    els.agentFormError.textContent = '';
    els.agentFormError.hidden = true;
  }

  function openAgentModal(opts = {}) {
    if (stream) {
      toast('正在生成回复，请先停止生成再编辑智能体');
      return;
    }
    closeModelMenu();
    const mode = opts.mode || 'create';
    const isEdit = mode === 'edit';
    const source = isEdit ? opts.agent : opts.source || null;
    const settings = (info && info.settings) || {};
    const globalTemp = typeof settings.temperature === 'number' ? settings.temperature : 0.8;

    agentModalState.mode = mode;
    agentModalState.editingId = isEdit ? opts.agent.id : '';
    agentModalState.lastFocus = document.activeElement;

    els.agentModalTitle.textContent = isEdit ? '编辑智能体' : mode === 'copy' ? '复制为我的智能体' : '新建智能体';
    if (source) {
      els.inputAgentName.value = isEdit ? source.name : clampChars(`${source.name} 副本`, 24);
      els.inputAgentDesc.value = clampChars(source.desc || '', 80);
      els.inputAgentPrompt.value = source.prompt || '';
      const t = source.temperature == null ? globalTemp : source.temperature;
      els.inputAgentTemp.value = String(t);
      els.inputAgentSuggest.value = (source.suggestions || []).join('\n');
      agentModalState.selectedIcon = AgentCore.ICON_KEYS.includes(source.icon) ? source.icon : 'spark';
    } else {
      els.inputAgentName.value = '';
      els.inputAgentDesc.value = '';
      els.inputAgentPrompt.value = '';
      els.inputAgentTemp.value = '0.7';
      els.inputAgentSuggest.value = '';
      agentModalState.selectedIcon = 'spark';
    }
    els.agentTempVal.textContent = Number(els.inputAgentTemp.value).toFixed(2);
    clearFormError();
    renderIconRow();

    els.agentModal.hidden = false;
    els.agentModal.setAttribute('aria-hidden', 'false');
    els.inputAgentName.focus();
  }

  function closeAgentModal() {
    if (els.agentModal.hidden) return;
    els.agentModal.hidden = true;
    els.agentModal.setAttribute('aria-hidden', 'true');
    clearFormError();
    const back = agentModalState.lastFocus;
    agentModalState.lastFocus = null;
    if (back && document.contains(back)) {
      try {
        back.focus();
      } catch {
        /* 忽略 */
      }
    }
  }

  function saveAgentFromModal() {
    const draft = {
      name: els.inputAgentName.value,
      desc: els.inputAgentDesc.value,
      prompt: els.inputAgentPrompt.value,
      temperature: Number(els.inputAgentTemp.value),
      icon: agentModalState.selectedIcon,
      suggestions: els.inputAgentSuggest.value
    };
    const res = AgentCore.validateAgentDraft(draft);
    if (!res.ok) {
      if (res.errors.name) {
        showFormError(res.errors.name);
        els.inputAgentName.focus();
      } else if (res.errors.desc) {
        showFormError(res.errors.desc);
        els.inputAgentDesc.focus();
      } else if (res.errors.prompt) {
        showFormError(res.errors.prompt);
        els.inputAgentPrompt.focus();
      } else {
        showFormError(res.errors.temperature || '请检查填写内容');
        els.inputAgentTemp.focus();
      }
      return;
    }

    const isEdit = agentModalState.mode === 'edit';
    if (isEdit) {
      const idx = customAgents.findIndex((a) => a.id === agentModalState.editingId);
      if (idx < 0) {
        showFormError('找不到要编辑的智能体，可能已被删除');
        return;
      }
      customAgents[idx] = {
        ...customAgents[idx],
        ...res.value,
        builtin: false
      };
      saveCustomAgents();
      closeAgentModal();
      renderAgentLists();
      renderAgentsView();
      renderAgentChrome();
      updateComposer();
      toast(`已保存「${res.value.name}」`);
      return;
    }

    const id = `u_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const agent = { ...res.value, id, createdAt: Date.now(), builtin: false };
    customAgents.push(agent);
    saveCustomAgents();
    activeAgentId = agent.id;
    storageSet(STORAGE_AGENT, activeAgentId);
    closeAgentModal();
    renderAgentLists();
    renderAgentsView();
    renderAgentChrome();
    updateComposer();
    toast(`已创建智能体「${agent.name}」，已设为当前智能体`);
  }

  // ------------------------------------------------------------------
  // 模型列表（/v1/models，router 模式返回目录里的全部 gguf）
  // ------------------------------------------------------------------

  const modelStatusLabel = (s) => (s === 'loaded' ? '已加载' : s === 'loading' ? '加载中' : s === 'failed' ? '加载失败' : '未加载');
  const currentModel = () => models.find((m) => m.id === selectedModel) || null;

  function modelFileInfo(id) {
    const files = (info && info.models && info.models.files) || [];
    return (
      files.find((f) => f && (f.name === id || f.name === `${id}.gguf` || f.name.replace(/\.gguf$/i, '') === id)) || null
    );
  }

  function extractInstancePort(rawArgs) {
    const args = Array.isArray(rawArgs) ? rawArgs : typeof rawArgs === 'string' ? rawArgs.split(/\s+/) : [];
    for (let i = 0; i < args.length; i += 1) {
      const a = String(args[i] == null ? '' : args[i]);
      const m = /^--port=(\d+)$/.exec(a);
      if (m) return Number(m[1]);
      if (a === '--port' && i + 1 < args.length) {
        const p = Number(args[i + 1]);
        if (Number.isFinite(p) && p > 0) return p;
      }
    }
    return 0;
  }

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
    renderModelsView();
  }

  function renderModelMenu() {
    els.modelMenu.textContent = '';
    if (!models.length) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'm-manage';
      item.textContent = service.status === 'running' ? '未发现模型 — 去「模型」工作区看看' : '服务未启动 — 先启动服务';
      item.addEventListener('click', () => {
        closeModelMenu();
        if (service.status === 'running') switchView('models');
        else openSettings();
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
    manage.textContent = '管理模型（加载 / 卸载 / 目录）…';
    manage.addEventListener('click', () => {
      closeModelMenu();
      switchView('models');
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
      return (data.data || []).map((m) => {
        const st = m.status && typeof m.status === 'object' ? m.status : {};
        return {
          id: m.id,
          status: st.value || 'unloaded',
          port: extractInstancePort(st.args)
        };
      });
    } catch (err) {
      console.warn('[models] 获取模型列表失败', err);
      return null;
    }
  }

  function stopFastPolling() {
    if (fastPollTimer) {
      clearInterval(fastPollTimer);
      fastPollTimer = null;
    }
  }

  function startModelPollingIfNeeded() {
    const anyLoading = models.some((m) => m.status === 'loading');
    if (anyLoading && service.status === 'running') {
      if (!fastPollTimer) {
        fastPollTimer = setInterval(() => {
          if (service.status === 'running' && !document.hidden) refreshModels(true);
          else stopFastPolling();
        }, 700);
      }
    } else {
      stopFastPolling();
    }
  }

  async function refreshModels(force = false) {
    if (service.status !== 'running') {
      stopFastPolling();
      if (models.length || modelsSig) {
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
    if (sig === modelsSig && !force) return;
    modelsSig = sig;
    models = list;
    reconcileModel();
    renderModelUI();
    updateBanner();
    updateComposer();
    startModelPollingIfNeeded();
  }

  async function modelAction(id, kind) {
    if (modelBusy[id]) return;
    if (service.status !== 'running') {
      toast('服务未启动 — 先点击左下角「启动服务」', true);
      return;
    }
    modelBusy[id] = kind;
    renderModelUI();
    const base = service.url || `http://127.0.0.1:${service.port}`;
    const path = kind === 'load' ? '/models/load' : '/models/unload';
    try {
      const res = await fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: id })
      });
      let data = null;
      try {
        data = await res.json();
      } catch {
        /* 非 JSON 响应 */
      }
      if (!res.ok || (data && data.success === false)) {
        const emsg = (data && data.error && data.error.message) || `HTTP ${res.status}`;
        throw new Error(emsg);
      }
      toast(kind === 'load' ? `已开始加载 ${id}` : `已卸载 ${id}`);
    } catch (err) {
      toast(`${kind === 'load' ? '加载' : '卸载'}失败：${(err && err.message) || err}`, true);
    } finally {
      delete modelBusy[id];
      await refreshModels(true);
      renderModelUI();
    }
  }

  // ------------------------------------------------------------------
  // 模型工作区渲染
  // ------------------------------------------------------------------

  function makeIconButton(act, label, extraClass, title) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `btn btn-mini${extraClass ? ` ${extraClass}` : ''}`;
    btn.dataset.act = act;
    btn.textContent = label;
    if (title) btn.title = title;
    return btn;
  }

  function renderModelsView() {
    const running = service.status === 'running';
    const loading = service.status === 'starting' || service.status === 'stopping';

    // 统计条
    const loadedCount = models.filter((m) => m.status === 'loaded').length;
    els.statTotal.textContent = String(models.length);
    els.statLoaded.textContent = String(loadedCount);
    if (info && info.llama) {
      els.statBackend.textContent = (info.llama.tag ? `Vulkan ×64 · ${info.llama.tag}` : 'Vulkan ×64').slice(0, 28);
      els.statBackend.title = info.llama.tag || '';
    }

    // 空状态
    els.modelsEmptyGlyph.innerHTML = MODEL_GLYPH_SVG;
    if (!models.length) {
      els.modelsGrid.hidden = true;
      els.modelsGrid.textContent = '';
      els.modelsEmpty.hidden = false;
      const steps = els.modelsEmpty.querySelector('.models-empty-steps');
      if (!running) {
        els.modelsEmptyTitle.textContent = loading ? '正在启动模型服务…' : '模型服务未启动';
        els.modelsEmptyDesc.textContent = '启动左下角的 llama 服务后，会自动扫描模型目录，并在这里列出全部 .gguf 模型。';
        if (steps) steps.hidden = true;
      } else {
        els.modelsEmptyTitle.textContent = '还没有发现模型';
        els.modelsEmptyDesc.textContent = '把 .gguf 模型文件放进模型目录，llama.cpp 会自动识别；也可以先选一个目录。';
        if (steps) steps.hidden = false;
      }
      return;
    }

    els.modelsEmpty.hidden = true;
    els.modelsGrid.hidden = false;
    els.modelsGrid.textContent = '';
    const frag = document.createDocumentFragment();

    for (const m of models) {
      const status = m.status || 'unloaded';
      const file = modelFileInfo(m.id);
      const busy = modelBusy[m.id] || '';
      const isSelected = m.id === selectedModel;

      const card = document.createElement('article');
      card.className = 'model-card';
      card.dataset.id = m.id;
      card.dataset.status = status;

      const top = document.createElement('div');
      top.className = 'mc-top';
      const glyph = document.createElement('span');
      glyph.className = 'mc-glyph';
      glyph.innerHTML = MODEL_GLYPH_SVG;
      const title = document.createElement('div');
      title.className = 'mc-title';
      const name = document.createElement('div');
      name.className = 'mc-name';
      name.textContent = m.id;
      name.title = m.id;
      const fileEl = document.createElement('div');
      fileEl.className = 'mc-file';
      fileEl.textContent = file ? file.name : `${m.id}.gguf`;
      fileEl.title = file ? file.name : '';
      title.append(name, fileEl);
      const chip = document.createElement('span');
      chip.className = 'mc-chip';
      chip.dataset.status = status;
      chip.textContent = busy === 'load' && status === 'unloaded' ? '请求中…' : busy === 'unload' ? '卸载中…' : modelStatusLabel(status);
      top.append(glyph, title, chip);

      const meta = document.createElement('div');
      meta.className = 'mc-meta';
      const sizeSpan = document.createElement('span');
      sizeSpan.innerHTML = `磁盘 <b>${file && typeof file.size === 'number' ? core.formatBytes(file.size) : '未知'}</b>`;
      meta.append(sizeSpan);
      if (m.port) {
        const portSpan = document.createElement('span');
        portSpan.innerHTML = `实例端口 <b>${m.port}</b>`;
        meta.append(portSpan);
      }
      if (status === 'failed') {
        const failSpan = document.createElement('span');
        failSpan.textContent = '加载失败，可稍后重试或查看运行日志';
        meta.append(failSpan);
      } else if (status === 'loaded' && isSelected) {
        const selSpan = document.createElement('span');
        selSpan.textContent = '当前对话模型';
        meta.append(selSpan);
      }

      const actions = document.createElement('div');
      actions.className = 'mc-actions';
      const disabledNote = running ? '' : '服务未启动';

      if (busy) {
        const b = makeIconButton('', busy === 'load' ? '加载中…' : '卸载中…', 'is-primary', '');
        b.disabled = true;
        actions.append(b);
      } else if (status === 'loaded') {
        const unloadBtn = makeIconButton('unload', '卸载', '', disabledNote);
        unloadBtn.disabled = !running;
        const useBtn = makeIconButton('use', isSelected ? '当前使用中' : '用它对话', isSelected ? '' : 'is-primary', disabledNote);
        useBtn.disabled = !running;
        actions.append(unloadBtn, useBtn);
      } else if (status === 'loading') {
        const b = makeIconButton('', '加载中…', '', '正在加载模型');
        b.disabled = true;
        actions.append(b);
      } else if (status === 'failed') {
        const retryBtn = makeIconButton('load', '重试加载', 'is-primary', disabledNote);
        retryBtn.disabled = !running;
        const useBtn = makeIconButton('use', isSelected ? '当前使用中' : '用它对话', '', disabledNote);
        useBtn.disabled = !running;
        actions.append(retryBtn, useBtn);
      } else {
        const loadBtn = makeIconButton('load', '加载到 GPU', 'is-primary', disabledNote);
        loadBtn.disabled = !running;
        const useBtn = makeIconButton('use', isSelected ? '当前使用中' : '用它对话', '', disabledNote);
        useBtn.disabled = !running;
        actions.append(loadBtn, useBtn);
      }

      card.append(top, meta, actions);
      frag.append(card);
    }
    els.modelsGrid.append(frag);
  }

  function updateModelsDirUI(m) {
    const dir = (m && m.dir) || '';
    const exists = !!(m && m.exists);
    const files = (m && m.files) || [];
    const n = files.length;

    const setPath = (el) => {
      if (!el) return;
      el.textContent = dir || '未设置';
      el.title = dir || '';
      el.classList.toggle('is-empty', !dir);
    };
    setPath(els.valModelsDir);
    setPath(els.statDir);
    setPath(els.sideModelsDir);

    const chipState = !dir ? ['未设置', ''] : !exists ? ['目录不存在', 'is-bad'] : n === 0 ? ['0 个模型', 'is-warn'] : [`${n} 个模型`, 'is-ok'];
    const tip =
      dir && exists
        ? n
          ? files.map((f) => `${f.name}（${core.formatBytes(f.size)}）`).join('\n')
          : '目录里还没有 .gguf 模型文件'
        : dir || '';

    for (const el of [els.modelChip, els.sideModelsChip]) {
      if (!el) continue;
      el.className = 'chip' + (chipState[1] ? ` ${chipState[1]}` : '');
      el.textContent = chipState[0];
      el.title = tip;
    }
  }

  async function rescanModelFiles() {
    try {
      const m = await api.scanModels();
      if (m && info) {
        info.models = m;
        updateModelsDirUI(m);
        if (currentView === 'models') renderModelsView();
      }
    } catch {
      /* 扫描失败时沿用旧结果 */
    }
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

    if (status === 'running' && lastStatus !== 'running') refreshModels(true);
    if (status !== 'running' && lastStatus === 'running') {
      stopFastPolling();
      models = [];
      modelsSig = '';
      modelBusy = {};
      reconcileModel();
      renderModelUI();
    }
    lastStatus = status;

    if (status !== 'running') els.svcUptime.textContent = '';
    else tickUptime();

    updateBanner();
    updateComposer();
    if (currentView === 'models') renderModelsView();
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
      text = '未发现模型 — 在「模型」工作区选择存放 .gguf 的模型目录';
      action = 'models';
      actionLabel = '打开模型';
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
    const agent = chatAgent();
    const cfg = AgentCore.resolveChatConfig(agent, s);
    els.genParams.textContent = `温度 ${cfg.temperature.toFixed(2)} · 上下文 ${s.ctxSize ? s.ctxSize : '默认'} · 智能体 ${agent.name}`;
  }

  function updateComposer() {
    const isStreaming = !!stream;
    const agent = chatAgent();
    els.btnSend.classList.toggle('is-stop', isStreaming);
    els.btnSend.setAttribute('aria-label', isStreaming ? '停止生成' : '发送');
    els.btnSend.title = isStreaming ? '停止生成' : '发送';
    els.btnSend.disabled = isStreaming ? false : !(service.status === 'running' && !!selectedModel && els.input.value.trim().length > 0);

    const ready = service.status === 'running';
    if (!ready) els.input.placeholder = '服务未启动 — 点击左侧「启动服务」';
    else if (!selectedModel) els.input.placeholder = '未发现模型 — 请先到「模型」工作区添加 .gguf 模型';
    else els.input.placeholder = agent.builtin && agent.id === 'general' ? '输入消息，Enter 发送 · Shift+Enter 换行' : `和「${agent.name}」说点什么… Enter 发送`;
    els.composerHint.textContent = isStreaming ? '正在生成回复…' : '本地推理 · 对话仅保存在本机';

    const usable = ready && !!selectedModel && !isStreaming;
    for (const card of els.suggestGrid.querySelectorAll('.suggest-card')) card.disabled = !usable;

    const modelReady = ready && !!selectedModel;
    const readySub = agent.desc ? agent.desc : '本地模型已就绪，所有对话只保存在这台电脑上。';
    if (modelReady) els.emptySub.textContent = readySub;
    else if (ready) els.emptySub.textContent = '先到「模型」工作区选择存放 .gguf 的文件夹，回来就能开始对话。';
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
    const agent = agentById(conv.agentId);
    const cfg = AgentCore.resolveChatConfig(agent, settings);
    const base = service.url || `http://127.0.0.1:${service.port}`;
    const payloadMessages = [];
    if (cfg.systemPrompt && cfg.systemPrompt.trim()) payloadMessages.push({ role: 'system', content: cfg.systemPrompt });
    for (const m of conv.messages) {
      if (m === msg) continue;
      if (m.role === 'user') payloadMessages.push({ role: 'user', content: m.content });
      else if (m.role === 'assistant' && m.content && !m.error) payloadMessages.push({ role: 'assistant', content: m.content });
    }
    const body = {
      model: msg.model,
      messages: payloadMessages,
      stream: true,
      temperature: cfg.temperature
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
      toast('请先在「模型」工作区添加 .gguf 模型', true);
      switchView('models');
      return;
    }

    const agent = chatAgent();
    let conv = activeConv();
    if (!conv) {
      conv = {
        id: newConvId(),
        title: core.makeTitle(text),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        modelId: selectedModel,
        agentId: agent.id,
        messages: []
      };
      conversations.unshift(conv);
      activeId = conv.id;
    } else {
      conv.modelId = selectedModel;
      if (!conv.agentId) conv.agentId = agent.id;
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
  // 导出当前对话
  // ------------------------------------------------------------------

  async function exportActiveChat() {
    if (stream) {
      toast('正在生成回复，请先停止生成再导出');
      return;
    }
    const conv = activeConv();
    if (!conv || !conv.messages.length) {
      toast('当前没有可导出的对话');
      return;
    }
    const agent = agentById(conv.agentId);
    const content = AgentCore.buildConversationMarkdown(conv, agent);
    const defaultName = `${sanitizeFileName(conv.title || '对话')}.md`;
    try {
      const r = await api.saveText({ defaultName, content });
      if (r && r.saved) {
        toast(`已导出：${r.path || defaultName}`);
      } else if (r && r.canceled) {
        toast('已取消导出');
      } else if (r && r.error) {
        toast(`导出失败：${r.error}`, true);
      }
    } catch (err) {
      toast(`导出失败：${(err && err.message) || err}`, true);
    }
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
    updateModelsDirUI(m);
    const n = m.files.length;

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
    if (typeof n === 'number') {
      /* 文件数量已由 updateModelsDirUI 反映 */
    }
    renderAgentsView();
    renderModelsView();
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
    if (r && r.ok && service.status === 'running') setTimeout(() => refreshModels(true), 1500);
    return r;
  }

  async function pickModelsDirFlow() {
    const r = await api.pickModelsDir();
    if (!r) return;
    applyInfo(r.info);
    toast('模型目录已更新');
    if (service.status === 'running') setTimeout(() => refreshModels(true), 800);
  }

  async function openModelsDirFlow() {
    try {
      const dir = await api.openModelsDir();
      toast(`已打开：${dir}`);
    } catch (err) {
      toast(`打不开目录：${(err && err.message) || err}`, true);
    }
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
      if (!els.agentModal.hidden) {
        closeAgentModal();
        return;
      }
      if (modelMenuOpen) {
        closeModelMenu();
        els.btnModelPicker.focus();
        return;
      }
      if (document.body.dataset.drawer === 'open') closeSettings();
    });

    // 导航 tabs
    for (const [tab, name] of [
      [els.navChat, 'chat'],
      [els.navModels, 'models'],
      [els.navAgents, 'agents']
    ]) {
      tab.addEventListener('click', () => switchView(name));
    }

    // 侧边栏
    els.btnNewChat.addEventListener('click', startNewChat);
    els.btnOpenLogs.addEventListener('click', () => openSettings(true));
    els.btnSvcToggle.addEventListener('click', async () => {
      if (els.btnSvcToggle.disabled) return;
      if (service.status === 'running') applyState(await api.stop());
      else if (service.status === 'stopped' || service.status === 'error') applyState(await api.start());
    });
    els.sidePickModels.addEventListener('click', pickModelsDirFlow);
    els.sideOpenModels.addEventListener('click', openModelsDirFlow);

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

    // 模型工作区
    els.modelsGrid.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]');
      if (!btn || btn.disabled) return;
      const card = btn.closest('.model-card');
      if (!card || !card.dataset.id) return;
      const id = card.dataset.id;
      const act = btn.dataset.act;
      if (act === 'load') modelAction(id, 'load');
      else if (act === 'unload') modelAction(id, 'unload');
      else if (act === 'use') {
        setSelectedModel(id);
        switchView('chat');
        toast(`已选择模型 ${id}`);
      }
    });
    els.btnModelsPick.addEventListener('click', pickModelsDirFlow);
    els.btnModelsPickEmpty.addEventListener('click', pickModelsDirFlow);
    els.btnModelsOpen.addEventListener('click', openModelsDirFlow);
    els.btnModelsRefresh.addEventListener('click', async () => {
      if (service.status !== 'running') {
        toast('服务未启动 — 先启动 llama 服务', true);
        return;
      }
      await rescanModelFiles();
      await refreshModels(true);
      toast('已刷新模型列表');
    });

    // 智能体工作区
    els.btnNewAgent.addEventListener('click', () => openAgentModal({ mode: 'create' }));
    els.btnNewAgent2.addEventListener('click', () => openAgentModal({ mode: 'create' }));
    els.agentList.addEventListener('click', (e) => {
      const item = e.target.closest('.agent-list-item');
      if (item && item.dataset.id) startWithAgent(item.dataset.id);
    });
    els.agentsGrid.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      const card = btn.closest('.agent-card');
      if (!card || !card.dataset.id) return;
      const id = card.dataset.id;
      const agent = agentById(id);
      const act = btn.dataset.act;
      if (act === 'start') startWithAgent(id);
      else if (act === 'copy') openAgentModal({ mode: 'copy', source: agent });
      else if (act === 'edit') openAgentModal({ mode: 'edit', agent });
      else if (act === 'delete') {
        if (pendingDeleteAgent === id) {
          clearTimeout(pendingDeleteTimer);
          pendingDeleteAgent = '';
          deleteCustomAgent(id);
        } else {
          pendingDeleteAgent = id;
          clearTimeout(pendingDeleteTimer);
          pendingDeleteTimer = setTimeout(() => {
            if (pendingDeleteAgent === id) {
              pendingDeleteAgent = '';
              renderAgentsView();
            }
          }, 3200);
          renderAgentsView();
        }
      }
    });

    // 智能体弹窗
    els.btnAgentCancel.addEventListener('click', closeAgentModal);
    els.btnAgentCancelX.addEventListener('click', closeAgentModal);
    els.agentModalScrim.addEventListener('click', closeAgentModal);
    els.btnAgentSave.addEventListener('click', saveAgentFromModal);
    els.agentIconRow.addEventListener('click', (e) => {
      const opt = e.target.closest('.icon-opt');
      if (!opt || !opt.dataset.icon) return;
      agentModalState.selectedIcon = opt.dataset.icon;
      renderIconRow();
      const again = els.agentIconRow.querySelector(`[data-icon="${agentModalState.selectedIcon}"]`);
      if (again) again.focus();
    });
    els.inputAgentTemp.addEventListener('input', () => {
      els.agentTempVal.textContent = Number(els.inputAgentTemp.value).toFixed(2);
    });
    els.agentModal.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.target === els.inputAgentName || e.target === els.inputAgentDesc)) {
        e.preventDefault();
        saveAgentFromModal();
        return;
      }
      if (e.key !== 'Tab') return;
      const nodes = els.agentModal.querySelectorAll('button, input, textarea, select, [tabindex]:not([tabindex="-1"])');
      const list = Array.from(nodes).filter((n) => !n.disabled && n.offsetParent !== null);
      if (!list.length) return;
      const first = list[0];
      const last = list[list.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    });

    // 聊天头部
    els.btnAgentChip.addEventListener('click', () => switchView('agents'));
    els.btnExportChat.addEventListener('click', exportActiveChat);
    els.btnClearChat.addEventListener('click', clearActiveChat);
    els.btnWebui.addEventListener('click', openWebui);
    els.btnWebui2.addEventListener('click', openWebui);
    els.bannerAction.addEventListener('click', async () => {
      const act = els.bannerAction.dataset.action;
      if (act === 'start') applyState(await api.start());
      else if (act === 'settings') openSettings();
      else if (act === 'models') {
        switchView('models');
        rescanModelFiles();
      }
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
        if (r.info.state && r.info.state.status === 'running') refreshModels(true);
      } else {
        toast(r.message || '端口无效', true);
      }
    });

    // 设置：模型目录 / llama.exe
    els.btnPickModels.addEventListener('click', pickModelsDirFlow);
    els.btnOpenModels.addEventListener('click', openModelsDirFlow);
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

    loadCustomAgents();
    const savedAgent = storageGet(STORAGE_AGENT) || 'general';
    activeAgentId = agentById(savedAgent).id;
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

    renderAgentLists();
    renderAgentChrome();
    renderAgentsView();
    renderConversations();
    renderMessages();
    renderModelUI();
    renderModelsView();
    updateComposer();
    switchView('chat');

    setInterval(tickUptime, 500);
    modelsTimer = setInterval(() => {
      if (service.status === 'running' && !document.hidden) refreshModels();
    }, 4000);
  }

  window.addEventListener('DOMContentLoaded', init);
})();