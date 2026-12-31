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
  const STORAGE_SIDEBAR_WIDTH = 'llamaLauncher.sidebarWidth.v1';
  const STORAGE_RDOCK_WIDTH = 'llamaLauncher.chatRightDockWidth.v1';
  const STORAGE_RDOCK_COLLAPSED = 'llamaLauncher.chatRightDockCollapsed.v1';
  const SIDEBAR_MIN_W = 200;
  const SIDEBAR_MAX_W = 420;
  const SIDEBAR_DEFAULT_W = 280;
  const RDOCK_MIN_W = 220;
  const RDOCK_MAX_W = 460;
  const RDOCK_DEFAULT_W = 272;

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
    btnSidebarExpand: $('btnSidebarExpand'),
    sidebar: $('sidebar'),
    sidebarResizer: $('sidebarResizer'),
    bodyLayout: document.querySelector('.b-body'),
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
    modelPickerSub: $('modelPickerSub'),
    modelMenu: $('modelMenu'),
    modelMenuList: $('modelMenuList'),
    visionHint: $('visionHint'),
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
    ctxMeter: $('ctxMeter'),
    ctxText: $('ctxText'),
    ctxFill: $('ctxFill'),
    ctxWarn: $('ctxWarn'),
    thinkingSwitch: $('thinkingSwitch'),
    thinkingSeg: $('thinkingSeg'),
    btnThinkingMore: $('btnThinkingMore'),
    thinkingMenu: $('thinkingMenu'),
    thinkingWarn: $('thinkingWarn'),
    btnOptimizeDraft: $('btnOptimizeDraft'),
    draftOptPopover: $('draftOptPopover'),
    draftOptMeta: $('draftOptMeta'),
    draftOptResult: $('draftOptResult'),
    btnDraftOptOnline: $('btnDraftOptOnline'),
    btnDraftOptApply: $('btnDraftOptApply'),
    btnDraftOptCopy: $('btnDraftOptCopy'),
    btnDraftOptClose: $('btnDraftOptClose'),
    btnRunParams: $('btnRunParams'),
    runParamsDrawer: $('runParamsDrawer'),
    runParamsScrim: $('runParamsScrim'),
    btnRpClose: $('btnRpClose'),
    btnRpCancel: $('btnRpCancel'),
    rpModelHint: $('rpModelHint'),
    rpPerfNote: $('rpPerfNote'),
    btnRpPresetFast: $('btnRpPresetFast'),
    btnRpPresetDeep: $('btnRpPresetDeep'),
    rpCtx: $('rpCtx'),
    btnRpCtxNative: $('btnRpCtxNative'),
    rpGpuLayers: $('rpGpuLayers'),
    rpParallelSlots: $('rpParallelSlots'),
    rpFlashAttn: $('rpFlashAttn'),
    rpKvCacheType: $('rpKvCacheType'),
    rpLoadMode: $('rpLoadMode'),
    rpThreads: $('rpThreads'),
    rpThreadsTip: $('rpThreadsTip'),
    rpTemp: $('rpTemp'),
    rpTempVal: $('rpTempVal'),
    rpTopP: $('rpTopP'),
    rpTopPVal: $('rpTopPVal'),
    rpTopK: $('rpTopK'),
    rpRepeatPenalty: $('rpRepeatPenalty'),
    rpRepeatPenaltyVal: $('rpRepeatPenaltyVal'),
    rpMaxTokens: $('rpMaxTokens'),
    rpThinkingLevel: $('rpThinkingLevel'),
    rpThinkingHint: $('rpThinkingHint'),
    rpStatusMsg: $('rpStatusMsg'),
    btnRpResetDefault: $('btnRpResetDefault'),
    btnRpSave: $('btnRpSave'),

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
    btnOpenSkills: $('btnOpenSkills'),
    agentsGrid: $('agentsGrid'),
    agentsEmpty: $('agentsEmpty'),
    btnAgentFilterReset: $('btnAgentFilterReset'),
    agentSearch: $('agentSearch'),
    agentFilter: $('agentFilter'),

    // v3.5：聊天技能库与导入弹窗
    skillModal: $('skillModal'),
    skillModalScrim: $('skillModalScrim'),
    btnSkillModalClose: $('btnSkillModalClose'),
    btnSkillModalDone: $('btnSkillModalDone'),
    skillSummary: $('skillSummary'),
    skillCats: $('skillCats'),
    skillList: $('skillList'),
    skillImportBox: $('skillImportBox'),
    skillImportUrl: $('skillImportUrl'),
    skillImportCategory: $('skillImportCategory'),
    skillImportText: $('skillImportText'),
    skillImportMsg: $('skillImportMsg'),
    btnSkillImport: $('btnSkillImport'),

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
    agentBuiltinHint: $('agentBuiltinHint'),
    btnAgentOptimizePrompt: $('btnAgentOptimizePrompt'),
    btnAgentOptOnline: $('btnAgentOptOnline'),
    agentOptPanel: $('agentOptPanel'),
    agentOptMeta: $('agentOptMeta'),
    agentOptResult: $('agentOptResult'),
    btnAgentOptApply: $('btnAgentOptApply'),
    btnAgentOptDiscard: $('btnAgentOptDiscard'),
    btnAgentResetBuiltin: $('btnAgentResetBuiltin'),
    inputAgentTopP: $('inputAgentTopP'),
    inputAgentTopK: $('inputAgentTopK'),
    inputAgentRepeatPenalty: $('inputAgentRepeatPenalty'),
    inputAgentMaxTokens: $('inputAgentMaxTokens'),
    inputAgentThinking: $('inputAgentThinking'),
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
    selectEngineSource: $('selectEngineSource'),
    inputEngineCustomSource: $('inputEngineCustomSource'),
    inputEngineCustomSource2: $('inputEngineCustomSource2'),
    inputEngineCustomSource3: $('inputEngineCustomSource3'),
    btnEngineSourceTest: $('btnEngineSourceTest'),
    engineSourceTestResult: $('engineSourceTestResult'),
    inputHfToken: $('inputHfToken'),
    btnHfNetSave: $('btnHfNetSave'),
    btnHfNetTest: $('btnHfNetTest'),
    hfNetResult: $('hfNetResult'),
    repoModal: $('repoModal'),
    repoModalDialog: $('repoModalDialog'),
    repoModalHead: $('repoModalHead'),
    repoModalResize: $('repoModalResize'),
    btnRepoMax: $('btnRepoMax'),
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
    // v4.7.0 P1-A：恢复入口与待处理操作面板
    rvEntry: $('rvEntry'),
    rvEntryCount: $('rvEntryCount'),
    rvEntrySub: $('rvEntrySub'),
    recoveryModal: $('recoveryModal'),
    recoveryModalScrim: $('recoveryModalScrim'),
    recoveryBody: $('recoveryBody'),
    recoveryFootNote: $('recoveryFootNote'),
    btnRecoveryCloseX: $('btnRecoveryCloseX'),
    btnRecoveryClose: $('btnRecoveryClose'),
    btnRecoveryRefresh: $('btnRecoveryRefresh'),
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
    chatRightDock: $('chatRightDock'),
    rdockResizer: $('rdockResizer'),
    btnRightDockCollapse: $('btnRightDockCollapse'),
    btnRightDockExpand: $('btnRightDockExpand'),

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
    inputGpuCustom: $('inputGpuCustom'),
    inputTopP: $('inputTopP'),
    inputTopK: $('inputTopK'),
    inputRepeatPenalty: $('inputRepeatPenalty'),
    inputMaxTokens: $('inputMaxTokens'),
    inputTemp: $('inputTemp'),
    tempVal: $('tempVal'),
    inputSystem: $('inputSystem'),
    toggleAutoStart: $('toggleAutoStart'),
    themeSeg: $('themeSeg'),

    logCount: $('logCount'),
    logView: $('logView'),
    btnClearLogs: $('btnClearLogs'),

    aboutApp: $('aboutApp'),
    aboutLlama: $('aboutLlama'),
    btnWebui2: $('btnWebui2'),
    aboutEngineUpdate: $('aboutEngineUpdate'),
    btnAboutEngineUpdate: $('btnAboutEngineUpdate'),

    // 引擎更新中心（v3.7）
    setNavEngine: $('setNavEngine'),
    engineNavDot: $('engineNavDot'),
    engineNetSummary: $('engineNetSummary'),
    btnEngineGoNet: $('btnEngineGoNet'),
    btnEngineCheck: $('btnEngineCheck'),
    engineCheckHint: $('engineCheckHint'),
    engineCurrentTag: $('engineCurrentTag'),
    engineSourceChip: $('engineSourceChip'),
    engineCurrentMeta: $('engineCurrentMeta'),
    engineDir: $('engineDir'),
    btnEngineOpenDir: $('btnEngineOpenDir'),
    btnEngineOpenBackups: $('btnEngineOpenBackups'),
    engineCustomTip: $('engineCustomTip'),
    engineUpdateCard: $('engineUpdateCard'),
    engineLatestTag: $('engineLatestTag'),
    engineBehindChip: $('engineBehindChip'),
    engineLatestMeta: $('engineLatestMeta'),
    engineNotesWrap: $('engineNotesWrap'),
    engineNotes: $('engineNotes'),
    btnEngineUpgrade: $('btnEngineUpgrade'),
    btnEngineCancel: $('btnEngineCancel'),
    engineUpgradeTip: $('engineUpgradeTip'),
    engineUpToDateCard: $('engineUpToDateCard'),
    engineUpToDateTitle: $('engineUpToDateTitle'),
    engineUpToDateMeta: $('engineUpToDateMeta'),
    engineProgressWrap: $('engineProgressWrap'),
    engineProgressLabel: $('engineProgressLabel'),
    engineProgressPct: $('engineProgressPct'),
    engineProgressFill: $('engineProgressFill'),
    engineProgressDetail: $('engineProgressDetail'),
    engineResult: $('engineResult'),
    btnEngineImportZip: $('btnEngineImportZip'),
    btnEngineCancelImport: $('btnEngineCancelImport'),
    engineImportName: $('engineImportName'),
    engineBackupCount: $('engineBackupCount'),
    engineBackupList: $('engineBackupList'),
    appUpdateStatus: $('appUpdateStatus'),
    btnAppUpdateCheck: $('btnAppUpdateCheck'),
    btnAppUpdateOpen: $('btnAppUpdateOpen'),
    appUpdateTip: $('appUpdateTip'),
    engineLastCheck: $('engineLastCheck'),

    // 白瓷书桌：全局搜索 / 对话便签 / 智能体详情 / 模型详情 / 设置备注
    globalSearchBtn: $('globalSearchBtn'),
    searchScrim: $('searchScrim'),
    searchPalette: $('searchPalette'),
    searchPaletteInput: $('searchPaletteInput'),
    searchPaletteResults: $('searchPaletteResults'),
    chatHeadKicker: $('chatHeadKicker'),
    chatHeadTitle: $('chatHeadTitle'),
    chatMain: document.querySelector('#viewChat .b-chatmain'),
    peekEmpty: $('peekEmpty'),
    peekLive: $('peekLive'),
    peekThink: $('peekThink'),
    peekAgentName: $('peekAgentName'),
    peekModelName: $('peekModelName'),
    peekCtx: $('peekCtx'),
    peekSpeed: $('peekSpeed'),
    peekCtxText: $('peekCtxText'),
    peekCtxFill: $('peekCtxFill'),
    peekVramText: $('peekVramText'),
    peekVramFill: $('peekVramFill'),
    peekNote: $('peekNote'),
    btnPeekModels: $('btnPeekModels'),
    btnPeekParams: $('btnPeekParams'),
    btnLibRunParams: $('btnLibRunParams'),
    agentPeek: $('agentPeek'),
    modelFilterBar: $('modelFilterBar'),
    modelFilterInput: $('modelFilterInput'),
    statGoOnline: $('statGoOnline'),
    modelPeekName: $('modelPeekName'),
    modelPeekSub: $('modelPeekSub'),
    modelPeekVram: $('modelPeekVram'),
    modelPeekVramFill: $('modelPeekVramFill'),
    modelPeekCtx: $('modelPeekCtx'),
    modelPeekLoaded: $('modelPeekLoaded'),
    viewSettings: $('viewSettings'),
    setNotes: $('setNotes'),
    noteNetSource: $('noteNetSource'),
    noteNetRoute: $('noteNetRoute'),
    noteNetProxy: $('noteNetProxy'),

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
  let installedSkills = [];
  let skillModalOpen = false;
  let skillModalCat = 'all';
  let skillImporting = false;
  let skillPromptPreviewId = '';
  let pendingRemoveSkillId = '';
  let agentOverrides = {};
  let agentOptSeq = 0;
  let agentOptPreviewText = '';
  let agentOptBaseText = '';
  let agentResetTimer = 0;
  let draftOptSeq = 0;
  let draftOptPreviewText = '';
  let runParamsDraft = null;
  let runParamsContextModelId = '';
  const RUN_PARAMS_SERVER_KEYS = ['ctxSize', 'parallelSlots', 'gpuLayers', 'flashAttn', 'kvCacheType', 'loadMode', 'threads', 'threadsBatch', 'batchSize', 'ubatchSize', 'reasoningPreserve'];
  let activeAgentId = 'general';
  let agentCategory = 'all';
  let selectedCardAgentId = '';
  let pendingDeleteAgent = '';
  let pendingDeleteTimer = 0;
  let currentView = 'chat';
  let selectedModel = '';
  let stream = null; // { convId, msg, controller, meter, startedAt, appendPrefixTokens }
  // v3.6：质量中性性能优化——模型加载后一次性长 prefill 预热（不污染对话与 KV 缓存）
  const warmedModels = new Set();
  const warmupInFlight = new Map(); // modelId -> Promise<{ ok: boolean }>
  const modelLoadTrackers = new Map(); // modelId -> token（避免重复后台等待）
  let streamWaitTicker = 0;
  // v3.2 T1-3：上下文上限缓存（服务就绪 / 模型切换 / 保存运行参数后刷新）与草稿 debounce 定时器
  let ctxLimitInfo = null; // { key, limit, nativeCtx, source, modelId, at }
  let ctxLimitSeq = 0;
  let ctxMeterTimer = 0;
  const ctxMsgTokenCache = new WeakMap();
  let streamRenderQueued = false;
  let streamRenderTimer = 0;
  let lastStreamRenderAt = 0;
  let shownPort = 9931;
  let portDirty = false;
  let modelMenuOpen = false;
  let lastFocusBeforeDrawer = null;
  let lastStatus = '';
  let logTotal = 0;
  let toastTimer = 0;
  let modelsTimer = null;
  let fastPollTimer = null;
  // v3.2 T1-1：新会话尚未落盘时的思考档位草稿（空串=尚未覆盖，沿用智能体/全局默认；创建会话时写入 conv.thinkingLevel）
  let draftThinkingLevel = '';
  let thinkingMenuOpen = false;
  let thinkingMenuLevel = 'auto';
  let thinkingLongPressTimer = 0;
  let suppressThinkingClick = false;
  let thinkingMenuReturnFocus = null;

  // v3.1：布局 / 搜索 / 菜单 / 附件
  let sidebarCollapsed = false;
  let convQuery = '';
  let renamingConvId = '';
  let renameAutoSelect = false;
  let renderingConvList = false;
  let agentQuery = '';
  let agentFilter = 'all';
  let agentMenuOpen = false;
  let agentMenuQuery = '';
  let agentMenuExpandedCache = null;
  let pendingAttachments = [];
  const imageDataUrlCache = new Map(); // imageId -> data URL（历史图片按需从主进程读回）
  let setSection = 'service';
  let toolRunning = false;
  let localGroups = [];
  let healthMap = {};
  let lastHealthScan = null;
  let healthScanBusy = false;
  let autoHealthRan = false;
  let hardwareInfo = null;
  let modelCenterTab = 'local';
  let modelFilter = 'all';
  let modelQuery = '';
  let searchPaletteItems = [];
  let searchPaletteIndex = 0;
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
  const REPO_MODAL_GEO_KEY = 'llamaLauncher.modalSize.repoModal';
  const REPO_MODAL_MIN_W = 640;
  const REPO_MODAL_MIN_H = 420;
  const REPO_MODAL_VIEWPORT_MARGIN = 24;
  const REPO_MODAL_MAX_GAP = 48;
  let repoModalGeo = null;
  let repoModalDrag = null;
  let repoModalClampTimer = 0;
  let repoModalSaveTimer = 0;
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
    // v3.6.3：较长提示（如 mlock 回退建议、混合选择被拒原因）多停留一会儿，避免读不完
    const len = String(message).length;
    const dur = len > 48 ? Math.min(7000, 2600 + (len - 48) * 60) : 2600;
    toastTimer = setTimeout(() => els.toast.classList.remove('is-show'), dur);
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
    // 收起后把不可见的资料架移出 Tab 顺序与无障碍树，并显示顶栏「展开侧栏」入口
    if (sidebarCollapsed) {
      els.sidebar.setAttribute('inert', '');
      els.sidebar.setAttribute('aria-hidden', 'true');
    } else {
      els.sidebar.removeAttribute('inert');
      els.sidebar.removeAttribute('aria-hidden');
    }
    els.btnSidebarToggle.setAttribute('aria-expanded', sidebarCollapsed ? 'false' : 'true');
    els.btnSidebarToggle.title = sidebarCollapsed ? '展开侧边栏 (Ctrl+B)' : '收起侧边栏 (Ctrl+B)';
    if (els.btnSidebarExpand) {
      els.btnSidebarExpand.setAttribute('aria-expanded', sidebarCollapsed ? 'false' : 'true');
      els.btnSidebarExpand.setAttribute('aria-label', sidebarCollapsed ? '展开侧栏' : '收起侧栏');
      els.btnSidebarExpand.title = sidebarCollapsed ? '展开侧栏 (Ctrl+B)' : '收起侧栏 (Ctrl+B)';
    }
    if (els.btnSidebarCollapse) els.btnSidebarCollapse.textContent = sidebarCollapsed ? '展开' : '收起';
    if (sidebarCollapsed && els.btnSidebarExpand && els.sidebar.contains(document.activeElement)) {
      try {
        els.btnSidebarExpand.focus({ preventScroll: true });
      } catch {
        /* 忽略 */
      }
    }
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
  // v4.3：左侧栏拖拽调宽 / 右侧会话工具栏收起与拖拽调宽
  // ------------------------------------------------------------------

  let sidebarCustomWidth = 0;
  let rightDockWidth = RDOCK_DEFAULT_W;
  let rightDockCollapsed = false;
  let colResizeCleanup = null;

  function sidebarWidthBounds() {
    const vw = window.innerWidth || 1440;
    return { min: SIDEBAR_MIN_W, max: Math.max(SIDEBAR_MIN_W + 40, Math.min(SIDEBAR_MAX_W, Math.round(vw * 0.36))) };
  }

  function currentSidebarWidth() {
    const rect = els.sidebar ? els.sidebar.getBoundingClientRect() : null;
    return Math.round((rect && rect.width) || sidebarCustomWidth || SIDEBAR_DEFAULT_W);
  }

  function applySidebarWidth(width, opts = {}) {
    const b = sidebarWidthBounds();
    const w = Math.min(b.max, Math.max(b.min, Math.round(Number(width) || SIDEBAR_DEFAULT_W)));
    sidebarCustomWidth = w;
    try {
      document.documentElement.style.setProperty('--sidebar-w', `${w}px`);
    } catch {}
    if (els.sidebarResizer) {
      els.sidebarResizer.setAttribute('aria-valuemin', String(b.min));
      els.sidebarResizer.setAttribute('aria-valuemax', String(b.max));
      els.sidebarResizer.setAttribute('aria-valuenow', String(w));
      els.sidebarResizer.title = `当前 ${w}px · 拖动调宽 · 双击复位`;
    }
    if (opts.persist) {
      try {
        localStorage.setItem(STORAGE_SIDEBAR_WIDTH, String(w));
      } catch {}
    }
    return w;
  }

  function resetSidebarWidth() {
    sidebarCustomWidth = 0;
    try {
      document.documentElement.style.removeProperty('--sidebar-w');
      localStorage.removeItem(STORAGE_SIDEBAR_WIDTH);
    } catch {}
    const actual = currentSidebarWidth();
    const b = sidebarWidthBounds();
    if (els.sidebarResizer) {
      els.sidebarResizer.setAttribute('aria-valuemin', String(b.min));
      els.sidebarResizer.setAttribute('aria-valuemax', String(b.max));
      els.sidebarResizer.setAttribute('aria-valuenow', String(actual));
      els.sidebarResizer.title = `当前 ${actual}px · 拖动调宽 · 双击复位`;
    }
  }

  function rdockBounds() {
    const vw = window.innerWidth || 1440;
    return { min: RDOCK_MIN_W, max: Math.max(RDOCK_MIN_W + 60, Math.min(RDOCK_MAX_W, Math.round(vw * 0.4))) };
  }

  function applyRightDockWidth(width, opts = {}) {
    const b = rdockBounds();
    const w = Math.min(b.max, Math.max(b.min, Math.round(Number(width) || RDOCK_DEFAULT_W)));
    rightDockWidth = w;
    if (opts.writeVar !== false) {
      try {
        els.viewChat.style.setProperty('--chat-rdock-w', `${w}px`);
      } catch {}
    }
    if (els.rdockResizer) {
      els.rdockResizer.setAttribute('aria-valuemin', String(b.min));
      els.rdockResizer.setAttribute('aria-valuemax', String(b.max));
      els.rdockResizer.setAttribute('aria-valuenow', String(w));
      els.rdockResizer.title = `当前 ${w}px · 拖动调宽 · 双击复位`;
    }
    if (opts.persist) {
      try {
        localStorage.setItem(STORAGE_RDOCK_WIDTH, String(w));
      } catch {}
    }
    return w;
  }

  function resetRightDockWidth() {
    applyRightDockWidth(RDOCK_DEFAULT_W, { persist: true });
  }

  function setRightDockCollapsed(collapsed, opts = {}) {
    rightDockCollapsed = !!collapsed;
    if (!els.viewChat) return;
    els.viewChat.classList.toggle('is-rdock-collapsed', rightDockCollapsed);
    if (els.chatRightDock) {
      try {
        els.chatRightDock.inert = rightDockCollapsed;
      } catch {}
      if (rightDockCollapsed) els.chatRightDock.setAttribute('aria-hidden', 'true');
      else els.chatRightDock.removeAttribute('aria-hidden');
    }
    if (els.btnRightDockCollapse) {
      els.btnRightDockCollapse.setAttribute('aria-expanded', rightDockCollapsed ? 'false' : 'true');
    }
    if (els.btnRightDockExpand) {
      els.btnRightDockExpand.hidden = !rightDockCollapsed;
      els.btnRightDockExpand.setAttribute('aria-expanded', rightDockCollapsed ? 'false' : 'true');
    }
    if (opts.persist !== false) {
      try {
        localStorage.setItem(STORAGE_RDOCK_COLLAPSED, rightDockCollapsed ? '1' : '0');
      } catch {}
    }
    if (!opts.silent) {
      if (rightDockCollapsed && els.btnRightDockExpand) {
        try {
          els.btnRightDockExpand.focus({ preventScroll: true });
        } catch {}
      } else if (!rightDockCollapsed && els.btnRightDockCollapse) {
        try {
          els.btnRightDockCollapse.focus({ preventScroll: true });
        } catch {}
      }
    }
  }

  function bindColumnResizer(handle, opts) {
    if (!handle) return;
    const persistKey = opts.persistKey;
    let dragging = false;
    let pointerId = null;
    let startX = 0;
    let startW = 0;
    const onMove = (e) => {
      if (!dragging) return;
      if (pointerId != null && e.pointerId !== pointerId) return;
      const delta = (e.clientX - startX) * (opts.sign || 1);
      opts.apply(startW + delta, { persist: false });
    };
    const finish = (e) => {
      if (!dragging) return;
      dragging = false;
      try {
        if (handle.hasPointerCapture && pointerId != null && handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      } catch {}
      pointerId = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      if (opts.container) opts.container.classList.remove('is-col-resizing', 'is-rdock-resizing');
      if (persistKey) {
        try {
          localStorage.setItem(persistKey, String(opts.getWidth()));
        } catch {}
      }
      if (colResizeCleanup === finish) colResizeCleanup = null;
    };
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || dragging) return;
      if (opts.isDisabled && opts.isDisabled()) return;
      e.preventDefault();
      dragging = true;
      pointerId = e.pointerId;
      startX = e.clientX;
      startW = opts.getWidth();
      colResizeCleanup = finish;
      try {
        handle.setPointerCapture(e.pointerId);
      } catch {}
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
      if (opts.container) opts.container.classList.add(opts.activeClass || 'is-col-resizing');
    });
    handle.addEventListener('dblclick', (e) => {
      e.preventDefault();
      opts.reset();
    });
    handle.addEventListener('keydown', (e) => {
      if (opts.isDisabled && opts.isDisabled()) return;
      const step = e.shiftKey ? 40 : 16;
      const sign = opts.sign || 1;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        const dir = e.key === 'ArrowRight' ? 1 : -1;
        opts.apply(opts.getWidth() + dir * step * sign, { persist: true });
      } else if (e.key === 'Home') {
        e.preventDefault();
        opts.reset();
      } else if (e.key === 'End') {
        e.preventDefault();
        const b = opts.bounds();
        opts.apply(b.max, { persist: true });
      }
    });
  }

  function initResizableSidebars() {
    // 左侧栏宽度恢复
    const savedSidebarW = Number(storageGet(STORAGE_SIDEBAR_WIDTH));
    if (Number.isFinite(savedSidebarW) && savedSidebarW >= SIDEBAR_MIN_W) applySidebarWidth(savedSidebarW, { persist: false });
    else resetSidebarWidth();
    bindColumnResizer(els.sidebarResizer, {
      sign: 1,
      container: els.bodyLayout,
      activeClass: 'is-col-resizing',
      persistKey: STORAGE_SIDEBAR_WIDTH,
      isDisabled: () => sidebarCollapsed,
      getWidth: () => (sidebarCustomWidth || currentSidebarWidth()),
      bounds: sidebarWidthBounds,
      apply: (w, o) => applySidebarWidth(w, o),
      reset: () => resetSidebarWidth()
    });

    // 右侧工具栏宽度与收起状态恢复
    const savedRdockW = Number(storageGet(STORAGE_RDOCK_WIDTH));
    if (Number.isFinite(savedRdockW) && savedRdockW >= RDOCK_MIN_W) applyRightDockWidth(savedRdockW, { persist: false });
    else applyRightDockWidth(RDOCK_DEFAULT_W, { writeVar: false });
    setRightDockCollapsed(storageGet(STORAGE_RDOCK_COLLAPSED) === '1', { persist: false, silent: true });
    bindColumnResizer(els.rdockResizer, {
      sign: -1,
      container: els.viewChat,
      activeClass: 'is-rdock-resizing',
      persistKey: STORAGE_RDOCK_WIDTH,
      isDisabled: () => rightDockCollapsed,
      getWidth: () => rightDockWidth,
      bounds: rdockBounds,
      apply: (w, o) => applyRightDockWidth(w, o),
      reset: () => resetRightDockWidth()
    });
    if (els.btnRightDockCollapse) els.btnRightDockCollapse.addEventListener('click', () => setRightDockCollapsed(true));
    if (els.btnRightDockExpand) els.btnRightDockExpand.addEventListener('click', () => setRightDockCollapsed(false));
    window.addEventListener('resize', () => {
      if (sidebarCustomWidth) applySidebarWidth(sidebarCustomWidth, { persist: false });
      if (els.viewChat && els.viewChat.style.getPropertyValue('--chat-rdock-w')) applyRightDockWidth(rightDockWidth, { persist: false });
    });
  }

  // ------------------------------------------------------------------
  // 视图切换
  // ------------------------------------------------------------------

  const VIEWS = ['chat', 'models', 'agents', 'settings'];

  function switchView(view) {
    if (!VIEWS.includes(view)) view = 'chat';
    const changed = view !== currentView;
    if (view !== 'settings' && document.body.dataset.drawer === 'open') {
      document.body.dataset.drawer = 'closed';
      if (els.settingsDrawer) {
        els.settingsDrawer.classList.remove('is-open');
        els.settingsDrawer.setAttribute('aria-hidden', 'true');
      }
    }
    currentView = view;
    document.body.dataset.view = view;

    const tabs = [
      [els.navChat, 'chat'],
      [els.navModels, 'models'],
      [els.navAgents, 'agents'],
      [els.btnSettings, 'settings']
    ];
    for (const [tab, name] of tabs) {
      if (!tab) continue;
      const on = name === view;
      tab.classList.toggle('is-on', on);
      tab.classList.toggle('is-active', on);
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
      if (on) tab.setAttribute('aria-current', 'page');
      else tab.removeAttribute('aria-current');
    }
    els.viewChat.hidden = view !== 'chat';
    els.viewModels.hidden = view !== 'models';
    els.viewAgents.hidden = view !== 'agents';
    if (els.viewSettings) els.viewSettings.hidden = view !== 'settings';
    const pages = [
      [els.viewChat, 'chat'],
      [els.viewModels, 'models'],
      [els.viewAgents, 'agents'],
      [els.viewSettings, 'settings']
    ];
    for (const [pageEl, name] of pages) {
      if (pageEl) pageEl.classList.toggle('is-on', name === view);
    }
    // 白瓷书桌：左侧资料架在所有页面都保留会话列表，不再切换成模型 / 类目侧栏
    els.sideChat.hidden = false;
    els.sbSearch.hidden = false;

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
    } else if (view === 'settings') {
      setSettingsSection(setSection || 'service');
      syncHfSettingsForm();
      renderSettingsNotes();
    } else if (view === 'chat') {
      renderAgentChrome();
      updateComposer();
      renderChatPeek();
    }
  }

  // ------------------------------------------------------------------
  // 智能体：数据与解析
  // ------------------------------------------------------------------

  function allAgents() {
    return AgentCore.applyAgentOverrides(AgentCore.BUILTIN_AGENTS, customAgents, agentOverrides);
  }

  /** v3.5：聊天框下方「技能」菜单可见的全部选项 = 原有智能体/工具 + 已安装聊天技能库 */
  function allChatSkills() {
    return allAgents().concat(installedSkills);
  }

  function agentById(id) {
    return allChatSkills().find((a) => a.id === id) || AgentCore.defaultAgent();
  }

  async function loadInstalledSkills() {
    if (!api.skills || typeof api.skills.list !== 'function') {
      installedSkills = [];
      return;
    }
    try {
      const r = await api.skills.list();
      installedSkills = AgentCore.normalizeSkillAgents(r && r.ok ? r.skills : []);
    } catch (err) {
      console.warn('读取聊天技能库失败', err);
      installedSkills = [];
    }
    if (activeAgentId && activeAgentId.startsWith('sk_')) {
      const still = installedSkills.some((s) => s.id === activeAgentId);
      if (!still) {
        activeAgentId = 'general';
        storageSet(STORAGE_AGENT, activeAgentId);
      }
    }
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
    loadAgentOverrides();
  }

  function loadAgentOverrides() {
    try {
      const raw = JSON.parse(localStorage.getItem('llamaLauncher.agentOverrides.v1') || '{}');
      agentOverrides = AgentCore.normalizeAgentOverrides(raw);
    } catch {
      agentOverrides = {};
    }
  }

  function saveAgentOverrides() {
    try {
      localStorage.setItem('llamaLauncher.agentOverrides.v1', JSON.stringify(agentOverrides || {}));
    } catch (err) {
      console.warn('保存内置智能体调优失败', err);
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

  function resetComposerForConvSwitch() {
    closeDraftOptPopover();
    clearAttachments();
    if (els.input) {
      els.input.value = '';
      autoGrowTextarea();
    }
  }

  function selectConversation(id) {
    if (stream || toolRunning) {
      toast(stream ? '正在生成回复，请先停止生成再切换会话' : '正在执行工具，请稍候再切换会话');
      return;
    }
    if (id === activeId) return;
    resetComposerForConvSwitch();
    activeId = id;
    draftThinkingLevel = '';
    closeThinkingMenu();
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
        const changedModel = selectedModel !== conv.modelId;
        selectedModel = conv.modelId;
        storageSet(STORAGE_MODEL, selectedModel);
        renderModelUI();
        if (changedModel) {
          ctxLimitSeq += 1;
          ctxLimitInfo = null;
          if (service.status === 'running') refreshContextLimit(true);
        }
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
    if (stream || toolRunning) {
      toast(stream ? '正在生成回复，请先停止生成' : '正在执行工具，请稍候再删除会话');
      return;
    }
    const wasActive = activeId === id;
    conversations = conversations.filter((c) => c.id !== id);
    if (wasActive) {
      resetComposerForConvSwitch();
      activeId = '';
      draftThinkingLevel = '';
      closeThinkingMenu();
    }
    saveConversations();
    renderConversations();
    renderMessages();
    renderAgentChrome();
    updateComposer();
    toast('已删除会话');
    scheduleMediaCleanup(2000);
  }

  function startNewChat() {
    if (stream || toolRunning) {
      toast(stream ? '正在生成回复，请先停止生成' : '正在执行工具，请稍候再新建对话');
      return;
    }
    renamingConvId = '';
    resetComposerForConvSwitch();
    activeId = '';
    draftThinkingLevel = '';
    closeThinkingMenu();
    renderConversations();
    renderMessages();
    renderAgentChrome();
    updateComposer();
    els.input.focus();
  }

  function clearActiveChat() {
    if (stream || toolRunning) {
      toast(stream ? '正在生成回复，请先停止生成' : '正在执行工具，请稍候再清空会话');
      return;
    }
    const conv = activeConv();
    if (!conv || !conv.messages.length) {
      toast('当前没有可清空的对话');
      return;
    }
    conversations = conversations.filter((c) => c.id !== conv.id);
    resetComposerForConvSwitch();
    activeId = '';
    draftThinkingLevel = '';
    closeThinkingMenu();
    saveConversations();
    renderConversations();
    renderMessages();
    renderAgentChrome();
    updateComposer();
    toast('已清空当前对话');
    scheduleMediaCleanup(2000);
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
    const toolNote = toolMode ? '（内置工具，无需对话模型）' : '';
    els.btnAgentChip.title = `当前技能：${agent.name}${toolNote} — 点击切换（切换不会离开当前会话）`;
    els.btnAgentChip.setAttribute('aria-label', `当前技能：${agent.name}${toolNote}`);
    if (els.btnModelPicker) els.btnModelPicker.hidden = toolMode;
    if (els.modelMenu && toolMode) closeModelMenu();
    els.emptyGlyph.innerHTML = AgentCore.iconSvg(agent.icon, 27);
    els.emptyTitle.textContent = welcomeTitle(agent);
    renderSuggestions(agent);
    updateGenParams();
    updateBanner();
    if (agentMenuOpen) renderAgentMenu();
  }

  function buildAgentMenuItem(agent, current) {
    const isCurrent = agent.id === current.id;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'am-item' + (isCurrent ? ' is-current' : '');
    btn.dataset.agent = agent.id;
    if (agent.isSkill) btn.dataset.skill = '1';
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', isCurrent ? 'true' : 'false');
    const toolAgent = isToolAgent(agent);
    const kindLabel = toolAgent ? '内置工具，直接执行，无需对话模型' : agent.isSkill ? `已安装聊天技能，使用当前模型回答${agent.source && agent.source.author ? `（来源 ${agent.source.author}）` : ''}` : '对话技能，使用当前模型回答';
    btn.setAttribute('aria-label', `${agent.name} — ${kindLabel}${isCurrent ? '（当前）' : ''}`);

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
    if (toolAgent) {
      const badge = document.createElement('span');
      badge.className = 'am-badge is-tool';
      badge.textContent = '工具';
      badge.title = '内置工具：直接执行，不调用对话模型';
      btn.append(badge);
    } else if (agent.isSkill) {
      const badge = document.createElement('span');
      badge.className = 'am-badge is-skill';
      badge.textContent = agent.imported ? '导入' : '技能';
      badge.title = agent.source && agent.source.repo ? `${agent.source.repo}${agent.source.path ? ' · ' + agent.source.path : ''}` : '已安装的聊天技能';
      btn.append(badge);
    }
    if (isCurrent) {
      const cur = document.createElement('span');
      cur.className = 'am-cur';
      cur.textContent = '当前';
      btn.append(cur);
    }
    return btn;
  }

  const AGENT_MENU_EXPANDED_KEY = 'llamaLauncher.agentMenuExpanded.v1';

  function getAgentMenuExpanded() {
    if (agentMenuExpandedCache) return agentMenuExpandedCache;
    try {
      const raw = JSON.parse(localStorage.getItem(AGENT_MENU_EXPANDED_KEY) || '[]');
      agentMenuExpandedCache = new Set(Array.isArray(raw) ? raw.filter((x) => typeof x === 'string') : []);
    } catch {
      agentMenuExpandedCache = new Set();
    }
    return agentMenuExpandedCache;
  }

  function saveAgentMenuExpanded() {
    try {
      localStorage.setItem(AGENT_MENU_EXPANDED_KEY, JSON.stringify([...getAgentMenuExpanded()]));
    } catch {}
  }

  function skillMatchesQuery(agent, q) {
    if (!q) return true;
    const parts = [agent.name, agent.desc, skillCategoryLabel(agent.category)];
    if (Array.isArray(agent.keywords)) parts.push(...agent.keywords);
    return parts.some((p) => String(p || '').toLowerCase().includes(q));
  }

  function buildAgentMenuGroup(key, title, list, current, opts = {}) {
    const q = agentMenuQuery.trim().toLowerCase();
    const visible = q ? list.filter((a) => skillMatchesQuery(a, q)) : list;
    if (!visible.length) return null;
    const expandedSet = getAgentMenuExpanded();
    const open = q ? true : expandedSet.has(key);
    const g = document.createElement('div');
    g.className = 'am-group' + (open ? ' is-open' : ' is-collapsed');
    g.dataset.group = key;
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'am-group-title am-group-toggle';
    toggle.dataset.toggleGroup = key;
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    toggle.title = open ? `收起「${title}」` : `展开「${title}」`;
    const arrow = document.createElement('span');
    arrow.className = 'am-group-arrow';
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = '▸';
    const label = document.createElement('span');
    label.className = 'am-group-label';
    label.textContent = title;
    toggle.append(arrow, label);
    if (opts.currentInside && !q) {
      const cur = document.createElement('span');
      cur.className = 'am-group-current';
      cur.textContent = '当前';
      toggle.append(cur);
    }
    const count = document.createElement('span');
    count.className = 'am-group-count';
    count.textContent = q ? `${visible.length}/${list.length}` : String(list.length);
    toggle.append(count);
    const body = document.createElement('div');
    body.className = 'am-group-body';
    body.hidden = !open;
    for (const agent of visible) body.append(buildAgentMenuItem(agent, current));
    g.append(toggle, body);
    return g;
  }

  function renderAgentMenu() {
    const focusSnap = captureOverlayFocus(els.agentMenu);
    els.agentMenu.textContent = '';
    const current = chatAgent();
    const frag = document.createDocumentFragment();
    const all = allChatSkills();
    const builtins = all.filter((a) => !a.isSkill);
    // v4.3：顶部搜索（名称 / 描述 / 触发关键词）；分类默认收起，展开状态本地记忆
    const searchWrap = document.createElement('div');
    searchWrap.className = 'am-search';
    const searchIco = document.createElement('span');
    searchIco.className = 'am-search-ico';
    searchIco.setAttribute('aria-hidden', 'true');
    searchIco.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>';
    const searchInput = document.createElement('input');
    searchInput.type = 'search';
    searchInput.className = 'am-search-input';
    searchInput.dataset.agentMenuSearch = '1';
    searchInput.placeholder = '搜索技能名称或关键词…';
    searchInput.setAttribute('aria-label', '搜索技能');
    searchInput.autocomplete = 'off';
    searchInput.spellcheck = false;
    searchInput.value = agentMenuQuery;
    searchWrap.append(searchIco, searchInput);
    frag.append(searchWrap);

    // 通用助手置顶，减少日常切换成本
    const general = builtins.find((a) => a.id === 'general');
    if (general) {
      const g = buildAgentMenuGroup('common', '常用', [general], current, { currentInside: current.id === general.id });
      if (g) frag.append(g);
    }
    const order = AgentCore.SKILL_CATEGORIES.filter((c) => c.key !== 'all');
    let matchedGroups = general && (!agentMenuQuery.trim() || skillMatchesQuery(general, agentMenuQuery.trim().toLowerCase())) ? 1 : 0;
    for (const cat of order) {
      const list = all.filter((a) => a.category === cat.key && !(general && a.id === general.id));
      if (!list.length) continue;
      const g = buildAgentMenuGroup(cat.key, cat.label, list, current, { currentInside: list.some((a) => a.id === current.id) });
      if (!g) continue;
      matchedGroups += 1;
      frag.append(g);
    }
    if (!matchedGroups) {
      const empty = document.createElement('div');
      empty.className = 'am-empty';
      empty.textContent = '没有找到匹配的技能，换个关键词试试。';
      frag.append(empty);
    }
    const sep = document.createElement('div');
    sep.className = 'am-sep';
    frag.append(sep);
    const library = document.createElement('button');
    library.type = 'button';
    library.className = 'am-manage am-skill-library';
    library.dataset.openSkills = '1';
    library.textContent = `技能库与导入（已安装 ${installedSkills.length} 个聊天技能）…`;
    frag.append(library);
    const manage = document.createElement('button');
    manage.type = 'button';
    manage.className = 'am-manage';
    manage.dataset.manageAgents = '1';
    manage.textContent = '管理全部智能体（新建 / 编辑 / 删除）…';
    frag.append(manage);
    els.agentMenu.append(frag);
    // 打开状态下重绘（分组展开/收起、技能列表刷新）后把焦点还到原控件（分组标题 / 搜索框 / 菜单项）
    if (agentMenuOpen) {
      restoreOverlayFocus(els.agentMenu, focusSnap, () => els.agentMenu.querySelector('[data-agent-menu-search]'));
    }
  }

  function openAgentMenu() {
    closeModelMenu();
    agentMenuOpen = true;
    agentMenuQuery = '';
    document.body.dataset.agentMenu = 'open';
    els.agentMenu.hidden = false;
    els.btnAgentChip.setAttribute('aria-expanded', 'true');
    renderAgentMenu();
    els.agentMenu.style.left = '';
    // 键盘可达性：打开即聚焦菜单内搜索框，Tab 只在菜单内循环
    const search = els.agentMenu.querySelector('[data-agent-menu-search]');
    if (search) {
      try {
        search.focus({ preventScroll: true });
      } catch {
        /* 忽略 */
      }
    }
  }

  function closeAgentMenu() {
    if (!agentMenuOpen) return;
    const hadFocus = els.agentMenu.contains(document.activeElement);
    agentMenuOpen = false;
    delete document.body.dataset.agentMenu;
    els.agentMenu.hidden = true;
    els.btnAgentChip.setAttribute('aria-expanded', 'false');
    if (hadFocus) {
      try {
        els.btnAgentChip.focus({ preventScroll: true });
      } catch {
        /* 忽略 */
      }
    }
  }

  function isToolAgent(agent) {
    return !!(agent && Array.isArray(agent.tools) && agent.tools.length > 0);
  }

  // ------------------------------------------------------------------
  // v3.5：聊天技能库 / 导入弹窗
  // ------------------------------------------------------------------

  function skillCategoryLabel(key) {
    const c = AgentCore.getSkillCategory(key);
    return c && c.label ? c.label : key;
  }

  function ensureSkillImportCategories() {
    if (!els.skillImportCategory || els.skillImportCategory.options.length) return;
    for (const cat of AgentCore.SKILL_CATEGORIES) {
      if (cat.key === 'all') continue;
      const opt = document.createElement('option');
      opt.value = cat.key;
      opt.textContent = cat.label;
      els.skillImportCategory.append(opt);
    }
    els.skillImportCategory.value = 'dev';
  }

  function renderSkillModal() {
    if (!els.skillModal) return;
    ensureSkillImportCategories();
    const total = installedSkills.length;
    const imported = installedSkills.filter((s) => s.imported).length;
    const bundled = total - imported;
    if (els.skillSummary) {
      els.skillSummary.textContent = `已安装 ${total} 个聊天技能：内置精选 ${bundled} 个（Anthropic / obra / Vercel / Matt Pocock 等公开仓库）+ 你导入的 ${imported} 个。选中下方任一技能后，在底部智能体入口即可直接使用。`;
    }
    if (els.skillCats) {
      els.skillCats.textContent = '';
      const cats = AgentCore.SKILL_CATEGORIES;
      if (!cats.some((c) => c.key === skillModalCat)) skillModalCat = 'all';
      for (const cat of cats) {
        const n = cat.key === 'all' ? total : installedSkills.filter((s) => s.category === cat.key).length;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'skill-cat' + (skillModalCat === cat.key ? ' is-active' : '');
        btn.dataset.skillCat = cat.key;
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-selected', skillModalCat === cat.key ? 'true' : 'false');
        btn.title = cat.desc || cat.label;
        const ico = document.createElement('span');
        ico.className = 'skill-cat-ico';
        ico.innerHTML = AgentCore.iconSvg(cat.icon, 14);
        const label = document.createElement('span');
        label.textContent = cat.label;
        const count = document.createElement('span');
        count.className = 'skill-cat-count mono';
        count.textContent = String(n);
        btn.append(ico, label, count);
        els.skillCats.append(btn);
      }
    }
    if (!els.skillList) return;
    els.skillList.textContent = '';
    const frag = document.createDocumentFragment();
    const groups = AgentCore.SKILL_CATEGORIES.filter((c) => c.key !== 'all');
    for (const cat of groups) {
      if (skillModalCat !== 'all' && skillModalCat !== cat.key) continue;
      const list = installedSkills.filter((s) => s.category === cat.key);
      if (!list.length) continue;
      const head = document.createElement('div');
      head.className = 'skill-group-head';
      head.innerHTML = '';
      const htitle = document.createElement('span');
      htitle.className = 'skill-group-title';
      htitle.textContent = cat.label;
      const hcount = document.createElement('span');
      hcount.className = 'skill-group-count mono';
      hcount.textContent = `${list.length} 项`;
      head.append(htitle, hcount);
      frag.append(head);
      for (const s of list) frag.append(buildSkillCard(s));
    }
    if (!frag.childNodes.length) {
      const empty = document.createElement('div');
      empty.className = 'skill-empty';
      empty.textContent = '这个分类下还没有技能，可以在下方导入一个 SKILL.md。';
      frag.append(empty);
    }
    els.skillList.append(frag);
    if (els.skillImportCategory && !els.skillImportCategory.dataset.touched) els.skillImportCategory.value = skillModalCat === 'all' ? 'dev' : skillModalCat;
  }

  function buildSkillCard(s) {
    const card = document.createElement('article');
    card.className = 'skill-card';
    card.dataset.skillId = s.id;
    const top = document.createElement('div');
    top.className = 'skill-card-top';
    const ico = document.createElement('span');
    ico.className = 'skill-card-ico';
    ico.innerHTML = AgentCore.iconSvg(s.icon, 18);
    const text = document.createElement('div');
    text.className = 'skill-card-text';
    const titleRow = document.createElement('div');
    titleRow.className = 'skill-card-title-row';
    const name = document.createElement('span');
    name.className = 'skill-card-name';
    name.textContent = s.name;
    const badge = document.createElement('span');
    badge.className = 'skill-card-badge' + (s.imported ? ' is-imported' : '');
    badge.textContent = s.imported ? '导入' : '内置';
    const cat = document.createElement('span');
    cat.className = 'skill-card-cat';
    cat.textContent = skillCategoryLabel(s.category);
    titleRow.append(name, badge, cat);
    const desc = document.createElement('p');
    desc.className = 'skill-card-desc';
    desc.textContent = s.desc || '';
    const meta = document.createElement('div');
    meta.className = 'skill-card-meta';
    const srcText = s.source && (s.source.repo || s.source.author)
      ? `${s.source.author || ''}${s.source.repo ? (s.source.author ? ' · ' : '') + s.source.repo : ''}${s.source.license ? ' · ' + s.source.license : ''}`
      : s.imported ? '用户导入的 SKILL.md' : '内置聊天技能';
    const src = document.createElement('span');
    src.className = 'skill-card-src';
    src.textContent = srcText;
    meta.append(src);
    text.append(titleRow, desc, meta);

    const actions = document.createElement('div');
    actions.className = 'skill-card-actions';
    const previewBtn = document.createElement('button');
    previewBtn.type = 'button';
    previewBtn.className = 'btn btn-mini';
    previewBtn.dataset.skillPreview = s.id;
    previewBtn.textContent = skillPromptPreviewId === s.id ? '收起说明' : '查看指令';
    actions.append(previewBtn);
    if (s.source && s.source.url) {
      const srcBtn = document.createElement('button');
      srcBtn.type = 'button';
      srcBtn.className = 'btn btn-mini';
      srcBtn.dataset.skillSource = s.source.url;
      srcBtn.textContent = '来源';
      srcBtn.title = s.source.url;
      actions.append(srcBtn);
    }
    if (s.imported) {
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'btn btn-mini is-danger';
      rm.dataset.skillRemove = s.id;
      rm.textContent = pendingRemoveSkillId === s.id ? '再点一次移除' : '移除';
      actions.append(rm);
    }
    top.append(ico, text, actions);
    card.append(top);
    if (skillPromptPreviewId === s.id) {
      const pre = document.createElement('div');
      pre.className = 'skill-prompt-preview';
      const h = document.createElement('div');
      h.className = 'skill-prompt-head';
      h.textContent = `实际注入聊天的指令（${Math.round(s.prompt.length / 100) / 10}k 字）`;
      const body = document.createElement('div');
      body.className = 'skill-prompt-body';
      body.textContent = s.prompt;
      const foot = document.createElement('div');
      foot.className = 'skill-prompt-foot';
      foot.textContent = s.source && s.source.url ? `原始来源：${s.source.url}` : '来源：手动粘贴的 SKILL.md';
      pre.append(h, body, foot);
      card.append(pre);
    }
    return card;
  }

  let skillModalLastFocus = null;

  function openSkillModal() {
    if (!els.skillModal) return;
    closeAgentMenu();
    closeModelMenu();
    if (els.skillModal.hidden) {
      const prevFocus = document.activeElement;
      skillModalLastFocus = prevFocus && prevFocus !== document.body ? prevFocus : null;
    }
    skillModalOpen = true;
    pendingRemoveSkillId = '';
    if (els.skillImportMsg) els.skillImportMsg.textContent = '';
    els.skillModal.hidden = false;
    renderSkillModal();
    const active = els.skillCats && els.skillCats.querySelector('.skill-cat.is-active');
    if (active) active.focus();
  }

  function closeSkillModal() {
    if (!els.skillModal || !skillModalOpen) return;
    skillModalOpen = false;
    els.skillModal.hidden = true;
    pendingRemoveSkillId = '';
    const back = skillModalLastFocus;
    skillModalLastFocus = null;
    if (back && document.contains(back) && !back.closest('[hidden]') && typeof back.focus === 'function') {
      try {
        back.focus();
      } catch {
        /* 忽略 */
      }
    }
  }

  function openSkillPreview(id) {
    if (!els.skillModal || !installedSkills.some((s) => s.id === id)) return;
    skillModalCat = 'all';
    skillPromptPreviewId = id;
    openSkillModal();
    requestAnimationFrame(() => {
      const card = els.skillList && els.skillList.querySelector(`.skill-card[data-skill-id="${CSS.escape(id)}"]`);
      if (!card) return;
      card.scrollIntoView({ block: 'center', behavior: 'smooth' });
      card.classList.add('is-flash');
      setTimeout(() => card.classList.remove('is-flash'), 1400);
    });
  }

  async function refreshSkillsFromStore() {
    const prev = activeAgentId;
    await loadInstalledSkills();
    const ids = new Set(installedSkills.map((s) => s.id));
    let convChanged = false;
    for (const c of conversations) {
      if (c && c.agentId && c.agentId.startsWith('sk_') && !ids.has(c.agentId)) {
        c.agentId = 'general';
        convChanged = true;
      }
    }
    if (convChanged) saveConversations();
    if (prev.startsWith('sk_') && !ids.has(prev)) {
      activeAgentId = 'general';
      storageSet(STORAGE_AGENT, activeAgentId);
    }
    renderAgentChrome();
    renderConversations();
    renderMessages();
    updateComposer();
  }

  async function importSkillFromModal() {
    if (skillImporting) return;
    const url = (els.skillImportUrl && els.skillImportUrl.value || '').trim();
    const text = (els.skillImportText && els.skillImportText.value || '').trim();
    const category = (els.skillImportCategory && els.skillImportCategory.value) || 'dev';
    if (!url && !text) {
      if (els.skillImportMsg) els.skillImportMsg.textContent = '请填写 SKILL.md 链接，或粘贴 SKILL.md 内容。';
      return;
    }
    if (!api.skills || typeof api.skills.importUrl !== 'function') {
      if (els.skillImportMsg) els.skillImportMsg.textContent = '当前版本不支持导入技能。';
      return;
    }
    skillImporting = true;
    if (els.btnSkillImport) {
      els.btnSkillImport.disabled = true;
      els.btnSkillImport.textContent = '导入中…';
    }
    if (els.skillImportMsg) {
      els.skillImportMsg.className = 'skill-import-msg';
      els.skillImportMsg.textContent = '正在读取并安装技能…';
    }
    try {
      let r;
      if (text) r = await api.skills.importText({ text, category, sourceUrl: url });
      else r = await api.skills.importUrl({ url, category });
      if (!r || !r.ok) {
        if (els.skillImportMsg) {
          els.skillImportMsg.className = 'skill-import-msg is-error';
          els.skillImportMsg.textContent = (r && r.error) || '导入失败';
        }
        return;
      }
      const installed = r.skill || {};
      if (els.skillImportMsg) {
        els.skillImportMsg.className = 'skill-import-msg is-ok';
        els.skillImportMsg.textContent = `已安装「${installed.name || '技能'}」到「${skillCategoryLabel(installed.category || category)}」`;
      }
      if (els.skillImportUrl) els.skillImportUrl.value = '';
      if (els.skillImportText) els.skillImportText.value = '';
      await refreshSkillsFromStore();
      renderSkillModal();
      toast(`已安装聊天技能「${installed.name || '技能'}」，可在底部智能体入口或「智能体」页中使用`);
    } catch (err) {
      if (els.skillImportMsg) {
        els.skillImportMsg.className = 'skill-import-msg is-error';
        els.skillImportMsg.textContent = `导入失败：${(err && err.message) || err}`;
      }
    } finally {
      skillImporting = false;
      if (els.btnSkillImport) {
        els.btnSkillImport.disabled = false;
        els.btnSkillImport.textContent = '导入并安装';
      }
    }
  }

  async function removeImportedSkill(id) {
    if (!api.skills || typeof api.skills.remove !== 'function') return;
    if (pendingRemoveSkillId !== id) {
      pendingRemoveSkillId = id;
      renderSkillModal();
      return;
    }
    pendingRemoveSkillId = '';
    try {
      const r = await api.skills.remove(id);
      if (!r || !r.ok) {
        toast((r && r.error) || '移除失败', true);
        renderSkillModal();
        return;
      }
      await refreshSkillsFromStore();
      renderSkillModal();
      toast('已移除导入技能');
    } catch (err) {
      toast(`移除失败：${(err && err.message) || err}`, true);
      renderSkillModal();
    }
  }

  function bindSkillEvents() {
    if (!els.skillModal) return;
    if (els.btnOpenSkills) els.btnOpenSkills.addEventListener('click', openSkillModal);
    if (els.btnSkillModalClose) els.btnSkillModalClose.addEventListener('click', closeSkillModal);
    if (els.btnSkillModalDone) els.btnSkillModalDone.addEventListener('click', closeSkillModal);
    if (els.skillModalScrim) els.skillModalScrim.addEventListener('click', closeSkillModal);
    if (els.skillCats) {
      els.skillCats.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-skill-cat]');
        if (!btn) return;
        skillModalCat = btn.dataset.skillCat || 'all';
        skillPromptPreviewId = '';
        pendingRemoveSkillId = '';
        renderSkillModal();
      });
    }
    if (els.skillList) {
      els.skillList.addEventListener('click', (e) => {
        const pv = e.target.closest('[data-skill-preview]');
        if (pv) {
          const id = pv.dataset.skillPreview;
          skillPromptPreviewId = skillPromptPreviewId === id ? '' : id;
          renderSkillModal();
          return;
        }
        const src = e.target.closest('[data-skill-source]');
        if (src) {
          if (api.openExternal) api.openExternal(src.dataset.skillSource);
          return;
        }
        const rm = e.target.closest('[data-skill-remove]');
        if (rm) removeImportedSkill(rm.dataset.skillRemove);
      });
    }
    if (els.skillImportCategory) {
      els.skillImportCategory.addEventListener('change', () => {
        els.skillImportCategory.dataset.touched = '1';
      });
    }
    if (els.btnSkillImport) els.btnSkillImport.addEventListener('click', importSkillFromModal);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && skillModalOpen) {
        e.preventDefault();
        e.stopPropagation();
        closeSkillModal();
      }
    }, true);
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
      chip.classList.toggle('is-on', on);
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
      renderAgentPeek(null);
      return;
    }
    const primaryAgentId = selectedCardAgentId || (list[0] && list[0].id) || '';

    const frag = document.createDocumentFragment();
    for (const agent of list) {
      const isCurrentChat = agent.id === chatAgent().id;
      const isSelected = agent.id === primaryAgentId;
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
      if (agent.builtin && AgentCore.isAgentOverridden(agent, agentOverrides)) {
        const tuned = document.createElement('span');
        tuned.className = 'ac-badge badge-tuned';
        tuned.textContent = '已调优';
        badges.append(tuned);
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
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'btn btn-mini';
        editBtn.dataset.act = 'edit';
        editBtn.title = '调整提示词、温度与采样参数（不改动出厂默认模板）';
        editBtn.textContent = '调优';
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'btn btn-mini';
        copyBtn.dataset.act = 'copy';
        copyBtn.title = '复制一份提示词，改成你自己的智能体';
        copyBtn.textContent = '复制为我的';
        actions.append(editBtn, copyBtn);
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
    const selected = list.find((a) => a.id === primaryAgentId) || list[0] || null;
    renderAgentPeek(selected);
    bindAgentPeekEvents();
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
    if (els.input) {
      els.input.value = '';
      autoGrowTextarea();
    }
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

  /**
   * v4.3：发送前检查聊天文本是否命中全局技能关键词。
   * 仅当当前为「通用助手」（general）或使用 /技能名、@技能名 显式指令时切换；
   * 自动切换当前会话的 agentId，保留历史消息，并提示用户已自动加载。
   */
  function autoLoadSkillForText(text) {
    const current = chatAgent();
    const match = AgentCore.detectSkillTrigger(text, installedSkills, current.id);
    if (!match || !match.skill) return null;
    if (match.skill.id === current.id) return match;
    const agent = agentById(match.skill.id);
    activeAgentId = agent.id;
    storageSet(STORAGE_AGENT, activeAgentId);
    const conv = activeConv();
    if (conv) {
      conv.agentId = agent.id;
      saveConversations();
    }
    renderConversations();
    renderAgentChrome();
    renderAgentLists();
    renderAgentsView();
    updateComposer();
    toast(`已根据关键词「${match.keyword}」自动加载技能「${agent.name}」`);
    return match;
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
    renderMessages();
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

  function resetAgentOptPanel() {
    agentOptSeq += 1;
    agentOptPreviewText = '';
    agentOptBaseText = '';
    if (els.agentOptPanel) els.agentOptPanel.hidden = true;
    if (els.agentOptResult) els.agentOptResult.textContent = '';
    if (els.agentOptMeta) els.agentOptMeta.textContent = '';
    if (els.btnAgentOptOnline) {
      els.btnAgentOptOnline.textContent = '深度润色';
      els.btnAgentOptOnline.disabled = !(service && service.status === 'running');
    }
  }

  function openAgentModal(opts = {}) {
    if (stream || toolRunning) {
      toast(stream ? '正在生成回复，请先停止生成再编辑智能体' : '正在执行工具，请稍候再编辑智能体');
      return;
    }
    closeModelMenu();
    closeAgentMenu();
    const mode = opts.mode || 'create';
    const isEdit = mode === 'edit';
    const source = isEdit ? opts.agent : opts.source || null;
    const sourceIsBuiltin = !!(source && source.builtin);
    const settings = (info && info.settings) || {};
    const globalTemp = typeof settings.temperature === 'number' ? settings.temperature : 0.8;

    agentModalState.mode = mode;
    agentModalState.editingId = isEdit ? opts.agent.id : '';
    agentModalState.lastFocus = document.activeElement;

    els.agentModalTitle.textContent = isEdit
      ? (sourceIsBuiltin ? '调优内置智能体' : '编辑智能体')
      : mode === 'copy'
        ? '复制为我的智能体'
        : '新建智能体';
    els.btnAgentSave.textContent = isEdit && sourceIsBuiltin ? '保存调优' : '保存智能体';
    if (source) {
      els.inputAgentName.value = isEdit ? source.name : clampChars(`${source.name} 副本`, 24);
      els.inputAgentDesc.value = clampChars(source.desc || '', 80);
      els.inputAgentPrompt.value = source.prompt || '';
      const t = source.temperature == null ? globalTemp : source.temperature;
      els.inputAgentTemp.value = String(t);
      els.inputAgentSuggest.value = (source.suggestions || []).join('\n');
      els.inputAgentCategory.value = AgentCore.normalizeCategory(source.category, 'study');
      els.inputAgentTopP.value = source.topP != null ? String(source.topP) : '';
      els.inputAgentTopK.value = source.topK != null ? String(source.topK) : '';
      els.inputAgentRepeatPenalty.value = source.repeatPenalty != null ? String(source.repeatPenalty) : '';
      els.inputAgentMaxTokens.value = source.maxTokens != null ? String(source.maxTokens) : '';
      els.inputAgentThinking.value = source.thinkingLevel || '';
      agentModalState.selectedIcon = AgentCore.ICON_KEYS.includes(source.icon) ? source.icon : 'spark';
    } else {
      els.inputAgentName.value = '';
      els.inputAgentDesc.value = '';
      els.inputAgentPrompt.value = '';
      els.inputAgentTemp.value = '0.7';
      els.inputAgentSuggest.value = '';
      els.inputAgentCategory.value = agentCategory !== 'all' ? agentCategory : 'study';
      els.inputAgentTopP.value = '';
      els.inputAgentTopK.value = '';
      els.inputAgentRepeatPenalty.value = '';
      els.inputAgentMaxTokens.value = '';
      els.inputAgentThinking.value = '';
      agentModalState.selectedIcon = 'spark';
    }
    if (els.inputAgentCategory) els.inputAgentCategory.disabled = isEdit && sourceIsBuiltin;
    if (els.agentBuiltinHint) {
      if (isEdit && sourceIsBuiltin) {
        const isTool = isToolAgent(source);
        els.agentBuiltinHint.textContent = isTool
          ? `这是对内置智能体「${source.name}」的个人调优，不会修改默认模板；工具型助手的检测/检索逻辑由本机工具直接执行，修改其提示词主要影响对话解释配合${source.tools && source.tools.includes('prompt-studio') ? '，以及点击「让模型直接生成」时本地模型的直出正文表现' : ''}。类目与工具属性已锁定。`
          : `这是对内置智能体「${source.name}」的个人调优，不会修改默认模板；只保存在你自己的浏览器配置里，随时可点左下角「恢复内置默认」一键还原。`;
        els.agentBuiltinHint.hidden = false;
      } else {
        els.agentBuiltinHint.hidden = true;
      }
    }
    if (els.btnAgentResetBuiltin) {
      clearTimeout(agentResetTimer);
      els.btnAgentResetBuiltin.textContent = '恢复内置默认';
      els.btnAgentResetBuiltin.dataset.confirm = '0';
      els.btnAgentResetBuiltin.hidden = !(isEdit && sourceIsBuiltin && AgentCore.isAgentOverridden(source, agentOverrides));
    }
    if (els.btnAgentOptOnline) {
      els.btnAgentOptOnline.disabled = service.status !== 'running';
      els.btnAgentOptOnline.title = service.status === 'running' ? '调用本地运行中的模型深度润色' : '本地服务未启动，启动服务后可用（可先点左侧离线优化）';
    }
    resetAgentOptPanel();
    els.agentTempVal.textContent = Number(els.inputAgentTemp.value).toFixed(2);
    clearFormError();
    renderIconRow();

    els.agentModal.hidden = false;
    els.agentModal.setAttribute('aria-hidden', 'false');
    els.inputAgentName.focus();
  }

  function closeAgentModal() {
    resetAgentOptPanel();
    clearTimeout(agentResetTimer);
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

  function scrollAgentOptPanelIntoView() {
    if (!els.agentOptPanel || els.agentOptPanel.hidden) return;
    requestAnimationFrame(() => {
      try {
        if (!els.agentOptPanel.hidden) els.agentOptPanel.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      } catch { /* 忽略 */ }
    });
  }

  function showAgentOptPreview(text, meta, baseText) {
    agentOptPreviewText = String(text || '');
    agentOptBaseText = String(baseText || '');
    els.agentOptResult.textContent = agentOptPreviewText;
    els.agentOptMeta.textContent = meta || '';
    els.agentOptPanel.hidden = false;
    scrollAgentOptPanelIntoView();
  }

  /** 调用本地运行中的模型做提示词深度润色（兼容非流式 JSON 与 SSE；400 模板参数自动降级） */
  async function requestOnlinePromptRewrite(metaPrompt, signal) {
    if (service.status !== 'running' || !service.url) {
      throw new Error('本地服务未启动，请先启动服务后再使用 AI 深度润色');
    }
    const modelId = selectedModel || (models && models[0] && models[0].id) || '';
    const baseBody = {
      messages: [{ role: 'user', content: metaPrompt }],
      temperature: 0.3,
      top_p: 0.9,
      max_tokens: 2048,
      stream: false,
      cache_prompt: true
    };
    if (modelId) baseBody.model = modelId;
    const url = `${String(service.url).replace(/\/+$/, '')}/v1/chat/completions`;
    const timeoutCtrl = new AbortController();
    const timer = setTimeout(() => timeoutCtrl.abort(), 90000);
    const onOuterAbort = () => timeoutCtrl.abort();
    if (signal) signal.addEventListener('abort', onOuterAbort, { once: true });
    const doFetch = (extra) => fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...baseBody, ...extra }),
      signal: timeoutCtrl.signal
    });
    try {
      let res = await doFetch({ chat_template_kwargs: { enable_thinking: false } });
      if (res.status === 400) {
        const errTxt = await res.text().catch(() => '');
        if (/chat_template_kwargs|reasoning|template/i.test(errTxt)) {
          res = await doFetch({});
        } else {
          throw new Error(`模型服务返回 400：${errTxt.slice(0, 200)}`);
        }
      }
      if (!res.ok) {
        const t = await res.text().catch(() => '');
        throw new Error(`模型服务返回 ${res.status}：${t.slice(0, 200)}`);
      }
      const rawText = await res.text();
      try {
        const data = JSON.parse(rawText);
        if (data && data.error) throw new Error(data.error.message || String(data.error));
        const c0 = data && Array.isArray(data.choices) ? data.choices[0] : null;
        const content = (c0 && c0.message && typeof c0.message.content === 'string' && c0.message.content)
          || (c0 && typeof c0.text === 'string' && c0.text)
          || (typeof data.content === 'string' && data.content)
          || '';
        if (content) return content.trim();
      } catch (e) {
        if (e instanceof SyntaxError) {
          /* 非 JSON，按 SSE 文本解析兜底 */
        } else {
          throw e;
        }
      }
      let sseOut = '';
      for (const line of rawText.split(/\r?\n/)) {
        const t = line.trim();
        if (!t.startsWith('data:')) continue;
        const payload = t.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const obj = JSON.parse(payload);
          const d = obj.choices && obj.choices[0] && obj.choices[0].delta;
          if (d && typeof d.content === 'string') sseOut += d.content;
        } catch {
          /* 忽略不完整片段 */
        }
      }
      if (sseOut.trim()) return sseOut.trim();
      throw new Error('模型没有返回可用的润色文本');
    } catch (err) {
      if (err && err.name === 'AbortError') throw new Error('润色请求超时或被取消');
      throw err;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onOuterAbort);
    }
  }

  function polishDraftOffline(raw) {
    const text = String(raw == null ? '' : raw).replace(/\r\n/g, '\n').trim();
    const lines = text.split('\n').map((x) => x.trim()).filter(Boolean);
    if (!lines.length) return '';
    if (lines.length > 1) return lines.join('\n');
    const cleaned = lines[0]
      .replace(/\s+/g, ' ')
      .replace(/^(那个|就是|呃|嗯|我想让你|我想请|麻烦你?|请帮我|帮我)[，,、\s]*/g, '')
      .trim();
    const task = cleaned || lines[0];
    return [
      '任务目标：' + task,
      '',
      '输出要求：',
      '1. 先给结论，再补必要细节；',
      '2. 信息不足时先列出需要我补充的 1–3 个关键问题；',
      '3. 回答直接可执行，不写空话套话。'
    ].join('\n');
  }

  function buildDraftOptimizeMetaPrompt(draft) {
    return [
      '你是一位严谨的中文任务整理助手。请把用户在输入框里随手写的一段话，整理成一段清晰、具体、可直接交给 AI 执行的任务说明。',
      '硬性规则：',
      '1. 完整保留原话的核心意图与所有关键词，不要改变用户想做的事，也不要把任务缩减成另一件事。',
      '2. 结构清晰（任务目标 / 背景信息 / 具体要求 / 输出形式层次分明），去掉啰嗦重复，不写空洞排比与 AI 八股。',
      '3. 不要留「[待补充]」「（请填写…）」这类空洞占位符，缺失的非关键信息直接按合理默认值写清楚。',
      '4. 只输出整理后的任务说明正文本身，用单个 ```text 代码块包裹，代码块内外都不要写解释、寒暄或修改说明。',
      '',
      '【用户原始草稿】',
      draft
    ].join('\n');
  }

  function saveAgentFromModal() {
    const draft = {
      name: els.inputAgentName.value,
      desc: els.inputAgentDesc.value,
      prompt: els.inputAgentPrompt.value,
      temperature: Number(els.inputAgentTemp.value),
      icon: agentModalState.selectedIcon,
      category: els.inputAgentCategory ? els.inputAgentCategory.value : 'study',
      suggestions: els.inputAgentSuggest.value,
      topP: els.inputAgentTopP ? els.inputAgentTopP.value : '',
      topK: els.inputAgentTopK ? els.inputAgentTopK.value : '',
      repeatPenalty: els.inputAgentRepeatPenalty ? els.inputAgentRepeatPenalty.value : '',
      maxTokens: els.inputAgentMaxTokens ? els.inputAgentMaxTokens.value : '',
      thinkingLevel: els.inputAgentThinking ? els.inputAgentThinking.value : ''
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
      } else if (res.errors.temperature) {
        showFormError(res.errors.temperature);
        els.inputAgentTemp.focus();
      } else {
        const firstKey = Object.keys(res.errors)[0];
        const inputMap = {
          topP: els.inputAgentTopP,
          topK: els.inputAgentTopK,
          repeatPenalty: els.inputAgentRepeatPenalty,
          maxTokens: els.inputAgentMaxTokens,
          thinkingLevel: els.inputAgentThinking
        };
        showFormError(res.errors[firstKey] || '请检查填写内容');
        if (inputMap[firstKey]) inputMap[firstKey].focus();
      }
      return;
    }

    const isEdit = agentModalState.mode === 'edit';
    if (isEdit) {
      const existing = allAgents().find((a) => a.id === agentModalState.editingId);
      if (existing && existing.builtin) {
        const ovEntry = AgentCore.buildBuiltinOverride(existing, draft);
        if (!ovEntry) {
          showFormError('内置调优参数校验未通过');
          return;
        }
        const fb = AgentCore.BUILTIN_AGENTS.find((b) => b.id === existing.id);
        let equalsFactory = false;
        if (fb) {
          const sameStr = (a, b) => String(a == null ? '' : a) === String(b == null ? '' : b);
          const optEq = (k) => {
            const av = ovEntry[k];
            const bv = fb[k];
            if (k === 'thinkingLevel') return String(av || '') === String(bv || '');
            if (av == null || av === '') return bv == null || bv === '';
            return bv != null && bv !== '' && Math.abs(Number(av) - Number(bv)) < 1e-6;
          };
          equalsFactory =
            sameStr(ovEntry.name, fb.name) &&
            sameStr(ovEntry.desc, fb.desc || '') &&
            sameStr(ovEntry.prompt, fb.prompt) &&
            Math.abs(Number(ovEntry.temperature) - Number(fb.temperature)) < 1e-6 &&
            JSON.stringify(ovEntry.suggestions || []) === JSON.stringify(fb.suggestions || []) &&
            sameStr(ovEntry.icon, fb.icon) &&
            ['topP', 'topK', 'repeatPenalty', 'maxTokens', 'thinkingLevel'].every(optEq);
        }
        if (equalsFactory) {
          if (agentOverrides && Object.prototype.hasOwnProperty.call(agentOverrides, existing.id)) {
            delete agentOverrides[existing.id];
            saveAgentOverrides();
          }
          closeAgentModal();
          renderAgentLists();
          renderAgentsView();
          renderAgentChrome();
          updateComposer();
          toast('「' + existing.name + '」内容与内置默认一致，保持内置默认（不额外标记调优）');
          return;
        }
        agentOverrides[existing.id] = ovEntry;
        saveAgentOverrides();
        closeAgentModal();
        renderAgentLists();
        renderAgentsView();
        renderAgentChrome();
        updateComposer();
        toast(`已保存内置调优「${ovEntry.name}」（不改动出厂模板）`);
        return;
      }
      const idx = customAgents.findIndex((a) => a.id === agentModalState.editingId);
      if (idx < 0) {
        showFormError('找不到要编辑的智能体，可能已被删除');
        return;
      }
      customAgents[idx] = {
        ...customAgents[idx],
        ...res.value,
        tools: Array.isArray(customAgents[idx].tools) ? customAgents[idx].tools : [],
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
    if (g) return { name: g.name, size: g.size, shardCount: g.shardCount, nativeCtx: Number(g.nativeCtx) || 0, thinkingProfile: g.thinkingProfile || null };
    const files = (info && info.models && info.models.files) || [];
    const f = files.find((x) => x && (x.name === id || x.name === `${id}.gguf` || x.name.replace(/\.gguf$/i, '') === id));
    return f ? { ...f, nativeCtx: Number(f.nativeCtx) || 0, thinkingProfile: f.thinkingProfile || null } : null;
  }

  // ------------------------------------------------------------------
  // v3.2 T1-1：思考强度（跟随 / 不思考 / 低 / 中 / 高）与模型模板能力
  // ------------------------------------------------------------------

  function thinkingProfileForModel(modelId) {
    const mfi = modelId ? modelFileInfo(modelId) : null;
    return AgentCore.normalizeThinkingProfile((mfi && mfi.thinkingProfile) || null);
  }

  function currentThinkingContext() {
    const conv = activeConv();
    const settings = (info && info.settings) || {};
    const agent = chatAgent();
    const raw = conv ? conv.thinkingLevel : draftThinkingLevel;
    const override = AgentCore.THINKING_LEVELS.includes(raw) ? raw : '';
    const cfg = AgentCore.resolveChatConfig(agent, settings, override ? { thinkingLevel: override } : null);
    const modelId = (conv && conv.modelId) || selectedModel || '';
    return {
      conv,
      override,
      level: cfg.thinkingLevel,
      modelId,
      agent,
      profile: thinkingProfileForModel(modelId)
    };
  }

  function globalThinkingLevel() {
    return AgentCore.normalizeThinkingLevel(((info && info.settings) || {}).thinkingLevel, 'auto');
  }

  function thinkingLevelLabel(level, opts = {}) {
    const lv = AgentCore.normalizeThinkingLevel(level, 'auto');
    if (lv === 'auto') return opts.asGlobal ? '跟随模型模板' : '跟随';
    if (lv === 'off') return '不思考';
    return AgentCore.THINKING_LABELS[lv] || lv;
  }

  const isMidHighTarget = (lv, prof) => lv === 'medium' || lv === 'high' || (lv === 'auto' && ['medium', 'high', 'xhigh'].includes(prof.defaultEffort || ''));
  const outputLimitWarn = (settings) => {
    const maxTok = Number(settings && settings.maxTokens);
    return Number.isFinite(maxTok) && maxTok > 0 && maxTok < 4096;
  };
  const outputLimitWarnText = (maxTok) => `当前单次最大回复 maxTokens=${maxTok} < 4096，思考可能占满输出上限；可在「运行参数」调大单次最大回复（仅提示，不会自动改设置）`;

  function thinkingOptionTitle(level, profile, cfg, req) {
    const lv = AgentCore.normalizeThinkingLevel(level, 'auto');
    if (profile.enabled[lv] === false) return `不可用：${profile.note || '当前模型不支持该档位'}`;
    const settings = (info && info.settings) || {};
    const warn = isMidHighTarget(lv, profile) && outputLimitWarn(settings)
      ? `\n提示：${outputLimitWarnText(Number(settings.maxTokens))}`
      : '';
    if (lv === 'auto') {
      const dflt = profile.defaultEffort ? `默认 ${profile.defaultEffort}` : '按模板默认';
      const lead = profile.kind === 'bool'
        ? '模板默认思考（该模板只有开关，没有细分档位）'
        : profile.kind === 'effort'
          ? `跟随模型模板（${dflt}）；不发送任何思考字段`
          : '跟随模型模板；不发送任何思考字段';
      return `${lead}\n模型：${profile.note || '按模板默认'}${warn}`;
    }
    if (lv === 'off') return '不思考：只发送 enable_thinking=false，直接出正文、不返回思考内容';
    if (profile.kind === 'effort') {
      const effort = profile.map && profile.map[lv];
      if (!effort) return profile.note || '';
      if (lv === 'medium' && !(profile.supportedEfforts || []).includes('medium')) {
        return `模板无 medium 档：中 → 映射到模型 ${effort} 档\n${profile.note || ''}${warn}`;
      }
      if (lv === 'high' && effort === 'xhigh') return `高 → 映射到模型 xhigh 档\n${profile.note || ''}${warn}`;
      return `${thinkingLevelLabel(lv)} → 模型 ${effort} 档\n${profile.note || ''}${warn}`;
    }
    return `${profile.note || ''}${warn}`;
  }

  function renderThinkingControl() {
    if (!els.thinkingSeg) return;
    const ctx = currentThinkingContext();
    updateModelPickerSummary();
    const profile = ctx.profile;
    const agent = chatAgent();
    const toolMode = isToolAgent(agent);
    const settings = (info && info.settings) || {};
    const cfg = AgentCore.resolveChatConfig(agent, settings, { thinkingLevel: ctx.level });
    const req = AgentCore.buildThinkingRequest(profile, cfg.thinkingLevel);
    for (const btn of els.thinkingSeg.querySelectorAll('.thinking-opt')) {
      const lv = btn.dataset.level;
      const supported = profile.enabled[lv] !== false;
      const active = lv === ctx.level;
      btn.classList.toggle('is-active', active);
      btn.classList.toggle('is-unsupported', !supported);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      btn.disabled = toolMode || !supported;
      if (lv === 'auto') btn.textContent = profile.kind === 'bool' ? '思考' : '跟随';
      btn.title = toolMode ? '内置工具不调用对话模型，思考强度不适用' : thinkingOptionTitle(lv, profile, cfg, req);
    }
    const warnActive = !toolMode && isMidHighTarget(ctx.level, profile) && outputLimitWarn(settings);
    const warnDetail = warnActive ? outputLimitWarnText(Number(settings.maxTokens)) : '';
    if (els.thinkingWarn) {
      els.thinkingWarn.hidden = !warnActive;
      els.thinkingWarn.title = warnDetail;
    }
    if (els.thinkingSwitch) {
      els.thinkingSwitch.classList.toggle('is-disabled', toolMode);
      els.thinkingSwitch.dataset.kind = profile.kind;
      els.thinkingSwitch.title = toolMode
        ? '内置工具不调用对话模型，思考强度不适用'
        : `${profile.note || ''}${warnActive ? `\n提示：${warnDetail}` : ''}`;
    }
    if (els.btnThinkingMore) {
      els.btnThinkingMore.disabled = toolMode;
      els.btnThinkingMore.title = toolMode ? '内置工具不调用对话模型' : '设为全局默认 / 查看当前模型映射';
    }
    if (!thinkingMenuOpen) return;
    renderThinkingMenu();
  }

  function renderThinkingMenu() {
    if (!els.thinkingMenu) return;
    const focusSnap = captureOverlayFocus(els.thinkingMenu);
    const ctx = currentThinkingContext();
    const profile = ctx.profile;
    const globalLv = globalThinkingLevel();
    const menuLv = AgentCore.normalizeThinkingLevel(thinkingMenuLevel || ctx.level, 'auto');
    els.thinkingMenu.textContent = '';

    const title = document.createElement('div');
    title.className = 'thinking-menu-title';
    title.textContent = '思考设置';
    els.thinkingMenu.append(title);

    const setGlobal = document.createElement('button');
    setGlobal.type = 'button';
    setGlobal.className = 'thinking-menu-item';
    setGlobal.setAttribute('role', 'menuitem');
    setGlobal.dataset.act = 'set-global';
    setGlobal.textContent = `将「${thinkingLevelLabel(menuLv, { asGlobal: true })}」设为全局默认`;
    const menuSupported = profile.enabled[menuLv] !== false;
    setGlobal.disabled = !menuSupported;
    if (!menuSupported) setGlobal.title = profile.note || '当前模型不支持该档位，无法设为全局默认';
    else setGlobal.title = '新会话默认使用该档位；未单独覆盖的当前会话也会跟随变化';
    setGlobal.addEventListener('click', () => setGlobalThinkingDefault(menuLv));
    els.thinkingMenu.append(setGlobal);

    if (ctx.conv && ctx.override) {
      const reset = document.createElement('button');
      reset.type = 'button';
      reset.className = 'thinking-menu-item';
      reset.setAttribute('role', 'menuitem');
      reset.dataset.act = 'follow-global';
      reset.textContent = '本会话恢复跟随全局默认';
      reset.title = '清除本会话单独覆盖，重新继承全局默认（或智能体偏好）';
      reset.addEventListener('click', () => clearConversationThinking());
      els.thinkingMenu.append(reset);
    }

    const info1 = document.createElement('div');
    info1.className = 'thinking-menu-info';
    info1.textContent = `当前模型：${ctx.modelId || '未选择'} · ${profile.note || '按模板默认'}`;
    const info2 = document.createElement('div');
    info2.className = 'thinking-menu-info is-dim';
    const agentLv = AgentCore.normalizeThinkingLevel(((ctx.agent && ctx.agent.thinkingLevel) || ''), 'auto');
    const agentText = agentLv === 'auto' ? '跟随全局' : thinkingLevelLabel(agentLv);
    info2.textContent = `全局默认：${thinkingLevelLabel(globalLv, { asGlobal: true })} · 智能体偏好：${agentText} · 本会话：${ctx.override ? thinkingLevelLabel(ctx.override, { asGlobal: true }) : '继承'} → 生效「${thinkingLevelLabel(ctx.level, { asGlobal: true })}」`;
    els.thinkingMenu.append(info1, info2);
    const settingsNow = (info && info.settings) || {};
    if (isMidHighTarget(ctx.level, profile) && outputLimitWarn(settingsNow)) {
      const warnEl = document.createElement('div');
      warnEl.className = 'thinking-menu-info thinking-menu-warn';
      warnEl.textContent = `提示：${outputLimitWarnText(Number(settingsNow.maxTokens))}`;
      els.thinkingMenu.append(warnEl);
    }
    // 打开状态下被状态刷新重绘时，把焦点找回原菜单项（或首个可用项 / 容器本身）
    if (thinkingMenuOpen) {
      restoreOverlayFocus(els.thinkingMenu, focusSnap, () => {
        const firstEnabled = Array.from(els.thinkingMenu.querySelectorAll('.thinking-menu-item')).find((b) => !b.disabled);
        if (firstEnabled) return firstEnabled;
        els.thinkingMenu.setAttribute('tabindex', '-1');
        return els.thinkingMenu;
      });
    }
  }

  /** 清除本会话单独覆盖，重新继承智能体偏好/全局默认 */
  function clearConversationThinking() {
    const conv = activeConv();
    if (conv && Object.prototype.hasOwnProperty.call(conv, 'thinkingLevel')) {
      delete conv.thinkingLevel;
      conv.updatedAt = Date.now();
      saveConversations();
    } else if (!conv) {
      draftThinkingLevel = '';
    }
    closeThinkingMenu();
    renderThinkingControl();
    const ctx = currentThinkingContext();
    toast(`本会话已恢复跟随全局默认（生效：${thinkingLevelLabel(ctx.level, { asGlobal: true })}）`);
  }

  function openThinkingMenu(level) {
    if (!els.thinkingMenu) return;
    const ctx = currentThinkingContext();
    thinkingMenuLevel = AgentCore.normalizeThinkingLevel(level || ctx.level, 'auto');
    renderThinkingMenu();
    thinkingMenuOpen = true;
    els.thinkingMenu.hidden = false;
    if (els.btnThinkingMore) els.btnThinkingMore.setAttribute('aria-expanded', 'true');
    // 键盘可达性：打开即把焦点移入子菜单首项，Tab 只在子菜单内循环，关闭时归还触发元素
    const trigger = document.activeElement;
    thinkingMenuReturnFocus = trigger && (trigger === els.btnThinkingMore || (els.modelMenu && els.modelMenu.contains(trigger))) ? trigger : null;
    const first = Array.from(els.thinkingMenu.querySelectorAll('.thinking-menu-item')).find((b) => !b.disabled);
    if (first) {
      try {
        first.focus({ preventScroll: true });
      } catch {
        /* 忽略 */
      }
    } else {
      // 所有菜单项都不可用时（如当前模型没有任何可设为全局默认的档位），焦点落在子菜单容器本身，避免留在背后的面板/页面上
      try {
        els.thinkingMenu.setAttribute('tabindex', '-1');
        els.thinkingMenu.focus({ preventScroll: true });
      } catch {
        /* 忽略 */
      }
    }
  }

  function closeThinkingMenu() {
    if (thinkingLongPressTimer) {
      clearTimeout(thinkingLongPressTimer);
      thinkingLongPressTimer = 0;
    }
    if (!thinkingMenuOpen && (!els.thinkingMenu || els.thinkingMenu.hidden)) return;
    const hadFocus = !!(els.thinkingMenu && els.thinkingMenu.contains(document.activeElement));
    thinkingMenuOpen = false;
    if (els.thinkingMenu) els.thinkingMenu.hidden = true;
    if (els.btnThinkingMore) els.btnThinkingMore.setAttribute('aria-expanded', 'false');
    const back = thinkingMenuReturnFocus;
    thinkingMenuReturnFocus = null;
    if (hadFocus) {
      const target = back && document.contains(back) && !back.closest('[hidden]') && !back.disabled ? back : els.btnThinkingMore;
      if (target && !target.disabled && !target.closest('[hidden]')) {
        try {
          target.focus({ preventScroll: true });
        } catch {
          /* 忽略 */
        }
      }
    }
  }

  function setConversationThinking(level, opts = {}) {
    const lv = AgentCore.normalizeThinkingLevel(level, 'auto');
    const ctx = currentThinkingContext();
    if (ctx.profile.enabled[lv] === false) {
      toast(ctx.profile.note || '当前模型不支持该档位', true);
      return;
    }
    if (ctx.conv) {
      ctx.conv.thinkingLevel = lv;
      ctx.conv.updatedAt = Date.now();
      saveConversations();
    } else {
      draftThinkingLevel = lv;
    }
    closeThinkingMenu();
    renderThinkingControl();
    if (opts.silent) return;
    const shown = lv === 'auto' ? '跟随模型模板' : thinkingLevelLabel(lv);
    toast(`思考已切换为「${shown}」，下一条消息生效（无需重启模型）`);
  }

  async function setGlobalThinkingDefault(level) {
    const lv = AgentCore.normalizeThinkingLevel(level, 'auto');
    try {
      const r = await api.updateSettings({ thinkingLevel: lv });
      if (!r || !r.ok) {
        toast((r && r.message) || '全局默认思考强度保存失败', true);
        return;
      }
      if (r.info) applyInfo(r.info);
      else {
        info = { ...(info || {}), settings: { ...((info && info.settings) || {}), thinkingLevel: lv } };
        renderThinkingControl();
      }
      closeThinkingMenu();
      toast(`全局默认思考强度已设为「${thinkingLevelLabel(lv, { asGlobal: true })}」，未单独覆盖的会话与新会话生效`);
    } catch (err) {
      toast(`保存全局默认失败：${(err && err.message) || err}`, true);
    }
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
    if (!id) return;
    const prev = selectedModel;
    selectedModel = id;
    storageSet(STORAGE_MODEL, id);
    const conv = activeConv();
    if (conv) {
      if (conv.modelId !== id) delete conv.ctxBaseline; // 换模型后 tokenizer 变化，旧基线失效
      conv.modelId = id;
      saveConversations();
    }
    if (prev !== id) {
      ctxLimitSeq += 1;
      ctxLimitInfo = null;
    }
    renderModelUI();
    updateComposer();
    renderContextMeter();
    if (prev !== id && service.status === 'running') refreshContextLimit(true);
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
    const listEl = els.modelMenuList || els.modelMenu;
    if (!listEl) return;
    const focusSnap = captureOverlayFocus(els.modelMenu);
    const refocus = () => {
      restoreOverlayFocus(els.modelMenu, focusSnap, () => els.modelMenu.querySelector('.m-item.is-selected') || els.modelMenu.querySelector('.m-item') || els.modelMenu.querySelector('.m-manage'));
    };
    listEl.textContent = '';
    if (!models.length) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'm-manage';
      item.textContent = service.status === 'running' ? '未发现模型 — 去「模型」工作区在线下载' : '本地暂无主模型 — 去「模型」工作区下载';
      item.addEventListener('click', () => {
        closeModelMenu();
        switchView('models');
      });
      listEl.append(item);
      if (modelMenuOpen) refocus();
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
      const meta = document.createElement('span');
      meta.className = 'm-meta';
      if (m.vision === true) {
        const badge = document.createElement('span');
        badge.className = 'm-vision is-on';
        badge.textContent = '视觉';
        badge.title = '支持图片输入（已绑定 mmproj）';
        meta.append(badge);
      } else if (m.vision === false) {
        const badge = document.createElement('span');
        badge.className = 'm-vision is-off';
        badge.textContent = '文本';
        badge.title = '当前模型未提供图片输入能力';
        meta.append(badge);
      }
      const st = document.createElement('span');
      st.className = 'm-status is-' + (m.status || 'unloaded');
      st.textContent = modelStatusLabel(m.status);
      meta.append(st);

      btn.append(dot, name, meta);
      btn.title = `${m.id} · ${modelStatusLabel(m.status)}${m.vision === true ? ' · 支持视觉' : m.vision === false ? ' · 纯文本' : ''}`;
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
    listEl.append(frag);
    if (modelMenuOpen) refocus();
  }

  function updateModelPickerSummary() {
    if (!els.modelPickerSub || !els.btnModelPicker) return;
    const agent = chatAgent();
    if (isToolAgent(agent)) {
      els.modelPickerSub.textContent = '工具模式';
      els.btnModelPicker.title = '当前技能为内置工具，不调用对话模型';
      return;
    }
    const ctx = currentThinkingContext();
    const short = thinkingLevelLabel(ctx.level);
    els.modelPickerSub.textContent = `思考·${short}`;
    els.btnModelPicker.title = `模型与思考：${ctx.modelId || '未选择模型'} · ${thinkingLevelLabel(ctx.level, { asGlobal: true })}`;
    els.btnModelPicker.setAttribute('aria-label', `模型与思考：${ctx.modelId || '未选择模型'}，当前思考强度 ${short}`);
  }

  function openModelMenu() {
    modelMenuOpen = true;
    els.modelMenu.hidden = false;
    els.btnModelPicker.setAttribute('aria-expanded', 'true');
    renderModelMenu();
    // 键盘可达性：打开即把焦点移入面板（优先当前选中模型），Tab 只在面板内循环
    const initial = els.modelMenu.querySelector('.m-item.is-selected') || els.modelMenu.querySelector('.m-item') || els.modelMenu.querySelector('.m-manage');
    if (initial) {
      try {
        initial.focus({ preventScroll: true });
      } catch {
        /* 忽略 */
      }
    }
  }

  function closeModelMenu() {
    // 思考设置是模型面板的子菜单：父面板收起时一并关闭，避免留下隐藏的「打开」状态
    if (els.thinkingMenu && !els.thinkingMenu.hidden) closeThinkingMenu();
    if (!modelMenuOpen) return;
    const hadFocus = els.modelMenu.contains(document.activeElement);
    modelMenuOpen = false;
    els.modelMenu.hidden = true;
    els.btnModelPicker.setAttribute('aria-expanded', 'false');
    if (hadFocus && !els.btnModelPicker.disabled) {
      try {
        els.btnModelPicker.focus({ preventScroll: true });
      } catch {
        /* 忽略 */
      }
    }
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
          const meta = core.parseModelContextMeta({ data: [m] }, m.id);
          const caps = core.parseModelCapabilities(m);
          return {
            id: m.id,
            status: st.value || 'unloaded',
            port: extractInstancePort(st.args),
            nCtx: meta.nCtx,
            nCtxTrain: meta.nCtxTrain,
            inputModalities: caps.inputModalities,
            vision: caps.vision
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
    if (sig === modelsSig && !force) {
      if (!ctxLimitInfo) refreshContextLimit(false);
      return;
    }
    modelsSig = sig;
    models = list;
    reconcileModel();
    renderModelUI();
    updateBanner();
    updateComposer();
    refreshContextLimit(false);
    startModelPollingIfNeeded();
  }

  // ------------------------------------------------------------------
  // v3.6：模型加载等待提示 + 一次性长 prefill 预热（质量中性，不改模型/采样/上下文）
  // 依据：qa-results/v3.5/perf/warmup-test.result.json —— 冷首请求 prefill 8.1s/生成 15.1 tps；
  // 同 system prompt 预热后首请求 prefill 0.68s/生成 21.2 tps；v3.6 真实复验见 qa-results/v3.6/perf/real-chatwarmup-test.json。
  // ------------------------------------------------------------------

  const WARMUP_TEXT =
    '这是一个只用于预热的普通文本片段，不构成任何问题或指令。清晨的城市还没有完全醒来，街道两旁的树影被微风轻轻摇动，远处的公交车沿着固定路线缓慢驶过。' +
    '早餐店的蒸汽从门缝里升起来，早起的行人拿着热饮匆匆走过路口。图书馆的窗户在阳光下变得明亮，管理员把新到的书按编号放回书架，读者在阅览室里翻阅笔记。' +
    '午后的公园里有人散步，有人坐在长椅上休息，孩子们在草地上追逐。傍晚时分，天空从浅蓝变成灰紫，路灯依次亮起，窗内的灯光连成一片。' +
    '夜里下起小雨，雨滴打在屋檐和树叶上发出细碎的声音，屋檐下的水洼映出远处的灯光。第二天早晨，空气变得清新，路面微微发亮，人们又开始了一天的生活与工作。';

  function stopStreamWaitTicker() {
    if (streamWaitTicker) {
      clearInterval(streamWaitTicker);
      streamWaitTicker = 0;
    }
  }

  function startStreamWaitTicker() {
    if (streamWaitTicker) return;
    streamWaitTicker = setInterval(() => {
      if (!stream || !stream.msg || !stream.msg.stage) {
        stopStreamWaitTicker();
        return;
      }
      if (!document.hidden) updateStreamingMessageDom();
    }, 900);
  }

  function sleepWithSignal(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        const e = new Error('已停止等待');
        e.name = 'AbortError';
        reject(e);
        return;
      }
      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        const e = new Error('已停止等待');
        e.name = 'AbortError';
        reject(e);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function fetchSingleModelStatus(base, modelId, signal) {
    try {
      const res = await fetch(base + '/v1/models', { signal, cache: 'no-store' });
      if (!res.ok) return '';
      const data = await res.json();
      const m = (data.data || []).find((x) => x && x.id === modelId);
      if (!m) return '';
      const st = m.status && typeof m.status === 'object' ? m.status : {};
      return st.value || 'unloaded';
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      return '';
    }
  }

  async function requestModelLoad(base, modelId, signal) {
    const res = await fetch(base + '/models/load', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelId }),
      signal
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* 非 JSON 响应 */
    }
    const errText = data && data.error ? (data.error.message || String(data.error)) : '';
    if (/already\s*(loaded|loading)/i.test(errText)) return { unsupported: false };
    // 404/405/501：旧引擎或精简兼容服务没有显式加载端点，退回原有「聊天请求触发加载」路径
    if (res.status === 404 || res.status === 405 || res.status === 501) return { unsupported: true };
    if (!res.ok || (data && data.success === false)) {
      throw new Error(`模型加载请求失败：${errText || `HTTP ${res.status}`}`);
    }
    return { unsupported: false };
  }

  async function pollModelLoaded(base, modelId, signal, timeoutMs = 240000) {
    const t0 = performance.now();
    for (;;) {
      if (signal && signal.aborted) {
        const e = new Error('已停止等待');
        e.name = 'AbortError';
        throw e;
      }
      const st = await fetchSingleModelStatus(base, modelId, signal);
      if (st === 'loaded') return;
      if (st === 'failed') {
        throw new Error('模型加载失败：请到「模型」工作区查看日志，或点下方「诊断模型为什么报错」');
      }
      if (performance.now() - t0 > timeoutMs) {
        throw new Error('模型加载等待超时（超过 4 分钟）：请到「模型」工作区查看运行日志，或关闭后台大内存程序后重试');
      }
      await sleepWithSignal(700, signal);
    }
  }

  /**
   * 质量中性预热：用同一 system prompt + 约 250 tokens 普通文本走一次 /v1/chat/completions（max_tokens=1：采样 1 token 并丢弃，不进入对话）。
   * cache_prompt=true 让引擎复用系统提示的 KV 前缀（后续真实请求命中前缀缓存，首字更快）；
   * 不修改权重、采样、上下文或思考设置。同一模型本次会话只预热一次；多个入口共享同一个 in-flight Promise。
   * v3.6.3（Q-LOAD-002）：对外口径统一为「采样 1 token 并丢弃，不进入对话」——真实模型可能仍采样出 1 个 token（如前缀「好的」），
   * 但该响应不会写入会话或随后的对话请求体；v3.6.3（Q-LOAD-004）：超时上限 30 秒（真机 35B-A3B 预热实测 19.2 秒，留足余量）。
   */
  const WARMUP_TIMEOUT_MS = 30000;

  function warmModel(base, modelId, signal, warmOpts) {
    if (warmedModels.has(modelId)) return Promise.resolve();
    let p = warmupInFlight.get(modelId);
    if (!p) {
      const opts = warmOpts || {};
      const messages = [];
      if (opts.systemPrompt) messages.push({ role: 'system', content: String(opts.systemPrompt) });
      messages.push({ role: 'user', content: WARMUP_TEXT });
      const wb = {
        model: modelId,
        messages,
        stream: false,
        max_tokens: 1,
        temperature: 0,
        top_k: 1,
        cache_prompt: true
      };
      if (opts.chatTemplateKwargs) wb.chat_template_kwargs = { ...opts.chatTemplateKwargs };
      if (opts.reasoningEffort) wb.reasoning_effort = opts.reasoningEffort;
      const wc = new AbortController();
      const timer = setTimeout(() => {
        try {
          wc.abort();
        } catch {
          /* 忽略 */
        }
      }, WARMUP_TIMEOUT_MS);
      p = fetch(base + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Launcher-Warmup': '1' },
        body: JSON.stringify(wb),
        signal: wc.signal
      })
        .then((res) => res.text().catch(() => '').then(() => ({ ok: !!res.ok })))
        .catch(() => ({ ok: false }))
        .finally(() => {
          clearTimeout(timer);
          warmedModels.add(modelId);
          warmupInFlight.delete(modelId);
        });
      warmupInFlight.set(modelId, p);
    }
    if (!signal) return p;
    if (signal.aborted) {
      const e = new Error('已停止等待');
      e.name = 'AbortError';
      return Promise.reject(e);
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const e = new Error('已停止等待');
        e.name = 'AbortError';
        reject(e);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      p.then(resolve, resolve).finally(() => signal.removeEventListener('abort', onAbort));
    });
  }

  /** 首轮发送前确保模型已加载并完成一次预热；显式呈现加载/预热阶段，支持停止按钮中断等待 */
  async function ensureModelReadyForChat(base, modelId, msg, controller, warmOpts) {
    const signal = controller.signal;
    if (warmedModels.has(modelId)) return;
    let st = '';
    try {
      st = await fetchSingleModelStatus(base, modelId, signal);
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
    }
    if (st !== 'loaded') {
      const t0 = performance.now();
      msg.stage = 'loading';
      msg.stageStartedAt = Date.now();
      msg.loadMs = 0;
      msg.warmMs = 0;
      startStreamWaitTicker();
      scheduleStreamRender();
      if (st !== 'loading') {
        const loadRes = await requestModelLoad(base, modelId, signal);
        if (loadRes && loadRes.unsupported) {
          // 旧引擎/兼容服务：没有 /models/load，沿用聊天请求自身触发加载的行为
          msg.stage = '';
          msg.stageStartedAt = 0;
          stopStreamWaitTicker();
          return;
        }
      }
      await pollModelLoaded(base, modelId, signal, 240000);
      msg.loadMs = Math.max(0, Math.round(performance.now() - t0));
    }
    if (warmedModels.has(modelId)) {
      msg.stage = '';
      msg.stageStartedAt = 0;
      stopStreamWaitTicker();
      return;
    }
    msg.stage = 'warming';
    msg.stageStartedAt = Date.now();
    const warmT0 = performance.now();
    startStreamWaitTicker();
    scheduleStreamRender();
    const warmRes = await warmModel(base, modelId, signal, warmOpts);
    // BUG-LOAD-001：预热失败（含 30s 超时被中断）时不计入「预热耗时」，避免把等待超时显示成「预热 30.0s」
    msg.warmMs = warmRes && warmRes.ok ? Math.max(0, Math.round(performance.now() - warmT0)) : 0;
    msg.stage = '';
    msg.stageStartedAt = 0;
    stopStreamWaitTicker();
  }

  /** 在「模型」工作区显式加载后，后台等待加载完成并自动预热一次（不阻塞 UI） */
  function trackModelLoadAndWarm(base, modelId) {
    if (modelLoadTrackers.has(modelId)) return;
    const token = {};
    modelLoadTrackers.set(modelId, token);
    (async () => {
      try {
        for (let i = 0; i < 200; i++) {
          if (modelLoadTrackers.get(modelId) !== token) return;
          const st = await fetchSingleModelStatus(base, modelId, null);
          if (st === 'loaded') {
            if (!warmedModels.has(modelId) && !warmupInFlight.has(modelId)) {
              await warmModel(base, modelId, null);
            }
            return;
          }
          if (st === 'failed' || st === 'unloaded') return;
          await new Promise((r) => setTimeout(r, 1500));
        }
      } catch {
        /* 后台预热失败不影响模型状态与正常对话 */
      } finally {
        if (modelLoadTrackers.get(modelId) === token) modelLoadTrackers.delete(modelId);
      }
    })();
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
      if (kind === 'load') {
        toast(`已开始加载 ${id}`);
        // v3.6：加载完成后后台预热一次（与首轮对话共享同一 Promise；不改变权重与采样）
        trackModelLoadAndWarm(base, id);
      } else {
        warmedModels.delete(id);
        modelLoadTrackers.delete(id);
        toast(`已卸载 ${id}`);
      }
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
    const fallback = (localGroups || []).map((g) => ({ id: g.id || g.baseId, status: 'unloaded', port: 0, inputModalities: [], vision: null }));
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
      renderModelPeek();
      return;
    }

    els.modelsEmpty.hidden = true;
    els.modelsGrid.hidden = false;
    els.modelsGrid.textContent = '';
// 白瓷书桌：本地筛选与关键词搜索（只影响列表展示，顶部统计仍按全部本地模型）
    const mq = modelQuery.trim().toLowerCase();
    const isEmbedModel = (m) => /embed|rerank|bge[-_]|e5[-_]|gte[-_]|minilm/i.test(String(m.id || '') + ' ' + String(m.fileName || ''));
    const visible = entries.filter((m) => {
      const status = m.status || 'unloaded';
      const health = healthMap[m.id] || healthMap[m.fileName] || null;
      const hasErr = !!(health && health.severity === 'error');
      if (modelFilter === 'ready' && (hasErr || status === 'failed' || status === 'loading')) return false;
      if (modelFilter === 'loaded' && status !== 'loaded') return false;
      if (modelFilter === 'embed' && !isEmbedModel(m)) return false;
      if (mq && !(`${m.id || ''} ${m.fileName || ''} ${m.relDir || ''}`.toLowerCase().includes(mq))) return false;
      return true;
    });
    for (const chip of (els.modelFilterBar ? els.modelFilterBar.querySelectorAll('[data-mfilter]') : [])) {
      chip.classList.toggle('is-on', chip.dataset.mfilter === modelFilter);
    }

    els.modelsEmpty.hidden = true;
    els.modelsGrid.hidden = false;
    els.modelsGrid.textContent = '';
    if (!visible.length) {
      const empty = document.createElement('div');
      empty.className = 'model-filter-empty';
      empty.textContent = '没有符合筛选条件的本地模型，换个筛选条件或清空关键词试试。';
      els.modelsGrid.append(empty);
      renderModelPeek();
      return;
    }
    const frag = document.createDocumentFragment();

    for (const m of visible) {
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

      const titleCell = document.createElement('div');
      titleCell.className = 'mc-titlecell';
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
      titleCell.append(glyph, title);

      // 量化格式：从文件名 / 模型名里提取，如 Q4_K_M、IQ4_XS、Q8_0、BF16
      const fileForQuant = String(m.fileName || m.id || '');
      const qm = fileForQuant.match(/(IQ\d+_[A-Z0-9]+|Q\d+_K(?:_[SML])?|Q\d+_\d+|Q\d+_[A-Z0-9]+|BF16|F16|F32)/i);
      const quant = qm ? qm[0].toUpperCase() : '';
      const quantEl = document.createElement('span');
      quantEl.className = 'mc-quant' + (quant ? '' : ' is-none');
      quantEl.textContent = quant || '—';
      quantEl.title = quant ? `量化格式：${quant}` : '文件名里没有识别到量化标记';

      const sizeEl = document.createElement('div');
      sizeEl.className = 'mc-size';
      sizeEl.textContent = m.size ? core.formatBytes(m.size) : '—';

      const mfi = modelFileInfo(m.id);
      const nativeCtx = mfi && Number(mfi.nativeCtx) > 0 ? Number(mfi.nativeCtx) : 0;
      const ctxEl = document.createElement('div');
      ctxEl.className = 'mc-ctx';
      ctxEl.textContent = nativeCtx ? fmtTokensCompact(nativeCtx) : '—';
      ctxEl.title = nativeCtx ? `原生训练上下文 ${nativeCtx.toLocaleString('zh-CN')} tokens` : '未读取到原生上下文';

      const chip = document.createElement('span');
      chip.className = 'mc-chip';
      chip.dataset.status = status;
      chip.textContent = busy === 'load' && status === 'unloaded' ? '请求中…' : busy === 'unload' ? '卸载中…' : running ? modelStatusLabel(status) : '本地文件';
      if (isSelected && status === 'loaded') chip.title = '当前对话正在使用这个模型';

      const actions = document.createElement('div');
      actions.className = 'mc-actions';

      // 体检按钮永远可用（无需启动服务）
      const diagBtn = makeIconButton('diag', hasHealthErr || status === 'failed' ? '诊断' : '体检', hasHealthErr ? 'is-primary' : '', '检查文件格式、分片、内部架构、运行日志与显存适配');
      actions.append(diagBtn);
      const tuneBtn = makeIconButton('tune', '调参', '', '调整该模型的上下文与生成参数');
      actions.append(tuneBtn);

      if (!hasHealthErr) {
        if (busy) {
          const b = makeIconButton('', busy === 'load' ? '加载中…' : '卸载中…', 'is-primary', '');
          b.disabled = true;
          actions.append(b);
        } else if (status === 'loaded') {
          const unloadBtn = makeIconButton('unload', '卸载', '', running ? '' : '服务未启动');
          unloadBtn.disabled = !running;
          const useBtn = makeIconButton('use', isSelected ? '使用中' : '用它对话', isSelected ? 'is-current' : 'is-primary');
          actions.append(unloadBtn, useBtn);
        } else if (status === 'loading') {
          const b = makeIconButton('', '加载中…', '', '正在加载模型');
          b.disabled = true;
          actions.append(b);
        } else {
          const loadBtn = makeIconButton('load', '加载', 'is-primary', running ? '加载到 GPU 并准备对话' : '服务未启动，可先启动服务');
          loadBtn.disabled = !running;
          const useBtn = makeIconButton('use', isSelected ? '使用中' : '用它对话', '');
          actions.append(loadBtn, useBtn);
        }
      } else {
        // 已知确定不兼容的文件：把「找替代模型」放在手边，不再诱导用户反复点加载
        const altBtn = makeIconButton('find-alt', '找替代', '', '去在线模型库搜索可直接运行的标准 GGUF 模型');
        actions.append(altBtn);
        const loadBtn = makeIconButton('load', '仍尝试', '', running ? '已知该文件可能不兼容，仍要尝试？' : '服务未启动');
        loadBtn.disabled = !running;
        actions.append(loadBtn);
      }

      card.append(titleCell, quantEl, sizeEl, ctxEl, chip, actions);

      // 体检徽标行：一眼看出能不能跑，点一下就出诊断报告
      if (health) {
        const hbWrap = document.createElement('div');
        hbWrap.className = 'mc-health-row';
        hbWrap.append(renderHealthBadgeButton(health));
        card.append(hbWrap);
      }

      if (health && health.severity === 'error') {
        const why = document.createElement('div');
        why.className = 'mc-health-note is-err';
        why.textContent = health.verdict || '该文件无法被当前 llama.cpp 直接加载';
        card.append(why);
      } else if (health && health.summary) {
        const fit = document.createElement('div');
        fit.className = 'mc-health-note';
        fit.textContent = health.summary;
        card.append(fit);
      } else if (status === 'failed') {
        const failEl = document.createElement('div');
        failEl.className = 'mc-health-note is-err';
        failEl.textContent = 'llama 加载失败，点「体检」查看根因';
        card.append(failEl);
      } else if (isSelected && status === 'loaded') {
        const selSpan = document.createElement('div');
        selSpan.className = 'mc-health-note';
        selSpan.textContent = '当前对话模型';
        card.append(selSpan);
      }
      frag.append(card);
    }
    els.modelsGrid.append(frag);
    renderModelPeek();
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
        renderThinkingControl();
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
      ctxLimitSeq += 1;
      ctxLimitInfo = null;
      applyOfflineModelFallback();
    }
    lastStatus = status;

    if (status !== 'running') els.svcUptime.textContent = '';
    else tickUptime();

    updateBanner();
    updateComposer();
    renderModelUI();
    renderContextMeter();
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

  // ------------------------------------------------------------------
  // v3.2 T1-3：上下文用量条（上限解析 / usage 基线 / 草稿估算 / 预警）
  // ------------------------------------------------------------------

  function ctxSourceLabel(source) {
    if (source === 'models') return '服务端 /v1/models meta.n_ctx';
    if (source === 'props') return '服务端 /props?model= default_generation_settings.n_ctx';
    if (source === 'local') return '本地设置 effectiveCtxSize 回退';
    return '—';
  }

  async function fetchContextPropsLimit(modelId, base) {
    // T0-3 实测：router 裸 /props 返回自身 role:"router" 且 n_ctx=0，必须带 ?model=<alias>
    if (!modelId) return 0;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 2500);
      let res;
      try {
        res = await fetch(`${base}/props?model=${encodeURIComponent(modelId)}`, { signal: ctrl.signal, cache: 'no-store' });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) return 0;
      const data = await res.json();
      return core.parsePropsContextLimit(data);
    } catch {
      return 0;
    }
  }

  /**
   * 解析并缓存当前槽位上下文上限。
   * 优先级沿用 T0-3 第 6 节冻结口径：① /v1/models data[].meta.n_ctx → ② /props?model= 的
   * default_generation_settings.n_ctx → ③ 本地 effectiveCtxSize 回退；n_ctx_train 只作 tooltip 原生训练上限提示。
   */
  async function refreshContextLimit(force = false) {
    if (!els.ctxMeter) return null;
    if (service.status !== 'running') {
      ctxLimitSeq += 1;
      ctxLimitInfo = null;
      renderContextMeter();
      return null;
    }
    const modelId = selectedModel;
    if (!modelId) {
      ctxLimitSeq += 1;
      ctxLimitInfo = null;
      renderContextMeter();
      return null;
    }
    const m = models.find((x) => x.id === modelId) || null;
    const modelNctx = m && Number(m.nCtx) > 0 ? Math.round(Number(m.nCtx)) : 0;
    const modelNative = m && Number(m.nCtxTrain) > 0 ? Math.round(Number(m.nCtxTrain)) : 0;
    const mfi = modelFileInfo(modelId);
    const localLimit =
      info && Number(info.effectiveCtxSize) > 0
        ? Math.round(Number(info.effectiveCtxSize))
        : info && info.settings && Number(info.settings.ctxSize) > 0
          ? Math.round(Number(info.settings.ctxSize))
          : 0;
    const base = service.url || `http://127.0.0.1:${service.port}`;
    const key = `${base}|${modelId}|${modelNctx}|${modelNative}|${localLimit}`;
    if (!force && ctxLimitInfo && ctxLimitInfo.key === key) return ctxLimitInfo;
    const seq = ++ctxLimitSeq;
    let limit = 0;
    let source = '';
    let nativeCtx = modelNative || (mfi && Number(mfi.nativeCtx)) || 0;
    if (modelNctx > 0) {
      limit = modelNctx;
      source = 'models';
    } else {
      const propsN = await fetchContextPropsLimit(modelId, base);
      if (seq !== ctxLimitSeq) return ctxLimitInfo;
      if (service.status !== 'running' || selectedModel !== modelId) return ctxLimitInfo;
      if (propsN > 0) {
        limit = propsN;
        source = 'props';
      }
    }
    if (!limit && localLimit > 0) {
      limit = localLimit;
      source = 'local';
    }
    ctxLimitInfo = { key, limit, nativeCtx, source, modelId, at: Date.now() };
    renderContextMeter();
    return ctxLimitInfo;
  }

  function scheduleContextMeterUpdate(delay = 180) {
    if (!els.ctxMeter) return;
    if (ctxMeterTimer) clearTimeout(ctxMeterTimer);
    ctxMeterTimer = setTimeout(() => {
      ctxMeterTimer = 0;
      renderContextMeter();
    }, Math.max(0, Number(delay) || 0));
  }

  /** 单条消息 token 估算（带 WeakMap 缓存，避免流式 80ms 重算长历史附件） */
  function contextTokensForMessage(m) {
    if (!m) return 0;
    if (m.role === 'user') {
      const atts = Array.isArray(m.attachments) ? m.attachments : [];
      const cached = ctxMsgTokenCache.get(m);
      const firstAtt = atts[0] ? (atts[0].content || atts[0].imageId || atts[0].videoId || '') : '';
      const imgSig = atts.map((a) => (isImageAttachment(a) ? (a.imageId || 'img') : isVideoAttachment(a) ? videoFrameIds(a).join('+') : '')).join(',');
      if (cached && cached.kind === 'user' && cached.content === m.content && cached.attCount === atts.length && cached.firstAtt === firstAtt && cached.imgSig === imgSig) {
        return cached.tokens;
      }
      const text = AgentCore.buildAttachmentContext(m.content, m.attachments);
      const imageTokens = core.countImageAttachments(atts) * core.IMAGE_TOKEN_ESTIMATE;
      const tokens = (text && text.trim() ? core.estimateMessageTokens(text) : 0) + imageTokens;
      ctxMsgTokenCache.set(m, { kind: 'user', content: m.content, attCount: atts.length, firstAtt, imgSig, tokens });
      return tokens;
    }
    if (m.role === 'assistant' && m.content && !m.error && !m.toolData) {
      const cached = ctxMsgTokenCache.get(m);
      if (cached && cached.kind === 'assistant' && cached.content === m.content) return cached.tokens;
      const tokens = core.estimateMessageTokens(m.content);
      ctxMsgTokenCache.set(m, { kind: 'assistant', content: m.content, tokens });
      return tokens;
    }
    return 0;
  }

  function validContextBaseline(conv, messages) {
    const b = conv && conv.ctxBaseline;
    if (!b || !Number.isFinite(Number(b.promptTokens)) || Number(b.promptTokens) <= 0) return null;
    const cnt = Number(b.messageCount);
    if (Number.isFinite(cnt) && messages.length < cnt) return null;
    if (b.modelId && conv.modelId && b.modelId !== conv.modelId) return null;
    return b;
  }

  function computeContextState() {
    const agent = chatAgent();
    const conv = activeConv();
    const toolMode = isToolAgent(agent);
    const settings = (info && info.settings) || {};
    const cfg = AgentCore.resolveChatConfig(agent, settings, conv);
    const systemText = !toolMode && cfg && cfg.systemPrompt ? cfg.systemPrompt : '';
    const draftRaw = (els.input && els.input.value) || '';
    const draftText = toolMode ? '' : AgentCore.buildAttachmentContext(draftRaw, pendingAttachments);
    const pendingImgCount = toolMode ? 0 : core.countImageAttachments(pendingAttachments);
    const draftExtraTokens = pendingImgCount * core.IMAGE_TOKEN_ESTIMATE;
    const maxTokens = cfg && Number(cfg.maxTokens) > 0 ? Number(cfg.maxTokens) : 0;
    const activeStreamMsg = stream && conv && stream.convId === conv.id ? stream.msg : null;
    const messages = conv && Array.isArray(conv.messages) ? conv.messages : [];
    const baseline = validContextBaseline(conv, messages);
    const start = baseline
      ? Math.min(messages.length, Number.isFinite(Number(baseline.messageCount)) ? Number(baseline.messageCount) : messages.length)
      : 0;
    const newMessages = [];
    for (let i = start; i < messages.length; i++) {
      const m = messages[i];
      if (!m || m === activeStreamMsg) continue;
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      if (m.role === 'assistant' && (!m.content || m.error || m.toolData)) continue;
      const tokens = contextTokensForMessage(m);
      if (tokens > 0) newMessages.push({ role: m.role, tokens });
    }
    let streamingTokens = 0;
    if (activeStreamMsg) {
      streamingTokens = Math.max(0, Math.round((Number(activeStreamMsg.reasoningTokens) || 0) + (Number(activeStreamMsg.contentTokens) || 0)));
      if (!baseline && stream && stream.appendPrefixTokens > 0) streamingTokens += stream.appendPrefixTokens;
    }
    const hasLimit =
      !toolMode &&
      service.status === 'running' &&
      !!selectedModel &&
      !!ctxLimitInfo &&
      ctxLimitInfo.limit > 0 &&
      ctxLimitInfo.modelId === selectedModel;
    const usage = core.buildContextUsage({
      limit: hasLimit ? ctxLimitInfo.limit : 0,
      nativeCtx: hasLimit ? ctxLimitInfo.nativeCtx : 0,
      limitSource: hasLimit ? ctxLimitInfo.source : '',
      baseline,
      newMessages,
      systemText,
      draftText,
      draftExtraTokens,
      streamingTokens,
      maxTokens
    });
    let reason = '';
    if (toolMode) reason = '内置工具不调用对话模型，不占用对话上下文。';
    else if (service.status !== 'running') reason = '模型服务未运行，暂无法读取上下文上限。';
    else if (!selectedModel) reason = '尚未选择模型，暂无法读取上下文上限。';
    else if (!hasLimit) reason = '模型服务或外部服务未返回上下文上限（/v1/models meta.n_ctx、/props?model= 与本地 effectiveCtxSize 均不可用）。';
    return {
      usage,
      reason,
      toolMode,
      hasLimit,
      limit: hasLimit ? ctxLimitInfo.limit : 0,
      nativeCtx: hasLimit ? ctxLimitInfo.nativeCtx : 0,
      source: hasLimit ? ctxLimitInfo.source : '',
      baseline
    };
  }

  function renderContextMeter() {
    if (!els.ctxMeter) return;
    const st = computeContextState();
    const u = st.usage;
    els.ctxMeter.classList.toggle('is-empty', !u.hasLimit);
    els.ctxMeter.classList.toggle('is-warn', u.level === 'warn');
    els.ctxMeter.classList.toggle('is-danger', u.level === 'danger');
    els.ctxText.textContent = u.text || '上下文 —';
    els.ctxFill.style.width = u.hasLimit ? `${u.barPct}%` : '0%';
    const foot = els.ctxMeter.closest('.composer-foot');
    if (foot) foot.classList.toggle('has-ctx-warn', u.hasLimit && !!u.warnText);
    if (els.ctxWarn) {
      els.ctxWarn.hidden = !(u.hasLimit && u.warnText);
      els.ctxWarn.textContent = u.warnText || '';
      els.ctxWarn.classList.toggle('is-warn', u.level === 'warn');
      els.ctxWarn.classList.toggle('is-danger', u.level === 'danger');
      els.ctxWarn.title = u.warnText || '';
    }
    let tip;
    if (!u.hasLimit) {
      tip = `上下文 —\n${st.reason || '暂无法读取上下文上限。'}\n口径：上下文上限取当前模型槽位 n_ctx，不是模型原生训练上下文。`;
    } else {
      const b = u.breakdown;
      const fmt = (v) => Math.round(Number(v) || 0).toLocaleString('zh-CN');
      const lines = [];
      lines.push('上下文用量（带 ≈ 表示含估算；每轮结束由服务端 usage 回填基线）');
      lines.push(`上限：${fmt(u.limit)} tokens（${core.formatContextLimit(u.limit)}） · 来源：${ctxSourceLabel(st.source)}`);
      if (st.nativeCtx > 0) lines.push(`原生训练上下文：${fmt(st.nativeCtx)} tokens（仅模型训练上限，不是当前槽位可用上限）`);
      lines.push(`已用 ≈ ${fmt(u.used)} tokens：system ≈ ${fmt(b.system)} · 历史 ≈ ${fmt(b.history)} · 草稿 ≈ ${fmt(b.draft)}`);
      lines.push(`剩余：${fmt(u.remaining)} tokens（已用 ${u.pct}%）`);
      if (b.reserved > 0) {
        const safe = u.used + b.reserved <= u.limit;
        lines.push(`预留输出 maxTokens：${fmt(b.reserved)} tokens（${safe ? '本轮安全余量充足' : '已用 + 预留输出超过上限'}）`);
      } else {
        lines.push('预留输出 maxTokens：未限制');
      }
      if (u.warnText) lines.push(`提示：${u.warnText}`);
      lines.push(`口径：已用 = system prompt + 历史消息（含附件）+ 草稿 + 聊天模板开销；每轮结束用服务端 usage.prompt_tokens / completion_tokens 校准并写入会话基线${u.hasBaseline ? '（当前已应用基线）' : '（当前无基线，纯估算）'}。`);
      tip = lines.join('\n');
    }
    els.ctxMeter.title = tip;
    els.ctxMeter.setAttribute('aria-label', tip.replace(/\n/g, '；'));
    els.ctxMeter.dataset.limit = u.hasLimit ? String(u.limit) : '';
    els.ctxMeter.dataset.used = u.hasLimit ? String(u.used) : '';
    els.ctxMeter.dataset.pct = u.hasLimit ? String(u.pct) : '';
    els.ctxMeter.dataset.level = u.level;
    els.ctxMeter.dataset.source = u.hasLimit ? st.source : '';
    els.ctxMeter.dataset.baseline = u.hasBaseline ? '1' : '0';
    els.ctxMeter.dataset.streaming = String(u.breakdown.streaming || 0);
    renderChatPeek();
  }

  function updateGenParams() {
    const s = (info && info.settings) || {};
    const agent = chatAgent();
    if (isToolAgent(agent)) {
      els.genParams.textContent = `内置工具执行 · ${agent.name}`;
      return;
    }
    const cfg = AgentCore.resolveChatConfig(agent, s);
    const ctxVal = (info && Number(info.effectiveCtxSize) > 0) ? Number(info.effectiveCtxSize) : (s.ctxSize > 0 ? s.ctxSize : '模型原生');
    els.genParams.textContent = `温度 ${cfg.temperature.toFixed(2)} · 上下文 ${ctxVal} · ${agent.name}`;
  }

  function updateComposer() {
    const isStreaming = !!stream || toolRunning;
    const agent = chatAgent();
    const toolMode = isToolAgent(agent);
    const ready = service.status === 'running';
    const hasAttachments = pendingAttachments.length > 0;
    const hasImages = pendingImageCount() > 0;
    const hasVideos = pendingAttachments.some((a) => a && a.kind === 'video');
    const visionState = modelVisionState(selectedModel);
    const toolAttachBlocked = toolMode && hasAttachments;
    const visionBlocked = !toolMode && hasImages && ready && visionState === false;
    if (els.visionHint) {
      els.visionHint.hidden = !(toolAttachBlocked || visionBlocked);
      els.visionHint.textContent = toolAttachBlocked
        ? `当前「${agent.name}」是内置工具，不支持图片、视频或文本附件。请先移除附件，或点输入框下方的智能体入口切换到通用助手等对话型智能体。`
        : visionBlocked
          ? `当前模型「${selectedModel}」未启用视觉输入（mmproj 未加载）。图片与视频识别都需要支持视觉的模型，请切换模型或检查模型目录里的 mmproj 后重启服务。`
          : '';
    }
    els.btnSend.classList.toggle('is-stop', isStreaming && !!stream);
    els.btnSend.setAttribute('aria-label', isStreaming && stream ? '停止生成' : '发送');
    els.btnSend.title = isStreaming ? (stream ? '停止生成' : '工具执行中…') : '发送';
    els.btnSend.disabled = isStreaming
      ? stream
        ? false
        : true
      : toolMode
        ? els.input.value.trim().length === 0 || hasAttachments
        : !(ready && !!selectedModel && (els.input.value.trim().length > 0 || hasAttachments) && !visionBlocked);

    if (toolMode) {
      if (toolRunning) els.input.placeholder = '工具正在执行或整理结果…';
      else if (agent.id === 'model-scout') els.input.placeholder = '描述你想要的模型（如「16G 显卡最新开源模型」）或直接输入 作者/仓库名…';
      else if (agent.id === 'model-doctor') els.input.placeholder = '例如：帮我体检整个模型目录 / 为什么模型加载报错（无需启动对话模型）';
      else if (agent.id === 'browser-pilot') els.input.placeholder = '直接问我：搜索今天的 AI 新闻 / 总结 https://example.com / 页面里有没有提到 价格…（也可发送「打开 网址」或「提交表单」）';
      else els.input.placeholder = `告诉「${agent.name}」要执行什么任务…`;
    } else if (!ready) els.input.placeholder = '服务未启动 — 点击左侧「启动服务」';
    else if (!selectedModel) els.input.placeholder = '未发现模型 — 请先到「模型」工作区添加 .gguf 模型';
    else els.input.placeholder = agent.builtin && agent.id === 'general' ? '输入消息，Enter 发送 · Shift+Enter 换行' : `和「${agent.name}」说点什么… Enter 发送`;

    if (toolRunning) els.composerHint.textContent = '正在处理…';
    else if (toolMode) els.composerHint.textContent = toolAttachBlocked ? '内置工具不支持附件 — 请移除附件或切换智能体' : '内置工具直接执行 · 不需要对话模型在线 · 结果自动保存';
    else if (visionBlocked) els.composerHint.textContent = '当前模型不支持图片 / 视频输入 — 请切换支持视觉的模型';
    else if (hasVideos && !els.input.value.trim()) els.composerHint.textContent = '视频已抽取关键帧 · Enter 可只发视频，或补充问题后发送';
    else if (hasImages && !els.input.value.trim()) els.composerHint.textContent = '图片已就绪 · Enter 可只发图片，或补充问题后发送';
    else if (hasAttachments && !els.input.value.trim()) els.composerHint.textContent = '附件已就绪 · Enter 可只发附件，或补充问题后发送';
    else els.composerHint.textContent = isStreaming ? '正在生成回复…' : '本地推理 · 对话仅保存在本机';
    if (els.btnOptimizeDraft) {
      els.btnOptimizeDraft.classList.toggle('is-active', els.input.value.trim().length > 0);
      els.btnOptimizeDraft.disabled = !!stream;
    }
    if (els.btnDraftOptOnline) els.btnDraftOptOnline.disabled = service.status !== 'running';

    const usable = (ready && !!selectedModel && !isStreaming && !toolAttachBlocked) || (toolMode && !isStreaming && !toolAttachBlocked);
    for (const card of els.suggestGrid.querySelectorAll('.suggest-card')) card.disabled = !usable;

    const modelReady = ready && !!selectedModel;
    const readySub = agent.desc ? agent.desc : '本地模型已就绪，所有对话只保存在这台电脑上。';
    if (toolMode) els.emptySub.textContent = agent.desc || readySub;
    else if (modelReady) els.emptySub.textContent = readySub;
    else if (ready) els.emptySub.textContent = '先到「模型」工作区选择存放 .gguf 的文件夹，回来就能开始对话。';
    else els.emptySub.textContent = '启动 llama 服务后，就能在这里和本地模型对话；也可以到「智能体」页选模型医生直接体检模型。';

    updateGenParams();
    renderThinkingControl();
    scheduleContextMeterUpdate(180);
  }

  // ------------------------------------------------------------------
  // 白瓷书桌：对话便签 / 智能体详情 / 模型侧栏 / 全局搜索
  // ------------------------------------------------------------------

  function shortModelLabel(id) {
    const raw = String(id || '').replace(/\.[^.]+$/, '');
    return raw.length > 26 ? raw.slice(0, 24) + '…' : raw;
  }

  function fmtTokensCompact(n) {
    const v = Number(n) || 0;
    if (v >= 1000000) return (v / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
    if (v >= 1000) return (v / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
    return String(Math.round(v));
  }

  function renderChatPeek() {
    if (!els.peekEmpty || !els.peekLive) return;
    const conv = activeConv();
    const hasMsgs = !!(conv && conv.messages && conv.messages.length);
    els.peekEmpty.hidden = hasMsgs;
    els.peekLive.hidden = !hasMsgs;
    if (els.chatHeadTitle) els.chatHeadTitle.textContent = conv && conv.title ? conv.title : '新对话';
    if (els.chatHeadKicker) els.chatHeadKicker.textContent = hasMsgs ? '当前对话' : '新对话';
    if (!hasMsgs) return;

    const agent = chatAgent();
    els.peekAgentName.textContent = agent.name || '通用助手';
    els.peekModelName.textContent = selectedModel ? shortModelLabel(selectedModel) : '未选择';
    els.peekModelName.title = selectedModel || '';
    els.peekThink.textContent = (els.modelPickerSub && els.modelPickerSub.textContent) || '跟随';

    const st = computeContextState();
    const u = st.usage;
    if (u.hasLimit) {
      els.peekCtx.textContent = core.formatContextLimit(u.limit);
      els.peekCtxText.textContent = `${u.pct}% · ${fmtTokensCompact(u.used)} / ${fmtTokensCompact(u.limit)}`;
      els.peekCtxFill.style.width = `${Math.max(0, Math.min(100, u.barPct))}%`;
    } else {
      els.peekCtx.textContent = '—';
      els.peekCtxText.textContent = '—';
      els.peekCtxFill.style.width = '0%';
    }

    const hw = hardwareInfo;
    if (hw && Number(hw.vramTotalMiB) > 0) {
      const total = Number(hw.vramTotalMiB);
      const free = Math.max(0, Number(hw.vramFreeMiB) || 0);
      const used = Math.max(0, total - free);
      els.peekVramText.textContent = `${(used / 1024).toFixed(1)} / ${(total / 1024).toFixed(1)} GB`;
      els.peekVramFill.style.width = `${Math.max(2, Math.min(100, (used / total) * 100))}%`;
    } else {
      els.peekVramText.textContent = '未读取';
      els.peekVramFill.style.width = '0%';
    }

    let speedText = '—';
    let noteText = '暂无消息，先开个话头吧。';
    if (stream && stream.meter) {
      try {
        const snap = stream.meter.snapshot();
        const tps = Number(snap.contentTps) || Number(snap.reasoningTps) || 0;
        if (tps > 0) speedText = `${tps.toFixed(1)} tok/s`;
      } catch {
        /* 忽略 */
      }
    }
    for (let i = conv.messages.length - 1; i >= 0; i--) {
      const m = conv.messages[i];
      if (!m || m.role !== 'assistant') continue;
      if (speedText === '—') {
        const tps = Number(m.contentTps) || Number(m.reasoningTps) || 0;
        if (tps > 0) speedText = `${tps.toFixed(1)} tok/s`;
      }
      const raw = String(m.content || '').replace(/```[\s\S]*?```/g, ' ').replace(/[#*`>|_]/g, '').replace(/\s+/g, ' ').trim();
      if (raw) {
        noteText = raw.length > 110 ? raw.slice(0, 108) + '…' : raw;
        break;
      }
    }
    els.peekSpeed.textContent = speedText;
    els.peekNote.textContent = noteText;
  }

  function renderModelPeek() {
    if (!els.modelPeekName) return;
    const loaded = (models || []).filter((m) => m && m.status === 'loaded');
    const cur = (models || []).find((m) => m && m.id === selectedModel) || loaded[0] || null;
    if (cur) {
      els.modelPeekName.textContent = shortModelLabel(cur.id);
      els.modelPeekName.title = cur.id;
      const mm = modelFileInfo(cur.id);
      els.modelPeekSub.textContent = mm && Number(mm.nativeCtx) > 0 ? `原生上下文 ${Number(mm.nativeCtx).toLocaleString('zh-CN')}` : cur.port ? `服务端口 ${cur.port}` : '本地 GGUF';
    } else {
      els.modelPeekName.textContent = '尚未加载';
      els.modelPeekName.title = '';
      els.modelPeekSub.textContent = '从左侧书架挑一本开始';
    }
    const hw = hardwareInfo;
    if (hw && Number(hw.vramTotalMiB) > 0) {
      const total = Number(hw.vramTotalMiB);
      const free = Math.max(0, Number(hw.vramFreeMiB) || 0);
      const used = Math.max(0, total - free);
      els.modelPeekVram.textContent = `空闲 ${(free / 1024).toFixed(1)} / ${(total / 1024).toFixed(1)} GB`;
      els.modelPeekVramFill.style.width = `${Math.max(2, Math.min(100, (used / total) * 100))}%`;
    } else {
      els.modelPeekVram.textContent = '未读取';
      els.modelPeekVramFill.style.width = '0%';
    }
    const st = computeContextState();
    const u = st.usage;
    els.modelPeekCtx.textContent = u.hasLimit ? core.formatContextLimit(u.limit) : '未设置';
    els.modelPeekLoaded.textContent = loaded.length ? `${loaded.length} 个已加载` : (service.status === 'running' ? '暂无' : '服务未启动');
  }

  function renderAgentPeek(agent) {
    if (!els.agentPeek) return;
    if (!agent) {
      els.agentPeek.innerHTML = '<div class="b-peekcard"><h4>智能体设定</h4><p>选中一张卡片，这里会显示它的简介、采样参数和示例问法。</p></div>';
      return;
    }
    const cats = AgentCore.AGENT_CATEGORIES || [];
    const cat = cats.find((c) => c.key === agent.category);
    const catLabel = cat ? cat.label : '智能体';
    const kind = agent.builtin ? '内置智能体' : agent.skill ? '已安装技能' : '自定义智能体';
    const esc = (s) => escapeHtmlLite(String(s == null ? '' : s));
    const temp = agent.temperature == null ? '跟随全局' : Number(agent.temperature).toFixed(2);
    const topP = agent.topP == null ? '跟随全局' : Number(agent.topP).toFixed(2);
    const maxTok = agent.maxTokens ? Number(agent.maxTokens).toLocaleString('zh-CN') : '跟随全局';
    const thinkMap = { auto: '跟随默认', off: '不思考', low: '低', medium: '中', high: '高' };
    const think = thinkMap[agent.thinking] || '跟随默认';
    const suggestions = Array.isArray(agent.suggestions) ? agent.suggestions.slice(0, 2) : [];
    const tags = [];
    if (isToolAgent(agent)) tags.push('<span class="b-tag jade">内置工具</span>');
    tags.push(`<span class="b-tag">${esc(catLabel)}</span>`);
    tags.push(`<span class="b-tag">${agent.builtin ? '内置' : '自定义'}</span>`);
    els.agentPeek.innerHTML =
      '<div class="b-peekcard">' +
      `<div class="big"><span class="b-aicon">${AgentCore.iconSvg(agent.icon, 20)}</span><div><h3>${esc(agent.name)}</h3><span>${esc(catLabel)} · ${kind}</span></div></div>` +
      `<p>${esc(agent.desc || '还没有写简介。')}</p>` +
      `<div class="sect"><h5>标签</h5><div class="b-tagrow">${tags.join('')}</div></div>` +
      `<div class="sect"><h5>采样参数</h5><div class="b-sampargs">` +
      `<div class="b-sarg"><span>温度</span><b>${esc(temp)}</b></div>` +
      `<div class="b-sarg"><span>Top P</span><b>${esc(topP)}</b></div>` +
      `<div class="b-sarg"><span>输出上限</span><b>${esc(maxTok)}</b></div>` +
      `<div class="b-sarg"><span>思考强度</span><b>${esc(think)}</b></div>` +
      `</div></div>` +
      (suggestions.length
        ? `<div class="sect"><h5>示例问法</h5>${suggestions.map((s) => `<div class="b-quote">${esc(s)}</div>`).join('')}</div>`
        : '') +
      `<div class="b-peek-acts">` +
      `<button class="b-btn primary" type="button" data-peek-act="start"><svg class="ic sm" aria-hidden="true"><use href="#i-chat"></use></svg>${isToolAgent(agent) ? '使用此工具' : '开始对话'}</button>` +
      `<button class="b-btn sm" type="button" data-peek-act="edit">${agent.builtin ? '调优' : '编辑'}</button>` +
      `<button class="b-btn sm" type="button" data-peek-act="copy">复制一份</button>` +
      `</div></div>`;
    els.agentPeek.dataset.agentId = agent.id;
  }

  function bindAgentPeekEvents() {
    if (!els.agentPeek || els.agentPeek.dataset.bound === '1') return;
    els.agentPeek.dataset.bound = '1';
    els.agentPeek.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-peek-act]');
      if (!btn) return;
      const id = els.agentPeek.dataset.agentId;
      if (!id) return;
      const act = btn.dataset.peekAct;
      const agent = agentById(id);
      if (act === 'start') startWithAgent(id);
      else if (act === 'edit') openAgentModal({ mode: 'edit', agent });
      else if (act === 'copy') openAgentModal({ mode: 'copy', source: agent });
    });
  }

  function isOverlayBlockingShortcuts() {
    return !!document.querySelector(
      '.modal-root:not([hidden]), #runParamsDrawer:not([hidden]), #draftOptPopover:not([hidden]), #inputCtxMenu:not([hidden]), #searchPalette:not([hidden]), #modelMenu:not([hidden]), #agentMenu:not([hidden])'
    );
  }

  // 键盘可达性：模态弹窗 / 全局搜索面板打开时，Tab 只在浮层内循环（焦点陷阱）。
  const FOCUSABLE_SELECTOR = [
    'a[href]',
    'button:not([disabled])',
    'input:not([disabled]):not([type="hidden"])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  // 浮层重渲染时保留焦点：状态轮询 / 列表刷新会清空并重建浮层内部节点，
  // 若焦点正在被重建的节点上，浏览器会把焦点丢回 <body>。重建前记录焦点语义，重建后找回对应节点。
  function captureOverlayFocus(box) {
    if (!box || box.hidden) return null;
    const a = document.activeElement;
    if (!a || !box.contains(a)) return null;
    if (a === box) return { self: true };
    const d = a.dataset || {};
    return {
      self: false,
      sig: {
        id: a.id || '',
        agentMenuSearch: !!d.agentMenuSearch,
        toggleGroup: d.toggleGroup || '',
        agent: d.agent || '',
        openSkills: !!d.openSkills,
        manageAgents: !!d.manageAgents,
        model: d.model || '',
        act: d.act || '',
        manage: !!(a.classList && a.classList.contains('m-manage')),
      },
    };
  }

  function restoreOverlayFocus(box, snap, fallback) {
    if (!snap || !box || box.hidden) return false;
    if (snap.self) {
      if (document.activeElement === box) return true;
      try {
        box.focus({ preventScroll: true });
      } catch {
        /* 忽略 */
      }
      return document.activeElement === box;
    }
    const s = snap.sig;
    let target = null;
    if (s) {
      if (s.id) target = document.getElementById(s.id);
      if (!target && s.agentMenuSearch) target = box.querySelector('[data-agent-menu-search]');
      if (!target && s.toggleGroup) target = Array.from(box.querySelectorAll('[data-toggle-group]')).find((n) => n.dataset.toggleGroup === s.toggleGroup) || null;
      if (!target && s.agent) target = Array.from(box.querySelectorAll('.am-item[data-agent]')).find((n) => n.dataset.agent === s.agent) || null;
      if (!target && s.openSkills) target = box.querySelector('[data-open-skills]');
      if (!target && s.manageAgents) target = box.querySelector('[data-manage-agents]');
      if (!target && s.manage) target = box.querySelector('.m-manage');
      if (!target && s.model) target = Array.from(box.querySelectorAll('.m-item[data-model]')).find((n) => n.dataset.model === s.model) || null;
      if (!target && s.act) target = Array.from(box.querySelectorAll('[data-act]')).find((n) => n.dataset.act === s.act && !n.disabled) || null;
    }
    if (target && (target.disabled || target.hidden || target.closest('[hidden]'))) target = null;
    if (!target && typeof fallback === 'function') target = fallback();
    if (!target) return false;
    if (target !== box && (target.hidden || target.closest('[hidden]'))) return false;
    try {
      target.focus({ preventScroll: true });
    } catch {
      return false;
    }
    return document.activeElement === target;
  }

  /**
   * 当前最上层需要圈定焦点的浮层：
   *   1) 模态层：全局搜索面板 → 任意可见的 .modal-root 对话框主体
   *   2) 非模态浮层（按视觉/交互层级从内到外）：思考设置子菜单 → 模型与思考面板 → 技能菜单 → 输入框编辑菜单 → 草稿优化浮层
   */
  function activeFocusTrapContainer() {
    const palette = els.searchPalette;
    if (palette && !palette.hidden) return palette;
    const root = document.querySelector('.modal-root:not([hidden])');
    if (root) return root.querySelector('[role="dialog"]') || root.querySelector('.modal') || root;
    if (els.thinkingMenu && !els.thinkingMenu.hidden) return els.thinkingMenu;
    if (els.modelMenu && !els.modelMenu.hidden) return els.modelMenu;
    if (els.agentMenu && !els.agentMenu.hidden) return els.agentMenu;
    const ctxMenu = document.getElementById('inputCtxMenu');
    if (ctxMenu && !ctxMenu.hidden) return ctxMenu;
    if (els.draftOptPopover && !els.draftOptPopover.hidden) return els.draftOptPopover;
    return null;
  }

  function trapFocusInOverlay(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const box = activeFocusTrapContainer();
    if (!box) return;
    const items = Array.from(box.querySelectorAll(FOCUSABLE_SELECTOR)).filter((el) => {
      if (el.hidden || el.closest('[hidden]')) return false;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 1 && rect.height > 1;
    });
    if (!items.length) {
      e.preventDefault();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (!box.contains(active)) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
      return;
    }
    if (e.shiftKey && active === first) {
      e.preventDefault();
      last.focus();
      return;
    }
    if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  }

  let searchPaletteLastFocus = null;

  function openSearchPalette() {
    if (!els.searchPalette) return;
    if (document.querySelector('.modal-root:not([hidden]), #runParamsDrawer:not([hidden])')) return;
    closeModelMenu();
    closeAgentMenu();
    closeDraftOptPopover();
    closeInputCtxMenu();
    const prevFocus = document.activeElement;
    searchPaletteLastFocus = prevFocus && prevFocus !== document.body ? prevFocus : null;
    els.searchPalette.hidden = false;
    if (els.searchScrim) els.searchScrim.hidden = false;
    if (els.searchPaletteInput) {
      els.searchPaletteInput.value = '';
      setTimeout(() => els.searchPaletteInput.focus(), 0);
    }
    renderSearchPalette('');
  }

  function closeSearchPalette() {
    if (!els.searchPalette || els.searchPalette.hidden) return;
    els.searchPalette.hidden = true;
    if (els.searchScrim) els.searchScrim.hidden = true;
    const back = searchPaletteLastFocus;
    searchPaletteLastFocus = null;
    if (back && document.contains(back) && !back.closest('[hidden]') && typeof back.focus === 'function') {
      try {
        back.focus();
      } catch {
        /* 忽略 */
      }
    }
  }

  function renderSearchPalette(rawQuery) {
    if (!els.searchPaletteResults) return;
    const q = String(rawQuery || '').trim().toLowerCase();
    const items = [];
    const convs = conversations
      .filter((c) => !q || String(c.title || '').toLowerCase().includes(q) || (c.messages || []).some((m) => m && String(m.content || '').toLowerCase().includes(q)))
      .slice(0, 6);
    for (const c of convs) {
      items.push({ kind: 'conv', id: c.id, group: '会话', title: c.title || '新对话', sub: `${(c.messages || []).length} 条消息`, icon: 'i-chat' });
    }
    const agents = allAgents()
      .filter((a) => !q || `${a.name || ''} ${a.desc || ''}`.toLowerCase().includes(q))
      .slice(0, 6);
    for (const a of agents) {
      items.push({ kind: 'agent', id: a.id, group: '智能体', title: a.name, sub: a.desc || '智能体', icon: 'i-robot' });
    }
    const skills = (installedSkills || [])
      .filter((s) => !q || `${s.name || ''} ${s.desc || ''}`.toLowerCase().includes(q))
      .slice(0, 6);
    for (const s of skills) {
      items.push({ kind: 'skill', id: s.id, group: '技能', title: s.name, sub: s.desc || '已安装技能', icon: 'i-book-open' });
    }
    const modelList = (models || []).filter((m) => m && (!q || String(m.id || '').toLowerCase().includes(q))).slice(0, 6);
    for (const m of modelList) {
      items.push({ kind: 'model', id: m.id, group: '模型', title: shortModelLabel(m.id), sub: m.status === 'loaded' ? '已加载' : m.status === 'loading' ? '加载中' : '本地文件', icon: 'i-cube' });
    }
    searchPaletteItems = items;
    searchPaletteIndex = 0;
    els.searchPaletteResults.textContent = '';
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'b-sp-group';
      empty.textContent = q ? '没有找到匹配的会话、智能体、技能或模型' : '还没有可搜索的内容';
      els.searchPaletteResults.append(empty);
      return;
    }
    let lastGroup = '';
    const frag = document.createDocumentFragment();
    const kindAction = { conv: '打开对话', agent: '查看智能体', skill: '查看技能', model: '去模型页' };
    items.forEach((it, idx) => {
      if (it.group !== lastGroup) {
        const g = document.createElement('div');
        g.className = 'b-sp-group';
        g.textContent = it.group;
        frag.append(g);
        lastGroup = it.group;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'b-sp-item' + (idx === 0 ? ' is-active' : '');
      btn.dataset.kind = it.kind;
      btn.dataset.id = it.id;
      btn.innerHTML = `<span class="ico"><svg class="ic sm" aria-hidden="true"><use href="#${it.icon}"></use></svg></span><b></b><span class="sub"></span><em>${kindAction[it.kind] || '打开'}</em>`;
      btn.querySelector('b').textContent = it.title;
      btn.querySelector('.sub').textContent = it.sub;
      frag.append(btn);
    });
    els.searchPaletteResults.append(frag);
    els.searchPaletteResults.onmouseover = (e) => {
      const row = e.target && e.target.closest ? e.target.closest('.b-sp-item') : null;
      if (!row) return;
      const nodes = Array.from(els.searchPaletteResults.querySelectorAll('.b-sp-item'));
      const idx = nodes.indexOf(row);
      if (idx >= 0 && idx !== searchPaletteIndex) {
        searchPaletteIndex = idx;
        nodes.forEach((n, i) => n.classList.toggle('is-active', i === searchPaletteIndex));
      }
    };
  }

  function moveSearchPaletteSelection(delta) {
    const nodes = Array.from(els.searchPaletteResults.querySelectorAll('.b-sp-item'));
    if (!nodes.length) return;
    searchPaletteIndex = (searchPaletteIndex + delta + nodes.length) % nodes.length;
    nodes.forEach((n, i) => n.classList.toggle('is-active', i === searchPaletteIndex));
    nodes[searchPaletteIndex].scrollIntoView({ block: 'nearest' });
  }

  function onSearchPaletteKeydown(e) {
    if (isImeComposing(e)) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveSearchPaletteSelection(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveSearchPaletteSelection(-1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const item = searchPaletteItems[searchPaletteIndex];
      if (item) activateSearchResult(item.kind, item.id);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeSearchPalette();
    }
  }

  function activateSearchResult(kind, id) {
    closeSearchPalette();
    if (kind === 'conv') {
      convQuery = '';
      if (els.convSearch) els.convSearch.value = '';
      if (els.btnConvSearchClear) els.btnConvSearchClear.hidden = true;
      renderConversations();
      switchView('chat');
      selectConversation(id);
    } else if (kind === 'agent') {
      agentQuery = '';
      agentFilter = 'all';
      agentCategory = 'all';
      try {
        storageSet(STORAGE_AGENT_CAT, 'all');
      } catch {
        /* 忽略 */
      }
      if (els.agentSearch) els.agentSearch.value = '';
      if (els.agentFilter) {
        els.agentFilter.querySelectorAll('.filter-chip').forEach((c) => c.classList.toggle('is-on', c.dataset.filter === 'all'));
      }
      selectedCardAgentId = id;
      switchView('agents');
      renderAgentsView();
      requestAnimationFrame(() => {
        const card = els.agentsGrid && els.agentsGrid.querySelector(`.agent-card[data-id="${CSS.escape(id)}"]`);
        if (card) {
          card.scrollIntoView({ block: 'center', behavior: 'smooth' });
          card.classList.add('is-flash');
          setTimeout(() => card.classList.remove('is-flash'), 1400);
        }
      });
    } else if (kind === 'skill') {
      openSkillPreview(id);
    } else if (kind === 'model') {
      modelQuery = '';
      modelFilter = 'all';
      if (els.modelFilterInput) els.modelFilterInput.value = '';
      if (els.modelFilterBar) {
        els.modelFilterBar.querySelectorAll('[data-mfilter]').forEach((c) => c.classList.toggle('is-on', c.dataset.mfilter === 'all'));
      }
      switchView('models');
      setModelCenterTab('local');
      renderModelsView();
      requestAnimationFrame(() => {
        const card = els.modelsGrid.querySelector(`.model-card[data-id="${CSS.escape(id)}"]`);
        if (card) {
          card.scrollIntoView({ block: 'center', behavior: 'smooth' });
          card.classList.add('is-flash');
          setTimeout(() => card.classList.remove('is-flash'), 1400);
        }
      });
    }
  }

  // ------------------------------------------------------------------
  // 消息渲染
  // ------------------------------------------------------------------

  const PERF_TITLE = '思考速度 / 正文速度（tok/s） · 模型加载与一次预热耗时 · 首字耗时（正文首个 token，从加载/预热完成后开始计；≥15 秒通常因首轮长上下文冷 prefill） · 思考首字耗时（首个思考 token） · 本轮耗时';

  function round1(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.round(n * 10) / 10 : null;
  }

  function syncStatsToMsg(msg, st, startedAt) {
    if (!msg || !st) return;
    msg.reasoningTokens = Math.max(0, Math.round(Number(st.reasoningTokens) || 0));
    msg.contentTokens = Math.max(0, Math.round(Number(st.contentTokens) || 0));
    msg.reasoningTps = round1(st.reasoningTps);
    msg.contentTps = round1(st.contentTps);
    msg.reasoningApprox = !!st.reasoningApprox;
    msg.contentApprox = !!st.contentApprox;
    msg.reasoningInterrupted = !!st.reasoningInterrupted;
    msg.reasoningDone = !!st.reasoningDone;
    if (st.firstReasoningAt > 0) msg.thinkingFirstMs = Math.max(0, Math.round(st.firstReasoningAt - startedAt));
    if (st.firstContentAt > 0) msg.ttftMs = Math.max(0, Math.round(st.firstContentAt - startedAt));
  }

  function reasoningStatsText(msg, isLive) {
    if (!msg) return '';
    const tokens = Number(msg.reasoningTokens) || 0;
    const hasTps = msg.reasoningTps > 0;
    if (!tokens && !hasTps) return '';
    const speed = hasTps ? `${core.formatTps(msg.reasoningTps, msg.reasoningApprox)} tok/s` : '';
    if (isLive && !msg.reasoningDone) {
      const parts = ['思考中'];
      if (speed) parts.push(speed);
      if (tokens > 0) parts.push(`已思考 ${core.formatTokenCount(tokens)} tokens`);
      return parts.join(' · ');
    }
    const parts = [msg.reasoningInterrupted ? '思考已停止' : '思考完成'];
    if (speed) parts.push(speed);
    if (tokens > 0) parts.push(`${core.formatTokenCount(tokens)} tokens`);
    return parts.join(' · ');
  }

  function perfText(msg, isStreaming) {
    if (!msg || msg.toolPending || msg.toolData) return '';
    const segs = [];
    if (msg.reasoningTps > 0) segs.push(`思考 ${core.formatTps(msg.reasoningTps, msg.reasoningApprox)} tok/s`);
    const hasContent = !!msg.content || msg.contentTokens > 0;
    const bodyTps = msg.contentTps > 0 ? msg.contentTps : (hasContent && msg.tps > 0 ? msg.tps : null);
    if (bodyTps > 0) segs.push(`正文 ${core.formatTps(bodyTps, msg.contentApprox && msg.contentTps > 0)} tok/s`);
    if (msg.loadMs >= 1000) segs.push(`加载 ${(Number(msg.loadMs) / 1000).toFixed(1)}s`);
    if (msg.warmMs >= 500) segs.push(`预热 ${(Number(msg.warmMs) / 1000).toFixed(1)}s`);
    if (msg.ttftMs > 0) {
      const firstAnyMs = Number(msg.thinkingFirstMs) > 0 ? Number(msg.thinkingFirstMs) : Number(msg.ttftMs);
      segs.push(`首字 ${(Number(msg.ttftMs) / 1000).toFixed(1)}s${firstAnyMs >= 15000 ? '（首轮冷 prefill）' : ''}`);
    }
    if (msg.thinkingFirstMs > 0) segs.push(`思考首字 ${(Number(msg.thinkingFirstMs) / 1000).toFixed(1)}s`);
    if (!isStreaming && msg.totalMs > 0) segs.push(`用时 ${(Number(msg.totalMs) / 1000).toFixed(1)}s`);
    return segs.join(' · ');
  }

  function updatePerfEl(el, msg, isStreaming) {
    if (!el) return;
    const txt = perfText(msg, isStreaming);
    if (el.textContent !== txt) el.textContent = txt;
    el.hidden = !txt;
    el.title = PERF_TITLE;
  }

  function buildReasoningEl(text, statsText) {
    const d = document.createElement('details');
    d.className = 'reasoning';
    const s = document.createElement('summary');
    const label = document.createElement('span');
    label.className = 'reasoning-label';
    label.textContent = '思考过程';
    const stats = document.createElement('span');
    stats.className = 'reasoning-stats mono';
    if (statsText) {
      stats.textContent = statsText;
      stats.title = statsText;
    } else {
      stats.hidden = true;
    }
    s.append(label, stats);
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

  function isImageAttachment(att) {
    if (!att || typeof att !== 'object') return false;
    return att.kind === 'image' || (!att.kind && !!att.imageId && typeof att.content !== 'string');
  }

  function isVideoAttachment(att) {
    return !!(att && typeof att === 'object' && att.kind === 'video');
  }

  function videoFrameIds(att) {
    if (!att) return [];
    if (Array.isArray(att.frameIds)) return att.frameIds.filter(Boolean);
    if (Array.isArray(att.frames)) return att.frames.map((f) => (f && f.imageId) || '').filter(Boolean);
    return [];
  }

  async function loadImageDataUrl(imageId) {
    const id = String(imageId || '');
    if (!id) return '';
    if (imageDataUrlCache.has(id)) return imageDataUrlCache.get(id);
    if (!api.loadImage) return '';
    try {
      const r = await api.loadImage(id);
      if (r && r.ok && typeof r.dataUrl === 'string' && r.dataUrl) {
        imageDataUrlCache.set(id, r.dataUrl);
        return r.dataUrl;
      }
    } catch {
      /* 读取失败按缺失处理 */
    }
    return '';
  }

  // ------------------------------------------------------------------
  // v4.3 视频识别：主进程落盘视频，渲染层用 <video> + <canvas> 抽关键帧为 JPEG，
  // 帧图片再走图片通道持久化，以多张 image_url 随消息送入视觉模型（不依赖 ffmpeg）
  // ------------------------------------------------------------------
  const VIDEO_FRAME_MAX_EDGE = 768;
  const STORAGE_VIDEO_MODE = 'llamaLauncher.videoSamplingMode.v1';
  const hydratingMedia = new Set();
  const VideoSampling = window.VideoSampling;

  function videoSamplingMode() {
    try {
      return localStorage.getItem(STORAGE_VIDEO_MODE) === 'fine' ? 'fine' : 'adaptive';
    } catch {
      return 'adaptive';
    }
  }

  function throwIfAborted(signal) {
    if (signal && signal.aborted) {
      const err = new Error('已取消');
      err.aborted = true;
      throw err;
    }
  }

  let mediaTaskEl = null;
  let mediaTaskCancelHandler = null;

  /** 视频分析进度条（可取消） */
  function beginMediaTask(initialText) {
    const jobId = `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const controller = new AbortController();
    const box = $('mediaTask');
    const text = $('mediaTaskText');
    const bar = $('mediaTaskBar');
    const cancelBtn = $('btnMediaTaskCancel');
    mediaTaskEl = box;
    if (box) box.hidden = false;
    const update = (percent, label) => {
      if (label && text) text.textContent = label;
      const p = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
      if (bar) bar.style.width = `${p}%`;
      if (box) box.setAttribute('aria-valuenow', String(p));
    };
    update(3, initialText || '正在分析视频画面…');
    if (mediaTaskCancelHandler && cancelBtn) cancelBtn.removeEventListener('click', mediaTaskCancelHandler);
    mediaTaskCancelHandler = () => {
      try { controller.abort(); } catch {}
      if (api.mediaJobCancel) api.mediaJobCancel(jobId).catch(() => {});
      update(100, '正在取消…');
    };
    if (cancelBtn) cancelBtn.addEventListener('click', mediaTaskCancelHandler);
    return {
      jobId,
      signal: controller.signal,
      update,
      close() {
        if (cancelBtn && mediaTaskCancelHandler) cancelBtn.removeEventListener('click', mediaTaskCancelHandler);
        mediaTaskCancelHandler = null;
        if (box && box === mediaTaskEl) box.hidden = true;
        if (mediaTaskEl === box) mediaTaskEl = null;
      }
    };
  }

  function fmtVideoDuration(sec) {
    const n = Number(sec);
    if (!Number.isFinite(n) || n <= 0) return '时长未知';
    if (n < 60) return `${n.toFixed(1)} 秒`;
    const m = Math.floor(n / 60);
    const s = Math.round(n % 60);
    return `${m} 分 ${s} 秒`;
  }

  function videoBlobFromIpc(raw) {
    if (!raw) return null;
    if (raw instanceof Uint8Array) return raw;
    if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
    if (raw.type === 'Buffer' && Array.isArray(raw.data)) return new Uint8Array(raw.data);
    if (Array.isArray(raw)) return new Uint8Array(raw);
    return null;
  }

  function waitVideoFrameReady(video) {
    if (video.readyState >= 2) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        video.removeEventListener('loadeddata', onReady);
        video.removeEventListener('canplay', onReady);
        video.removeEventListener('error', onErr);
        if (err) reject(err);
        else resolve();
      };
      const onReady = () => finish(null);
      const onErr = () => finish(new Error('无法解码该视频（仅支持 H.264 / VP8 / VP9 / AV1 等内建编码）'));
      const timer = setTimeout(() => finish(new Error('读取视频首帧超时')), 8000);
      video.addEventListener('loadeddata', onReady);
      video.addEventListener('canplay', onReady);
      video.addEventListener('error', onErr);
    });
  }

  function seekVideoTo(video, t) {
    return new Promise((resolve, reject) => {
      if (Math.abs((Number(video.currentTime) || 0) - t) < 0.002) {
        // duration 未知或首帧就是 0s 时，浏览器可能不会派发 seeked，等首帧就绪即可
        waitVideoFrameReady(video).then(() => requestAnimationFrame(() => resolve()), reject);
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        video.removeEventListener('seeked', onSeeked);
        reject(new Error('视频跳帧超时'));
      }, 8000);
      const onSeeked = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      video.addEventListener('seeked', onSeeked);
      try {
        video.currentTime = t;
      } catch (err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        video.removeEventListener('seeked', onSeeked);
        reject(err);
      }
    });
  }

  function extractVideoFramesFromSource(srcURL, options) {
    const opts = options && typeof options === 'object' ? options : {};
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
    const signal = opts.signal || null;
    const mode = opts.mode || videoSamplingMode();
    return new Promise((resolve, reject) => {
      const video = document.createElement('video');
      video.preload = 'auto';
      video.muted = true;
      video.playsInline = true;
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        try {
          video.removeAttribute('src');
          video.load();
        } catch {}
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const onAbort = () => {
        const err = new Error('已取消');
        err.aborted = true;
        fail(err);
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      const timer = setTimeout(() => fail(new Error('读取视频超时（视频编码可能不受支持）')), 45000);
      video.addEventListener('error', () => fail(new Error('浏览器无法解码该视频（可能为 HEVC / ProRes / MKV 等格式）')));
      video.addEventListener('loadedmetadata', async () => {
        try {
          throwIfAborted(signal);
          const vw = Number(video.videoWidth) || 0;
          const vh = Number(video.videoHeight) || 0;
          if (!vw || !vh) {
            fail(new Error('无法读取视频画面尺寸'));
            return;
          }
          if (!Number.isFinite(video.duration) || video.duration <= 0) {
            // MediaRecorder / 屏幕录制生成的 WebM 常见 duration=Infinity：先跳到极大时间逼出真实时长
            await new Promise((resolve) => {
              let done = false;
              const finish = () => {
                if (done) return;
                done = true;
                video.removeEventListener('durationchange', onDur);
                clearTimeout(timer);
                resolve();
              };
              const onDur = () => {
                if (Number.isFinite(video.duration) && video.duration > 0) finish();
              };
              const timer = setTimeout(finish, 1600);
              video.addEventListener('durationchange', onDur);
              try {
                video.currentTime = 1e7;
              } catch {
                finish();
              }
            });
          }
          throwIfAborted(signal);
          const rawDur = Number(video.duration);
          const duration = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 0;
          let times = [0];
          let sampling = { mode: 'uniform', budget: 1, probes: 1, sceneCuts: [] };
          if (duration > 0) {
            const pCount = VideoSampling.probeCount(duration);
            const pTimes = VideoSampling.probeTimes(duration, pCount);
            const probeCanvas = document.createElement('canvas');
            probeCanvas.width = 64;
            probeCanvas.height = 36;
            const pctx = probeCanvas.getContext('2d', { willReadFrequently: true });
            const features = [];
            for (let i = 0; i < pTimes.length; i++) {
              throwIfAborted(signal);
              onProgress(5 + Math.round((i / pTimes.length) * 50), `分析画面变化 ${i + 1}/${pTimes.length}`);
              await seekVideoTo(video, pTimes[i]);
              throwIfAborted(signal);
              pctx.drawImage(video, 0, 0, 64, 36);
              const img = pctx.getImageData(0, 0, 64, 36);
              features.push(VideoSampling.extractFeature(img.data, 64, 36));
            }
            throwIfAborted(signal);
            const plan = VideoSampling.planSampling({ duration, probeTimes: pTimes, features, mode });
            times = plan.times;
            sampling = { mode: plan.mode, budget: plan.budget, probes: plan.probes, sceneCuts: plan.sceneCuts };
          }
          const scale = Math.min(1, VIDEO_FRAME_MAX_EDGE / Math.max(vw, vh));
          const cw = Math.max(1, Math.round(vw * scale));
          const ch = Math.max(1, Math.round(vh * scale));
          const canvas = document.createElement('canvas');
          canvas.width = cw;
          canvas.height = ch;
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('无法创建视频抽帧画布');
          const frames = [];
          for (let i = 0; i < times.length; i++) {
            throwIfAborted(signal);
            const t = times[i];
            onProgress(58 + Math.round(((i + 1) / times.length) * 38), `提取关键帧 ${i + 1}/${times.length}`);
            await seekVideoTo(video, t);
            throwIfAborted(signal);
            await new Promise((r) => requestAnimationFrame(r));
            ctx.drawImage(video, 0, 0, cw, ch);
            const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.84));
            if (!blob) throw new Error('视频帧编码失败');
            const bytes = new Uint8Array(await blob.arrayBuffer());
            if (!bytes.length) throw new Error('视频帧内容为空');
            frames.push({ ts: t, bytes, width: cw, height: ch });
          }
          if (settled) return;
          settled = true;
          onProgress(98, '保存关键帧');
          cleanup();
          resolve({ duration, width: vw, height: vh, frames, sampling, engine: 'browser' });
        } catch (err) {
          fail(err);
        }
      });
      try {
        video.src = srcURL;
      } catch (err) {
        fail(err);
      }
    });
  }

  // v4.5：ffmpeg 兜底路径——主进程负责探针/抽帧，渲染层只解码小图计算画面变化并复用同一套采样决策
  async function featuresFromJpegBytes(list) {
    const out = [];
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 36;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    for (const raw of list || []) {
      const bytes = videoBlobFromIpc(raw);
      if (!bytes || !bytes.length) continue;
      const blob = new Blob([bytes], { type: 'image/jpeg' });
      let bmp = null;
      try {
        bmp = await createImageBitmap(blob);
        ctx.drawImage(bmp, 0, 0, 64, 36);
        const img = ctx.getImageData(0, 0, 64, 36);
        out.push(VideoSampling.extractFeature(img.data, 64, 36));
      } catch {
        /* 跳过损坏探针帧 */
      } finally {
        if (bmp && bmp.close) {
          try { bmp.close(); } catch {}
        }
      }
    }
    return out;
  }

  async function extractVideoFramesWithFfmpeg(desc, opts) {
    const o = opts || {};
    const onProgress = typeof o.onProgress === 'function' ? o.onProgress : () => {};
    const signal = o.signal || null;
    if (!api.ffmpegProbeFrames || !api.ffmpegExtractFrames) throw new Error('当前版本不支持 ffmpeg 兜底');
    const mode = o.mode || videoSamplingMode();
    onProgress(4, '浏览器无法解码，切换 ffmpeg 引擎…');
    const meta = await api.ffmpegProbeVideo({ videoId: desc.videoId });
    throwIfAborted(signal);
    if (!meta || !meta.ok) throw new Error((meta && meta.error) || 'ffmpeg 无法读取该视频');
    const duration = Number(meta.duration) || 0;
    let sampling = { mode: 'uniform', budget: 1, probes: 1, sceneCuts: [] };
    let times = [duration > 0 ? duration * 0.2 : 0];
    if (duration > 0) {
      const pCount = Math.min(64, VideoSampling.probeCount(duration));
      const pTimes = VideoSampling.probeTimes(duration, pCount);
      onProgress(10, `ffmpeg 分析画面变化（${pCount} 个采样点）…`);
      const probeRes = await api.ffmpegProbeFrames({
        videoId: desc.videoId,
        duration,
        width: meta.width,
        height: meta.height,
        count: pCount,
        jobId: o.jobId
      });
      throwIfAborted(signal);
      if (!probeRes || !probeRes.ok) {
        if (probeRes && /取消/.test(probeRes.error || '')) {
          const err = new Error('已取消');
          err.aborted = true;
          throw err;
        }
        throw new Error((probeRes && probeRes.error) || 'ffmpeg 探针抽帧失败');
      }
      onProgress(45, '计算镜头切换点…');
      const features = await featuresFromJpegBytes(probeRes.frames || []);
      const plan = VideoSampling.planSampling({ duration, probeTimes: pTimes.slice(0, features.length || pTimes.length), features, mode });
      times = plan.times;
      sampling = { mode: plan.mode, budget: plan.budget, probes: features.length || pTimes.length, sceneCuts: plan.sceneCuts };
    }
    onProgress(55, `ffmpeg 抽取 ${times.length} 帧关键帧…`);
    const frameRes = await api.ffmpegExtractFrames({
      videoId: desc.videoId,
      times,
      maxEdge: VIDEO_FRAME_MAX_EDGE,
      jobId: o.jobId
    });
    throwIfAborted(signal);
    if (!frameRes || !frameRes.ok) {
      if (frameRes && /取消/.test(frameRes.error || '')) {
        const err = new Error('已取消');
        err.aborted = true;
        throw err;
      }
      throw new Error((frameRes && frameRes.error) || 'ffmpeg 抽帧失败');
    }
    const frames = [];
    for (const fr of frameRes.frames || []) {
      const bytes = videoBlobFromIpc(fr.bytes);
      if (!bytes || !bytes.length) continue;
      frames.push({ ts: Number(fr.ts) || 0, bytes });
    }
    if (!frames.length) throw new Error('ffmpeg 未抽取到有效画面');
    onProgress(96, '保存关键帧');
    return {
      duration,
      width: Number(meta.width) || 0,
      height: Number(meta.height) || 0,
      frames,
      sampling,
      engine: 'ffmpeg',
      codec: meta.codec || ''
    };
  }

  async function hydrateVideoAttachment(desc, hooks) {
    if (!desc || desc.kind !== 'video') return desc;
    if (!desc.videoId) throw new Error('视频标识缺失');
    if (!api.loadVideoData) throw new Error('当前版本不支持视频读取');
    if (!api.importImageData) throw new Error('当前版本不支持视频帧保存');
    const h = hooks && typeof hooks === 'object' ? hooks : {};
    const onProgress = typeof h.onProgress === 'function' ? h.onProgress : () => {};
    const signal = h.signal || null;
    hydratingMedia.add(desc.videoId);
    try {
      const loaded = await api.loadVideoData(desc.videoId);
      if (!loaded || !loaded.ok) throw new Error((loaded && loaded.error) || '读取视频失败');
      let srcURL = '';
      let blobURL = '';
      const bytes = videoBlobFromIpc(loaded.bytes);
      if (bytes && bytes.length) {
        const blob = new Blob([bytes], { type: loaded.mime || desc.mime || 'video/mp4' });
        blobURL = URL.createObjectURL(blob);
        srcURL = blobURL;
      } else if (typeof loaded.dataUrl === 'string' && loaded.dataUrl) {
        srcURL = loaded.dataUrl;
      }
      if (!srcURL) throw new Error('视频内容为空');
      let extracted = null;
      let browserError = null;
      onProgress(3, '浏览器解码视频…');
      try {
        extracted = await extractVideoFramesFromSource(srcURL, {
          mode: h.mode || videoSamplingMode(),
          onProgress: (p, txt) => onProgress(Math.round(p * 0.85), txt),
          signal
        });
      } catch (err) {
        if (err && err.aborted) throw err;
        browserError = err;
      } finally {
        if (blobURL) {
          try { URL.revokeObjectURL(blobURL); } catch {}
        }
      }
      if (!extracted) {
        throwIfAborted(signal);
        try {
          extracted = await extractVideoFramesWithFfmpeg(desc, {
            mode: h.mode || videoSamplingMode(),
            onProgress: (p, txt) => onProgress(Math.max(60, Math.round(p * 0.92)), txt),
            signal,
            jobId: h.jobId
          });
        } catch (err) {
          if (err && err.aborted) throw err;
          const base = (browserError && browserError.message) || '浏览器解码失败';
          throw new Error(`${base}；ffmpeg 兜底也失败：${(err && err.message) || err}。请在「设置 → 媒体与缓存」配置 ffmpeg`);
        }
      }
      throwIfAborted(signal);
      const baseName = String(desc.name || '视频').replace(/\.[^.]+$/, '');
      const frames = [];
      for (let i = 0; i < extracted.frames.length; i++) {
        throwIfAborted(signal);
        const fr = extracted.frames[i];
        onProgress(88 + Math.round(((i + 1) / extracted.frames.length) * 10), `保存关键帧 ${i + 1}/${extracted.frames.length}`);
        const imported = await api.importImageData({
          name: `${baseName}-frame${i + 1}.jpg`,
          dataBase64: bytesToBase64(fr.bytes)
        });
        if (!imported || !imported.ok || !imported.file) throw new Error((imported && imported.error) || '视频帧保存失败');
        frames.push({
          imageId: imported.file.imageId,
          dataUrl: imported.file.dataUrl,
          ts: Number(Number(fr.ts || 0).toFixed(2))
        });
      }
      return {
        ...desc,
        kind: 'video',
        duration: extracted.duration,
        width: extracted.width,
        height: extracted.height,
        frames,
        sampling: extracted.sampling,
        engine: extracted.engine || 'browser'
      };
    } finally {
      hydratingMedia.delete(desc.videoId);
    }
  }

  async function prepareIncomingFiles(files, rejected) {
    const list = Array.isArray(files) ? files : [];
    const rejectedList = Array.isArray(rejected) ? rejected.filter(Boolean).map(String) : [];
    const ready = [];
    for (const f of list) {
      if (f && f.kind === 'video') {
        const task = beginMediaTask(`正在分析视频「${f.name || '视频'}」…`);
        try {
          ready.push(await hydrateVideoAttachment(f, {
            signal: task.signal,
            jobId: task.jobId,
            onProgress: (p, txt) => task.update(p, txt)
          }));
        } catch (err) {
          const aborted = task.signal.aborted || /已取消/.test((err && err.message) || '');
          rejectedList.push(`${(f && f.name) || '视频'}：${aborted ? '已取消' : (err && err.message) || err}`);
          if (aborted) {
            task.close();
            scheduleMediaCleanup(2000);
            break;
          }
          scheduleMediaCleanup(2000);
        } finally {
          task.close();
        }
      } else {
        ready.push(f);
      }
    }
    if (rejectedList.length) scheduleMediaCleanup(2000);
    return { files: ready, rejected: rejectedList };
  }

  // ==================================================================
  // v4.6 本地音轨转写（WebAudio 解码 / 16k PCM16 / 5 分钟切片 / whisper-cli）
  // ==================================================================

  const TRANSCRIBE_CHUNK_SEC = 300;
  const TRANSCRIBE_OVERLAP_SEC = 1;
  const TRANSCRIBE_MAX_SEC = 1800;
  const TRANSCRIPT_MAX_CHARS = 6000;
  let transcribeRunning = false;
  let transcribeDownloadProgress = null;
  let whisperDownloadBusy = false;

  function encodeWavPcm16(pcm, sampleRate) {
    const sr = sampleRate || 16000;
    const n = pcm.length;
    const out = new Uint8Array(44 + n * 2);
    const dv = new DataView(out.buffer);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) out[off + i] = s.charCodeAt(i); };
    writeStr(0, 'RIFF');
    dv.setUint32(4, 36 + n * 2, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true);
    dv.setUint16(22, 1, true);
    dv.setUint32(24, sr, true);
    dv.setUint32(28, sr * 2, true);
    dv.setUint16(32, 2, true);
    dv.setUint16(34, 16, true);
    writeStr(36, 'data');
    dv.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) {
      const s = Math.max(-1, Math.min(1, pcm[i]));
      dv.setInt16(44 + i * 2, s < 0 ? Math.round(s * 32768) : Math.round(s * 32767), true);
    }
    return out;
  }

  function parseWavPcm16Bytes(u8) {
    if (!u8 || u8.length < 44) return { ok: false, error: 'WAV 数据为空' };
    const tag = String.fromCharCode(u8[0], u8[1], u8[2], u8[3]);
    if (tag !== 'RIFF') return { ok: false, error: '不是有效的 WAV 数据' };
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let pos = 12;
    let channels = 0;
    let sr = 0;
    let bits = 0;
    let dataOff = -1;
    let dataLen = 0;
    while (pos + 8 <= u8.length) {
      const id = String.fromCharCode(u8[pos], u8[pos + 1], u8[pos + 2], u8[pos + 3]);
      const size = dv.getUint32(pos + 4, true);
      const body = pos + 8;
      if (id === 'fmt ') {
        channels = dv.getUint16(body + 2, true);
        sr = dv.getUint32(body + 4, true);
        bits = dv.getUint16(body + 14, true);
      } else if (id === 'data') {
        dataOff = body;
        dataLen = Math.min(size, u8.length - body);
        break;
      }
      pos = body + size + (size % 2);
    }
    if (dataOff < 0 || channels !== 1 || sr !== 16000 || bits !== 16) {
      return { ok: false, error: `音频格式不受支持（${sr || '?'}Hz / ${channels || '?'} 声道 / ${bits || '?'}bit）` };
    }
    const n = Math.floor(dataLen / 2);
    const pcm = new Float32Array(n);
    for (let i = 0; i < n; i++) pcm[i] = dv.getInt16(dataOff + i * 2, true) / 32768;
    return { ok: true, pcm, duration: n / 16000 };
  }

  function slicePcmForTranscription(pcm, sr) {
    const total = pcm.length;
    const maxSamples = Math.min(total, TRANSCRIBE_MAX_SEC * sr);
    const truncated = total > maxSamples;
    const chunkSamples = TRANSCRIBE_CHUNK_SEC * sr;
    const overlapSamples = TRANSCRIBE_OVERLAP_SEC * sr;
    if (maxSamples <= chunkSamples + overlapSamples) {
      return { chunks: [{ index: 0, startSec: 0, endSec: maxSamples / sr, pcm: pcm.subarray(0, maxSamples) }], truncated, duration: total / sr };
    }
    const chunks = [];
    let start = 0;
    let index = 0;
    while (start < maxSamples) {
      const end = Math.min(maxSamples, start + chunkSamples);
      chunks.push({ index, startSec: start / sr, endSec: end / sr, pcm: pcm.subarray(start, end) });
      index += 1;
      if (end >= maxSamples) break;
      start = end - overlapSamples;
    }
    return { chunks, truncated, duration: total / sr };
  }

  function mergeTranscriptChunks(chunks) {
    const list = (Array.isArray(chunks) ? chunks : []).filter((c) => c && c.ok !== false).sort((a, b) => Number(a.startSec) - Number(b.startSec));
    let text = '';
    const segments = [];
    let language = '';
    let truncated = false;
    for (const c of list) {
      if (!language && c.language && c.language !== 'auto') language = String(c.language);
      const base = Number(c.startSec) || 0;
      const segs = Array.isArray(c.segments) ? c.segments : [];
      for (const seg of segs) {
        const start = Number(seg.start);
        const end = Number(seg.end);
        const t = String(seg.text || '').replace(/\s+/g, ' ').trim();
        if (!t || !Number.isFinite(start) || !Number.isFinite(end)) continue;
        if (segments.length && start < segments[segments.length - 1].end - 0.05) continue;
        if (text.length >= TRANSCRIPT_MAX_CHARS) { truncated = true; break; }
        let add = t;
        if (text.length + add.length > TRANSCRIPT_MAX_CHARS) {
          add = add.slice(0, Math.max(0, TRANSCRIPT_MAX_CHARS - text.length));
          truncated = true;
        }
        segments.push({ start: Math.round((base + start) * 1000) / 1000, end: Math.round((base + end) * 1000) / 1000, text: add });
        text += (text && !/[\u3000-\u9fff]$/.test(text) ? ' ' : '') + add;
        if (truncated) break;
      }
      if (truncated) break;
    }
    return { language: language || 'auto', text: text.trim(), segments, truncated };
  }

  async function decodeAudioFromVideo(videoBytes, mime, videoId, task) {
    try {
      const ab = videoBytes.buffer.slice(videoBytes.byteOffset, videoBytes.byteOffset + videoBytes.byteLength);
      const AC = window.AudioContext || window.webkitAudioContext;
      const actx = new AC();
      let audioBuf;
      try {
        audioBuf = await actx.decodeAudioData(ab);
      } finally {
        try { await actx.close(); } catch {}
      }
      if (!audioBuf || !audioBuf.numberOfChannels || !audioBuf.length) return { hasAudio: false };
      const frames = Math.max(1, Math.ceil(audioBuf.duration * 16000));
      const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      const off = new OfflineCtx(1, frames, 16000);
      const src = off.createBufferSource();
      src.buffer = audioBuf;
      src.connect(off.destination);
      src.start(0);
      const rendered = await off.startRendering();
      return { hasAudio: true, pcm: rendered.getChannelData(0), duration: audioBuf.duration };
    } catch (err) {
      if (!api.extractAudioWav) throw err;
      task.update(30, '浏览器音轨解码失败，改用 ffmpeg 提取音轨…');
      const r = await api.extractAudioWav({ videoId, jobId: task.jobId });
      if (!r || !r.ok) {
        if (r && r.aborted) { const e = new Error('已取消'); e.aborted = true; throw e; }
        const msg = (r && r.error) || '';
        if (/没有可提取的音轨|does not contain any stream|matches no streams|no audio/i.test(msg)) return { hasAudio: false };
        throw new Error(`音轨提取失败：${msg || (err && err.message) || err}`);
      }
      const wavBytes = videoBlobFromIpc(r.bytes);
      const parsed = parseWavPcm16Bytes(wavBytes);
      if (!parsed.ok) throw new Error(parsed.error);
      return { hasAudio: true, pcm: parsed.pcm, duration: parsed.duration };
    }
  }

  async function ensureWhisperModelForTask(model, task) {
    const st = await api.whisperStatus();
    const info = st && st.models && st.models[model];
    if (info && info.exists && info.valid) return;
    if (!st || !st.engine || !st.engine.available) {
      throw new Error('未找到本地转写引擎 whisper-cli.exe，请重新安装客户端或配置路径');
    }
    task.update(6, `下载转写模型 ${model}（${fmtBytes((info && info.expectedBytes) || 0)}）…`);
    transcribeDownloadProgress = { task, model };
    try {
      const r = await api.whisperDownloadModel({ model });
      if (!r || !r.ok) {
        if (r && r.canceled) { const e = new Error('已取消'); e.aborted = true; throw e; }
        throw new Error((r && r.error) || '转写模型下载失败');
      }
    } finally {
      transcribeDownloadProgress = null;
      refreshWhisperStatus();
    }
  }

  async function runTranscriptionForAttachment(index) {
    const att = pendingAttachments[index];
    if (!att || !isVideoAttachment(att) || !att.videoId) return;
    if (transcribeRunning) {
      toast('已有视频正在转写台词，请稍候');
      return;
    }
    if (stream || toolRunning) {
      toast('当前有任务运行中，请等待结束或先停止');
      return;
    }
    if (!api.transcribeAudio || !api.whisperStatus) {
      toast('本地音轨转写不可用：请更新客户端', true);
      return;
    }
    transcribeRunning = true;
    const task = beginMediaTask(`准备转写「${att.name || '视频'}」台词…`);
    task.signal.addEventListener('abort', () => {
      if (api.whisperCancelDownload) api.whisperCancelDownload().catch(() => {});
    });
    try {
      const st = await api.whisperStatus();
      const model = (st && st.selected) || (info && info.settings && info.settings.whisperModel) || 'base-q5_1';
      if (!st || !st.engine || !st.engine.available) {
        throw new Error('未找到本地转写引擎 whisper-cli.exe，请重新安装客户端或配置路径');
      }
      throwIfAborted(task.signal);
      await ensureWhisperModelForTask(model, task);
      throwIfAborted(task.signal);
      task.update(27, '读取视频音轨…');
      const loaded = await api.loadVideoData(att.videoId);
      if (!loaded || !loaded.ok) throw new Error((loaded && loaded.error) || '视频文件已不存在');
      const bytes = videoBlobFromIpc(loaded.bytes);
      if (!bytes) throw new Error('读取视频数据失败');
      const audio = await decodeAudioFromVideo(bytes, loaded.mime || att.mime, att.videoId, task);
      throwIfAborted(task.signal);
      if (!audio.hasAudio) {
        att.audio = { hasAudio: false, duration: Number(att.duration) || 0 };
        att.transcript = null;
        renderAttachments();
        toast('未检测到音轨，将仅发送视频画面');
        return;
      }
      const sliced = slicePcmForTranscription(audio.pcm, 16000);
      const total = sliced.chunks.length;
      task.update(34, `本地转写音轨（${Math.ceil(audio.duration)} 秒，共 ${total} 段）…`);
      const results = [];
      for (let i = 0; i < total; i++) {
        throwIfAborted(task.signal);
        const c = sliced.chunks[i];
        task.update(36 + Math.round((i / total) * 54), `本地转写 ${i + 1}/${total} 段…`);
        const wav = encodeWavPcm16(c.pcm, 16000);
        const wavBase64 = bytesToBase64(wav);
        const r = await api.transcribeAudio({ wavBase64, language: 'auto', model, jobId: task.jobId });
        throwIfAborted(task.signal);
        if (!r || !r.ok) {
          if (r && r.aborted) { const e = new Error('已取消'); e.aborted = true; throw e; }
          if (r && r.code === 'MODEL_MISSING') throw new Error('转写模型尚未就绪，请在「设置 → 媒体与缓存」下载模型后重试');
          throw new Error((r && r.error) || '音轨转写失败');
        }
        results.push({ index: c.index, startSec: c.startSec, ok: true, language: r.language, segments: r.segments });
      }
      throwIfAborted(task.signal);
      task.update(93, '合并转写结果…');
      const merged = mergeTranscriptChunks(results);
      att.transcript = {
        language: merged.language,
        model,
        text: merged.text,
        segments: merged.segments,
        truncated: !!(merged.truncated || sliced.truncated)
      };
      att.audio = { hasAudio: true, duration: Math.round(audio.duration * 100) / 100 };
      if (pendingAttachments.includes(att)) renderAttachments();
      task.update(100, '台词转写完成');
      toast(merged.text
        ? `台词转写完成：${merged.segments.length} 段 · ${merged.text.length} 字${att.transcript.truncated ? '（已截断）' : ''}`
        : '已分析音轨，但未识别到清晰台词');
      refreshMediaStats(false);
    } catch (err) {
      const aborted = task.signal.aborted || (err && err.aborted) || /已取消/.test((err && err.message) || '');
      if (aborted) toast('已取消台词转写');
      else toast(`台词转写失败：${(err && err.message) || err}`, true);
    } finally {
      try { task.close(); } catch {}
      transcribeRunning = false;
    }
  }

  function hydrateMessageImage(img, att) {
    const id = String(att.imageId || att.id || '');
    const btn = img.closest('.msg-image-item');
    img.dataset.imageId = id;
    img.alt = att.name || '图片附件';
    if (typeof att.dataUrl === 'string' && att.dataUrl) {
      img.src = att.dataUrl;
      return;
    }
    if (id && imageDataUrlCache.has(id)) {
      img.src = imageDataUrlCache.get(id);
      return;
    }
    if (!id || !api.loadImage) {
      if (btn) {
        btn.classList.add('is-missing');
        const tip = document.createElement('span');
        tip.className = 'msg-image-missing';
        tip.textContent = '图片不可用';
        btn.append(tip);
      }
      return;
    }
    loadImageDataUrl(id).then((url) => {
      if (!img.isConnected || img.dataset.imageId !== id) return;
      if (url) {
        img.src = url;
        return;
      }
      if (btn) {
        btn.classList.add('is-missing');
        const tip = document.createElement('span');
        tip.className = 'msg-image-missing';
        tip.textContent = '图片已丢失';
        btn.append(tip);
      }
    });
  }

  function buildVideoMessageCard(f) {
    const ids = videoFrameIds(f);
    const times = Array.isArray(f.frameTimes) ? f.frameTimes : [];
    const card = document.createElement('div');
    card.className = 'msg-video-card';
    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'msg-video-head';
    head.dataset.videoToggle = '1';
    head.setAttribute('aria-expanded', 'false');
    head.title = '展开 / 收起关键帧';
    const poster = document.createElement('span');
    poster.className = 'msg-video-poster';
    if (ids.length) {
      const img = document.createElement('img');
      img.decoding = 'async';
      img.alt = f.name || '视频封面帧';
      hydrateMessageImage(img, { imageId: f.posterId || ids[0], name: `${f.name || '视频'} 封面帧` });
      poster.append(img);
    }
    const play = document.createElement('span');
    play.className = 'msg-video-play';
    play.setAttribute('aria-hidden', 'true');
    play.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M8 5.5v13l10-6.5-10-6.5z"/></svg>';
    poster.append(play);
    const meta = document.createElement('span');
    meta.className = 'msg-video-meta';
    const name = document.createElement('b');
    name.textContent = f.name || '视频附件';
    const transcript = f.transcript && typeof f.transcript.text === 'string' && f.transcript.text.trim() ? f.transcript : null;
    const sub = document.createElement('small');
    sub.textContent = `${fmtVideoDuration(f.duration)} · 已抽取 ${ids.length} 帧${f.sampling && f.sampling.mode === 'adaptive' ? ' · 自适应抽帧' : ''}${transcript ? ' · 含台词转写' : ''} · 点击${ids.length ? '查看关键帧' : '查看'}`;
    meta.append(name, sub);
    const chev = document.createElement('span');
    chev.className = 'msg-video-chev';
    chev.textContent = '▾';
    head.append(poster, meta, chev);
    card.append(head);
    let framesWrap = null;
    let transcriptWrap = null;
    const tabs = [];
    if (ids.length && transcript) {
      const tabbar = document.createElement('div');
      tabbar.className = 'msg-video-tabs';
      tabbar.setAttribute('role', 'tablist');
      const mkTab = (key, text) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'msg-video-tab' + (key === 'frames' ? ' is-active' : '');
        b.dataset.videoTab = key;
        b.setAttribute('role', 'tab');
        b.setAttribute('aria-selected', key === 'frames' ? 'true' : 'false');
        b.textContent = text;
        tabs.push(b);
        tabbar.append(b);
        return b;
      };
      mkTab('frames', '关键帧');
      mkTab('transcript', `台词转写（${(transcript.segments || []).length || '全文'}）`);
      card.append(tabbar);
    }
    if (ids.length) {
      framesWrap = document.createElement('div');
      framesWrap.className = 'msg-video-frames';
      const grid = document.createElement('div');
      grid.className = 'msg-images is-multi';
      ids.forEach((id, i) => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'msg-image-item msg-video-frame';
        item.title = '点击放大 / 还原视频帧';
        item.setAttribute('aria-label', `视频关键帧 ${i + 1}`);
        const img = document.createElement('img');
        img.decoding = 'async';
        hydrateMessageImage(img, { imageId: id, name: `${f.name || '视频'} 第 ${i + 1} 帧` });
        const ts = document.createElement('span');
        ts.className = 'msg-video-frame-ts';
        const t = Number(times[i]);
        const cuts = f.sampling && Array.isArray(f.sampling.sceneCuts) ? f.sampling.sceneCuts : [];
        const isCut = Number.isFinite(t) && cuts.some((c) => Math.abs(Number(c) - t) < 0.06);
        if (isCut) {
          item.classList.add('is-scene-cut');
          item.title = '镜头切换点，点击放大 / 还原视频帧';
        }
        ts.textContent = Number.isFinite(t) ? `${isCut ? '✂ ' : ''}${t.toFixed(1)}s` : `#${i + 1}`;
        item.append(img, ts);
        grid.append(item);
      });
      framesWrap.append(grid);
      card.append(framesWrap);
    }
    if (transcript) {
      transcriptWrap = document.createElement('div');
      transcriptWrap.className = 'msg-video-transcript';
      transcriptWrap.hidden = ids.length > 0;
      const info = document.createElement('div');
      info.className = 'msg-video-transcript-meta';
      const lang = transcript.language || 'auto';
      info.textContent = `本地音轨转写 · ${transcript.model || 'base-q5_1'} · 语言 ${lang}${transcript.truncated ? ' · 内容较长已截断' : ''}`;
      const body = document.createElement('div');
      body.className = 'msg-video-transcript-body';
      const segs = Array.isArray(transcript.segments) ? transcript.segments : [];
      const fmtTs = (sec) => {
        const s = Math.max(0, Math.round(Number(sec) || 0));
        return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
      };
      if (segs.length) {
        segs.forEach((seg) => {
          const line = document.createElement('p');
          line.className = 'msg-video-transcript-line';
          const ts = document.createElement('span');
          ts.className = 'msg-video-transcript-ts';
          ts.textContent = fmtTs(seg.start);
          const tx = document.createElement('span');
          tx.textContent = seg.text || '';
          line.append(ts, tx);
          body.append(line);
        });
      } else {
        const p = document.createElement('p');
        p.textContent = transcript.text;
        body.append(p);
      }
      transcriptWrap.append(info, body);
      card.append(transcriptWrap);
      const applyTab = (key) => {
        card.dataset.tab = key;
        if (framesWrap) framesWrap.hidden = key !== 'frames';
        if (transcriptWrap) transcriptWrap.hidden = key !== 'transcript';
        tabs.forEach((b) => {
          const on = b.dataset.videoTab === key;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-selected', on ? 'true' : 'false');
        });
      };
      tabs.forEach((b) => {
        b.addEventListener('click', () => {
          card.classList.add('is-open');
          head.setAttribute('aria-expanded', 'true');
          applyTab(b.dataset.videoTab);
        });
      });
    }
    return card;
  }

  function buildMessageFiles(files) {
    const wrap = document.createElement('div');
    wrap.className = 'msg-files has-attachments';
    const videos = files.filter(isVideoAttachment);
    const images = files.filter((f) => !isVideoAttachment(f) && isImageAttachment(f));
    const docs = files.filter((f) => !isVideoAttachment(f) && !isImageAttachment(f));

    if (videos.length) {
      const wrapV = document.createElement('div');
      wrapV.className = 'msg-videos';
      for (const f of videos) wrapV.append(buildVideoMessageCard(f));
      wrap.append(wrapV);
    }

    if (images.length) {
      const grid = document.createElement('div');
      grid.className = 'msg-images' + (images.length > 1 ? ' is-multi' : '');
      for (const f of images) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'msg-image-item';
        item.title = `点击放大 / 还原：${f.name || '图片'}`;
        item.setAttribute('aria-label', `图片附件 ${f.name || ''}，点击放大或还原`);
        const img = document.createElement('img');
        img.decoding = 'async';
        hydrateMessageImage(img, f);
        item.append(img);
        grid.append(item);
      }
      wrap.append(grid);
    }

    if (docs.length) {
      const chips = document.createElement('div');
      chips.className = 'msg-file-chips';
      for (const f of docs) {
        const chip = document.createElement('span');
        chip.className = 'msg-file';
        chip.title = f.name || '';
        const ico = document.createElement('span');
        ico.innerHTML = FILE_ICON_SVG;
        const name = document.createElement('span');
        name.textContent = f.name || '未命名文件';
        chip.append(ico, name);
        chips.append(chip);
      }
      wrap.append(chips);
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
      const userText = String(msg.content == null ? '' : msg.content);
      if (userText) {
        const bubble = document.createElement('div');
        bubble.className = 'msg-bubble';
        bubble.textContent = userText;
        box.append(bubble);
      }

      if (Array.isArray(msg.attachments) && msg.attachments.length) {
        box.append(buildMessageFiles(msg.attachments));
      }

      if (userText) {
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
    if (msg.model) mModel.title = msg.model;
    const mTime = document.createElement('span');
    mTime.textContent = fmtClock(msg.ts);
    meta.append(mName, mModel, mTime);
    if (msg.thinkingLevel && !msg.toolPending && !msg.toolData) {
      const mThink = document.createElement('span');
      mThink.className = 'mono msg-think' + (msg.thinkingDegraded || msg.thinkingRecoveredOff ? ' is-degraded' : '');
      const rawLvText = msg.thinkingLevel === 'auto' ? '思考 模板默认' : msg.thinkingLevel === 'off' ? '不思考' : `思考 ${AgentCore.THINKING_LABELS[msg.thinkingLevel] || msg.thinkingLevel}`;
      const lvText = msg.thinkingRecoveredOff ? '思考 已自动关闭' : rawLvText;
      mThink.textContent = msg.thinkingDegraded ? `${lvText} · 已降级` : lvText;
      mThink.title = msg.thinkingRecoveredOff
        ? `原档位：${rawLvText}；本轮检测到思考异常重复或耗尽输出上限，已自动关闭思考重试一次`
        : msg.thinkingDegraded
          ? `降级原因：${msg.thinkingDegradedReason || '模型模板不接受思考字段，已按默认生成'}`
          : `本轮思考档位：${lvText}${msg.thinkingEffort && msg.thinkingEffort !== 'off' ? `（模型 ${msg.thinkingEffort} 档）` : ''}`;
      meta.append(mThink);
    }
    if (!msg.toolPending && !msg.toolData) {
      const t = document.createElement('span');
      t.className = 'mono msg-perf';
      updatePerfEl(t, msg, isStreaming);
      meta.append(t);
    }
    main.append(meta);

    if (msg.reasoning) main.append(buildReasoningEl(msg.reasoning, reasoningStatsText(msg, isStreaming)));

    if (msg.toolPending || msg.toolData) {
      mModel.textContent = '本机工具执行';
      main.append(buildToolResponseEl(msg, conv, idx));
    } else {
      const content = document.createElement('div');
      content.className = 'msg-content';
      if (isStreaming && !msg.content && !msg.reasoning) {
        content.innerHTML = '<span class="typing" aria-label="正在生成"><i></i><i></i><i></i></span>';
      } else if (isStreaming) {
        content.classList.add('is-stream-preview');
        content.textContent = msg.content || '';
      } else {
        content.innerHTML = core.renderMarkdown(msg.content || '');
      }
      main.append(content);
      if (isStreaming && !msg.content && !msg.reasoning) {
        main.append(buildStreamWaitEl(msg));
      }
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
    if (!isStreaming && !msg.toolPending && !msg.toolData && msg.recoveryNote) {
      const note = document.createElement('div');
      note.className = 'msg-recovery-note';
      note.textContent = `↻ ${msg.recoveryNote}`;
      note.title = '自动保护：发现思考内容异常重复或思考占满输出上限，系统已自动关闭思考重试一次，避免卡在空回复';
      main.append(note);
    }
    if (!isStreaming && !(msg.toolPending || msg.toolData) && msg.truncated && !msg.error) {
      const bar = document.createElement('div');
      bar.className = 'msg-truncated-bar';
      const txt = document.createElement('span');
      txt.textContent = '已达单次回复长度上限（可在右上角「运行参数」调整）';
      const contBtn = document.createElement('button');
      contBtn.type = 'button';
      contBtn.className = 'btn btn-mini is-primary';
      contBtn.dataset.continue = '1';
      contBtn.textContent = '继续生成';
      bar.append(txt, contBtn);
      main.append(bar);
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
      const isApprovalCard = !!(msg.toolData && msg.toolData.kind === 'approval');
      if (idx > 0 && msg.toolData && !isApprovalCard) {
        const regen = document.createElement('button');
        regen.type = 'button';
        regen.className = 'msg-action';
        regen.dataset.regen = '1';
        const isPsTool = !!(msg.toolData && String(msg.toolData.kind || '').startsWith('ps-'));
        regen.title = isPsTool ? '重新生成提问卡片' : '重新执行这项工具检测';
        regen.innerHTML = `${REGEN_ICON_SVG}<span>${isPsTool ? '重新提问' : '重新检测'}</span>`;
        actions.append(regen);
      } else if (idx > 0 && !isApprovalCard) {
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
      renderChatPeek();
      return;
    }
    const frag = document.createDocumentFragment();
    conv.messages.forEach((msg, idx) => frag.append(buildMessageEl(msg, idx)));
    els.msgStream.append(frag);
    requestAnimationFrame(updateScrollButton);
    renderChatPeek();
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

  function streamWaitStageParts(msg) {
    const stage = msg && msg.stage;
    if (stage !== 'loading' && stage !== 'warming') return null;
    const sec = msg.stageStartedAt ? Math.max(0, Math.round((Date.now() - msg.stageStartedAt) / 1000)) : 0;
    if (stage === 'loading') {
      // v3.6.3（Q-LOAD-003）：经验区间按真机实测放宽上界（35B-A3B 冷加载实测 121.4 秒、预热 19.2 秒）
      return {
        title: '正在加载模型…',
        detail: `已等待 ${sec}s · 首次冷加载约 45–150 秒（SSD 冷读，视模型体积与硬盘速度而定），系统缓存较热时约 15–45 秒；加载完成后会自动预热一次再开始回答。加载期间运行游戏或大内存程序会明显拖慢速度。`
      };
    }
    return {
      title: '正在预热模型…',
      detail: `模型已就绪，正在预热一次（约 3–20 秒，已等待 ${sec}s）… 预热只发送一次 max_tokens=1 的长文本请求（采样 1 个 token 并立即丢弃，不进入对话）并复用系统提示前缀，不改变模型、采样或上下文，可让首轮回复更快、tok/s 更稳定。`
    };
  }

  function applyStreamWaitDynamic(wrap, msg) {
    if (!wrap) return;
    const parts = streamWaitStageParts(msg);
    if (!parts) return;
    wrap.classList.add('is-stage');
    const hint = wrap.querySelector('.stream-wait-hint');
    const detail = wrap.querySelector('.stream-load-hint');
    if (hint && hint.textContent !== parts.title) hint.textContent = parts.title;
    if (detail && detail.textContent !== parts.detail) detail.textContent = parts.detail;
  }

  function buildStreamWaitEl(msg) {
    const wrap = document.createElement('div');
    wrap.className = 'msg-stream-wait';
    wrap.innerHTML = '<span class="stream-wait-hint">正在等待模型响应…</span><span class="stream-load-hint"></span>';
    const hintEl = wrap.querySelector('.stream-load-hint');
    const defaultText = '若大模型尚未载入显存/内存，首次冷加载约需 1–2 分钟；加载完成后后续对话会明显加快。';
    const applyHint = (infoObj) => {
      if (msg && msg.stage) return;
      let text = defaultText;
      try {
        const mfi = modelFileInfo(selectedModel);
        const sizeBytes = (mfi && Number(mfi.size)) || 0;
        const freeBytes = (infoObj && infoObj.systemMemory && Number(infoObj.systemMemory.freeBytes)) || 0;
        if (sizeBytes > 0 && freeBytes > 0 && sizeBytes > freeBytes * 1.05) {
          const gb = (n) => (n / 1073741824).toFixed(1);
          text = `模型体积 ${gb(sizeBytes)}GB 超过当前可用内存 ${gb(freeBytes)}GB：若后台运行大型游戏/软件会挤占内存导致硬盘换页变慢，关闭大型程序后速度会明显恢复。`;
        }
      } catch (_) {}
      if (hintEl && hintEl.isConnected) hintEl.textContent = text;
    };
    if (streamWaitStageParts(msg)) {
      applyStreamWaitDynamic(wrap, msg);
    } else {
      if (hintEl) hintEl.textContent = defaultText;
      applyHint(info);
      if (window.launcher && typeof window.launcher.info === 'function') {
        window.launcher.info().then((fresh) => applyHint(fresh)).catch(() => {});
      }
    }
    return wrap;
  }

  function updateStreamingMessageDom() {
    if (!stream) return;
    const conv = activeConv();
    if (!conv || conv.id !== stream.convId) return;
    const row = els.msgStream.querySelector('.msg-assistant.is-streaming');
    if (!row) return;
    const stick = isNearBottom();
    const msg = stream.msg;
    if (stream.meter && stream.startedAt) syncStatsToMsg(msg, stream.meter.snapshot(), stream.startedAt);
    renderContextMeter();

    let reasoningEl = row.querySelector('.reasoning');
    const content = row.querySelector('.msg-content');
    if (msg.reasoning && !reasoningEl && content) {
      reasoningEl = buildReasoningEl(msg.reasoning, reasoningStatsText(msg, true));
      content.parentNode.insertBefore(reasoningEl, content);
    } else if (reasoningEl && msg.reasoning) {
      const body = reasoningEl.querySelector('.reasoning-body');
      const bodyText = msg.reasoning;
      if (body && body.textContent !== bodyText) body.textContent = bodyText;
      const statsEl = reasoningEl.querySelector('.reasoning-stats');
      if (statsEl) {
        const stTxt = reasoningStatsText(msg, true);
        if (statsEl.textContent !== stTxt) statsEl.textContent = stTxt;
        statsEl.hidden = !stTxt;
        if (statsEl.title !== stTxt) statsEl.title = stTxt;
      }
    }
    const perfEl = row.querySelector('.msg-perf');
    if (perfEl) updatePerfEl(perfEl, msg, true);
    if (content) {
      if (msg.content) {
        // 流式阶段只做 O(n) 纯文本预览（不反复解析 Markdown 代码围栏），结束后再一次性完整渲染 Markdown
        content.classList.add('is-stream-preview');
        content.textContent = msg.content;
      } else if (!msg.reasoning) {
        content.classList.remove('is-stream-preview');
        if (!content.querySelector('.typing')) {
          content.innerHTML = '<span class="typing" aria-label="正在生成"><i></i><i></i><i></i></span>';
        }
      } else {
        content.textContent = '';
      }
    }
    const existingWait = row.querySelector('.msg-stream-wait');
    if (msg.content || msg.reasoning) {
      if (existingWait) existingWait.remove();
    } else if (!existingWait && content && content.parentNode) {
      content.parentNode.insertBefore(buildStreamWaitEl(msg), content.nextSibling);
    } else if (existingWait) {
      applyStreamWaitDynamic(existingWait, msg);
    }
    if (stick) scrollMessagesToBottom();
  }

  const STREAM_RENDER_INTERVAL = 80;

  function cancelStreamRenderTimer() {
    if (streamRenderTimer) {
      clearTimeout(streamRenderTimer);
      streamRenderTimer = 0;
    }
    streamRenderQueued = false;
  }

  function scheduleStreamRender() {
    if (!stream) return;
    const now = Date.now();
    const elapsed = now - lastStreamRenderAt;
    const flush = () => {
      streamRenderTimer = 0;
      streamRenderQueued = false;
      lastStreamRenderAt = Date.now();
      if (stream) updateStreamingMessageDom();
    };
    if (elapsed >= STREAM_RENDER_INTERVAL) {
      if (streamRenderTimer) {
        clearTimeout(streamRenderTimer);
        streamRenderTimer = 0;
      }
      streamRenderQueued = false;
      requestAnimationFrame(flush);
    } else if (!streamRenderTimer) {
      streamRenderTimer = setTimeout(flush, STREAM_RENDER_INTERVAL - elapsed);
    }
  }

  // ------------------------------------------------------------------
  // 附件（本地文本文件 → 作为上下文随消息提交）
  // ------------------------------------------------------------------

  const REMOVE_ICON_SVG =
    '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';

  function pendingImageCount() {
    return pendingAttachments.filter((a) => a && (a.kind === 'image' || a.kind === 'video')).length;
  }

  /** 当前所选模型的视觉能力：true / false / null（未知） */
  function modelVisionState(modelId) {
    const m = models.find((x) => x.id === modelId || x.id === selectedModel);
    if (!m) return null;
    return m.vision === true ? true : m.vision === false ? false : null;
  }

  function renderAttachments() {
    if (!els.attachRow) return;
    els.attachRow.textContent = '';
    const has = pendingAttachments.length > 0;
    els.attachRow.hidden = !has;
    if (!has) return;
    pendingAttachments.forEach((f, i) => {
      const isImage = f.kind === 'image';
      const isVideo = f.kind === 'video';
      const chip = document.createElement('span');
      chip.className = 'attach-chip' + (isImage ? ' is-image' : isVideo ? ' is-video' : '');
      chip.dataset.attachId = f.id;
      chip.dataset.kind = f.kind || 'text';
      chip.title = f.name;
      if (isImage) {
        const thumb = document.createElement('img');
        thumb.className = 'attach-thumb';
        thumb.alt = '';
        const cached = f.dataUrl || imageDataUrlCache.get(f.imageId);
        if (cached) thumb.src = cached;
        else hydrateMessageImage(thumb, f);
        chip.append(thumb);
      } else if (isVideo) {
        const poster = document.createElement('span');
        poster.className = 'attach-thumb attach-video-thumb';
        const first = Array.isArray(f.frames) && f.frames[0];
        if (first) {
          const thumb = document.createElement('img');
          thumb.className = 'attach-thumb';
          thumb.alt = '';
          const cached = first.dataUrl || imageDataUrlCache.get(first.imageId);
          if (cached) thumb.src = cached;
          else hydrateMessageImage(thumb, first);
          poster.append(thumb);
        }
        const play = document.createElement('i');
        play.className = 'attach-video-play';
        play.textContent = '▶';
        poster.append(play);
        chip.append(poster);
      } else {
        const ico = document.createElement('span');
        ico.innerHTML = FILE_ICON_SVG;
        chip.append(ico);
      }
      const name = document.createElement('span');
      name.className = 'attach-name';
      name.textContent = f.name;
      const size = document.createElement('span');
      size.className = 'attach-size';
      size.textContent = isVideo
        ? `${fmtVideoDuration(f.duration)} · ${Array.isArray(f.frames) ? f.frames.length : 0} 帧${f.sampling && f.sampling.mode === 'adaptive' && (f.sampling.sceneCuts || []).length ? ' · 自适应' : ''}`
        : core.formatBytes ? core.formatBytes(f.size) : `${Math.max(1, Math.round(f.size / 1024))} KB`;
      if (isVideo) {
        if (f.transcript && f.transcript.text) {
          const tag = document.createElement('span');
          tag.className = 'attach-transcript-tag';
          tag.textContent = `已转写 ${f.transcript.text.length} 字`;
          tag.title = f.transcript.text.slice(0, 300);
          chip.append(name, tag);
        } else {
          chip.append(name);
        }
        const trBtn = document.createElement('button');
        trBtn.type = 'button';
        trBtn.className = 'attach-act';
        trBtn.dataset.transcribe = String(i);
        trBtn.title = f.transcript && f.transcript.text ? '重新转写台词' : '本地识别音轨台词（不联网，模型首次自动下载）';
        trBtn.textContent = f.transcript && f.transcript.text ? '重转' : '转写台词';
        chip.append(size, trBtn);
      } else {
        chip.append(name, size);
      }
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'attach-x';
      x.dataset.remove = String(i);
      x.title = '移除附件';
      x.setAttribute('aria-label', `移除附件 ${f.name}`);
      x.innerHTML = REMOVE_ICON_SVG;
      chip.append(x);
      els.attachRow.append(chip);
    });
  }

  function rejectAttachmentsForToolAgent() {
    const ag = chatAgent();
    if (!isToolAgent(ag)) return false;
    toast(`当前「${ag.name}」是内置工具，不支持图片或文本附件；请先切换到通用助手等对话型智能体`, true);
    return true;
  }

  function clearAttachments() {
    if (!pendingAttachments.length) return;
    pendingAttachments = [];
    renderAttachments();
    updateComposer();
    scheduleContextMeterUpdate(0);
    scheduleMediaCleanup(2000);
  }

  function addAttachmentFiles(files, rejected) {
    const rejectedList = Array.isArray(rejected) ? rejected.filter(Boolean).map(String) : [];
    const incoming = Array.isArray(files) ? files : [];
    if ((incoming.length || rejectedList.length) && rejectAttachmentsForToolAgent()) return;
    let added = 0;
    let addedImages = 0;
    let addedVideos = 0;
    let addedFrames = 0;
    let skipped = 0;
    let tooMany = false;
    for (const f of incoming) {
      const isImage = !!(f && f.kind === 'image' && typeof f.dataUrl === 'string' && f.imageId);
      const isVideo = !!(f && f.kind === 'video' && f.videoId && Array.isArray(f.frames) && f.frames.length);
      const isText = !!(f && typeof f.content === 'string' && f.content.length);
      if (!f || (!isImage && !isVideo && !isText)) {
        skipped += 1;
        continue;
      }
      const kind = isImage ? 'image' : isVideo ? 'video' : 'text';
      const name = String(f.name || (isImage ? '图片' : isVideo ? '视频' : '未命名文件'));
      const size = Number(f.size) || (isImage || isVideo ? 0 : f.content.length);
      if (pendingAttachments.some((a) => a.name === name && a.size === size && a.kind === kind)) {
        skipped += 1;
        continue;
      }
      if (pendingAttachments.length >= MAX_ATTACHMENTS) {
        tooMany = true;
        break;
      }
      if (isImage) {
        imageDataUrlCache.set(f.imageId, f.dataUrl);
        pendingAttachments.push({
          id: f.imageId,
          kind: 'image',
          imageId: f.imageId,
          name,
          size,
          mime: f.mime || '',
          dataUrl: f.dataUrl
        });
        addedImages += 1;
      } else if (isVideo) {
        const frames = f.frames.map((fr, i) => {
          const imageId = fr && fr.imageId;
          const dataUrl = (fr && (fr.dataUrl || imageDataUrlCache.get(imageId))) || '';
          if (imageId && dataUrl) imageDataUrlCache.set(imageId, dataUrl);
          return { imageId, dataUrl, ts: Number(fr && fr.ts) || 0, index: i };
        }).filter((fr) => fr.imageId);
        if (!frames.length) {
          skipped += 1;
          continue;
        }
        pendingAttachments.push({
          id: f.videoId,
          kind: 'video',
          videoId: f.videoId,
          name,
          size,
          mime: f.mime || 'video/mp4',
          duration: Number(f.duration) || 0,
          width: Number(f.width) || 0,
          height: Number(f.height) || 0,
          frames,
          sampling: f.sampling && typeof f.sampling === 'object' ? f.sampling : null,
          engine: f.engine || 'browser',
          transcript: f.transcript || null,
          audio: f.audio || null
        });
        addedVideos += 1;
        addedFrames += frames.length;
      } else {
        pendingAttachments.push({
          id: `f_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
          kind: 'text',
          name,
          size,
          content: f.content
        });
      }
      added += 1;
    }
    renderAttachments();
    updateComposer();
    scheduleContextMeterUpdate(0);
    const visionState = (addedImages || addedVideos) ? modelVisionState(selectedModel) : null;
    // v3.6.3（TC-CHAT-005 观察项②）：混合选择合法与非法文件时，把被拒文件与原因一并提示，不再静默丢弃
    const rejectedNote = rejectedList.length
      ? `；另有 ${rejectedList.length} 个未添加：${rejectedList.slice(0, 3).join('；')}${rejectedList.length > 3 ? ` 等 ${rejectedList.length} 个` : ''}`
      : '';
    const hasRejected = rejectedList.length > 0;
    if ((addedImages || addedVideos) && isToolAgent(chatAgent())) {
      toast('当前技能是内置工具，不支持图片、视频或文本附件；请移除附件，或切换到通用助手等对话技能' + rejectedNote, true);
      return;
    }
    if (visionState === false) {
      toast('当前模型未启用视觉输入（未加载 mmproj），视频拆帧与图片识别都不可用，请切换支持视觉的模型' + rejectedNote, true);
      return;
    }
    if (tooMany) toast(`最多添加 ${MAX_ATTACHMENTS} 个附件${rejectedNote}`, true);
    else if (added) {
      const parts = [];
      if (addedImages) parts.push(`图片 ${addedImages} 张`);
      if (addedVideos) parts.push(`视频 ${addedVideos} 段（共抽取 ${addedFrames} 帧）`);
      if (added > addedImages + addedVideos) parts.push(`文本 ${added - addedImages - addedVideos} 份`);
      toast(`已添加 ${added} 个附件（${parts.join('、')}），发送时会随消息一起提交` + rejectedNote, hasRejected);
    } else if (skipped || hasRejected) toast('没有可添加的图片、视频或文本文件' + rejectedNote, true);
  }

  async function pickAttachments() {
    if (stream || toolRunning) {
      toast(stream ? '正在生成回复，请先停止生成' : '正在执行工具，请稍候再添加附件');
      return;
    }
    if (rejectAttachmentsForToolAgent()) return;
    if (!api.pickFiles) {
      toast('当前版本不支持添加附件', true);
      return;
    }
    try {
      const r = await api.pickFiles();
      if (!r || r.canceled) return;
      const list = Array.isArray(r.files) ? r.files : [];
      const rejected = Array.isArray(r.errors) ? r.errors : [];
      if (!list.length && !rejected.length) {
        if (r.error) toast(`添加失败：${r.error}`, true);
        return;
      }
      const prepared = await prepareIncomingFiles(list, rejected);
      if (prepared.files.length || prepared.rejected.length) addAttachmentFiles(prepared.files, prepared.rejected);
    } catch (err) {
      toast(`添加失败：${(err && err.message) || err}`, true);
    }
  }

  // ------------------------------------------------------------------
  // v4.1 输入体验：拖拽文件 / 图片、剪贴板粘贴、输入框右键菜单
  // ------------------------------------------------------------------
  let dropDepth = 0;
  let inputCtxOpen = false;
  let inputCtxToken = 0;
  let inputCtxSelection = { start: 0, end: 0 };

  function bytesToBase64(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function dragHasFiles(e) {
    const dt = e.dataTransfer;
    if (!dt) return false;
    try {
      const types = Array.from(dt.types || []);
      if (types.includes('Files')) return true;
      return !!(dt.files && dt.files.length);
    } catch {
      return false;
    }
  }

  function chatDropAllowed() {
    if (currentView !== 'chat') return false;
    if (document.body.dataset.drawer === 'open') return false;
    // 注意：模态框内部 .modal 子节点本身没有 hidden 属性，必须检查外层 .modal-root
    if (document.querySelector('.modal-root:not([hidden])')) return false;
    if (document.querySelector('#runParamsDrawer:not([hidden]), #draftOptPopover:not([hidden]), #searchPalette:not([hidden])')) return false;
    return true;
  }

  function hideDropOverlay() {
    dropDepth = 0;
    const overlay = $('chatDropOverlay');
    if (overlay) overlay.hidden = true;
    document.body.classList.remove('is-file-drag');
  }

  function showDropOverlay() {
    const overlay = $('chatDropOverlay');
    if (!overlay || !chatDropAllowed()) return;
    overlay.hidden = false;
    document.body.classList.add('is-file-drag');
  }

  async function importInlineImageFile(file) {
    const name = String(file.name || '');
    const size = Number(file.size) || 0;
    if (size > 10 * 1024 * 1024) throw new Error('图片超过 10 MB 上限');
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (!bytes.length) throw new Error('图片内容为空');
    if (!api.importImageData) throw new Error('当前版本不支持导入图片数据');
    const res = await api.importImageData({ name, dataBase64: bytesToBase64(bytes) });
    if (!res || !res.ok) throw new Error((res && res.error) || '图片读取失败');
    return res.file;
  }

  async function importInlineVideoFile(file) {
    const name = String(file.name || '');
    const size = Number(file.size) || 0;
    if (size > 80 * 1024 * 1024) throw new Error('视频超过 80 MB 上限');
    if (!api.importVideoData) throw new Error('当前版本不支持导入视频数据');
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (!bytes.length) throw new Error('视频内容为空');
    const res = await api.importVideoData({ name, dataBase64: bytesToBase64(bytes) });
    if (!res || !res.ok || !res.file) throw new Error((res && res.error) || '视频读取失败');
    return res.file;
  }

  async function importInlineTextFile(file) {
    const name = String(file.name || '粘贴文本.txt');
    const size = Number(file.size) || 0;
    if (size > 256 * 1024) throw new Error('文件超过 256 KB 上限');
    const raw = await file.text();
    const content = raw.replace(/^\uFEFF/, '');
    if (!content.length) throw new Error('文件内容为空');
    return { kind: 'text', name, size: content.length, content };
  }

  async function readDroppedOrPastedFileList(fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return;
    if (stream || toolRunning) {
      toast(stream ? '正在生成回复，请先停止生成' : '正在执行工具，请稍候再添加附件');
      return;
    }
    if (rejectAttachmentsForToolAgent()) return;
    const paths = [];
    const inline = [];
    for (const f of files) {
      let p = '';
      try {
        p = api.getPathForFile ? api.getPathForFile(f) : (f && f.path) || '';
      } catch {
        p = '';
      }
      if (p && typeof p === 'string') paths.push(p);
      else inline.push(f);
    }
    const allFiles = [];
    const rejected = [];
    if (paths.length) {
      if (!api.readFiles) {
        toast('当前版本不支持直接读取拖入的文件', true);
        return;
      }
      const r = await api.readFiles(paths);
      if (r && r.error && !(r.errors || []).length) rejected.push(r.error);
      if (r && Array.isArray(r.files)) allFiles.push(...r.files);
      if (r && Array.isArray(r.errors)) rejected.push(...r.errors);
    }
    for (const f of inline) {
      const name = String((f && f.name) || '图片');
      const type = String((f && f.type) || '').toLowerCase();
      const isImage = type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp)$/i.test(name);
      const isVideo = type.startsWith('video/') || /\.(mp4|m4v|webm|mov|ogv)$/i.test(name);
      try {
        if (isImage) allFiles.push(await importInlineImageFile(f));
        else if (isVideo) allFiles.push(await importInlineVideoFile(f));
        else if (type.startsWith('text/') || /\.(txt|md|markdown|json|csv|tsv|log|js|mjs|cjs|ts|tsx|jsx|py|java|c|h|cpp|hpp|cs|go|rs|rb|php|html|css|scss|xml|yaml|yml|ini|toml|sh|bat|ps1|sql)$/i.test(name)) {
          allFiles.push(await importInlineTextFile(f));
        } else {
          throw new Error('仅支持图片、视频或文本文件');
        }
      } catch (err) {
        rejected.push(`${name}：${(err && err.message) || err}`);
      }
    }
    if (allFiles.length || rejected.length) {
      const prepared = await prepareIncomingFiles(allFiles, rejected);
      if (prepared.files.length || prepared.rejected.length) addAttachmentFiles(prepared.files, prepared.rejected);
    }
  }

  async function pasteClipboardImageAsAttachment() {
    if (stream || toolRunning) {
      toast(stream ? '正在生成回复，请先停止生成' : '正在执行工具，请稍候再粘贴图片');
      return;
    }
    if (rejectAttachmentsForToolAgent()) return;
    if (!api.readClipboardImage) {
      toast('当前版本不支持粘贴图片', true);
      return;
    }
    const r = await api.readClipboardImage();
    if (r && r.ok && (r.files || r.file)) {
      const list = Array.isArray(r.files) && r.files.length ? r.files : [r.file];
      addAttachmentFiles(list);
      return;
    }
    if (r && r.empty) {
      toast('剪贴板里没有可粘贴的图片', true);
      return;
    }
    toast(`粘贴图片失败：${(r && r.error) || '未知错误'}`, true);
  }

  async function pasteClipboardVideoAsAttachment() {
    if (stream || toolRunning) {
      toast(stream ? '正在生成回复，请先停止生成' : '正在执行工具，请稍候再粘贴视频');
      return;
    }
    if (rejectAttachmentsForToolAgent()) return;
    if (!api.readClipboardVideo) {
      toast('当前版本不支持粘贴视频', true);
      return;
    }
    toast('正在读取视频并抽取关键帧…');
    const r = await api.readClipboardVideo();
    if (!r || !r.ok || !r.file) {
      if (r && r.empty) toast('剪贴板里没有可粘贴的视频', true);
      else toast(`粘贴视频失败：${(r && r.error) || '未知错误'}`, true);
      return;
    }
    const prepared = await prepareIncomingFiles([r.file], []);
    if (prepared.files.length || prepared.rejected.length) addAttachmentFiles(prepared.files, prepared.rejected);
  }

  async function handleComposerPasteEvent(e) {
    const dt = e.clipboardData;
    if (!dt) return;
    const plain = dt.getData('text/plain') || '';
    const files = Array.from(dt.files || []);
    const items = Array.from(dt.items || []);
    const imageItems = items.filter((it) => it && it.kind === 'file' && /^image\//i.test(it.type || ''));
    const hasImageFile = files.some((f) => /^image\//i.test((f && f.type) || '')) || imageItems.length > 0;
    // 纯文本 / 同时带文本的富内容：保留 Ctrl+V 原生文本粘贴，不抢占
    if (plain) return;
    // 资源管理器复制的文件在 paste 事件里往往既没有 files 也没有 text/plain，
    // 先同步拦截（避免默认粘贴失败），再向主进程确认剪贴板里是图片文件还是视频文件。
    if (!hasImageFile && !files.length) {
      if (!api.clipboardInfo && !api.readClipboardVideo) return;
      e.preventDefault();
      if (stream || toolRunning) {
        toast(stream ? '正在生成回复，请先停止生成' : '正在执行工具，请稍候再粘贴');
        return;
      }
      let info = { hasText: false, hasImage: false, hasVideo: false };
      try {
        if (api.clipboardInfo) info = await api.clipboardInfo();
      } catch {
        info = { hasText: false, hasImage: false, hasVideo: false };
      }
      if (info.hasText) {
        try {
          const text = api.readClipboardText ? await api.readClipboardText() : '';
          if (text && els.input) {
            const s = els.input.selectionStart || 0;
            const en = els.input.selectionEnd || 0;
            els.input.focus();
            els.input.setSelectionRange(s, en);
            const ok = document.execCommand('insertText', false, text);
            if (!ok) {
              els.input.setRangeText(text, s, en, 'end');
              els.input.dispatchEvent(new Event('input', { bubbles: true }));
            }
          }
        } catch {}
        return;
      }
      if (info.hasImage) {
        await pasteClipboardImageAsAttachment();
        return;
      }
      if (info.hasVideo) {
        await pasteClipboardVideoAsAttachment();
        return;
      }
      return;
    }
    e.preventDefault();
    if (stream || toolRunning) {
      toast(stream ? '正在生成回复，请先停止生成' : '正在执行工具，请稍候再粘贴图片');
      return;
    }
    // 优先用主进程读取系统剪贴板位图（Windows 截图 / 浏览器复制图片最稳，命名统一）
    if (api.readClipboardImage) {
      try {
        const r = await api.readClipboardImage();
        if (r && r.ok && r.file) {
          addAttachmentFiles([r.file]);
          return;
        }
        if (r && r.error && !r.empty) {
          toast(`粘贴图片失败：${r.error}`, true);
          return;
        }
      } catch {
        /* 回退读取 DataTransfer 里的 File */
      }
    }
    const fallback = files.length ? files : imageItems.map((it) => it.getAsFile()).filter(Boolean);
    if (fallback.length) {
      await readDroppedOrPastedFileList(fallback);
      return;
    }
    toast('剪贴板里没有可粘贴的图片', true);
  }

  function closeInputCtxMenu() {
    inputCtxToken += 1;
    inputCtxOpen = false;
    const menu = $('inputCtxMenu');
    if (menu) menu.hidden = true;
  }

  async function openInputCtxMenu(x, y) {
    const menu = $('inputCtxMenu');
    if (!menu || !els.input) return;
    const token = ++inputCtxToken;
    inputCtxSelection = { start: els.input.selectionStart || 0, end: els.input.selectionEnd || 0 };
    let info = { hasText: false, hasImage: false, hasVideo: false };
    try {
      if (api.clipboardInfo) info = await api.clipboardInfo();
    } catch {
      info = { hasText: false, hasImage: false, hasVideo: false };
    }
    if (token !== inputCtxToken || currentView !== 'chat') return;
    const { start, end } = inputCtxSelection;
    const hasSel = end > start;
    menu.textContent = '';
    const appendItem = (cmd, label, disabled, kind) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ctx-item' + (cmd === 'paste' || cmd === 'paste-image' || cmd === 'paste-video' ? ' is-paste' : '');
      btn.dataset.cmd = cmd;
      btn.setAttribute('role', 'menuitem');
      btn.disabled = !!disabled;
      const text = document.createElement('span');
      text.textContent = label;
      btn.append(text);
      if (kind) {
        const k = document.createElement('span');
        k.className = 'ctx-kind';
        k.textContent = kind;
        btn.append(k);
      }
      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        handleInputCtxCommand(cmd);
      });
      menu.append(btn);
    };
    appendItem('cut', '剪切', !hasSel);
    appendItem('copy', '复制', !hasSel);
    if (info.hasText) appendItem('paste', '粘贴', false);
    else if (!info.hasImage && !info.hasVideo) appendItem('paste', '粘贴', true);
    if (info.hasImage) appendItem('paste-image', '粘贴图片', false, info.hasText ? '图片' : '');
    if (info.hasVideo) appendItem('paste-video', '粘贴视频', false, info.hasText || info.hasImage ? '视频' : '');
    const sep = document.createElement('div');
    sep.className = 'ctx-sep';
    sep.setAttribute('role', 'separator');
    menu.append(sep);
    appendItem('select-all', '全选', !els.input.value);
    menu.hidden = false;
    const mw = menu.offsetWidth || 156;
    const mh = menu.offsetHeight || 172;
    const left = Math.max(8, Math.min(x, window.innerWidth - mw - 8));
    const top = Math.max(8, Math.min(y, window.innerHeight - mh - 8));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    inputCtxOpen = true;
    const enabled = Array.from(menu.querySelectorAll('.ctx-item')).filter((el) => !el.disabled);
    if (enabled.length) {
      try {
        enabled[0].focus({ preventScroll: true });
      } catch {
        /* 忽略 */
      }
    }
  }

  async function handleInputCtxCommand(cmd) {
    const input = els.input;
    if (!input) return;
    const { start, end } = inputCtxSelection;
    closeInputCtxMenu();
    input.focus();
    if (cmd === 'select-all') {
      input.select();
      return;
    }
    input.setSelectionRange(start, end);
    if (cmd === 'copy' || cmd === 'cut') {
      const sel = input.value.slice(start, end);
      if (!sel) return;
      try {
        await api.copyText(sel);
      } catch {}
      if (cmd === 'cut') {
        const ok = document.execCommand('insertText', false, '');
        if (!ok) {
          input.setRangeText('', start, end, 'start');
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }
      return;
    }
    if (cmd === 'paste-video') {
      try {
        await pasteClipboardVideoAsAttachment();
      } catch (err) {
        toast(`粘贴视频失败：${(err && err.message) || err}`, true);
      }
      return;
    }
    if (cmd === 'paste' || cmd === 'paste-image') {
      if (stream || toolRunning) {
        toast(stream ? '正在生成回复，请先停止生成' : '正在执行工具，请稍候再粘贴');
        return;
      }
      try {
        if (cmd === 'paste') {
          const text = api.readClipboardText ? await api.readClipboardText() : '';
          if (text) {
            input.focus();
            input.setSelectionRange(start, end);
            const ok = document.execCommand('insertText', false, text);
            if (!ok) {
              input.setRangeText(text, start, end, 'end');
              input.dispatchEvent(new Event('input', { bubbles: true }));
            }
            return;
          }
        }
        await pasteClipboardImageAsAttachment();
      } catch (err) {
        toast(`粘贴失败：${(err && err.message) || err}`, true);
      }
    }
  }

  function bindInputExperience() {
    // 全局拦截文件拖放：避免 Electron 默认导航到 file:// 打开文件
    document.addEventListener('dragenter', (e) => {
      if (!dragHasFiles(e)) return;
      e.preventDefault();
      if (!chatDropAllowed()) {
        hideDropOverlay();
        return;
      }
      dropDepth += 1;
      showDropOverlay();
    }, true);
    document.addEventListener('dragover', (e) => {
      if (!dragHasFiles(e)) return;
      e.preventDefault();
      const allowed = chatDropAllowed();
      try {
        e.dataTransfer.dropEffect = allowed ? 'copy' : 'none';
      } catch {}
      if (allowed) showDropOverlay();
      else hideDropOverlay();
    }, true);
    document.addEventListener('dragleave', (e) => {
      if (!dragHasFiles(e)) return;
      if (!chatDropAllowed()) {
        hideDropOverlay();
        return;
      }
      dropDepth = Math.max(0, dropDepth - 1);
      if (dropDepth === 0) hideDropOverlay();
    }, true);
    document.addEventListener('drop', (e) => {
      if (!dragHasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      const allowed = chatDropAllowed();
      hideDropOverlay();
      if (!allowed) return;
      const files = e.dataTransfer && e.dataTransfer.files;
      if (!files || !files.length) return;
      readDroppedOrPastedFileList(files)
        .then(() => {
          if (els.input && !stream) els.input.focus();
        })
        .catch((err) => {
          toast(`添加失败：${(err && err.message) || err}`, true);
        });
    }, true);

    // Ctrl+V：纯文本走原生粘贴；剪贴板是图片时转为图片附件
    if (els.input) {
      els.input.addEventListener('paste', (e) => {
        handleComposerPasteEvent(e).catch((err) => {
          toast(`粘贴失败：${(err && err.message) || err}`, true);
        });
      });
      els.input.addEventListener('contextmenu', (e) => {
        if (currentView !== 'chat') return;
        e.preventDefault();
        const rect = els.input.getBoundingClientRect();
        const x = Number.isFinite(e.clientX) && (e.clientX || e.clientY) ? e.clientX : rect.left + 18;
        const y = Number.isFinite(e.clientY) && (e.clientX || e.clientY) ? e.clientY : rect.top + 22;
        openInputCtxMenu(x, y);
      });
    }

    // 点击菜单外 / Esc / 窗口失焦 / 尺寸变化时收起
    document.addEventListener('mousedown', (e) => {
      if (!inputCtxOpen) return;
      const menu = $('inputCtxMenu');
      if (menu && menu.contains(e.target)) return;
      closeInputCtxMenu();
    });
    document.addEventListener('keydown', (e) => {
      if (!inputCtxOpen) return;
      const menu = $('inputCtxMenu');
      const items = menu ? Array.from(menu.querySelectorAll('.ctx-item')).filter((el) => !el.disabled && !el.hidden) : [];
      const cur = items.indexOf(document.activeElement);
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeInputCtxMenu();
        if (els.input) els.input.focus();
        return;
      }
      if (e.key === 'Tab') {
        // 键盘可达性：Tab / Shift+Tab 在菜单项之间循环，不把焦点丢到背后页面（Esc 才关闭并回到输入框）
        e.preventDefault();
        e.stopPropagation();
        if (!items.length) return;
        const next = e.shiftKey
          ? (cur < 0 ? items.length - 1 : (cur - 1 + items.length) % items.length)
          : (cur < 0 ? 0 : (cur + 1) % items.length);
        try {
          items[next].focus({ preventScroll: true });
        } catch {
          /* 忽略 */
        }
        return;
      }
      if (!items.length) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        e.stopPropagation();
        let next = cur;
        if (e.key === 'Home') next = 0;
        else if (e.key === 'End') next = items.length - 1;
        else if (e.key === 'ArrowDown') next = cur < 0 ? 0 : (cur + 1) % items.length;
        else next = cur < 0 ? items.length - 1 : (cur - 1 + items.length) % items.length;
        try {
          items[next].focus({ preventScroll: true });
        } catch {
          /* 忽略 */
        }
      }
    }, true);
    window.addEventListener('blur', () => {
      hideDropOverlay();
      closeInputCtxMenu();
    });
    window.addEventListener('resize', closeInputCtxMenu);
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
    delete conv.ctxBaseline; // 重新生成会改写助手消息，旧基线不再代表当前上下文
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
    const s = stream;
    // 先标记 stopped：reader.cancel() 会让挂起的 read() 正常返回 done（而非抛 AbortError），
    // 必须由我们自己锁定“用户停止”语义，避免流提前结束后被当成正常完成或触发自动重试。
    s.msg.stopped = true;
    s.msg.truncated = false;
    s.msg.recoveryNote = '';
    // 先取消 reader（尽快让 Chromium 关闭连接，让 llama-server 感知断连并取消任务），再 abort fetch。
    try {
      if (s.reader && typeof s.reader.cancel === 'function') s.reader.cancel().catch(() => {});
    } catch {
      /* 忽略 */
    }
    try {
      s.controller.abort();
    } catch {
      /* 忽略 */
    }
    scheduleStreamRender();
    updateComposer();
  }

  /** 把本轮 usage 写入会话基线（无 usage 时按 T0-2 兜底：timings.prompt_n + cache_n / predicted_n） */
  function commitContextBaseline(conv, msg, finalTimings) {
    if (!conv || !msg || msg.error) return false;
    let promptTokens = 0;
    let completionTokens = 0;
    let source = '';
    const u = msg.usage;
    if (u && Number.isFinite(Number(u.prompt_tokens)) && Number(u.prompt_tokens) > 0) {
      promptTokens = Math.round(Number(u.prompt_tokens));
      if (Number.isFinite(Number(u.completion_tokens)) && Number(u.completion_tokens) >= 0) {
        completionTokens = Math.round(Number(u.completion_tokens));
      } else if (Number.isFinite(Number(u.total_tokens))) {
        completionTokens = Math.max(0, Math.round(Number(u.total_tokens) - promptTokens));
      }
      source = 'usage';
    } else if (finalTimings && Number(finalTimings.prompt_n) > 0) {
      promptTokens = Math.round(Number(finalTimings.prompt_n) + Math.max(0, Number(finalTimings.cache_n) || 0));
      completionTokens = Math.max(0, Math.round(Number(finalTimings.predicted_n) || 0));
      source = 'timings';
    }
    if (!(promptTokens > 0)) return false;
    conv.ctxBaseline = {
      promptTokens,
      completionTokens,
      reasoningTokens: Math.max(0, Math.round(Number(msg.reasoningTokens) || 0)),
      at: Date.now(),
      messageCount: Array.isArray(conv.messages) ? conv.messages.length : 0,
      modelId: msg.model || conv.modelId || selectedModel || '',
      source
    };
    return true;
  }

  async function runCompletion(conv, msg, opts = {}) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const isAppend = !!o.append;
    const appendBaseContent = isAppend && msg && msg.content ? msg.content : '';
    let controller = new AbortController();
    let meter = core.createSpeedMeter();
    let startedAt = performance.now();
    stream = {
      convId: conv.id,
      msg,
      controller,
      meter,
      startedAt,
      reader: null,
      appendPrefixTokens: isAppend && msg && msg.content ? core.estimateMessageTokens(msg.content) : 0
    };
    cancelStreamRenderTimer();
    lastStreamRenderAt = 0;
    msg.stopped = false;
    msg.error = null;
    msg.truncated = false;
    msg.finishReason = '';
    msg.autoRetried = false;
    msg.recoveryNote = '';
    msg.thinkingRecoveredOff = false;
    msg.tps = null;
    msg.usage = null;
    msg.usageDegraded = false;
    msg.contentTps = null;
    msg.reasoningTps = null;
    msg.reasoningTokens = 0;
    msg.contentTokens = 0;
    msg.reasoningApprox = false;
    msg.contentApprox = false;
    msg.reasoningInterrupted = false;
    msg.reasoningDone = false;
    msg.thinkingFirstMs = 0;
    msg.ttftMs = 0;
    msg.totalMs = 0;
    msg.timingsDegraded = false;
    msg.stage = '';
    msg.stageStartedAt = 0;
    msg.loadMs = 0;
    msg.warmMs = 0;
    if (!isAppend) {
      msg.content = '';
      msg.reasoning = '';
    }
    renderMessages();
    updateComposer();
    renderContextMeter();
    scrollMessagesToBottom();

    const settings = (info && info.settings) || {};
    const agent = o.systemPromptOverride
      ? { prompt: o.systemPromptOverride, temperature: null }
      : agentById(msg.agentId || conv.agentId);
    const cfg = AgentCore.resolveChatConfig(agent, settings, conv);
    const thinkingProfile = thinkingProfileForModel(msg.model || selectedModel || conv.modelId || '');
    const thinkingReq = AgentCore.buildThinkingRequest(thinkingProfile, cfg.thinkingLevel);
    msg.thinkingRequested = cfg.thinkingLevel;
    msg.thinkingLevel = thinkingReq.level;
    msg.thinkingEffort = thinkingReq.effort || '';
    msg.thinkingDegraded = !!thinkingReq.degraded;
    msg.thinkingDegradedReason = thinkingReq.degraded ? (thinkingReq.reason || '当前模型不支持该档位，已按模板默认') : '';
    msg.thinkingDisabledForModel = false;
    const base = service.url || `http://127.0.0.1:${service.port}`;
    const payloadMessages = [];
    if (cfg.systemPrompt && cfg.systemPrompt.trim()) payloadMessages.push({ role: 'system', content: cfg.systemPrompt });
    for (const m of conv.messages) {
      if (m === msg) {
        if (isAppend && msg.content) payloadMessages.push({ role: 'assistant', content: msg.content });
        continue;
      }
      if (m.role === 'user') {
        const atts = Array.isArray(m.attachments) ? m.attachments : [];
        const visualAtts = atts.filter((a) => isImageAttachment(a) || isVideoAttachment(a));
        const urls = [];
        const missing = [];
        for (const a of visualAtts) {
          const ids = isVideoAttachment(a) ? videoFrameIds(a) : [a.imageId || a.id || ''];
          const label = a.name || (isVideoAttachment(a) ? '未命名视频' : '未命名图片');
          for (let i = 0; i < ids.length; i++) {
            const imageId = ids[i];
            let url = imageId ? imageDataUrlCache.get(imageId) : '';
            if (!url && imageId) url = await loadImageDataUrl(imageId);
            if (url) urls.push(url);
            else missing.push(isVideoAttachment(a) ? `${label} 第 ${i + 1} 帧` : label);
          }
        }
        let textPart = AgentCore.buildAttachmentContext(m.content, atts);
        if (missing.length) {
          const note = `（提示：以下图片/视频帧附件在本机已找不到，未能随本轮发送：${missing.join('、')}）`;
          textPart = textPart ? `${textPart}\n\n${note}` : note;
        }
        payloadMessages.push({ role: 'user', content: core.buildOpenAIMessageContent(textPart, urls) });
      } else if (m.role === 'assistant' && m.content && !m.error && !m.toolData) payloadMessages.push({ role: 'assistant', content: m.content });
    }
    if (isAppend) {
      payloadMessages.push({ role: 'user', content: '请紧接着上文继续写，直接续写，不要重复任何前文内容，也不要复述提示。' });
    }
    const body = {
      model: msg.model || selectedModel,
      messages: payloadMessages,
      stream: true,
      temperature: cfg.temperature,
      top_p: cfg.topP,
      repeat_penalty: cfg.repeatPenalty,
      max_tokens: cfg.maxTokens > 0 ? cfg.maxTokens : -1,
      cache_prompt: true,
      // T1-3：末 chunk 带 usage，用于上下文基线校准（旧版引擎 400 时自动降级）
      stream_options: { include_usage: true },
      // T0-2 H3：每 token 附 timings；旧版引擎不支持时 400 自动降级并切滑窗估算
      timings_per_token: true
    };
    if (Number.isInteger(cfg.topK) && cfg.topK > 0) body.top_k = cfg.topK;
    // T1-1 思考契约：off 只发 chat_template_kwargs.enable_thinking=false；
    // low/medium/high 只发顶层 reasoning_effort；auto 两者都不发，跟随模板默认。
    if (thinkingReq.fields.chat_template_kwargs) {
      body.chat_template_kwargs = { ...thinkingReq.fields.chat_template_kwargs };
    }
    if (thinkingReq.fields.reasoning_effort) body.reasoning_effort = thinkingReq.fields.reasoning_effort;
    // 明确不发数字思考预算（T0-1 证实 reasoning_budget 被引擎忽略）

    const postChat = (payloadObj) => fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payloadObj),
      signal: controller.signal
    });
    const parseErrorJson = (txt, status) => {
      try {
        const j = JSON.parse(txt);
        if (j && j.error && j.error.message) {
          const raw = String(j.error.message);
          if (/image input is not supported|mmproj|multimodal/i.test(raw)) {
            return `当前模型未启用视觉输入（mmproj 未加载）。请确认模型目录包含 mmproj 视觉配件，并在「模型」工作区重启服务。原始错误：${raw}`;
          }
          return raw;
        }
      } catch {
        /* 非 JSON 错误体 */
      }
      const plain = txt ? txt.slice(0, 300) : `请求失败（HTTP ${status}）`;
      if (/image input is not supported|mmproj/i.test(plain)) {
        return `当前模型未启用视觉输入（mmproj 未加载）。请确认模型目录包含 mmproj 视觉配件，并在「模型」工作区重启服务。`;
      }
      return plain;
    };

    const baseBody = body;
    let finalTimings = null;
    let autoRecoverReason = '';
    // v3.6：首轮发送前显式等待模型加载并做一次性预热；阶段在消息气泡内实时展示，可点「停止」中断
    let prepOk = true;
    try {
      const warmSys = (baseBody.messages || []).find((m) => m && m.role === 'system');
      await ensureModelReadyForChat(base, baseBody.model, msg, controller, {
        systemPrompt: warmSys ? String(warmSys.content || '') : '',
        chatTemplateKwargs: baseBody.chat_template_kwargs || null,
        reasoningEffort: baseBody.reasoning_effort || ''
      });
      if (msg.stopped) prepOk = false;
      else {
        // 加载/预热不计入生成速度与首字延迟，统计只反映真实推理阶段。
        // BUG-LOAD-001：预热超时（warmMs=0 不计显示）时同样要在这里归零计时，
        // 否则 30s 的预热超时等待会被算进「首字」。
        meter = core.createSpeedMeter();
        startedAt = performance.now();
        stream.meter = meter;
        stream.startedAt = startedAt;
      }
    } catch (err) {
      prepOk = false;
      if (err && err.name === 'AbortError') msg.stopped = true;
      else msg.error = (err && err.message) || String(err);
    }
    if (!prepOk) {
      msg.stage = '';
      msg.stageStartedAt = 0;
      stopStreamWaitTicker();
    }
    try {
      if (!prepOk) {
        // 加载/预热阶段失败或被用户停止：跳过生成，直接进入收尾
      } else
      // v3.5：最多尝试 2 次。第 1 次按用户/智能体档位请求；
      // 若检测到思考退化重复或思考耗尽输出上限且没有正文，则自动关闭思考重试一次。
      for (let attempt = 0; attempt < 2; attempt++) {
        const attemptBody = JSON.parse(JSON.stringify(baseBody));
        if (attempt > 0) {
          msg.autoRetried = true;
          msg.thinkingRecoveredOff = true;
          msg.recoveryNote = core.recoveryNoteText(autoRecoverReason);
          delete attemptBody.chat_template_kwargs;
          delete attemptBody.reasoning_effort;
          const offReq = AgentCore.buildThinkingRequest(thinkingProfile, 'off');
          if (offReq.fields && offReq.fields.chat_template_kwargs) {
            attemptBody.chat_template_kwargs = { ...offReq.fields.chat_template_kwargs };
          } else if (offReq.fields && offReq.fields.reasoning_effort) {
            attemptBody.reasoning_effort = offReq.fields.reasoning_effort;
          } else if (offReq.degraded) {
            // 模型模板不支持显式关闭思考：尝试 low 档；仍不支持则保持 auto（不发送字段）
            const lowReq = AgentCore.buildThinkingRequest(thinkingProfile, 'low');
            if (!lowReq.degraded && lowReq.fields && lowReq.fields.reasoning_effort) {
              attemptBody.reasoning_effort = lowReq.fields.reasoning_effort;
            }
          }
          msg.reasoning = '';
          msg.content = appendBaseContent;
          msg.reasoningDone = false;
          msg.reasoningInterrupted = false;
          msg.reasoningApprox = false;
          msg.contentApprox = false;
          msg.finishReason = '';
          msg.usage = null;
          msg.usageDegraded = false;
          msg.timingsDegraded = false;
          msg.tps = null;
          msg.contentTps = null;
          msg.reasoningTps = null;
          msg.reasoningTokens = 0;
          msg.contentTokens = 0;
          msg.ttftMs = 0;
          msg.thinkingFirstMs = 0;
          finalTimings = null;
          controller = new AbortController();
          meter = core.createSpeedMeter();
          startedAt = performance.now();
          stream.controller = controller;
          stream.meter = meter;
          stream.startedAt = startedAt;
          stream.reader = null;
          renderMessages();
          updateComposer();
        }
        try {
          let res = await postChat(attemptBody);
          if (res.status === 400) {
            const err400 = await res.text().catch(() => '');
            let retry = false;
            if (attemptBody.timings_per_token && /timings_per_token/i.test(err400)) {
              // 旧版引擎不认识 timings_per_token：去掉该字段重试一次，自动走客户端滑窗估算
              delete attemptBody.timings_per_token;
              msg.timingsDegraded = true;
              retry = true;
            }
            if (attemptBody.stream_options && /stream_options|include_usage/i.test(err400)) {
              // 旧版引擎不支持 stream_options：去掉后重试一次，结束时改用 timings.prompt_n/cache_n 兜底基线
              delete attemptBody.stream_options;
              msg.usageDegraded = true;
              retry = true;
            }
            if ((attemptBody.chat_template_kwargs || attemptBody.reasoning_effort !== undefined) && /chat_template_kwargs|reasoning_effort|reasoning|template|template_kwargs/i.test(err400)) {
              // 模板不支持所选思考字段：按契约降级为 auto（不带任何思考字段）重试一次，并在消息元信息标注
              delete attemptBody.chat_template_kwargs;
              delete attemptBody.reasoning_effort;
              msg.thinkingDegraded = true;
              msg.thinkingDegradedReason = '模型模板不接受所选思考字段，已按模板默认降级重试一次';
              msg.thinkingLevel = 'auto';
              msg.thinkingEffort = '';
              msg.thinkingDisabledForModel = true;
              retry = true;
            }
            if (retry) res = await postChat(attemptBody);
            else throw new Error(parseErrorJson(err400, 400));
          }
          if (!res.ok) {
            const errText = await res.text().catch(() => '');
            throw new Error(parseErrorJson(errText, res.status));
          }
          if (!res.body) throw new Error('服务没有返回内容流');

          const reader = res.body.getReader();
          stream.reader = reader;
          const decoder = new TextDecoder('utf-8');
          const parser = core.createSseParser();
          const handleEvents = (events) => {
            for (const ev of events) {
              if (ev.kind === 'error') throw new Error(ev.message);
              if (ev.kind === 'chunk') {
                if (ev.reasoning) msg.reasoning = (msg.reasoning || '') + ev.reasoning;
                if (ev.content) msg.content += ev.content;
                if (ev.timings) finalTimings = ev.timings;
                if (ev.usage) msg.usage = ev.usage;
                if (ev.finishReason) msg.finishReason = ev.finishReason;
                syncStatsToMsg(msg, meter.ingest({
                  content: ev.content,
                  reasoning: ev.reasoning,
                  timings: ev.timings
                }, performance.now()), startedAt);
                if (ev.content || ev.reasoning || ev.timings) scheduleStreamRender();
                // 流式期间尽早识别退化的思考（如整屏重复斜杠），立刻断开连接并重试，避免耗尽输出上限。
                const newContent = isAppend ? msg.content.slice(appendBaseContent.length) : msg.content;
                if (!newContent.trim() && msg.reasoning) {
                  const deg = core.detectDegenerateReasoning(msg.reasoning);
                  if (deg.degenerate) {
                    const err = new Error('检测到思考内容异常重复：' + deg.reason);
                    err.name = 'DegenerateReasoningError';
                    throw err;
                  }
                }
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
          if (stream.reader === reader) stream.reader = null;
          const newContent = isAppend ? msg.content.slice(appendBaseContent.length) : msg.content;
          const recover = core.shouldAutoRecoverTurn({
            finishReason: msg.finishReason,
            content: newContent,
            reasoning: msg.reasoning,
            stopped: msg.stopped,
            error: msg.error,
            autoRetried: attempt > 0
          });
          if (recover && attempt === 0) {
            autoRecoverReason = recover;
            continue;
          }
          break;
        } catch (err) {
          if (err && err.name === 'DegenerateReasoningError') {
            try {
              if (stream.reader && typeof stream.reader.cancel === 'function') await stream.reader.cancel();
            } catch {
              /* 忽略 */
            }
            try {
              controller.abort();
            } catch {
              /* 忽略 */
            }
            stream.reader = null;
            if (msg.stopped) break;
            if (attempt === 0) {
              autoRecoverReason = 'degenerate_reasoning';
              continue;
            }
            msg.error = '检测到思考内容持续异常重复，已停止生成；请重试或关闭思考后再试。';
            break;
          }
          if (err && err.name === 'AbortError') msg.stopped = true;
          else msg.error = (err && err.message) || String(err);
          break;
        }
      }
    } finally {
      stopStreamWaitTicker();
      msg.stage = '';
      msg.stageStartedAt = 0;
      cancelStreamRenderTimer();
      const endPhase = meter.snapshot().phase;
      const interrupted = !!(msg.stopped || msg.error) && endPhase === 'reasoning';
      const finalStats = meter.finalize(finalTimings, { interrupted });
      syncStatsToMsg(msg, finalStats, startedAt);
      const tps = finalTimings && Number(finalTimings.predicted_per_second);
      if (tps && Number.isFinite(tps) && tps > 0) msg.tps = Math.round(tps * 10) / 10;
      else if (finalStats.contentTps > 0) msg.tps = Math.round(finalStats.contentTps * 10) / 10;
      else if (finalStats.reasoningTps > 0) msg.tps = Math.round(finalStats.reasoningTps * 10) / 10;
      msg.reasoningDone = true;
      msg.totalMs = Math.max(0, Math.round(performance.now() - startedAt));
      msg.truncated = msg.finishReason === 'length' && !msg.stopped && !msg.error;
      stream = null;
      commitContextBaseline(conv, msg, finalTimings);
      conv.updatedAt = Date.now();
      saveConversations();
      if (activeId === conv.id) {
        renderMessages();
        scrollMessagesToBottom();
      }
      updateComposer();
      renderContextMeter();
      refreshModels();
      if (msg.error) toast(`生成失败：${msg.error}`, true);
    }
  }

  async function continueCompletion(conv, msg) {
    if (!conv || !msg || stream || toolRunning) {
      if (stream || toolRunning) toast('正在生成中，请稍候再继续');
      return;
    }
    if (service.status !== 'running') {
      toast('本地服务未启动，请先启动服务再继续生成', true);
      return;
    }
    await runCompletion(conv, msg, { append: true });
  }

  async function sendMessage(rawText) {
    let text = String(rawText == null ? '' : rawText).trim();
    if (transcribeRunning) {
      toast('视频台词正在本地转写中，请等待完成或点击取消后再发送');
      return;
    }
    const hasAttachments = pendingAttachments.length > 0;
    const pendingVisual = pendingAttachments.filter((a) => a && (a.kind === 'image' || a.kind === 'video'));
    if ((!text && !hasAttachments) || stream || toolRunning) return;
    closeDraftOptPopover();
    let agent = chatAgent();
    // v4.3：聊天关键词自动加载全局技能（仅当当前是「通用助手」时自动切换，避免覆盖用户手动选择的技能）
    if (typeof autoLoadSkillForText === 'function') {
      const triggered = autoLoadSkillForText(text);
      if (triggered) agent = chatAgent();
    }
    if (isToolAgent(agent) && hasAttachments) {
      toast('当前技能为内置工具，不支持图片、视频或文本附件；请先移除附件或切换到通用助手等对话技能', true);
      return;
    }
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
      if (pendingVisual.length && modelVisionState(selectedModel) === false) {
        toast('当前模型未启用视觉输入（mmproj 未加载），请切换支持视觉的模型', true);
        return;
      }
    }

    const files = pendingAttachments.slice();
    pendingAttachments = [];
    renderAttachments();
    let conv = activeConv();
    const fallbackTitle = pendingVisual.length
      ? `${pendingVisual[0].kind === 'video' ? '视频' : '图片'}：${pendingVisual[0].name || (pendingVisual[0].kind === 'video' ? '视频' : '图片')}`
      : files[0]
        ? `文件：${files[0].name || '附件'}`
        : '';
    if (!conv) {
      conv = {
        id: newConvId(),
        title: core.makeTitle(text || fallbackTitle),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        modelId: isToolAgent(agent) ? '' : selectedModel,
        agentId: agent.id,
        messages: []
      };
      // 仅当用户在新会话里显式点过底栏档位才写入覆盖；否则保持无覆盖，继承智能体偏好/全局默认
      if (AgentCore.THINKING_LEVELS.includes(draftThinkingLevel)) conv.thinkingLevel = draftThinkingLevel;
      draftThinkingLevel = '';
      conversations.unshift(conv);
      activeId = conv.id;
    } else {
      conv.agentId = agent.id;
      if (!isToolAgent(agent)) conv.modelId = selectedModel;
      conv.updatedAt = Date.now();
      if (!conv.title || conv.title === '新对话') conv.title = core.makeTitle(text || fallbackTitle);
      const i = conversations.indexOf(conv);
      if (i > 0) {
        conversations.splice(i, 1);
        conversations.unshift(conv);
      }
    }

    const userMsg = { role: 'user', content: text, ts: Date.now() };
    if (files.length) {
      userMsg.attachments = files.map((f) => {
        if (f.kind === 'image') {
          if (f.imageId && f.dataUrl) imageDataUrlCache.set(f.imageId, f.dataUrl);
          return { kind: 'image', imageId: f.imageId, name: f.name, size: f.size, mime: f.mime || '' };
        }
        if (f.kind === 'video') {
          const frameIds = (f.frames || []).map((fr) => fr && fr.imageId).filter(Boolean);
          const frameTimes = (f.frames || []).map((fr) => Number(fr && fr.ts) || 0);
          for (const fr of f.frames || []) {
            if (fr && fr.imageId && fr.dataUrl && !imageDataUrlCache.has(fr.imageId)) imageDataUrlCache.set(fr.imageId, fr.dataUrl);
          }
          return {
            kind: 'video',
            videoId: f.videoId,
            name: f.name,
            size: f.size,
            mime: f.mime || 'video/mp4',
            duration: Number(f.duration) || 0,
            width: Number(f.width) || 0,
            height: Number(f.height) || 0,
            frameIds,
            frameTimes,
            frameCount: frameIds.length,
            posterId: frameIds[0] || '',
            sampling: f.sampling && typeof f.sampling === 'object' ? f.sampling : null,
            engine: f.engine || 'browser',
            transcript: f.transcript || null,
            audio: f.audio || null
          };
        }
        return { kind: 'text', name: f.name, size: f.size, content: f.content };
      });
    }
    conv.messages.push(userMsg);
    updateComposer();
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
    if (stream || toolRunning) {
      toast(stream ? '正在生成回复，请先停止生成再导出' : '正在执行工具，请稍候再导出');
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
    if (els.tabLocalModels) els.tabLocalModels.classList.toggle('is-on', modelCenterTab === 'local');
    if (els.tabOnlineModels) els.tabOnlineModels.classList.toggle('is-on', modelCenterTab === 'online');
    if (els.tabLocalModels) els.tabLocalModels.setAttribute('aria-selected', modelCenterTab === 'local' ? 'true' : 'false');
    if (els.tabOnlineModels) els.tabOnlineModels.setAttribute('aria-selected', modelCenterTab === 'online' ? 'true' : 'false');
    if (els.modelLocalPane) els.modelLocalPane.hidden = modelCenterTab !== 'local';
    if (els.modelOnlinePane) els.modelOnlinePane.hidden = modelCenterTab !== 'online';
    if (els.modelLocalPane) els.modelLocalPane.classList.toggle('is-on', modelCenterTab === 'local');
    if (els.modelOnlinePane) els.modelOnlinePane.classList.toggle('is-on', modelCenterTab === 'online');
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

  function engineSourcesFromSettings(s) {
    const obj = s || {};
    const list = Array.isArray(obj.engineCustomSources) ? obj.engineCustomSources.map((x) => String(x || '').trim()).filter(Boolean) : [];
    if (list.length) return list.slice(0, 3);
    return obj.engineCustomSource ? [String(obj.engineCustomSource).trim()].filter(Boolean) : [];
  }

  function engineSourceInputEls() {
    return [els.inputEngineCustomSource, els.inputEngineCustomSource2, els.inputEngineCustomSource3].filter(Boolean);
  }

  function collectEngineSourcesFromForm() {
    const out = [];
    for (const el of engineSourceInputEls()) {
      const v = String(el.value || '').trim();
      if (v && !out.includes(v)) out.push(v);
      if (out.length >= 3) break;
    }
    return out;
  }

  function setEngineSourceInputs(list, skipFocused = false) {
    const arr = Array.isArray(list) ? list : [];
    engineSourceInputEls().forEach((el, i) => {
      if (skipFocused && document.activeElement === el) return;
      el.value = arr[i] || '';
    });
  }

  function syncHfSettingsForm() {
    const s = (info && info.settings) || {};
    if (els.selectHfRoute) els.selectHfRoute.value = s.hfRoute || 'auto';
    if (els.inputHfMirror) els.inputHfMirror.value = s.hfCustomMirror || '';
    if (els.inputHfProxy) els.inputHfProxy.value = s.netProxy || s.hfProxy || '';
    if (els.selectEngineSource) els.selectEngineSource.value = s.engineDownloadSource || 'official';
    setEngineSourceInputs(engineSourcesFromSettings(s));
    if (els.inputHfToken) els.inputHfToken.value = s.hfToken || '';
  }

  function renderEngineSourceTestResult(box, r) {
    if (!box) return;
    box.hidden = false;
    box.dataset.auto = '0';
    box.textContent = '';
    for (const item of (r && r.results) || []) {
      const row = document.createElement('div');
      row.className = 'net-result-row ' + (item.ok ? 'is-ok' : 'is-fail');
      const name = document.createElement('b');
      name.textContent = item.label || '下载源';
      const st = document.createElement('span');
      st.textContent = item.ok
        ? `✓ 延迟 ${item.latencyMs || 0} ms · ${fmtEngSpeed(item.speedBps || 0)}（${fmtBytes(item.bytes || 0)}）`
        : `✕ ${item.error || '不可达'}（${item.latencyMs || 0} ms）`;
      row.append(name, st);
      box.append(row);
    }
    const tip = document.createElement('div');
    tip.className = 'net-result-tip';
    const rec = r && r.recommended;
    if (rec && rec.label) {
      const orderNote = r.order && r.order.length ? (r.orderChanged ? '；自定义加速源已按速度从快到慢重新排序' : '；自定义加速源顺序保持不变') : '';
      tip.textContent = `推荐：${rec.label}${rec.speedBps ? '（' + fmtEngSpeed(rec.speedBps) + '）' : ''}${orderNote}`;
    } else {
      tip.textContent = '所有下载源测速均未成功；已保存设置不受影响，下载时仍会按原顺序尝试并回退 GitHub 官方直连。';
    }
    if (r && Number(r.invalidCount) > 0) {
      tip.textContent += `（已跳过 ${r.invalidCount} 个无效或重复的加速源地址）`;
    }
    box.append(tip);
  }

  async function runEngineSourceTest() {
    if (!api.engine || typeof api.engine.testSources !== 'function') {
      toast('当前客户端不支持下载源测速', true);
      return null;
    }
    const btn = els.btnEngineSourceTest;
    const box = els.engineSourceTestResult;
    const sources = collectEngineSourcesFromForm();
    if (btn) {
      btn.disabled = true;
      btn.textContent = '测速中…';
    }
    if (box) {
      box.hidden = false;
      box.dataset.auto = '0';
      box.textContent = sources.length
        ? `正在测速官方直连与 ${sources.length} 个自定义加速源（每项最多约 6 秒）…`
        : '正在测速官方直连（最多约 6 秒）…';
    }
    try {
      const r = await api.engine.testSources({ customSources: sources });
      if (!r || r.ok === false || !Array.isArray(r.results)) {
        const msg = (r && r.message) || '测速失败';
        if (box) {
          box.textContent = '';
          const p = document.createElement('div');
          p.className = 'net-result-err';
          p.textContent = `测速失败：${msg}（已保存设置不受影响）`;
          box.append(p);
        }
        toast(`下载源测速失败：${msg}`, true);
        return r;
      }
      renderEngineSourceTestResult(box, r);
      const order = Array.isArray(r.order) ? r.order.filter(Boolean).slice(0, 3) : [];
      let applied = false;
      if (order.length && order.join('|') !== sources.join('|')) {
        setEngineSourceInputs(order);
        const saveR = await api.updateSettings({ engineCustomSources: order, engineCustomSource: order[0] || '' });
        if (saveR && saveR.ok) {
          if (saveR.info) applyInfo(saveR.info);
          applied = true;
        } else {
          toast(`测速排序未能保存：${(saveR && saveR.message) || '设置无效'}（可点击「保存网络设置」重试）`, true);
        }
      }
      if (applied) toast('已按测速结果调整自定义加速源顺序并保存（下次下载生效）');
      else toast('下载源测速完成');
      return r;
    } catch (err) {
      const msg = (err && err.message) || String(err);
      if (box) {
        box.textContent = '';
        const p = document.createElement('div');
        p.className = 'net-result-err';
        p.textContent = `测速失败：${msg}（已保存设置不受影响）`;
        box.append(p);
      }
      toast(`下载源测速失败：${msg}`, true);
      return null;
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = '测速并优选';
      }
    }
  }

  async function saveHfSettingsAndTest() {
    const proxyVal = els.inputHfProxy ? els.inputHfProxy.value.trim() : '';
    const customSources = collectEngineSourcesFromForm();
    const payload = {
      hfRoute: els.selectHfRoute ? els.selectHfRoute.value : 'auto',
      hfCustomMirror: els.inputHfMirror ? els.inputHfMirror.value.trim() : '',
      hfProxy: proxyVal,
      netProxy: proxyVal,
      engineDownloadSource: els.selectEngineSource ? els.selectEngineSource.value : 'official',
      engineCustomSource: customSources[0] || '',
      engineCustomSources: customSources,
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

  function repoModalViewport() {
    const vw = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1280);
    const vh = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 800);
    return { vw, vh };
  }

  function repoModalLimits(vw, vh) {
    const maxW = Math.max(240, vw - REPO_MODAL_VIEWPORT_MARGIN);
    const maxH = Math.max(200, vh - REPO_MODAL_VIEWPORT_MARGIN);
    return {
      minW: Math.min(REPO_MODAL_MIN_W, maxW),
      minH: Math.min(REPO_MODAL_MIN_H, maxH),
      maxW,
      maxH
    };
  }

  function clampRepoModalValue(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }

  function clampRepoModalSize(w, h, vw, vh) {
    const lim = repoModalLimits(vw, vh);
    return {
      w: clampRepoModalValue(Number.isFinite(w) ? w : lim.minW, lim.minW, lim.maxW),
      h: clampRepoModalValue(Number.isFinite(h) ? h : lim.minH, lim.minH, lim.maxH)
    };
  }

  function repoModalMaximizedSize(vw, vh) {
    const lim = repoModalLimits(vw, vh);
    return {
      w: clampRepoModalValue(vw - REPO_MODAL_MAX_GAP, lim.minW, lim.maxW),
      h: clampRepoModalValue(vh - REPO_MODAL_MAX_GAP, lim.minH, lim.maxH)
    };
  }

  function readRepoModalGeometry() {
    try {
      const raw = storageGet(REPO_MODAL_GEO_KEY);
      if (!raw) return null;
      const o = JSON.parse(raw);
      if (!o || typeof o !== 'object') return null;
      const w = Number(o.w);
      const h = Number(o.h);
      return {
        w: Number.isFinite(w) && w > 0 ? w : 0,
        h: Number.isFinite(h) && h > 0 ? h : 0,
        maximized: !!o.maximized
      };
    } catch {
      return null;
    }
  }

  function saveRepoModalGeometry(geo = repoModalGeo) {
    if (!geo) return;
    storageSet(REPO_MODAL_GEO_KEY, JSON.stringify({
      w: Math.round(Number(geo.w) || 0),
      h: Math.round(Number(geo.h) || 0),
      maximized: !!geo.maximized
    }));
  }

  function syncRepoModalMaxUI(maximized) {
    if (els.repoModalDialog) els.repoModalDialog.classList.toggle('is-maximized', !!maximized);
    if (!els.btnRepoMax) return;
    const label = maximized ? '还原为默认尺寸' : '放大到近全屏';
    els.btnRepoMax.setAttribute('aria-pressed', maximized ? 'true' : 'false');
    els.btnRepoMax.setAttribute('aria-label', label);
    els.btnRepoMax.title = `${label}（双击标题栏切换）`;
  }

  function clearRepoModalUserPosition(modal) {
    if (!modal) return;
    modal.classList.remove('is-user-positioned');
    modal.style.position = '';
    modal.style.left = '';
    modal.style.top = '';
    modal.style.margin = '';
  }

  function applyRepoModalGeometry() {
    const modal = els.repoModalDialog;
    if (!modal) return;
    const { vw, vh } = repoModalViewport();
    if (!repoModalGeo) repoModalGeo = readRepoModalGeometry() || { w: 0, h: 0, maximized: false };
    clearRepoModalUserPosition(modal);
    modal.classList.remove('is-resizing');
    if (repoModalGeo.maximized) {
      const m = repoModalMaximizedSize(vw, vh);
      modal.style.width = `${m.w}px`;
      modal.style.height = `${m.h}px`;
      syncRepoModalMaxUI(true);
      return;
    }
    syncRepoModalMaxUI(false);
    if (repoModalGeo.w > 0 && repoModalGeo.h > 0) {
      const s = clampRepoModalSize(repoModalGeo.w, repoModalGeo.h, vw, vh);
      repoModalGeo.w = s.w;
      repoModalGeo.h = s.h;
      modal.style.width = `${s.w}px`;
      modal.style.height = `${s.h}px`;
    } else {
      modal.style.width = '';
      modal.style.height = '';
    }
  }

  function resetRepoModalToDefaultSize() {
    const modal = els.repoModalDialog;
    if (!modal) return;
    clearRepoModalUserPosition(modal);
    modal.classList.remove('is-maximized');
    modal.style.width = '';
    modal.style.height = '';
    repoModalGeo = { w: 0, h: 0, maximized: false };
    syncRepoModalMaxUI(false);
    try { localStorage.removeItem(REPO_MODAL_GEO_KEY); } catch { /* 忽略 */ }
  }

  function toggleRepoModalMaximize() {
    const modal = els.repoModalDialog;
    if (!modal || !els.repoModal || els.repoModal.hidden) return;
    if (!repoModalGeo) repoModalGeo = readRepoModalGeometry() || { w: 0, h: 0, maximized: false };
    const { vw, vh } = repoModalViewport();
    const currentlyMax = modal.classList.contains('is-maximized');
    if (!currentlyMax) {
      const rect = modal.getBoundingClientRect();
      repoModalGeo.w = Math.round(rect.width);
      repoModalGeo.h = Math.round(rect.height);
      repoModalGeo.maximized = true;
      clearRepoModalUserPosition(modal);
      const m = repoModalMaximizedSize(vw, vh);
      modal.style.width = `${m.w}px`;
      modal.style.height = `${m.h}px`;
      syncRepoModalMaxUI(true);
    } else {
      repoModalGeo.maximized = false;
      clearRepoModalUserPosition(modal);
      if (repoModalGeo.w > 0 && repoModalGeo.h > 0) {
        const s = clampRepoModalSize(repoModalGeo.w, repoModalGeo.h, vw, vh);
        repoModalGeo.w = s.w;
        repoModalGeo.h = s.h;
        modal.style.width = `${s.w}px`;
        modal.style.height = `${s.h}px`;
      } else {
        modal.style.width = '';
        modal.style.height = '';
      }
      syncRepoModalMaxUI(false);
    }
    saveRepoModalGeometry();
  }

  function clampRepoModalToViewport(opts = {}) {
    const modal = els.repoModalDialog;
    if (!modal || !els.repoModal || els.repoModal.hidden) return;
    const { vw, vh } = repoModalViewport();
    if (!repoModalGeo) repoModalGeo = { w: 0, h: 0, maximized: modal.classList.contains('is-maximized') };
    if (repoModalGeo.maximized || modal.classList.contains('is-maximized')) {
      repoModalGeo.maximized = true;
      clearRepoModalUserPosition(modal);
      const m = repoModalMaximizedSize(vw, vh);
      modal.style.width = `${m.w}px`;
      modal.style.height = `${m.h}px`;
      syncRepoModalMaxUI(true);
      return;
    }
    const hasInlineSize = !!(modal.style.width || modal.style.height);
    if (!hasInlineSize && !(repoModalGeo.w > 0 && repoModalGeo.h > 0)) {
      modal.style.width = '';
      modal.style.height = '';
      return;
    }
    const rect = modal.getBoundingClientRect();
    const s = clampRepoModalSize(
      repoModalGeo.w > 0 ? repoModalGeo.w : rect.width,
      repoModalGeo.h > 0 ? repoModalGeo.h : rect.height,
      vw,
      vh
    );
    repoModalGeo.w = s.w;
    repoModalGeo.h = s.h;
    modal.style.width = `${s.w}px`;
    modal.style.height = `${s.h}px`;
    if (modal.classList.contains('is-user-positioned')) {
      const half = REPO_MODAL_VIEWPORT_MARGIN / 2;
      const left = parseFloat(modal.style.left);
      const top = parseFloat(modal.style.top);
      const maxLeft = Math.max(half, vw - half - s.w);
      const maxTop = Math.max(half, vh - half - s.h);
      modal.style.left = `${clampRepoModalValue(Number.isFinite(left) ? left : half, half, maxLeft)}px`;
      modal.style.top = `${clampRepoModalValue(Number.isFinite(top) ? top : half, half, maxTop)}px`;
    }
    if (opts.save !== false) {
      clearTimeout(repoModalSaveTimer);
      repoModalSaveTimer = setTimeout(() => {
        repoModalSaveTimer = 0;
        saveRepoModalGeometry();
      }, 80);
    }
  }

  function beginRepoModalResize(e) {
    const modal = els.repoModalDialog;
    const handle = els.repoModalResize;
    if (!modal || !handle || !els.repoModal || els.repoModal.hidden) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    const rect = modal.getBoundingClientRect();
    modal.classList.add('is-user-positioned');
    modal.style.position = 'fixed';
    modal.style.left = `${rect.left}px`;
    modal.style.top = `${rect.top}px`;
    modal.style.margin = '0';
    modal.style.width = `${rect.width}px`;
    modal.style.height = `${rect.height}px`;
    modal.classList.remove('is-maximized');
    syncRepoModalMaxUI(false);
    if (!repoModalGeo) repoModalGeo = { w: Math.round(rect.width), h: Math.round(rect.height), maximized: false };
    repoModalGeo.maximized = false;
    repoModalDrag = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startW: rect.width,
      startH: rect.height,
      startLeft: rect.left,
      startTop: rect.top
    };
    try { handle.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
    modal.classList.add('is-resizing');
    document.body.classList.add('modal-resizing');
  }

  function moveRepoModalResize(e) {
    const drag = repoModalDrag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    const modal = els.repoModalDialog;
    if (!modal) return;
    if (e.pointerType === 'mouse' && e.buttons === 0) {
      endRepoModalResize(e);
      return;
    }
    e.preventDefault();
    const { vw, vh } = repoModalViewport();
    const lim = repoModalLimits(vw, vh);
    const half = REPO_MODAL_VIEWPORT_MARGIN / 2;
    const w = clampRepoModalValue(drag.startW + (e.clientX - drag.startX), lim.minW, lim.maxW);
    const h = clampRepoModalValue(drag.startH + (e.clientY - drag.startY), lim.minH, lim.maxH);
    const maxLeft = Math.max(half, vw - half - w);
    const maxTop = Math.max(half, vh - half - h);
    const left = clampRepoModalValue(drag.startLeft, half, maxLeft);
    const top = clampRepoModalValue(drag.startTop, half, maxTop);
    modal.style.width = `${w}px`;
    modal.style.height = `${h}px`;
    modal.style.left = `${left}px`;
    modal.style.top = `${top}px`;
  }

  function endRepoModalResize(e) {
    const drag = repoModalDrag;
    if (!drag) return;
    if (e && e.pointerId !== undefined && e.pointerId !== drag.pointerId) return;
    repoModalDrag = null;
    const modal = els.repoModalDialog;
    if (els.repoModalResize) {
      try { els.repoModalResize.releasePointerCapture(drag.pointerId); } catch { /* 忽略 */ }
    }
    if (modal) {
      modal.classList.remove('is-resizing');
      const rect = modal.getBoundingClientRect();
      if (repoModalGeo) {
        repoModalGeo.w = Math.round(rect.width);
        repoModalGeo.h = Math.round(rect.height);
        repoModalGeo.maximized = false;
        saveRepoModalGeometry();
      }
    }
    document.body.classList.remove('modal-resizing');
  }

  function onRepoModalResizeKeydown(e) {
    const modal = els.repoModalDialog;
    if (!modal || !els.repoModal || els.repoModal.hidden) return;
    if (e.key === 'Home') {
      e.preventDefault();
      resetRepoModalToDefaultSize();
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      toggleRepoModalMaximize();
      return;
    }
    const dirs = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const d = dirs[e.key];
    if (!d) return;
    e.preventDefault();
    const step = e.shiftKey ? 48 : 16;
    const rect = modal.getBoundingClientRect();
    const { vw, vh } = repoModalViewport();
    const lim = repoModalLimits(vw, vh);
    const w = clampRepoModalValue(rect.width + d[0] * step, lim.minW, lim.maxW);
    const h = clampRepoModalValue(rect.height + d[1] * step, lim.minH, lim.maxH);
    const half = REPO_MODAL_VIEWPORT_MARGIN / 2;
    if (modal.classList.contains('is-maximized')) {
      modal.classList.remove('is-maximized');
      syncRepoModalMaxUI(false);
    }
    if (modal.classList.contains('is-user-positioned')) {
      const maxLeft = Math.max(half, vw - half - w);
      const maxTop = Math.max(half, vh - half - h);
      modal.style.left = `${clampRepoModalValue(rect.left, half, maxLeft)}px`;
      modal.style.top = `${clampRepoModalValue(rect.top, half, maxTop)}px`;
    }
    modal.style.width = `${w}px`;
    modal.style.height = `${h}px`;
    if (!repoModalGeo) repoModalGeo = { w: 0, h: 0, maximized: false };
    repoModalGeo.w = Math.round(w);
    repoModalGeo.h = Math.round(h);
    repoModalGeo.maximized = false;
    saveRepoModalGeometry();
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
    applyRepoModalGeometry();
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
    if (repoModalDrag) endRepoModalResize();
    clearTimeout(repoModalClampTimer);
    repoModalClampTimer = 0;
    clearTimeout(repoModalSaveTimer);
    repoModalSaveTimer = 0;
    if (els.repoModalDialog) els.repoModalDialog.classList.remove('is-resizing');
    document.body.classList.remove('modal-resizing');
    const restoreTo = repoModalState && repoModalState.lastFocus;
    repoModalState = null;
    repoModalGeo = null;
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
    // 1.5) 用户在请求里点名了某个具体模型（如「诊断 Qwen4-35B-A3B-PLE-Q4」），但本地目录没有匹配项：
    //      明确返回未找到，绝不静默拿目录里第一个无关模型顶替诊断
    const explicitModel = /(?:诊断|体检|检查|看看|分析|我的)\s*(?:一下|这个)?\s*([A-Za-z][A-Za-z0-9_.]*(?:-[A-Za-z0-9_.]+)+)/i.exec(text);
    if (explicitModel && explicitModel[1]) return { missing: true, id: explicitModel[1] };
    // 2) 问「为什么报错 / 加载失败」且体检发现异常模型时，优先诊断异常模型
    const knownErrors = Object.values(healthMap).filter((r, idx, arr) => r && r.severity === 'error' && arr.findIndex((x) => x.modelId === r.modelId) === idx);
    if (/报错|失败|不兼容|加载不了|打不开|不能用|出错|崩/.test(text) && knownErrors.length) {
      return { id: knownErrors[0].modelId, filePath: knownErrors[0].filePath, status: 'failed' };
    }
    // 3) 只有当前明确选中的模型可作为兜底；不再静默拿目录里第一个模型顶替，
    //    否则用户泛问「为什么加载报错」且尚无体检结果时，会把一个正常模型误报成运行失败
    if (selectedModel) {
      const f = allEntries.find((e) => e.id === selectedModel);
      if (f) return f;
    }
    return null;
  }

  // v4.7.0 P0-①：只读工具统一经主进程编排账本执行（plan → execute → verified）。
  // 返回 { ok:true, result, operationId? } 或 { ok:false, error:{code,message}, operationId? }。
  // 仅当编排层不可用（账本损坏 / 初始化失败 / 旧 preload）时回退到旧直连只读路径 legacy()——两条路都不产生写副作用。
  async function runOrchestratedRead(tool, args, legacy) {
    const orch = api && api.orchestrator;
    let resp = null;
    if (orch && typeof orch.runRead === 'function') {
      try {
        resp = await orch.runRead({ tool, args, meta: { source: 'executeToolTurn' } });
      } catch (err) {
        resp = { ok: false, status: 'unavailable', code: 'ORCHESTRATOR_UNAVAILABLE', error: { code: 'ORCHESTRATOR_UNAVAILABLE', message: (err && err.message) || '编排层不可用' } };
      }
    }
    const unavailable = !resp || resp.status === 'unavailable';
    if (!unavailable) {
      if (resp.ok === true) return { ok: true, result: resp.result, operationId: resp.operationId };
      const e = resp.error || {};
      return { ok: false, operationId: resp.operationId, error: { code: e.code || resp.code || 'TOOL_FAILED', message: e.message || '工具执行失败' } };
    }
    if (typeof legacy === 'function') {
      try {
        const result = await legacy();
        return { ok: true, result, fallback: true };
      } catch (err) {
        return { ok: false, error: { code: (err && err.code) || 'LEGACY_FAILED', message: (err && err.message) || String(err) } };
      }
    }
    return { ok: false, error: { code: (resp && resp.code) || 'ORCHESTRATOR_UNAVAILABLE', message: (resp && resp.error && resp.error.message) || '编排层不可用' } };
  }

  // v4.7.0 P0-②：写工具只能走「planWrite（落账 awaiting-approval）→ 审批卡 → decideApproval（批准后同调用内执行）」。
  // 写工具没有直连回退：编排层不可用 / 计划被拒绝时一律 fail-closed，绝不改为直连下载。
  async function planOrchestratedWrite(payload) {
    const orch = api && api.orchestrator;
    if (!orch || typeof orch.planWrite !== 'function') {
      return { ok: false, status: 'unavailable', code: 'ORCHESTRATOR_UNAVAILABLE', error: { code: 'ORCHESTRATOR_UNAVAILABLE', message: '编排层不可用，写工具已停用（不会直连执行）' } };
    }
    try {
      const r = await orch.planWrite(payload || {});
      if (!r || typeof r !== 'object') {
        return { ok: false, status: 'unavailable', code: 'ORCHESTRATOR_UNAVAILABLE', error: { code: 'ORCHESTRATOR_UNAVAILABLE', message: '编排层无响应，写工具已停用' } };
      }
      return r;
    } catch (err) {
      return { ok: false, status: 'unavailable', code: 'ORCHESTRATOR_UNAVAILABLE', error: { code: 'ORCHESTRATOR_UNAVAILABLE', message: (err && err.message) || '编排层不可用' } };
    }
  }

  /** 写工具前置探活：编排层不可用（如账本损坏）时直接停用写工具，不发任何检索/下载请求 */
  async function orchestratorAvailable() {
    const orch = api && api.orchestrator;
    if (!orch || typeof orch.status !== 'function' || typeof orch.planWrite !== 'function') return false;
    try {
      const st = await orch.status();
      return !!(st && st.ok === true);
    } catch {
      return false;
    }
  }

  /** 下载意图 → 选量化规格：先匹配用户文本里的量化名（取最长命中），否则推荐项，否则第一个主模型 */
  function pickQuantGroupForDownload(groups, userText) {
    const all = Array.isArray(groups) ? groups : [];
    const mains = all.filter((g) => g && g.role === 'main');
    const pool = mains.length ? mains : all;
    if (!pool.length) return null;
    const text = String(userText || '').toLowerCase();
    let best = null;
    let bestLen = 0;
    for (const g of pool) {
      for (const key of [g.label, g.quant]) {
        const k = String(key || '').toLowerCase();
        if (k && k.length > bestLen && text.includes(k)) {
          best = g;
          bestLen = k.length;
        }
      }
    }
    if (best) return best;
    const rec = pool.find((g) => g && g.isRecommended);
    if (rec) return rec;
    return pool.find((g) => Array.isArray(g.files) && g.files.length) || pool[0];
  }

  function lastWebContextFor(conv, msg) {
    const list = conv && Array.isArray(conv.messages) ? conv.messages : [];
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (!m || m === msg || m.role !== 'assistant' || !m.toolData || typeof m.toolData !== 'object') continue;
      const td = m.toolData;
      const ctx = td.webCtx && typeof td.webCtx === 'object' ? td.webCtx : (td.webAnswer && td.webAnswer.webCtx) || null;
      if (ctx && Array.isArray(ctx.sources) && ctx.sources.length) return ctx;
    }
    return null;
  }

  function articleToWebSource(art, fallback = {}) {
    const a = art && typeof art === 'object' ? art : {};
    const fb = fallback && typeof fallback === 'object' ? fallback : {};
    const url = String(a.finalUrl || a.url || fb.url || '').trim();
    const text = String(a.text || fb.snippet || '').trim();
    return {
      title: String(a.title || fb.title || url).slice(0, 160),
      url,
      snippet: String(fb.snippet || a.description || '').replace(/\s+/g, ' ').slice(0, 300),
      text,
      charCount: Number(a.charCount) || text.length,
      truncated: !!a.truncated
    };
  }

  /** 调本机已启动的 llama.cpp 服务做网页总结/追问（非流式；任何失败返回 {ok:false} 由调用方降级，不抛） */
  async function requestLocalWebSummary({ question, sources, mode, historyNote, msg }) {
    const WA = window.WebAssistant;
    if (!WA) return { ok: false, reason: '网页助手模块未加载' };
    if (!service || service.status !== 'running' || !service.url) {
      return { ok: false, reason: '本地模型未启动' };
    }
    const modelId = selectedModel || (Array.isArray(models) && models.find((m) => m && m.loaded) && models.find((m) => m && m.loaded).id) || (Array.isArray(models) && models[0] && models[0].id) || '';
    if (!modelId) return { ok: false, reason: '没有可用的本地模型' };
    const base = String(service.url).replace(/\/+$/, '');
    const messages = WA.buildSummaryMessages({ question, sources, mode, historyNote });
    const ctrl = new AbortController();
    try {
      // 模型可能尚未加载：复用现有 /models/load + 轮询 + 预热链路（失败则降级，不影响搜索/正文结果）
      msg.stage = 'loading';
      msg.stageStartedAt = Date.now();
      await ensureModelReadyForChat(base, modelId, msg, ctrl, {});
    } catch (err) {
      return { ok: false, reason: `模型加载失败：${(err && err.message) || err}` };
    } finally {
      msg.stage = '';
      msg.stageStartedAt = 0;
      try { stopStreamWaitTicker(); } catch { /* ignore */ }
    }
    const timer = setTimeout(() => ctrl.abort(), 90000);
    const doFetch = (extra) => fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: modelId,
        messages,
        temperature: 0.2,
        top_p: 0.9,
        max_tokens: 900,
        stream: false,
        cache_prompt: true,
        ...extra
      }),
      signal: ctrl.signal
    });
    try {
      let res = await doFetch({ chat_template_kwargs: { enable_thinking: false } });
      if (res.status === 400) {
        const t = await res.text().catch(() => '');
        if (/chat_template_kwargs|reasoning|template/i.test(t)) res = await doFetch({});
        else return { ok: false, reason: `模型服务返回 400：${t.slice(0, 120)}` };
      }
      if (!res.ok) {
        const t = await res.text().catch(() => '');
        return { ok: false, reason: `模型服务返回 ${res.status}：${t.slice(0, 120)}` };
      }
      const raw = await res.text();
      let content = '';
      try {
        const data = JSON.parse(raw);
        if (data && data.error) return { ok: false, reason: (data.error.message || String(data.error)).slice(0, 160) };
        const c0 = data && Array.isArray(data.choices) ? data.choices[0] : null;
        content =
          (c0 && c0.message && typeof c0.message.content === 'string' && c0.message.content) ||
          (c0 && typeof c0.text === 'string' && c0.text) ||
          (typeof data.content === 'string' && data.content) ||
          '';
      } catch (e) {
        if (!(e instanceof SyntaxError)) return { ok: false, reason: `模型返回无法解析：${(e && e.message) || e}` };
        let sse = '';
        for (const line of raw.split(/\r?\n/)) {
          const t = line.trim();
          if (!t.startsWith('data:')) continue;
          const p = t.slice(5).trim();
          if (!p || p === '[DONE]') continue;
          try {
            const obj = JSON.parse(p);
            const d = obj.choices && obj.choices[0] && obj.choices[0].delta;
            if (d && typeof d.content === 'string') sse += d.content;
          } catch { /* ignore */ }
        }
        content = sse;
      }
      if (content && content.trim()) return { ok: true, content: content.trim(), modelId };
      return { ok: false, reason: '模型没有返回可用总结' };
    } catch (err) {
      return { ok: false, reason: err && err.name === 'AbortError' ? '模型总结超时' : `模型总结失败：${(err && err.message) || err}` };
    } finally {
      clearTimeout(timer);
    }
  }

  /** 生成网页答案：模型在线→AI 总结+来源；离线/失败→原文摘录降级（不编造） */
  async function summarizeWebSources({ question, sources, mode, historyNote, searchResults, msg }) {
    const WA = window.WebAssistant;
    if (!WA) throw new Error('网页助手模块未加载，请重启启动台');
    const cleanSources = WA.normalizeSources(sources, { maxTotalChars: 8000, maxPerSourceChars: 3500, maxSources: 3 });
    const stored = WA.truncateSourcesForStorage(cleanSources, { maxSources: 3, maxChars: 2500 });
    const model = await requestLocalWebSummary({ question, sources: cleanSources, mode, historyNote, msg });
    if (model.ok) {
      const footer = stored.length
        ? `\n\n---\n**来源**\n` + stored.map((s, i) => `${i + 1}. ${WA.markdownLink(s.title || s.url, s.url)}`).join('\n')
        : '';
      return { answerMd: `${model.content}${footer}`, answerMode: 'model', modelId: model.modelId, degradeReason: '', storedSources: stored };
    }
    const reasonLabel = model.reason || '本地模型未启动';
    let answerMd = '';
    if (mode === 'followup') {
      const f = WA.findInSources(stored, question, { limit: 4, maxSnippet: 200 });
      if (f.matches.length) {
        answerMd =
          `> ${reasonLabel}：未生成 AI 总结。以下为已读网页中与问题相关的原文片段（未调用模型，不编造）。\n\n` +
          f.matches.map((m, i) => `${i + 1}. ${m.snippet}${m.url ? ` — ${WA.markdownLink(m.title || m.url, m.url)}` : ''}`).join('\n');
      }
    }
    if (!answerMd) {
      answerMd = WA.offlineEvidenceAnswer({ question, sources: cleanSources, searchResults, reasonLabel, mode, }).markdown;
    }
    return { answerMd, answerMode: 'excerpt', modelId: '', degradeReason: reasonLabel, storedSources: stored };
  }

  function webSourceFooter(sources) {
    const WA = window.WebAssistant;
    const list = Array.isArray(sources) ? sources : [];
    if (!list.length) return '';
    return `\n\n---\n**来源**\n` + list.map((s, i) => `${i + 1}. ${WA.markdownLink(s.title || s.url, s.url)}`).join('\n');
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
        const isAll = /全部|所有|整个(?:模型)?(?:目录|库)|全库|一键体检|都(?:检查|体检|测)|挨个|逐个|每个模型/.test(userText) && !/这个|当前模型|这一个/.test(userText);
        const isRepoUrl = /huggingface\.co|hf-mirror\.com/i.test(userText);
        if (isRepoUrl) {
          // 用户给 HF 链接想下载，转交模型猎手详情逻辑
          const m = /(?:huggingface\.co|hf-mirror\.com)\/([^/\s]+\/[^/\s?#]+)/i.exec(userText);
          if (m) {
            const repoId = m[1].replace(/\.git$/i, '');
            const res = await runOrchestratedRead('hf-search', { action: 'detail', repoId }, async () => {
              const r = await api.hf.detail(repoId);
              if (!r || r.ok === false) throw new Error((r && r.error) || '读取仓库失败');
              return r;
            });
            if (!res.ok) throw new Error(res.error.message || '读取仓库失败');
            const r = res.result;
            data = { kind: 'hf-repo', repo: r.repo, groups: r.groups, base: r.base };
            for (const g of r.groups || []) hfGroupRegistry.set(`${repoId}::${g.key}`, { repoId, group: g });
            const mains = (r.groups || []).filter((g) => g.role === 'main');
            summary = `仓库 ${repoId} 找到 ${mains.length} 个主模型量化规格，可直接点下方按钮下载（下载前会自动预检文件头架构）。`;
            content = `## Hugging Face 仓库：${repoId}\n\n共 ${mains.length} 个可选 GGUF 量化主模型规格。\n\n` + mains.map((g) => `- **${g.label}**（${fmtBytes(g.totalBytes)}，${g.shardCount > 1 ? `${g.shardCount} 片` : '单文件'}）：${(g.fit && g.fit.label) || ''}`).join('\n');
          } else {
            throw new Error('请提供完整的仓库地址，例如 https://huggingface.co/ggml-org/Qwen4-35B-A3B-GGUF');
          }
        } else if (isAll || (userText.trim().length <= 8 && /体检|扫描|检查/.test(userText))) {
          const res = await runOrchestratedRead('model-doctor', { action: 'scan' }, async () => {
            const scan = await api.scanModelHealth();
            if (!scan || scan.ok === false) throw new Error((scan && scan.message) || '全库体检失败');
            return scan;
          });
          if (!res.ok) throw new Error(res.error.message || '全库体检失败');
          const scan = res.result;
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
          if (target && target.missing) {
            data = { kind: 'tool-error', message: `本地模型目录里没有找到「${target.id}」。本次没有诊断其他无关模型，请核对文件名，或先做一次全库体检查看目录里现有的模型。` };
            summary = `没有找到模型「${target.id}」`;
            content = `**没有找到模型「${target.id}」**\n\n我在本地模型目录里没有找到这个名字对应的模型，为避免误导，没有拿目录里其他模型顶替诊断。\n\n你可以：\n1. 发送「帮我体检整个模型目录」查看现有模型和体检结果；\n2. 核对模型文件名（可只发其中一段，例如 \`Qwen3-8B\` 或完整 \`.gguf\` 文件名）；\n3. 如果这个模型还没下载，切到「模型猎手」搜索并下载。`;
          } else if (!target) {
            // 目录为空：跑全库扫描给出明确引导
            const res = await runOrchestratedRead('model-doctor', { action: 'scan' }, async () => {
              const scan = await api.scanModelHealth();
              if (!scan || scan.ok === false) throw new Error((scan && scan.message) || '全库体检失败');
              return scan;
            });
            if (!res.ok) throw new Error(res.error.message || '全库体检失败');
            const scan = res.result;
            data = { kind: 'health-scan', scan };
            summary = '模型目录里目前没有找到 .gguf 主模型文件。请先确认「设置 → 服务与启动」里的模型目录是否正确，或者让我帮你在线下载一个标准 GGUF 模型。';
            content = healthScanToMarkdown(scan || { dir: '', total: 0, okCount: 0, warnCount: 0, errorCount: 0, items: [] });
          } else {
            // 只有模型状态确实为 failed（或命中了体检异常项）才传 failed；不能仅凭用户句子里带「报错/为什么」就断言某个模型运行失败
            const modelStatus = target.status === 'failed' ? 'failed' : target.status || undefined;
            const diagArgs = { action: 'diagnose', modelId: target.id };
            if (target.filePath) diagArgs.filePath = target.filePath;
            if (modelStatus) diagArgs.modelStatus = modelStatus;
            const res = await runOrchestratedRead('model-doctor', diagArgs, async () => diagnoseOneModel({
              modelId: target.id,
              filePath: target.filePath,
              modelStatus
            }));
            if (!res.ok) throw new Error(res.error.message || '无法读取该模型的诊断信息');
            const rep = res.result;
            if (rep && rep.modelId) {
              healthMap[rep.modelId] = rep;
              if (rep.fileName) healthMap[rep.fileName] = rep;
            }
            data = { kind: 'diagnosis', report: rep };
            summary =
              rep.severity === 'error'
                ? `已经查出原因了：${rep.verdict}。简单说——${(rep.reasons && rep.reasons[0]) || rep.summary || '该文件不是当前 llama.cpp 可直接加载的模型'} 下面有「一键去下载兼容替代模型」按钮，不需要你自己重新搜。`
                : `体检完成：${rep.verdict}。${rep.summary || ''}`;
            content = diagnosisToMarkdown(rep);
          }
        }
      } else if (toolKey === 'prompt-studio' || (Array.isArray(agent.tools) && agent.tools.includes('prompt-studio'))) {
        // 提示词工坊：离线先问 3 个关键问题澄清想法（不访问网络、不需要模型在线）
        const prepareLocal = () => {
          const d = PromptStudio.detectDomain(userText);
          const qs = PromptStudio.buildQuestions(d, userText);
          const ss = PromptStudio.defaultSelections(qs);
          const label = (PromptStudio.DOMAINS.find((x) => x.key === d) || {}).label || '提示词';
          return { domain: d, domainLabel: label, questions: qs, selections: ss };
        };
        const res = await runOrchestratedRead('prompt-studio', { userText }, async () => prepareLocal());
        if (!res.ok) throw new Error(res.error.message || '提示词工坊预处理失败');
        const ps = res.result || prepareLocal();
        const domain = ps.domain;
        const questions = ps.questions || [];
        const selections = ps.selections || {};
        const domainLabel = ps.domainLabel || '提示词';
        data = {
          kind: 'ps-questions',
          domain,
          userInput: userText,
          questions,
          selections,
          note: ''
        };
        summary = `为了让提示词更准、不跑偏，我先问你 3 个关键问题（领域：${domainLabel}）。已按你的想法预选推荐项，可以直接点「生成专业提示词」，也可以点选调整。`;
        content =
          `### 你的想法\n\n${userText}\n\n` +
          `### 为你预选的 3 个关键设定\n\n` +
          questions.map((q, i) => {
            const picked = q.options.find((o) => o.value === selections[q.key]) || q.options[0];
            return `${i + 1}. **${q.title}** → ${picked.label}`;
          }).join('\n');
      } else if (toolKey === 'browser') {
        // 网页助手：自然语言搜索/读正文/页内检索/总结/追问 + 兼容旧的快照、观察与提交表单审批
        const BCmd = window.BrowserCommand;
        const WA = window.WebAssistant;
        if (!BCmd || !WA) throw new Error('网页助手模块未加载，请重启启动台');
        const parsed = BCmd.parseBrowserCommand(userText);
        const webCtx = lastWebContextFor(conv, msg);
        const plan = WA.planWebTurn(userText, {
          ctx: { hasSources: !!(webCtx && Array.isArray(webCtx.sources) && webCtx.sources.length), hasCurrentPage: false },
          parseCommand: BCmd.parseBrowserCommand
        });

        if (plan.kind === 'observe') {
          const res = await runOrchestratedRead('browser-observe', {}, null);
          if (!res.ok) throw new Error((res.error && res.error.message) || '重新观察失败');
          const r = res.result || {};
          const nodes = Array.isArray(r.nodes) ? r.nodes : [];
          data = {
            kind: 'browser-page',
            mode: 'observe',
            operationId: res.operationId || '',
            requestedUrl: '',
            url: r.finalUrl || r.url || '',
            title: r.title || '',
            nodes,
            nodeCount: Number.isFinite(Number(r.nodeCount)) ? Number(r.nodeCount) : nodes.length,
            totalNodes: Number.isFinite(Number(r.totalNodes)) ? Number(r.totalNodes) : nodes.length,
            truncated: !!r.truncated
          };
          summary = `已重新观察当前页面「${data.title || data.url}」，读取到 ${data.totalNodes} 个可见元素${data.truncated ? `（仅展示前 ${nodes.length} 个）` : ''}。可以继续问我「总结当前页面」「页面里有没有提到 关键词」，或发送「提交表单」。`;
          content = browserPageToMarkdown(data);
        } else if (plan.kind === 'submit') {
          const orchReady = await orchestratorAvailable();
          if (!orchReady) {
            data = { kind: 'tool-error', message: '编排层不可用，浏览器提交已停用：本次没有打开提交页面，也没有点击任何按钮。请检查本机数据目录后重启启动台再试。' };
            summary = '编排层不可用，浏览器提交已停用';
            content = `**编排层不可用**\n\n审批账本不可用，浏览器提交已停用；本次没有打开任何页面，也没有点击提交。\n\n排查建议：\n1. 关闭启动台后检查用户数据目录下的 \`orchestrator-ledger.json\` 是否损坏或被占用；\n2. 如已损坏，可先备份该文件再移除，然后重启启动台重新发起。`;
          } else {
            const submitArgs = (parsed && parsed.kind === 'submit' && parsed.args) || (plan.cmd && plan.cmd.args);
            const planW = await planOrchestratedWrite({ tool: 'browser-submit', args: submitArgs, meta: { source: 'executeToolTurn', agent: 'browser-pilot' } });
            if (planW && planW.ok === true && planW.status === 'awaiting-approval') {
              const pv = planW.preview || {};
              data = {
                kind: 'approval',
                tool: planW.tool || 'browser-submit',
                toolLabel: pv.toolLabel || '浏览器 · 提交表单',
                operationId: planW.operationId,
                approvalId: planW.approvalId,
                risk: planW.risk || 'write',
                danger: !!planW.danger,
                title: planW.title || pv.title || '向网页提交表单',
                preview: pv,
                expiresAt: planW.expiresAt,
                ttlMs: planW.ttlMs,
                phase: 'awaiting',
                decision: '',
                statusNote: '',
                reason: '',
                webResult: null
              };
              summary = '';
              content =
                `## 等待你确认：向网页提交表单\n\n` +
                `- 页面：${submitArgs.url}\n` +
                `- 操作编号：\`${planW.operationId}\`\n` +
                `- 审批编号：\`${planW.approvalId}\`\n\n` +
                `请在上方卡片点击「${pv.approveLabel || '批准并提交'}」或「拒绝」；**批准前不会打开提交页面、不会填写字段、也不会点击提交**。审批有效期约 ${Math.max(1, Math.round((Number(planW.ttlMs) || 600000) / 60000))} 分钟。`;
            } else {
              const why = (planW && planW.error && planW.error.message) || (planW && planW.code) || '审批门禁不可用';
              // fail-closed：写工具没有直连兜底，审批没建成就不提交
              data = { kind: 'tool-error', message: `未能发起提交审批：${why}` };
              summary = data.message;
              content = `**未能发起提交审批**\n\n${why}\n\n写工具必须经过审批门禁，本次没有打开任何提交页面，也没有点击提交。请稍后重新发起。`;
            }
          }
        } else if (plan.kind === 'submit-invalid' || plan.kind === 'help') {
          // 解析失败或纯帮助：不写账本、不出卡；帮助中同时给出自然语言用法与提交表单模板
          data = null;
          summary = '';
          const err = plan.kind === 'submit-invalid' ? plan.error || parsed.error || '' : '';
          content = BCmd.formatSubmitHelp(err);
        } else if (plan.kind === 'open') {
          // 打开网址：保留既有页面快照卡（.bw-card 结构不变），再读取正文并总结/摘录
          const res = await runOrchestratedRead('browser-open', { url: plan.url }, null);
          if (!res.ok) throw new Error((res.error && res.error.message) || '打开网页失败');
          const r = res.result || {};
          const nodes = Array.isArray(r.nodes) ? r.nodes : [];
          data = {
            kind: 'browser-page',
            mode: 'open',
            operationId: res.operationId || '',
            requestedUrl: plan.url,
            url: r.finalUrl || r.url || plan.url,
            title: r.title || '',
            nodes,
            nodeCount: Number.isFinite(Number(r.nodeCount)) ? Number(r.nodeCount) : nodes.length,
            totalNodes: Number.isFinite(Number(r.totalNodes)) ? Number(r.totalNodes) : nodes.length,
            truncated: !!r.truncated
          };
          const snapshotMd = browserPageToMarkdown(data);
          try {
            const readRes = await runOrchestratedRead('browser-read', {}, null);
            if (!readRes.ok) throw new Error((readRes.error && readRes.error.message) || '读取正文失败');
            const art = readRes.result || {};
            const src = articleToWebSource(art, { url: plan.url, title: r.title || '' });
            const summar = await summarizeWebSources({ question: plan.question, sources: [src], mode: 'open', msg });
            data.webAnswer = {
              kind: 'web-answer',
              mode: 'open',
              question: plan.question,
              answerMd: summar.answerMd,
              sources: summar.storedSources,
              answerMode: summar.answerMode,
              modelId: summar.modelId,
              degradeReason: summar.degradeReason
            };
            data.webCtx = { query: plan.question, sources: summar.storedSources, hasPage: true, lastUrl: src.url };
            data.article = {
              title: src.title,
              url: src.url,
              charCount: src.charCount,
              truncated: src.truncated,
              excerpt: WA.clipText(src.text || '', 280).text
            };
            content = `${snapshotMd}\n\n---\n\n${summar.answerMd}`;
            summary = `已打开网页「${data.title || data.url}」：读取到 ${data.totalNodes} 个可见元素，并提取正文 ${src.charCount || 0} 字；${summar.answerMode === 'model' ? `已用本地模型 ${summar.modelId} 总结` : `本地模型未启动，已展示原文摘录（${summar.degradeReason}）`}。可继续追问页面内容。`;
          } catch (readErr) {
            const note = (readErr && readErr.message) || '读取正文失败';
            content = snapshotMd;
            summary = `已打开网页「${data.title || data.url}」，读取到 ${data.totalNodes} 个可见元素。正文提取未完成：${note}（可稍后发送「总结当前页面」重试）。`;
          }
        } else if (plan.kind === 'summarize-url') {
          // 直接给网址总结（可选页内检索关键词）
          const readRes = await runOrchestratedRead('browser-read', { url: plan.url, maxChars: 12000 }, null);
          if (!readRes.ok) throw new Error((readRes.error && readRes.error.message) || '读取网页正文失败');
          const art = readRes.result || {};
          const src = articleToWebSource(art, { url: plan.url, title: art.title || '' });
          let findMatches = null;
          if (plan.findQuery) {
            const fRes = await runOrchestratedRead('browser-find', { query: plan.findQuery, limit: 5 }, null);
            if (fRes.ok) findMatches = (fRes.result && fRes.result.matches) || [];
            else {
              const local = WA.buildFindMatches([src.text, src.snippet].join('\n'), plan.findQuery, { limit: 5, maxSnippet: 220 });
              findMatches = local.matches.map((m) => ({ snippet: m.snippet, matched: m.text }));
            }
          }
          if (plan.findQuery && findMatches && !findMatches.length) {
            const storedOne = WA.truncateSourcesForStorage([src], { maxSources: 1, maxChars: 2500 });
            data = {
              kind: 'web-answer',
              mode: 'find',
              question: plan.question,
              query: plan.findQuery,
              url: src.url,
              title: src.title,
              sources: storedOne,
              findMatches: [],
              answerMode: 'excerpt',
              modelId: '',
              degradeReason: '',
              webCtx: { query: plan.question, sources: storedOne, hasPage: true, lastUrl: src.url }
            };
            content = `### 页内检索：「${plan.findQuery}」\n\n未在「${src.title || src.url}」的正文中找到「${plan.findQuery}」。\n\n网页：${src.url}`;
            summary = `已读取「${src.title || src.url}」（${src.charCount || 0} 字），但正文里没有找到「${plan.findQuery}」。`;
          } else {
            const ask = plan.findQuery ? `网页里有没有提到「${plan.findQuery}」？请只依据网页资料回答并引用来源。` : plan.question;
            const summar = await summarizeWebSources({ question: ask, sources: [src], mode: plan.findQuery ? 'find' : 'url', msg });
            const matchMd = findMatches && findMatches.length ? `\n\n**命中片段**\n` + findMatches.map((m, i) => `${i + 1}. ${m.snippet}`).join('\n') : '';
            content = summar.answerMd + matchMd;
            data = {
              kind: 'web-answer',
              mode: plan.findQuery ? 'find' : 'url',
              question: plan.question,
              query: plan.findQuery || src.url,
              answerMd: summar.answerMd,
              url: src.url,
              title: src.title,
              sources: summar.storedSources,
              findMatches: findMatches || [],
              answerMode: summar.answerMode,
              modelId: summar.modelId,
              degradeReason: summar.degradeReason,
              webCtx: { query: plan.question, sources: summar.storedSources, hasPage: true, lastUrl: src.url }
            };
            summary = `已读取「${src.title || src.url}」（${src.charCount || 0} 字）；${summar.answerMode === 'model' ? `已用本地模型 ${summar.modelId} 总结${plan.findQuery ? '并回答页内检索' : ''}` : `本地模型未启动，已展示原文摘录（${summar.degradeReason}）`}。可继续追问。`;
          }
        } else if (plan.kind === 'summarize-current') {
          let src = null;
          let readErr = '';
          try {
            const readRes = await runOrchestratedRead('browser-read', {}, null);
            if (readRes.ok) {
              const art = readRes.result || {};
              src = articleToWebSource(art, { url: art.finalUrl || art.url || '', title: art.title || '' });
            } else {
              readErr = (readRes.error && readRes.error.message) || '读取当前页面失败';
            }
          } catch (err) {
            readErr = (err && err.message) || String(err);
          }
          if (src) {
            const summar = await summarizeWebSources({ question: plan.question, sources: [src], mode: 'current', msg });
            content = summar.answerMd;
            data = {
              kind: 'web-answer',
              mode: 'current',
              question: plan.question,
              answerMd: summar.answerMd,
              url: src.url,
              title: src.title,
              sources: summar.storedSources,
              answerMode: summar.answerMode,
              modelId: summar.modelId,
              degradeReason: summar.degradeReason,
              webCtx: { query: plan.question, sources: summar.storedSources, hasPage: true, lastUrl: src.url }
            };
            summary = `已总结当前页面「${src.title || src.url}」（${src.charCount || 0} 字）；${summar.answerMode === 'model' ? `已用本地模型 ${summar.modelId} 生成总结` : `本地模型未启动，已展示原文摘录（${summar.degradeReason}）`}。`;
          } else if (webCtx && webCtx.sources && webCtx.sources.length) {
            const summar = await summarizeWebSources({ question: plan.question, sources: webCtx.sources, mode: 'followup', historyNote: webCtx.query, msg });
            content = `> 当前浏览器页面不可用（${readErr || '页面已关闭'}），以下基于上一轮读取的网页内容。\n\n${summar.answerMd}`;
            data = {
              kind: 'web-answer',
              mode: 'current',
              question: plan.question,
              answerMd: summar.answerMd,
              sources: summar.storedSources,
              answerMode: summar.answerMode,
              modelId: summar.modelId,
              degradeReason: summar.degradeReason,
              webCtx: { query: webCtx.query || plan.question, sources: summar.storedSources, hasPage: false, lastUrl: webCtx.lastUrl || '' }
            };
            summary = summar.answerMode === 'model' ? `已基于上一轮网页内容用本地模型总结（当前浏览器页不可用：${readErr}）。` : `当前浏览器页不可用；已列出上一轮网页的原文摘录（未生成 AI 总结）。`;
          } else {
            throw new Error(readErr || '尚未打开任何网页，请先发给我要总结的网址（例如「总结 https://example.com」）');
          }
        } else if (plan.kind === 'find') {
          let findRes = null;
          try {
            findRes = await runOrchestratedRead('browser-find', { query: plan.query, limit: 5 }, null);
          } catch (err) {
            findRes = { ok: false, error: { message: (err && err.message) || String(err) } };
          }
          let matches = [];
          let url = '';
          let title = '';
          let from = 'page';
          if (findRes && findRes.ok) {
            const fr = findRes.result || {};
            matches = Array.isArray(fr.matches) ? fr.matches : [];
            url = fr.url || '';
            title = fr.title || '';
          } else if (webCtx && webCtx.sources && webCtx.sources.length) {
            const lf = WA.findInSources(webCtx.sources, plan.query, { limit: 5, maxSnippet: 200 });
            matches = lf.matches.map((m) => ({ snippet: m.snippet, matched: m.matched, url: m.url, title: m.title }));
            from = 'sources';
          } else {
            throw new Error((findRes && findRes.error && findRes.error.message) || '页内检索失败');
          }
          if (!matches.length) {
            const ctxSources = webCtx && webCtx.sources && webCtx.sources.length
              ? webCtx.sources
              : (url ? [
                  {
                    id: 1,
                    title: title || url,
                    url,
                    snippet: '',
                    text: '',
                    truncated: false
                  }
                ]
              : []);
            content = `### 页内检索：「${plan.query}」\n\n未在${from === 'page' ? '当前页面正文' : '已读网页摘录'}中找到「${plan.query}」。${title ? `\n\n页面：${title}（${url}）` : ''}`;
            summary = `没有找到「${plan.query}」${from === 'page' && title ? `（页面：${title}）` : ''}。`;
            data = {
              kind: 'web-answer',
              mode: 'find',
              question: plan.question,
              query: plan.query,
              url,
              title,
              sources: ctxSources,
              findMatches: [],
              answerMode: 'excerpt',
              modelId: '',
              degradeReason: '',
              webCtx: webCtx || (url ? { query: plan.question, sources: ctxSources, hasPage: true, lastUrl: url } : null)
            };
          } else {
            const matchText = matches.map((m) => m.snippet).join('\n');
            const sourceForFind =
              webCtx && webCtx.sources && webCtx.sources.length
                ? webCtx.sources
                : WA.truncateSourcesForStorage([{ id: 1, title: title || url, url, snippet: '', text: matchText }], { maxSources: 1, maxChars: 2500 });
            content =
              `### 页内检索：「${plan.query}」\n\n在${title ? `「${title}」` : from === 'page' ? '当前页面' : '已读网页'}中找到 ${matches.length} 处相关内容：\n\n` +
              matches
                .map((m, i) => {
                  const link = m.url ? ` — ${WA.markdownLink(m.title || m.url, m.url)}` : url ? ` — ${WA.markdownLink(title || url, url)}` : '';
                  return `${i + 1}. ${m.snippet}${link}`;
                })
                .join('\n') +
              `\n\n> 以上为页面原文命中片段，未做改写；如需进一步归纳，可继续追问。`;
            summary = `在${title ? `「${title}」` : from === 'page' ? '当前页面' : '已读网页'}中找到 ${matches.length} 处「${plan.query}」相关内容。`;
            data = {
              kind: 'web-answer',
              mode: 'find',
              question: plan.question,
              query: plan.query,
              url: from === 'page' ? url : '',
              title: from === 'page' ? title : '',
              sources: sourceForFind,
              findMatches: matches,
              answerMode: 'excerpt',
              modelId: '',
              degradeReason: '',
              webCtx: webCtx || { query: plan.question, sources: sourceForFind, hasPage: true, lastUrl: url }
            };
          }
        } else if (plan.kind === 'search') {
          // 自然语言搜索：web-search → 打开前 3 条读正文 → 本地模型总结（离线则搜索摘要+原文摘录）
          const sres = await runOrchestratedRead('web-search', { query: plan.query, limit: 8 }, null);
          if (!sres.ok) throw new Error((sres.error && sres.error.message) || '联网搜索失败');
          const sr = sres.result || {};
          const results = Array.isArray(sr.results) ? sr.results : [];
          if (!results.length) throw new Error(`没有搜索到「${plan.query}」的结果，请换个关键词，或在「设置 → 下载与网络」检查网络/代理。`);
          const toRead = results.slice(0, 3);
          const sources = [];
          const readFailures = [];
          const seen = new Set();
          for (const rr of toRead) {
            const u = rr && rr.url;
            if (!u || seen.has(u)) continue;
            seen.add(u);
            try {
              const rres = await runOrchestratedRead('browser-read', { url: u, maxChars: 8000 }, null);
              if (!rres.ok) {
                readFailures.push({ title: rr.title || u, url: u, reason: (rres.error && rres.error.message) || '读取失败' });
                continue;
              }
              const src = articleToWebSource(rres.result || {}, rr);
              if (src.text || src.snippet) sources.push(src);
              else readFailures.push({ title: rr.title || u, url: u, reason: '页面没有可读正文' });
            } catch (err) {
              readFailures.push({ title: rr.title || u, url: u, reason: (err && err.message) || String(err) });
            }
          }
          const readSuccess = sources.length;
          if (!sources.length) {
            for (const rr of toRead) {
              if (rr && rr.url && rr.snippet) {
                sources.push({
                  title: rr.title || rr.url,
                  url: rr.url,
                  snippet: rr.snippet,
                  text: rr.snippet,
                  charCount: rr.snippet.length,
                  truncated: false,
                  fromSnippet: true
                });
              }
            }
          }
          if (!sources.length) {
            throw new Error(`找到 ${results.length} 条搜索结果，但前几条网页都无法读取正文。请检查网络/代理后重试，或直接发送「总结 <网址>」。`);
          }
          const summar = await summarizeWebSources({ question: plan.question, sources, mode: 'search', searchResults: results, msg });
          const failNote = readFailures.length
            ? `\n\n> 有 ${readFailures.length} 个结果页面未能读取（${readFailures
                .slice(0, 2)
                .map((f) => `${f.title}：${f.reason}`)
                .join('；')}${readFailures.length > 2 ? ' 等' : ''}），以上回答仅基于成功读取的内容。`
            : '';
          content = summar.answerMd + failNote;
          const stored = summar.storedSources;
          data = {
            kind: 'web-research',
            mode: 'search',
            question: plan.question,
            query: plan.query,
            answerMd: summar.answerMd,
            engine: sr.engine || '',
            searchUrl: sr.searchUrl || '',
            results,
            sources: stored,
            readFailures,
            answerMode: summar.answerMode,
            modelId: summar.modelId,
            degradeReason: summar.degradeReason,
            webCtx: {
              query: plan.question,
              sources: stored,
              hasPage: true,
              lastUrl: (sources[sources.length - 1] && sources[sources.length - 1].url) || ''
            }
          };
          summary = `搜索「${plan.query}」：找到 ${results.length} 条结果，打开并读取 ${readSuccess} 个网页；${summar.answerMode === 'model' ? `已用本地模型 ${summar.modelId} 总结并附来源` : `未生成 AI 总结（${summar.degradeReason}），已展示搜索摘要与原文摘录`}。`;
        } else if (plan.kind === 'followup') {
          if (!webCtx || !webCtx.sources || !webCtx.sources.length) {
            data = null;
            summary = '';
            content = BCmd.formatSubmitHelp('');
          } else {
            const summar = await summarizeWebSources({
              question: plan.question,
              sources: webCtx.sources,
              mode: 'followup',
              historyNote: webCtx.query,
              msg
            });
            content = summar.answerMd;
            const n = summar.storedSources.length;
            data = {
              kind: 'web-answer',
              mode: 'followup',
              question: plan.question,
              answerMd: summar.answerMd,
              sources: summar.storedSources,
              answerMode: summar.answerMode,
              modelId: summar.modelId,
              degradeReason: summar.degradeReason,
              webCtx: {
                query: webCtx.query || plan.question,
                sources: summar.storedSources,
                hasPage: !!webCtx.hasPage,
                lastUrl: webCtx.lastUrl || ''
              }
            };
            summary =
              summar.answerMode === 'model'
                ? `已基于上一轮读到的 ${n} 个网页，用本地模型 ${summar.modelId} 回答追问。`
                : `本地模型未启动或总结失败（${summar.degradeReason}），已列出已读网页中的相关原文片段（未生成 AI 总结）。`;
          }
        } else {
          data = null;
          summary = '';
          content = BCmd.formatSubmitHelp('');
        }
      } else {
        // 模型猎手（HF 检索 / 推荐 / 详情 / 下载）
        const repoMatch = /(?<![\w./])([A-Za-z0-9](?:[A-Za-z0-9_.-]{0,95}[A-Za-z0-9])?)\/([A-Za-z0-9](?:[A-Za-z0-9_.-]{1,95}[A-Za-z0-9])?)(?![\w/])/i.exec(userText);
        const urlMatch = /(?:huggingface\.co|hf-mirror\.com)\/([^/\s]+\/[^/\s?#]+)/i.exec(userText);
        let repoId = urlMatch ? urlMatch[1].replace(/\.git$/i, '') : repoMatch ? `${repoMatch[1]}/${repoMatch[2]}` : '';
        // v4.7.x 审计修复：推荐/仓库详情后直接说「下载第一个 / 就下推荐的」时，从上一轮工具卡解析仓库目标（仍需审批）
        if (!repoId) {
          const WA = window.WebAssistant;
          const follow = WA && typeof WA.resolveHfFollowupTarget === 'function' ? WA.resolveHfFollowupTarget(userText, conv.messages) : null;
          if (follow && follow.repoId) repoId = follow.repoId;
        }
        const wantDetail = urlMatch || (repoId && (/详情|这个仓库|下载|看看|版本|量化/.test(userText) || userText.trim().length < repoId.length + 8));
        // v4.7.0 P0-②：下载意图（如「帮我下载 MockLab/xxx 的 Q4_K_M」）走写工具审批门禁，先出审批卡，批准后才创建下载任务
        const hasDlVerb = /下载|下下来|就下|下这个|下那个|下它|帮我装|装一下|安装|离线包/.test(userText) && !/下载量|下载排行|下载榜|下载次数|下载数|下载进度|下载面板|下载任务|下载按钮|下载链接|下载速度/.test(userText);
        if (hasDlVerb && repoId) {
          const orchReady = await orchestratorAvailable();
          if (!orchReady) {
            // 账本损坏等导致编排层不可用：写工具一律停用——不发任何 HF 请求、不出可点击审批卡、不直连下载
            data = { kind: 'tool-error', message: '编排层不可用，写工具已停用：本次没有发起下载，也没有直连下载。请检查本机数据目录后重启启动台再试。' };
            summary = '编排层不可用，写工具已停用';
            content = `**编排层不可用**\n\n审批账本不可用，写工具（下载模型）已停用；本次没有发起下载，也没有改为直连下载。\n\n排查建议：\n1. 关闭启动台后检查用户数据目录下的 \`orchestrator-ledger.json\` 是否损坏或被占用；\n2. 如已损坏，可先备份该文件再移除，然后重启启动台重新发起。`;
          } else {
          const detRes = await runOrchestratedRead('hf-search', { action: 'detail', repoId }, async () => {
            const r = await api.hf.detail(repoId);
            if (!r || r.ok === false) throw new Error((r && r.error) || `未找到仓库 ${repoId}（请确认仓库名拼写是否正确、仓库是否公开）`);
            return r;
          });
          if (!detRes.ok) throw new Error(detRes.error.message || `未找到仓库 ${repoId}（请确认仓库名拼写是否正确、仓库是否公开）`);
          const repoDetail = detRes.result;
          const group = pickQuantGroupForDownload(repoDetail.groups, userText);
          const groupFiles = group && Array.isArray(group.files) ? group.files.filter((f) => f && typeof f.path === 'string' && /\.gguf$/i.test(f.path)) : [];
          if (!group || !groupFiles.length) {
            // 没有可下载的 GGUF 文件清单：不落写账本，退回仓库详情卡让用户挑规格
            data = { kind: 'hf-repo', repo: repoDetail.repo, groups: repoDetail.groups, base: repoDetail.base };
            for (const g of repoDetail.groups || []) hfGroupRegistry.set(`${repoId}::${g.key}`, { repoId, group: g });
            const mains = (repoDetail.groups || []).filter((g) => g.role === 'main');
            summary = `仓库 ${repoId} 里没有可直接下载的 GGUF 文件清单，请在下方选择具体量化规格。`;
            content = `## 仓库详情：${repoId}\n\n未找到可直接下载的 GGUF 文件，请从下方选择量化规格。`;
          } else {
            const files = groupFiles.slice(0, 16).map((f) => ({ path: f.path, size: Number.isFinite(Number(f.size)) ? Number(f.size) : 0 }));
            const plan = await planOrchestratedWrite({ tool: 'hf-download', args: { repoId, files }, meta: { source: 'executeToolTurn', agent: 'model-scout' } });
            if (plan && plan.ok === true && plan.status === 'awaiting-approval') {
              const pv = plan.preview || {};
              data = {
                kind: 'approval',
                tool: plan.tool || 'hf-download',
                toolLabel: pv.toolLabel || '模型下载',
                operationId: plan.operationId,
                approvalId: plan.approvalId,
                risk: plan.risk || 'write',
                danger: !!plan.danger,
                title: plan.title || pv.title || '开始下载模型文件',
                preview: pv,
                expiresAt: plan.expiresAt,
                ttlMs: plan.ttlMs,
                repoId,
                files,
                phase: 'awaiting',
                decision: '',
                taskId: '',
                statusNote: '',
                reason: ''
              };
              summary = '';
              content =
                `## 等待你确认：下载 ${repoId}\n\n` +
                `- 规格：**${group.label || group.quant || ''}**（${group.shardCount > 1 ? `${group.shardCount} 分片` : '单文件'}，${fmtBytes(group.totalBytes)}）\n` +
                `- 操作编号：\`${plan.operationId}\`\n` +
                `- 审批编号：\`${plan.approvalId}\`\n\n` +
                `请在上方卡片点击「${pv.approveLabel || '批准'}」或「拒绝」；**批准前不会写入磁盘，也不会创建下载任务**。审批有效期约 ${Math.max(1, Math.round((Number(plan.ttlMs) || 600000) / 60000))} 分钟。`;
            } else {
              const why = (plan && plan.error && plan.error.message) || (plan && plan.code) || '审批门禁不可用';
              // fail-closed：写工具没有直连兜底，审批没建成就不下载
              data = { kind: 'tool-error', message: `未能发起下载审批：${why}` };
              summary = data.message;
              content = `**未能发起下载审批**\n\n${why}\n\n写工具必须经过审批门禁，本次没有创建任何下载任务，也没有改为直连下载。请稍后重新发起。`;
            }
          }
          }
        } else if (wantDetail && repoId) {
          const res = await runOrchestratedRead('hf-search', { action: 'detail', repoId }, async () => {
            const r = await api.hf.detail(repoId);
            if (!r || r.ok === false) throw new Error((r && r.error) || `未找到仓库 ${repoId}（请确认仓库名拼写是否正确、仓库是否公开）`);
            return r;
          });
          if (!res.ok) throw new Error(res.error.message || `未找到仓库 ${repoId}（请确认仓库名拼写是否正确、仓库是否公开）`);
          const r = res.result;
          data = { kind: 'hf-repo', repo: r.repo, groups: r.groups, base: r.base };
          for (const g of r.groups || []) hfGroupRegistry.set(`${repoId}::${g.key}`, { repoId, group: g });
          const mains = (r.groups || []).filter((g) => g.role === 'main');
          summary = `仓库 ${repoId} 里有 ${mains.length} 个主模型量化版本${mains.some((g) => g.isRecommended) ? `，推荐你选 ${(mains.find((g) => g.isRecommended) || {}).label}` : ''}。点下面任意一个规格的「立即下载」，我会边下边做文件头预检，完成后自动出现在模型中心。`;
          content =
            `## 仓库详情：${repoId}\n\n下载量 ${fmtNum(r.repo.downloads)} · 点赞 ${fmtNum(r.repo.likes)} · 更新于 ${fmtDateShort(r.repo.lastModified)}\n\n` +
            mains.map((g) => `- **${g.label}**：${fmtBytes(g.totalBytes)}（${g.shardCount > 1 ? `${g.shardCount} 分片` : '单文件'}） — ${(g.fit && g.fit.label) || ''}`).join('\n') +
            `\n\n${r.repo.isStrataRepo ? '> 注意：该仓库包含 Strata PLE 专用分包，请只下普通主模型量化。\n' : ''}`;
        } else {
          const recRes = await runOrchestratedRead('hf-search', { action: 'recommend', intent: userText, limit: 6 }, async () => {
            const r = await api.hf.recommend({ intent: userText, limit: 6 });
            if (!r || r.ok === false) throw new Error((r && r.error) || '搜索 Hugging Face 失败');
            return r;
          });
          if (!recRes.ok) {
            throw new Error(`${recRes.error.message || '搜索 Hugging Face 失败'}。当前网络若无法访问官网，可在「设置 → 下载与网络」把线路设为「国内镜像（自动回退）」或填入 HTTP 代理后重试。`);
          }
          let r = recRes.result;
          let isRecommend = true;
          if (r && r.ok !== false && (!r.items || !r.items.length)) {
            // 推荐召回为空时退化为直接关键词搜索（最新优先）
            const qClean = userText.replace(/推荐|帮我|找一下|找找|下载|最新|模型/g, ' ').replace(/\s+/g, ' ').trim() || userText;
            const srchRes = await runOrchestratedRead('hf-search', { action: 'search', query: qClean, sort: 'lastModified', limit: 12 }, async () => {
              const s = await api.hf.search({ query: qClean, sort: 'lastModified', limit: 12 });
              if (!s || s.ok === false) throw new Error((s && s.error) || '搜索 Hugging Face 失败');
              return s;
            });
            if (srchRes.ok) {
              const s = srchRes.result;
              r = { ...s, intent: userText, items: (s.items || []).map((it) => ({ ...it, reasons: [], topPick: null })) };
              isRecommend = false;
            }
          }
          data = { kind: 'hf-recommend', intent: userText, items: r.items || [], base: r.base || '', recommend: isRecommend };
          summary = (r.items && r.items.length)
            ? `为你找到 ${r.items.length} 个合适的开源 GGUF 模型（数据源：${(r.base || '').includes('hf-mirror') ? '国内镜像 hf-mirror.com' : r.base || 'Hugging Face'}）。每张卡片都可以「一键下载推荐版本」或「挑选其他量化」（卡片/弹窗按钮为你本人手动点击的直接下载；在对话里说「下载 xxx」则先出审批卡）。下载完成后会出现在模型中心，可随时让模型医生体检。`
            : `没搜到匹配「${userText}」的 GGUF 模型仓库。你可以换个关键词（例如直接说「Qwen4 GGUF」或「DeepSeek」），或者把具体的 作者/仓库名 发给我。`;
          content = (r.items && r.items.length ? `## 为你推荐的模型（${r.items.length} 个）\n\n` + hfToMarkdownList(r.items) : `未找到匹配「${userText}」的 GGUF 仓库，换个关键词再试试。`);
        }
      }
    } catch (err) {
      const message = (err && err.message) || String(err);
      data = { kind: 'tool-error', message };
      summary = message;
      if (toolKey === 'browser') {
        const hints = [];
        if (/BROWSER_UNAVAILABLE|Chrome|Edge|浏览器|未找到可用/.test(message)) {
          hints.push('确认本机已安装 Chrome 或 Edge，并且未被安全软件拦截；安装后可重新发送本次请求。');
        }
        if (/SEARCH_FAILED|搜索|验证拦截/.test(message)) {
          hints.push('搜索使用本机无头浏览器访问 Bing 等搜索结果页；若网络受限，请打开「设置 → 下载与网络」填写可用 HTTP 代理后重试。');
        }
        if (/打开网页失败|NAV_FAILED|ERR_|超时/.test(message)) {
          hints.push('确认网址可以在普通浏览器打开；有些站点需要登录、会拦截无头浏览器或加载较慢，可换一个公开网页再试。');
        }
        if (/READ_EMPTY|没有可提取的正文/.test(message)) {
          hints.push('该页面可能需要登录、由 JavaScript 动态加载，或内容在图片/PDF 中；可换一个公开文章页。');
        }
        if (/NO_PAGE|尚未打开/.test(message)) {
          hints.push('先发送要读取的网址（例如「总结 https://example.com」或「打开 https://example.com」），再做页内检索或总结当前页。');
        }
        content =
          `**网页助手未完成**\n\n${message}\n\n` +
          (hints.length
            ? `可尝试：\n${hints.map((h, i) => `${i + 1}. ${h}`).join('\n')}`
            : '请稍后重试，或换一个更具体的关键词/网址。');
      } else {
        content = `**工具执行未完成**\n\n${message}\n\n建议：\n1. 网络超时时，打开「设置 → 下载与网络」，点「保存并测试网络」，必要时填写代理地址；\n2. 镜像返回 429 限流时稍候 30 秒再点下方「重新检测」。`;
      }
    }

    msg.toolPending = false;
    msg.toolData = data;
    msg.toolSummary = summary;
    msg.content = content;
    msg.ts = Date.now();
    if (!conv.title || conv.title === '新对话') {
      const toolTitleTag =
        toolKey === 'model-doctor'
          ? '模型体检'
          : toolKey === 'prompt-studio'
            ? '提示词工坊'
            : toolKey === 'browser'
              ? (data && data.kind === 'approval' ? '网页提交' : '网页浏览')
              : '模型检索';
      conv.title = `${toolTitleTag} · ${core.makeTitle(userText)}`;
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

  // ------------------------------------------------------------------
  // v4.7.0 P0-②：写工具审批卡（.ap-*）
  //   状态谱：待确认 awaiting / 已批准执行中 executing / 已完成 verified / 已拒绝 rejected /
  //           已超时 expired / 执行失败 failed / 结果待核对 ambiguous / 需人工处理 handoff(resume-required)
  //   规则：卡片只是账本状态的投影；批准/拒绝只发 approvalId + decision，执行只发生在主进程 decideApproval 内。
  // ------------------------------------------------------------------

  const approvalDeciding = new Set(); // operationId：正在提交审批（防双击）
  const approvalReconciling = new Set(); // operationId：正在向主进程对账（防并发重复 IPC）
  const approvalReconciled = new Set(); // "opId:aprId"：挂载时已对账过一次（同一张卡不重复触发）
  let approvalTicker = null;

  function apNode(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }

  function apFmtCountdown(ms) {
    const total = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function apStartTicker() {
    if (approvalTicker) return;
    approvalTicker = setInterval(() => {
      const nodes = document.querySelectorAll('[data-ap-expires]');
      for (const n of nodes) {
        const exp = Number(n.dataset.apExpires) || 0;
        if (exp > 0) n.textContent = apFmtCountdown(exp - Date.now());
      }
    }, 1000);
  }

  function findApprovalTarget(operationId, approvalId) {
    for (const conv of conversations || []) {
      for (const msg of (conv && conv.messages) || []) {
        const d = msg && msg.toolData;
        if (!d || d.kind !== 'approval') continue;
        if (operationId && d.operationId === operationId) return { conv, msg, data: d };
        if (!operationId && approvalId && d.approvalId === approvalId) return { conv, msg, data: d };
      }
    }
    return null;
  }

  function approvalPhaseFromState(st) {
    if (!st || st.ok !== true) return '';
    const s = st.status;
    if (s === 'awaiting-approval') return st.approvalStatus === 'expired' ? 'expired' : 'awaiting';
    if (s === 'verified') return 'verified';
    if (s === 'rejected') return 'rejected';
    if (s === 'failed') return 'failed';
    if (s === 'ambiguous') return 'ambiguous';
    if (s === 'handoff') {
      if (st.reason === 'approval-timeout') return 'expired';
      if (st.reason === 'resume-required') return 'resume-required';
      return 'handoff';
    }
    if (s === 'planned' || s === 'dispatched' || s === 'observed') return 'executing';
    return '';
  }

  /** 已完成核验的审批卡：把下载请求补登到 dlRequests，保证下载面板的「继续下载」可复用原请求参数 */
  function registerApprovedDownload(data) {
    if (!data || !data.taskId || !data.repoId || !Array.isArray(data.files) || !data.files.length) return;
    if (dlTasks.has(data.taskId) || dlRequests.has(data.taskId)) return;
    dlRequests.set(data.taskId, { repoId: data.repoId, files: data.files, preflight: true, force: false });
  }

  function applyApprovalState(data, st) {
    const phase = approvalPhaseFromState(st);
    if (!phase) return false;
    data.phase = phase;
    if (st.approvalStatus) data.approvalStatus = st.approvalStatus;
    if (st.reason) data.reason = st.reason;
    if (st.decidedAt) data.decidedAt = st.decidedAt;
    if (phase === 'awaiting') {
      if (Number(st.expiresAt) > 0) data.expiresAt = Number(st.expiresAt);
      if (Number(st.ttlMs) > 0) data.ttlMs = Number(st.ttlMs);
    }
    if (st.resultSummary && st.resultSummary.taskId) data.taskId = st.resultSummary.taskId;
    if (st.resultSummary && st.resultSummary.kind === 'browser-submit') data.webResult = st.resultSummary;
    if (st.error && st.error.message) data.statusNote = st.error.message;
    if (phase === 'verified') registerApprovedDownload(data);
    return true;
  }

  async function reconcileApprovalCard(operationId) {
    const opId = String(operationId || '');
    if (!opId || approvalReconciling.has(opId)) return;
    const orch = api && api.orchestrator;
    if (!orch || typeof orch.operationState !== 'function') return;
    approvalReconciling.add(opId);
    try {
      const st = await orch.operationState(opId);
      if (!st || st.ok !== true) return;
      const target = findApprovalTarget(opId, '');
      if (!target) return;
      const data = target.msg.toolData;
      if (!data || data.kind !== 'approval') return;
      const snap = () => JSON.stringify([data.phase, !!data.deciding, data.expiresAt || 0, data.taskId || '', data.statusNote || '', data.reason || '', data.approvalStatus || '', data.webResult ? [data.webResult.matched, data.webResult.matchedBy || '', data.webResult.waitedMs || 0] : '']);
      const before = snap();
      const applied = applyApprovalState(data, st);
      if (applied && snap() !== before) {
        saveConversations();
        if (activeId === target.conv.id) renderMessages();
      }
    } catch {
      /* 对账失败保持本地状态，下一次事件/挂载再试 */
    } finally {
      approvalReconciling.delete(opId);
    }
  }

  async function handleApprovalAction(act, btn) {
    if (act !== 'approve' && act !== 'reject') return;
    const opId = btn.dataset.op || '';
    const aprId = btn.dataset.apr || '';
    const target = findApprovalTarget(opId, aprId);
    if (!target) return;
    const { conv, data } = target;
    if (!data || data.kind !== 'approval' || data.phase !== 'awaiting' || data.deciding) return;
    if (approvalDeciding.has(opId)) return;
    const orch = api && api.orchestrator;
    if (!orch || typeof orch.decideApproval !== 'function') {
      toast('编排层不可用，无法提交审批', true);
      return;
    }
    approvalDeciding.add(opId);
    data.deciding = true;
    if (act === 'approve') data.phase = 'executing';
    saveConversations();
    if (activeId === conv.id) renderMessages();
    try {
      let resp = null;
      const decision = act === 'approve' ? 'approved' : 'rejected';
      try {
        // 网关白名单只接受 approved / rejected（DOM 按钮 data-ap-act 是 approve / reject）
        resp = await orch.decideApproval({ approvalId: aprId, decision });
      } catch (err) {
        resp = { ok: false, code: 'DECIDE_FAILED', error: { code: 'DECIDE_FAILED', message: (err && err.message) || '审批提交失败' } };
      }
      const respCode = (resp && resp.code) || (resp && resp.error && resp.error.code) || '';
      if (resp && resp.ok === true && !resp.alreadySettled) {
        if (resp.decision === 'rejected') {
          data.phase = 'rejected';
        } else if (resp.decision === 'approved') {
          data.decidedAt = Date.now();
          const ops = resp.operationStatus;
          if (ops === 'verified') {
            data.phase = 'verified';
            if (resp.result && resp.result.taskId) data.taskId = resp.result.taskId;
            if (resp.result && typeof resp.result.matched === 'boolean') {
              data.webResult = {
                matched: resp.result.matched,
                matchedBy: resp.result.matchedBy || '',
                matchedText: resp.result.matchedText || '',
                waitedMs: Number(resp.result.waitedMs) || 0,
                finalUrl: resp.result.finalUrl || '',
                title: resp.result.title || ''
              };
            }
          } else if (ops === 'failed') {
            data.phase = 'failed';
            data.statusNote = (resp.error && resp.error.message) || data.statusNote || '';
          } else if (ops === 'ambiguous') {
            data.phase = 'ambiguous';
          } else if (ops === 'handoff') {
            data.phase = 'handoff';
            data.statusNote = (resp.error && resp.error.message) || '';
          } else {
            data.phase = 'executing';
          }
        }
      } else if (resp && resp.ok === true && resp.alreadySettled) {
        // 已结算（重复点击 / 迟到 / 已超时）：以账本投影为准，不重新执行
        const fb = { ok: true, status: resp.operationStatus, approvalStatus: resp.approvalStatus, reason: resp.expired ? 'approval-timeout' : '' };
        applyApprovalState(data, fb);
        if (resp.expired || (resp.approvalStatus === 'expired' && (resp.operationStatus === 'handoff' || resp.operationStatus === 'awaiting-approval'))) {
          data.phase = 'expired';
        }
      } else if (respCode === 'APPROVAL_STALE_BINDING') {
        data.phase = 'handoff';
        data.reason = 'approval-stale-binding';
        data.statusNote = (resp.error && resp.error.message) || '';
      } else if (resp && resp.status === 'unavailable') {
        data.phase = 'awaiting';
        toast('编排层不可用，未执行任何操作', true);
      } else {
        data.phase = 'awaiting';
        toast((resp && resp.error && resp.error.message) || '审批未生效，请重试', true);
      }
    } finally {
      approvalDeciding.delete(opId);
      data.deciding = false;
      if (data.phase === 'verified') registerApprovedDownload(data);
      saveConversations();
      if (activeId === conv.id) renderMessages();
    }
    // 对账兜底：仍处未决 / 执行中时向主进程取权威投影（含超时、崩溃恢复等非本端引起的变化）
    if (data.phase === 'executing' || data.phase === 'awaiting') {
      approvalReconciled.delete(`${opId}:${aprId}`);
      setTimeout(() => reconcileApprovalCard(opId), 20);
    }
  }

  function initApprovalEvents() {
    apStartTicker();
    const orch = api && api.orchestrator;
    if (!orch || typeof orch.onEvent !== 'function') return;
    orch.onEvent((evt) => {
      if (!evt) return;
      // P1-A：任何编排事件都可能改变待处理集合（审批 / 恢复 / 对账 / 交人工），节流刷新侧栏入口与面板
      scheduleRecoveryRefresh();
      if (!evt.operationId) return;
      const t = String(evt.type || '');
      if (t === 'approval.expired' || t === 'approval.decided' || t === 'operation.handoff' || t === 'operation.verified' || t === 'operation.failed' || t === 'operation.reconciled') {
        // 事件只带编号/原因：统一回到账本投影取权威状态
        reconcileApprovalCard(evt.operationId);
      }
    });
  }

  // ------------------------------------------------------------------
  // v4.7.0 P1-A：恢复入口与待处理操作面板（.rv-*）
  //   账本权威：待确认（批准 / 拒绝）、待核对（对账 / 交人工）、已转人工（只读）。
  //   对账只对 ambiguous 生效且只调用工具只读 reconcile；handoff 永不自动执行。
  //   入口在左侧资料架顶部，重启后落在「新对话」也可从账本找回无卡片 pending。
  // ------------------------------------------------------------------

  const recoveryState = {
    items: [],
    counts: { approval: 0, ambiguous: 0, handoff: 0, total: 0 },
    loaded: false,
    loading: false,
    error: '',
    busy: new Set(), // "act:operationId"：面板动作互斥（防双击 / 并发 IPC）
    refreshing: false,
    refreshQueued: false,
    lastFocus: null
  };
  let recoveryRefreshTimer = 0;
  const approvalResolving = new Set(); // operationId：会话内卡片正在对账 / 交人工

  const RECOVERY_REASON_TEXT = {
    'manual-handoff': '已由你转人工处理',
    'approval-timeout': '审批超时未确认，已自动作废且未执行',
    'approval-invalidated': '审批记录失效，已停止执行',
    'resume-required': '已批准但进程在开始执行前中断，已停止自动化',
    VERIFY_FAILED: '结果校验未通过，已停止自动化',
    'approval-stale-binding': '审批绑定失效（参数变化或账本被改写），未执行',
    'reconcile-retry-manual': '对账确认未提交且仍有重试额度，按规则不自动重放，已转人工',
    CRASH_IN_FLIGHT: '进程在等待工具响应期间中断，结果未知',
    timeout: '工具响应超时，结果未知'
  };

  function rvFmtTime(ms) {
    const n = Number(ms) || 0;
    if (!n) return '—';
    const d = new Date(n);
    if (Number.isNaN(d.getTime())) return '—';
    const p = (x) => String(x).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function recoveryReasonText(item) {
    const code = String((item && item.reason) || '');
    if (RECOVERY_REASON_TEXT[code]) return RECOVERY_REASON_TEXT[code];
    if (item && item.error && item.error.message) return item.error.message;
    return code || '已转人工处理';
  }

  function recoveryBusyFor(opId) {
    for (const k of recoveryState.busy) {
      if (k.endsWith(`:${opId}`)) return true;
    }
    return false;
  }

  function isRecoveryModalOpen() {
    return !!(els.recoveryModal && !els.recoveryModal.hidden);
  }

  function scheduleRecoveryRefresh() {
    if (recoveryRefreshTimer) return;
    recoveryRefreshTimer = setTimeout(() => {
      recoveryRefreshTimer = 0;
      recoveryRefresh();
    }, 60);
  }

  function renderRecoveryEntry() {
    const el = els.rvEntry;
    if (!el) return;
    const c = recoveryState.counts || {};
    const total = Number(c.total) || 0;
    const err = recoveryState.error || '';
    if (err) {
      el.hidden = false;
      el.dataset.rvTone = 'error';
      if (els.rvEntryCount) els.rvEntryCount.textContent = '!';
      if (els.rvEntrySub) els.rvEntrySub.textContent = '编排层不可用 · 点击查看';
      el.title = `编排层不可用：${err}`;
      return;
    }
    el.title = '查看账本中待确认 / 待核对 / 已转人工的操作';
    if (!total) {
      el.hidden = true;
      delete el.dataset.rvTone;
      return;
    }
    const actionable = (Number(c.approval) || 0) + (Number(c.ambiguous) || 0) > 0;
    el.hidden = false;
    el.dataset.rvTone = actionable ? 'action' : 'info';
    if (els.rvEntryCount) els.rvEntryCount.textContent = String(total);
    const parts = [];
    if (Number(c.approval) > 0) parts.push(`待确认 ${c.approval}`);
    if (Number(c.ambiguous) > 0) parts.push(`待核对 ${c.ambiguous}`);
    if (Number(c.handoff) > 0) parts.push(`人工处理 ${c.handoff}`);
    if (els.rvEntrySub) els.rvEntrySub.textContent = parts.join(' · ') || '账本中有待处理操作';
  }

  async function recoveryRefresh() {
    if (recoveryState.refreshing) {
      recoveryState.refreshQueued = true;
      return;
    }
    recoveryState.refreshing = true;
    recoveryState.loading = true;
    try {
      const orch = api && api.orchestrator;
      let res = null;
      if (!orch || typeof orch.recoveryList !== 'function') {
        res = { ok: false, error: { message: '编排层不可用' } };
      } else {
        try {
          res = await orch.recoveryList();
        } catch (err) {
          res = { ok: false, error: { message: (err && err.message) || '编排层不可用' } };
        }
      }
      if (res && res.ok === true && Array.isArray(res.items)) {
        recoveryState.items = res.items;
        if (res.counts && typeof res.counts === 'object') {
          recoveryState.counts = res.counts;
        } else {
          const approval = res.items.filter((i) => i && i.kind === 'approval').length;
          const ambiguous = res.items.filter((i) => i && i.kind === 'ambiguous').length;
          const handoff = res.items.filter((i) => i && i.kind === 'handoff').length;
          recoveryState.counts = { approval, ambiguous, handoff, total: res.items.length };
        }
        recoveryState.error = '';
        recoveryState.loaded = true;
      } else {
        recoveryState.error = (res && res.error && res.error.message) || (res && res.code) || '编排层不可用';
        recoveryState.items = [];
        recoveryState.counts = { approval: 0, ambiguous: 0, handoff: 0, total: 0 };
        recoveryState.loaded = true;
      }
    } catch (err) {
      recoveryState.error = (err && err.message) || '编排层不可用';
      recoveryState.items = [];
      recoveryState.counts = { approval: 0, ambiguous: 0, handoff: 0, total: 0 };
      recoveryState.loaded = true;
    } finally {
      recoveryState.refreshing = false;
      recoveryState.loading = false;
      renderRecoveryEntry();
      if (isRecoveryModalOpen()) renderRecoveryPanel();
      if (recoveryState.refreshQueued) {
        recoveryState.refreshQueued = false;
        setTimeout(() => {
          recoveryRefresh();
        }, 0);
      }
    }
  }

  function rvAddRows(box, rows) {
    if (!Array.isArray(rows) || !rows.length) return;
    const dl = apNode('dl', 'rv-rows');
    for (const r of rows.slice(0, 5)) {
      if (!r || !r.label) continue;
      const row = apNode('div', 'rv-row');
      row.append(apNode('dt', '', r.label));
      const dd = apNode('dd', r.path ? 'mono path' : '');
      dd.textContent = String(r.value || '');
      if (r.sub) dd.append(apNode('span', 'rv-sub', r.sub));
      row.append(dd);
      dl.append(row);
    }
    if (dl.childNodes.length) box.append(dl);
  }

  function buildRecoveryItemEl(item) {
    const kind = item.kind || 'handoff';
    const busy = recoveryBusyFor(item.operationId);
    const box = apNode('article', `rv-item rv-kind-${kind}`);
    box.dataset.rvItem = kind;
    box.dataset.rvOp = item.operationId || '';
    box.dataset.rvStatus = item.status || '';

    const head = apNode('div', 'rv-item-head');
    const kick = kind === 'approval' ? '待确认' : kind === 'ambiguous' ? '待核对' : '已转人工';
    head.append(apNode('span', 'rv-kicker', kick));
    const toolLabel = item.toolLabel || (item.preview && item.preview.toolLabel) || item.tool || '操作';
    const riskText = item.risk === 'read' ? '只读操作' : '写入操作';
    head.append(apNode('span', kind === 'handoff' ? 'rv-pill' : 'rv-pill is-warn', `${riskText} · ${toolLabel}`));
    if (kind === 'approval' && Number(item.expiresAt) > 0) {
      const timer = apNode('span', 'rv-timer');
      timer.append(document.createTextNode('剩余 '));
      const b = apNode('b', 'mono', apFmtCountdown(Number(item.expiresAt) - Date.now()));
      b.dataset.apExpires = String(Number(item.expiresAt));
      timer.append(b);
      head.append(timer);
    } else {
      head.append(apNode('span', 'rv-time', rvFmtTime(item.updatedAt || item.createdAt)));
    }
    box.append(head);

    box.append(apNode('div', 'rv-item-title', item.title || `${toolLabel}操作`));
    rvAddRows(box, item.preview && item.preview.rows);

    if (kind === 'approval') {
      box.append(apNode('div', 'rv-item-desc', '等待你确认：批准后才会开始执行；超过有效期未确认会自动作废，不执行任何操作。'));
    } else if (kind === 'ambiguous') {
      box.append(apNode('div', 'rv-item-desc', (item.error && item.error.message) || '请求已发出，但没有收到结果'));
      if (item.reconciliation && Number(item.reconciliation.at)) {
        box.append(apNode('div', 'rv-item-meta', `上次对账：${rvFmtTime(item.reconciliation.at)} · 仍无法确认`));
      }
      box.append(apNode('div', 'rv-item-desc', '为避免重复操作，不会自动重发。点「对账」只读核对本机任务列表与磁盘；仍无法确认时可「交人工」处理。'));
    } else {
      box.append(apNode('div', 'rv-item-desc', `原因：${recoveryReasonText(item)}`));
      if (item.error && item.error.code && item.error.message && item.error.message !== recoveryReasonText(item)) {
        box.append(apNode('div', 'rv-item-meta', `${item.error.code} · ${item.error.message}`));
      }
      box.append(apNode('div', 'rv-item-desc', '已停止自动化，仅供只读查看；该操作永不自动执行。'));
    }

    if (kind === 'approval' || kind === 'ambiguous') {
      const bar = apNode('div', 'rv-actions');
      if (kind === 'approval') {
        const approveLabel = (item.preview && item.preview.approveLabel) || '批准';
        const okBtn = apNode('button', 'b-btn sm primary', busy ? '正在提交…' : approveLabel);
        okBtn.type = 'button';
        okBtn.dataset.rvAct = 'approve';
        okBtn.dataset.rvOp = item.operationId || '';
        okBtn.dataset.rvApr = item.approvalId || '';
        const noBtn = apNode('button', 'b-btn sm', '拒绝');
        noBtn.type = 'button';
        noBtn.dataset.rvAct = 'reject';
        noBtn.dataset.rvOp = item.operationId || '';
        noBtn.dataset.rvApr = item.approvalId || '';
        if (busy || !item.approvalId) {
          okBtn.disabled = true;
          noBtn.disabled = true;
        }
        bar.append(okBtn, noBtn, apNode('span', 'rv-hint', '批准只执行一次，拒绝后不会执行'));
      } else {
        const recBtn = apNode('button', 'b-btn sm primary', busy ? '对账中…' : '对账');
        recBtn.type = 'button';
        recBtn.dataset.rvAct = 'reconcile';
        recBtn.dataset.rvOp = item.operationId || '';
        const handBtn = apNode('button', 'b-btn sm', '交人工');
        handBtn.type = 'button';
        handBtn.dataset.rvAct = 'handoff';
        handBtn.dataset.rvOp = item.operationId || '';
        if (busy) {
          recBtn.disabled = true;
          handBtn.disabled = true;
        }
        bar.append(recBtn, handBtn, apNode('span', 'rv-hint', '对账不会重新执行'));
      }
      box.append(bar);
    }

    const foot = apNode('div', 'rv-foot');
    foot.append(apNode('span', 'mono', item.operationId || ''));
    if (item.tool) foot.append(apNode('span', '', item.tool));
    if (Number(item.attempts) > 0) foot.append(apNode('span', '', `尝试 ${item.attempts} 次`));
    if (kind !== 'approval') foot.append(apNode('span', '', `更新 ${rvFmtTime(item.updatedAt || item.createdAt)}`));
    box.append(foot);
    return box;
  }

  function renderRecoveryPanel() {
    const body = els.recoveryBody;
    if (!body) return;
    body.textContent = '';
    if (els.btnRecoveryRefresh) els.btnRecoveryRefresh.disabled = !!recoveryState.loading;
    const footNote = els.recoveryFootNote;
    if (recoveryState.error) {
      const empty = apNode('div', 'rv-empty is-error');
      empty.append(apNode('b', '', '无法读取编排账本'));
      empty.append(apNode('p', '', recoveryState.error));
      const retry = apNode('button', 'b-btn sm', '重试');
      retry.type = 'button';
      retry.dataset.rvAct = 'retry';
      empty.append(retry);
      body.append(empty);
      if (footNote) footNote.textContent = '编排层不可用时不提供任何执行入口';
      return;
    }
    if (!recoveryState.loaded && recoveryState.loading) {
      body.append(apNode('div', 'rv-empty', '正在读取编排账本…'));
      if (footNote) footNote.textContent = '';
      return;
    }
    const items = recoveryState.items || [];
    if (!items.length) {
      const empty = apNode('div', 'rv-empty');
      empty.append(apNode('b', '', '没有待处理操作'));
      empty.append(apNode('p', '', '账本里没有待确认的审批、待核对的结果或已转人工的操作。'));
      body.append(empty);
      if (footNote) footNote.textContent = '账本是权威记录';
      return;
    }
    const groups = [
      { kind: 'approval', title: '待确认', sub: '写操作在你批准前不会执行；重启后仍可在这里批准或拒绝，无卡片也可见' },
      { kind: 'ambiguous', title: '待核对', sub: '请求已发出但没有收到结果；只做只读对账，绝不自动重发' },
      { kind: 'handoff', title: '已转人工', sub: '以下操作已停止自动化，只读查看，永不自动执行' }
    ];
    for (const g of groups) {
      const list = items.filter((it) => it && it.kind === g.kind);
      if (!list.length) continue;
      const sec = apNode('section', `rv-sec rv-sec-${g.kind}`);
      const head = apNode('div', 'rv-sec-head');
      head.append(apNode('h4', '', g.title));
      head.append(apNode('span', 'rv-sec-count', String(list.length)));
      sec.append(head);
      sec.append(apNode('p', 'rv-sec-sub', g.sub));
      for (const it of list) sec.append(buildRecoveryItemEl(it));
      body.append(sec);
    }
    if (footNote) footNote.textContent = `共 ${items.length} 项待处理 · 账本为权威记录`;
  }

  function openRecoveryModal() {
    if (!els.recoveryModal) return;
    if (!isRecoveryModalOpen()) {
      recoveryState.lastFocus = document.activeElement;
      if (els.diagModal && !els.diagModal.hidden) closeDiagnosisModal();
      if (els.repoModal && !els.repoModal.hidden) closeRepoModal();
    }
    els.recoveryModal.hidden = false;
    document.body.classList.add('has-modal-open');
    renderRecoveryPanel();
    recoveryRefresh();
    const closeBtn = els.btnRecoveryCloseX || els.btnRecoveryClose;
    if (closeBtn) {
      try {
        closeBtn.focus({ preventScroll: true });
      } catch {
        /* 忽略 */
      }
    }
  }

  function closeRecoveryModal() {
    if (!isRecoveryModalOpen()) return;
    els.recoveryModal.hidden = true;
    const otherOpen = (els.diagModal && !els.diagModal.hidden) || (els.repoModal && !els.repoModal.hidden);
    if (!otherOpen) document.body.classList.remove('has-modal-open');
    const restoreTo = recoveryState.lastFocus;
    recoveryState.lastFocus = null;
    if (restoreTo && restoreTo.isConnected && typeof restoreTo.focus === 'function') {
      try {
        restoreTo.focus({ preventScroll: true });
      } catch {
        /* 忽略 */
      }
    }
  }

  async function recoveryRefreshSafe() {
    try {
      await recoveryRefresh();
    } catch {
      /* 刷新失败由面板错误态呈现 */
    }
  }

  async function handleRecoveryAction(act, btn) {
    if (act === 'retry') {
      await recoveryRefreshSafe();
      return;
    }
    const opId = String((btn && btn.dataset.rvOp) || '');
    if (!opId || recoveryBusyFor(opId)) return;
    const item = (recoveryState.items || []).find((it) => it && it.operationId === opId);
    if (!item) return;
    const orch = api && api.orchestrator;
    if (!orch) {
      toast('编排层不可用，未执行任何操作', true);
      return;
    }
    const key = `${act}:${opId}`;
    recoveryState.busy.add(key);
    if (isRecoveryModalOpen()) renderRecoveryPanel();
    try {
      if (act === 'approve' || act === 'reject') {
        if (item.kind !== 'approval' || !item.approvalId) return;
        if (typeof orch.decideApproval !== 'function') {
          toast('编排层不可用，无法提交审批', true);
          return;
        }
        const decision = act === 'approve' ? 'approved' : 'rejected';
        let resp = null;
        try {
          resp = await orch.decideApproval({ approvalId: item.approvalId, decision });
        } catch (err) {
          resp = { ok: false, code: 'DECIDE_FAILED', error: { code: 'DECIDE_FAILED', message: (err && err.message) || '审批提交失败' } };
        }
        if (resp && resp.ok === true && !resp.alreadySettled) {
          if (resp.decision === 'rejected') {
            toast('已拒绝 · 未执行任何操作');
          } else if (resp.operationStatus === 'verified') {
            toast(resp.result && resp.result.taskId ? `已批准并开始下载 · 任务 ${resp.result.taskId}` : '已批准并开始执行');
          } else if (resp.operationStatus === 'failed') {
            toast(`已批准，但执行失败：${(resp.error && resp.error.message) || '未通过核验'}`, true);
          } else if (resp.operationStatus === 'ambiguous') {
            toast('已批准，但结果待核对；请稍后在「待核对」里对账');
          } else if (resp.operationStatus === 'handoff') {
            toast(`已批准但已转人工处理：${(resp.error && resp.error.message) || '请人工确认'}`, true);
          } else {
            toast('已批准 · 状态已更新');
          }
        } else if (resp && resp.ok === true && resp.alreadySettled) {
          toast(resp.expired || resp.approvalStatus === 'expired' ? '该审批已超时作废，未执行任何操作' : '该审批已结算，未重复执行');
        } else {
          toast((resp && resp.error && resp.error.message) || '审批未生效，请重试', true);
        }
      } else if (act === 'reconcile') {
        if (item.kind !== 'ambiguous') return;
        if (typeof orch.reconcileOperation !== 'function') {
          toast('编排层不可用，无法对账', true);
          return;
        }
        let resp = null;
        try {
          resp = await orch.reconcileOperation(opId);
        } catch (err) {
          resp = { ok: false, error: { message: (err && err.message) || '对账失败' } };
        }
        if (resp && resp.ok === true) {
          if (resp.alreadySettled) toast('该操作已转人工，保持只读');
          else if (resp.operationStatus === 'verified') toast('对账完成：已确认结果存在，操作已完成');
          else if (resp.operationStatus === 'failed') toast('对账完成：确认未提交且尝试次数已用尽，已标记失败', true);
          else if (resp.operationStatus === 'handoff') toast('对账：确认未提交但仍有重试额度，已转人工处理');
          else toast('对账完成：仍无法确认结果，保持「待核对」，可继续对账或交人工');
        } else {
          toast((resp && resp.error && resp.error.message) || '对账失败，请重试', true);
        }
      } else if (act === 'handoff') {
        if (item.kind !== 'ambiguous') return;
        if (typeof orch.handoffOperation !== 'function') {
          toast('编排层不可用，无法交人工', true);
          return;
        }
        let resp = null;
        try {
          resp = await orch.handoffOperation(opId);
        } catch (err) {
          resp = { ok: false, error: { message: (err && err.message) || '转人工失败' } };
        }
        if (resp && resp.ok === true) toast(resp.alreadySettled ? '该操作已在人工处理列表' : '已转人工处理 · 该操作不会自动执行');
        else toast((resp && resp.error && resp.error.message) || '转人工失败，请重试', true);
      }
    } finally {
      recoveryState.busy.delete(key);
      try {
        await reconcileApprovalCard(opId);
      } catch {
        /* 会话卡片回填失败不影响面板刷新 */
      }
      await recoveryRefreshSafe();
    }
  }

  function setCardResolveBusy(opId, busy) {
    const btns = document.querySelectorAll('[data-ap-resolve]');
    for (const b of btns) {
      if ((b.dataset.op || '') === opId) b.disabled = !!busy;
    }
  }

  async function handleApprovalResolveAction(resolve, btn) {
    if (resolve !== 'reconcile' && resolve !== 'handoff') return;
    const opId = String((btn && btn.dataset.op) || '');
    if (!opId || approvalResolving.has(opId)) return;
    const orch = api && api.orchestrator;
    if (!orch) {
      toast('编排层不可用，未执行任何操作', true);
      return;
    }
    approvalResolving.add(opId);
    setCardResolveBusy(opId, true);
    try {
      let resp = null;
      try {
        resp = resolve === 'reconcile' ? await orch.reconcileOperation(opId) : await orch.handoffOperation(opId);
      } catch (err) {
        resp = { ok: false, error: { message: (err && err.message) || '操作失败' } };
      }
      if (resp && resp.ok === true) {
        if (resolve === 'reconcile') {
          if (resp.alreadySettled) toast('该操作已转人工，保持只读');
          else if (resp.operationStatus === 'verified') toast('对账完成：已确认结果存在，操作已完成');
          else if (resp.operationStatus === 'failed') toast('对账完成：确认未提交且尝试次数已用尽，已标记失败', true);
          else if (resp.operationStatus === 'handoff') toast('对账：确认未提交但仍有重试额度，已转人工处理');
          else toast('对账完成：仍无法确认结果，保持「待核对」');
        } else {
          toast(resp.alreadySettled ? '该操作已在人工处理列表' : '已转人工处理 · 该操作不会自动执行');
        }
      } else {
        toast((resp && resp.error && resp.error.message) || '操作失败，请重试', true);
      }
    } finally {
      approvalResolving.delete(opId);
      try {
        await reconcileApprovalCard(opId);
      } catch {
        /* 忽略 */
      }
      setCardResolveBusy(opId, false);
      await recoveryRefreshSafe();
    }
  }

  function initRecovery() {
    if (els.rvEntry) els.rvEntry.addEventListener('click', openRecoveryModal);
    if (els.btnRecoveryClose) els.btnRecoveryClose.addEventListener('click', closeRecoveryModal);
    if (els.btnRecoveryCloseX) els.btnRecoveryCloseX.addEventListener('click', closeRecoveryModal);
    if (els.recoveryModalScrim) els.recoveryModalScrim.addEventListener('click', closeRecoveryModal);
    if (els.btnRecoveryRefresh) {
      els.btnRecoveryRefresh.addEventListener('click', () => {
        recoveryRefreshSafe();
      });
    }
    renderRecoveryEntry();
    recoveryRefreshSafe();
  }

  function escapeMdPageText(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function browserPageToMarkdown(data) {
    const BCmd = window.BrowserCommand;
    const nodes = Array.isArray(data.nodes) ? data.nodes : [];
    const lines = [];
    lines.push(`## 网页快照：${escapeMdPageText(data.title || data.url || '')}`, '');
    lines.push(`- 地址：${escapeMdPageText(data.url || data.requestedUrl || '')}`);
    lines.push(`- 可见元素：${Number(data.totalNodes) || nodes.length} 个${data.truncated ? `（仅展示前 ${nodes.length} 个）` : ''}`, '');
    nodes.forEach((n, i) => {
      const role = BCmd ? BCmd.roleLabelOf(n.role) : String(n.role || '元素');
      const name = escapeMdPageText(n.name || '（无名称）');
      const tid = n.testId ? ` \`#${escapeMdPageText(n.testId)}\`` : '';
      const ctx = n.containerText ? ` — ${escapeMdPageText(n.containerText)}` : '';
      lines.push(`${i + 1}. **${role}** · ${name}${tid}${ctx}`);
    });
    if (!nodes.length) lines.push('当前页面上没有发现可读取的可见元素（按钮、链接、输入框、标题等）。');
    lines.push('', '仅读取当前页面可见元素与可见文本，并在本机处理；不读取密码框、Cookie 或本地存储；页面内容不会上传。提交表单需先审批，点击后不会自动重试。');
    return lines.join('\n');
  }

  /** 网页助手快照卡（.bw-*）：全部用 textContent 构建，页面文本绝不拼 innerHTML */
  function buildBrowserPageEl(data) {
    const wrap = document.createElement('div');
    wrap.className = 'bw-card';
    const BCmd = window.BrowserCommand;
    const nodes = Array.isArray(data.nodes) ? data.nodes : [];
    const head = document.createElement('div');
    head.className = 'bw-head';
    head.append(apNode('span', 'bw-tag', data.mode === 'observe' ? '重新观察' : '页面快照'));
    head.append(apNode('span', 'bw-count', `${Number(data.totalNodes) || nodes.length} 个可见元素`));
    wrap.append(head);
    wrap.append(apNode('div', 'bw-url mono', String(data.url || data.requestedUrl || '')));
    if (data.title) wrap.append(apNode('div', 'bw-title', String(data.title)));
    if (!nodes.length) {
      wrap.append(apNode('div', 'bw-empty', '当前页面上没有发现可读取的可见元素（按钮、链接、输入框、标题等）。'));
    } else {
      const list = document.createElement('div');
      list.className = 'bw-nodes';
      for (const n of nodes) {
        const row = document.createElement('div');
        row.className = 'bw-node';
        row.append(apNode('span', 'bw-role', BCmd ? BCmd.roleLabelOf(n && n.role) : String((n && n.role) || '元素')));
        row.append(apNode('b', 'bw-name', String((n && n.name) || '（无名称）')));
        if (n && n.testId) row.append(apNode('span', 'bw-testid mono', `#${n.testId}`));
        if (n && n.containerText) row.append(apNode('span', 'bw-ctx', String(n.containerText)));
        list.append(row);
      }
      wrap.append(list);
      if (data.truncated) wrap.append(apNode('div', 'bw-trunc', `仅显示前 ${nodes.length} 个可见元素（共 ${Number(data.totalNodes) || nodes.length} 个）`));
    }
    wrap.append(apNode('div', 'bw-sec', '仅读取当前页面可见元素与可见文本，并在本机处理；不读取密码框、Cookie 或本地存储；页面内容不会上传。提交表单需先审批，点击后不会自动重试。'));
    return wrap;
  }

  function wrSafeLink(url, text, cls) {
    const raw = String(url || '').trim();
    const a = document.createElement('a');
    a.className = cls || '';
    if (/^https?:\/\//i.test(raw)) {
      a.href = raw;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    }
    a.textContent = String(text || raw || '');
    return a;
  }

  /** 网页研究 / 总结 / 页内检索 / 追问 卡（.wr-*）；全部用 textContent 构建，网页文本绝不拼 innerHTML */
  function buildWebCardEl(data) {
    const WA = window.WebAssistant;
    const wrap = document.createElement('div');
    wrap.className = 'wr-card';
    const mode = String((data && data.mode) || 'search');
    const modeLabels = { search: '联网搜索', url: '网页总结', current: '当前页总结', find: '页内检索', followup: '追问', open: '网页正文' };
    const sources = Array.isArray(data && data.sources) ? data.sources : [];
    const results = Array.isArray(data && data.results) ? data.results : [];
    const matches = Array.isArray(data && data.findMatches) ? data.findMatches : [];
    const answerMode = data && data.answerMode === 'model' ? 'model' : 'excerpt';

    const head = document.createElement('div');
    head.className = 'wr-head';
    head.append(apNode('span', 'wr-tag', modeLabels[mode] || '网页助手'));
    const metaParts = [];
    if (data && data.engine) metaParts.push(`引擎 ${data.engine === 'custom' ? '本地测试检索' : data.engine}`);
    if (results.length) metaParts.push(`${results.length} 条搜索结果`);
    if (sources.length) metaParts.push(`已读 ${sources.length} 个来源`);
    if (mode === 'find') metaParts.push(matches.length ? `命中 ${matches.length} 处` : '未命中');
    head.append(apNode('span', 'wr-meta', metaParts.join(' · ') || '只读 · 本机处理'));
    wrap.append(head);

    if (data && data.question && mode !== 'open') {
      const q = String(data.question).replace(/\s+/g, ' ').trim();
      if (q) wrap.append(apNode('div', 'wr-question', q.length > 200 ? q.slice(0, 200) + '…' : q));
    }

    // 回答正文直接展示在卡片内（模型总结或离线原文摘录）；不把核心答案藏在折叠的「纯文字版」里
    const answerMd = String((data && data.answerMd) || '').trim();
    if (answerMd) {
      const ans = document.createElement('div');
      ans.className = 'wr-answer tc-md-body';
      try {
        ans.innerHTML = core.renderMarkdown(answerMd);
      } catch (e) {
        ans.textContent = answerMd;
      }
      wrap.append(ans);
    }

    if (results.length && mode === 'search') {
      wrap.append(apNode('div', 'wr-section-title', '搜索结果'));
      const list = document.createElement('div');
      list.className = 'wr-list';
      results.slice(0, 5).forEach((r, i) => {
        const item = document.createElement('div');
        item.className = 'wr-item';
        const ih = document.createElement('div');
        ih.className = 'wr-item-head';
        ih.append(apNode('span', 'wr-idx', String(i + 1).padStart(2, '0')));
        ih.append(wrSafeLink(r && r.url, (r && (r.title || r.url)) || '（无标题）', 'wr-title'));
        item.append(ih);
        if (r && r.url) item.append(apNode('div', 'wr-url mono', String(r.url)));
        if (r && r.snippet) item.append(apNode('div', 'wr-snippet', String(r.snippet)));
        list.append(item);
      });
      wrap.append(list);
      if (results.length > 5) wrap.append(apNode('div', 'wr-meta', `仅展示前 5 条搜索结果；已自动打开前 3 条读取正文。`));
    }

    if (mode === 'find' && matches.length) {
      wrap.append(apNode('div', 'wr-section-title', '命中片段'));
      const list = document.createElement('div');
      list.className = 'wr-list';
      matches.slice(0, 5).forEach((m, i) => {
        const item = document.createElement('div');
        item.className = 'wr-item';
        const ih = document.createElement('div');
        ih.className = 'wr-item-head';
        ih.append(apNode('span', 'wr-idx', String(i + 1).padStart(2, '0')));
        const linkUrl = (m && m.url) || (data && data.url) || '';
        const linkTitle = (m && m.title) || (data && data.title) || '';
        if (linkUrl) ih.append(wrSafeLink(linkUrl, linkTitle || linkUrl, 'wr-title'));
        else ih.append(apNode('span', 'wr-title', data && data.title ? String(data.title) : '页面片段'));
        item.append(ih);
        item.append(apNode('div', 'wr-match', String((m && m.snippet) || '')));
        list.append(item);
      });
      wrap.append(list);
    }

    if (sources.length && mode !== 'find') {
      wrap.append(apNode('div', 'wr-section-title', '已读取来源'));
      const list = document.createElement('div');
      list.className = 'wr-list';
      sources.slice(0, 3).forEach((s, i) => {
        const item = document.createElement('div');
        item.className = 'wr-item';
        const ih = document.createElement('div');
        ih.className = 'wr-item-head';
        ih.append(apNode('span', 'wr-idx', `[${s && s.id ? s.id : i + 1}]`));
        ih.append(wrSafeLink(s && s.url, (s && (s.title || s.url)) || '（无标题）', 'wr-title'));
        item.append(ih);
        if (s && s.url) item.append(apNode('div', 'wr-url mono', String(s.url)));
        if (answerMode === 'excerpt' || mode === 'url' || mode === 'followup' || mode === 'open') {
          const pts = WA ? WA.extractivePoints(String((s && (s.text || s.snippet)) || ''), { limit: answerMode === 'model' ? 1 : 2, maxChars: 150 }) : [];
          if (pts.length) item.append(apNode('div', 'wr-snippet', pts.join(' ')));
        }
        list.append(item);
      });
      wrap.append(list);
    }

    if (mode === 'find' && !matches.length) {
      wrap.append(apNode('div', 'wr-snippet', '当前可读正文中没有命中该关键词。可以换一个更短的关键词再试。'));
    }

    if (answerMode === 'model') {
      wrap.append(apNode('div', 'wr-status', `已用本地模型${data && data.modelId ? ` ${data.modelId}` : ''} 总结 · 引用编号对应来源 · 正文仅在本机处理`));
    } else {
      wrap.append(apNode('div', 'wr-status is-degraded', `未生成 AI 总结（${(data && data.degradeReason) || '本地模型未启动'}）· 仅展示搜索摘要与原文摘录，不编造`));
    }
    const failures = Array.isArray(data && data.readFailures) ? data.readFailures : [];
    if (failures.length) {
      wrap.append(apNode('div', 'wr-fails', `有 ${failures.length} 个结果页面未能读取正文：${failures.slice(0, 2).map((f) => (f && f.title) || '页面').join('、')}${failures.length > 2 ? ' 等' : ''}`));
    }
    wrap.append(apNode('div', 'wr-sec', '仅读取公开网页的可见正文并在本机处理；网页正文不整页写入账本，也不会上传云端。提交表单仍需审批，点击后不会自动重试。'));
    return wrap;
  }

  function webApprovalViewOf(data, base) {
    const phase = data.phase || 'awaiting';
    const ttlMs = Number(data.ttlMs) || 0;
    const ttlText = ttlMs >= 60000 ? `${Math.round(ttlMs / 60000)} 分钟` : `${Math.max(1, Math.round(ttlMs / 1000))} 秒`;
    const note = data.statusNote || '';
    const rows = base.rows || [];
    const pageRow = rows.find((r) => r && r.label === '页面') || rows[0] || null;
    const wr = data.webResult && typeof data.webResult === 'object' ? data.webResult : null;
    if (phase === 'awaiting') {
      if (data.deciding) return { ...base, right: { text: '正在提交…' }, actions: 'busy', hint: '正在提交，请稍候' };
      return { ...base, right: { expiresAt: Number(data.expiresAt) || 0 }, actions: 'approve' };
    }
    if (phase === 'executing') {
      return {
        ...base,
        icoCls: 'ico-run',
        icoInner: 'ring',
        kicker: '已批准',
        kCls: 'k-run',
        right: { text: '执行中…' },
        state: { cls: 'is-run', spin: true, b: '已批准 · 正在打开网页并提交…', subs: [{ text: '将先做唯一性预检，再填写并点击一次提交。' }] },
        actions: 'busy',
        hint: '已提交，不可重复操作'
      };
    }
    if (phase === 'verified') {
      const subs = [];
      if (wr) {
        const by = wr.matchedBy === 'url' ? '地址' : '页面文字';
        const hit = wr.matchedText ? `「${String(wr.matchedText).slice(0, 80)}」` : '';
        subs.push({ text: `命中${by}${hit} · 等待 ${Number(wr.waitedMs) || 0} ms` });
        if (wr.finalUrl) subs.push({ text: String(wr.finalUrl), mono: true });
      } else {
        subs.push({ text: '成功标记已在页面出现。' });
      }
      return {
        ...base,
        icoCls: 'ico-ok',
        icoInner: '✓',
        kicker: '已完成',
        kCls: 'k-ok',
        right: { text: '已记录 · verified' },
        state: { cls: 'is-ok', mark: '✓', b: '已提交并确认成功', subs },
        rows: [pageRow].filter(Boolean),
        note: '',
        footLeft: '已核验：成功标记已在页面出现'
      };
    }
    if (phase === 'rejected') {
      return {
        ...base,
        dim: true,
        icoCls: 'ico-no',
        icoInner: '✕',
        kicker: '已拒绝',
        kCls: 'k-no',
        right: { text: '未执行' },
        state: {
          cls: 'is-no',
          mark: '✕',
          b: '已拒绝 · 未执行任何操作',
          subs: [{ text: '未打开提交页面，未填写任何内容，也未点击提交。重复回复或迟到的「批准」不会让它复活。' }]
        },
        rows: [pageRow].filter(Boolean),
        note: ''
      };
    }
    if (phase === 'expired') {
      return {
        ...base,
        dim: true,
        icoCls: 'ico-exp',
        icoInner: '–',
        kicker: '已超时',
        kCls: 'k-exp',
        right: { text: '未执行' },
        state: {
          cls: 'is-exp',
          mark: '–',
          b: '审批已超时失效 · 未执行任何操作',
          subs: [{ text: `超过 ${ttlText}未确认，本次请求自动作废；如需提交，请重新发送「提交表单」指令。` }]
        },
        rows: [pageRow].filter(Boolean),
        note: ''
      };
    }
    if (phase === 'failed') {
      return {
        ...base,
        icoCls: 'ico-bad',
        icoInner: '✕',
        kicker: '执行失败',
        kCls: 'k-bad',
        pillBad: true,
        right: { text: '已记录 · failed' },
        state: {
          cls: 'is-bad',
          mark: '✕',
          b: '执行失败 · 未提交任何内容',
          subs: [{ text: note || '页面预检或打开阶段未通过' }, { text: '点击提交前已停止，未产生任何外部副作用。' }]
        },
        rows: [pageRow].filter(Boolean),
        note: '',
        footLeft: '失败原因来自浏览器预检或页面打开阶段'
      };
    }
    if (phase === 'ambiguous') {
      return {
        ...base,
        icoCls: 'ico-warn',
        icoInner: '?',
        kicker: '结果待核对',
        kCls: 'k-warn',
        right: { text: '不自动重试' },
        state: {
          cls: 'is-warn',
          mark: '?',
          b: '请求已发出，但没有收到结果',
          subs: [{ text: '已点击提交但结果未知（响应超时或进程中断）。为避免重复提交，不会自动重试；请点「对账」核对（需提供对账页），仍无法确认时可「交人工」处理。' }]
        },
        rows: [pageRow].filter(Boolean),
        note: '',
        actions: 'resolve',
        hint: '只读对账 · 不会重新提交',
        footLeft: '状态保留在编排账本，等待对账或交人工'
      };
    }
    let bText = '需要你人工处理';
    let subText = note || '自动化已停止，请人工确认后再决定是否重新发送。';
    const reason = data.reason || '';
    if (phase === 'resume-required' || reason === 'resume-required') {
      bText = '已批准但上次未执行，已停止自动化';
      subText = '为避免重复操作，批准不会跨重启自动执行；如需提交，请重新发送「提交表单」指令。';
    } else if (reason === 'VERIFY_FAILED') {
      bText = '结果校验未通过，已停止自动化';
      subText = (note ? `${note}；` : '') + '已点击提交但未看到成功标记，可能已提交，不会自动重试；请人工确认后再决定是否重新发送。';
    } else if (reason === 'approval-stale-binding') {
      bText = '审批已失效，未执行任何操作';
      subText = note || '审批绑定的参数已变化（或账本被改写），本次审批已作废。请重新发送「提交表单」指令。';
    } else if (reason === 'approval-timeout') {
      return webApprovalViewOf({ ...data, phase: 'expired' }, base);
    }
    return {
      ...base,
      icoCls: 'ico-warn',
      icoInner: '!',
      kicker: '需人工处理',
      kCls: 'k-warn',
      right: { text: '已记录 · handoff' },
      state: { cls: 'is-warn', mark: '!', b: bText, subs: [{ text: subText }] },
      rows: [pageRow].filter(Boolean),
      note: '',
      footLeft: 'handoff 状态永不自动执行'
    };
  }

  function approvalViewOf(data) {
    const phase = data.phase || 'awaiting';
    const pv = data.preview || {};
    const rows = Array.isArray(pv.rows) ? pv.rows : [];
    const findRow = (label) => rows.find((r) => r && r.label === label) || null;
    const fileRow = findRow('文件');
    const sizeRow = findRow('大小');
    const repoRow = findRow('仓库');
    const pathRow = findRow('保存到');
    const ttlMs = Number(data.ttlMs) || 0;
    const ttlText = ttlMs >= 60000 ? `${Math.round(ttlMs / 60000)} 分钟` : `${Math.max(1, Math.round(ttlMs / 1000))} 秒`;
    const note = data.statusNote || '';
    const files = Array.isArray(data.files) ? data.files : [];
    const fileNames =
      files
        .map((f) => String((f && f.path) || '').split('/').pop())
        .filter(Boolean)
        .join('、') || (fileRow && fileRow.value) || '';
    const totalBytes = files.reduce((acc, f) => acc + (Number(f && f.size) || 0), 0);
    const sizeText = totalBytes > 0 ? fmtBytes(totalBytes) : (sizeRow && sizeRow.value) || '';
    const base = {
      dim: false,
      icoCls: 'ico-wait',
      icoInner: 'diamond',
      kicker: '需要你确认',
      kCls: 'k-run',
      pillBad: !!data.danger,
      right: null,
      state: null,
      rows,
      note: pv.note || '',
      actions: null,
      hint: pv.hint || '',
      footLeft: '审批与执行结果会记录在编排账本'
    };
    if (data.tool === 'browser-submit') return webApprovalViewOf(data, base);
    if (phase === 'awaiting') {
      if (data.deciding) {
        return { ...base, right: { text: '正在提交…' }, actions: 'busy', hint: '正在提交，请稍候' };
      }
      return { ...base, right: { expiresAt: Number(data.expiresAt) || 0 }, actions: 'approve' };
    }
    if (phase === 'executing') {
      return {
        ...base,
        icoCls: 'ico-run',
        icoInner: 'ring',
        kicker: '已批准',
        kCls: 'k-run',
        right: { text: '执行中…' },
        state: { cls: 'is-run', spin: true, b: '已批准 · 正在开始下载…', subs: [{ text: '正在创建下载任务，通常只需一两秒' }] },
        actions: 'busy',
        hint: '已提交，不可重复操作'
      };
    }
    if (phase === 'verified') {
      const subs = [];
      const taskLine = [data.taskId ? `任务 ${data.taskId}` : '', fileNames, sizeText].filter(Boolean).join(' · ');
      if (taskLine) subs.push({ text: taskLine, mono: true });
      subs.push({ text: '进度可在右下角下载面板查看，支持暂停与继续。' });
      return {
        ...base,
        icoCls: 'ico-ok',
        icoInner: '✓',
        kicker: '已完成',
        kCls: 'k-ok',
        right: { text: '已记录 · verified' },
        state: { cls: 'is-ok', mark: '✓', b: '已批准并开始下载', subs },
        rows: [repoRow, pathRow].filter(Boolean),
        note: '',
        footLeft: '已核验：下载任务已创建并出现在任务列表'
      };
    }
    if (phase === 'rejected') {
      return {
        ...base,
        dim: true,
        icoCls: 'ico-no',
        icoInner: '✕',
        kicker: '已拒绝',
        kCls: 'k-no',
        right: { text: '未执行' },
        state: {
          cls: 'is-no',
          mark: '✕',
          b: '已拒绝 · 未执行任何操作',
          subs: [{ text: '未写入磁盘，也未创建下载任务。重复回复或迟到的「批准」不会让它复活。' }]
        },
        rows: [repoRow, fileRow].filter(Boolean),
        note: ''
      };
    }
    if (phase === 'expired') {
      return {
        ...base,
        dim: true,
        icoCls: 'ico-exp',
        icoInner: '–',
        kicker: '已超时',
        kCls: 'k-exp',
        right: { text: '未执行' },
        state: {
          cls: 'is-exp',
          mark: '–',
          b: '审批已超时失效 · 未执行任何操作',
          subs: [{ text: `超过 ${ttlText}未确认，本次请求自动作废；如需下载，请重新发起一次。` }]
        },
        rows: [repoRow, fileRow].filter(Boolean),
        note: ''
      };
    }
    if (phase === 'failed') {
      return {
        ...base,
        icoCls: 'ico-bad',
        icoInner: '✕',
        kicker: '执行失败',
        kCls: 'k-bad',
        pillBad: true,
        right: { text: '已记录 · failed' },
        state: {
          cls: 'is-bad',
          mark: '✕',
          b: '执行失败 · 未开始下载',
          subs: [{ text: note || '本机下载服务未能创建下载任务' }, { text: '未产生任何写入。清理磁盘或稍后重新发起。' }]
        },
        rows: [repoRow, pathRow].filter(Boolean),
        note: '',
        footLeft: '失败原因来自本机下载服务'
      };
    }
    if (phase === 'ambiguous') {
      return {
        ...base,
        icoCls: 'ico-warn',
        icoInner: '?',
        kicker: '结果待核对',
        kCls: 'k-warn',
        right: { text: '不自动重试' },
        state: {
          cls: 'is-warn',
          mark: '?',
          b: '请求已发出，但没有收到结果',
          subs: [{ text: '可能是响应超时或进程中断。为避免重复下载，不会自动重试；请点「对账」核对本机任务列表与磁盘，仍无法确认时可「交人工」处理。' }]
        },
        rows: [repoRow, fileRow].filter(Boolean),
        note: '',
        actions: 'resolve',
        hint: '只读对账 · 不会重新执行',
        footLeft: '状态保留在编排账本，等待对账或交人工'
      };
    }
    // handoff / resume-required / 其他未知终态
    let bText = '需要你人工处理';
    let subText = note || '自动化已停止，请人工确认后再决定是否重新发起。';
    const reason = data.reason || '';
    if (phase === 'resume-required' || reason === 'resume-required') {
      bText = '已批准但上次未执行，已停止自动化';
      subText = '为避免重复操作，批准不会跨重启自动执行；如需下载，请重新发起一次。';
    } else if (reason === 'VERIFY_FAILED') {
      bText = '结果校验未通过，已停止自动化';
      subText = '下载任务可能已创建，但未在任务列表或磁盘中找到对应结果，请人工确认后再决定是否重新发起。';
    } else if (reason === 'approval-stale-binding') {
      bText = '审批已失效，未执行任何操作';
      subText = note || '审批绑定的参数已变化（或账本被改写），本次审批已作废。请重新发起。';
    } else if (reason === 'approval-timeout') {
      return approvalViewOf({ ...data, phase: 'expired' });
    }
    return {
      ...base,
      icoCls: 'ico-warn',
      icoInner: '!',
      kicker: '需人工处理',
      kCls: 'k-warn',
      right: { text: '已记录 · handoff' },
      state: { cls: 'is-warn', mark: '!', b: bText, subs: [{ text: subText }] },
      rows: [repoRow, fileRow].filter(Boolean),
      note: '',
      footLeft: 'handoff 状态永不自动执行'
    };
  }

  function buildApprovalCardEl(box, msg, data) {
    const phase = data.phase || 'awaiting';
    const view = approvalViewOf(data);
    box.classList.toggle('is-dim', !!view.dim);
    box.dataset.apPhase = phase;
    box.dataset.op = data.operationId || '';
    box.dataset.apr = data.approvalId || '';
    const pv = data.preview || {};
    const toolLabel = data.toolLabel || pv.toolLabel || '写操作';

    const head = apNode('div', 'ap-head');
    const ico = apNode('span', `ap-ico ${view.icoCls}`);
    if (view.icoInner === 'diamond' || view.icoInner === 'ring') ico.append(apNode('i', view.icoInner));
    else ico.textContent = view.icoInner;
    head.append(ico, apNode('span', `ap-kicker ${view.kCls}`, view.kicker), apNode('span', `ap-pill${view.pillBad ? ' pill-bad' : ''}`, `写入操作 · ${toolLabel}`));
    if (view.right && view.right.expiresAt) {
      const timer = apNode('span', 'ap-timer');
      timer.append(document.createTextNode('剩余'));
      const b = apNode('b', 'mono', apFmtCountdown(view.right.expiresAt - Date.now()));
      b.dataset.apExpires = String(view.right.expiresAt);
      timer.append(b);
      head.append(timer);
    } else if (view.right && view.right.text) {
      head.append(apNode('span', 'ap-right', view.right.text));
    }
    box.append(head);

    box.append(apNode('div', 'ap-title', data.title || pv.title || '写操作需要你的确认'));

    if (view.state) {
      const st = apNode('div', `ap-state ${view.state.cls}`);
      if (view.state.spin) st.append(apNode('span', 'st-spin'));
      else st.append(apNode('span', 'st-mark', view.state.mark || ''));
      const body = apNode('div', 'st-body');
      body.append(apNode('b', '', view.state.b || ''));
      for (const s of view.state.subs || []) {
        if (!s || !s.text) continue;
        body.append(apNode('span', `st-sub${s.mono ? ' mono' : ''}`, s.text));
      }
      st.append(body);
      box.append(st);
    }

    if (view.rows && view.rows.length) {
      const dl = apNode('dl', 'ap-rows');
      for (const r of view.rows) {
        if (!r) continue;
        const row = apNode('div', 'ap-row');
        row.append(apNode('dt', '', r.label || ''));
        const dd = apNode('dd', r.path ? 'mono path' : '');
        if (r.path) {
          dd.textContent = String(r.value || '');
        } else {
          if (r.mono) dd.append(apNode('span', 'mono', r.value));
          else dd.append(document.createTextNode(String(r.value || '')));
          if (r.sub) dd.append(apNode('span', 'ap-sub', r.sub));
        }
        row.append(dd);
        dl.append(row);
      }
      box.append(dl);
    }

    if (view.note) box.append(apNode('div', 'ap-note', view.note));

    if (view.actions === 'resolve') {
      // P1-A：ambiguous 卡片提供「对账 / 交人工」；handoff 卡片没有此分支（只读）
      const bar = apNode('div', 'ap-actions');
      const recBtn = apNode('button', 'ap-btn ap-primary', '对账');
      recBtn.type = 'button';
      recBtn.dataset.apResolve = 'reconcile';
      recBtn.dataset.op = data.operationId || '';
      const handBtn = apNode('button', 'ap-btn ap-ghost', '交人工');
      handBtn.type = 'button';
      handBtn.dataset.apResolve = 'handoff';
      handBtn.dataset.op = data.operationId || '';
      if (approvalResolving.has(data.operationId || '')) {
        recBtn.disabled = true;
        handBtn.disabled = true;
      }
      bar.append(recBtn, handBtn);
      if (view.hint) bar.append(apNode('span', 'ap-hint', view.hint));
      box.append(bar);
    }

    if (view.actions === 'approve' || view.actions === 'busy') {
      const bar = apNode('div', 'ap-actions');
      const okBtn = apNode('button', view.actions === 'busy' ? 'ap-btn is-busy' : 'ap-btn ap-primary', pv.approveLabel || '批准');
      okBtn.type = 'button';
      const noBtn = apNode('button', view.actions === 'busy' ? 'ap-btn is-busy' : 'ap-btn ap-ghost', '拒绝');
      noBtn.type = 'button';
      if (view.actions === 'busy') {
        okBtn.disabled = true;
        noBtn.disabled = true;
      } else {
        okBtn.dataset.apAct = 'approve';
        okBtn.dataset.op = data.operationId || '';
        okBtn.dataset.apr = data.approvalId || '';
        noBtn.dataset.apAct = 'reject';
        noBtn.dataset.op = data.operationId || '';
        noBtn.dataset.apr = data.approvalId || '';
      }
      bar.append(okBtn, noBtn);
      if (view.hint) bar.append(apNode('span', 'ap-hint', view.hint));
      box.append(bar);
    }

    const foot = apNode('div', 'ap-foot');
    foot.append(apNode('span', '', view.footLeft || '审批与执行结果会记录在编排账本'));
    foot.append(apNode('span', 'mono', `${data.operationId || ''}${data.tool ? ' · ' + data.tool : ''}`));
    box.append(foot);

    // 挂载对账：未决 / 执行中的卡在挂载时向主进程取一次权威投影（超时、跨重启、事件丢失都能自愈）
    if ((phase === 'awaiting' && !data.deciding) || phase === 'executing') {
      const opId = data.operationId || '';
      const key = `${opId}:${data.approvalId || ''}`;
      if (opId && !approvalReconciled.has(key)) {
        approvalReconciled.add(key);
        setTimeout(() => reconcileApprovalCard(opId), 30);
      }
    }
  }

  function buildToolResponseEl(msg, conv, idx) {
    const wrap = document.createElement('div');
    wrap.className = 'tool-response';
    const box = document.createElement('div');
    box.className = 'tool-card';
    wrap.append(box);

    if (msg.toolPending) {
      box.classList.add('is-pending');
      box.innerHTML = `<div class="tc-pending"><span class="typing"><i></i><i></i><i></i></span><div><b>正在执行本机工具…</b><p>模型医生读取模型文件头 / 模型猎手连接 Hugging Face / 网页助手联网搜索或读取网页正文（提交表单须先审批）。全程不需要对话模型在线。</p></div></div>`;
      return wrap;
    }

    const data = msg.toolData || {};
    if (data.kind === 'approval') {
      // 审批卡：卡片本身即结果（含状态谱/倒计时/决定按钮），不渲染摘要行与「纯文字版」折叠区
      buildApprovalCardEl(box, msg, data);
      return wrap;
    }
    if (msg.toolSummary) {
      const sum = document.createElement('div');
      sum.className = 'tc-summary';
      sum.textContent = msg.toolSummary;
      box.append(sum);
    }

    if (data.kind === 'ps-questions') {
      box.append(buildPsQuestionsCard(msg, data, idx));
    } else if (data.kind === 'ps-result') {
      box.append(buildPsResultCard(msg, data, idx));
    } else if (data.kind === 'diagnosis' && data.report) {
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
    } else if (data.kind === 'browser-page') {
      box.append(buildBrowserPageEl(data));
      if (data.webAnswer) box.append(buildWebCardEl(data.webAnswer));
    } else if (data.kind === 'web-research' || data.kind === 'web-answer') {
      box.append(buildWebCardEl(data));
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

    if (data.kind && data.kind !== 'tool-error' && !String(data.kind).startsWith('ps-')) {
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
    const keys = ['service', 'inference', 'general', 'network', 'media', 'logs', 'engine', 'about'];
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
    if (els.settingsDrawer) els.settingsDrawer.dataset.section = next;
    renderSettingsNotes();
    if (next === 'logs' && els.logView) {
      requestAnimationFrame(() => {
        els.logView.scrollTop = els.logView.scrollHeight;
      });
    }
    if (next === 'engine') refreshEngineStatus();
    if (next === 'media') syncMediaSettingsUI();
  }

  function renderSettingsNotes() {
    if (!els.noteNetSource) return;
    const val = (id, fallback) => {
      const node = $(id);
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
    if (document.body.dataset.drawer === 'open' && currentView === 'settings') {
      if (scrollToLogs) setSettingsSection('logs');
      return;
    }
    lastFocusBeforeDrawer = document.activeElement;
    closeModelMenu();
    closeAgentMenu();
    const target = scrollToLogs ? 'logs' : setSection || 'service';
    document.body.dataset.drawer = 'open';
    if (els.settingsDrawer) {
      els.settingsDrawer.classList.add('is-open');
      els.settingsDrawer.setAttribute('aria-hidden', 'false');
    }
    setSection = target;
    switchView('settings');
    if (scrollToLogs) setTimeout(scrollLogsIntoView, 120);
  }

  function closeSettings() {
    if (currentView === 'settings') {
      switchView('chat');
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
  let themeMode = 'light';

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

  function applyInfo(next) {
    if (!next) return;
    info = next;
    const s = info.settings;
    applyTheme(s && s.theme);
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

    // 网络与下载设置（避免覆盖正在编辑的字段）
    if (els.selectHfRoute && document.activeElement !== els.selectHfRoute) els.selectHfRoute.value = s.hfRoute || 'auto';
    if (els.inputHfMirror && document.activeElement !== els.inputHfMirror) els.inputHfMirror.value = s.hfCustomMirror || '';
    if (els.inputHfProxy && document.activeElement !== els.inputHfProxy) els.inputHfProxy.value = s.netProxy || s.hfProxy || '';
    if (els.selectEngineSource && document.activeElement !== els.selectEngineSource) els.selectEngineSource.value = s.engineDownloadSource || 'official';
    setEngineSourceInputs(engineSourcesFromSettings(s), true);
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

    // 推理参数 / 偏好（不覆盖用户正在编辑的输入框）
    if (document.activeElement !== els.inputCtx) els.inputCtx.value = String(s.ctxSize);
    syncGpuControls(s);
    if (document.activeElement !== els.inputTemp) els.inputTemp.value = String(s.temperature);
    els.tempVal.textContent = Number(s.temperature).toFixed(2);
    const syncGlobalNum = (el, val) => {
      if (el && document.activeElement !== el) el.value = val == null ? '' : String(val);
    };
    syncGlobalNum(els.inputTopP, s.topP != null ? s.topP : 0.95);
    syncGlobalNum(els.inputTopK, s.topK != null ? s.topK : 20);
    syncGlobalNum(els.inputRepeatPenalty, s.repeatPenalty != null ? s.repeatPenalty : 1.05);
    syncGlobalNum(els.inputMaxTokens, s.maxTokens != null ? s.maxTokens : 2048);
    if (document.activeElement !== els.inputSystem) els.inputSystem.value = s.systemPrompt || '';
    els.toggleAutoStart.checked = !!s.autoStart;
    if (els.runParamsDrawer && !els.runParamsDrawer.hidden) syncRunParamsLiveFromInfo();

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
    renderThinkingControl();
    renderSettingsNotes();
    renderChatPeek();
    syncMediaSettingsUI();
  }


  // ------------------------------------------------------------------
  // 引擎更新中心（v3.7）
  // ------------------------------------------------------------------

  let engineStatus = null;
  let engineActionBusy = false; // 检查 / 升级 / 导入 / 回滚 IPC 进行中
  let engineActionKind = ''; // check | upgrade | import | rollback
  let engineProgressState = null;
  let appUpdateState = null;
  let engineImportPath = '';
  let enginePendingRollback = '';

  function fmtEngTime(ts) {
    if (!ts) return '—';
    try {
      const d = new Date(Number(ts));
      if (Number.isNaN(d.getTime())) return '—';
      const p = (n) => String(n).padStart(2, '0');
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    } catch {
      return '—';
    }
  }

  function fmtEngSize(n) {
    return fmtBytes(Number(n) || 0);
  }

  function fmtEngSpeed(bps) {
    const v = Number(bps) || 0;
    if (v <= 0) return '';
    if (v >= 1024 * 1024) return (v / (1024 * 1024)).toFixed(2) + ' MB/s';
    if (v >= 1024) return (v / 1024).toFixed(1) + ' KB/s';
    return Math.round(v) + ' B/s';
  }

  function engineIsGenerating() {
    return !!(stream || toolRunning);
  }

  function engineBlockedReason(opts) {
    const forRollback = !!(opts && opts.forRollback);
    const st = engineStatus;
    if (!forRollback && (!st || !st.local)) return '未找到 llama.exe，无法更新引擎';
    if (st && st.local && st.local.source === 'custom') return '当前使用自定义 llama.exe，无法自动更新内置引擎';
    if (service.external) return '当前接管的是外部 llama 服务，无法自动更新';
    if (service.status === 'starting' || service.status === 'stopping') return '模型服务正在启动或停止中，请稍候再试';
    return '';
  }

  function renderEngineView() {
    if (!els.engineCurrentTag) return;
    const st = engineStatus;
    const local = st && st.local;
    const busy = !!(st && st.busy) || engineActionBusy;
    const prog = engineProgressState || (busy && st && st.progress) || null;

    // 下载源 / 代理摘要（v3.8 单源 → v3.9 多源）
    if (els.engineNetSummary) {
      const s = (info && info.settings) || {};
      const sources = engineSourcesFromSettings(s);
      const customOn = s.engineDownloadSource === 'custom' && sources.length > 0;
      const srcText = customOn
        ? sources.length > 1
          ? `自定义加速源 ×${sources.length}（依次回退，失败回退官方）`
          : '自定义加速源（失败回退官方）'
        : 'GitHub 官方直连';
      const proxyOn = !!String(s.netProxy || s.hfProxy || '').trim();
      els.engineNetSummary.textContent = '下载源：' + srcText + ' · 代理：' + (proxyOn ? '已配置' : '直连');
      els.engineNetSummary.title = customOn ? ('自定义加速源顺序：' + sources.join(' → ')) : '官方直连（可在「网络与下载」中配置加速源或代理）';
    }

    // 当前引擎卡
    if (local) {
      els.engineCurrentTag.textContent = local.tag || '未知';
      els.engineCurrentTag.title = local.version || '';
      const custom = local.source === 'custom';
      els.engineSourceChip.textContent = custom ? '自定义' : '内置';
      els.engineSourceChip.className = 'chip ' + (custom ? 'is-warn' : 'is-ok');
      const parts = [];
      if (local.version) parts.push(local.version);
      parts.push((local.files || 0) + ' 个文件 · ' + fmtEngSize(local.sizeBytes));
      els.engineCurrentMeta.textContent = parts.join(' · ');
      els.engineDir.textContent = local.dir || '';
      els.engineDir.title = local.dir || '';
      if (custom) {
        els.engineCustomTip.hidden = false;
        els.engineCustomTip.textContent = '当前使用自定义 llama.exe。引擎更新中心只管理内置引擎；如需自动升级，请在「服务与目录」切回内置引擎。';
      } else {
        els.engineCustomTip.hidden = true;
        els.engineCustomTip.textContent = '';
      }
    } else {
      els.engineCurrentTag.textContent = '未找到';
      els.engineCurrentTag.title = '';
      els.engineCurrentMeta.textContent = '未找到 llama.exe，请先在「服务与目录」中指定引擎路径。';
      els.engineDir.textContent = '';
      els.engineDir.title = '';
      els.engineSourceChip.textContent = '缺失';
      els.engineSourceChip.className = 'chip is-bad';
      els.engineCustomTip.hidden = true;
    }

    // 上次检查
    const lc = st && st.lastCheck;
    if (lc && lc.checkedAt) {
      const tail = lc.latest && lc.latest.tag ? lc.latest.tag + '（' + fmtEngTime(lc.checkedAt) + '）' : fmtEngTime(lc.checkedAt);
      els.engineLastCheck.textContent = '上次检查：' + tail;
    } else {
      els.engineLastCheck.textContent = '上次检查：尚未检查';
    }
    if (!busy && st && st.lastCheckError) {
      els.engineCheckHint.textContent = '上次检查失败';
      els.engineCheckHint.classList.add('is-bad');
      els.engineCheckHint.title = st.lastCheckError;
    } else {
      els.engineCheckHint.textContent = '';
      els.engineCheckHint.classList.remove('is-bad');
      els.engineCheckHint.title = '';
    }

    // 更新卡 / 已是最新卡
    const hasUpdate = !!(st && st.hasUpdate && lc && lc.latest);
    const upToDate = !!(st && st.upToDate && lc && lc.latest);
    els.engineUpdateCard.hidden = !hasUpdate;
    els.engineUpToDateCard.hidden = !(upToDate && !hasUpdate);
    if (hasUpdate) {
      const latest = lc.latest;
      els.engineLatestTag.textContent = latest.tag || '—';
      els.engineBehindChip.hidden = !(st.behind > 0);
      els.engineBehindChip.textContent = st.behind > 0 ? '落后 ' + st.behind + ' 个构建' : '';
      const metaParts = [];
      if (latest.size) metaParts.push(fmtEngSize(latest.size));
      if (latest.publishedAt) {
        const pt = Date.parse(latest.publishedAt);
        if (pt) metaParts.push('发布于 ' + fmtEngTime(pt).slice(0, 10));
      }
      if (latest.digest) metaParts.push('SHA256 ' + String(latest.digest).slice(0, 12) + '…');
      els.engineLatestMeta.textContent = metaParts.join(' · ');
      const notes = String(latest.notes || '')
        .replace(/<(br|\/p|\/li|\/div|\/details|\/summary|\/h[1-6])[^>]*>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
        .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
      els.engineNotesWrap.hidden = !notes;
      els.engineNotes.textContent = notes;
    } else if (upToDate) {
      els.engineUpToDateTitle.textContent = '已是最新版本（' + (lc.latest.tag || '') + '）';
      els.engineUpToDateMeta.textContent = (lc.latest.size ? fmtEngSize(lc.latest.size) + ' · ' : '') + '检查于 ' + fmtEngTime(lc.checkedAt);
    }

    // 进度区（检查 / 升级 / 导入 / 回滚执行中显示）
    const showProg = !!(busy && prog);
    els.engineProgressWrap.hidden = !showProg;
    if (showProg) {
      els.engineProgressLabel.textContent = prog.label || '处理中…';
      const pct = Math.max(0, Math.min(100, Number(prog.percent) || 0));
      els.engineProgressPct.textContent = pct + '%';
      els.engineProgressFill.style.width = pct + '%';
      els.engineProgressWrap.classList.toggle('is-error', prog.phase === 'failed' || prog.phase === 'rolled-back' || prog.phase === 'rollback-failed');
      const pd = [];
      if (prog.sourceLabel) pd.push(prog.sourceLabel);
      if (prog.attempt && prog.maxAttempts) pd.push('第 ' + prog.attempt + '/' + prog.maxAttempts + ' 次');
      if (prog.detail) pd.push(prog.detail);
      if (prog.speedBps) pd.push(fmtEngSpeed(prog.speedBps));
      els.engineProgressDetail.textContent = pd.join(' · ');
    }

    // 结果横幅
    const lastRes = st && st.lastResult;
    if (lastRes && lastRes.message) {
      const cls = lastRes.ok ? (lastRes.restartFailed ? 'is-warn' : 'is-ok') : lastRes.rolledBack ? 'is-warn' : 'is-bad';
      els.engineResult.hidden = false;
      els.engineResult.className = 'eng-result ' + cls;
      els.engineResult.textContent = lastRes.message;
    } else {
      els.engineResult.hidden = true;
      els.engineResult.className = 'eng-result';
      els.engineResult.textContent = '';
    }

    // 按钮状态
    const blockedReason = engineBlockedReason();
    const generating = engineIsGenerating();
    const latestTag = lc && lc.latest && lc.latest.tag ? lc.latest.tag : '';
    els.btnEngineCheck.disabled = busy;
    els.btnEngineCheck.textContent = busy && engineActionKind === 'check' ? '检查中…' : '检查更新';
    els.btnEngineUpgrade.disabled = busy || !!blockedReason || generating || !hasUpdate;
    els.btnEngineUpgrade.title = blockedReason || (generating ? '正在生成回复，请先停止生成再升级引擎' : '');
    if (hasUpdate) els.btnEngineUpgrade.textContent = busy && engineActionKind === 'upgrade' ? '升级中…' : '一键升级到 ' + latestTag;
    else els.btnEngineUpgrade.textContent = '一键升级';
    els.btnEngineImportZip.disabled = busy || !!blockedReason;
    els.btnEngineImportZip.title = blockedReason || '';
    const isDownloading = !!(busy && prog && prog.phase === 'downloading');
    const showCancelUpgrade = busy && engineActionKind === 'upgrade';
    const showCancelImport = busy && engineActionKind === 'import';
    els.btnEngineCancel.hidden = !showCancelUpgrade;
    els.btnEngineCancelImport.hidden = !showCancelImport;
    els.btnEngineCancel.disabled = !isDownloading;
    els.btnEngineCancelImport.disabled = !isDownloading;
    els.btnEngineCancel.title = isDownloading ? '取消下载（已下载部分会保留，可稍后续传）' : '当前阶段无法取消';
    els.btnEngineCancelImport.title = isDownloading ? '取消下载（已下载部分会保留，可稍后续传）' : '当前阶段无法取消';
    els.engineImportName.textContent = engineImportPath ? engineImportPath.split(/[\\/]/).pop() : '';
    let tip = '';
    if (generating) tip = '正在生成回复，请先停止生成';
    else if (blockedReason) tip = blockedReason;
    else if (showCancelUpgrade || showCancelImport) tip = '升级期间请勿关闭客户端';
    els.engineUpgradeTip.textContent = tip;
    // 备份列表
    const backups = st && Array.isArray(st.backups) ? st.backups : [];
    const maxB = (st && st.maxBackups) || 5;
    els.engineBackupCount.textContent = backups.length + ' / ' + maxB;
    if (!backups.length) {
      els.engineBackupList.innerHTML = '<div class="eng-backup-empty">暂无备份。升级引擎前会自动备份当前版本。</div>';
    } else {
      const rbBlocked = busy || generating || !!engineBlockedReason({ forRollback: true });
      els.engineBackupList.innerHTML = backups
        .map((b) => {
          const id = escapeHtmlLite(b.id || '');
          const pending = enginePendingRollback === b.id;
          const meta = fmtEngTime(b.createdAt) + (b.sizeBytes ? ' · ' + fmtEngSize(b.sizeBytes) : '');
          const actions = pending
            ? '<button class="btn btn-mini is-danger" type="button" data-eng-rb-confirm="' + id + '">确认回滚</button>' +
              '<button class="btn btn-mini" type="button" data-eng-rb-cancel="' + id + '">取消</button>'
            : '<button class="btn btn-mini" type="button" data-eng-rb="' + id + '"' + (rbBlocked ? ' disabled' : '') + '>回滚</button>';
          return (
            '<div class="eng-backup-item" data-backup-id="' + id + '">' +
            '<div class="eng-backup-info">' +
            '<span class="eng-backup-tag mono">' + escapeHtmlLite(b.tag || b.id || '未知') + '</span>' +
            '<span class="eng-backup-meta">' + escapeHtmlLite(meta) + '</span>' +
            '</div>' +
            '<div class="eng-backup-actions">' + actions + '</div>' +
            '</div>'
          );
        })
        .join('');
    }

    // 客户端更新
    const au = appUpdateState || (st && st.appUpdate) || null;
    if (au && au.latestVersion) {
      els.btnAppUpdateOpen.hidden = false;
      els.btnAppUpdateOpen.dataset.url = au.htmlUrl || '';
      if (au.hasUpdate) {
        els.appUpdateStatus.textContent = '发现新版本 v' + au.latestVersion;
        els.btnAppUpdateOpen.textContent = '打开发布页 ↗';
        els.appUpdateTip.textContent = '当前 v' + au.current + '，最新 v' + au.latestVersion + '；只提示不自动安装，点「打开发布页」查看更新说明与安装包。';
      } else {
        els.appUpdateStatus.textContent = '已是最新（v' + au.current + '）';
        els.btnAppUpdateOpen.textContent = '查看发布页 ↗';
        els.appUpdateTip.textContent = '检查于 ' + fmtEngTime(au.checkedAt);
      }
    } else if (au && au.message) {
      els.appUpdateStatus.textContent = au.message;
      els.btnAppUpdateOpen.hidden = true;
      els.appUpdateTip.textContent = '只查询 GitHub 上的最新正式 Release，不会自动下载或安装。';
    } else {
      els.appUpdateStatus.textContent = '未检查';
      els.btnAppUpdateOpen.hidden = true;
      els.appUpdateTip.textContent = '只查询 GitHub 上的最新正式 Release，不会自动下载或安装。';
    }
    els.btnAppUpdateCheck.disabled = busy;
    els.btnAppUpdateCheck.textContent = busy && engineActionKind === 'app-check' ? '检查中…' : '检查客户端更新';

    // 导航圆点 / 关于行
    const dot = !!(st && st.hasUpdate) || !!(au && au.hasUpdate);
    if (els.engineNavDot) els.engineNavDot.hidden = !dot;
    if (els.aboutEngineUpdate) {
      if (st && st.hasUpdate && lc && lc.latest && lc.latest.tag) els.aboutEngineUpdate.textContent = '可更新到 ' + lc.latest.tag;
      else if (st && st.upToDate && lc && lc.latest && lc.latest.tag) els.aboutEngineUpdate.textContent = '已是最新（' + lc.latest.tag + '）';
      else els.aboutEngineUpdate.textContent = '未检查';
    }
  }

  async function refreshEngineStatus() {
    if (!api.engine || typeof api.engine.status !== 'function') return null;
    try {
      const st = await api.engine.status();
      if (st) {
        engineStatus = st;
        if (!engineActionBusy) engineProgressState = null;
        renderEngineView();
      }
    } catch {
      /* 主进程不可用时静默 */
    }
    return engineStatus;
  }

  function handleEngineProgress(evt) {
    if (!evt) return;
    if (engineActionBusy || evt.phase === 'preparing') {
      engineProgressState = evt;
      renderEngineView();
    }
  }

  async function checkEngineUpdate(force = true) {
    if (engineActionBusy) return null;
    engineActionBusy = true;
    engineActionKind = 'check';
    engineProgressState = { phase: 'checking', label: '正在检查引擎更新…', percent: 0 };
    if (engineStatus) engineStatus = Object.assign({}, engineStatus, { lastResult: null, lastCheckError: '' });
    renderEngineView();
    let res = null;
    try {
      res = await api.engine.check({ force: !!force });
    } catch (err) {
      res = { ok: false, message: (err && err.message) || '检查更新失败' };
    } finally {
      engineActionBusy = false;
      engineActionKind = '';
      engineProgressState = null;
    }
    await refreshEngineStatus();
    if (res && res.ok) {
      if (res.hasUpdate && res.latest) toast('发现新引擎版本 ' + res.latest.tag);
      else toast('引擎已是最新版本');
    } else {
      const msg = (res && res.message) || '检查更新失败';
      if (engineStatus) {
        engineStatus = Object.assign({}, engineStatus, { lastResult: { ok: false, message: msg } });
        renderEngineView();
      }
      toast(msg, true);
    }
    return res;
  }

  async function startEngineUpgrade() {
    if (engineActionBusy) return null;
    if (engineIsGenerating()) {
      toast('正在生成回复，请先停止生成再升级引擎', true);
      return null;
    }
    const blocked = engineBlockedReason();
    if (blocked) {
      toast(blocked, true);
      return null;
    }
    const st = engineStatus;
    const latest = st && st.lastCheck && st.lastCheck.latest;
    if (!latest || !latest.tag) {
      toast('请先检查更新', true);
      return null;
    }
    if (!st.hasUpdate) {
      toast('当前引擎已是最新版本');
      return null;
    }
    engineActionBusy = true;
    engineActionKind = 'upgrade';
    engineProgressState = { phase: 'preparing', label: '准备升级…', percent: 0 };
    if (engineStatus) engineStatus = Object.assign({}, engineStatus, { lastResult: null });
    renderEngineView();
    let res = null;
    try {
      res = await api.engine.upgrade({ tag: latest.tag });
    } catch (err) {
      res = { ok: false, message: (err && err.message) || '升级失败' };
    } finally {
      engineActionBusy = false;
      engineActionKind = '';
      engineProgressState = null;
    }
    await refreshEngineStatus();
    try {
      const snap = await api.info();
      if (snap) applyInfo(snap);
    } catch {
      /* 忽略 */
    }
    if (res && res.ok) toast(res.message || '引擎升级完成');
    else toast((res && res.message) || '引擎升级失败', true);
    return res;
  }

  async function cancelEngineAction() {
    try {
      const r = await api.engine.cancel();
      if (r && r.message) toast(r.message, !r.ok);
      if (r && r.ok && els.engineProgressLabel) els.engineProgressLabel.textContent = '正在取消下载…';
    } catch (err) {
      toast((err && err.message) || '取消失败', true);
    }
  }

  async function runEngineImport(zipPath) {
    if (engineActionBusy) return null;
    if (engineIsGenerating()) {
      toast('正在生成回复，请先停止生成再导入引擎', true);
      return null;
    }
    const blocked = engineBlockedReason();
    if (blocked) {
      toast(blocked, true);
      return null;
    }
    engineActionBusy = true;
    engineActionKind = 'import';
    engineProgressState = { phase: 'preparing', label: '准备导入升级包…', percent: 0 };
    if (engineStatus) engineStatus = Object.assign({}, engineStatus, { lastResult: null });
    renderEngineView();
    let res = null;
    try {
      res = await api.engine.importZip({ path: zipPath });
    } catch (err) {
      res = { ok: false, message: (err && err.message) || '导入失败' };
    } finally {
      engineActionBusy = false;
      engineActionKind = '';
      engineProgressState = null;
    }
    await refreshEngineStatus();
    try {
      const snap = await api.info();
      if (snap) applyInfo(snap);
    } catch {
      /* 忽略 */
    }
    if (res && res.ok) toast(res.message || '引擎导入完成');
    else toast((res && res.message) || '引擎导入失败', true);
    return res;
  }

  async function importEngineZipFile() {
    if (engineActionBusy) return null;
    if (engineIsGenerating()) {
      toast('正在生成回复，请先停止生成再导入引擎', true);
      return null;
    }
    const blocked = engineBlockedReason();
    if (blocked) {
      toast(blocked, true);
      return null;
    }
    let picked = null;
    try {
      picked = await api.engine.pickZip();
    } catch (err) {
      toast('无法打开文件选择器', true);
      return null;
    }
    if (!picked) return null;
    engineImportPath = picked;
    renderEngineView();
    return runEngineImport(picked);
  }

  async function doEngineRollback(backupId) {
    if (engineActionBusy) return null;
    if (engineIsGenerating()) {
      toast('正在生成回复，请先停止生成再回滚引擎', true);
      return null;
    }
    const blocked = engineBlockedReason({ forRollback: true });
    if (blocked) {
      toast(blocked, true);
      return null;
    }
    engineActionBusy = true;
    engineActionKind = 'rollback';
    engineProgressState = { phase: 'rollback-stopping', label: '正在准备回滚…', percent: 0 };
    if (engineStatus) engineStatus = Object.assign({}, engineStatus, { lastResult: null });
    renderEngineView();
    let res = null;
    try {
      res = await api.engine.rollback(backupId);
    } catch (err) {
      res = { ok: false, message: (err && err.message) || '回滚失败' };
    } finally {
      engineActionBusy = false;
      engineActionKind = '';
      engineProgressState = null;
    }
    await refreshEngineStatus();
    try {
      const snap = await api.info();
      if (snap) applyInfo(snap);
    } catch {
      /* 忽略 */
    }
    if (res && res.ok) toast(res.message || '已回滚', !!res.restartFailed);
    else toast((res && res.message) || '回滚失败', true);
    return res;
  }

  async function checkAppUpdateAction() {
    if (engineActionBusy) return null;
    engineActionBusy = true;
    engineActionKind = 'app-check';
    renderEngineView();
    let res = null;
    try {
      res = await api.engine.checkAppUpdate();
    } catch (err) {
      res = { ok: false, message: (err && err.message) || '检查客户端更新失败' };
    } finally {
      engineActionBusy = false;
      engineActionKind = '';
    }
    if (res && res.ok) {
      appUpdateState = res;
      if (engineStatus) engineStatus = Object.assign({}, engineStatus, { appUpdate: res });
    }
    renderEngineView();
    if (res && res.ok) {
      if (res.hasUpdate) toast('客户端有新版本 v' + res.latestVersion);
      else if (res.message) toast(res.message);
      else toast('客户端已是最新版本');
    } else {
      toast((res && res.message) || '检查客户端更新失败', true);
    }
    return res;
  }

  function bindEngineEvents() {
    if (!els.btnEngineCheck) return;
    els.btnEngineCheck.addEventListener('click', () => checkEngineUpdate(true));
    if (els.btnEngineGoNet) {
      els.btnEngineGoNet.addEventListener('click', () => {
        openSettings(false);
        setSettingsSection('network');
      });
    }
    els.btnEngineUpgrade.addEventListener('click', () => startEngineUpgrade());
    els.btnEngineCancel.addEventListener('click', () => cancelEngineAction());
    els.btnEngineCancelImport.addEventListener('click', () => cancelEngineAction());
    els.btnEngineImportZip.addEventListener('click', () => importEngineZipFile());
    els.btnEngineOpenDir.addEventListener('click', () => api.engine.openDir());
    els.btnEngineOpenBackups.addEventListener('click', () => api.engine.openBackupsDir());
    els.btnAppUpdateCheck.addEventListener('click', () => checkAppUpdateAction());
    els.btnAppUpdateOpen.addEventListener('click', () => {
      const url = els.btnAppUpdateOpen.dataset.url || '';
      if (url) api.openExternal(url);
    });
    if (els.btnAboutEngineUpdate) {
      els.btnAboutEngineUpdate.addEventListener('click', () => {
        setSettingsSection('engine');
        refreshEngineStatus();
      });
    }
    els.engineBackupList.addEventListener('click', async (e) => {
      if (engineActionBusy) return;
      const confirmBtn = e.target.closest('[data-eng-rb-confirm]');
      const cancelBtn = e.target.closest('[data-eng-rb-cancel]');
      const rbBtn = e.target.closest('[data-eng-rb]');
      if (cancelBtn) {
        enginePendingRollback = '';
        renderEngineView();
        return;
      }
      if (rbBtn) {
        enginePendingRollback = rbBtn.dataset.engRb || '';
        renderEngineView();
        return;
      }
      if (confirmBtn) {
        const id = confirmBtn.dataset.engRbConfirm || '';
        enginePendingRollback = '';
        if (id) await doEngineRollback(id);
      }
    });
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
    if (r && r.ok) {
      ctxLimitSeq += 1;
      ctxLimitInfo = null;
      if (service.status === 'running') refreshContextLimit(true);
      else renderContextMeter();
    }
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
    els.winClose.addEventListener('click', async () => {
      try {
        const r = await api.win.close();
        if (r && r.blocked) toast(r.message || '正在更新引擎，请稍候再关闭', true);
      } catch {
        /* 窗口已关闭 */
      }
    });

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

    // 设置页（白瓷书桌）：原抽屉改为页面内视图，关闭按钮返回对话
    bindEngineEvents();
    els.btnCloseDrawer.addEventListener('click', closeSettings);
    els.drawerScrim.addEventListener('click', closeSettings);

    // 全局搜索（Ctrl K）
    if (els.globalSearchBtn) els.globalSearchBtn.addEventListener('click', openSearchPalette);
    if (els.searchScrim) els.searchScrim.addEventListener('click', closeSearchPalette);
    if (els.searchPaletteInput) {
      els.searchPaletteInput.addEventListener('input', () => renderSearchPalette(els.searchPaletteInput.value));
      els.searchPaletteInput.addEventListener('keydown', onSearchPaletteKeydown);
    }
    if (els.searchPaletteResults) {
      els.searchPaletteResults.addEventListener('click', (e) => {
        const item = e.target.closest('.b-sp-item[data-kind]');
        if (item) activateSearchResult(item.dataset.kind, item.dataset.id);
      });
    }
    if (els.modelFilterBar) {
      els.modelFilterBar.addEventListener('click', (e) => {
        const chip = e.target.closest('[data-mfilter]');
        if (!chip) return;
        modelFilter = chip.dataset.mfilter || 'all';
        for (const b of els.modelFilterBar.querySelectorAll('[data-mfilter]')) b.classList.toggle('is-on', b === chip);
        renderModelsView();
      });
    }
    if (els.modelFilterInput) {
      els.modelFilterInput.addEventListener('input', () => {
        modelQuery = els.modelFilterInput.value || '';
        renderModelsView();
      });
    }
    if (els.statGoOnline) {
      els.statGoOnline.addEventListener('click', () => {
        switchView('models');
        setModelCenterTab('online');
      });
    }
    if (els.btnPeekModels) {
      els.btnPeekModels.addEventListener('click', () => {
        if (currentView !== 'chat') switchView('chat');
        openModelMenu();
      });
    }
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

    document.addEventListener('keydown', (e) => {
      // 中文输入法组合态（含 229 键码）：所有全局快捷键与 Escape 一律放行给输入法
      if (isImeComposing(e)) {
        if (e.key === 'Escape') e.stopPropagation();
        return;
      }
      // 焦点陷阱：模态弹窗 / 全局搜索面板 / 非模态下拉与菜单浮层打开时，Tab 只在最上层浮层内循环，不穿透到背后页面
      // （输入框编辑菜单等自行处理 Tab 的浮层已 preventDefault，这里不再二次处理）
      if (e.key === 'Tab') {
        if (!e.defaultPrevented) trapFocusInOverlay(e);
        if (e.defaultPrevented) return;
      }
      // 全局快捷键：Ctrl+B 收起侧边栏 / Ctrl+N 新对话 / Ctrl+, 设置 / Ctrl+K 搜索会话
      // 弹窗、抽屉、右键菜单等浮层打开时，快捷键让位于浮层自身，不在背后切页或新建会话。
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
        if (isOverlayBlockingShortcuts()) return;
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
        if (key === 'k') {
          e.preventDefault();
          openSearchPalette();
          return;
        }
      }
      if (e.key !== 'Escape') return;
      if (els.searchPalette && !els.searchPalette.hidden) {
        e.preventDefault();
        closeSearchPalette();
        return;
      }
      if (els.draftOptPopover && !els.draftOptPopover.hidden) {
        e.preventDefault();
        closeDraftOptPopover();
        return;
      }
      if (els.runParamsDrawer && !els.runParamsDrawer.hidden) {
        e.preventDefault();
        closeRunParams();
        return;
      }
      if (els.repoModal && !els.repoModal.hidden) {
        e.preventDefault();
        closeRepoModal();
        return;
      }
      if (els.recoveryModal && !els.recoveryModal.hidden) {
        e.preventDefault();
        closeRecoveryModal();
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
      // 思考设置是模型面板的子菜单：先关子菜单（焦点还给 ⋯ 按钮），再按一次 Esc 才关模型面板
      if (thinkingMenuOpen) {
        e.preventDefault();
        closeThinkingMenu();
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

    // 导航 tabs（白瓷书桌：设置成为第四个页面）
    for (const [tab, name] of [
      [els.navChat, 'chat'],
      [els.navModels, 'models'],
      [els.navAgents, 'agents'],
      [els.btnSettings, 'settings']
    ]) {
      if (!tab) continue;
      tab.addEventListener('click', () => {
        if (name === 'settings') openSettings();
        else switchView(name);
      });
    }

    // 侧边栏
    if (els.btnSidebarExpand) els.btnSidebarExpand.addEventListener('click', () => setSidebarCollapsed(!sidebarCollapsed));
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
      // 菜单内部点击可能触发列表/思考区重渲染，原目标节点会脱离 DOM；
      // 阻止冒泡到 document，避免「点击外部关闭」误判为外部点击而把弹层关掉。
      e.stopPropagation();
      const item = e.target.closest('.m-item');
      if (item && item.dataset.model) {
        const mid = item.dataset.model;
        const h = healthMap[mid];
        if (h && h.severity === 'error') {
          closeModelMenu();
          openDiagnosisModal(h);
          toast(`「${mid}」体检未通过，先看一下原因与替代模型`, true);
          return;
        }
        setSelectedModel(mid);
        // 面板保持打开，便于在同一弹层里继续选择思考强度；点击外部 / Esc / 再次点击按钮关闭
        // renderModelMenu() 会重建列表节点，焦点会掉回 body —— 把焦点还到刚选中的模型项
        const again = Array.from(els.modelMenu.querySelectorAll('.m-item')).find((b) => b.dataset.model === mid);
        if (again) {
          try {
            again.focus({ preventScroll: true });
          } catch {
            /* 忽略 */
          }
        }
      }
    });

    // 智能体快速切换
    els.btnAgentChip.addEventListener('click', (e) => {
      e.stopPropagation();
      if (agentMenuOpen) closeAgentMenu();
      else openAgentMenu();
    });
    els.agentMenu.addEventListener('input', (e) => {
      const input = e.target.closest('[data-agent-menu-search]');
      if (!input) return;
      agentMenuQuery = input.value || '';
      renderAgentMenu();
      const next = els.agentMenu.querySelector('[data-agent-menu-search]');
      if (next) {
        next.focus();
        try {
          next.setSelectionRange(next.value.length, next.value.length);
        } catch {}
      }
    });
    els.agentMenu.addEventListener('click', (e) => {
      const groupToggle = e.target.closest('[data-toggle-group]');
      if (groupToggle) {
        e.preventDefault();
        e.stopPropagation();
        const key = groupToggle.dataset.toggleGroup || '';
        if (!key) return;
        if (agentMenuQuery.trim()) agentMenuQuery = '';
        const expanded = getAgentMenuExpanded();
        if (expanded.has(key)) expanded.delete(key);
        else expanded.add(key);
        saveAgentMenuExpanded();
        renderAgentMenu();
        return;
      }
      const openLib = e.target.closest('[data-open-skills]');
      if (openLib) {
        closeAgentMenu();
        openSkillModal();
        return;
      }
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
      } else if (act === 'tune') {
        openRunParams({ modelId: id });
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
    if (els.btnEngineSourceTest) els.btnEngineSourceTest.addEventListener('click', () => runEngineSourceTest());

    // 仓库弹窗
    if (els.btnRepoCloseX) els.btnRepoCloseX.addEventListener('click', closeRepoModal);
    if (els.btnRepoCancel) els.btnRepoCancel.addEventListener('click', closeRepoModal);
    if (els.repoModalScrim) els.repoModalScrim.addEventListener('click', closeRepoModal);
    if (els.btnRepoDownload) els.btnRepoDownload.addEventListener('click', confirmRepoModalDownload);
    if (els.btnRepoMax) els.btnRepoMax.addEventListener('click', toggleRepoModalMaximize);
    if (els.repoModalHead) {
      els.repoModalHead.addEventListener('dblclick', (e) => {
        if (e.target && e.target.closest && e.target.closest('button, a, input, label')) return;
        e.preventDefault();
        toggleRepoModalMaximize();
      });
    }
    if (els.repoModalResize) {
      els.repoModalResize.addEventListener('pointerdown', beginRepoModalResize);
      els.repoModalResize.addEventListener('pointermove', moveRepoModalResize);
      els.repoModalResize.addEventListener('pointerup', endRepoModalResize);
      els.repoModalResize.addEventListener('pointercancel', endRepoModalResize);
      els.repoModalResize.addEventListener('keydown', onRepoModalResizeKeydown);
    }
    // 手柄转为 fixed 定位或指针离开手柄后仍可能收到 pointermove/up；window 监听作为捕获丢失时的兜底
    window.addEventListener('pointermove', moveRepoModalResize, { passive: false });
    window.addEventListener('pointerup', endRepoModalResize);
    window.addEventListener('pointercancel', endRepoModalResize);
    window.addEventListener('blur', () => { if (repoModalDrag) endRepoModalResize(); });
    window.addEventListener('resize', () => {
      if (!els.repoModal || els.repoModal.hidden || repoModalDrag) return;
      clearTimeout(repoModalClampTimer);
      repoModalClampTimer = setTimeout(() => {
        repoModalClampTimer = 0;
        clampRepoModalToViewport({ save: true });
      }, 80);
    });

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
      // v4.7.0 P0-②：审批卡「批准 / 拒绝」按钮（只带 approvalId + decision，不带任何参数）
      const apBtn = e.target.closest('[data-ap-act]');
      if (apBtn && !apBtn.disabled) {
        e.stopPropagation();
        await handleApprovalAction(apBtn.dataset.apAct, apBtn);
        return;
      }
      // v4.7.0 P1-A：会话内 ambiguous 审批卡「对账 / 交人工」按钮
      const apResolveBtn = e.target.closest('[data-ap-resolve]');
      if (apResolveBtn && !apResolveBtn.disabled) {
        e.stopPropagation();
        await handleApprovalResolveAction(apResolveBtn.dataset.apResolve, apResolveBtn);
        return;
      }
      // v4.7.0 P1-A：待处理操作面板按钮（批准 / 拒绝 / 对账 / 交人工 / 重试）
      const rvBtn = e.target.closest('[data-rv-act]');
      if (rvBtn && !rvBtn.disabled) {
        e.stopPropagation();
        await handleRecoveryAction(rvBtn.dataset.rvAct, rvBtn);
        return;
      }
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
        const chip = e.target.closest('.filter-chip, #agentFilter button[data-filter]');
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
        const tx = e.target.closest('[data-transcribe]');
        if (tx) {
          const ti = Number(tx.dataset.transcribe);
          if (Number.isInteger(ti) && ti >= 0 && ti < pendingAttachments.length) runTranscriptionForAttachment(ti);
          return;
        }
        const x = e.target.closest('[data-remove]');
        if (!x) return;
        const idx = Number(x.dataset.remove);
        if (!Number.isInteger(idx) || idx < 0 || idx >= pendingAttachments.length) return;
        pendingAttachments.splice(idx, 1);
        renderAttachments();
        updateComposer();
        scheduleContextMeterUpdate(0);
        scheduleMediaCleanup(2000);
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
        if (text.trim() || pendingAttachments.length > 0) sendMessage(text);
      }
    });
    els.btnSend.addEventListener('click', () => {
      if (stream) {
        stopGeneration();
        return;
      }
      if (toolRunning) return;
      const text = els.input.value;
      if (text.trim() || pendingAttachments.length > 0) sendMessage(text);
    });

    // 消息操作：复制代码块 / 诊断报错 / 复制整条回复 / 重新生成或重跑工具
    els.msgStream.addEventListener('click', async (e) => {
      // 视频附件：点击卡片头展开 / 收起关键帧
      const videoToggle = e.target.closest('[data-video-toggle]');
      if (videoToggle) {
        e.preventDefault();
        e.stopPropagation();
        const card = videoToggle.closest('.msg-video-card');
        if (card) {
          const open = card.classList.toggle('is-open');
          videoToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
        }
        return;
      }
      // 图片消息：点击缩略图放大，再点还原；不触发复制等其它消息动作
      const imageItem = e.target.closest('.msg-image-item');
      if (imageItem) {
        e.preventDefault();
        e.stopPropagation();
        imageItem.classList.toggle('is-previewing');
        return;
      }
      // 提示词工坊交互优先级最高：chip 局部选中 / 领域切换 / 卡片动作均不冒泡到通用复制与重新生成
      const psChip = e.target.closest('.ps-chip');
      if (psChip) {
        e.preventDefault();
        e.stopPropagation();
        const cardEl = psChip.closest('.tool-response');
        const row = psChip.closest('.msg');
        const conv = activeConv();
        const idx = row ? Number(row.dataset.idx) : -1;
        const msg = conv && conv.messages[idx];
        const data = msg && msg.toolData;
        if (data && (data.kind === 'ps-questions' || data.kind === 'ps-result')) {
          const group = psChip.closest('.ps-q-group');
          const qkey = psChip.dataset.qkey || (group && group.dataset.qkey);
          const val = psChip.dataset.val;
          if (qkey && val) {
            data.selections = data.selections || {};
            data.selections[qkey] = val;
            saveConversations();
            if (group) {
              for (const c of group.querySelectorAll('.ps-chip')) c.classList.toggle('is-active', c === psChip);
            }
          }
        }
        void cardEl;
        return;
      }
      const psDomainBtn = e.target.closest('[data-ps-domain]');
      if (psDomainBtn) {
        e.preventDefault();
        e.stopPropagation();
        const row = psDomainBtn.closest('.msg');
        const conv = activeConv();
        const idx = row ? Number(row.dataset.idx) : -1;
        const msg = conv && conv.messages[idx];
        const data = msg && msg.toolData;
        const nextDomain = psDomainBtn.dataset.psDomain;
        if (data && PromptStudio.DOMAIN_KEYS.includes(nextDomain)) {
          data.domain = nextDomain;
          data.questions = PromptStudio.buildQuestions(nextDomain, data.userInput);
          data.selections = PromptStudio.defaultSelections(data.questions);
          data.result = null;
          data.kind = 'ps-questions';
          const dLabel = (PromptStudio.DOMAINS.find((d) => d.key === nextDomain) || {}).label || nextDomain;
          msg.toolSummary = `已切换到「${dLabel}」，下面 3 个问题已按你的原始想法重新预选，可继续调整或直接生成。`;
          saveConversations();
          rerenderMessageAt(idx);
        }
        return;
      }
      const psBtn = e.target.closest('[data-ps-act]');
      if (psBtn) {
        e.preventDefault();
        e.stopPropagation();
        await handlePsAction(psBtn);
        return;
      }
      const contBtn = e.target.closest('[data-continue]');
      if (contBtn) {
        e.preventDefault();
        e.stopPropagation();
        const row = contBtn.closest('.msg');
        const conv = activeConv();
        const idx = row ? Number(row.dataset.idx) : -1;
        if (conv && Number.isInteger(idx) && conv.messages[idx]) await continueCompletion(conv, conv.messages[idx]);
        return;
      }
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

    els.msgStream.addEventListener('input', (e) => {
      const noteInput = e.target.closest('.ps-note-input');
      if (!noteInput) return;
      const row = noteInput.closest('.msg');
      const conv = activeConv();
      const idx = row ? Number(row.dataset.idx) : -1;
      const msg = conv && conv.messages[idx];
      if (msg && msg.toolData && String(msg.toolData.kind || '').startsWith('ps-')) {
        msg.toolData.note = noteInput.value;
        saveConversations();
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
        portDirty = false;
        els.inputPort.value = String((r.info && r.info.settings && r.info.settings.port) || shownPort);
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
        toast('上下文长度需为 0–1048576 的整数（0 = 跟随模型原生上下文）', true);
        return;
      }
      if (n === info.settings.ctxSize) return;
      await onUpdateSettings({ ctxSize: n });
    });
    els.selectGpu.addEventListener('change', async () => {
      const chosen = els.selectGpu.value;
      const r = await onUpdateSettings({ gpuLayers: chosen });
      if (info) syncGpuControls(r && r.ok === false ? info.settings : { ...(info.settings || {}), gpuLayers: chosen });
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

  // ==================================================================
  // v3.1.3 运行参数抽屉 · 提示词工坊 · 草稿与智能体提示词优化
  // ==================================================================

  const byIdFallback = (key, id) => els[key] || document.getElementById(id || key);
  let draftOptSourceText = '';
  let draftOptPreviewCache = '';
  let rpSaving = false;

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
    const s = (info && info.settings) || {};
    const mid = runParamsContextModelId || selectedModel || '';
    if (mid) {
      const mfi = modelFileInfo(mid);
      if (mfi && (mfi.nativeCtx || mfi.name)) {
        return { id: mid, name: mfi.name || mid, nativeCtx: Number(mfi.nativeCtx) || 0 };
      }
      return { id: mid, name: mid, nativeCtx: 0 };
    }
    const g = (localGroups || [])[0];
    const fallbackNative = Number(s.nativeCtx || (info && info.nativeCtx) || (info && info.effectiveCtxSize) || 0);
    if (g) {
      const gid = g.id || g.baseId || '';
      const mfi = modelFileInfo(gid);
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
    const cores = hardwareInfo && Number(hardwareInfo.physicalCores);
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
    const mfi = modelFileInfo(mi.id || selectedModel || '');
    const gb = (n) => (Number(n) / 1073741824).toFixed(1);
    const parts = [];
    if (mfi && Number(mfi.size) > 0) parts.push(`参考模型体积 ${gb(mfi.size)}GB`);
    const hw = hardwareInfo;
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
    if (!els.runParamsDrawer || els.runParamsDrawer.hidden || !info) return;
    const s = info.settings || {};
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
    const hwCores = hardwareInfo && Number(hardwareInfo.physicalCores);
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
    const s = (info && info.settings) || {};
    const drawerServerKeys = ['ctxSize', 'gpuLayers', 'parallelSlots', 'flashAttn', 'kvCacheType', 'loadMode', 'threads'];
    const serverChanged = drawerServerKeys.some((k) => patch[k] !== s[k]);
    return { ok: true, patch, serverChanged };
  }

  function updateRpSaveLabel() {
    const btn = els.btnRpSave;
    if (!btn) return;
    const r = readRpForm();
    const s = (info && info.settings) || {};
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
    if (!els.runParamsDrawer || !info) return;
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
      const prof = thinkingProfileForModel(mi.id);
      els.rpThinkingHint.textContent = `参考模型：${prof.note || '按模板默认'}；只影响新会话，保存后无需重启。`;
    }
    fillRpForm(info.settings || {});
    updateRpPerfNote();
    ensureHardwareLoaded().then(() => {
      updateRpPerfNote();
      updateRpThreadsTip();
    }).catch(() => {});
    setRpStatus('', false);
    els.runParamsScrim.hidden = false;
    els.runParamsDrawer.hidden = false;
    // 兜底同步主进程最新持久化设置（覆盖外部设置变更/恢复场景，已聚焦编辑的输入框不打扰）
    api.info().then((fresh) => {
      if (!fresh || !fresh.settings || !els.runParamsDrawer || els.runParamsDrawer.hidden) return;
      info = fresh;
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
      if (res.info) applyInfo(res.info);
      if (service.status === 'running') {
        ctxLimitSeq += 1;
        ctxLimitInfo = null;
        refreshContextLimit(true);
      }
      closeRunParams();
      toast(res.message || '运行参数已保存');
      if (res.info && res.info.state && res.info.state.status === 'running') {
        setTimeout(() => refreshModels(true), 1800);
      }
    } catch (err) {
      setRpStatus(`保存失败：${(err && err.message) || err}`, true);
    } finally {
      rpSaving = false;
      if (els.btnRpSave) els.btnRpSave.disabled = false;
      updateRpSaveLabel();
    }
  }

  function rerenderMessageAt(idx) {
    const conv = activeConv();
    if (!conv || !conv.messages[idx]) return;
    const row = els.msgStream.querySelector(`.msg[data-idx="${idx}"]`);
    if (!row) {
      renderMessages();
      return;
    }
    const st = els.messages.scrollTop;
    const fresh = buildMessageEl(conv.messages[idx], idx);
    row.replaceWith(fresh);
    els.messages.scrollTop = st;
  }

  function makePsBtn(act, idx, label, extraClass) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `btn btn-mini${extraClass ? ` ${extraClass}` : ''}`;
    b.dataset.psAct = act;
    b.dataset.msgIdx = String(idx);
    b.textContent = label;
    return b;
  }

  function psDomainLabel(key) {
    const d = PromptStudio.DOMAINS.find((item) => item.key === key);
    return d ? d.label : '专业提示词';
  }

  function psRunButtonLabel(domain) {
    if (domain === 'image' || domain === 'video') return '让模型润色画面描述';
    if (domain === 'joke') return '直接给我讲个笑话';
    return '让模型直接生成正文';
  }

  function buildPsQuestionsCard(msg, data, idx) {
    const wrap = document.createElement('div');
    wrap.className = 'ps-card ps-questions';

    const domainBar = document.createElement('div');
    domainBar.className = 'ps-domain-bar';
    for (const d of PromptStudio.DOMAINS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ps-domain-btn' + (d.key === data.domain ? ' is-active' : '');
      b.dataset.psDomain = d.key;
      b.textContent = d.label;
      b.title = d.hint || d.label;
      domainBar.append(b);
    }
    wrap.append(domainBar);

    const ideaBox = document.createElement('div');
    ideaBox.className = 'ps-idea-box';
    const ideaTag = document.createElement('span');
    ideaTag.className = 'ps-idea-tag';
    ideaTag.textContent = '你的想法';
    const ideaText = document.createElement('p');
    ideaText.className = 'ps-idea-text';
    ideaText.textContent = data.userInput || '';
    ideaBox.append(ideaTag, ideaText);
    wrap.append(ideaBox);

    const qs = Array.isArray(data.questions) && data.questions.length ? data.questions : PromptStudio.buildQuestions(data.domain, data.userInput);
    const sels = data.selections || {};
    for (const q of qs) {
      const group = document.createElement('div');
      group.className = 'ps-q-group';
      group.dataset.qkey = q.key;
      const head = document.createElement('div');
      head.className = 'ps-q-head';
      const title = document.createElement('div');
      title.className = 'ps-q-title';
      title.textContent = q.title;
      head.append(title);
      if (q.hint) {
        const hint = document.createElement('div');
        hint.className = 'ps-q-hint';
        hint.textContent = q.hint;
        head.append(hint);
      }
      const opts = document.createElement('div');
      opts.className = 'ps-q-options';
      for (const opt of q.options || []) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'ps-chip' + (sels[q.key] === opt.value ? ' is-active' : '');
        chip.dataset.qkey = q.key;
        chip.dataset.val = opt.value;
        chip.textContent = opt.label;
        opts.append(chip);
      }
      group.append(head, opts);
      wrap.append(group);
    }

    const noteWrap = document.createElement('label');
    noteWrap.className = 'ps-note-wrap';
    const noteLabel = document.createElement('span');
    noteLabel.className = 'ps-note-label';
    noteLabel.textContent = '补充一句特殊要求（可选）';
    const noteInput = document.createElement('input');
    noteInput.type = 'text';
    noteInput.className = 'input ps-note-input';
    noteInput.dataset.msgIdx = String(idx);
    noteInput.placeholder = data.domain === 'joke' ? '比如：拿来年会上吐槽老板，但别太狠' : data.domain === 'image' ? '比如：人物不要正脸，一定要有电影海报质感' : '比如：控制在 200 字以内，语气犀利一点';
    noteInput.value = data.note || '';
    noteInput.maxLength = 300;
    noteWrap.append(noteLabel, noteInput);
    wrap.append(noteWrap);

    const actions = document.createElement('div');
    actions.className = 'ps-card-actions';
    actions.append(
      makePsBtn('compose', idx, '生成专业提示词', 'is-primary'),
      makePsBtn('reask', idx, '重新输入想法', '')
    );
    wrap.append(actions);
    return wrap;
  }

  function buildPsResultCard(msg, data, idx) {
    const result = data.result || PromptStudio.composePrompt(data.domain, data.userInput, data.selections, data.note);
    const wrap = document.createElement('div');
    wrap.className = 'ps-card ps-result';
    wrap.dataset.domain = data.domain || result.domain;

    const head = document.createElement('div');
    head.className = 'ps-result-head';
    const title = document.createElement('h4');
    title.className = 'ps-result-title';
    title.textContent = result.title || '专业提示词';
    const tag = document.createElement('span');
    tag.className = 'ps-domain-tag';
    tag.textContent = psDomainLabel(data.domain || result.domain);
    head.append(title, tag);
    wrap.append(head);

    if (Array.isArray(result.highlights) && result.highlights.length) {
      const hl = document.createElement('div');
      hl.className = 'ps-highlights';
      for (const item of result.highlights) {
        const chip = document.createElement('span');
        chip.className = 'ps-hl-chip';
        chip.textContent = item;
        hl.append(chip);
      }
      wrap.append(hl);
    }

    const bodyLabel = document.createElement('div');
    bodyLabel.className = 'ps-sub-label';
    bodyLabel.textContent = '专业提示词正文（复制即可粘贴到生成工具）';
    const body = document.createElement('div');
    body.className = 'ps-prompt-body';
    body.textContent = result.promptText || '';
    body.style.whiteSpace = 'pre-wrap';
    wrap.append(bodyLabel, body);

    if (result.englishPrompt && String(result.englishPrompt).trim()) {
      const enLabel = document.createElement('div');
      enLabel.className = 'ps-sub-label';
      enLabel.textContent = 'English Prompt（适配 Midjourney / 海外绘图模型）';
      const en = document.createElement('div');
      en.className = 'ps-prompt-en';
      en.textContent = result.englishPrompt;
      en.style.whiteSpace = 'pre-wrap';
      wrap.append(enLabel, en);
    }
    if (result.negativePrompt && String(result.negativePrompt).trim()) {
      const negLabel = document.createElement('div');
      negLabel.className = 'ps-sub-label';
      negLabel.textContent = '反向提示词 Negative Prompt（避坑防塑料感）';
      const neg = document.createElement('div');
      neg.className = 'ps-prompt-neg';
      neg.textContent = result.negativePrompt;
      neg.style.whiteSpace = 'pre-wrap';
      wrap.append(negLabel, neg);
    }

    const mainActs = document.createElement('div');
    mainActs.className = 'ps-card-actions ps-main-actions';
    mainActs.append(
      makePsBtn('copy-prompt', idx, '复制提示词', 'is-primary'),
      makePsBtn('fill-draft', idx, '填入输入框', ''),
      makePsBtn('run-prompt', idx, psRunButtonLabel(data.domain || result.domain), 'ps-run-btn')
    );
    if (result.englishPrompt && String(result.englishPrompt).trim()) {
      mainActs.append(makePsBtn('copy-en', idx, '复制英文', ''));
    }
    if (result.negativePrompt && String(result.negativePrompt).trim()) {
      mainActs.append(makePsBtn('copy-neg', idx, '复制负面词', ''));
    }

    const subActs = document.createElement('div');
    subActs.className = 'ps-card-actions ps-sub-actions';
    subActs.append(
      makePsBtn('back', idx, '返回修改选项', ''),
      makePsBtn('save-agent', idx, '存为专属智能体', '')
    );
    wrap.append(mainActs, subActs);
    return wrap;
  }

  async function handlePsAction(btn) {
    const conv = activeConv();
    if (!conv) return;
    const idx = Number(btn.dataset.msgIdx);
    const msg = Number.isInteger(idx) ? conv.messages[idx] : null;
    if (!msg) return;
    const data = msg.toolData;
    if (!data || !String(data.kind || '').startsWith('ps-')) return;
    const act = btn.dataset.psAct;

    if (act === 'compose') {
      const result = PromptStudio.composePrompt(data.domain, data.userInput, data.selections, data.note);
      data.result = result;
      data.kind = 'ps-result';
      msg.content = result.promptText + (result.englishPrompt ? `\n\n${result.englishPrompt}` : '') + (result.negativePrompt ? `\n\nNegative Prompt: ${result.negativePrompt}` : '');
      msg.toolSummary = `已按你的选择生成「${psDomainLabel(data.domain)}」专业提示词，可直接复制使用，或让本地模型按这份提示词直接生成内容。`;
      saveConversations();
      rerenderMessageAt(idx);
      return;
    }
    if (act === 'back') {
      data.kind = 'ps-questions';
      saveConversations();
      rerenderMessageAt(idx);
      return;
    }
    if (act === 'reask') {
      closeDraftOptPopover();
      els.input.value = data.userInput || '';
      autoGrowTextarea();
      updateComposer();
      els.input.focus();
      toast('想法已放回输入框，修改后按 Enter 重新提问');
      return;
    }

    const result = data.result || PromptStudio.composePrompt(data.domain, data.userInput, data.selections, data.note);
    if (act === 'copy-prompt') {
      const ok = await copyText(result.fullCopyText || result.promptText || '');
      toast(ok ? '专业提示词已复制（纯净正文，无多余包装）' : '复制失败，请手动选中复制', !ok);
      return;
    }
    if (act === 'copy-en') {
      const ok = await copyText(result.englishPrompt || '');
      toast(ok ? '英文 Prompt 已复制' : '复制失败', !ok);
      return;
    }
    if (act === 'copy-neg') {
      const ok = await copyText(result.negativePrompt || '');
      toast(ok ? '反向提示词已复制' : '复制失败', !ok);
      return;
    }
    if (act === 'fill-draft') {
      closeDraftOptPopover();
      els.input.value = result.promptText || '';
      autoGrowTextarea();
      updateComposer();
      els.input.focus();
      toast('已填入输入框草稿，修改后再发送');
      return;
    }
    if (act === 'save-agent') {
      const rawTitle = String(result.title || '').trim();
      // 「画面提示词 · 雨夜霓虹…」只取领域前缀，避免把用户整句想法变成过长的人名/署名
      const titlePrefix = rawTitle.split(/\s*·\s*/)[0].trim();
      const baseName = `${titlePrefix || psDomainLabel(data.domain)}助手`;
      let suffix = 1;
      let name = baseName.slice(0, 20);
      const names = new Set(customAgents.map((c) => c.name));
      while (names.has(name) && suffix < 50) {
        name = `${baseName.slice(0, 16)}${suffix}`;
        suffix += 1;
      }
      const newId = 'u_' + Date.now().toString(36).slice(-8) + Math.random().toString(36).slice(2, 6);
      const draft = {
        name,
        desc: `提示词工坊定制 · ${psDomainLabel(data.domain)}`,
        category: 'study',
        icon: 'wand',
        prompt: result.promptText,
        temperature: 0.7,
        suggestions: [`帮我用「${name}」的风格写一个「${String(data.userInput || '').slice(0, 20) || '新主题'}」`]
      };
      const built = AgentCore.buildCustomAgent(newId, draft);
      if (!built) {
        toast('生成智能体失败：名称或提示词超长，请精简后再试', true);
        return;
      }
      customAgents.push(built);
      saveCustomAgents();
      renderAgentLists();
      renderAgentsView();
      toast(`已保存专属智能体「${built.name}」，可在输入框下方的智能体入口或「智能体」页切换使用`);
      return;
    }
    if (act === 'run-prompt') {
      if (service.status !== 'running') {
        toast('本地服务尚未启动，请先点左侧「启动服务」，或先复制提示词', true);
        return;
      }
      if (stream || toolRunning) {
        toast('当前已有生成任务进行中，请稍候或先停止当前生成');
        return;
      }
      let runModel = selectedModel;
      if (!runModel) {
        const loaded = models.find((m) => m.status === 'loaded') || models[0];
        runModel = loaded ? loaded.id : (localGroups[0] && localGroups[0].id) || '';
      }
      if (!runModel) {
        toast('还没有可用模型，请先到「模型」页加载一个模型', true);
        switchView('models');
        return;
      }
      if (conv.modelId !== runModel) conv.modelId = runModel;
      // 提示词已交给对话模型生成正文：会话切回通用助手，后续追问按普通对话继续，避免再次误触发问卷
      conv.agentId = 'general';
      activeAgentId = 'general';
      storageSet(STORAGE_AGENT, activeAgentId);
      const uMsg = { role: 'user', content: result.promptText, ts: Date.now() };
      const aMsg = { role: 'assistant', content: '', reasoning: '', ts: Date.now(), model: runModel, agentId: 'general' };
      conv.messages.push(uMsg, aMsg);
      conv.updatedAt = Date.now();
      saveConversations();
      renderConversations();
      renderAgentChrome();
      renderAgentLists();
      renderAgentsView();
      renderMessages();
      updateComposer();
      scrollMessagesToBottom();
      toast('已切回「通用助手」继续对话；上方提示词卡片仍可返回修改');
      await runCompletion(conv, aMsg);
    }
  }

  function closeDraftOptPopover() {
    if (!els.draftOptPopover || els.draftOptPopover.hidden) return;
    const hadFocus = els.draftOptPopover.contains(document.activeElement);
    ++draftOptSeq;
    els.draftOptPopover.hidden = true;
    if (els.btnDraftOptOnline) {
      els.btnDraftOptOnline.disabled = service.status !== 'running';
      els.btnDraftOptOnline.textContent = 'AI 深度润色';
    }
    // 键盘可达性：焦点在浮层内时关掉浮层，归还给「优化草稿」按钮
    if (hadFocus && els.btnOptimizeDraft && !els.btnOptimizeDraft.disabled) {
      try {
        els.btnOptimizeDraft.focus({ preventScroll: true });
      } catch {
        /* 忽略 */
      }
    }
  }

  function openDraftOptPopover() {
    if (!els.draftOptPopover) return;
    const raw = els.input.value;
    if (!raw.trim()) {
      toast('先在输入框写一点想法或草稿，再来整理草稿');
      els.input.focus();
      return;
    }
    ++draftOptSeq;
    draftOptSourceText = raw;
    draftOptPreviewCache = polishDraftOffline(raw);
    els.draftOptResult.textContent = draftOptPreviewCache;
    els.draftOptMeta.textContent = '离线整理预览（保留原意 · 补全目标与输出要求 · 未改动原稿）';
    els.draftOptPopover.hidden = false;
    // 键盘可达性：打开即聚焦预览正文（便于屏幕阅读器/键盘直接阅读），Tab 只在浮层内循环
    if (els.draftOptResult) {
      try {
        els.draftOptResult.focus({ preventScroll: true });
      } catch {
        /* 忽略 */
      }
    }
    if (els.btnDraftOptOnline) {
      els.btnDraftOptOnline.disabled = service.status !== 'running';
      els.btnDraftOptOnline.textContent = 'AI 深度润色';
      els.btnDraftOptOnline.title = service.status === 'running' ? '调用本地大模型做更深度的个性化润色' : '启动本地服务后可使用模型深度润色';
    }
  }

  async function runDraftOnlineOptimize() {
    const raw = els.input.value.trim() ? els.input.value : draftOptSourceText || els.input.value;
    if (!raw.trim()) return;
    if (service.status !== 'running') {
      toast('本地服务未启动，当前展示的是离线优化预览', true);
      return;
    }
    const seq = ++draftOptSeq;
    if (els.btnDraftOptOnline) {
      els.btnDraftOptOnline.disabled = true;
      els.btnDraftOptOnline.textContent = '润色中…';
    }
    els.draftOptMeta.textContent = '本地模型正在深度润色草稿，请稍候…';
    try {
      const reply = await requestOnlinePromptRewrite(buildDraftOptimizeMetaPrompt(raw));
      if (seq !== draftOptSeq || els.draftOptPopover.hidden) return;
      const cleaned = String(reply || '').replace(/^\s*```[a-zA-Z0-9_-]*\s*/,'').replace(/\s*```\s*$/,'').trim();
      if (cleaned) {
        draftOptPreviewCache = cleaned;
        els.draftOptResult.textContent = cleaned;
        els.draftOptMeta.textContent = '本地模型深度润色完成（预览中 · 点「替换草稿」后才会写入输入框）';
      } else {
        els.draftOptMeta.textContent = '模型未返回可用文本，已保留当前离线预览，可重试';
      }
    } catch (err) {
      if (seq === draftOptSeq && !els.draftOptPopover.hidden) {
        els.draftOptMeta.textContent = `在线润色未完成：${(err && err.message) || err}（离线预览仍可用）`;
      }
    } finally {
      if (seq === draftOptSeq && els.btnDraftOptOnline) {
        els.btnDraftOptOnline.disabled = service.status !== 'running';
        els.btnDraftOptOnline.textContent = 'AI 深度润色';
      }
    }
  }

  function resetAgentOnlineBtnIdle() {
    if (!els.btnAgentOptOnline) return;
    els.btnAgentOptOnline.disabled = service.status !== 'running';
    els.btnAgentOptOnline.textContent = '深度润色';
  }

  function startOfflineAgentPromptOpt() {
    // 离线预览优先展示时，作废任何尚未返回的在线润色请求，防止迟到响应覆盖当前预览
    ++agentOptSeq;
    resetAgentOnlineBtnIdle();
    const source = els.inputAgentPrompt.value;
    const goalDesc = (els.inputAgentDesc && els.inputAgentDesc.value.trim()) || '';
    const sysText = PromptStudio.optimizePromptOffline(source, { mode: 'system', goal: goalDesc });
    showAgentOptPreview(sysText, '离线五段式结构化预览（保留原意 · 未写入输入框）', source);
  }

  async function startOnlineAgentPromptOpt() {
    if (service.status !== 'running') {
      toast('本地服务未启动，可先使用左侧离线优化预览', true);
      return;
    }
    const source = els.inputAgentPrompt.value;
    const meta = PromptStudio.buildSystemOptimizeMetaPrompt(source, 'system');
    const seq = ++agentOptSeq;
    els.agentOptPanel.hidden = false;
    els.agentOptMeta.textContent = '本地模型正在深度润色系统提示词…';
    els.agentOptResult.textContent = source || '（原提示词为空，将根据角色名称生成）';
    scrollAgentOptPanelIntoView();
    els.btnAgentOptOnline.disabled = true;
    els.btnAgentOptOnline.textContent = '润色中…';
    try {
      const reply = await requestOnlinePromptRewrite(meta);
      if (seq !== agentOptSeq || els.agentModal.hidden || els.agentOptPanel.hidden) return;
      const cleaned = PromptStudio.extractPromptFromReply(reply);
      if (cleaned) {
        showAgentOptPreview(cleaned, '本地模型深度润色预览（未写入输入框 · 满意再点「采用此版本」）', source);
      } else {
        els.agentOptMeta.textContent = '模型未返回可用文本，原提示词未做任何改动';
      }
    } catch (err) {
      if (seq === agentOptSeq && !els.agentModal.hidden && !els.agentOptPanel.hidden) {
        els.agentOptMeta.textContent = `在线润色失败：${(err && err.message) || err}（原提示词未改动）`;
      }
    } finally {
      if (seq === agentOptSeq && els.btnAgentOptOnline) {
        els.btnAgentOptOnline.disabled = service.status !== 'running';
        els.btnAgentOptOnline.textContent = '深度润色';
      }
    }
  }

  function resetBuiltinOverrideFlow() {
    if (agentModalState.mode !== 'edit') return;
    const target = AgentCore.BUILTIN_AGENTS.find((b) => b.id === agentModalState.editingId);
    if (!target) return;
    const now = Date.now();
    const confirming = agentResetTimer && (now - (resetBuiltinOverrideFlow._firstAt || 0) < 3000);
    if (!confirming) {
      resetBuiltinOverrideFlow._firstAt = now;
      els.btnAgentResetBuiltin.textContent = '再点一次确认恢复出厂';
      els.btnAgentResetBuiltin.classList.add('is-warn');
      clearTimeout(agentResetTimer);
      agentResetTimer = setTimeout(() => {
        agentResetTimer = 0;
        if (els.btnAgentResetBuiltin) {
          els.btnAgentResetBuiltin.textContent = '恢复内置默认';
          els.btnAgentResetBuiltin.classList.remove('is-warn');
        }
      }, 3000);
      return;
    }
    clearTimeout(agentResetTimer);
    agentResetTimer = 0;
    resetBuiltinOverrideFlow._firstAt = 0;
    if (agentOverrides && Object.prototype.hasOwnProperty.call(agentOverrides, target.id)) {
      delete agentOverrides[target.id];
      saveAgentOverrides();
    }
    els.btnAgentResetBuiltin.textContent = '恢复内置默认';
    els.btnAgentResetBuiltin.classList.remove('is-warn');
    els.btnAgentResetBuiltin.hidden = true;
    // 留在弹窗内并立即把表单还原为出厂模板，方便用户当场核对，而不是突然关闭窗口
    const settingsNow = (info && info.settings) || {};
    const fallbackTemp = typeof settingsNow.temperature === 'number' ? settingsNow.temperature : 0.8;
    els.inputAgentName.value = target.name || '';
    els.inputAgentDesc.value = target.desc || '';
    els.inputAgentPrompt.value = target.prompt || '';
    els.inputAgentTemp.value = String(target.temperature == null ? fallbackTemp : target.temperature);
    els.inputAgentSuggest.value = (target.suggestions || []).join('\n');
    els.inputAgentCategory.value = target.category || 'study';
    els.inputAgentTopP.value = target.topP != null ? String(target.topP) : '';
    els.inputAgentTopK.value = target.topK != null ? String(target.topK) : '';
    els.inputAgentRepeatPenalty.value = target.repeatPenalty != null ? String(target.repeatPenalty) : '';
    els.inputAgentMaxTokens.value = target.maxTokens != null ? String(target.maxTokens) : '';
    els.inputAgentThinking.value = target.thinkingLevel || '';
    agentModalState.selectedIcon = AgentCore.ICON_KEYS.includes(target.icon) ? target.icon : 'spark';
    els.agentTempVal.textContent = Number(els.inputAgentTemp.value).toFixed(2);
    resetAgentOptPanel();
    clearFormError();
    renderIconRow();
    renderAgentLists();
    renderAgentsView();
    renderAgentChrome();
    updateComposer();
    toast(`「${target.name}」已恢复内置默认设定（出厂原稿已回填，可直接关闭）`);
  }

  function saveSettingsNumField(el, key, min, max, isInt) {
    if (!el || !info) return;
    el.addEventListener('change', async () => {
      const raw = String(el.value).trim();
      const n = Number(raw);
      const valid = raw !== '' && Number.isFinite(n) && (isInt ? Number.isInteger(n) : true) && n >= min && n <= max;
      if (!valid) {
        el.value = String(info.settings[key]);
        toast(`参数超出范围（允许 ${min}–${max}${isInt ? ' 整数' : ''}），已恢复原值`, true);
        return;
      }
      if (info.settings[key] === n) return;
      const r = await onUpdateSettings({ [key]: n });
      if (!r || r.ok === false) el.value = String(info.settings[key]);
    });
  }

  function bindThinkingEvents() {
    const seg = els.thinkingSeg;
    if (seg) {
      for (const btn of seg.querySelectorAll('.thinking-opt')) {
        btn.addEventListener('click', (e) => {
          if (suppressThinkingClick) {
            suppressThinkingClick = false;
            e.preventDefault();
            return;
          }
          setConversationThinking(btn.dataset.level);
        });
        btn.addEventListener('pointerdown', (e) => {
          if (btn.disabled) return;
          if (e.pointerType === 'mouse' && e.button !== 0) return;
          if (thinkingLongPressTimer) clearTimeout(thinkingLongPressTimer);
          suppressThinkingClick = false;
          const lv = btn.dataset.level;
          thinkingLongPressTimer = setTimeout(() => {
            thinkingLongPressTimer = 0;
            suppressThinkingClick = true;
            openThinkingMenu(lv);
          }, 550);
        });
        const cancelPress = () => {
          if (thinkingLongPressTimer) {
            clearTimeout(thinkingLongPressTimer);
            thinkingLongPressTimer = 0;
          }
        };
        btn.addEventListener('pointerup', cancelPress);
        btn.addEventListener('pointercancel', cancelPress);
        btn.addEventListener('pointerleave', cancelPress);
        btn.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          if (!btn.disabled) openThinkingMenu(btn.dataset.level);
        });
      }
    }
    if (els.btnThinkingMore) {
      els.btnThinkingMore.addEventListener('click', (e) => {
        e.stopPropagation();
        if (thinkingMenuOpen) closeThinkingMenu();
        else openThinkingMenu(currentThinkingContext().level);
      });
    }
    if (els.thinkingSwitch) {
      els.thinkingSwitch.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        if (!isToolAgent(chatAgent())) openThinkingMenu(currentThinkingContext().level);
      });
    }
    document.addEventListener('mousedown', (e) => {
      if (!thinkingMenuOpen) return;
      if (els.thinkingSwitch && els.thinkingSwitch.contains(e.target)) return;
      closeThinkingMenu();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && thinkingMenuOpen) closeThinkingMenu();
    });
  }

  function bindV313Events() {
    bindThinkingEvents();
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

    // 设置抽屉新增字段（采样保存即时生效不重启；GPU 自定义层数精确控制）
    if (els.inputGpuCustom) {
      els.inputGpuCustom.addEventListener('change', async () => {
        const raw = els.inputGpuCustom.value.trim();
        if (raw === '') {
          const nextSel = ['auto', 'all', '0'].includes(String(els.selectGpu.value)) ? els.selectGpu.value : 'auto';
          const r = await onUpdateSettings({ gpuLayers: nextSel });
          if (r && r.ok === false) els.inputGpuCustom.value = '';
          else if (info) syncGpuControls(info.settings);
          return;
        }
        const n = Number(raw);
        if (!/^\d+$/.test(raw) || !Number.isInteger(n) || n < 0 || n > 9999) {
          toast('自定义 GPU 层数需为 0–9999 的整数（留空则跟随下拉选项）', true);
          els.inputGpuCustom.value = ['auto', 'all', '0'].includes(String(info.settings.gpuLayers)) ? '' : String(info.settings.gpuLayers);
          return;
        }
        const valStr = String(n);
        if (String(info.settings.gpuLayers) === valStr) return;
        const r = await onUpdateSettings({ gpuLayers: valStr });
        if (r && r.ok === false) {
          els.inputGpuCustom.value = ['auto', 'all', '0'].includes(String(info.settings.gpuLayers)) ? '' : String(info.settings.gpuLayers);
        }
      });
    }
    saveSettingsNumField(els.inputTopP, 'topP', 0.01, 1, false);
    saveSettingsNumField(els.inputTopK, 'topK', 0, 200, true);
    saveSettingsNumField(els.inputRepeatPenalty, 'repeatPenalty', 0.5, 2, false);
    saveSettingsNumField(els.inputMaxTokens, 'maxTokens', 0, 32768, true);

    // 输入框草稿提示词优化浮层
    if (els.btnOptimizeDraft) els.btnOptimizeDraft.addEventListener('click', () => {
      if (els.draftOptPopover && !els.draftOptPopover.hidden) closeDraftOptPopover();
      else openDraftOptPopover();
    });
    if (els.btnDraftOptClose) els.btnDraftOptClose.addEventListener('click', () => closeDraftOptPopover());
    if (els.btnDraftOptOnline) els.btnDraftOptOnline.addEventListener('click', runDraftOnlineOptimize);
    if (els.btnDraftOptCopy) els.btnDraftOptCopy.addEventListener('click', async () => {
      const txt = draftOptPreviewCache || (els.draftOptResult ? els.draftOptResult.textContent : '');
      const ok = txt ? await copyText(txt) : false;
      toast(ok ? '优化后的提示词已复制' : '没有可复制的优化结果', !ok);
    });
    if (els.btnDraftOptApply) els.btnDraftOptApply.addEventListener('click', () => {
      const txt = draftOptPreviewCache || (els.draftOptResult ? els.draftOptResult.textContent : '');
      if (!txt.trim()) {
        toast('当前没有可替换的优化文本', true);
        return;
      }
      els.input.value = txt;
      autoGrowTextarea();
      updateComposer();
      closeDraftOptPopover();
      els.input.focus();
      toast('已替换输入框草稿（未自动发送，可继续编辑）');
    });
    document.addEventListener('mousedown', (e) => {
      if (els.draftOptPopover && !els.draftOptPopover.hidden) {
        if (!els.draftOptPopover.contains(e.target) && e.target !== els.btnOptimizeDraft && !(els.btnOptimizeDraft && els.btnOptimizeDraft.contains(e.target))) {
          closeDraftOptPopover();
        }
      }
    });

    // 智能体弹窗：离线/在线提示词优化预览、采用、放弃、恢复出厂默认
    if (els.btnAgentOptimizePrompt) els.btnAgentOptimizePrompt.addEventListener('click', startOfflineAgentPromptOpt);
    if (els.btnAgentOptOnline) els.btnAgentOptOnline.addEventListener('click', startOnlineAgentPromptOpt);
    // 原稿在在线润色进行中发生修改时，立即作废未完成的旧请求并允许用户直接发起新一轮润色
    for (const ta of [els.inputAgentPrompt, els.inputAgentDesc]) {
      if (ta) ta.addEventListener('input', () => {
        ++agentOptSeq;
        resetAgentOnlineBtnIdle();
        if (els.agentOptPanel && !els.agentOptPanel.hidden && els.agentOptMeta && /正在深度润色/.test(els.agentOptMeta.textContent)) {
          els.agentOptMeta.textContent = '检测到原稿已修改，旧请求已作废；请重新点击「深度润色」获取最新结果';
        }
      });
    }
    if (els.input) {
      els.input.addEventListener('input', () => {
        if (els.draftOptPopover && !els.draftOptPopover.hidden && els.btnDraftOptOnline && els.btnDraftOptOnline.textContent === '润色中…') {
          ++draftOptSeq;
          els.btnDraftOptOnline.disabled = service.status !== 'running';
          els.btnDraftOptOnline.textContent = 'AI 深度润色';
          if (els.draftOptMeta) els.draftOptMeta.textContent = '检测到草稿已修改，旧请求已作废；可重新点击「AI 深度润色」';
        }
      });
    }
    if (els.btnAgentOptApply) els.btnAgentOptApply.addEventListener('click', () => {
      const txt = (els.agentOptResult && els.agentOptResult.textContent) || '';
      if (!txt.trim()) return;
      els.inputAgentPrompt.value = txt;
      if (els.agentOptPanel) els.agentOptPanel.hidden = true;
      agentOptPreviewText = '';
      clearFormError();
      els.inputAgentPrompt.focus();
      toast('已把优化版本填入提示词框，确认后点击底部「保存」才会生效');
    });
    if (els.btnAgentOptDiscard) els.btnAgentOptDiscard.addEventListener('click', () => {
      ++agentOptSeq;
      if (els.agentOptPanel) els.agentOptPanel.hidden = true;
      agentOptPreviewText = '';
      if (els.btnAgentOptOnline) {
        els.btnAgentOptOnline.disabled = service.status !== 'running';
        els.btnAgentOptOnline.textContent = '深度润色';
      }
    });
    if (els.btnAgentResetBuiltin) els.btnAgentResetBuiltin.addEventListener('click', resetBuiltinOverrideFlow);

    // 输入框 Esc 时若草稿优化浮层开着则只关浮层
    els.input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && els.draftOptPopover && !els.draftOptPopover.hidden) {
        e.preventDefault();
        e.stopPropagation();
        closeDraftOptPopover();
      }
    });
  }

  // ------------------------------------------------------------------
  // 启动
  // ------------------------------------------------------------------

  // ==================================================================
  // v4.4 聊天媒体缓存治理 + 媒体设置（v4.5/v4.6 扩展）
  // ==================================================================

  let mediaCleanupTimer = 0;
  let mediaCleanupArmed = false;
  let mediaCleanupArmTimer = 0;
  let mediaCleanupBusy = false;

  function collectLiveMediaRefs() {
    const imageIds = new Set();
    const videoIds = new Set();
    const keepImageIds = new Set();
    const keepVideoIds = new Set();
    const addVideoFrames = (att, target) => {
      const ids = Array.isArray(att.frameIds) ? att.frameIds : Array.isArray(att.frames) ? att.frames.map((f) => (f && f.imageId) || '') : [];
      for (const id of ids) if (id) target.add(String(id));
      if (att.posterId) target.add(String(att.posterId));
    };
    for (const conv of conversations || []) {
      if (!conv || !Array.isArray(conv.messages)) continue;
      for (const msg of conv.messages) {
        if (!msg || !Array.isArray(msg.attachments)) continue;
        for (const att of msg.attachments) {
          if (!att || typeof att !== 'object') continue;
          if (att.kind === 'image' && att.imageId) imageIds.add(String(att.imageId));
          else if (att.kind === 'video') {
            if (att.videoId) videoIds.add(String(att.videoId));
            addVideoFrames(att, imageIds);
          }
        }
      }
    }
    for (const f of pendingAttachments || []) {
      if (!f || typeof f !== 'object') continue;
      if (f.kind === 'image' && f.imageId) keepImageIds.add(String(f.imageId));
      else if (f.kind === 'video') {
        if (f.videoId) keepVideoIds.add(String(f.videoId));
        const frames = Array.isArray(f.frames) ? f.frames : [];
        for (const fr of frames) if (fr && fr.imageId) keepImageIds.add(String(fr.imageId));
      }
    }
    for (const id of hydratingMedia) {
      if (/^vid_/i.test(id)) keepVideoIds.add(String(id));
      else keepImageIds.add(String(id));
    }
    return {
      imageIds: Array.from(imageIds),
      videoIds: Array.from(videoIds),
      keepImageIds: Array.from(keepImageIds),
      keepVideoIds: Array.from(keepVideoIds)
    };
  }

  function setChip(node, text, cls) {
    if (!node) return;
    node.textContent = text;
    node.className = `chip ${cls || ''}`.trim();
  }

  async function refreshMediaStats(silent) {
    if (!api.chatMediaStats) return null;
    const box = $('mediaStorageStats');
    const refs = collectLiveMediaRefs();
    let st = null;
    try {
      st = await api.chatMediaStats({ refs });
    } catch (err) {
      if (box) box.textContent = `统计失败：${(err && err.message) || err}`;
      return null;
    }
    if (!st || !st.ok) {
      if (box) box.textContent = '暂时无法读取媒体存储统计';
      return null;
    }
    const img = st.images || { count: 0, bytes: 0 };
    const vid = st.videos || { count: 0, bytes: 0 };
    if (box) {
      box.textContent = `图片与关键帧 ${img.count} 个 · ${fmtBytes(img.bytes)}　｜　原视频 ${vid.count} 个 · ${fmtBytes(vid.bytes)}　｜　可自动清理 ${st.pendingImages + st.pendingVideos} 个（${fmtBytes(st.pendingBytes)}）`;
    }
    const ff = st.ffmpeg || {};
    const ffChip = $('mediaFfmpegChip');
    const ffStatus = $('mediaFfmpegStatus');
    if (ff.available) {
      setChip(ffChip, '可用', 'is-ok');
      if (ffStatus) ffStatus.textContent = `已检测到 ffmpeg（来源：${{ custom: '手动指定', env: '环境变量', bundled: '内置目录', path: '系统 PATH' }[ff.source] || ff.source || '自动'}）· ${ff.version || ''}`;
    } else {
      setChip(ffChip, '未配置', 'is-warn');
      if (ffStatus) ffStatus.textContent = '未检测到 ffmpeg：浏览器不支持的格式（HEVC / ProRes / MKV 等）暂无法兜底，请选择 ffmpeg.exe 或加入 PATH。';
    }
    if (!silent && typeof refreshWhisperStatus === 'function') refreshWhisperStatus(st);
    return st;
  }

  async function runAutoMediaCleanup() {
    if (!api.cleanupChatMedia) return;
    if (stream || toolRunning || hydratingMedia.size) return;
    const refs = collectLiveMediaRefs();
    try {
      const r = await api.cleanupChatMedia({ refs, auto: true });
      if (r && r.ok && (r.deletedImages || r.deletedVideos)) {
        refreshMediaStats(true).catch(() => {});
      }
    } catch {
      /* 自动清理失败不打扰用户，仅保留日志 */
    }
  }

  function scheduleMediaCleanup(delay) {
    if (!api || !api.cleanupChatMedia) return;
    if (mediaCleanupTimer) clearTimeout(mediaCleanupTimer);
    mediaCleanupTimer = setTimeout(() => {
      mediaCleanupTimer = 0;
      runAutoMediaCleanup().catch(() => {});
    }, Math.max(500, Number(delay) || 2000));
  }

  function disarmMediaCleanup() {
    mediaCleanupArmed = false;
    if (mediaCleanupArmTimer) clearTimeout(mediaCleanupArmTimer);
    mediaCleanupArmTimer = 0;
    const btn = $('btnMediaCleanup');
    if (btn) btn.textContent = '清理孤儿文件';
  }

  async function manualMediaCleanup() {
    if (mediaCleanupBusy || !api.cleanupChatMedia) return;
    const btn = $('btnMediaCleanup');
    const result = $('mediaCleanupResult');
    const refs = collectLiveMediaRefs();
    if (!mediaCleanupArmed) {
      const st = await refreshMediaStats(true);
      if (!st) return;
      const pending = Number(st.pendingImages || 0) + Number(st.pendingVideos || 0);
      if (!pending) {
        if (result) {
          result.hidden = false;
          result.textContent = '没有可清理的孤儿文件（被历史消息引用的图片/关键帧和 10 分钟内新文件会自动保留）。';
        }
        return;
      }
      if (stream || toolRunning || hydratingMedia.size) {
        toast('正在生成回复或处理视频，请稍后再清理聊天媒体', true);
        return;
      }
      mediaCleanupArmed = true;
      if (btn) btn.textContent = `确认清理 ${pending} 个`;
      if (result) {
        result.hidden = false;
        result.textContent = `将清理 ${st.pendingImages} 张未被引用的图片与 ${st.pendingVideos} 个原视频，预计释放 ${fmtBytes(st.pendingBytes)}；历史消息中已保存的关键帧不受影响。再次点击按钮确认。`;
      }
      mediaCleanupArmTimer = setTimeout(disarmMediaCleanup, 8000);
      return;
    }
    mediaCleanupBusy = true;
    if (btn) btn.disabled = true;
    try {
      const r = await api.cleanupChatMedia({ refs, auto: false });
      if (result) {
        result.hidden = false;
        result.textContent = r && r.ok
          ? `已清理 ${r.deletedImages} 张图片、${r.deletedVideos} 个原视频，释放 ${fmtBytes(r.freedBytes)}。${(r.errors || []).length ? ` ${r.errors.length} 个文件删除失败。` : ''}`
          : `清理失败：${(r && r.error) || '未知错误'}`;
      }
      if (r && r.ok) toast(`已清理 ${r.deletedImages + r.deletedVideos} 个聊天媒体文件，释放 ${fmtBytes(r.freedBytes)}`);
    } catch (err) {
      if (result) {
        result.hidden = false;
        result.textContent = `清理失败：${(err && err.message) || err}`;
      }
      toast(`清理失败：${(err && err.message) || err}`, true);
    } finally {
      mediaCleanupBusy = false;
      if (btn) btn.disabled = false;
      disarmMediaCleanup();
      await refreshMediaStats(true);
    }
  }

  let whisperStatusCache = null;

  function updateWhisperProgressUI(evt) {
    const wrap = $('mediaWhisperProgress');
    const bar = $('mediaWhisperBar');
    const txt = $('mediaWhisperProgressText');
    if (!wrap || !evt) return;
    if (evt.status === 'done') {
      wrap.hidden = false;
      wrap.dataset.model = evt.model || '';
      if (bar) bar.style.width = '100%';
      if (txt) txt.textContent = `模型 ${evt.model || ''} 下载完成并通过 SHA256 校验`;
      setTimeout(() => {
        const w = $('mediaWhisperProgress');
        if (w && w.dataset.model === (evt.model || '')) w.hidden = true;
      }, 4000);
      return;
    }
    if (evt.status === 'canceled' || evt.status === 'error') {
      wrap.hidden = false;
      if (bar) bar.style.width = '0%';
      if (txt) txt.textContent = evt.status === 'canceled' ? '已取消下载' : `下载失败：${evt.error || '未知错误'}`;
      return;
    }
    wrap.hidden = false;
    wrap.dataset.model = evt.model || '';
    const pct = Math.max(0, Math.min(100, Number(evt.percent) || 0));
    if (bar) bar.style.width = `${pct}%`;
    if (txt) txt.textContent = `正在下载 ${evt.model || ''} 模型… ${pct}%（${fmtBytes(evt.received || 0)} / ${fmtBytes(evt.total || 0)}）`;
    if (transcribeDownloadProgress && transcribeDownloadProgress.model === evt.model && transcribeDownloadProgress.task) {
      transcribeDownloadProgress.task.update(6 + Math.round(pct * 0.19), `下载转写模型 ${evt.model}… ${pct}%（${fmtBytes(evt.received || 0)}）`);
    }
  }

  async function refreshWhisperStatus(preStats) {
    if (!api.whisperStatus) return null;
    let w = preStats && preStats.whisper ? preStats.whisper : null;
    if (!w) {
      try {
        w = await api.whisperStatus();
      } catch {
        return null;
      }
    }
    whisperStatusCache = w;
    const chip = $('mediaWhisperChip');
    const status = $('mediaWhisperStatus');
    const dl = $('btnWhisperDownload');
    const rm = $('btnWhisperRemove');
    const sel = $('selectWhisperModel');
    const eng = w.engine || {};
    const m = w.selectedModel || {};
    const srcText = { bundled: '内置组件', custom: '手动指定', path: '系统 PATH' }[eng.source] || eng.source || '自动';
    if (sel && document.activeElement !== sel) sel.value = w.selected || 'base-q5_1';
    if (!eng.available) {
      setChip(chip, '引擎缺失', 'is-bad');
      if (status) status.textContent = '未找到 whisper-cli.exe：请重新安装客户端，或在下方指定自定义路径后保存。';
    } else if (m.exists && m.valid) {
      setChip(chip, '就绪', 'is-ok');
      if (status) status.textContent = `转写引擎可用（来源：${srcText}）· 当前模型 ${w.selected}（${m.file}）已就绪 · ${fmtBytes(m.bytes)}`;
    } else {
      setChip(chip, '需下载模型', 'is-warn');
      if (status) status.textContent = `转写引擎可用（来源：${srcText}）；模型 ${w.selected}（${m.file}）尚未下载（约 ${fmtBytes(m.expectedBytes || 0)}），点击下方下载或首次转写时自动获取并校验 SHA256。`;
    }
    if (dl) {
      dl.disabled = !!whisperDownloadBusy || !eng.available;
      dl.textContent = whisperDownloadBusy
        ? '正在下载…'
        : (m.exists && m.valid ? '重新下载当前模型' : `下载 ${w.selected || ''} 模型（${fmtBytes(m.expectedBytes || 0)}）`);
    }
    if (rm) rm.disabled = !(m.exists && m.valid) || !!whisperDownloadBusy;
    return w;
  }

  async function downloadWhisperModelFlow(model) {
    if (whisperDownloadBusy) {
      toast('已有模型正在下载，请稍候');
      return;
    }
    if (!api.whisperDownloadModel) {
      toast('当前版本不支持下载转写模型', true);
      return;
    }
    const sel = $('selectWhisperModel');
    const chosen = model || (sel && sel.value) || 'base-q5_1';
    if (info && info.settings && info.settings.whisperModel !== chosen) {
      await onUpdateSettings({ whisperModel: chosen });
    }
    whisperDownloadBusy = true;
    const wrap = $('mediaWhisperProgress');
    if (wrap) wrap.hidden = false;
    await refreshWhisperStatus();
    try {
      const r = await api.whisperDownloadModel({ model: chosen });
      if (r && r.canceled) toast('已取消模型下载');
      else if (!r || !r.ok) toast(`模型下载失败：${(r && r.error) || '未知错误'}`, true);
      else if (!r.alreadyExists) toast(`转写模型 ${chosen} 下载完成并通过校验`);
      else toast(`转写模型 ${chosen} 已存在且校验通过`);
    } catch (err) {
      toast(`模型下载失败：${(err && err.message) || err}`, true);
    } finally {
      whisperDownloadBusy = false;
      await refreshWhisperStatus();
      refreshMediaStats(true).catch(() => {});
    }
  }

  function syncMediaSettingsUI() {
    const s = (info && info.settings) || {};
    const ff = $('inputFfmpegPath');
    const wh = $('inputWhisperExe');
    const sel = $('selectWhisperModel');
    const fine = $('toggleVideoFineMode');
    if (ff && document.activeElement !== ff) ff.value = s.ffmpegPath || '';
    if (wh && document.activeElement !== wh) wh.value = s.whisperExe || '';
    if (sel && document.activeElement !== sel) sel.value = s.whisperModel || 'base-q5_1';
    if (fine) fine.checked = videoSamplingMode() === 'fine';
    refreshMediaStats(false).catch(() => {});
  }

  function initMediaMaintenance() {
    const saveBtn = $('btnMediaSave');
    const pickFf = $('btnPickFfmpeg');
    const cleanBtn = $('btnMediaCleanup');
    const downloadBtn = $('btnWhisperDownload');
    const removeBtn = $('btnWhisperRemove');
    const fineToggle = $('toggleVideoFineMode');
    if (api.onWhisperProgress) {
      api.onWhisperProgress((evt) => updateWhisperProgressUI(evt));
    }
    if (fineToggle) {
      fineToggle.checked = videoSamplingMode() === 'fine';
      fineToggle.addEventListener('change', () => {
        try {
          localStorage.setItem(STORAGE_VIDEO_MODE, fineToggle.checked ? 'fine' : 'adaptive');
        } catch {}
        toast(fineToggle.checked ? '已开启长视频精细抽帧（最多 16 帧）' : '已切回自适应抽帧（最多 12 帧）');
      });
    }
    if (downloadBtn) downloadBtn.addEventListener('click', () => { downloadWhisperModelFlow().catch(() => {}); });
    if (removeBtn) {
      removeBtn.addEventListener('click', async () => {
        if (removeBtn.dataset.armed !== '1') {
          removeBtn.dataset.armed = '1';
          removeBtn.textContent = '再次点击确认删除';
          setTimeout(() => {
            removeBtn.dataset.armed = '';
            refreshWhisperStatus().catch(() => {});
          }, 6000);
          return;
        }
        removeBtn.dataset.armed = '';
        const r = await api.whisperRemoveModel({ model: (whisperStatusCache && whisperStatusCache.selected) || 'base-q5_1' });
        if (r && r.ok) toast('已删除本地转写模型');
        else toast(`删除失败：${(r && r.error) || '未知错误'}`, true);
        await refreshWhisperStatus();
        refreshMediaStats(true).catch(() => {});
      });
    }
    if (pickFf) {
      pickFf.addEventListener('click', async () => {
        if (!api.pickFfmpeg) return;
        const r = await api.pickFfmpeg();
        if (!r || !r.ok) {
          if (r && r.error) toast(`ffmpeg 不可用：${r.error}`, true);
          return;
        }
        const input = $('inputFfmpegPath');
        if (input) input.value = r.path;
        await onUpdateSettings({ ffmpegPath: r.path });
        await refreshMediaStats(true);
        toast('已保存 ffmpeg 路径');
      });
    }
    if (saveBtn) {
      saveBtn.addEventListener('click', async () => {
        const patch = {};
        const ff = $('inputFfmpegPath');
        const wh = $('inputWhisperExe');
        const sel = $('selectWhisperModel');
        if (ff) patch.ffmpegPath = ff.value.trim();
        if (wh) patch.whisperExe = wh.value.trim();
        if (sel) patch.whisperModel = sel.value;
        const r = await onUpdateSettings(patch);
        if (r && r.ok === false) return;
        await refreshMediaStats(false);
        toast('媒体设置已保存');
      });
    }
    if (cleanBtn) cleanBtn.addEventListener('click', () => { manualMediaCleanup().catch(() => {}); });
    scheduleMediaCleanup(15000);
    setInterval(() => {
      if (document.hidden || stream || toolRunning || hydratingMedia.size) return;
      runAutoMediaCleanup().catch(() => {});
    }, 6 * 60 * 60 * 1000);
  }

  async function init() {
    bindEvents();
    bindV313Events();
    bindSkillEvents();
    bindInputExperience();
    initMediaMaintenance();
    bindThemeWatcher();

    api.onState((s) => applyState(s));
    api.onLog((entry) => appendLog(entry));
    api.onLogsCleared(() => loadLogs([]));
    // v3.6.3：mmap+mlock 内存不足时 llama 自动回退普通 mmap，主进程识别日志后弹一次提示
    if (typeof api.onLockFallback === 'function') {
      api.onLockFallback((evt) => {
        toast((evt && evt.text) || '内存不足：未能锁定模型内存（已自动回退为普通 mmap），生成速度可能下降', true);
      });
    }
    // v3.7：引擎更新中心进度事件 + 首屏静默读取更新状态（用于导航圆点与关于页提示）
    if (api.engine && typeof api.engine.onProgress === 'function') {
      api.engine.onProgress((evt) => handleEngineProgress(evt));
    }
    refreshEngineStatus();

    await loadInstalledSkills();
    loadCustomAgents();
    const savedAgent = storageGet(STORAGE_AGENT) || 'general';
    activeAgentId = agentById(savedAgent).id;
    const savedCat = storageGet(STORAGE_AGENT_CAT);
    if (savedCat && AgentCore.AGENT_CATEGORIES.some((c) => c.key === savedCat)) agentCategory = savedCat;
    loadConversations();
    selectedModel = storageGet(STORAGE_MODEL);

    // v3.1：恢复侧边栏状态与默认分区
    setSidebarCollapsed(storageGet(STORAGE_SIDEBAR) === 'collapsed', { silent: true });
    initResizableSidebars();
    setSettingsSection('service');
    renderAttachments();
    initDownloadDock();
    initApprovalEvents();
    initRecovery();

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
    renderContextMeter();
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