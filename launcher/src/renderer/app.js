(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const api = window.launcher;
  const core = window.ChatCore;
  const AgentCore = window.AgentCore;

  const STORAGE_CONVS = 'llamaLauncher.conversations.v2';
  const STORAGE_MODEL = 'llamaLauncher.model.v3';
  const STORAGE_AGENTS = 'llamaLauncher.agents.v3';
  const STORAGE_AGENT = 'llamaLauncher.agent.v3';
  const STORAGE_AGENT_CAT = 'llamaLauncher.agentCat.v1';
  const STORAGE_SIDEBAR = 'llamaLauncher.sidebar.v31';

  const MAX_ATTACHMENTS = 6;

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
    btnSidebarToggle: $('btnSidebarToggle'),
    sidebar: $('sidebar'),
    sbSearch: $('sbSearch'),
    convSearch: $('convSearch'),
    btnConvSearchClear: $('btnConvSearchClear'),
    navAgentCount: $('navAgentCount'),
    navModelCount: $('navModelCount'),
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
    agentMenu: $('agentMenu'),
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
    btnScrollBottom: $('btnScrollBottom'),
    btnAttach: $('btnAttach'),
    attachRow: $('attachRow'),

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
    agentsEmpty: $('agentsEmpty'),
    btnAgentFilterReset: $('btnAgentFilterReset'),
    agentSearch: $('agentSearch'),
    agentFilter: $('agentFilter'),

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
    inputAgentCategory: $('inputAgentCategory'),
    agentsCatTitle: $('agentsCatTitle'),
    agentsCatDesc: $('agentsCatDesc'),
    agentsCatCount: $('agentsCatCount'),
    btnAgentsBackAll: $('btnAgentsBackAll'),
    agentsEmptyTitle: $('agentsEmptyTitle'),
    agentsEmptySub: $('agentsEmptySub'),

    // v3.1.2：模型中心（本地体检 + HF 在线库）
    tabLocalModels: $('tabLocalModels'),
    tabOnlineModels: $('tabOnlineModels'),
    modelLocalPane: $('modelLocalPane'),
    modelOnlinePane: $('modelOnlinePane'),
    btnHealthScan: $('btnHealthScan'),
    healthBanner: $('healthBanner'),
    btnEmptyGoOnline: $('btnEmptyGoOnline'),
    hfNetDot: $('hfNetDot'),
    hfNetText: $('hfNetText'),
    btnHfTestNet: $('btnHfTestNet'),
    btnOpenNetSettings: $('btnOpenNetSettings'),
    hfSearchInput: $('hfSearchInput'),
    hfSortSelect: $('hfSortSelect'),
    btnHfSearch: $('btnHfSearch'),
    hfRecommendInput: $('hfRecommendInput'),
    btnHfRecommend: $('btnHfRecommend'),
    hfStatusLine: $('hfStatusLine'),
    hfResults: $('hfResults'),
    selectHfRoute: $('selectHfRoute'),
    inputHfMirror: $('inputHfMirror'),
    inputHfProxy: $('inputHfProxy'),
    inputHfToken: $('inputHfToken'),
    btnHfNetSave: $('btnHfNetSave'),
    btnHfNetTest: $('btnHfNetTest'),
    hfNetResult: $('hfNetResult'),
    repoModal: $('repoModal'),
    repoModalTitle: $('repoModalTitle'),
    repoModalBody: $('repoModalBody'),
    repoModalScrim: $('repoModalScrim'),
    btnRepoCloseX: $('btnRepoCloseX'),
    btnRepoCancel: $('btnRepoCancel'),
    btnRepoDownload: $('btnRepoDownload'),
    chkDownloadPreflight: $('chkDownloadPreflight'),
    diagModal: $('diagModal'),
    diagModalTitle: $('diagModalTitle'),
    diagModalBody: $('diagModalBody'),
    diagModalScrim: $('diagModalScrim'),
    btnDiagCloseX: $('btnDiagCloseX'),
    btnDiagClose: $('btnDiagClose'),
    btnDiagCopy: $('btnDiagCopy'),
    btnDiagOpenDir: $('btnDiagOpenDir'),
    dlDock: $('dlDock'),
    dlDockBody: $('dlDockBody'),
    dlDockSummary: $('dlDockSummary'),
    btnDlDockToggle: $('btnDlDockToggle'),
    btnDlDockHide: $('btnDlDockHide'),
    btnDlMini: $('btnDlMini'),
    btnDlMiniText: $('btnDlMiniText'),

    // 设置弹窗
    drawerScrim: $('drawerScrim'),
    settingsDrawer: $('settingsDrawer'),
    btnCloseDrawer: $('btnCloseDrawer'),
    setNav: $('setNav'),
    drawerBody: $('drawerBody'),
    aboutVersion: $('aboutVersion'),
    aboutVersion2: $('aboutVersion2'),
    btnSidebarCollapse: $('btnSidebarCollapse'),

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
  let agentCategory = 'all';
  let selectedCardAgentId = '';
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

  // v3.1：布局 / 搜索 / 菜单 / 附件
  let sidebarCollapsed = false;
  let convQuery = '';
  let renamingConvId = '';
  let renameAutoSelect = false;
  let renderingConvList = false;
  let agentQuery = '';
  let agentFilter = 'all';
  let agentMenuOpen = false;
  let pendingAttachments = [];
  let setSection = 'service';
  let toolRunning = false;
  let localGroups = [];
  let healthMap = {};
  let lastHealthScan = null;
  let healthScanBusy = false;
  let autoHealthRan = false;
  let hardwareInfo = null;
  let modelCenterTab = 'local';
  let hfNetInfo = null;
  let hfSearchSeq = 0;
  let hfRepoSeq = 0;
  let hfOnlineInitialized = false;
  const hfGroupRegistry = new Map();
  let repoModalState = {
    repoId: '',
    repo: null,
    groups: [],
    base: '',
    selectedMainKey: '',
    selectedExtras: new Set(),
    files: [],
    totalBytes: 0,
    lastFocus: null
  };
  let currentDiagReport = null;
  const dlTasks = new Map();
  const dlRequests = new Map(); // taskId -> { repoId, files, preflight, force }
  const dlPrevStatus = new Map();
  let dlDockHidden = false;
  let dlDockCollapsed = false;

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

  /** 中文/日文/韩文输入法组合态守卫：isComposing 或 keyCode 229 都代表按键属于输入法候选确认 */
  function isImeComposing(e) {
    return !!(e && (e.isComposing || e.keyCode === 229 || e.which === 229));
  }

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
  // 侧边栏收起 / 服务按钮文案
  // ------------------------------------------------------------------

  function updateSvcToggleLabel(status) {
    const st = status || service.status || 'stopped';
    const short = sidebarCollapsed;
    let label = '启动服务';
    if (st === 'running') label = short ? '停止' : '停止服务';
    else if (st === 'starting') label = short ? '启动中' : '启动中…';
    else if (st === 'stopping') label = short ? '停止中' : '停止中…';
    else if (st === 'error') label = short ? '重试' : '重试启动';
    else label = short ? '启动' : '启动服务';
    els.btnSvcToggle.textContent = label;
  }

  function setSidebarCollapsed(collapsed, opts = {}) {
    sidebarCollapsed = !!collapsed;
    document.body.dataset.sidebar = sidebarCollapsed ? 'collapsed' : 'open';
    els.sidebar.classList.toggle('is-collapsed', sidebarCollapsed);
    els.btnSidebarToggle.setAttribute('aria-expanded', sidebarCollapsed ? 'false' : 'true');
    els.btnSidebarToggle.title = sidebarCollapsed ? '展开侧边栏 (Ctrl+B)' : '收起侧边栏 (Ctrl+B)';
    if (els.btnSidebarCollapse) els.btnSidebarCollapse.textContent = sidebarCollapsed ? '展开' : '收起';
    try {
      localStorage.setItem(STORAGE_SIDEBAR, sidebarCollapsed ? 'collapsed' : 'open');
    } catch {
      /* 忽略 */
    }
    const known = ['stopped', 'starting', 'running', 'stopping', 'error'].includes(service.status) ? service.status : 'stopped';
    updateSvcToggleLabel(known);
    if (!opts.silent) {
      requestAnimationFrame(updateScrollButton);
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
    els.sbSearch.hidden = view !== 'chat';

    if (view !== 'chat') {
      closeModelMenu();
      closeAgentMenu();
    } else {
      requestAnimationFrame(updateScrollButton);
    }

    if (view === 'models') {
      renderModelsView();
      ensureHardwareLoaded();
      // 每次进入模型中心都重新扫盘，保证 localGroups 与磁盘最新文件同步（首次进入也不能跳过）
      rescanModelFiles();
      if (!autoHealthRan) runAutoHealthCheck({ silent: true });
      if (changed && service.status === 'running') refreshModels(true);
    } else if (view === 'agents') {
      renderAgentLists();
      renderAgentsView();
    } else if (view === 'chat') {
      renderAgentChrome();
      updateComposer();
    }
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

  function convGroupLabel(ts) {
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const t = Number(ts) || 0;
    if (t >= todayStart) return '今天';
    if (t >= todayStart - 86400000) return '昨天';
    if (t >= todayStart - 6 * 86400000) return '过去 7 天';
    return '更早';
  }

  function convMatchesQuery(conv, q) {
    if (!q) return true;
    if (String(conv.title || '').toLowerCase().includes(q)) return true;
    return (conv.messages || []).some((m) => m && typeof m.content === 'string' && m.content.toLowerCase().includes(q));
  }

  const RENAME_ICON_SVG =
    '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20l1-4.2L16.4 4.4a2 2 0 0 1 2.8 0l.4.4a2 2 0 0 1 0 2.8L8.2 19 4 20z"/></svg>';

  function renderConversations() {
    // 重绘前保留正在编辑的重命名输入框状态（文本、光标、是否聚焦），避免后台刷新清空用户输入
    renderingConvList = true;
    const prevInput = els.convList.querySelector('.conv-rename-input');
    const liveRename =
      prevInput && prevInput.isConnected
        ? {
            value: prevInput.value,
            start: prevInput.selectionStart,
            end: prevInput.selectionEnd,
            focused: document.activeElement === prevInput
          }
        : null;
    els.convList.textContent = '';
    els.convCount.textContent = String(conversations.length);
    if (els.btnConvSearchClear) els.btnConvSearchClear.hidden = !convQuery;
    if (!conversations.length) {
      renderingConvList = false;
      const empty = document.createElement('div');
      empty.className = 'conv-empty';
      const b = document.createElement('b');
      b.textContent = '还没有会话';
      empty.append(b, document.createTextNode('发送消息后会自动保存在这里。'));
      els.convList.append(empty);
      return;
    }
    const q = convQuery.trim().toLowerCase();
    const visible = conversations.filter((c) => convMatchesQuery(c, q));
    if (!visible.length) {
      const empty = document.createElement('div');
      empty.className = 'conv-empty';
      const b = document.createElement('b');
      b.textContent = '没有找到匹配的对话';
      empty.append(b, document.createTextNode('换个关键词试试，或清空搜索。'));
      els.convList.append(empty);
      renderingConvList = false;
      return;
    }
    const frag = document.createDocumentFragment();
    let lastGroup = '';
    for (const conv of visible) {
      const group = convGroupLabel(conv.updatedAt || conv.createdAt);
      if (group !== lastGroup) {
        const label = document.createElement('div');
        label.className = 'conv-group-label';
        label.textContent = group;
        frag.append(label);
        lastGroup = group;
      }
      const isRenaming = renamingConvId === conv.id;
      const item = document.createElement('div');
      item.className = 'conv-item' + (conv.id === activeId ? ' is-active' : '') + (isRenaming ? ' is-renaming' : '');
      item.dataset.id = conv.id;
      item.setAttribute('role', 'listitem');
      item.tabIndex = 0;

      const agent = agentById(conv.agentId);
      const glyph = document.createElement('span');
      glyph.className = 'conv-agent';
      glyph.dataset.agent = agent.id;
      glyph.title = `智能体：${agent.name}`;
      glyph.innerHTML = AgentCore.iconSvg(agent.icon, 15);

      if (isRenaming) {
        const input = document.createElement('input');
        input.className = 'conv-rename-input';
        input.type = 'text';
        input.maxLength = 60;
        input.value = liveRename && !renameAutoSelect ? liveRename.value : conv.title || '新对话';
        input.setAttribute('aria-label', '重命名对话');
        input.dataset.renameInput = '1';
        item.append(glyph, input);
        frag.append(item);
        continue;
      }

      const title = document.createElement('span');
      title.className = 'conv-title';
      title.textContent = conv.title || '新对话';
      title.title = `${conv.title || '新对话'}（双击重命名）`;
      title.dataset.renameTrigger = '1';

      const actions = document.createElement('span');
      actions.className = 'conv-actions';
      const rename = document.createElement('button');
      rename.type = 'button';
      rename.className = 'conv-act conv-rename';
      rename.dataset.rename = '1';
      rename.title = '重命名';
      rename.setAttribute('aria-label', '重命名');
      rename.innerHTML = RENAME_ICON_SVG;

      const del = document.createElement('button');
      del.className = 'conv-del';
      del.type = 'button';
      del.dataset.del = '1';
      del.title = '删除会话';
      del.setAttribute('aria-label', '删除会话');
      del.innerHTML =
        '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M5.5 5.5l13 13M18.5 5.5l-13 13"/></svg>';
      actions.append(rename, del);

      item.append(glyph, title, actions);
      frag.append(item);
    }
    els.convList.append(frag);
    renderingConvList = false;

    if (renamingConvId) {
      const input = els.convList.querySelector('.conv-rename-input');
      if (input) {
        if (renameAutoSelect) {
          renameAutoSelect = false;
          input.focus({ preventScroll: true });
          input.select();
        } else if (liveRename && liveRename.focused) {
          // 旧输入框在重绘中被移除导致焦点掉到 body：自动恢复到新输入框原光标位置，不打断用户输入
          input.focus({ preventScroll: true });
          if (typeof liveRename.start === 'number' && typeof liveRename.end === 'number') {
            try { input.setSelectionRange(liveRename.start, liveRename.end); } catch { /* 忽略 */ }
          }
        }
      }
    }
  }

  function startRenameConversation(id) {
    const conv = conversations.find((c) => c.id === id);
    if (!conv) return;
    renamingConvId = id;
    renameAutoSelect = true;
    renderConversations();
  }

  function finishRenameConversation(value) {
    if (!renamingConvId) return;
    const id = renamingConvId;
    renamingConvId = '';
    const conv = conversations.find((c) => c.id === id);
    if (!conv) {
      renderConversations();
      return;
    }
    const next = clampChars(String(value == null ? '' : value).replace(/\s+/g, ' ').trim(), 60);
    if (next && next !== conv.title) {
      conv.title = next;
      saveConversations();
      renderConversations();
      renderMessages();
      toast('已重命名对话');
    } else {
      renderConversations();
    }
  }

  function cancelRenameConversation() {
    if (!renamingConvId) return;
    renamingConvId = '';
    renderConversations();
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
    renamingConvId = '';
    clearAttachments();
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
    const tones = ['is-celadon', 'is-mist', 'is-jade'];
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
    const toolMode = isToolAgent(agent);
    els.agentChipIcon.innerHTML = AgentCore.iconSvg(agent.icon, 14);
    els.agentChipName.textContent = agent.name;
    els.btnAgentChip.title = `当前智能体：${agent.name} — 点击切换（切换不会离开当前会话）`;
    if (els.btnModelPicker) els.btnModelPicker.hidden = toolMode;
    if (els.modelMenu && toolMode) closeModelMenu();
    els.emptyGlyph.innerHTML = AgentCore.iconSvg(agent.icon, 27);
    els.emptyTitle.textContent = welcomeTitle(agent);
    renderSuggestions(agent);
    updateGenParams();
    updateBanner();
    if (agentMenuOpen) renderAgentMenu();
  }

  function renderAgentMenu() {
    els.agentMenu.textContent = '';
    const current = chatAgent();
    const frag = document.createDocumentFragment();
    for (const agent of allAgents()) {
      const isCurrent = agent.id === current.id;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'am-item' + (isCurrent ? ' is-current' : '');
      btn.dataset.agent = agent.id;
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', isCurrent ? 'true' : 'false');

      const ico = document.createElement('span');
      ico.className = 'am-ico';
      ico.innerHTML = AgentCore.iconSvg(agent.icon, 15);

      const text = document.createElement('span');
      text.className = 'am-text';
      const name = document.createElement('span');
      name.className = 'am-name';
      name.textContent = agent.name;
      const desc = document.createElement('span');
      desc.className = 'am-desc';
      desc.textContent = agent.desc || '还没有写简介';
      text.append(name, desc);

      btn.append(ico, text);
      if (isCurrent) {
        const cur = document.createElement('span');
        cur.className = 'am-cur';
        cur.textContent = '当前';
        btn.append(cur);
      }
      frag.append(btn);
    }
    const sep = document.createElement('div');
    sep.className = 'am-sep';
    frag.append(sep);
    const manage = document.createElement('button');
    manage.type = 'button';
    manage.className = 'am-manage';
    manage.dataset.manageAgents = '1';
    manage.textContent = '管理全部智能体（新建 / 编辑 / 删除）…';
    frag.append(manage);
    els.agentMenu.append(frag);
  }

  function openAgentMenu() {
    closeModelMenu();
    agentMenuOpen = true;
    document.body.dataset.agentMenu = 'open';
    els.agentMenu.hidden = false;
    els.btnAgentChip.setAttribute('aria-expanded', 'true');
    renderAgentMenu();
    const viewW = els.viewChat.clientWidth || 800;
    const left = Math.max(12, Math.min(els.btnAgentChip.offsetLeft, viewW - 344));
    els.agentMenu.style.left = `${Math.round(left)}px`;
  }

  function closeAgentMenu() {
    if (!agentMenuOpen) return;
    agentMenuOpen = false;
    delete document.body.dataset.agentMenu;
    els.agentMenu.hidden = true;
    els.btnAgentChip.setAttribute('aria-expanded', 'false');
  }

  function isToolAgent(agent) {
    return !!(agent && Array.isArray(agent.tools) && agent.tools.length > 0);
  }

  /** 左侧只渲染领域类目（is-active 只可能有一个，代表当前选中的类目） */
  function renderAgentLists() {
    const all = allAgents();
    if (els.navAgentCount) els.navAgentCount.textContent = String(all.length);
    const cats = AgentCore.AGENT_CATEGORIES;
    if (!cats.some((c) => c.key === agentCategory)) agentCategory = 'all';
    els.agentCount.textContent = String(cats.length);
    els.agentList.textContent = '';

    const frag = document.createDocumentFragment();
    for (const cat of cats) {
      const count =
        cat.key === 'all'
          ? all.filter((a) => agentFilter === 'all' || (agentFilter === 'builtin' ? a.builtin : !a.builtin)).length
          : all.filter((a) => a.category === cat.key && (agentFilter === 'all' || (agentFilter === 'builtin' ? a.builtin : !a.builtin))).length;
      const on = cat.key === agentCategory;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'agent-list-item' + (on ? ' is-active' : '');
      btn.dataset.cat = cat.key;
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
      btn.title = `${cat.label} — ${cat.desc}`;

      const ico = document.createElement('span');
      ico.className = 'ali-ico';
      ico.innerHTML = AgentCore.iconSvg(cat.icon, 16);

      const text = document.createElement('span');
      text.className = 'ali-text';
      const name = document.createElement('span');
      name.className = 'ali-name';
      name.textContent = cat.label;
      text.append(name);

      const tag = document.createElement('span');
      tag.className = 'ali-tag mono';
      tag.textContent = String(count);

      btn.append(ico, text, tag);
      frag.append(btn);
    }
    els.agentList.append(frag);
  }

  function getVisibleAgentsForGrid() {
    const q = agentQuery.trim().toLowerCase();
    const sourceOk = (a) => agentFilter === 'all' || (agentFilter === 'builtin' ? !!a.builtin : !a.builtin);
    return allAgents().filter((agent) => {
      if (!sourceOk(agent)) return false;
      if (q) return `${agent.name || ''}\n${agent.desc || ''}\n${agent.prompt || ''}`.toLowerCase().includes(q);
      if (agentCategory !== 'all' && agent.category !== agentCategory) return false;
      return true;
    });
  }

  function renderAgentsView() {
    const settings = (info && info.settings) || {};
    const globalTemp = typeof settings.temperature === 'number' ? settings.temperature : 0.8;
    const list = getVisibleAgentsForGrid();
    const q = agentQuery.trim();
    const cat = AgentCore.getCategory(agentCategory);

    for (const chip of els.agentFilter.querySelectorAll('.filter-chip')) {
      const on = chip.dataset.filter === agentFilter;
      chip.classList.toggle('is-active', on);
      chip.setAttribute('aria-selected', on ? 'true' : 'false');
    }

    if (els.agentsCatTitle) els.agentsCatTitle.textContent = q ? `搜索「${q}」` : cat.label;
    if (els.agentsCatDesc) els.agentsCatDesc.textContent = q ? `在所有类目中匹配名称、简介或提示词` : cat.desc;
    if (els.agentsCatCount) els.agentsCatCount.textContent = `共 ${list.length} 个`;
    if (els.btnAgentsBackAll) els.btnAgentsBackAll.hidden = !q && agentCategory === 'all' && agentFilter === 'all';

    // 左侧类目栏同步刷新（确保来源筛选切换后计数同步）
    renderAgentLists();

    els.agentsGrid.textContent = '';
    const isEmpty = list.length === 0;
    els.agentsGrid.hidden = isEmpty;
    if (els.agentsEmpty) els.agentsEmpty.hidden = !isEmpty;
    if (isEmpty) {
      if (els.agentsEmptyTitle) {
        els.agentsEmptyTitle.textContent = q
          ? '没有找到匹配的智能体'
          : agentFilter === 'custom'
            ? '这个类目下还没有你的自定义智能体'
            : '该类目下暂时没有匹配的智能体';
      }
      if (els.agentsEmptySub) {
        els.agentsEmptySub.textContent = '可以点「查看全部智能体」浏览全部，或点击右上角「新建智能体」创建一个。';
      }
      return;
    }

    const frag = document.createDocumentFragment();
    for (const agent of list) {
      const isCurrentChat = agent.id === chatAgent().id;
      const isSelected = agent.id === selectedCardAgentId;
      const aCat = AgentCore.getCategory(agent.category);
      const card = document.createElement('article');
      card.className = 'agent-card' + (isSelected ? ' is-selected' : '');
      card.dataset.id = agent.id;
      card.dataset.category = agent.category || '';
      card.setAttribute('tabindex', '0');
      card.setAttribute('aria-label', `${agent.name} — 点击选中，点击开始对话进入聊天`);

      const top = document.createElement('div');
      top.className = 'ac-top';
      const ico = document.createElement('span');
      ico.className = 'ac-ico' + (isToolAgent(agent) ? ' is-tool' : '');
      ico.innerHTML = AgentCore.iconSvg(agent.icon, 20);
      const nameWrap = document.createElement('div');
      nameWrap.className = 'ac-name-wrap';
      const name = document.createElement('span');
      name.className = 'ac-name';
      name.textContent = agent.name;
      name.title = agent.name;
      nameWrap.append(name);

      const badges = document.createElement('div');
      badges.className = 'ac-badges';
      if (isCurrentChat) {
        const cur = document.createElement('span');
        cur.className = 'ac-badge is-active';
        cur.textContent = '当前助手';
        badges.append(cur);
      }
      if (isToolAgent(agent)) {
        const tb = document.createElement('span');
        tb.className = 'ac-badge is-tool';
        tb.textContent = '工具执行';
        badges.append(tb);
      } else if (!agent.builtin) {
        const cb = document.createElement('span');
        cb.className = 'ac-badge is-custom';
        cb.textContent = '自定义';
        badges.append(cb);
      }
      nameWrap.append(badges);
      top.append(ico, nameWrap);

      const desc = document.createElement('p');
      desc.className = 'ac-desc';
      desc.textContent = agent.desc || '还没有写简介。';

      const meta = document.createElement('div');
      meta.className = 'ac-meta';
      const catChip = document.createElement('span');
      catChip.className = 'chip';
      catChip.textContent = aCat.key === 'all' ? '全部' : aCat.shortLabel;
      const tempChip = document.createElement('span');
      tempChip.className = 'chip';
      tempChip.textContent = isToolAgent(agent)
        ? '无需模型在线'
        : agent.temperature == null
          ? `温度 ${globalTemp.toFixed(2)}`
          : `温度 ${Number(agent.temperature).toFixed(2)}`;
      meta.append(catChip, tempChip);

      const actions = document.createElement('div');
      actions.className = 'ac-actions';
      const startBtn = document.createElement('button');
      startBtn.type = 'button';
      startBtn.className = 'btn btn-mini is-primary';
      startBtn.dataset.act = 'start';
      startBtn.textContent = isToolAgent(agent) ? '使用此工具' : '开始对话';
      if (isToolAgent(agent)) startBtn.dataset.labelKind = 'start';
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

      card.append(top, desc, meta, actions);
      frag.append(card);
    }
    els.agentsGrid.append(frag);
  }

  /** 左栏类目切换：只更新类目状态与右栏网格，绝不改变当前视图或会话 */
  function setAgentCategory(key, opts = {}) {
    if (!AgentCore.AGENT_CATEGORIES.some((c) => c.key === key)) key = 'all';
    agentCategory = key;
    selectedCardAgentId = '';
    if (!opts.silent) {
      storageSet(STORAGE_AGENT_CAT, key);
      // 点了明确类目时清掉旧搜索词，让该类目内容完整呈现
      if (agentQuery) {
        agentQuery = '';
        if (els.agentSearch) els.agentSearch.value = '';
      }
    }
    renderAgentLists();
    renderAgentsView();
  }

  /** 点击右侧卡片正文：只选中这张卡片（单一 is-selected 高亮），不跳对话 */
  function selectAgentCard(id) {
    const agent = allAgents().find((a) => a.id === id);
    if (!agent) return;
    selectedCardAgentId = selectedCardAgentId === agent.id ? '' : agent.id;
    renderAgentsView();
  }

  function resetAgentsFilters() {
    agentQuery = '';
    agentFilter = 'all';
    agentCategory = 'all';
    selectedCardAgentId = '';
    storageSet(STORAGE_AGENT_CAT, 'all');
    if (els.agentSearch) els.agentSearch.value = '';
    renderAgentLists();
    renderAgentsView();
  }

  /** 明确点击「开始对话」：与指定智能体开启一个新会话 */
  function startWithAgent(id) {
    if (stream || toolRunning) {
      toast('正在生成回复或执行工具，请稍候再切换');
      return;
    }
    const agent = agentById(id);
    activeAgentId = agent.id;
    storageSet(STORAGE_AGENT, activeAgentId);
    activeId = '';
    pendingDeleteAgent = '';
    renamingConvId = '';
    closeAgentMenu();
    clearAttachments();
    switchView('chat');
    renderConversations();
    renderMessages();
    renderAgentChrome();
    renderAgentLists();
    renderAgentsView();
    updateComposer();
    els.input.focus();
    toast(`已开始新对话 · 当前智能体：${agent.name}`);
  }

  /** 对话内顶部智能体菜单切换：原地更新当前会话的 agentId，绝不清空 activeId、绝不离开当前会话 */
  function switchAgentInPlace(id) {
    if (stream || toolRunning) {
      toast('正在生成回复或执行工具，请先停止或稍候再切换');
      return;
    }
    const agent = agentById(id);
    activeAgentId = agent.id;
    storageSet(STORAGE_AGENT, activeAgentId);
    const conv = activeConv();
    if (conv) {
      conv.agentId = agent.id;
      saveConversations();
    }
    closeAgentMenu();
    renderConversations();
    renderAgentChrome();
    renderMessages();
    renderAgentLists();
    renderAgentsView();
    updateComposer();
    toast(conv ? `当前对话已切换为「${agent.name}」，历史消息保留` : `新对话将使用「${agent.name}」`);
  }

  function deleteCustomAgent(id) {
    const target = customAgents.find((a) => a.id === id);
    if (!target) return;
    if ((stream || toolRunning) && activeConv() && activeConv().agentId === id) {
      toast('这个智能体正在执行任务，请先停止或等待完成');
      return;
    }
    customAgents = customAgents.filter((a) => a.id !== id);
    saveCustomAgents();
    pendingDeleteAgent = '';
    if (selectedCardAgentId === id) selectedCardAgentId = '';
    if (activeAgentId === id) {
      activeAgentId = 'general';
      storageSet(STORAGE_AGENT, activeAgentId);
    }
    let changedConv = false;
    for (const c of conversations) {
      if (c.agentId === id) {
        c.agentId = 'general';
        changedConv = true;
      }
    }
    if (changedConv) saveConversations();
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
    closeAgentMenu();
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
      els.inputAgentCategory.value = AgentCore.normalizeCategory(source.category, 'study');
      agentModalState.selectedIcon = AgentCore.ICON_KEYS.includes(source.icon) ? source.icon : 'spark';
    } else {
      els.inputAgentName.value = '';
      els.inputAgentDesc.value = '';
      els.inputAgentPrompt.value = '';
      els.inputAgentTemp.value = '0.7';
      els.inputAgentSuggest.value = '';
      els.inputAgentCategory.value = agentCategory !== 'all' ? agentCategory : 'study';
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
      category: els.inputAgentCategory ? els.inputAgentCategory.value : 'study',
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
    agentCategory = agent.category || 'study';
    storageSet(STORAGE_AGENT_CAT, agentCategory);
    closeAgentModal();
    renderAgentLists();
    renderAgentsView();
    renderAgentChrome();
    updateComposer();
    toast(`已创建「${agent.name}」，已放入「${AgentCore.getCategory(agentCategory).label}」类目`);
  }

  // ------------------------------------------------------------------
  // 模型列表（/v1/models，router 模式返回目录里的全部 gguf）
  // ------------------------------------------------------------------

  const modelStatusLabel = (s) => (s === 'loaded' ? '已加载' : s === 'loading' ? '加载中' : s === 'failed' ? '加载失败' : '未加载');
  const currentModel = () => models.find((m) => m.id === selectedModel) || null;

  function modelFileInfo(id) {
    const groups = Array.isArray(localGroups) ? localGroups : [];
    const idLower = String(id || '').toLowerCase();
    const g =
      groups.find((x) => String(x.id || '').toLowerCase() === idLower) ||
      groups.find((x) => String(x.baseId || '').toLowerCase() === idLower) ||
      groups.find((x) => x.name === id || x.name === `${id}.gguf`) ||
      null;
    if (g) return { name: g.name, size: g.size, shardCount: g.shardCount };
    const files = (info && info.models && info.models.files) || [];
    return files.find((f) => f && (f.name === id || f.name === `${id}.gguf` || f.name.replace(/\.gguf$/i, '') === id)) || null;
  }

  /** 过滤非首分片（00002-of-000NN 单独加载必败）与 mmproj 视觉配件，避免列表重复/误加载 */
  function isSecondaryShardId(id) {
    const s = String(id || '');
    if (/^mmproj[-_.]/i.test(s) || /[-_.]mmproj[-_.]/i.test(s)) return true;
    const m = /-(\d{5})-of-(\d{5})$/i.exec(s);
    return !!(m && Number(m[1]) > 1);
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
    if (els.navModelCount) els.navModelCount.textContent = String(models.length);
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
      item.textContent = service.status === 'running' ? '未发现模型 — 去「模型」工作区在线下载' : '本地暂无主模型 — 去「模型」工作区下载';
      item.addEventListener('click', () => {
        closeModelMenu();
        switchView('models');
      });
      els.modelMenu.append(item);
      return;
    }
    const frag = document.createDocumentFragment();
    for (const m of models) {
      if (isSecondaryShardId(m.id)) continue;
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
      return (data.data || [])
        .filter((m) => m && m.id && !isSecondaryShardId(m.id))
        .map((m) => {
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
      applyOfflineModelFallback();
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

  function applyOfflineModelFallback() {
    const fallback = (localGroups || []).map((g) => ({ id: g.id || g.baseId, status: 'unloaded', port: 0 }));
    const sig = 'offline:' + JSON.stringify(fallback);
    if (modelsSig === sig) {
      renderModelsView();
      return;
    }
    modelsSig = sig;
    models = fallback;
    reconcileModel();
    renderModelUI();
    updateBanner();
    updateComposer();
  }

  /** 构建本地模型卡片数据：以磁盘分片聚合结果为主，合并 router 实时加载状态；即使服务未启动也有完整列表 */
  function buildLocalModelEntries() {
    const out = [];
    const usedIds = new Set();
    for (const g of localGroups || []) {
      const gid = g.id || g.baseId;
      const m = models.find(
        (x) =>
          x.id === gid ||
          (x.id.toLowerCase() === String(gid).toLowerCase()) ||
          (!g.inSubdir && (x.id === g.baseId || x.id === g.name || `${x.id}.gguf`.toLowerCase() === String(g.name).toLowerCase()))
      );
      const id = m ? m.id : gid;
      usedIds.add(id);
      out.push({
        id,
        baseId: g.baseId,
        fileName: g.name,
        filePath: g.filePath || '',
        relDir: g.relDir || '',
        inSubdir: !!g.inSubdir,
        size: g.size,
        shardCount: g.shardCount || 1,
        presentShards: g.presentShards,
        status: m ? m.status : 'unloaded',
        port: m && m.port ? m.port : 0
      });
    }
    // 兼容 router 扫到的其它来源模型（如外部缓存目录），只要不在上面的磁盘分组里就补进来
    for (const m of models) {
      if (usedIds.has(m.id) || isSecondaryShardId(m.id)) continue;
      const file = modelFileInfo(m.id);
      out.push({
        id: m.id,
        baseId: m.id,
        fileName: file ? file.name : `${m.id}.gguf`,
        filePath: '',
        relDir: '',
        inSubdir: false,
        size: file ? file.size : 0,
        shardCount: file && file.shardCount ? file.shardCount : 1,
        status: m.status || 'unloaded',
        port: m.port || 0
      });
    }
    return out;
  }

  function renderHealthBadgeButton(report) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mc-health-btn ' + (report.severity === 'error' ? 'is-error' : report.severity === 'warning' ? 'is-warn' : 'is-ok');
    btn.dataset.act = 'diag';
    const icon = report.severity === 'error' ? '✕' : report.severity === 'warning' ? '!' : '✓';
    const label =
      report.severity === 'error'
        ? '体检异常 · 点击查看原因'
        : report.severity === 'warning'
          ? '需要注意 · 查看详情'
          : '体检正常';
    btn.innerHTML = `<span class="mc-h-ico">${icon}</span><span>${label}</span>`;
    btn.title = report.verdict || label;
    return btn;
  }

  function renderModelsView() {
    const running = service.status === 'running';
    const entries = buildLocalModelEntries();

    // 统计条（基于本地磁盘真实主模型数，不受服务启停影响）
    const loadedCount = models.filter((m) => m.status === 'loaded').length;
    els.statTotal.textContent = String(entries.length);
    els.statLoaded.textContent = String(loadedCount);
    if (hardwareInfo && hardwareInfo.vramTotalMiB) {
      const shortGpu = String(hardwareInfo.gpuName || 'GPU')
        .replace(/^Intel\(R\)\s*/i, 'Intel ')
        .replace(/^NVIDIA\s+/i, '')
        .replace(/\(TM\)/g, '')
        .trim();
      els.statBackend.textContent = `${shortGpu} · ${(hardwareInfo.vramTotalMiB / 1024).toFixed(1)} GB`;
      els.statBackend.title = `${hardwareInfo.gpuName || ''}（${hardwareInfo.gpuBackend || 'GPU'}）空闲约 ${Math.round((hardwareInfo.vramFreeMiB || 0) / 1024)} GB`;
    } else {
      els.statBackend.textContent = info && info.llama && info.llama.tag ? `Vulkan · ${info.llama.tag}` : 'Vulkan ×64';
      els.statBackend.title = '推理后端';
    }

    // 顶部体检汇总横幅
    renderHealthBanner(entries);

    // 空状态
    els.modelsEmptyGlyph.innerHTML = MODEL_GLYPH_SVG;
    if (!entries.length) {
      els.modelsGrid.hidden = true;
      els.modelsGrid.textContent = '';
      els.modelsEmpty.hidden = false;
      els.modelsEmptyTitle.textContent = '还没有发现本地主模型';
      els.modelsEmptyDesc.textContent =
        '模型目录里没有找到可独立运行的 .gguf 主模型（非首分片和 mmproj 配件不会重复列出）。可以直接去在线模型库一键下载适合显卡的模型。';
      const steps = els.modelsEmpty.querySelector('.models-empty-steps');
      if (steps) steps.hidden = false;
      return;
    }

    els.modelsEmpty.hidden = true;
    els.modelsGrid.hidden = false;
    els.modelsGrid.textContent = '';
    const frag = document.createDocumentFragment();

    for (const m of entries) {
      const status = m.status || 'unloaded';
      const busy = modelBusy[m.id] || '';
      const isSelected = m.id === selectedModel;
      const health = healthMap[m.id] || healthMap[m.fileName] || null;
      const hasHealthErr = !!(health && health.severity === 'error');

      const card = document.createElement('article');
      card.className = 'model-card' + (hasHealthErr ? ' has-error' : health && health.severity === 'ok' ? ' is-healthy' : '');
      card.dataset.id = m.id;
      card.dataset.status = status;
      if (health) card.dataset.health = health.severity;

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
      name.title = m.fileName;
      const fileEl = document.createElement('div');
      fileEl.className = 'mc-file';
      const shardText = m.shardCount > 1 ? `${m.shardCount} 个分片已合并` : m.fileName;
      fileEl.textContent = m.relDir ? `${m.relDir}/ · ${m.shardCount > 1 ? shardText : m.fileName}` : shardText;
      fileEl.title = m.relDir ? `${m.relDir}/${m.fileName}${m.shardCount > 1 ? `（共 ${m.shardCount} 片，已合并）` : ''}` : fileEl.textContent;
      title.append(name, fileEl);
      const chip = document.createElement('span');
      chip.className = 'mc-chip';
      chip.dataset.status = status;
      chip.textContent = busy === 'load' && status === 'unloaded' ? '请求中…' : busy === 'unload' ? '卸载中…' : running ? modelStatusLabel(status) : '本地文件';
      top.append(glyph, title, chip);

      card.append(top);

      // 体检徽标行：一眼看出能不能跑，点一下就出诊断报告
      if (health) {
        const hbWrap = document.createElement('div');
        hbWrap.className = 'mc-health-row';
        hbWrap.append(renderHealthBadgeButton(health));
        card.append(hbWrap);
      }

      const meta = document.createElement('div');
      meta.className = 'mc-meta';
      const sizeSpan = document.createElement('span');
      sizeSpan.innerHTML = `大小 <b>${m.size ? core.formatBytes(m.size) : '未知'}</b>`;
      meta.append(sizeSpan);
      if (m.port) {
        const portSpan = document.createElement('span');
        portSpan.innerHTML = `端口 <b>${m.port}</b>`;
        meta.append(portSpan);
      }
      if (health && health.severity === 'error') {
        const why = document.createElement('div');
        why.className = 'mc-health-note is-err';
        why.textContent = health.verdict || '该文件无法被当前 llama.cpp 直接加载';
        meta.append(why);
      } else if (health && health.summary) {
        const fit = document.createElement('div');
        fit.className = 'mc-health-note';
        fit.textContent = health.summary;
        meta.append(fit);
      } else if (status === 'failed') {
        const failSpan = document.createElement('div');
        failSpan.className = 'mc-health-note is-err';
        failSpan.textContent = 'llama 加载失败，点下方「体检找原因」查看根因';
        meta.append(failSpan);
      } else if (isSelected && status === 'loaded') {
        const selSpan = document.createElement('span');
        selSpan.textContent = '当前对话模型';
        meta.append(selSpan);
      }
      card.append(meta);

      const actions = document.createElement('div');
      actions.className = 'mc-actions';

      // 体检按钮永远可用（无需启动服务）
      const diagBtn = makeIconButton('diag', hasHealthErr || status === 'failed' ? '查看诊断报告' : '体检', hasHealthErr ? 'is-primary' : '', '检查文件格式、分片、内部架构、运行日志与显存适配');
      actions.append(diagBtn);

      if (!hasHealthErr) {
        if (busy) {
          const b = makeIconButton('', busy === 'load' ? '加载中…' : '卸载中…', 'is-primary', '');
          b.disabled = true;
          actions.append(b);
        } else if (status === 'loaded') {
          const unloadBtn = makeIconButton('unload', '卸载', '', running ? '' : '服务未启动');
          unloadBtn.disabled = !running;
          const useBtn = makeIconButton('use', isSelected ? '当前使用中' : '用它对话', isSelected ? '' : 'is-primary');
          actions.append(unloadBtn, useBtn);
        } else if (status === 'loading') {
          const b = makeIconButton('', '加载中…', '', '正在加载模型');
          b.disabled = true;
          actions.append(b);
        } else {
          const loadBtn = makeIconButton('load', '加载到 GPU', 'is-primary', running ? '' : '服务未启动，可先启动服务');
          loadBtn.disabled = !running;
          const useBtn = makeIconButton('use', isSelected ? '当前使用中' : '用它对话', '');
          actions.append(loadBtn, useBtn);
        }
      } else {
        // 已知确定不兼容的文件：把「找替代模型」放在手边，不再诱导用户反复点加载
        const altBtn = makeIconButton('find-alt', '找兼容替代模型', '', '去在线模型库搜索可直接运行的标准 GGUF 模型');
        actions.append(altBtn);
        const loadBtn = makeIconButton('load', '仍尝试加载', '', running ? '已知该文件可能不兼容，仍要尝试？' : '服务未启动');
        loadBtn.disabled = !running;
        actions.append(loadBtn);
      }

      card.append(actions);
      frag.append(card);
    }
    els.modelsGrid.append(frag);
  }

  function renderHealthBanner(entries) {
    if (!els.healthBanner) return;
    const checkedCount = entries.filter((e) => healthMap[e.id] || healthMap[e.fileName]).length;
    if (!lastHealthScan && !checkedCount) {
      els.healthBanner.hidden = true;
      return;
    }
    const errs = entries.filter((e) => {
      const h = healthMap[e.id] || healthMap[e.fileName];
      return h && h.severity === 'error';
    });
    els.healthBanner.hidden = false;
    els.healthBanner.classList.toggle('is-ok', errs.length === 0 && entries.length > 0);
    const errName = errs.length ? errs[0].id : '';
    els.healthBanner.innerHTML = '';
    const txt = document.createElement('div');
    txt.className = 'hb-text';
    if (errs.length) {
      txt.innerHTML = `<b>发现 ${errs.length} 个模型无法直接运行</b>（例如 ${escapeHtmlLite(errName)}）— 体检已找出具体原因，点右侧查看解决办法与替代模型。`;
    } else if (entries.length) {
      txt.innerHTML = `<b>本地 ${entries.length} 个主模型体检通过</b> — 文件头、分片完整性与当前 llama.cpp 架构支持均正常。`;
    } else {
      txt.textContent = '模型目录为空，去在线模型库挑一个适合显卡的 GGUF 模型吧。';
    }
    const mmprojN = lastHealthScan ? lastHealthScan.mmprojCount || 0 : 0;
    if (mmprojN > 0) {
      const sub = document.createElement('span');
      sub.className = 'hb-subnote';
      sub.textContent = ` 另有 ${mmprojN} 个视觉投影配件（mmproj）已自动识别为配件，不会单独报错。`;
      txt.append(sub);
    }
    const btns = document.createElement('div');
    btns.className = 'hb-btns';
    if (errs.length) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn btn-mini is-primary';
      b.dataset.hbAct = 'diag-first-error';
      b.dataset.mid = errs[0].id;
      b.textContent = '查看原因与解决方案';
      btns.append(b);
    }
    const b2 = document.createElement('button');
    b2.type = 'button';
    b2.className = 'btn btn-mini';
    b2.dataset.hbAct = 'rescan';
    b2.textContent = '重新体检';
    btns.append(b2);
    els.healthBanner.append(txt, btns);
  }

  function escapeHtmlLite(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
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

    const chipState = !dir ? ['未设置', ''] : !exists ? ['目录不存在', 'is-bad'] : n === 0 ? ['0 个模型', 'is-warn'] : [`${(m.groups || []).length || n} 个模型`, 'is-ok'];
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
      if (m) {
        if (info) info.models = m;
        localGroups = Array.isArray(m.groups) ? m.groups : [];
        updateModelsDirUI(m);
        if (service.status !== 'running') applyOfflineModelFallback();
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

    updateSvcToggleLabel(status);
    const externalRunning = status === 'running' && service.external;
    els.btnSvcToggle.disabled = status === 'starting' || status === 'stopping' || externalRunning;
    els.btnSvcToggle.title = externalRunning ? '当前为接管的已运行服务，本客户端不负责停止' : '';

    if (status === 'running' && lastStatus !== 'running') refreshModels(true);
    if (status !== 'running' && lastStatus === 'running') {
      stopFastPolling();
      models = [];
      modelsSig = '';
      modelBusy = {};
      applyOfflineModelFallback();
    }
    lastStatus = status;

    if (status !== 'running') els.svcUptime.textContent = '';
    else tickUptime();

    updateBanner();
    updateComposer();
    renderModelUI();
    if (currentView === 'models') renderModelsView();
  }

  function tickUptime() {
    if (service.status === 'running' && service.startedAt) {
      els.svcUptime.textContent = core.formatDuration(Date.now() - service.startedAt);
    }
  }

  function updateBanner() {
    if (!els.chatBanner) return;
    // 内置工具型智能体（模型医生 / 模型猎手）直接调用本地文件与 HF 接口，不依赖 llama 服务在线
    if (typeof isToolAgent === 'function' && isToolAgent(chatAgent())) {
      els.chatBanner.hidden = true;
      return;
    }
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
    } else if (status === 'running' && selectedModel) {
      const h = healthMap[selectedModel];
      if (h && h.severity === 'error') {
        kind = 'error';
        text = `当前模型「${selectedModel}」体检未通过：${truncateText(h.verdict || '可能无法加载', 38)}`;
        action = 'diagnose-selected';
        actionLabel = '诊断原因';
      } else if (currentModel() && currentModel().status === 'failed') {
        kind = 'error';
        text = `模型「${selectedModel}」刚才加载失败 — 让模型医生查一下具体原因`;
        action = 'diagnose-selected';
        actionLabel = '帮我查原因';
      }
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
    if (isToolAgent(agent)) {
      els.genParams.textContent = `内置工具执行 · ${agent.name}`;
      return;
    }
    const cfg = AgentCore.resolveChatConfig(agent, s);
    els.genParams.textContent = `温度 ${cfg.temperature.toFixed(2)} · 上下文 ${s.ctxSize ? s.ctxSize : '默认'} · 智能体 ${agent.name}`;
  }

  function updateComposer() {
    const isStreaming = !!stream || toolRunning;
    const agent = chatAgent();
    const toolMode = isToolAgent(agent);
    els.btnSend.classList.toggle('is-stop', isStreaming && !!stream);
    els.btnSend.setAttribute('aria-label', isStreaming && stream ? '停止生成' : '发送');
    els.btnSend.title = isStreaming ? (stream ? '停止生成' : '工具执行中…') : '发送';
    els.btnSend.disabled = isStreaming
      ? stream
        ? false
        : true
      : toolMode
        ? els.input.value.trim().length === 0
        : !(service.status === 'running' && !!selectedModel && els.input.value.trim().length > 0);

    const ready = service.status === 'running';
    if (toolMode) {
      if (toolRunning) els.input.placeholder = '模型医生 / 模型猎手正在执行本机工具…';
      else if (agent.id === 'model-scout') els.input.placeholder = '描述你想要的模型（如「16G 显卡最新开源模型」）或直接输入 作者/仓库名…';
      else if (agent.id === 'model-doctor') els.input.placeholder = '例如：帮我体检整个模型目录 / 为什么模型加载报错（无需启动对话模型）';
      else els.input.placeholder = `告诉「${agent.name}」要执行什么任务…`;
    } else if (!ready) els.input.placeholder = '服务未启动 — 点击左侧「启动服务」';
    else if (!selectedModel) els.input.placeholder = '未发现模型 — 请先到「模型」工作区添加 .gguf 模型';
    else els.input.placeholder = agent.builtin && agent.id === 'general' ? '输入消息，Enter 发送 · Shift+Enter 换行' : `和「${agent.name}」说点什么… Enter 发送`;

    if (toolRunning) els.composerHint.textContent = '正在调用本机工具…';
    else if (toolMode) els.composerHint.textContent = '内置工具直接执行 · 不需要对话模型在线 · 结果自动保存';
    else els.composerHint.textContent = isStreaming ? '正在生成回复…' : '本地推理 · 对话仅保存在本机';

    const usable = (ready && !!selectedModel && !isStreaming) || (toolMode && !isStreaming);
    for (const card of els.suggestGrid.querySelectorAll('.suggest-card')) card.disabled = !usable;

    const modelReady = ready && !!selectedModel;
    const readySub = agent.desc ? agent.desc : '本地模型已就绪，所有对话只保存在这台电脑上。';
    if (toolMode) els.emptySub.textContent = agent.desc || readySub;
    else if (modelReady) els.emptySub.textContent = readySub;
    else if (ready) els.emptySub.textContent = '先到「模型」工作区选择存放 .gguf 的文件夹，回来就能开始对话。';
    else els.emptySub.textContent = '启动 llama 服务后，就能在这里和本地模型对话；也可以点左上角「模型医生」直接体检模型。';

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

  const FILE_ICON_SVG =
    '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 3.5h7l4 4V20a.5.5 0 0 1-.5.5h-10A.5.5 0 0 1 6 20V4a.5.5 0 0 1 .5-.5z"/><path d="M14 3.5V8h4"/></svg>';
  const COPY_ICON_SVG =
    '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8" y="8" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>';
  const REGEN_ICON_SVG =
    '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 12a7 7 0 1 1-2.1-5M19 4.5V9h-4.5"/></svg>';

  function buildMessageFiles(files) {
    const wrap = document.createElement('div');
    wrap.className = 'msg-files';
    for (const f of files) {
      const chip = document.createElement('span');
      chip.className = 'msg-file';
      chip.title = f.name || '';
      const ico = document.createElement('span');
      ico.innerHTML = FILE_ICON_SVG;
      const name = document.createElement('span');
      name.textContent = f.name || '未命名文件';
      chip.append(ico, name);
      wrap.append(chip);
    }
    return wrap;
  }

  function buildMessageEl(msg, idx) {
    const conv = activeConv();
    if (msg.role === 'user') {
      const row = document.createElement('div');
      row.className = 'msg msg-user';
      row.dataset.idx = String(idx);

      const box = document.createElement('div');
      box.className = 'msg-user-box';
      const bubble = document.createElement('div');
      bubble.className = 'msg-bubble';
      bubble.textContent = msg.content;
      box.append(bubble);

      if (Array.isArray(msg.attachments) && msg.attachments.length) {
        box.append(buildMessageFiles(msg.attachments));
      }

      if (msg.content) {
        const actions = document.createElement('div');
        actions.className = 'msg-actions';
        const copy = document.createElement('button');
        copy.type = 'button';
        copy.className = 'msg-action';
        copy.dataset.copy = '1';
        copy.title = '复制消息';
        copy.innerHTML = `${COPY_ICON_SVG}<span>复制</span>`;
        actions.append(copy);
        box.append(actions);
      }

      row.append(box);
      return row;
    }

    const isStreaming = !!(stream && stream.msg === msg);
    const agent = agentById(msg.agentId || (conv && conv.agentId) || activeAgentId);
    const row = document.createElement('div');
    row.className = 'msg msg-assistant' + (isStreaming ? ' is-streaming' : '');
    row.dataset.idx = String(idx);
    row.dataset.agent = agent.id;

    const avatar = document.createElement('div');
    avatar.className = 'msg-avatar' + (agent.id === 'general' ? '' : ' is-agent');
    avatar.title = agent.name;
    avatar.innerHTML = AgentCore.iconSvg(agent.icon, 16);

    const main = document.createElement('div');
    main.className = 'msg-main';

    const meta = document.createElement('div');
    meta.className = 'msg-meta';
    const mName = document.createElement('span');
    mName.className = 'm-name';
    mName.textContent = agent.name;
    const mModel = document.createElement('span');
    mModel.className = 'm-model';
    mModel.textContent = msg.model || '';
    const mTime = document.createElement('span');
    mTime.textContent = fmtClock(msg.ts);
    meta.append(mName, mModel, mTime);
    if (msg.tps) {
      const t = document.createElement('span');
      t.className = 'mono';
      t.textContent = `${Number(msg.tps).toFixed(1)} tok/s`;
      meta.append(t);
    }
    main.append(meta);

    if (msg.reasoning) main.append(buildReasoningEl(msg.reasoning));

    if (msg.toolPending || msg.toolData) {
      mModel.textContent = '本机工具执行';
      main.append(buildToolResponseEl(msg, conv, idx));
    } else {
      const content = document.createElement('div');
      content.className = 'msg-content';
      if (isStreaming && !msg.content && !msg.reasoning) {
        content.innerHTML = '<span class="typing" aria-label="正在生成"><i></i><i></i><i></i></span>';
      } else {
        content.innerHTML = core.renderMarkdown(msg.content || '');
      }
      main.append(content);
    }

    if (msg.error) {
      const err = document.createElement('div');
      err.className = 'msg-error';
      err.textContent = msg.error;
      main.append(err);
      const errTools = document.createElement('div');
      errTools.className = 'msg-err-tools';
      const diagBtn = document.createElement('button');
      diagBtn.type = 'button';
      diagBtn.className = 'btn btn-mini';
      diagBtn.dataset.msgDiag = msg.model || (conv && conv.modelId) || selectedModel || '';
      diagBtn.textContent = '诊断模型为什么报错';
      diagBtn.title = '由模型医生自动解析模型文件头、llama.cpp 日志与架构支持情况，给出根因和解决办法';
      errTools.append(diagBtn);
      main.append(errTools);
    }
    if (msg.stopped) {
      const st = document.createElement('div');
      st.className = 'msg-stopped';
      st.textContent = '已停止生成';
      main.append(st);
    }

    if (!isStreaming && !msg.toolPending) {
      const actions = document.createElement('div');
      actions.className = 'msg-actions';
      if (msg.content) {
        const copy = document.createElement('button');
        copy.type = 'button';
        copy.className = 'msg-action';
        copy.dataset.copy = '1';
        copy.title = msg.toolData ? '复制完整文字报告（Markdown）' : '复制回复';
        copy.innerHTML = `${COPY_ICON_SVG}<span>${msg.toolData ? '复制完整报告' : '复制'}</span>`;
        actions.append(copy);
      }
      if (idx > 0 && msg.toolData) {
        const regen = document.createElement('button');
        regen.type = 'button';
        regen.className = 'msg-action';
        regen.dataset.regen = '1';
        regen.title = '重新执行这项工具检测';
        regen.innerHTML = `${REGEN_ICON_SVG}<span>重新检测</span>`;
        actions.append(regen);
      } else if (idx > 0) {
        const regen = document.createElement('button');
        regen.type = 'button';
        regen.className = 'msg-action';
        regen.dataset.regen = '1';
        regen.title = '按上一个问题重新生成';
        regen.innerHTML = `${REGEN_ICON_SVG}<span>重新生成</span>`;
        actions.append(regen);
      }
      if (actions.childNodes.length) main.append(actions);
    }

    row.append(avatar, main);
    return row;
  }

  function renderMessages() {
    const conv = activeConv();
    const hasMsgs = !!(conv && conv.messages.length);
    els.emptyState.hidden = hasMsgs;
    els.viewChat.dataset.empty = hasMsgs ? 'false' : 'true';
    els.msgStream.textContent = '';
    if (!hasMsgs) {
      els.messages.scrollTop = 0;
      if (els.btnScrollBottom) els.btnScrollBottom.hidden = true;
      return;
    }
    const frag = document.createDocumentFragment();
    conv.messages.forEach((msg, idx) => frag.append(buildMessageEl(msg, idx)));
    els.msgStream.append(frag);
    requestAnimationFrame(updateScrollButton);
  }

  const isNearBottom = () => els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight < 110;

  function updateScrollButton() {
    if (!els.btnScrollBottom) return;
    const hasMsgs = !!els.msgStream.children.length;
    const room = els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight;
    els.btnScrollBottom.hidden = !(currentView === 'chat' && hasMsgs && room > 140);
  }

  function scrollMessagesToBottom() {
    els.messages.scrollTop = els.messages.scrollHeight;
    updateScrollButton();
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
  // 附件（本地文本文件 → 作为上下文随消息提交）
  // ------------------------------------------------------------------

  const REMOVE_ICON_SVG =
    '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';

  function renderAttachments() {
    if (!els.attachRow) return;
    els.attachRow.textContent = '';
    const has = pendingAttachments.length > 0;
    els.attachRow.hidden = !has;
    if (!has) return;
    pendingAttachments.forEach((f, i) => {
      const chip = document.createElement('span');
      chip.className = 'attach-chip';
      chip.dataset.attachId = f.id;
      chip.title = f.name;
      const ico = document.createElement('span');
      ico.innerHTML = FILE_ICON_SVG;
      const name = document.createElement('span');
      name.className = 'attach-name';
      name.textContent = f.name;
      const size = document.createElement('span');
      size.className = 'attach-size';
      size.textContent = core.formatBytes ? core.formatBytes(f.size) : `${Math.max(1, Math.round(f.size / 1024))} KB`;
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'attach-x';
      x.dataset.remove = String(i);
      x.title = '移除附件';
      x.setAttribute('aria-label', `移除附件 ${f.name}`);
      x.innerHTML = REMOVE_ICON_SVG;
      chip.append(ico, name, size, x);
      els.attachRow.append(chip);
    });
  }

  function clearAttachments() {
    if (!pendingAttachments.length) return;
    pendingAttachments = [];
    renderAttachments();
  }

  function addAttachmentFiles(files) {
    let added = 0;
    let skipped = 0;
    let tooMany = false;
    for (const f of files || []) {
      if (!f || typeof f.content !== 'string' || !f.content.length) {
        skipped += 1;
        continue;
      }
      const name = String(f.name || '未命名文件');
      const size = Number(f.size) || f.content.length;
      if (pendingAttachments.some((a) => a.name === name && a.size === size)) {
        skipped += 1;
        continue;
      }
      if (pendingAttachments.length >= MAX_ATTACHMENTS) {
        tooMany = true;
        break;
      }
      pendingAttachments.push({
        id: `f_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
        name,
        size,
        content: f.content
      });
      added += 1;
    }
    renderAttachments();
    if (tooMany) toast(`最多添加 ${MAX_ATTACHMENTS} 个附件`, true);
    else if (added) toast(`已添加 ${added} 个附件，发送时会作为上下文一并提交`);
    else if (skipped) toast('没有可添加的文本文件', true);
  }

  async function pickAttachments() {
    if (stream) {
      toast('正在生成回复，请先停止生成');
      return;
    }
    if (!api.pickFiles) {
      toast('当前版本不支持添加附件', true);
      return;
    }
    try {
      const r = await api.pickFiles();
      if (!r || r.canceled) return;
      if (r.error) {
        toast(`添加失败：${r.error}`, true);
        return;
      }
      const list = Array.isArray(r.files) ? r.files : [];
      if (!list.length) return;
      addAttachmentFiles(list);
    } catch (err) {
      toast(`添加失败：${(err && err.message) || err}`, true);
    }
  }

  // ------------------------------------------------------------------
  // 重新生成
  // ------------------------------------------------------------------

  async function regenerateMessage(idx) {
    if (stream || toolRunning) {
      toast('正在生成回复或执行工具，请稍候');
      return;
    }
    const conv = activeConv();
    if (!conv) return;
    const target = conv.messages[idx];
    if (!target || target.role !== 'assistant') return;
    if (target.toolData || target.toolPending || isToolAgent(agentById(target.agentId || conv.agentId))) {
      let userIdx = idx - 1;
      while (userIdx >= 0 && conv.messages[userIdx].role !== 'user') userIdx -= 1;
      const q = userIdx >= 0 ? conv.messages[userIdx].content : '体检全部模型';
      target.toolData = null;
      target.content = '';
      target.toolSummary = '';
      await executeToolTurn(conv, target, q, agentById(target.agentId || conv.agentId));
      return;
    }
    if (service.status !== 'running') {
      toast('服务未启动 — 先点击左侧「启动服务」', true);
      return;
    }
    if (!selectedModel) {
      toast('请先在「模型」工作区添加 .gguf 模型', true);
      return;
    }
    let userIdx = idx - 1;
    while (userIdx >= 0 && conv.messages[userIdx].role !== 'user') userIdx -= 1;
    if (userIdx < 0) {
      toast('找不到对应的提问，无法重新生成');
      return;
    }
    const agent = agentById(conv.agentId || activeAgentId);
    conv.messages = conv.messages.slice(0, idx);
    const msg = { role: 'assistant', content: '', reasoning: '', ts: Date.now(), model: selectedModel, agentId: agent.id };
    conv.messages.push(msg);
    conv.modelId = selectedModel;
    conv.updatedAt = Date.now();
    saveConversations();
    renderConversations();
    await runCompletion(conv, msg);
  }

  // ------------------------------------------------------------------
  // 发送 / 流式生成
  // ------------------------------------------------------------------

  function autoGrowTextarea() {
    els.input.style.height = 'auto';
    const h = Math.min(els.input.scrollHeight, 200);
    els.input.style.height = `${Math.max(36, h)}px`;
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
      if (m.role === 'user') {
        payloadMessages.push({ role: 'user', content: AgentCore.buildAttachmentContext(m.content, m.attachments) });
      } else if (m.role === 'assistant' && m.content && !m.error) payloadMessages.push({ role: 'assistant', content: m.content });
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
    if (!text || stream || toolRunning) return;
    const agent = chatAgent();
    if (!isToolAgent(agent)) {
      if (service.status !== 'running') {
        toast('服务未启动 — 先点击左侧「启动服务」（也可直接用「模型医生」体检，无需启动服务）', true);
        return;
      }
      if (!selectedModel) {
        toast('请先在「模型」工作区添加 .gguf 模型');
        switchView('models');
        return;
      }
    }

    const files = pendingAttachments.slice();
    pendingAttachments = [];
    renderAttachments();
    let conv = activeConv();
    if (!conv) {
      conv = {
        id: newConvId(),
        title: core.makeTitle(text),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        modelId: isToolAgent(agent) ? '' : selectedModel,
        agentId: agent.id,
        messages: []
      };
      conversations.unshift(conv);
      activeId = conv.id;
    } else {
      conv.agentId = agent.id;
      if (!isToolAgent(agent)) conv.modelId = selectedModel;
      conv.updatedAt = Date.now();
      if (!conv.title || conv.title === '新对话') conv.title = core.makeTitle(text);
      const i = conversations.indexOf(conv);
      if (i > 0) {
        conversations.splice(i, 1);
        conversations.unshift(conv);
      }
    }

    const userMsg = { role: 'user', content: text, ts: Date.now() };
    if (files.length) {
      userMsg.attachments = files.map((f) => ({ name: f.name, size: f.size, content: f.content }));
    }
    conv.messages.push(userMsg);
    let msg;
    if (isToolAgent(agent)) {
      msg = { role: 'assistant', content: '', ts: Date.now(), agentId: agent.id, toolPending: true, toolData: null };
      conv.messages.push(msg);
      conv.updatedAt = Date.now();
      els.input.value = '';
      autoGrowTextarea();
      saveConversations();
      renderConversations();
      renderMessages();
      scrollMessagesToBottom(true);
      updateComposer();
      await executeToolTurn(conv, msg, text, agent);
      return;
    }
    msg = { role: 'assistant', content: '', reasoning: '', ts: Date.now(), model: selectedModel, agentId: agent.id };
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

  // ==================================================================
  // v3.1.2 模型体检（模型医生） + Hugging Face 在线库（模型猎手） + 下载管理
  // ==================================================================

  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n <= 0) return '未知大小';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let u = 0;
    while (n >= 1024 && u < units.length - 1) {
      n /= 1024;
      u += 1;
    }
    return `${n >= 100 || u === 0 ? n.toFixed(0) : n.toFixed(2).replace(/\.?0+$/, '')} ${units[u]}`;
  }

  function fmtNum(n) {
    n = Number(n) || 0;
    if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
    if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
    return String(n);
  }

  function fmtDateShort(iso) {
    if (!iso) return '未知';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  // ------------------------------------------------------------------
  // 1. 硬件信息 & 本地模型体检
  // ------------------------------------------------------------------

  async function ensureHardwareLoaded() {
    if (hardwareInfo) return hardwareInfo;
    try {
      const r = await api.getHardware();
      if (r && r.ok && r.hardware) {
        hardwareInfo = r.hardware;
        if (currentView === 'models') renderModelsView();
      }
    } catch {
      /* 探测失败不影响使用 */
    }
    return hardwareInfo;
  }

  async function runAutoHealthCheck(opts = {}) {
    if (healthScanBusy) return;
    healthScanBusy = true;
    try {
      // 体检必须和磁盘分组扫描同步执行：healthMap 与 localGroups 任一落后都会导致渲染不出状态
      const [, r] = await Promise.all([rescanModelFiles(), api.scanModelHealth()]);
      if (r && r.ok) {
        healthMap = {};
        for (const it of r.items || []) {
          healthMap[it.modelId] = it;
          if (it.baseId) healthMap[it.baseId] = it;
          healthMap[it.fileName] = it;
        }
        lastHealthScan = r;
        autoHealthRan = true;
        if (r.hardware) hardwareInfo = r.hardware;
        if (!opts.silent && r.errorCount) {
          toast(`体检完成：发现 ${r.errorCount} 个模型无法直接运行，点模型卡查看原因`, true);
        }
      } else if (!opts.silent) {
        toast(`体检未完成：${(r && r.message) || '请检查模型目录是否可访问'}`, true);
      }
    } catch (err) {
      if (!opts.silent) toast(`体检失败：${(err && err.message) || err}`, true);
    } finally {
      healthScanBusy = false;
      updateBanner();
      renderModelsView();
    }
  }

  async function runHealthScanAll() {
    if (healthScanBusy) {
      toast('正在体检中，请稍候…');
      return;
    }
    healthScanBusy = true;
    if (els.btnHealthScan) {
      els.btnHealthScan.disabled = true;
      els.btnHealthScan.textContent = '正在体检…';
    }
    try {
      const [, r] = await Promise.all([rescanModelFiles(), api.scanModelHealth()]);
      if (r && r.ok) {
        healthMap = {};
        for (const it of r.items || []) {
          healthMap[it.modelId] = it;
          if (it.baseId) healthMap[it.baseId] = it;
          healthMap[it.fileName] = it;
        }
        lastHealthScan = r;
        autoHealthRan = true;
        if (r.hardware) hardwareInfo = r.hardware;
        updateBanner();
        renderModelsView();
        if (r.total === 0) {
          toast('模型目录里还没有主模型文件', false);
        } else if (r.errorCount > 0) {
          const firstErr = r.items.find((x) => x.severity === 'error');
          toast(`体检完成：${r.total} 个主模型中 ${r.errorCount} 个存在异常，已为你打开首个异常报告`, true);
          if (firstErr) openDiagnosisModal(firstErr);
        } else {
          toast(`体检完成：${r.total} 个主模型全部可正常加载（正常 ${r.okCount} / 注意 ${r.warnCount}）`);
        }
      } else {
        toast(`体检失败：${(r && r.message) || '未知错误'}`, true);
      }
    } catch (err) {
      toast(`体检失败：${(err && err.message) || err}`, true);
    } finally {
      healthScanBusy = false;
      renderModelsView();
      if (els.btnHealthScan) {
        els.btnHealthScan.disabled = false;
        els.btnHealthScan.textContent = '一键体检全部模型';
      }
    }
  }

  async function diagnoseOneModel(opts = {}) {
    // 传入完整路径时直接用；只传 modelId 时主进程会在模型目录匹配
    const payload = {};
    if (opts.filePath) payload.filePath = opts.filePath;
    if (opts.modelId) payload.modelId = opts.modelId;
    if (opts.modelStatus) payload.modelStatus = opts.modelStatus;
    const r = await api.diagnoseModel(payload);
    if (!r || r.ok === false || !r.report) {
      throw new Error((r && r.message) || '无法读取该模型的诊断信息');
    }
    const rep = r.report;
    healthMap[rep.modelId] = rep;
    healthMap[rep.fileName] = rep;
    return rep;
  }

  function findModelEntryById(id) {
    if (!id) return null;
    const entries = buildLocalModelEntries();
    return (
      entries.find((e) => e.id === id) ||
      entries.find((e) => e.fileName === id || `${e.fileName}`.replace(/\.gguf$/i, '') === id) ||
      null
    );
  }

  async function openDiagnosisForModel(modelId, opts = {}) {
    const entry = findModelEntryById(modelId);
    try {
      openDiagnosisModal({ modelId: entry ? entry.id : modelId, fileName: entry ? entry.fileName : `${modelId}.gguf`, severity: 'ok', verdict: '正在读取模型文件头与运行日志…', reasons: [], fixes: [], _loading: true });
      const rep = await diagnoseOneModel({
        modelId: entry ? entry.id : modelId,
        filePath: entry && entry.filePath ? entry.filePath : !entry && /\.gguf$/i.test(modelId) ? modelId : undefined,
        modelStatus: (opts && opts.modelStatus) || (entry ? entry.status : undefined)
      });
      if (entry && entry.id !== rep.modelId) healthMap[entry.id] = rep;
      openDiagnosisModal(rep);
      if (currentView === 'models') renderModelsView();
    } catch (err) {
      closeDiagnosisModal();
      toast(`诊断失败：${(err && err.message) || err}`, true);
    }
  }

  function diagnosisToMarkdown(r) {
    const lines = [];
    lines.push(`## 模型体检报告：${r.fileName || r.modelId}`);
    lines.push('');
    const badge = r.severity === 'error' ? '❌ 无法直接运行' : r.severity === 'warning' ? '⚠️ 需要注意' : '✅ 体检通过';
    lines.push(`**结论（${badge}）**：${r.verdict}`);
    if (r.summary) lines.push('', r.summary);
    if (r.facts && r.facts.length) {
      lines.push('', '**一、检测到的文件事实**', '');
      for (const f of r.facts) lines.push(`- **${f.label}**：${f.value}`);
    }
    if (r.reasons && r.reasons.length) {
      lines.push('', '**二、为什么会这样**', '');
      for (const x of r.reasons) lines.push(`- ${x}`);
    }
    if (r.logEvidence && r.logEvidence.length) {
      lines.push('', '**三、llama.cpp 运行日志原文证据**', '', '```text', ...r.logEvidence.slice(0, 8), '```');
    }
    if (r.fixes && r.fixes.length) {
      lines.push('', '**四、建议怎么处理**', '');
      r.fixes.forEach((f, i) => lines.push(`${i + 1}. ${f.label}`));
    }
    return lines.join('\n');
  }

  function buildDiagnosisCardEl(report, opts = {}) {
    const box = document.createElement('div');
    box.className = 'diag-card is-' + (report.severity || 'ok');
    box.dataset.rootCause = report.rootCauseCode || '';
    box.dataset.modelId = report.modelId || '';

    if (report._loading) {
      box.innerHTML = '<div class="dc-loading"><span class="typing"><i></i><i></i><i></i></span><span>正在读取 GGUF 文件头、分片、运行日志与显卡信息…</span></div>';
      return box;
    }

    const head = document.createElement('div');
    head.className = 'dc-head';
    const pill = document.createElement('span');
    pill.className = 'dc-pill';
    pill.textContent = report.severity === 'error' ? '✕ 无法直接运行' : report.severity === 'warning' ? '⚠ 需要注意' : '✓ 体检通过';
    const title = document.createElement('div');
    title.className = 'dc-title';
    const v = document.createElement('div');
    v.className = 'dc-verdict';
    v.textContent = report.verdict || '已完成体检';
    const fn = document.createElement('div');
    fn.className = 'dc-file mono';
    fn.textContent = report.fileName || report.modelId || '';
    fn.title = report.filePath || report.fileName || '';
    title.append(v, fn);
    head.append(pill, title);
    box.append(head);

    if (report.summary) {
      const sum = document.createElement('p');
      sum.className = 'dc-summary';
      sum.textContent = report.summary;
      box.append(sum);
    }

    if (Array.isArray(report.facts) && report.facts.length) {
      const facts = document.createElement('div');
      facts.className = 'dc-facts';
      for (const f of report.facts.slice(0, 8)) {
        const cell = document.createElement('div');
        cell.className = 'dc-fact';
        const k = document.createElement('span');
        k.className = 'dc-fact-k';
        k.textContent = f.label;
        const val = document.createElement('span');
        val.className = 'dc-fact-v';
        val.textContent = f.value;
        cell.title = `${f.label}：${f.value}`;
        cell.append(k, val);
        facts.append(cell);
      }
      box.append(facts);
    }

    if (Array.isArray(report.reasons) && report.reasons.length) {
      const ul = document.createElement('ul');
      ul.className = 'dc-reasons';
      for (const r of report.reasons) {
        const li = document.createElement('li');
        li.textContent = r;
        ul.append(li);
      }
      box.append(ul);
    }

    if (Array.isArray(report.logEvidence) && report.logEvidence.length) {
      const det = document.createElement('details');
      det.className = 'dc-logs';
      const sum = document.createElement('summary');
      sum.textContent = `查看 llama 日志原文证据（${report.logEvidence.length} 条）`;
      const pre = document.createElement('pre');
      pre.textContent = report.logEvidence.join('\n');
      det.append(sum, pre);
      box.append(det);
    }

    if (Array.isArray(report.fixes) && report.fixes.length) {
      const acts = document.createElement('div');
      acts.className = 'dc-actions';
      for (const f of report.fixes) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn btn-mini' + (f.primary ? ' is-primary' : '');
        b.dataset.diagAct = f.act;
        if (f.query) b.dataset.query = f.query;
        if (f.url) b.dataset.url = f.url;
        if (f.modelId) b.dataset.targetModel = f.modelId;
        b.dataset.reportModel = report.modelId || '';
        b.textContent = f.label;
        acts.append(b);
      }
      const copyB = document.createElement('button');
      copyB.type = 'button';
      copyB.className = 'btn btn-mini';
      copyB.dataset.diagAct = 'copy-report';
      copyB.dataset.reportModel = report.modelId || '';
      copyB.textContent = '复制完整报告';
      copyB.hidden = report.fixes.some((f) => f.act === 'copy-report');
      acts.append(copyB);
      if (report.filePath && report.severity === 'error') {
        const dirB = document.createElement('button');
        dirB.type = 'button';
        dirB.className = 'btn btn-mini';
        dirB.dataset.diagAct = 'reveal-file';
        dirB.dataset.filePath = report.filePath;
        dirB.textContent = '在文件夹中定位';
        acts.append(dirB);
      }
      box.append(acts);
    }
    return box;
  }

  function openDiagnosisModal(report) {
    if (!els.diagModal) return;
    if (els.diagModal.hidden) {
      if (typeof closeSettings === 'function') closeSettings();
      if (els.repoModal && !els.repoModal.hidden) closeRepoModal();
      openDiagnosisModal.lastFocus = document.activeElement;
    }
    if (!report._loading) currentDiagReport = report;
    els.diagModalTitle.textContent = report._loading ? `正在体检 · ${report.fileName || report.modelId}` : `模型体检报告 · ${report.modelId || report.fileName}`;
    els.diagModalBody.textContent = '';
    els.diagModalBody.append(buildDiagnosisCardEl(report));
    els.diagModal.hidden = false;
    document.body.classList.add('has-modal-open');
    const closeBtn = els.btnDiagClose;
    if (closeBtn) closeBtn.focus();
  }

  function closeDiagnosisModal() {
    if (!els.diagModal || els.diagModal.hidden) return;
    els.diagModal.hidden = true;
    if (!els.repoModal || els.repoModal.hidden) document.body.classList.remove('has-modal-open');
    const restoreTo = openDiagnosisModal.lastFocus;
    openDiagnosisModal.lastFocus = null;
    if (restoreTo && restoreTo.isConnected && typeof restoreTo.focus === 'function') {
      try { restoreTo.focus({ preventScroll: true }); } catch { /* 忽略 */ }
    }
  }

  async function handleDiagAction(act, btn) {
    if (act === 'open-report') {
      const mid = btn.dataset.targetModel || '';
      const rep = healthMap[mid];
      if (rep) openDiagnosisModal(rep);
      else openDiagnosisForModel(mid);
      return;
    }
    if (act === 'retry-tool-msg') {
      const idx = Number(btn.dataset.msgIdx);
      const conv = activeConv();
      if (!conv || !Number.isInteger(idx) || toolRunning) return;
      let userIdx = idx - 1;
      while (userIdx >= 0 && conv.messages[userIdx].role !== 'user') userIdx -= 1;
      const text = userIdx >= 0 ? conv.messages[userIdx].content : '帮我体检全部模型';
      const target = conv.messages[idx];
      if (!target) return;
      target.toolData = null;
      target.toolPending = true;
      target.content = '';
      renderMessages();
      updateComposer();
      await executeToolTurn(conv, target, text, agentById(target.agentId || conv.agentId));
      return;
    }
    const reportModel = (btn && btn.dataset.reportModel) || (currentDiagReport && currentDiagReport.modelId) || '';
    const report =
      (currentDiagReport && (currentDiagReport.modelId === reportModel || !reportModel) ? currentDiagReport : null) ||
      healthMap[reportModel] ||
      null;
    switch (act) {
      case 'open-online-search': {
        const q = (btn && btn.dataset.query) || (report && report.header && report.header.name) || 'GGUF Q4_K_M';
        closeDiagnosisModal();
        switchView('models');
        setModelCenterTab('online');
        if (els.hfSearchInput) els.hfSearchInput.value = q;
        doHfSearch(q);
        break;
      }
      case 'open-url': {
        const url = (btn && btn.dataset.url) || '';
        const r = await api.openExternal(url);
        if (r && r.ok === false) toast(r.message || '链接打开失败', true);
        break;
      }
      case 'copy-report': {
        const md = report ? diagnosisToMarkdown(report) : '暂无诊断报告';
        await copyText(md);
        toast('诊断报告已复制为 Markdown');
        break;
      }
      case 'open-models-dir':
        openModelsDirFlow();
        break;
      case 'reveal-file': {
        const fp = (btn && btn.dataset.filePath) || (report && report.filePath) || '';
        if (api.revealModelFile && fp) {
          const r = await api.revealModelFile(fp);
          if (r && r.ok === false) toast(r.message || '定位失败', true);
        }
        break;
      }
      case 'select-model': {
        const rawMid = (btn && btn.dataset.targetModel) || reportModel;
        const entry = findModelEntryById(rawMid);
        const mid = entry ? entry.id : rawMid;
        closeDiagnosisModal();
        if (entry && !models.some((m) => m.id === mid)) {
          models = models.concat([{ id: mid, status: 'unloaded', port: 0 }]);
        }
        setSelectedModel(mid);
        switchView('chat');
        toast(`已选中模型 ${mid}${service.status !== 'running' ? '（启动服务后即可对话）' : ''}`);
        break;
      }
      case 'open-settings-service':
        closeDiagnosisModal();
        openSettings(false);
        setSettingsSection('service');
        break;
      case 'open-settings-logs':
        closeDiagnosisModal();
        openSettings(true);
        break;
      case 'adjust-inference':
        closeDiagnosisModal();
        openSettings(false);
        setSettingsSection('inference');
        toast('建议先把上下文调小（如 4096 或 8192）再试加载');
        break;
      case 'rescan-models':
        await rescanModelFiles();
        await runAutoHealthCheck({ silent: true });
        toast('已重新扫描模型目录并完成体检');
        if (reportModel && currentDiagReport && reportModel === currentDiagReport.modelId) {
          const fresh = healthMap[reportModel];
          if (fresh) openDiagnosisModal(fresh);
        }
        break;
      default:
        break;
    }
  }

  // ------------------------------------------------------------------
  // 2. 模型中心「本地模型 / 在线模型」分页与 HF 搜索/推荐
  // ------------------------------------------------------------------

  function setModelCenterTab(tab) {
    modelCenterTab = tab === 'online' ? 'online' : 'local';
    if (els.tabLocalModels) els.tabLocalModels.classList.toggle('is-active', modelCenterTab === 'local');
    if (els.tabOnlineModels) els.tabOnlineModels.classList.toggle('is-active', modelCenterTab === 'online');
    if (els.tabLocalModels) els.tabLocalModels.setAttribute('aria-selected', modelCenterTab === 'local' ? 'true' : 'false');
    if (els.tabOnlineModels) els.tabOnlineModels.setAttribute('aria-selected', modelCenterTab === 'online' ? 'true' : 'false');
    if (els.modelLocalPane) els.modelLocalPane.hidden = modelCenterTab !== 'local';
    if (els.modelOnlinePane) els.modelOnlinePane.hidden = modelCenterTab !== 'online';
    for (const el of document.querySelectorAll('[data-mtab-show]')) {
      el.hidden = el.dataset.mtabShow !== modelCenterTab;
    }
    if (modelCenterTab === 'online') {
      ensureHardwareLoaded();
      if (!hfOnlineInitialized) {
        hfOnlineInitialized = true;
        doHfNetworkTest();
        if (els.hfSearchInput && els.hfSearchInput.value.trim()) {
          doHfSearch(els.hfSearchInput.value.trim(), els.hfSortSelect ? els.hfSortSelect.value : 'lastModified');
        } else {
          doHfRecommend('最新开源大模型 GGUF');
        }
      } else if (hfNetInfo && !hfNetInfo.ok) {
        doHfNetworkTest();
      }
    }
  }

  function renderHfNetBar() {
    if (!els.hfNetText || !els.hfNetDot) return;
    els.hfNetDot.dataset.state = hfNetInfo ? (hfNetInfo.ok ? 'ok' : 'error') : 'checking';
    if (!hfNetInfo) {
      els.hfNetText.textContent = '正在检测 Hugging Face 网络线路（镜像优先 / 官方直连 / 代理）…';
      return;
    }
    if (hfNetInfo.ok) {
      const baseLabel =
        hfNetInfo.preferredBase && hfNetInfo.preferredBase.includes('hf-mirror')
          ? '国内镜像 hf-mirror.com（无需特殊网络）'
          : hfNetInfo.preferredBase && hfNetInfo.preferredBase.includes('localhost')
            ? '自定义镜像'
            : hfNetInfo.preferredBase || '官方源';
      const official = (hfNetInfo.routes || []).find((r) => r.key === 'official');
      const extra = official && !official.ok ? ' · 官网直连当前不可达，已自动走镜像加速' : '';
      els.hfNetText.textContent = `当前线路：${baseLabel}${extra}`;
    } else {
      const last = (hfNetInfo.routes || []).map((r) => `${r.label}: ${r.message}`).join('；');
      els.hfNetText.textContent = `网络暂不可用 — ${last || hfNetInfo.error || '请配置代理或自定义镜像'}`;
    }
    if (els.hfNetResult && document.body.dataset.drawer === 'open' && setSection === 'network' && els.hfNetResult.dataset.auto !== '0') {
      renderHfNetResultInto(els.hfNetResult, hfNetInfo);
    }
  }

  function renderHfNetResultInto(container, infoData, extraErr = '') {
    if (!container) return;
    container.hidden = false;
    container.textContent = '';
    if (extraErr) {
      const p = document.createElement('div');
      p.className = 'net-result-err';
      p.textContent = extraErr;
      container.append(p);
      return;
    }
    if (!infoData) return;
    for (const r of infoData.routes || []) {
      const row = document.createElement('div');
      row.className = 'net-result-row ' + (r.ok ? 'is-ok' : 'is-fail');
      const name = document.createElement('b');
      name.textContent = r.label || r.key;
      const st = document.createElement('span');
      st.textContent = `${r.ok ? '✓ 可用' : '✕ 不可达'} · ${r.message || ''} (${r.ms || 0}ms)`;
      row.append(name, st);
      container.append(row);
    }
    const tip = document.createElement('div');
    tip.className = 'net-result-tip';
    tip.textContent = infoData.ok
      ? `实际请求将优先使用：${infoData.preferredBase || '自动优选线路'}`
      : '提示：若所有线路均超时，可在上方填写 HTTP 代理地址（例如 http://127.0.0.1:7890）后点保存并检测。';
    container.append(tip);
  }

  async function doHfNetworkTest(targetBox) {
    hfNetInfo = null;
    renderHfNetBar();
    const box = targetBox || (els.hfNetResult && !els.hfNetResult.hidden && setSection === 'network' && document.body.dataset.drawer === 'open' ? els.hfNetResult : null);
    if (box) {
      box.hidden = false;
      box.dataset.auto = '0';
      box.textContent = '正在测试镜像站、官网直连与当前代理配置…';
    }
    try {
      const r = await api.hf.testNetwork();
      if (r && (r.ok !== false || Array.isArray(r.routes))) {
        hfNetInfo = r;
        renderHfNetBar();
        if (box) {
          box.dataset.auto = '0';
          renderHfNetResultInto(box, r);
        }
        return r;
      }
      hfNetInfo = { ok: false, routes: [], error: (r && r.error) || '线路检测失败' };
      renderHfNetBar();
      if (box) renderHfNetResultInto(box, null, (r && r.error) || '网络检测失败');
      return hfNetInfo;
    } catch (err) {
      hfNetInfo = { ok: false, routes: [], error: (err && err.message) || String(err) };
      renderHfNetBar();
      if (box) renderHfNetResultInto(box, null, hfNetInfo.error);
      return hfNetInfo;
    }
  }

  function syncHfSettingsForm() {
    const s = (info && info.settings) || {};
    if (els.selectHfRoute) els.selectHfRoute.value = s.hfRoute || 'auto';
    if (els.inputHfMirror) els.inputHfMirror.value = s.hfCustomMirror || '';
    if (els.inputHfProxy) els.inputHfProxy.value = s.hfProxy || '';
    if (els.inputHfToken) els.inputHfToken.value = s.hfToken || '';
  }

  async function saveHfSettingsAndTest() {
    const payload = {
      hfRoute: els.selectHfRoute ? els.selectHfRoute.value : 'auto',
      hfCustomMirror: els.inputHfMirror ? els.inputHfMirror.value.trim() : '',
      hfProxy: els.inputHfProxy ? els.inputHfProxy.value.trim() : '',
      hfToken: els.inputHfToken ? els.inputHfToken.value.trim() : ''
    };
    try {
      const r = await api.updateSettings(payload);
      if (!r || r.ok === false) {
        toast(`保存失败：${(r && r.message) || '设置无效'}`, true);
        if (els.hfNetResult) renderHfNetResultInto(els.hfNetResult, null, `保存失败：${(r && r.message) || '请检查镜像或代理地址格式（需以 http:// 或 https:// 开头）'}`);
        return false;
      }
      if (r.info) applyInfo(r.info);
      toast('下载与网络设置已保存，正在重新测试线路…');
      await doHfNetworkTest(els.hfNetResult);
      hfOnlineInitialized = true;
      if (modelCenterTab === 'online') doHfSearch(els.hfSearchInput ? els.hfSearchInput.value : '', els.hfSortSelect ? els.hfSortSelect.value : 'lastModified');
      return true;
    } catch (err) {
      toast(`保存失败：${(err && err.message) || err}`, true);
      return false;
    }
  }

  function renderHfErrorState(container, message, retryFn) {
    container.textContent = '';
    const card = document.createElement('div');
    card.className = 'hf-empty-state is-error';
    const t = document.createElement('div');
    t.className = 'hf-empty-title';
    t.textContent = '暂时没能连上模型库';
    const p = document.createElement('p');
    p.className = 'hf-empty-desc';
    p.textContent = `${message || '网络请求失败'} — 国内通常可直接使用 hf-mirror.com 镜像；若触发 429 限流，可稍候重试或配置访问令牌（Token）/ 自有代理。`;
    const acts = document.createElement('div');
    acts.className = 'hf-empty-actions';
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'btn is-primary';
    retry.textContent = '重试';
    retry.addEventListener('click', retryFn);
    const net = document.createElement('button');
    net.type = 'button';
    net.className = 'btn';
    net.textContent = '网络与代理设置';
    net.addEventListener('click', () => {
      openSettings(false);
      setSettingsSection('network');
    });
    acts.append(retry, net);
    card.append(t, p, acts);
    container.append(card);
  }

  function fitBadgeClass(level) {
    return level === 'easy' ? 'is-easy' : level === 'offload' ? 'is-offload' : level === 'heavy' ? 'is-heavy' : '';
  }

  function buildHfRepoCard(item, opts = {}) {
    const repoId = item.id || '';
    const card = document.createElement('article');
    card.className = 'hf-card' + (opts.recommend ? ' is-recommend' : '');
    card.dataset.repo = repoId;

    const head = document.createElement('div');
    head.className = 'hf-card-head';
    const titleWrap = document.createElement('div');
    titleWrap.className = 'hf-card-title-wrap';
    const name = document.createElement('div');
    name.className = 'hf-card-name';
    name.textContent = repoId;
    name.title = repoId;
    const meta = document.createElement('div');
    meta.className = 'hf-card-meta';
    meta.textContent = `↓ ${fmtNum(item.downloads)} 下载 · ♥ ${fmtNum(item.likes)} 点赞 · 更新于 ${fmtDateShort(item.lastModified)}${item.gated ? ' · 需申请权限' : ''}`;
    titleWrap.append(name, meta);
    head.append(titleWrap);

    if (opts.recommend && item.archHint) {
      const tag = document.createElement('span');
      tag.className = 'hf-arch-chip mono';
      tag.textContent = item.archHint;
      tag.title = 'GGUF 元数据标注的架构类型（下载前还会读取文件头二次预检）';
      head.append(tag);
    }
    card.append(head);

    if (opts.recommend) {
      if (item.topPick) {
        const pick = document.createElement('div');
        pick.className = 'hf-toppick';
        const q = document.createElement('span');
        q.className = 'hf-tp-quant mono';
        q.textContent = item.topPick.quant || '推荐量化';
        const size = document.createElement('span');
        size.className = 'hf-tp-size';
        size.textContent = `${fmtBytes(item.topPick.totalBytes)}${item.topPick.shardCount > 1 ? ` · ${item.topPick.shardCount} 分片` : ' · 单文件'}`;
        const fit = document.createElement('span');
        fit.className = `hf-tp-fit ${fitBadgeClass(item.topPick.fitLevel)}`;
        fit.textContent = item.topPick.fitLabel || '';
        pick.append(q, size, fit);
        card.append(pick);
      } else {
        const tip = document.createElement('div');
        tip.className = 'hf-toppick is-muted';
        tip.textContent = '量化版本较多，点开「选择版本」按你的 16G 显存挑最合适的规格';
        card.append(tip);
      }
      if (Array.isArray(item.reasons) && item.reasons.length) {
        const ul = document.createElement('ul');
        ul.className = 'hf-reasons';
        for (const r of item.reasons.slice(0, 3)) {
          const li = document.createElement('li');
          li.textContent = r;
          ul.append(li);
        }
        card.append(ul);
      }
    }

    // 正在下载状态提示
    const runningTask = Array.from(dlTasks.values()).find((t) => t.repoId === repoId && t.status === 'running');
    if (runningTask) {
      const rb = document.createElement('div');
      rb.className = 'hf-running-bar';
      rb.textContent = `正在下载中（${Math.round(((runningTask.loadedBytes || 0) / Math.max(1, runningTask.totalBytes || 1)) * 100)}%）— 点下方「查看下载进度」`;
      card.append(rb);
    }

    const actions = document.createElement('div');
    actions.className = 'hf-card-actions';

    const detailBtn = document.createElement('button');
    detailBtn.type = 'button';
    detailBtn.className = 'btn btn-mini';
    detailBtn.dataset.hfAct = 'detail';
    detailBtn.dataset.repo = repoId;
    detailBtn.textContent = '选择版本';
    actions.append(detailBtn);

    if (opts.recommend && item.topPick && item.topPick.quant) {
      const dlBtn = document.createElement('button');
      dlBtn.type = 'button';
      dlBtn.className = 'btn btn-mini is-primary';
      dlBtn.dataset.hfAct = 'detail';
      dlBtn.dataset.repo = repoId;
      dlBtn.dataset.quant = item.topPick.quant;
      dlBtn.textContent = `下载 ${item.topPick.quant}`;
      actions.append(dlBtn);
    } else if (opts.recommend && item.topPick == null) {
      const pickGo = document.createElement('button');
      pickGo.type = 'button';
      pickGo.className = 'btn btn-mini is-primary';
      pickGo.dataset.hfAct = 'detail';
      pickGo.dataset.repo = repoId;
      pickGo.textContent = '挑选量化下载';
      actions.append(pickGo);
    }

    if (runningTask) {
      const dlView = document.createElement('button');
      dlView.type = 'button';
      dlView.className = 'btn btn-mini';
      dlView.dataset.dlAct = 'show-dock';
      dlView.textContent = '查看下载进度';
      actions.append(dlView);
    }

    const webBtn = document.createElement('button');
    webBtn.type = 'button';
    webBtn.className = 'btn btn-mini btn-ghost';
    webBtn.dataset.hfAct = 'open-repo-web';
    webBtn.dataset.repo = repoId;
    webBtn.title = '在默认浏览器打开仓库主页（自动使用当前可用线路域名）';
    webBtn.textContent = '网页详情';
    actions.append(webBtn);

    card.append(actions);
    return card;
  }

  function renderHfItems(container, items, opts = {}) {
    container.textContent = '';
    if (!items || !items.length) {
      const empty = document.createElement('div');
      empty.className = 'hf-empty-state';
      empty.innerHTML = '<div class="hf-empty-title">没有找到带 GGUF 标签的模型仓库</div><p class="hf-empty-desc">试试搜索模型系列名（如 Qwen4 GGUF、DeepSeek GGUF、Llama GGUF），或直接用「智能推荐」描述你的需求。</p>';
      container.append(empty);
      return;
    }
    for (const it of items) container.append(buildHfRepoCard(it, opts));
  }

  function setHfStatusLine(text, kind = '') {
    if (!els.hfStatusLine) return;
    els.hfStatusLine.textContent = text || '';
    els.hfStatusLine.dataset.kind = kind;
  }

  async function doHfSearch(query, sort) {
    const q = String(query == null ? (els.hfSearchInput ? els.hfSearchInput.value : '') : query).trim();
    const s = sort || (els.hfSortSelect ? els.hfSortSelect.value : 'downloads') || 'downloads';
    const safeSort = ['downloads', 'likes', 'lastModified'].includes(s) ? s : 'downloads';
    if (els.hfSortSelect) els.hfSortSelect.value = safeSort;
    if (els.hfSearchInput && els.hfSearchInput.value !== q) els.hfSearchInput.value = q;

    const seq = ++hfSearchSeq;
    if (els.hfResults) {
      els.hfResults.classList.add('is-loading');
      els.hfResults.setAttribute('aria-busy', 'true');
      if (!els.hfResults.children.length) {
        els.hfResults.innerHTML = '<div class="hf-loading-box"><span class="typing"><i></i><i></i><i></i></span>正在搜索 Hugging Face GGUF 模型仓库…</div>';
      }
    }
    setHfStatusLine(q ? `正在搜索「${q}」（按${safeSort === 'lastModified' ? '最新更新' : safeSort === 'likes' ? '点赞' : '下载量'}排序）…` : '正在加载热门 GGUF 模型…');
    try {
      const r = await api.hf.search({ query: q, sort: safeSort, limit: 24 });
      if (seq !== hfSearchSeq) return; // 丢弃过期响应，防竞态覆盖
      if (els.hfResults) {
        els.hfResults.classList.remove('is-loading');
        els.hfResults.setAttribute('aria-busy', 'false');
        if (!r || r.ok === false) {
          setHfStatusLine(`搜索失败：${(r && r.error) || '网络异常'}`, 'error');
          renderHfErrorState(els.hfResults, (r && r.error) || '网络异常', () => doHfSearch(q, safeSort));
          return;
        }
        const baseLabel = r.base && r.base.includes('hf-mirror') ? '国内镜像 hf-mirror.com' : r.base || '';
        setHfStatusLine(`共 ${r.items.length} 个 GGUF 仓库${q ? ` · 关键词「${q}」` : ''} · 数据来源：${baseLabel}`);
        renderHfItems(els.hfResults, r.items, { recommend: false });
      }
    } catch (err) {
      if (seq !== hfSearchSeq) return;
      if (els.hfResults) renderHfErrorState(els.hfResults, (err && err.message) || String(err), () => doHfSearch(q, safeSort));
      setHfStatusLine(`搜索失败：${(err && err.message) || err}`, 'error');
    }
  }

  async function doHfRecommend(intent) {
    const text = String(intent == null ? (els.hfRecommendInput ? els.hfRecommendInput.value : '') : intent).trim() || '最新开源大模型 GGUF';
    if (els.hfRecommendInput) els.hfRecommendInput.value = text;
    const seq = ++hfSearchSeq;
    if (els.hfResults) {
      els.hfResults.setAttribute('aria-busy', 'true');
      if (!els.hfResults.children.length) {
        els.hfResults.innerHTML = '<div class="hf-loading-box"><span class="typing"><i></i><i></i><i></i></span>模型猎手正在按你的显卡与需求挑选合适量化…</div>';
      }
    }
    setHfStatusLine(`模型猎手正在按「${text}」推荐并匹配本机硬件…`);
    try {
      const r = await api.hf.recommend({ intent: text, limit: 8 });
      if (seq !== hfSearchSeq) return;
      if (els.hfResults) {
        els.hfResults.setAttribute('aria-busy', 'false');
        if (!r || r.ok === false) {
          setHfStatusLine(`推荐失败：${(r && r.error) || '网络异常'}`, 'error');
          renderHfErrorState(els.hfResults, (r && r.error) || '网络异常', () => doHfRecommend(text));
          return;
        }
        const gpu = r.hardware && r.hardware.gpuName ? r.hardware.gpuName : (hardwareInfo && hardwareInfo.gpuName) || '本机设备';
        setHfStatusLine(`按「${r.intent}」解析关键词「${r.parsedQuery}」 · 匹配硬件 ${gpu} · ${r.items.length} 个推荐`);
        renderHfItems(els.hfResults, r.items, { recommend: true });
      }
    } catch (err) {
      if (seq !== hfSearchSeq) return;
      if (els.hfResults) renderHfErrorState(els.hfResults, (err && err.message) || String(err), () => doHfRecommend(text));
      setHfStatusLine(`推荐失败：${(err && err.message) || err}`, 'error');
    }
  }

  // ------------------------------------------------------------------
  // 3. 仓库版本选择弹窗（单选主量化 + 可选配件 + 禁用 PLE 分包）
  // ------------------------------------------------------------------

  function updateRepoModalFooter() {
    if (!repoModalState || !els.btnRepoDownload) return;
    const main = repoModalState.groups.find((g) => g.key === repoModalState.selectedMainKey && g.role === 'main');
    const files = [];
    let bytes = 0;
    if (main) {
      for (const f of main.files) files.push(f);
      bytes += main.totalBytes || 0;
    }
    for (const g of repoModalState.groups) {
      if (repoModalState.selectedExtras.has(g.key) && (g.role === 'mmproj' || g.role === 'draft')) {
        for (const f of g.files) files.push(f);
        bytes += g.totalBytes || 0;
      }
    }
    repoModalState.files = files;
    repoModalState.totalBytes = bytes;
    els.btnRepoDownload.disabled = !main || !files.length;
    els.btnRepoDownload.textContent = main ? `开始下载（${fmtBytes(bytes)} · ${files.length} 个文件）` : '请先选择一个主模型量化版本';
  }

  function selectMainGroupInModal(key) {
    if (!repoModalState) return;
    const g = repoModalState.groups.find((x) => x.key === key && x.role === 'main');
    if (!g) return;
    repoModalState.selectedMainKey = g.key;
    const body = els.repoModalBody;
    for (const card of body.querySelectorAll('.quant-group-card[data-gkey]')) {
      if (card.dataset.role === 'main') {
        const on = card.dataset.gkey === key;
        card.classList.toggle('is-selected', on);
        const radio = card.querySelector('input[type="radio"]');
        if (radio) radio.checked = on;
      }
    }
    updateRepoModalFooter();
  }

  async function openRepoModal(repoId, opts = {}) {
    if (!els.repoModal || !repoId) return;
    const seq = ++hfRepoSeq;
    const openerFocus = document.activeElement;
    // 弹窗互斥：关闭可能遮挡的设置抽屉、其他弹窗与下拉菜单
    if (typeof closeSettings === 'function') closeSettings();
    if (els.diagModal && !els.diagModal.hidden) closeDiagnosisModal();
    if (typeof closeAgentMenu === 'function') closeAgentMenu();
    if (typeof closeModelMenu === 'function') closeModelMenu();
    repoModalState = { repoId, repo: null, groups: [], base: '', selectedMainKey: '', selectedExtras: new Set(), files: [], totalBytes: 0, lastFocus: openerFocus };
    els.repoModalTitle.textContent = `选择版本 · ${repoId}`;
    els.repoModalBody.innerHTML = '<div class="repo-loading"><span class="typing"><i></i><i></i><i></i></span>正在读取仓库文件树与量化分片信息…</div>';
    const oldErr = els.repoModalBody.parentElement.querySelector('.repo-inline-error');
    if (oldErr) oldErr.remove();
    els.chkDownloadPreflight.checked = opts.preflight != null ? !!opts.preflight : storageGet('llamaLauncher.hfPreflight', '1') !== '0';
    els.repoModal.hidden = false;
    document.body.classList.add('has-modal-open');
    els.btnRepoCancel.focus();

    try {
      const r = await api.hf.detail(repoId);
      if (seq !== hfRepoSeq || els.repoModal.hidden) return; // 弹窗已关或已切别的仓库
      if (!r || r.ok === false) {
        els.repoModalBody.innerHTML = '';
        const box = document.createElement('div');
        box.className = 'hf-empty-state is-error';
        const msg = (r && r.error) || '无法获取仓库文件列表';
        box.innerHTML = `<div class="hf-empty-title">读取仓库详情失败</div><p class="hf-empty-desc"></p>`;
        box.querySelector('p').textContent = msg;
        const btns = document.createElement('div');
        btns.className = 'hf-empty-actions';
        const rb = document.createElement('button');
        rb.type = 'button';
        rb.className = 'btn is-primary';
        rb.textContent = '重新加载';
        rb.addEventListener('click', () => openRepoModal(repoId, opts));
        btns.append(rb);
        box.append(btns);
        els.repoModalBody.append(box);
        els.btnRepoDownload.disabled = true;
        els.btnRepoDownload.textContent = '暂不可下载';
        return;
      }

      repoModalState.repo = r.repo || { id: repoId };
      repoModalState.groups = Array.isArray(r.groups) ? r.groups : [];
      repoModalState.base = r.base || '';
      for (const g of repoModalState.groups) {
        hfGroupRegistry.set(`${repoId}::${g.key}`, { repoId, group: g });
      }

      // 预选量化：优先 opts.preselectQuant 精确匹配，其次 isRecommended，再其次第一个 main
      const mains = repoModalState.groups.filter((g) => g.role === 'main');
      let defaultMain = mains.find((g) => g.isRecommended) || mains[0] || null;
      if (opts.preselectQuant) {
        const want = String(opts.preselectQuant).toUpperCase();
        const exact = mains.find((g) => String(g.quant || '').toUpperCase() === want || String(g.label || '').toUpperCase() === want);
        if (exact) defaultMain = exact;
        else {
          const part = mains.find((g) => String(g.label || '').toUpperCase().includes(want));
          if (part) defaultMain = part;
        }
      }
      repoModalState.selectedMainKey = defaultMain ? defaultMain.key : '';

      renderRepoModalBody();
      updateRepoModalFooter();
    } catch (err) {
      if (seq !== hfRepoSeq) return;
      els.repoModalBody.innerHTML = '';
      const p = document.createElement('p');
      p.className = 'repo-err-text';
      p.textContent = `加载失败：${(err && err.message) || err}`;
      els.repoModalBody.append(p);
    }
  }

  function renderRepoModalBody() {
    const body = els.repoModalBody;
    body.textContent = '';
    const st = repoModalState;
    const repo = st.repo || { id: st.repoId };

    const infoBox = document.createElement('div');
    infoBox.className = 'repo-info-head';
    const meta = document.createElement('div');
    meta.className = 'repo-meta-line';
    meta.textContent = `↓ ${fmtNum(repo.downloads)} · ♥ ${fmtNum(repo.likes)} · 最近更新 ${fmtDateShort(repo.lastModified)}${repo.archHint ? ` · 架构 ${repo.archHint}` : ''}`;
    const links = document.createElement('div');
    links.className = 'repo-links';
    const webLink = document.createElement('button');
    webLink.type = 'button';
    webLink.className = 'link-btn';
    webLink.dataset.hfAct = 'open-repo-web';
    webLink.dataset.repo = st.repoId;
    webLink.textContent = '在网页查看仓库说明 ↗';
    links.append(webLink);
    infoBox.append(meta, links);
    body.append(infoBox);

    if (repo.isStrataRepo) {
      const warn = document.createElement('div');
      warn.className = 'repo-warn-banner is-danger';
      warn.innerHTML = '<b>注意：这个仓库包含 Strata 引擎专用的 PLE 分包</b><p>带 <code>PLE</code> 或 <code>strata-ple</code> 架构的文件是给第三方 Strata 引擎用的查表分包，<u>llama.cpp 无法直接加载</u>（你本机的 Qwen4-35B-A3B-PLE 报错就是这个原因）。请只选择下方普通标准 GGUF 主模型版本。</p>';
      body.append(warn);
    }

    const mains = st.groups.filter((g) => g.role === 'main');
    const sec1 = document.createElement('section');
    sec1.className = 'repo-sec';
    const h1 = document.createElement('h4');
    h1.className = 'repo-sec-title';
    h1.textContent = `主模型量化版本（单选，共 ${mains.length} 个可选规格）`;
    sec1.append(h1);

    if (!mains.length) {
      const none = document.createElement('p');
      none.className = 'repo-empty-note';
      none.textContent = st.groups.some((g) => g.role === 'ple')
        ? '这个仓库只发现了 PLE / 特殊引擎分包，没有标准 llama.cpp 主模型。请换一个标准 GGUF 仓库。'
        : '这个仓库根目录及子目录中暂未找到 GGUF 文件，可能被移动到了其他分支。';
      sec1.append(none);
    } else {
      const list = document.createElement('div');
      list.className = 'quant-list';
      for (const g of mains) list.append(buildQuantGroupCard(g, 'main'));
      sec1.append(list);
    }
    body.append(sec1);

    const extras = st.groups.filter((g) => g.role === 'mmproj' || g.role === 'draft');
    if (extras.length) {
      const sec2 = document.createElement('section');
      sec2.className = 'repo-sec';
      const h2 = document.createElement('h4');
      h2.className = 'repo-sec-title';
      h2.textContent = '可选配件（按需勾选，非必需）';
      sec2.append(h2);
      const list = document.createElement('div');
      list.className = 'quant-list is-extras';
      for (const g of extras) list.append(buildQuantGroupCard(g, g.role));
      sec2.append(list);
      body.append(sec2);
    }

    const pleGroups = st.groups.filter((g) => g.role === 'ple');
    if (pleGroups.length) {
      const sec3 = document.createElement('section');
      sec3.className = 'repo-sec';
      const h3 = document.createElement('h4');
      h3.className = 'repo-sec-title is-muted';
      h3.textContent = '第三方引擎专用分包（已禁用，不可下载）';
      sec3.append(h3);
      const list = document.createElement('div');
      list.className = 'quant-list is-extras';
      for (const g of pleGroups) list.append(buildQuantGroupCard(g, 'ple'));
      sec3.append(list);
      body.append(sec3);
    }

    const baseNote = document.createElement('div');
    baseNote.className = 'repo-base-note';
    baseNote.textContent = `下载来源：${st.base || '自动优选线路'} · 保存位置：${(info && info.settings && info.settings.modelsDir) || '模型目录'}（多文件分片平铺存放，模型中心自动合并为一张卡）`;
    body.append(baseNote);
  }

  function buildQuantGroupCard(g, role) {
    const isMain = role === 'main';
    const isDisabled = role === 'ple';
    const selected = isMain
      ? repoModalState.selectedMainKey === g.key
      : role !== 'ple' && repoModalState.selectedExtras.has(g.key);

    const card = document.createElement('div');
    card.className = 'quant-group-card' + (isMain ? ' is-main' : ' is-extra') + (selected ? ' is-selected' : '') + (isDisabled ? ' is-disabled' : '') + (g.allDownloaded ? ' is-downloaded' : '');
    card.dataset.gkey = g.key;
    card.dataset.role = role;

    const input = document.createElement('input');
    input.type = isMain ? 'radio' : 'checkbox';
    input.name = isMain ? 'repoMainGroup' : `repoExtra_${g.key}`;
    input.checked = selected && !isDisabled;
    input.disabled = isDisabled;
    input.tabIndex = -1;

    const bodyWrap = document.createElement('div');
    bodyWrap.className = 'qg-body';

    const topLine = document.createElement('div');
    topLine.className = 'qg-top';
    const label = document.createElement('span');
    label.className = 'qg-label mono';
    label.textContent = g.label || g.quant || (role === 'mmproj' ? '视觉投影 mmproj' : role === 'draft' ? '草稿加速模型' : '专用分包');
    topLine.append(label);

    if (g.isRecommended && isMain) {
      const rec = document.createElement('span');
      rec.className = 'qg-rec';
      rec.textContent = '推荐';
      topLine.append(rec);
    }
    if (role === 'mmproj') {
      const t = document.createElement('span');
      t.className = 'qg-role-tag';
      t.textContent = '看图配件';
      topLine.append(t);
    } else if (role === 'draft') {
      const t = document.createElement('span');
      t.className = 'qg-role-tag';
      t.textContent = '加速配件';
      topLine.append(t);
    }
    if (isDisabled) {
      const t = document.createElement('span');
      t.className = 'qg-role-tag is-danger';
      t.textContent = '非 llama.cpp 格式';
      topLine.append(t);
    }

    const subLine = document.createElement('div');
    subLine.className = 'qg-sub';
    subLine.textContent = `${fmtBytes(g.totalBytes)} · ${g.shardCount > 1 ? `${g.shardCount} 个分片` : '单文件'}${g.fit && g.fit.label ? ` · ${g.fit.label}` : ''}`;
    const fitLevel = g.fit ? g.fit.level : '';
    if (fitLevel) {
      const fitTag = document.createElement('span');
      fitTag.className = `qg-fit ${fitBadgeClass(fitLevel)}`;
      fitTag.textContent = g.fit.label || '';
      subLine.textContent = `${fmtBytes(g.totalBytes)} · ${g.shardCount > 1 ? `${g.shardCount} 个分片` : '单文件'} · `;
      subLine.append(fitTag);
    }

    bodyWrap.append(topLine, subLine);

    if (g.allDownloaded) {
      const done = document.createElement('div');
      done.className = 'qg-done';
      done.textContent = '✓ 模型目录中已有完整文件（可直接使用，无需重复下载）';
      bodyWrap.append(done);
    } else if (g.downloadedBytes > 0 || g.partBytes > 0) {
      const part = document.createElement('div');
      part.className = 'qg-part';
      part.textContent = `已有部分文件/断点缓存（${fmtBytes(g.downloadedBytes || g.partBytes)}），下载时将自动续传`;
      bodyWrap.append(part);
    }

    if (isDisabled) {
      const why = document.createElement('div');
      why.className = 'qg-warn';
      why.textContent = g.repoStrataWarning || '这是 Strata 引擎专用的 PLE 查表分包（内部架构 strata-ple），llama.cpp 不支持加载，已为你禁用下载。';
      bodyWrap.append(why);
    }

    card.append(input, bodyWrap);
    if (!isDisabled) {
      card.addEventListener('click', (e) => {
        e.preventDefault();
        if (isMain) {
          selectMainGroupInModal(g.key);
        } else {
          if (repoModalState.selectedExtras.has(g.key)) repoModalState.selectedExtras.delete(g.key);
          else repoModalState.selectedExtras.add(g.key);
          const on = repoModalState.selectedExtras.has(g.key);
          card.classList.toggle('is-selected', on);
          input.checked = on;
          updateRepoModalFooter();
        }
      });
    }
    return card;
  }

  function closeRepoModal() {
    if (!els.repoModal || els.repoModal.hidden) return;
    const restoreTo = repoModalState && repoModalState.lastFocus;
    repoModalState = null;
    hfRepoSeq += 1;
    els.repoModal.hidden = true;
    if (!els.diagModal || els.diagModal.hidden) document.body.classList.remove('has-modal-open');
    if (restoreTo && restoreTo.isConnected && typeof restoreTo.focus === 'function') {
      try { restoreTo.focus({ preventScroll: true }); } catch { /* 忽略 */ }
    }
  }

  function showRepoModalError(msg) {
    const parent = els.btnRepoDownload.closest('.modal-foot') || els.repoModalBody.parentElement;
    let errBox = parent.parentElement.querySelector('.repo-inline-error');
    if (!errBox) {
      errBox = document.createElement('div');
      errBox.className = 'repo-inline-error';
      parent.parentNode.insertBefore(errBox, parent);
    }
    errBox.textContent = msg;
  }

  async function confirmRepoModalDownload() {
    if (!repoModalState) return;
    updateRepoModalFooter();
    const files = repoModalState.files || [];
    if (!files.length) return;
    const repoId = repoModalState.repoId;
    const preflight = !!els.chkDownloadPreflight.checked;
    storageSet('llamaLauncher.hfPreflight', preflight ? '1' : '0');
    els.btnRepoDownload.disabled = true;
    const prevText = els.btnRepoDownload.textContent;
    els.btnRepoDownload.textContent = '正在创建下载任务…';
    try {
      const r = await startDownloadPayload(repoId, files, preflight, false);
      if (r.ok) {
        closeRepoModal();
        toast(`已开始下载 ${repoId}（共 ${files.length} 个文件），完成后会自动加入本地模型列表`);
      } else {
        showRepoModalError(`无法开始下载：${r.message}`);
        els.btnRepoDownload.disabled = false;
        els.btnRepoDownload.textContent = prevText;
      }
    } catch (err) {
      showRepoModalError(`无法开始下载：${(err && err.message) || err}`);
      els.btnRepoDownload.disabled = false;
      els.btnRepoDownload.textContent = prevText;
    }
  }

  // ------------------------------------------------------------------
  // 4. 下载任务与右下角下载悬浮面板（断点续传 / 失败重试 / 完成入库）
  // ------------------------------------------------------------------

  async function handleHfAction(act, btn) {
    const repoId = btn.dataset.repo || '';
    switch (act) {
      case 'detail':
        if (repoId) openRepoModal(repoId, { preselectQuant: btn.dataset.quant || undefined });
        break;
      case 'open-repo-web': {
        if (!repoId) break;
        const officialOk = hfNetInfo && (hfNetInfo.routes || []).some((r) => r.key === 'official' && r.ok);
        const host = officialOk ? 'https://huggingface.co' : 'https://hf-mirror.com';
        const r = await api.openExternal(`${host}/${repoId}`);
        if (r && r.ok === false) toast(r.message || '浏览器打开失败', true);
        break;
      }
      case 'quick-dl': {
        const entry = hfGroupRegistry.get(`${repoId}::${btn.dataset.gkey || ''}`);
        if (!entry || !entry.group || !entry.group.files || !entry.group.files.length) {
          toast('未找到该规格的文件清单，正在为你打开版本选择窗口', true);
          openRepoModal(repoId);
          break;
        }
        const prevText = btn.textContent;
        btn.disabled = true;
        btn.textContent = '正在预检并启动…';
        try {
          const files = entry.group.files.map((f) => ({ path: f.path, size: f.size }));
          const r = await startDownloadPayload(repoId, files, true, false);
          if (r.ok) {
            toast(`已开始下载 ${repoId} · ${entry.group.label || ''}（右下角可看进度，支持断点续传）`);
            btn.textContent = '已加入下载';
            setTimeout(() => {
              btn.disabled = false;
              btn.textContent = prevText;
            }, 2500);
          } else {
            btn.disabled = false;
            btn.textContent = prevText;
            toast(`无法下载：${r.message}`, true);
          }
        } catch (err) {
          btn.disabled = false;
          btn.textContent = prevText;
          toast(`无法下载：${(err && err.message) || err}`, true);
        }
        break;
      }
      case 'open-net-settings':
        openSettings(false);
        setSettingsSection('network');
        break;
      case 'open-online-tab':
        switchView('models');
        setModelCenterTab('online');
        break;
      default:
        break;
    }
  }

  async function startDownloadPayload(repoId, files, preflight = true, force = false) {
    const r = await api.hf.startDownload({ repoId, files, preflight: !!preflight, force: !!force });
    if (!r || r.ok === false || !r.task) {
      return { ok: false, message: (r && (r.error || r.message)) || '下载任务创建失败' };
    }
    const task = r.task;
    dlRequests.set(task.taskId, { repoId, files, preflight: !!preflight, force: !!force });
    upsertDlTask(task, { silent: true });
    dlDockHidden = false;
    dlDockCollapsed = false;
    storageSet('llamaLauncher.dlDockHidden', '0');
    renderDlDock();
    return { ok: true, task };
  }

  function upsertDlTask(task, opts = {}) {
    if (!task || !task.taskId) return;
    const prev = dlTasks.get(task.taskId);
    dlTasks.set(task.taskId, task);
    if (!prev && opts.silent) {
      dlPrevStatus.set(task.taskId, task.status);
      renderDlDock();
      return;
    }

    const wasRunning = prev && prev.status === 'running';

    if (task.status === 'done' && (!prev || wasRunning || dlPrevStatus.get(task.taskId) !== 'done')) {
      if (dlPrevStatus.get(task.taskId) !== 'done') {
        toast(`模型下载完成：${task.repoId}，已保存到模型目录`);
      }
      dlPrevStatus.set(task.taskId, 'done');
      rescanModelFiles().then(() => {
        runAutoHealthCheck({ silent: true });
        if (service.status === 'running') refreshModels(true);
      });
    } else if (task.status === 'running') {
      dlPrevStatus.set(task.taskId, 'running');
    } else if (task.status === 'error') {
      if (prev && prev.status === 'running') {
        toast(`下载中断：${task.repoId}（进度已保留在 .part 缓存，可点「继续下载」续传）`, true);
      }
      dlPrevStatus.set(task.taskId, 'error');
    } else if (task.status === 'cancelled') {
      dlPrevStatus.set(task.taskId, 'cancelled');
    }
    renderDlDock();
  }

  function renderDlDock() {
    if (!els.dlDock) return;
    const tasks = Array.from(dlTasks.values()).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    const runningTasks = tasks.filter((t) => t.status === 'running');
    const hasTasks = tasks.length > 0;

    // 标题栏小胶囊：有任务且面板被隐藏，或有正在运行的任务时提供轻量入口
    if (els.btnDlMini) {
      els.btnDlMini.hidden = !hasTasks || (!dlDockHidden && !dlDockCollapsed);
      if (runningTasks.length) {
        const t = runningTasks[0];
        const pct = t.totalBytes ? Math.min(100, Math.round((t.loadedBytes / t.totalBytes) * 100)) : 0;
        els.btnDlMiniText.textContent = runningTasks.length > 1 ? `${runningTasks.length} 个下载中 · ${pct}%` : `下载中 ${pct}%`;
        els.btnDlMini.classList.add('is-active');
      } else {
        els.btnDlMiniText.textContent = '下载任务';
        els.btnDlMini.classList.remove('is-active');
      }
    }

    els.dlDock.hidden = !hasTasks || dlDockHidden;
    els.dlDock.classList.toggle('is-collapsed', dlDockCollapsed);
    if (!hasTasks) {
      els.dlDockBody.textContent = '';
      return;
    }

    const errCount = tasks.filter((t) => t.status === 'error').length;
    const doneCount = tasks.filter((t) => t.status === 'done').length;
    if (runningTasks.length) {
      const t = runningTasks[0];
      const pct = t.totalBytes ? Math.min(100, Math.round((t.loadedBytes / t.totalBytes) * 100)) : 0;
      els.dlDockSummary.textContent = `${runningTasks.length} 个下载中 · ${pct}%`;
      els.dlDockSummary.title = `${t.currentFile || ''} ${t.speedBps ? `· ${fmtBytes(t.speedBps)}/s` : ''}`;
    } else {
      els.dlDockSummary.textContent = errCount ? `${errCount} 个需处理 · ${doneCount} 已完成` : `${doneCount} 个已完成`;
      els.dlDockSummary.title = '';
    }

    els.dlDockBody.textContent = '';
    for (const t of tasks.slice(0, 8)) {
      els.dlDockBody.append(buildDlTaskItem(t));
    }
  }

  function buildDlTaskItem(t) {
    const item = document.createElement('div');
    item.className = `dl-item is-${t.status}`;
    item.dataset.taskId = t.taskId;

    const head = document.createElement('div');
    head.className = 'dl-item-head';
    const name = document.createElement('div');
    name.className = 'dl-item-name';
    name.textContent = t.repoId;
    name.title = t.repoId;
    const st = document.createElement('span');
    st.className = 'dl-item-status';
    st.textContent = t.status === 'running' ? '下载中' : t.status === 'done' ? '已完成' : t.status === 'cancelled' ? '已取消' : '出错';
    head.append(name, st);
    item.append(head);

    const bar = document.createElement('div');
    bar.className = 'dl-bar';
    const fill = document.createElement('div');
    fill.className = 'dl-bar-fill';
    const pct = t.status === 'done' ? 100 : t.totalBytes ? Math.min(100, (t.loadedBytes / t.totalBytes) * 100) : 0;
    fill.style.width = `${pct.toFixed(1)}%`;
    bar.append(fill);
    item.append(bar);

    const meta = document.createElement('div');
    meta.className = 'dl-item-meta';
    const msg = t.status === 'error' ? t.error || '下载失败' : t.message || '';
    meta.textContent =
      t.status === 'running'
        ? `${pctText(t)} · ${fmtBytes(t.loadedBytes)} / ${fmtBytes(t.totalBytes)}${t.speedBps ? ` · ${fmtBytes(t.speedBps)}/s` : ''}${t.fileCount > 1 ? ` · 第 ${t.fileIndex + 1}/${t.fileCount} 个文件` : ''}`
        : msg || (t.status === 'done' ? '已写入模型目录，可直接加载使用' : '');
    meta.title = msg;
    item.append(meta);
    if (t.status === 'error' && t.currentFile) {
      const cur = document.createElement('div');
      cur.className = 'dl-item-file';
      cur.textContent = `中断文件：${t.currentFile}`;
      item.append(cur);
    }

    const acts = document.createElement('div');
    acts.className = 'dl-item-actions';
    const mk = (act, text, primary = false, extra = null) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn btn-mini' + (primary ? ' is-primary' : '');
      b.dataset.dlAct = act;
      b.dataset.taskId = t.taskId;
      if (extra) {
        for (const k of Object.keys(extra)) b.dataset[k] = extra[k];
      }
      b.textContent = text;
      acts.append(b);
      return b;
    };

    if (t.status === 'running') {
      mk('cancel', '取消并保留进度');
    } else if (t.status === 'done') {
      mk('goto-model', '去模型中心使用', true, { repoId: t.repoId });
      mk('dismiss', '移除记录');
    } else {
      const req = dlRequests.get(t.taskId);
      const label = t.status === 'cancelled' ? '继续下载（断点续传）' : '重试（断点续传）';
      mk('retry', req ? label : '去模型目录重选', !!req);
      if (t.status === 'error' && req && /预检|架构|architecture|strata|preflight/i.test(`${t.error} ${t.message || ''}`)) {
        mk('force', '忽略预检强制下载');
      }
      mk('dismiss', '移除记录');
    }
    item.append(acts);
    return item;
  }

  function pctText(t) {
    if (!t.totalBytes) return '连接中';
    return `${Math.min(100, Math.round((t.loadedBytes / t.totalBytes) * 100))}%`;
  }

  async function retryDownloadTask(taskId, force = false) {
    const req = dlRequests.get(taskId);
    const prev = dlTasks.get(taskId);
    if (!req) {
      // 重新拉取仓库详情让用户在弹窗里重选（面板重开前清掉已结束任务）
      if (prev) {
        dlTasks.delete(taskId);
        dlPrevStatus.delete(taskId);
      }
      renderDlDock();
      if (prev) openRepoModal(prev.repoId);
      return;
    }
    dlTasks.delete(taskId);
    dlPrevStatus.delete(taskId);
    renderDlDock();
    const r = await startDownloadPayload(req.repoId, req.files, force ? false : req.preflight, force);
    if (!r.ok) toast(`重试失败：${r.message}`, true);
  }

  async function handleDlAction(act, btn) {
    const taskId = btn.dataset.taskId || '';
    const t = dlTasks.get(taskId);
    switch (act) {
      case 'cancel': {
        const r = await api.hf.cancelDownload(taskId);
        if (r && r.ok === false) toast(r.message || '取消失败（任务可能已结束）', true);
        else toast('已取消下载，已下载的部分保留为 .part 文件，下次点「继续下载」自动续传');
        break;
      }
      case 'retry':
        await retryDownloadTask(taskId, false);
        break;
      case 'force':
        await retryDownloadTask(taskId, true);
        break;
      case 'dismiss':
        dlTasks.delete(taskId);
        dlPrevStatus.delete(taskId);
        if (!dlTasks.size) {
          dlDockHidden = false;
          storageSet('llamaLauncher.dlDockHidden', '0');
        }
        renderDlDock();
        break;
      case 'goto-model': {
        dlDockCollapsed = true;
        renderDlDock();
        switchView('models');
        setModelCenterTab('local');
        await rescanModelFiles();
        await runAutoHealthCheck({ silent: true });
        const repoId = (btn.dataset.repoId || (t && t.repoId) || '').split('/')[1] || '';
        const clean = repoId.replace(/-GGUF$/i, '');
        const target = (localGroups || []).find((g) => g.name.includes(repoId) || (clean && g.name.includes(clean)));
        if (target) {
          const card = els.modelsGrid.querySelector(`.model-card[data-id="${CSS.escape(target.baseId)}"]`);
          if (card) {
            card.classList.add('is-flash');
            card.scrollIntoView({ block: 'center', behavior: 'smooth' });
            setTimeout(() => card.classList.remove('is-flash'), 2000);
          }
        }
        break;
      }
      case 'show-dock':
        dlDockHidden = false;
        dlDockCollapsed = false;
        storageSet('llamaLauncher.dlDockHidden', '0');
        renderDlDock();
        break;
      default:
        break;
    }
  }

  async function initDownloadDock() {
    dlDockHidden = storageGet('llamaLauncher.dlDockHidden', '0') === '1';
    if (api.hf && typeof api.hf.onProgress === 'function') {
      api.hf.onProgress((snapshot) => upsertDlTask(snapshot));
    }
    try {
      const r = await api.hf.listDownloads();
      if (r && Array.isArray(r.tasks)) {
        for (const t of r.tasks) upsertDlTask(t, { silent: true });
      }
    } catch {
      /* 忽略 */
    }
    renderDlDock();
  }

  // ------------------------------------------------------------------
  // 5. 工具型智能体（模型医生 / 模型猎手）在对话内的确定性执行引擎
  //    特点：不依赖 llama 服务在线、不依赖 selectedModel，结果结构化落盘到 localStorage
  // ------------------------------------------------------------------

  function hfToMarkdownList(items) {
    const lines = [];
    for (const it of items || []) {
      lines.push(`- **${it.id}** — ↓ ${fmtNum(it.downloads)} · ♥ ${fmtNum(it.likes)} · 更新 ${fmtDateShort(it.lastModified)}${it.topPick ? ` · 推荐 ${it.topPick.quant}（${fmtBytes(it.topPick.totalBytes)}，${it.topPick.fitLabel || ''}）` : ''}`);
    }
    return lines.join('\n');
  }

  function healthScanToMarkdown(scan) {
    const lines = [
      `## 模型目录全库体检报告`,
      '',
      `**目录**：${scan.dir || '未设置'}（${scan.total} 个独立主模型）`,
      `**汇总**：✅ 正常 ${scan.okCount} 个 · ⚠️ 需要注意 ${scan.warnCount} 个 · ❌ 无法直接运行 ${scan.errorCount} 个`,
      ''
    ];
    for (const it of scan.items || []) {
      const tag = it.severity === 'error' ? '❌' : it.severity === 'warning' ? '⚠️' : '✅';
      lines.push(`### ${tag} ${it.fileName}`);
      lines.push(`- 大小：${fmtBytes(it.fileSize)}${it.shardCount > 1 ? `（共 ${it.shardCount} 片）` : ''}`);
      lines.push(`- 结论：${it.verdict}`);
      if (it.severity !== 'ok' && it.reasons && it.reasons.length) {
        lines.push(`- 原因：${it.reasons[0]}`);
      }
      lines.push('');
    }
    return lines.join('\n');
  }

  function pickTargetModelForDoctor(text) {
    const allEntries = buildLocalModelEntries();
    // 1) 用户消息里明确出现的文件名 / 模型名优先
    for (const e of allEntries) {
      if (text.includes(e.id) && e.id.length >= 4) return e;
      if (text.includes(e.fileName)) return e;
    }
    const fileMatch = /([\w.\-\\/:]+\.gguf)/i.exec(text);
    if (fileMatch) {
      const raw = fileMatch[1];
      const base = raw.replace(/\\/g, '/').split('/').pop().replace(/\.gguf$/i, '');
      const found = allEntries.find((e) => e.id === base || e.fileName.toLowerCase() === raw.split(/[\\/]/).pop().toLowerCase());
      return found || { id: base, fileName: `${base}.gguf`, filePath: /[\\/]/.test(raw) ? raw : undefined };
    }
    // 2) 问「为什么报错 / 加载失败」且体检发现异常模型时，优先诊断异常模型
    const knownErrors = Object.values(healthMap).filter((r, idx, arr) => r && r.severity === 'error' && arr.findIndex((x) => x.modelId === r.modelId) === idx);
    if (/报错|失败|不兼容|加载不了|打不开|不能用|出错|崩/.test(text) && knownErrors.length) {
      return { id: knownErrors[0].modelId, filePath: knownErrors[0].filePath, status: 'failed' };
    }
    // 3) 选中模型或本地第一个模型
    if (selectedModel) {
      const f = allEntries.find((e) => e.id === selectedModel);
      if (f) return f;
    }
    return allEntries[0] || null;
  }

  async function executeToolTurn(conv, msg, userText, agent) {
    toolRunning = true;
    msg.toolPending = true;
    updateComposer();
    const toolKey = (agent.tools && agent.tools[0]) || 'model-doctor';
    let data = null;
    let content = '';
    let summary = '';

    try {
      if (toolKey === 'model-doctor') {
        const isAll = /全部|所有|整个目录|全库|一键体检|都检查|挨个/.test(userText) && !/这个|当前模型/.test(userText);
        const isRepoUrl = /huggingface\.co|hf-mirror\.com/i.test(userText);
        if (isRepoUrl) {
          // 用户给 HF 链接想下载，转交模型猎手详情逻辑
          const m = /(?:huggingface\.co|hf-mirror\.com)\/([^/\s]+\/[^/\s?#]+)/i.exec(userText);
          if (m) {
            const repoId = m[1].replace(/\.git$/i, '');
            const r = await api.hf.detail(repoId);
            if (r && r.ok !== false) {
              data = { kind: 'hf-repo', repo: r.repo, groups: r.groups, base: r.base };
              for (const g of r.groups || []) hfGroupRegistry.set(`${repoId}::${g.key}`, { repoId, group: g });
              const mains = (r.groups || []).filter((g) => g.role === 'main');
              summary = `仓库 ${repoId} 找到 ${mains.length} 个主模型量化规格，可直接点下方按钮下载（下载前会自动预检文件头架构）。`;
              content = `## Hugging Face 仓库：${repoId}\n\n共 ${mains.length} 个可选 GGUF 量化主模型规格。\n\n` + mains.map((g) => `- **${g.label}**（${fmtBytes(g.totalBytes)}，${g.shardCount > 1 ? `${g.shardCount} 片` : '单文件'}）：${(g.fit && g.fit.label) || ''}`).join('\n');
            } else {
              throw new Error((r && r.error) || '读取仓库失败');
            }
          } else {
            throw new Error('请提供完整的仓库地址，例如 https://huggingface.co/ggml-org/Qwen4-35B-A3B-GGUF');
          }
        } else if (isAll || (userText.trim().length <= 8 && /体检|扫描|检查/.test(userText))) {
          const scan = await api.scanModelHealth();
          if (!scan || scan.ok === false) throw new Error((scan && scan.message) || '全库体检失败');
          healthMap = {};
          for (const it of scan.items || []) {
            healthMap[it.modelId] = it;
            if (it.baseId) healthMap[it.baseId] = it;
            healthMap[it.fileName] = it;
          }
          lastHealthScan = scan;
          if (scan.hardware) hardwareInfo = scan.hardware;
          updateBanner();
          if (currentView === 'models') renderModelsView();
          data = { kind: 'health-scan', scan };
          summary =
            scan.total === 0
              ? '模型目录里还没有发现可独立运行的主模型文件。可以直接告诉我「帮我推荐 16G 显存能跑的最新模型」，我把模型猎手叫过来帮你下载。'
              : scan.errorCount > 0
                ? `体检了 ${scan.total} 个主模型，发现 ${scan.errorCount} 个无法直接被 llama.cpp 加载（例如 ${(scan.items.find((x) => x.severity === 'error') || {}).modelId || ''}）。原因和解决办法如下，也可以点模型下方的按钮一键去找替代模型。`
                : `体检了 ${scan.total} 个主模型，全部通过文件头与架构兼容性检查${scan.warnCount ? `（${scan.warnCount} 个有显存/参数注意事项）` : ''}。`;
          content = healthScanToMarkdown(scan);
        } else {
          const target = pickTargetModelForDoctor(userText);
          if (!target) {
            // 目录为空：跑全库扫描给出明确引导
            const scan = await api.scanModelHealth();
            data = { kind: 'health-scan', scan };
            summary = '模型目录里目前没有找到 .gguf 主模型文件。请先确认「设置 → 服务与启动」里的模型目录是否正确，或者让我帮你在线下载一个标准 GGUF 模型。';
            content = healthScanToMarkdown(scan || { dir: '', total: 0, okCount: 0, warnCount: 0, errorCount: 0, items: [] });
          } else {
            const isErrorAsk = /报错|失败|加载不|打不开|不能用|出错|崩|为什么|无法|跑不起来|闪退|退出/.test(userText);
            const rep = await diagnoseOneModel({
              modelId: target.id,
              filePath: target.filePath,
              modelStatus: isErrorAsk || target.status === 'failed' ? 'failed' : target.status || undefined
            });
            data = { kind: 'diagnosis', report: rep };
            summary =
              rep.severity === 'error'
                ? `已经查出原因了：${rep.verdict}。简单说——${(rep.reasons && rep.reasons[0]) || rep.summary || '该文件不是当前 llama.cpp 可直接加载的模型'} 下面有「一键去下载兼容替代模型」按钮，不需要你自己重新搜。`
                : `体检完成：${rep.verdict}。${rep.summary || ''}`;
            content = diagnosisToMarkdown(rep);
          }
        }
      } else {
        // 模型猎手（HF 检索 / 推荐 / 详情 / 下载）
        const repoMatch = /(?<![\w./])([A-Za-z0-9](?:[A-Za-z0-9_.-]{0,95}[A-Za-z0-9])?)\/([A-Za-z0-9](?:[A-Za-z0-9_.-]{1,95}[A-Za-z0-9])?)(?![\w/])/i.exec(userText);
        const urlMatch = /(?:huggingface\.co|hf-mirror\.com)\/([^/\s]+\/[^/\s?#]+)/i.exec(userText);
        const repoId = urlMatch ? urlMatch[1].replace(/\.git$/i, '') : repoMatch ? `${repoMatch[1]}/${repoMatch[2]}` : '';
        const wantDetail = urlMatch || (repoId && (/详情|这个仓库|下载|看看|版本|量化/.test(userText) || userText.trim().length < repoId.length + 8));
        if (wantDetail && repoId) {
          const r = await api.hf.detail(repoId);
          if (!r || r.ok === false) throw new Error((r && r.error) || `未找到仓库 ${repoId}（请确认仓库名拼写是否正确、仓库是否公开）`);
          data = { kind: 'hf-repo', repo: r.repo, groups: r.groups, base: r.base };
          for (const g of r.groups || []) hfGroupRegistry.set(`${repoId}::${g.key}`, { repoId, group: g });
          const mains = (r.groups || []).filter((g) => g.role === 'main');
          summary = `仓库 ${repoId} 里有 ${mains.length} 个主模型量化版本${mains.some((g) => g.isRecommended) ? `，推荐你选 ${(mains.find((g) => g.isRecommended) || {}).label}` : ''}。点下面任意一个规格的「立即下载」，我会边下边做文件头预检，完成后自动出现在模型中心。`;
          content =
            `## 仓库详情：${repoId}\n\n下载量 ${fmtNum(r.repo.downloads)} · 点赞 ${fmtNum(r.repo.likes)} · 更新于 ${fmtDateShort(r.repo.lastModified)}\n\n` +
            mains.map((g) => `- **${g.label}**：${fmtBytes(g.totalBytes)}（${g.shardCount > 1 ? `${g.shardCount} 分片` : '单文件'}） — ${(g.fit && g.fit.label) || ''}`).join('\n') +
            `\n\n${r.repo.isStrataRepo ? '> 注意：该仓库包含 Strata PLE 专用分包，请只下普通主模型量化。\n' : ''}`;
        } else {
          let r = await api.hf.recommend({ intent: userText, limit: 6 });
          let isRecommend = true;
          if (r && r.ok !== false && (!r.items || !r.items.length)) {
            // 推荐召回为空时退化为直接关键词搜索（最新优先）
            const qClean = userText.replace(/推荐|帮我|找一下|找找|下载|最新|模型/g, ' ').replace(/\s+/g, ' ').trim() || userText;
            const s = await api.hf.search({ query: qClean, sort: 'lastModified', limit: 12 });
            if (s && s.ok !== false) {
              r = { ...s, intent: userText, items: s.items.map((it) => ({ ...it, reasons: [], topPick: null })) };
              isRecommend = false;
            }
          }
          if (!r || r.ok === false) {
            throw new Error(`${(r && r.error) || '搜索 Hugging Face 失败'}。当前网络若无法访问官网，可在「设置 → 下载与网络」把线路设为「国内镜像（自动回退）」或填入 HTTP 代理后重试。`);
          }
          data = { kind: 'hf-recommend', intent: userText, items: r.items || [], base: r.base || '', recommend: isRecommend };
          summary = (r.items && r.items.length)
            ? `为你找到 ${r.items.length} 个合适的开源 GGUF 模型（数据源：${(r.base || '').includes('hf-mirror') ? '国内镜像 hf-mirror.com' : r.base || 'Hugging Face'}）。每张卡片都可以「一键下载推荐版本」或「挑选其他量化」，下载完成后我会自动体检并加入你的模型列表。`
            : `没搜到匹配「${userText}」的 GGUF 模型仓库。你可以换个关键词（例如直接说「Qwen4 GGUF」或「DeepSeek」），或者把具体的 作者/仓库名 发给我。`;
          content = (r.items && r.items.length ? `## 为你推荐的模型（${r.items.length} 个）\n\n` + hfToMarkdownList(r.items) : `未找到匹配「${userText}」的 GGUF 仓库，换个关键词再试试。`);
        }
      }
    } catch (err) {
      const message = (err && err.message) || String(err);
      data = { kind: 'tool-error', message };
      summary = message;
      content = `**工具执行未完成**\n\n${message}\n\n建议：\n1. 网络超时时，打开「设置 → 下载与网络」，点「保存并测试网络」，必要时填写代理地址；\n2. 镜像返回 429 限流时稍候 30 秒再点下方「重新检测」。`;
    }

    msg.toolPending = false;
    msg.toolData = data;
    msg.toolSummary = summary;
    msg.content = content;
    msg.ts = Date.now();
    if (!conv.title || conv.title === '新对话') {
      conv.title = `${toolKey === 'model-doctor' ? '模型体检' : '模型检索'} · ${core.makeTitle(userText)}`;
    }
    conv.updatedAt = Date.now();
    toolRunning = false;
    saveConversations();
    renderConversations();
    if (activeId === conv.id) {
      renderMessages();
      scrollMessagesToBottom();
    }
    renderAgentLists();
    renderAgentsView();
    updateComposer();
  }

  function buildToolResponseEl(msg, conv, idx) {
    const wrap = document.createElement('div');
    wrap.className = 'tool-response';
    const box = document.createElement('div');
    box.className = 'tool-card';
    wrap.append(box);

    if (msg.toolPending) {
      box.classList.add('is-pending');
      box.innerHTML = `<div class="tc-pending"><span class="typing"><i></i><i></i><i></i></span><div><b>正在执行本机工具…</b><p>模型医生直接读取模型文件头 / llama 运行日志；模型猎手直接连接 Hugging Face 检索与推荐。全程不需要对话模型在线。</p></div></div>`;
      return wrap;
    }

    const data = msg.toolData || {};
    if (msg.toolSummary) {
      const sum = document.createElement('div');
      sum.className = 'tc-summary';
      sum.textContent = msg.toolSummary;
      box.append(sum);
    }

    if (data.kind === 'diagnosis' && data.report) {
      box.append(buildDiagnosisCardEl(data.report));
    } else if (data.kind === 'health-scan' && data.scan) {
      const scan = data.scan;
      const list = document.createElement('div');
      list.className = 'scan-list';
      for (const it of (scan.items || []).slice(0, 30)) {
        const row = document.createElement('div');
        row.className = `scan-row is-${it.severity}`;
        const ico = document.createElement('span');
        ico.className = 'scan-ico';
        ico.textContent = it.severity === 'error' ? '✕' : it.severity === 'warning' ? '!' : '✓';
        const body = document.createElement('div');
        body.className = 'scan-body';
        const name = document.createElement('div');
        name.className = 'scan-name';
        name.textContent = it.fileName;
        const verdict = document.createElement('div');
        verdict.className = 'scan-verdict';
        verdict.textContent = `${it.verdict}${it.reasons && it.reasons[0] && it.severity !== 'ok' ? ' — ' + it.reasons[0] : ''}`;
        body.append(name, verdict);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-mini' + (it.severity === 'error' ? ' is-primary' : '');
        btn.dataset.diagAct = 'open-report';
        btn.dataset.targetModel = it.modelId;
        btn.textContent = it.severity === 'error' ? '看根因/换模型' : '完整报告';
        row.append(ico, body, btn);
        list.append(row);
      }
      box.append(list);
      if (!scan.items || !scan.items.length) {
        const btns = document.createElement('div');
        btns.className = 'dc-actions';
        const goOnline = document.createElement('button');
        goOnline.type = 'button';
        goOnline.className = 'btn is-primary';
        goOnline.dataset.hfAct = 'open-online-tab';
        goOnline.textContent = '去在线模型库下载';
        btns.append(goOnline);
        box.append(btns);
      }
    } else if (data.kind === 'hf-recommend') {
      if (data.items && data.items.length) {
        const grid = document.createElement('div');
        grid.className = 'tc-hf-list';
        for (const it of data.items) grid.append(buildHfRepoCard(it, { recommend: !!data.recommend && !!it.topPick }));
        box.append(grid);
      } else {
        const chips = document.createElement('div');
        chips.className = 'dc-actions';
        for (const q of ['Qwen4 GGUF', 'DeepSeek GGUF', 'Qwen3.5 GGUF']) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'btn btn-mini';
          b.dataset.toolAct = 'chat-query';
          b.dataset.query = q;
          b.textContent = `试试搜「${q}」`;
          chips.append(b);
        }
        box.append(chips);
      }
    } else if (data.kind === 'hf-repo') {
      const repoId = data.repo && data.repo.id ? data.repo.id : '';
      const mains = (data.groups || []).filter((g) => g.role === 'main').slice(0, 12);
      const boxList = document.createElement('div');
      boxList.className = 'tc-repo-quants';
      for (const g of mains) {
        const row = document.createElement('div');
        row.className = 'tc-quant-row';
        const left = document.createElement('div');
        left.className = 'tc-quant-info';
        const t = document.createElement('b');
        t.textContent = g.label || g.quant || 'GGUF';
        const s = document.createElement('span');
        s.textContent = `${fmtBytes(g.totalBytes)} · ${g.shardCount > 1 ? `${g.shardCount} 分片` : '单文件'}${g.fit ? ' · ' + g.fit.label : ''}`;
        left.append(t, s);
        const dl = document.createElement('button');
        dl.type = 'button';
        dl.className = 'btn btn-mini' + (g.isRecommended ? ' is-primary' : '');
        dl.dataset.hfAct = 'quick-dl';
        dl.dataset.repo = repoId;
        dl.dataset.gkey = g.key;
        dl.textContent = g.allDownloaded ? '已有文件 · 重新校验' : g.isRecommended ? '一键下载（推荐）' : '立即下载';
        row.append(left, dl);
        boxList.append(row);
      }
      box.append(boxList);
      const footBtns = document.createElement('div');
      footBtns.className = 'dc-actions';
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'btn btn-mini';
      more.dataset.hfAct = 'detail';
      more.dataset.repo = repoId;
      more.textContent = '完整量化与配件选择';
      footBtns.append(more);
      box.append(footBtns);
    } else if (data.kind === 'tool-error') {
      const errBox = document.createElement('div');
      errBox.className = 'tc-error-text';
      errBox.textContent = data.message || '执行失败';
      box.append(errBox);
      const btns = document.createElement('div');
      btns.className = 'dc-actions';
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'btn btn-mini is-primary';
      retry.dataset.diagAct = 'retry-tool-msg';
      retry.dataset.msgIdx = String(idx);
      retry.textContent = '重新检测';
      const net = document.createElement('button');
      net.type = 'button';
      net.className = 'btn btn-mini';
      net.dataset.hfAct = 'open-net-settings';
      net.textContent = '网络与代理设置';
      btns.append(retry, net);
      box.append(btns);
    }

    if (data.kind && data.kind !== 'tool-error') {
      const moreBar = document.createElement('div');
      moreBar.className = 'tc-more-bar';
      const det = document.createElement('details');
      det.className = 'tc-md-details';
      const sum = document.createElement('summary');
      sum.textContent = '查看 / 复制纯文字版结果';
      const md = document.createElement('div');
      md.className = 'msg-content tc-md-body';
      md.innerHTML = core.renderMarkdown(msg.content || '');
      det.append(sum, md);
      moreBar.append(det);
      box.append(moreBar);
    }

    return wrap;
  }

  // ------------------------------------------------------------------
  // 设置抽屉
  // ------------------------------------------------------------------

  function setSettingsSection(key) {
    const keys = ['service', 'inference', 'general', 'network', 'logs', 'about'];
    const next = keys.includes(key) ? key : 'service';
    setSection = next;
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
    if (next === 'logs' && els.logView) {
      requestAnimationFrame(() => {
        els.logView.scrollTop = els.logView.scrollHeight;
      });
    }
  }

  function openSettings(scrollToLogs = false) {
    if (document.body.dataset.drawer === 'open') {
      if (scrollToLogs) setSettingsSection('logs');
      return;
    }
    lastFocusBeforeDrawer = document.activeElement;
    closeModelMenu();
    closeAgentMenu();
    if (scrollToLogs) setSettingsSection('logs');
    else setSettingsSection(setSection || 'service');
    syncHfSettingsForm();
    document.body.dataset.drawer = 'open';
    els.settingsDrawer.classList.add('is-open');
    els.settingsDrawer.setAttribute('aria-hidden', 'false');
    els.btnCloseDrawer.focus();
    if (scrollToLogs) setTimeout(scrollLogsIntoView, 280);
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
    if (!els.logView) return;
    els.logView.scrollTop = els.logView.scrollHeight;
    const sec = els.logView.closest('.set-section');
    if (sec && sec.scrollIntoView) sec.scrollIntoView({ block: 'nearest' });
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

    // 模型目录（手动扫描结果 + 磁盘聚合分组）
    const m = info.models || { dir: '', exists: false, files: [], groups: [] };
    const prevLocalDir = applyInfo._lastModelsDir || '';
    if (prevLocalDir && m.dir && m.dir !== prevLocalDir) {
      // 模型目录变了：旧体检结果作废，避免用 A 目录的体检给 B 目录模型贴标签
      healthMap = {};
      lastHealthScan = null;
      autoHealthRan = false;
      if (currentView === 'models') setTimeout(() => runAutoHealthCheck({ silent: true }), 0);
    }
    applyInfo._lastModelsDir = m.dir || '';
    localGroups = Array.isArray(m.groups) ? m.groups : [];
    updateModelsDirUI(m);
    if (service.status !== 'running') applyOfflineModelFallback();
    const n = Array.isArray(m.groups) && m.groups.length ? m.groups.length : m.files.length;

    // HF 网络设置（避免覆盖正在编辑的字段）
    if (els.selectHfRoute && document.activeElement !== els.selectHfRoute) els.selectHfRoute.value = s.hfRoute || 'auto';
    if (els.inputHfMirror && document.activeElement !== els.inputHfMirror) els.inputHfMirror.value = s.hfCustomMirror || '';
    if (els.inputHfProxy && document.activeElement !== els.inputHfProxy) els.inputHfProxy.value = s.hfProxy || '';
    if (els.inputHfToken && document.activeElement !== els.inputHfToken) els.inputHfToken.value = s.hfToken || '';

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
    if (els.aboutVersion) els.aboutVersion.textContent = `v${info.appVersion}`;
    if (els.aboutVersion2) els.aboutVersion2.textContent = `v${info.appVersion}`;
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

    // 侧边栏收起 / 搜索
    els.btnSidebarToggle.addEventListener('click', () => setSidebarCollapsed(!sidebarCollapsed));
    if (els.btnSidebarCollapse) {
      els.btnSidebarCollapse.addEventListener('click', () => setSidebarCollapsed(!sidebarCollapsed));
    }
    els.convSearch.addEventListener('input', () => {
      convQuery = els.convSearch.value;
      renderConversations();
    });
    els.convSearch.addEventListener('keydown', (e) => {
      if (isImeComposing(e)) {
        if (e.key === 'Escape') e.stopPropagation();
        return;
      }
      if (e.key === 'Escape') {
        e.stopPropagation();
        els.convSearch.value = '';
        convQuery = '';
        renderConversations();
        els.convSearch.blur();
      }
    });
    els.btnConvSearchClear.addEventListener('click', () => {
      els.convSearch.value = '';
      convQuery = '';
      renderConversations();
      els.convSearch.focus();
    });

    // 设置弹窗
    els.btnSettings.addEventListener('click', () => openSettings());
    els.btnCloseDrawer.addEventListener('click', closeSettings);
    els.drawerScrim.addEventListener('click', closeSettings);

    document.addEventListener('keydown', (e) => {
      // 中文输入法组合态（含 229 键码）：所有全局快捷键与 Escape 一律放行给输入法
      if (isImeComposing(e)) {
        if (e.key === 'Escape') e.stopPropagation();
        return;
      }
      // 全局快捷键：Ctrl+B 收起侧边栏 / Ctrl+N 新对话 / Ctrl+, 设置 / Ctrl+K 搜索会话
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
        const key = e.key.toLowerCase();
        if (key === 'b') {
          e.preventDefault();
          setSidebarCollapsed(!sidebarCollapsed);
          return;
        }
        if (key === 'n') {
          e.preventDefault();
          if (currentView !== 'chat') switchView('chat');
          startNewChat();
          return;
        }
        if (key === ',') {
          e.preventDefault();
          openSettings();
          return;
        }
        if (key === 'k' && currentView === 'chat' && !sidebarCollapsed) {
          e.preventDefault();
          els.convSearch.focus();
          els.convSearch.select();
          return;
        }
      }
      if (e.key !== 'Escape') return;
      if (els.repoModal && !els.repoModal.hidden) {
        e.preventDefault();
        closeRepoModal();
        return;
      }
      if (els.diagModal && !els.diagModal.hidden) {
        e.preventDefault();
        closeDiagnosisModal();
        return;
      }
      if (!els.agentModal.hidden) {
        closeAgentModal();
        return;
      }
      if (agentMenuOpen) {
        closeAgentMenu();
        els.btnAgentChip.focus();
        return;
      }
      if (modelMenuOpen) {
        closeModelMenu();
        els.btnModelPicker.focus();
        return;
      }
      if (document.body.dataset.drawer === 'open') closeSettings();
    });

    // 设置分类导航
    if (els.setNav) {
      els.setNav.addEventListener('click', (e) => {
        const btn = e.target.closest('.set-nav-item');
        if (btn && btn.dataset.set) setSettingsSection(btn.dataset.set);
      });
    }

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
      else {
        closeAgentMenu();
        openModelMenu();
      }
    });
    els.modelMenu.addEventListener('click', (e) => {
      const item = e.target.closest('.m-item');
      if (item && item.dataset.model) {
        const mid = item.dataset.model;
        closeModelMenu();
        const h = healthMap[mid];
        if (h && h.severity === 'error') {
          openDiagnosisModal(h);
          toast(`「${mid}」体检未通过，先看一下原因与替代模型`, true);
          return;
        }
        setSelectedModel(mid);
        els.btnModelPicker.focus();
      }
    });

    // 智能体快速切换
    els.btnAgentChip.addEventListener('click', (e) => {
      e.stopPropagation();
      if (agentMenuOpen) closeAgentMenu();
      else openAgentMenu();
    });
    els.agentMenu.addEventListener('click', (e) => {
      const manage = e.target.closest('[data-manage-agents]');
      if (manage) {
        closeAgentMenu();
        switchView('agents');
        return;
      }
      const item = e.target.closest('.am-item');
      if (!item || !item.dataset.agent) return;
      const id = item.dataset.agent;
      if (id === chatAgent().id) {
        closeAgentMenu();
        els.input.focus();
        return;
      }
      switchAgentInPlace(id);
      els.input.focus();
    });
    document.addEventListener('click', (e) => {
      if (modelMenuOpen && !e.target.closest('#modelMenu') && !e.target.closest('#btnModelPicker')) closeModelMenu();
      if (agentMenuOpen && !e.target.closest('#agentMenu') && !e.target.closest('#btnAgentChip')) closeAgentMenu();
    });

    // 模型工作区（本地 + 在线）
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
        const health = healthMap[id];
        if (!health || health.severity !== 'error') switchView('chat');
        toast(`已选择模型 ${id}${service.status !== 'running' ? '（当前服务未启动，点「启动服务」后即可对话）' : ''}`);
      } else if (act === 'diag') {
        openDiagnosisForModel(id);
      } else if (act === 'find-alt') {
        switchView('models');
        setModelCenterTab('online');
        const stem = id.replace(/-PLE.*$/i, '').replace(/[-_]Q\d.*$/i, '');
        const q = stem || 'GGUF Q4_K_M';
        if (els.hfSearchInput) els.hfSearchInput.value = q;
        doHfSearch(q);
      }
    });
    if (els.healthBanner) {
      els.healthBanner.addEventListener('click', (e) => {
        const b = e.target.closest('[data-hb-act]');
        if (!b) return;
        if (b.dataset.hbAct === 'diag-first-error') openDiagnosisForModel(b.dataset.mid);
        else if (b.dataset.hbAct === 'rescan') runHealthScanAll();
      });
    }
    if (els.tabLocalModels) els.tabLocalModels.addEventListener('click', () => setModelCenterTab('local'));
    if (els.tabOnlineModels) els.tabOnlineModels.addEventListener('click', () => setModelCenterTab('online'));
    if (els.btnHealthScan) els.btnHealthScan.addEventListener('click', runHealthScanAll);
    if (els.btnEmptyGoOnline) {
      els.btnEmptyGoOnline.addEventListener('click', () => {
        setModelCenterTab('online');
        doHfSearch(els.hfSearchInput ? els.hfSearchInput.value : '');
      });
    }
    if (els.btnHfTestNet) els.btnHfTestNet.addEventListener('click', () => doHfNetworkTest(els.hfNetResult));
    if (els.btnOpenNetSettings) {
      els.btnOpenNetSettings.addEventListener('click', () => {
        openSettings(false);
        setSettingsSection('network');
      });
    }
    if (els.btnHfSearch) {
      els.btnHfSearch.addEventListener('click', () => {
        doHfSearch(els.hfSearchInput ? els.hfSearchInput.value : '', els.hfSortSelect ? els.hfSortSelect.value : 'downloads');
      });
    }
    if (els.hfSearchInput) {
      els.hfSearchInput.addEventListener('keydown', (e) => {
        if (isImeComposing(e)) {
          if (e.key === 'Escape') e.stopPropagation();
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          doHfSearch(els.hfSearchInput.value, els.hfSortSelect ? els.hfSortSelect.value : 'downloads');
        } else if (e.key === 'Escape') {
          e.stopPropagation();
          els.hfSearchInput.value = '';
          els.hfSearchInput.blur();
        }
      });
    }
    if (els.hfSortSelect) {
      els.hfSortSelect.addEventListener('change', () => {
        doHfSearch(els.hfSearchInput ? els.hfSearchInput.value : '', els.hfSortSelect.value);
      });
    }
    if (els.btnHfRecommend) {
      els.btnHfRecommend.addEventListener('click', () => doHfRecommend(els.hfRecommendInput ? els.hfRecommendInput.value : ''));
    }
    if (els.hfRecommendInput) {
      els.hfRecommendInput.addEventListener('keydown', (e) => {
        if (isImeComposing(e)) {
          if (e.key === 'Escape') e.stopPropagation();
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          doHfRecommend(els.hfRecommendInput.value);
        } else if (e.key === 'Escape') {
          e.stopPropagation();
          els.hfRecommendInput.blur();
        }
      });
    }
    for (const chip of document.querySelectorAll('.hf-quick-chip[data-hf-quick]')) {
      chip.addEventListener('click', () => {
        const raw = chip.dataset.hfQuick || '';
        const idx = raw.indexOf(':');
        const kind = idx >= 0 ? raw.slice(0, idx) : 'search';
        const val = idx >= 0 ? raw.slice(idx + 1) : raw;
        if (kind === 'recommend') {
          setModelCenterTab('online');
          doHfRecommend(val);
        } else {
          doHfSearch(val, els.hfSortSelect ? els.hfSortSelect.value : 'downloads');
        }
      });
    }

    // 设置：下载与网络
    if (els.btnHfNetSave) els.btnHfNetSave.addEventListener('click', () => saveHfSettingsAndTest());
    if (els.btnHfNetTest) {
      els.btnHfNetTest.addEventListener('click', async () => {
        // 测试前先保存当前表单，确保测的就是用户填的线路/代理
        await saveHfSettingsAndTest();
      });
    }

    // 仓库弹窗
    if (els.btnRepoCloseX) els.btnRepoCloseX.addEventListener('click', closeRepoModal);
    if (els.btnRepoCancel) els.btnRepoCancel.addEventListener('click', closeRepoModal);
    if (els.repoModalScrim) els.repoModalScrim.addEventListener('click', closeRepoModal);
    if (els.btnRepoDownload) els.btnRepoDownload.addEventListener('click', confirmRepoModalDownload);

    // 诊断弹窗
    if (els.btnDiagCloseX) els.btnDiagCloseX.addEventListener('click', closeDiagnosisModal);
    if (els.btnDiagClose) els.btnDiagClose.addEventListener('click', closeDiagnosisModal);
    if (els.diagModalScrim) els.diagModalScrim.addEventListener('click', closeDiagnosisModal);
    if (els.btnDiagCopy) {
      els.btnDiagCopy.addEventListener('click', async () => {
        if (currentDiagReport) {
          await copyText(diagnosisToMarkdown(currentDiagReport));
          toast('诊断报告已复制');
        }
      });
    }
    if (els.btnDiagOpenDir) els.btnDiagOpenDir.addEventListener('click', openModelsDirFlow);

    // 下载悬浮面板 & 标题栏小胶囊
    if (els.btnDlMini) {
      els.btnDlMini.addEventListener('click', () => {
        dlDockHidden = false;
        dlDockCollapsed = false;
        storageSet('llamaLauncher.dlDockHidden', '0');
        renderDlDock();
      });
    }
    if (els.btnDlDockToggle) {
      els.btnDlDockToggle.addEventListener('click', () => {
        dlDockCollapsed = !dlDockCollapsed;
        renderDlDock();
      });
    }
    if (els.btnDlDockHide) {
      els.btnDlDockHide.addEventListener('click', () => {
        dlDockHidden = true;
        storageSet('llamaLauncher.dlDockHidden', '1');
        renderDlDock();
      });
    }

    // 跨容器通用按钮事件委托（诊断按钮 / HF 按钮 / 下载按钮，重载页面从 localStorage 恢复也能点）
    document.addEventListener('click', async (e) => {
      const diagBtn = e.target.closest('[data-diag-act]');
      if (diagBtn && !diagBtn.disabled) {
        e.stopPropagation();
        handleDiagAction(diagBtn.dataset.diagAct, diagBtn);
        return;
      }
      const hfBtn = e.target.closest('[data-hf-act]');
      if (hfBtn && !hfBtn.disabled) {
        e.stopPropagation();
        await handleHfAction(hfBtn.dataset.hfAct, hfBtn);
        return;
      }
      const dlBtn = e.target.closest('[data-dl-act]');
      if (dlBtn && !dlBtn.disabled) {
        e.stopPropagation();
        await handleDlAction(dlBtn.dataset.dlAct, dlBtn);
        return;
      }
      const toolBtn = e.target.closest('[data-tool-act]');
      if (toolBtn && !toolBtn.disabled) {
        e.stopPropagation();
        if (toolBtn.dataset.toolAct === 'chat-query' && toolBtn.dataset.query) {
          sendMessage(toolBtn.dataset.query);
        }
      }
    });

    els.btnModelsPick.addEventListener('click', pickModelsDirFlow);
    els.btnModelsPickEmpty.addEventListener('click', pickModelsDirFlow);
    els.btnModelsOpen.addEventListener('click', openModelsDirFlow);
    els.btnModelsRefresh.addEventListener('click', async () => {
      await rescanModelFiles();
      if (modelCenterTab === 'online') {
        doHfNetworkTest();
        if (els.hfSearchInput && els.hfSearchInput.value.trim()) doHfSearch(els.hfSearchInput.value, els.hfSortSelect ? els.hfSortSelect.value : 'downloads');
        else doHfRecommend('最新开源大模型 GGUF');
      } else {
        await runAutoHealthCheck({ silent: true });
      }
      if (service.status === 'running') await refreshModels(true);
      toast('已刷新模型列表');
    });

    // 智能体工作区
    els.btnNewAgent.addEventListener('click', () => openAgentModal({ mode: 'create' }));
    els.btnNewAgent2.addEventListener('click', () => openAgentModal({ mode: 'create' }));
    if (els.agentSearch) {
      els.agentSearch.addEventListener('input', () => {
        agentQuery = els.agentSearch.value;
        renderAgentsView();
      });
    }
    if (els.agentFilter) {
      els.agentFilter.addEventListener('click', (e) => {
        const chip = e.target.closest('.filter-chip');
        if (!chip || !chip.dataset.filter) return;
        agentFilter = chip.dataset.filter;
        renderAgentsView();
      });
    }
    if (els.btnAgentFilterReset) {
      els.btnAgentFilterReset.addEventListener('click', () => {
        resetAgentsFilters();
      });
    }
    if (els.btnAgentsBackAll) {
      els.btnAgentsBackAll.addEventListener('click', () => {
        resetAgentsFilters();
      });
    }
    els.agentList.addEventListener('click', (e) => {
      // 左栏只放领域类目：点类目只过滤右侧网格，绝不跳去对话、绝不开新会话
      const item = e.target.closest('.agent-list-item[data-cat]');
      if (!item || !item.dataset.cat) return;
      setAgentCategory(item.dataset.cat);
    });
    els.agentsGrid.addEventListener('click', (e) => {
      const card = e.target.closest('.agent-card');
      if (!card || !card.dataset.id) return;
      const id = card.dataset.id;
      const btn = e.target.closest('[data-act]');
      if (btn) {
        e.stopPropagation();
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
        return;
      }
      // 点卡片正文（非按钮区域）→ 选中这张卡片，右侧/列表保持当前类目
      if (!e.target.closest('button, a, input, select, textarea')) {
        selectAgentCard(id);
      }
    });
    els.agentsGrid.addEventListener('dblclick', (e) => {
      if (e.target.closest('button, a')) return;
      const card = e.target.closest('.agent-card');
      if (card && card.dataset.id) startWithAgent(card.dataset.id);
    });
    els.agentsGrid.addEventListener('keydown', (e) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Enter' && e.target && e.target.classList.contains('agent-card')) {
        e.preventDefault();
        startWithAgent(e.target.dataset.id);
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
      if (isImeComposing(e)) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeAgentModal();
        return;
      }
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
    els.btnExportChat.addEventListener('click', exportActiveChat);
    els.btnClearChat.addEventListener('click', clearActiveChat);
    els.btnWebui.addEventListener('click', openWebui);
    els.btnWebui2.addEventListener('click', openWebui);

    // 附件
    if (els.btnAttach) els.btnAttach.addEventListener('click', pickAttachments);
    if (els.attachRow) {
      els.attachRow.addEventListener('click', (e) => {
        const x = e.target.closest('[data-remove]');
        if (!x) return;
        const idx = Number(x.dataset.remove);
        if (!Number.isInteger(idx) || idx < 0 || idx >= pendingAttachments.length) return;
        pendingAttachments.splice(idx, 1);
        renderAttachments();
      });
    }

    // 消息滚动 / 回到底部
    els.messages.addEventListener('scroll', updateScrollButton, { passive: true });
    if (els.btnScrollBottom) {
      els.btnScrollBottom.addEventListener('click', () => {
        els.messages.scrollTop = els.messages.scrollHeight;
        updateScrollButton();
        els.input.focus();
      });
    }
    els.bannerAction.addEventListener('click', async () => {
      const act = els.bannerAction.dataset.action;
      if (act === 'start') applyState(await api.start());
      else if (act === 'settings') openSettings();
      else if (act === 'diagnose-selected') {
        if (selectedModel) openDiagnosisForModel(selectedModel);
      } else if (act === 'models') {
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
      if (isImeComposing(e)) {
        if (e.key === 'Escape') e.stopPropagation();
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if (stream || toolRunning) return;
        const text = els.input.value;
        if (text.trim()) sendMessage(text);
      }
    });
    els.btnSend.addEventListener('click', () => {
      if (stream) {
        stopGeneration();
        return;
      }
      if (toolRunning) return;
      const text = els.input.value;
      if (text.trim()) sendMessage(text);
    });

    // 消息操作：复制代码块 / 诊断报错 / 复制整条回复 / 重新生成或重跑工具
    els.msgStream.addEventListener('click', async (e) => {
      const msgDiagBtn = e.target.closest('[data-msg-diag]');
      if (msgDiagBtn) {
        const mid = msgDiagBtn.dataset.msgDiag || selectedModel;
        if (mid) openDiagnosisForModel(mid, { modelStatus: 'failed' });
        else runHealthScanAll().then(() => {
          const firstErr = Object.values(healthMap).find((r) => r.severity === 'error');
          if (firstErr) openDiagnosisModal(firstErr);
          else toast('未找到本地模型文件，请先检查模型目录');
        });
        return;
      }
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
      const regenBtn = e.target.closest('[data-regen]');
      if (regenBtn) {
        const row = regenBtn.closest('.msg');
        const idx = row ? Number(row.dataset.idx) : -1;
        if (Number.isInteger(idx) && idx >= 0) regenerateMessage(idx);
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

    // 会话列表：选择 / 重命名 / 删除
    els.convList.addEventListener('click', (e) => {
      if (e.target.closest('.conv-rename-input')) return;
      const item = e.target.closest('.conv-item');
      if (!item) return;
      if (e.target.closest('.conv-del')) {
        deleteConversation(item.dataset.id);
        return;
      }
      if (e.target.closest('.conv-rename')) {
        startRenameConversation(item.dataset.id);
        return;
      }
      if (renamingConvId) cancelRenameConversation();
      selectConversation(item.dataset.id);
    });
    els.convList.addEventListener('dblclick', (e) => {
      const title = e.target.closest('[data-rename-trigger]');
      const item = e.target.closest('.conv-item');
      if (title && item && item.dataset.id) startRenameConversation(item.dataset.id);
    });
    els.convList.addEventListener('keydown', (e) => {
      if (e.target.classList && e.target.classList.contains('conv-rename-input')) {
        if (isImeComposing(e)) {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
          }
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          finishRenameConversation(e.target.value);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          cancelRenameConversation();
        }
        return;
      }
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const item = e.target.closest('.conv-item');
      if (item && e.target === item) {
        e.preventDefault();
        selectConversation(item.dataset.id);
      }
    });
    els.convList.addEventListener(
      'focusout',
      (e) => {
        if (e.target && e.target.classList && e.target.classList.contains('conv-rename-input')) {
          // 列表重绘移除已聚焦节点触发的 focusout 不算用户失焦，绝不提前提交或关闭
          if (renderingConvList || !e.target.isConnected) return;
          finishRenameConversation(e.target.value);
        }
      },
      true
    );

    // 设置：端口
    els.inputPort.addEventListener('input', () => {
      portDirty = true;
    });
    els.inputPort.addEventListener('keydown', (e) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        els.btnPortSave.click();
      } else if (e.key === 'Escape') {
        e.stopPropagation();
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
    const savedCat = storageGet(STORAGE_AGENT_CAT);
    if (savedCat && AgentCore.AGENT_CATEGORIES.some((c) => c.key === savedCat)) agentCategory = savedCat;
    loadConversations();
    selectedModel = storageGet(STORAGE_MODEL);

    // v3.1：恢复侧边栏状态与默认分区
    setSidebarCollapsed(storageGet(STORAGE_SIDEBAR) === 'collapsed', { silent: true });
    setSettingsSection('service');
    renderAttachments();
    initDownloadDock();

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

    // 后台静默探测显卡与本地模型文件健康（只读文件头几 KB + --list-devices，不启动模型）
    setTimeout(async () => {
      try {
        await ensureHardwareLoaded();
        await runAutoHealthCheck({ silent: true });
      } catch {
        /* 后台静默失败不打扰用户 */
      }
    }, 900);

    setInterval(tickUptime, 500);
    modelsTimer = setInterval(() => {
      if (service.status === 'running' && !document.hidden) refreshModels();
    }, 4000);
  }

  window.addEventListener('DOMContentLoaded', init);
})();