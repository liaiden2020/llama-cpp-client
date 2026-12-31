'use strict';

/**
 * Llama 启动台 v2 —— 主进程
 * 负责：窗口 / 设置 / llama.exe serve 子进程生命周期 / 健康检查 / 日志 / IPC
 * 界面层（renderer）负责：聊天客户端、会话、设置抽屉；直接通过 HTTP 访问本机 llama-server
 */

const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, net, session, nativeTheme } = require('electron');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const { spawn, execFile, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const Doc = require('./shared/model-doctor');
const { createHfService } = require('./main/hf-service');
const { createEngineUpdater } = require('./main/engine-updater');
const { detectSystemProxy } = require('./main/system-proxy');
const { createSkillStore } = require('./main/skill-store');
const { discoverMmprojFiles, buildModelsPresetIni } = require('./main/models-preset');
const mediaGc = require('./main/media-gc');
const mediaTools = require('./main/media-tools');
const whisperRunner = require('./main/whisper-runner');
const { createOrchestratorService } = require('./main/orchestrator-service');
const { createBrowserService } = require('./main/browser-service');

const APP_NAME = 'Llama 启动台';
const HOST = '127.0.0.1';
const DEFAULT_PORT = 9931;
const MAX_LOG_LINES = 1500;
const IS_SMOKE = process.argv.includes('--smoke-test');

let win = null;
let child = null;
let healthTimer = null;
let healthFails = 0;
let startingLock = false;
let llamaVersion = '';
let logBuffer = [];
let logFile = '';

// ---------------------------------------------------------------------------
// 设置
// ---------------------------------------------------------------------------

const DEFAULT_SETTINGS = {
  port: DEFAULT_PORT,
  modelsDir: '',
  llamaExe: '',
  ctxSize: 16384, // 上下文长度；0 = 跟随模型原生（启动时读取 GGUF nativeCtx 传正整数，回退 16384）
  gpuLayers: 'auto', // auto | all | 数字
  parallelSlots: 1, // 并发槽位（-1 自动，或 1–64；单用户默认 1 独占 KV 缓存，避免 4 槽均分上下文）
  flashAttn: 'on', // on | auto | off
  kvCacheType: 'f16', // f16 | q8_0 | q4_0
  loadMode: 'mmap+mlock', // auto | mmap+mlock | mmap（对应 llama -lm；mmap+mlock = mmap 映射 + 锁定内存，防止模型页被换出后掉速；none/mlock 在本机实测输出退化，不提供）
  threads: -1, // 生成线程（-1 自动，或 1–128）
  threadsBatch: 0, // 批处理线程（0 默认，或 1–256）
  batchSize: 2048, // 逻辑批大小 32–32768
  ubatchSize: 512, // 物理批大小 16–16384
  reasoningPreserve: false, // 是否把历史思考保留进后续上下文（默认关闭减少 token 膨胀）
  temperature: 0.7, // 每次请求的采样温度
  topP: 0.95, // nucleus 采样 0.01–1
  topK: 20, // top_k 采样 0–200（0 = 不限制）
  repeatPenalty: 1.05, // 重复惩罚 0.5–2
  maxTokens: 2048, // 单次最大回复 tokens（0 = 不限）
  thinkingLevel: 'auto', // auto | off | low | medium | high（全局默认；auto 跟随模型模板，旧 thinkingMode 自动迁移）
  systemPrompt: '',
  autoStart: true, // 客户端启动时自动拉起 llama 服务
  theme: 'light', // 外观主题：light（浅色白瓷，默认）| dark（深色石墨）| system（跟随系统）；第三轮 B 落地
  hfRoute: 'auto', // auto | mirror | official | custom
  hfCustomMirror: '', // 自定义镜像站地址
  hfProxy: '', // 兼容别名：v3.8 起由 netProxy 同步写入，保证 HF 模型下载沿用同一代理
  netProxy: '', // v3.8 统一 HTTP 代理（模型下载与引擎更新共用；留空为直连）
  engineDownloadSource: 'official', // v3.8 引擎下载源：official（GitHub 官方直连）| custom（自定义加速源优先，失败自动回退官方）
  engineCustomSource: '', // v3.8 旧单源字段（保留兼容；v3.9 起与 engineCustomSources 首项同步）
  engineCustomSources: [], // v3.9 自定义引擎加速源列表（最多 3 个，按顺序回退）
  hfToken: '', // 可选 HF Access Token，提升接口限流额度
  ffmpegPath: '', // v4.5 可选：外部 ffmpeg.exe 路径（留空自动探测 PATH / 内置 resources/bin）
  whisperModel: 'base-q5_1', // v4.6 音轨转写模型档位：base-q5_1 | small-q5_1
  whisperExe: '' // v4.6 可选：自定义 whisper-cli.exe 路径（留空自动探测内置 / 系统 PATH）
};

// 影响 llama serve 进程命令行的键：仅当这些键变化且子进程在跑时才重启服务
// 采样类参数（temperature/topP/topK/repeatPenalty/maxTokens/thinkingLevel）随每次请求透传，绝不重启服务
const SERVER_SETTING_KEYS = [
  'ctxSize', 'parallelSlots', 'gpuLayers', 'flashAttn', 'kvCacheType', 'loadMode',
  'threads', 'threadsBatch', 'batchSize', 'ubatchSize', 'reasoningPreserve'
];

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
let settings = { ...DEFAULT_SETTINGS };

/** 原子校验一组设置变更：任一键非法即整体拒绝（不产生部分写入）。 */
function validateSettingsPatch(patch) {
  const value = {};
  const fail = (message) => ({ ok: false, message, value: null });
  const intOk = (raw, pred) => {
    if (raw === '' || raw === null || raw === undefined || typeof raw === 'boolean') return null;
    const n = Number(raw);
    return Number.isInteger(n) && pred(n) ? n : null;
  };
  const numIn = (raw, min, max) => {
    if (raw === '' || raw === null || raw === undefined || typeof raw === 'boolean') return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= min && n <= max ? n : null;
  };

  if ('ctxSize' in patch) {
    const n = intOk(patch.ctxSize, (x) => x >= 0 && x <= 1048576);
    if (n === null) return fail('上下文长度需为 0–1048576 的整数（0 = 跟随模型原生）');
    value.ctxSize = n;
  }
  if ('gpuLayers' in patch) {
    const g = String(patch.gpuLayers == null ? '' : patch.gpuLayers).trim().toLowerCase();
    if (!/^(auto|all|\d{1,4})$/.test(g)) return fail('GPU 层数取值无效（支持 auto、all 或 0–9999 的整数）');
    value.gpuLayers = g;
  }
  if ('parallelSlots' in patch) {
    const n = intOk(patch.parallelSlots, (x) => x === -1 || (x >= 1 && x <= 64));
    if (n === null) return fail('并发槽位需为 -1（自动）或 1–64 的整数');
    value.parallelSlots = n;
  }
  if ('flashAttn' in patch) {
    const v = String(patch.flashAttn == null ? '' : patch.flashAttn).trim().toLowerCase();
    if (!['on', 'auto', 'off'].includes(v)) return fail('Flash Attention 取值需为 on、auto 或 off');
    value.flashAttn = v;
  }
  if ('kvCacheType' in patch) {
    const v = String(patch.kvCacheType == null ? '' : patch.kvCacheType).trim().toLowerCase();
    if (!['f16', 'q8_0', 'q4_0'].includes(v)) return fail('KV 缓存精度仅支持 f16、q8_0 或 q4_0');
    value.kvCacheType = v;
  }
  if ('loadMode' in patch) {
    const v = String(patch.loadMode == null ? '' : patch.loadMode).trim().toLowerCase();
    if (!['auto', 'mmap+mlock', 'mmap'].includes(v)) return fail('模型载入方式仅支持 auto、mmap+mlock（锁定内存）或 mmap');
    value.loadMode = v;
  }
  if ('threads' in patch) {
    const n = intOk(patch.threads, (x) => x === -1 || (x >= 1 && x <= 128));
    if (n === null) return fail('生成线程数需为 -1（自动）或 1–128 的整数');
    value.threads = n;
  }
  if ('threadsBatch' in patch) {
    const n = intOk(patch.threadsBatch, (x) => x === 0 || (x >= 1 && x <= 256));
    if (n === null) return fail('批处理线程数需为 0（默认）或 1–256 的整数');
    value.threadsBatch = n;
  }
  if ('batchSize' in patch) {
    const n = intOk(patch.batchSize, (x) => x >= 32 && x <= 32768);
    if (n === null) return fail('批大小（batch size）需为 32–32768 的整数');
    value.batchSize = n;
  }
  if ('ubatchSize' in patch) {
    const n = intOk(patch.ubatchSize, (x) => x >= 16 && x <= 16384);
    if (n === null) return fail('物理批大小（ubatch size）需为 16–16384 的整数');
    value.ubatchSize = n;
  }
  if ('reasoningPreserve' in patch) {
    if (typeof patch.reasoningPreserve !== 'boolean') return fail('保留历史思考需为开关布尔值');
    value.reasoningPreserve = patch.reasoningPreserve;
  }
  if ('temperature' in patch) {
    const t = numIn(patch.temperature, 0, 2);
    if (t === null) return fail('温度需在 0–2 之间');
    value.temperature = Math.round(t * 100) / 100;
  }
  if ('topP' in patch) {
    const t = numIn(patch.topP, 0.01, 1);
    if (t === null) return fail('Top P 需在 0.01–1 之间');
    value.topP = Math.round(t * 1000) / 1000;
  }
  if ('topK' in patch) {
    const n = intOk(patch.topK, (x) => x >= 0 && x <= 200);
    if (n === null) return fail('Top K 需为 0–200 的整数（0 = 不限制）');
    value.topK = n;
  }
  if ('repeatPenalty' in patch) {
    const t = numIn(patch.repeatPenalty, 0.5, 2);
    if (t === null) return fail('重复惩罚需在 0.5–2 之间');
    value.repeatPenalty = Math.round(t * 100) / 100;
  }
  if ('maxTokens' in patch) {
    const n = intOk(patch.maxTokens, (x) => x >= 0 && x <= 32768);
    if (n === null) return fail('单次最大回复 tokens 需为 0–32768 的整数（0 = 不限）');
    value.maxTokens = n;
  }
  if ('thinkingLevel' in patch) {
    if (!['auto', 'off', 'low', 'medium', 'high'].includes(patch.thinkingLevel)) {
      return fail('思考强度仅支持 auto、off、low、medium、high');
    }
    value.thinkingLevel = patch.thinkingLevel;
  }
  // 旧配置迁移：仅接受历史 thinkingMode（default/off），映射到 thinkingLevel，不再持久化旧键
  if (!('thinkingLevel' in patch) && 'thinkingMode' in patch) {
    if (!['default', 'off'].includes(patch.thinkingMode)) return fail('思考模式仅支持 default 或 off');
    value.thinkingLevel = patch.thinkingMode === 'off' ? 'off' : 'auto';
  }
  // 旧 reasoningBudget 已由 T0-1 证实被引擎忽略：保留参数校验兼容旧调用，但不再写入设置
  if ('reasoningBudget' in patch) {
    const n = intOk(patch.reasoningBudget, (x) => x === -1 || (x >= 64 && x <= 32768));
    if (n === null) return fail('思考预算需为 -1（不限）或 64–32768 的整数');
  }
  if ('systemPrompt' in patch) {
    if (typeof patch.systemPrompt !== 'string') return fail('系统提示词格式无效');
    if (patch.systemPrompt.length > 8000) return fail('系统提示词过长（最多 8000 字）');
    value.systemPrompt = patch.systemPrompt;
  }
  if ('autoStart' in patch) value.autoStart = !!patch.autoStart;
  if ('theme' in patch) {
    if (!['light', 'dark', 'system'].includes(patch.theme)) return fail('外观主题仅支持 light（浅色）、dark（深色）、system（跟随系统）');
    value.theme = patch.theme;
  }
  if ('hfRoute' in patch) {
    if (!['auto', 'mirror', 'official', 'custom'].includes(patch.hfRoute)) return fail('下载线路选项无效');
    value.hfRoute = patch.hfRoute;
  }
  if ('hfCustomMirror' in patch) {
    const cm = String(patch.hfCustomMirror || '').trim().replace(/\/+$/, '');
    if (cm && !/^https?:\/\/[^\s]+$/i.test(cm)) return fail('自定义镜像地址需以 http:// 或 https:// 开头');
    value.hfCustomMirror = cm.slice(0, 300);
  }
  if ('hfProxy' in patch || 'netProxy' in patch) {
    const raw = 'netProxy' in patch ? patch.netProxy : patch.hfProxy;
    const px = String(raw || '').trim();
    if (px && !/^https?:\/\/[^\s]+$/i.test(px) && !/^[a-zA-Z0-9.-]+:[0-9]{2,5}$/.test(px)) {
      return fail('代理地址格式示例：http://127.0.0.1:7890');
    }
    // v3.8：统一代理写入 netProxy，并同步旧键 hfProxy 供模型下载复用
    value.hfProxy = px.slice(0, 300);
    value.netProxy = px.slice(0, 300);
  }
  if ('engineDownloadSource' in patch) {
    if (!['official', 'custom'].includes(patch.engineDownloadSource)) return fail('引擎下载源选项无效');
    value.engineDownloadSource = patch.engineDownloadSource;
  }
  // v3.9：解析单个自定义加速源（供单源兼容字段与多源列表复用）
  const normalizeEngineCustomSource = (raw) => {
    const s = String(raw || '').trim();
    if (!s) return { ok: true, value: '' };
    if (!/^https?:\/\/[^\s]+$/i.test(s)) return { ok: false, message: '自定义加速源需以 https:// 开头，例如 https://gh-proxy.com' };
    let u;
    try {
      u = new URL(s.includes('{url}') ? s.replace('{url}', 'placeholder') : s);
    } catch {
      return { ok: false, message: '自定义加速源地址格式无效' };
    }
    const host = String(u.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    const local = host === 'localhost' || host === '::1' || host === '0.0.0.0' || /^127(?:\.\d{1,3}){3}$/.test(host);
    if (u.password) return { ok: false, message: '自定义加速源地址不应包含账号密码' };
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
      return { ok: false, message: '自定义加速源仅允许 https://（本机调试允许 http://127.0.0.1 或 localhost）' };
    }
    return { ok: true, value: s.replace(/\/+$/, '').slice(0, 300) };
  };
  if ('engineCustomSources' in patch) {
    const raw = patch.engineCustomSources;
    let items;
    if (Array.isArray(raw)) items = raw;
    else if (typeof raw === 'string') items = raw.split(/\r?\n/);
    else return fail('自定义加速源列表格式无效');
    const nonEmpty = items.map((x) => String(x == null ? '' : x).trim()).filter(Boolean);
    if (nonEmpty.length > 3) return fail('自定义加速源最多填写 3 个');
    const list = [];
    for (let i = 0; i < nonEmpty.length; i++) {
      const one = normalizeEngineCustomSource(nonEmpty[i]);
      if (!one.ok) return fail(nonEmpty.length > 1 ? `第 ${i + 1} 个自定义加速源无效：${one.message}` : one.message);
      if (one.value && !list.includes(one.value)) list.push(one.value);
    }
    value.engineCustomSources = list;
    value.engineCustomSource = list[0] || '';
  } else if ('engineCustomSource' in patch) {
    const one = normalizeEngineCustomSource(patch.engineCustomSource);
    if (!one.ok) return fail(one.message);
    value.engineCustomSource = one.value;
    value.engineCustomSources = one.value ? [one.value] : [];
  }
  if ('hfToken' in patch) {
    const tk = String(patch.hfToken || '').trim();
    if (/\s/.test(tk)) return fail('HF Token 内不应包含空格或换行');
    value.hfToken = tk.slice(0, 200);
  }
  if ('ffmpegPath' in patch) {
    const p = String(patch.ffmpegPath || '').trim();
    if (p.length > 500 || /[\r\n]/.test(p)) return fail('ffmpeg 路径过长或包含非法字符');
    value.ffmpegPath = p;
  }
  if ('whisperExe' in patch) {
    const p = String(patch.whisperExe || '').trim();
    if (p.length > 500 || /[\r\n]/.test(p)) return fail('whisper-cli 路径过长或包含非法字符');
    value.whisperExe = p;
  }
  if ('whisperModel' in patch) {
    const v = String(patch.whisperModel || '').trim().toLowerCase();
    if (!['base-q5_1', 'small-q5_1'].includes(v)) return fail('转写模型仅支持 base-q5_1 或 small-q5_1');
    value.whisperModel = v;
  }
  return { ok: true, message: '', value };
}

function sanitizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = { ...DEFAULT_SETTINGS };
  const port = Number(src.port);
  if (Number.isInteger(port) && port >= 1024 && port <= 65535) out.port = port;
  if (typeof src.modelsDir === 'string') out.modelsDir = src.modelsDir;
  if (typeof src.llamaExe === 'string') out.llamaExe = src.llamaExe;
  // 其余键逐字段独立校验：某一项损坏只回退该项默认值，不牵连其他合法配置
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (key === 'port' || key === 'modelsDir' || key === 'llamaExe') continue;
    if (!(key in src)) continue;
    const r = validateSettingsPatch({ [key]: src[key] });
    if (r.ok && key in r.value) Object.assign(out, r.value);
  }
  // v3.9：兼容旧单源字段；无任何有效自定义源时回退官方直连
  if (!Array.isArray(out.engineCustomSources)) out.engineCustomSources = [];
  if (!out.engineCustomSources.length && out.engineCustomSource) out.engineCustomSources = [out.engineCustomSource];
  if (out.engineCustomSource !== (out.engineCustomSources[0] || '')) out.engineCustomSource = out.engineCustomSources[0] || '';
  if (out.engineDownloadSource === 'custom' && !out.engineCustomSources.length) out.engineDownloadSource = 'official';
  // 旧配置兼容：settings.json 只有 thinkingMode（default/off）时迁移为 thinkingLevel
  if ((src.thinkingLevel === undefined || src.thinkingLevel === null || src.thinkingLevel === '') && 'thinkingMode' in src) {
    const legacy = validateSettingsPatch({ thinkingMode: src.thinkingMode });
    if (legacy.ok && legacy.value.thinkingLevel) out.thinkingLevel = legacy.value.thinkingLevel;
  }
  return out;
}

function loadSettings() {
  try {
    settings = sanitizeSettings(JSON.parse(fs.readFileSync(settingsFile(), 'utf8')));
  } catch {
    /* 首次运行没有设置文件 */
  }
}

function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2), 'utf8');
  } catch (err) {
    pushLog(`保存设置失败：${err.message}`, 'warn');
  }
}

// ---------------------------------------------------------------------------
// 外观主题（第三轮 B · 2026-12-31）：light | dark | system
//   · nativeTheme.themeSource 决定 Chromium 的 prefers-color-scheme（渲染层 matchMedia 同步感知）
//   · 主窗口 backgroundColor 跟随解析后的主题，避免缩放 / 首帧露白底
//   · preload 通过 theme:sync 同步拿首帧解析结果（theme-boot.js 写 html[data-theme] 防闪烁）
// ---------------------------------------------------------------------------
const THEME_MODES = ['light', 'dark', 'system'];
const THEME_LABELS = { light: '浅色', dark: '深色', system: '跟随系统' };
const THEME_WINDOW_BG = { light: '#eef2f0', dark: '#121516' }; // 与 tokens.css --pd-bg 两套取值一致

function normalizedThemeMode() {
  return THEME_MODES.includes(settings.theme) ? settings.theme : 'light';
}

/** 'light' | 'dark'：system 时取系统当前外观（nativeTheme.shouldUseDarkColors 会尊重 themeSource） */
function resolvedTheme() {
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
}

/** 把 settings.theme 写进 nativeTheme，并同步主窗口底色。app ready 后调用。 */
function applyNativeTheme() {
  const mode = normalizedThemeMode();
  try {
    nativeTheme.themeSource = mode;
  } catch {
    /* 极老系统不支持时退回默认 light */
  }
  const bg = THEME_WINDOW_BG[resolvedTheme()] || THEME_WINDOW_BG.light;
  if (win && !win.isDestroyed()) {
    try {
      win.setBackgroundColor(bg);
    } catch {
      /* 窗口销毁竞态忽略 */
    }
  }
}

// ---------------------------------------------------------------------------
// 运行状态
// ---------------------------------------------------------------------------

const state = {
  status: 'stopped', // stopped | starting | running | stopping | error
  port: DEFAULT_PORT,
  pid: null,
  external: false,
  url: '',
  message: '',
  startedAt: 0
};

function currentState() {
  return { ...state, canStop: !!child, llamaVersion };
}

function broadcastState() {
  if (win && !win.isDestroyed()) win.webContents.send('llama:state', currentState());
}

function setState(patch) {
  Object.assign(state, patch);
  broadcastState();
}

const baseUrl = (port) => `http://${HOST}:${port}`;

// ---------------------------------------------------------------------------
// 日志
// ---------------------------------------------------------------------------

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const stripAnsi = (s) => String(s).replace(ANSI_RE, '');

// v3.6.3：mmap+mlock 内存不足时 llama.cpp（src/llama-mmap.cpp raw_lock/grow_to）会锁定失败并置 failed_already，自动退回普通 mmap，不中断服务。
// 真实日志有三种形态：① 第 2 次 VirtualLock 仍失败 →「warning: failed to VirtualLock N-byte buffer …」；
// ② 首次 VirtualLock 失败后调大工作集也失败 →「warning: SetProcessWorkingSetSize failed: …」（真机复现于内存被占用 16GB 时）；
// ③「warning: GetProcessWorkingSetSize failed: …」。三者都表示 mlock 未生效，统一识别。
// 每个服务进程只提示一次：补一条中文警告日志 + 通知渲染层弹一次提示（不打断对话）。
const LOCK_FALLBACK_RE = /failed to VirtualLock|(?:Get|Set)ProcessWorkingSetSize failed/i;
const LOCK_FALLBACK_HINT =
  '⚠ 内存不足：模型未能全部锁定在物理内存（mmap+mlock 已自动回退为普通 mmap，服务不会中断），生成速度可能下降。建议关闭占用内存的大程序后重启服务，或在「运行参数 → 模型载入方式」临时改用「仅内存映射（mmap）」以消除该警告。';
let lockFallbackNotified = false;

function ensureLogFile() {
  if (logFile) return;
  try {
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    logFile = path.join(dir, 'llama-server.log');
    try {
      if (fs.statSync(logFile).size > 4 * 1024 * 1024) fs.renameSync(logFile, `${logFile}.old`);
    } catch {
      /* 文件还不存在 */
    }
  } catch {
    /* 写不了日志文件也不影响主流程 */
  }
}

function pushLog(line, level = 'info') {
  const entry = { time: Date.now(), line: String(line), level };
  logBuffer.push(entry);
  if (logBuffer.length > MAX_LOG_LINES) logBuffer.splice(0, logBuffer.length - MAX_LOG_LINES);
  if (win && !win.isDestroyed()) win.webContents.send('llama:log', entry);
  ensureLogFile();
  if (logFile) {
    try {
      const t = new Date(entry.time).toLocaleTimeString('zh-CN', { hour12: false });
      fs.appendFileSync(logFile, `[${t}] ${entry.line}\n`, 'utf8');
    } catch {
      /* 忽略 */
    }
  }
}

function classifyLlamaLine(line) {
  if (/\sE\s|\berror\b|\bfailed\b|\bfatal\b|exception/i.test(line)) return 'error';
  if (/\sW\s|\bwarn(ing)?\b/i.test(line)) return 'warn';
  return 'info';
}

/** 把可读流按行切开（兼容 \r\n、\n、\r 进度行） */
function attachLineReader(stream, onLine) {
  if (!stream) return;
  let rest = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    rest += chunk;
    let m;
    while ((m = /\r\n|\n|\r/.exec(rest)) !== null) {
      const line = stripAnsi(rest.slice(0, m.index)).replace(/\s+$/, '');
      rest = rest.slice(m.index + m[0].length);
      if (line) onLine(line);
    }
    if (rest.length > 16384) {
      onLine(stripAnsi(rest).slice(0, 2000));
      rest = '';
    }
  });
  stream.on('end', () => {
    const tail = stripAnsi(rest).trim();
    if (tail) onLine(tail);
    rest = '';
  });
}

// ---------------------------------------------------------------------------
// llama.exe 定位 / 版本
// ---------------------------------------------------------------------------

function llamaCandidates() {
  const list = [];
  if (settings.llamaExe) list.push({ exe: settings.llamaExe, source: 'custom' });
  // v3.7：可通过环境变量指定内置引擎目录（便携部署 / 自动化测试隔离用），优先于默认内置路径
  if (process.env.LLAMA_LAUNCHER_ENGINE_DIR) {
    list.push({ exe: path.join(process.env.LLAMA_LAUNCHER_ENGINE_DIR, 'llama.exe'), source: 'bundled' });
  }
  if (app.isPackaged) {
    list.push({ exe: path.join(process.resourcesPath, 'llama', 'llama.exe'), source: 'bundled' });
  } else {
    list.push({ exe: path.join(__dirname, '..', 'vendor', 'llama', 'llama.exe'), source: 'bundled' });
    list.push({ exe: path.join(__dirname, '..', '..', 'llama.exe'), source: 'bundled' });
  }
  return list;
}

function resolveLlama() {
  for (const c of llamaCandidates()) {
    try {
      if (c.exe && fs.existsSync(c.exe)) return c;
    } catch {
      /* 忽略无效路径 */
    }
  }
  return null;
}

function probeLlamaVersion(exe) {
  return new Promise((resolve) => {
    try {
      execFile(exe, ['--version'], { cwd: path.dirname(exe), windowsHide: true, timeout: 8000 }, (err, stdout, stderr) => {
        const text = `${stdout || ''}\n${stderr || ''}`;
        const m = text.match(/version:\s*(.+)/i);
        // 非零退出视为探测失败，避免异常 exe 仅凭输出一行文字被当正常引擎
        resolve(m && !err ? m[1].trim() : '');
      });
    } catch {
      resolve('');
    }
  });
}

function buildTag(versionText) {
  const m = /build\s*(\d+)/i.exec(versionText || '');
  if (m) return `b${m[1]}`;
  return versionText ? versionText.split(/\s+/)[0] : '';
}

// ---------------------------------------------------------------------------
// 模型目录
// ---------------------------------------------------------------------------

function listGgufFilesInDir(dirPath) {
  try {
    return fs
      .readdirSync(dirPath, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.gguf$/i.test(e.name))
      .map((e) => {
        let size = 0;
        try {
          size = fs.statSync(path.join(dirPath, e.name)).size;
        } catch {
          /* 忽略 */
        }
        return { name: e.name, size };
      });
  } catch {
    return [];
  }
}

const modelMetaCache = new Map(); // filePath::size -> { nativeCtx, thinkingProfile }

function fallbackThinkingProfile() {
  return Doc.detectThinkingProfile('');
}

function readGroupModelMeta(filePath) {
  const fallback = { nativeCtx: 0, thinkingProfile: fallbackThinkingProfile() };
  if (!filePath) return fallback;
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const size = fs.statSync(filePath).size;
    const key = `${filePath}::${size}`;
    if (modelMetaCache.has(key)) return modelMetaCache.get(key);
    let nctx = 0;
    let thinkingProfile = fallbackThinkingProfile();
    const h = Doc.readGgufHeaderFile(filePath);
    if (h && h.ok) {
      nctx = Number((h.extra && h.extra.contextLength) || 0);
      if (!(nctx > 0) && h.scalarKV) {
        for (const [k, v] of Object.entries(h.scalarKV)) {
          if (/\.context_length$/.test(k) && Number(v) > 0) {
            nctx = Number(v);
            break;
          }
        }
      }
      const tpl = h.extra && typeof h.extra.chatTemplate === 'string' ? h.extra.chatTemplate : '';
      if (tpl.trim()) {
        thinkingProfile = Doc.detectThinkingProfile(tpl);
      } else if (h.extra && h.extra.chatTemplateTruncated) {
        thinkingProfile = {
          ...thinkingProfile,
          note: '模型模板超过读取上限，未完整解析，仅提供 跟随/不思考 两档'
        };
      }
    }
    if (!Number.isInteger(nctx) || nctx <= 0) nctx = 0;
    const meta = { nativeCtx: nctx, thinkingProfile };
    modelMetaCache.set(key, meta);
    return meta;
  } catch {
    return fallback;
  }
}

function readGroupNativeCtx(filePath) {
  return readGroupModelMeta(filePath).nativeCtx;
}

function buildStandaloneGroups(files, containerDir, relDir, subDirName) {
  const groups = [];
  for (const f of files) {
    if (Doc.isNonStandaloneFileName(f.name)) continue;
    const s = Doc.parseShardName(f.name);
    const prefix = s.isShard ? f.name.replace(/-\d{5}-of-\d{5}\.gguf$/i, '') : '';
    const shardRe = s.isShard ? new RegExp(`^${escapeRegExp(prefix)}-(\\d{5})-of-${String(s.total).padStart(5, '0')}\\.gguf$`, 'i') : null;
    const groupFiles = (shardRe ? files.filter((x) => shardRe.test(x.name)) : [f]).slice();
    groupFiles.sort((a, b) => a.name.localeCompare(b.name));
    const firstShard = groupFiles.find((x) => { const p = Doc.parseShardName(x.name); return !p.isShard || p.index === 1; }) || groupFiles[0] || f;
    const totalBytes = groupFiles.reduce((acc, x) => acc + (x.size || 0), 0);
    const stem = firstShard.name.replace(/\.gguf$/i, '');
    const fullFirstPath = path.join(containerDir, firstShard.name);
    const modelMeta = readGroupModelMeta(fullFirstPath);
    groups.push({
      id: stem,
      name: firstShard.name,
      baseId: stem,
      size: totalBytes,
      firstShardSize: firstShard.size,
      shardCount: s.isShard ? s.total : 1,
      isShard: s.isShard,
      presentShards: groupFiles.length,
      dir: containerDir,
      relDir: relDir || '',
      filePath: fullFirstPath,
      inSubdir: !!relDir,
      nativeCtx: modelMeta.nativeCtx,
      thinkingProfile: modelMeta.thinkingProfile
    });
  }
  // 按整套体积从大到小排序后，去重（同组只保留一次）
  const uniq = [];
  const seen = new Set();
  for (const g of groups.sort((a, b) => b.size - a.size || a.name.localeCompare(b.name))) {
    if (seen.has(g.baseId)) continue;
    seen.add(g.baseId);
    uniq.push(g);
  }
  // llama.cpp router 规则：子目录下的模型以「子目录名」作为模型 id（取目录内体积最大的主模型组）
  if (subDirName && uniq.length) {
    uniq[0].routerId = subDirName;
    uniq[0].id = subDirName;
  }
  return uniq;
}

function scanModels() {
  const emptyShape = (exists, extra = {}) => ({ dir: (settings.modelsDir || '').trim(), exists, files: [], groups: [], mmprojCount: 0, hiddenShardCount: 0, ...extra });
  const dir = (settings.modelsDir || '').trim();
  if (!dir) return emptyShape(false);
  if (!fs.existsSync(dir)) return emptyShape(false);
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return emptyShape(true, { unreadable: true });
  }

  let mmprojCount = 0;
  let hiddenShardCount = 0;
  const countAccessory = (name) => {
    if (!Doc.isNonStandaloneFileName(name)) return;
    if (/^mmproj[-_.]/i.test(name) || /[-_.]mmproj[-_.]/i.test(name)) mmprojCount += 1;
    else hiddenShardCount += 1;
  };

  const rootFiles = entries
    .filter((e) => e.isFile() && /\.gguf$/i.test(e.name))
    .map((e) => {
      let size = 0;
      try { size = fs.statSync(path.join(dir, e.name)).size; } catch { /* 忽略 */ }
      return { name: e.name, size };
    });
  rootFiles.forEach((f) => countAccessory(f.name));
  const groups = buildStandaloneGroups(rootFiles, dir, '', '');

  // 与 llama.cpp router --models-dir 一致：一级子目录内的 GGUF 也会被收录，模型 id 为子目录名
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const subPath = path.join(dir, e.name);
    const subFiles = listGgufFilesInDir(subPath);
    if (!subFiles.length) continue;
    subFiles.forEach((f) => countAccessory(f.name));
    groups.push(...buildStandaloneGroups(subFiles, subPath, e.name, e.name));
  }
  groups.sort((a, b) => b.size - a.size);

  const files = rootFiles.map((f) => ({ name: f.name, size: f.size })).sort((a, b) => b.size - a.size);
  return { dir, exists: true, files, groups, mmprojCount, hiddenShardCount };
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------------------------------------------------------------------------
// 硬件探测 / llama.dll 支持架构白名单 / 模型体检
// ---------------------------------------------------------------------------

let hwCache = null;
let hwCacheAt = 0;
let archCache = { key: '', set: null };

/** 查询 CPU 物理核心数（Windows 用 CIM；失败时回退到逻辑核数的一半）。仅用于性能提示与线程数校验。 */
function detectPhysicalCores(cpus) {
  const logical = Math.max(1, (cpus && cpus.length) || 1);
  if (process.platform !== 'win32') return Promise.resolve(logical);
  return new Promise((resolve) => {
    try {
      const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const cmd = '(Get-CimInstance Win32_Processor | Measure-Object -Property NumberOfCores -Sum).Sum';
      execFile(ps, ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true, timeout: 4000 }, (err, stdout) => {
        const n = parseInt(String(stdout || '').trim(), 10);
        resolve(!err && Number.isInteger(n) && n >= 1 && n <= logical ? n : Math.max(1, Math.ceil(logical / 2)));
      });
    } catch {
      resolve(Math.max(1, Math.ceil(logical / 2)));
    }
  });
}

async function probeHardware(force = false) {
  if (!force && hwCache && Date.now() - hwCacheAt < 60000) return hwCache;
  const ramTotalBytes = os.totalmem();
  const cpus = os.cpus() || [];
  const cpuName = cpus.length && cpus[0] ? cpus[0].model.trim() : '';
  const physicalCores = await detectPhysicalCores(cpus);
  let gpuName = '';
  let gpuBackend = '';
  let vramTotalMiB = 0;
  let vramFreeMiB = 0;
  const devices = [];

  const r = resolveLlama();
  const serverExe = r ? path.join(path.dirname(r.exe), 'llama-server.exe') : '';
  if (serverExe && fs.existsSync(serverExe)) {
    const out = await new Promise((resolve) => {
      execFile(serverExe, ['--list-devices'], { cwd: path.dirname(serverExe), windowsHide: true, timeout: 8000 }, (err, stdout, stderr) => {
        resolve(`${stdout || ''}\n${stderr || ''}`);
      });
    });
    const re = /([A-Za-z]+)(\d+):\s*(.+?)\s*\((\d+)\s*MiB,\s*(\d+)\s*MiB\s*free\)/g;
    let m;
    while ((m = re.exec(out)) !== null) {
      devices.push({
        backend: m[1],
        index: Number(m[2]),
        name: m[3].trim(),
        totalMiB: Number(m[4]),
        freeMiB: Number(m[5])
      });
    }
    // 优先选显存最大的设备（如独显 A770 优先于核显）
    const best = devices.slice().sort((a, b) => b.totalMiB - a.totalMiB)[0];
    if (best) {
      gpuName = best.name;
      gpuBackend = best.backend;
      vramTotalMiB = best.totalMiB;
      vramFreeMiB = best.freeMiB;
    }
  }

  hwCache = {
    gpuName, gpuBackend, vramTotalMiB, vramFreeMiB, ramTotalBytes, cpuName,
    physicalCores, logicalCores: cpus.length, devices
  };
  hwCacheAt = Date.now();
  return hwCache;
}

function getSupportedArchs() {
  const r = resolveLlama();
  const dllPath = r ? path.join(path.dirname(r.exe), 'llama.dll') : '';
  let key = 'fallback';
  try {
    if (dllPath && fs.existsSync(dllPath)) {
      const st = fs.statSync(dllPath);
      key = `${dllPath}:${st.size}:${Math.round(st.mtimeMs)}`;
    }
  } catch {
    key = 'fallback';
  }
  if (archCache.set && archCache.key === key) return archCache.set;

  const set = new Set();
  if (key !== 'fallback') {
    try {
      const buf = fs.readFileSync(dllPath);
      const knownLower = new Set(
        Doc.KNOWN_ARCHITECTURES.map((a) => String(a).toLowerCase()).filter((a) => a !== 'qwen4exp_ple')
      );
      const isIdentCode = (ch) =>
        (ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95;
      for (const arch of knownLower) {
        const needle = Buffer.from(`${arch}\0`, 'ascii');
        let pos = buf.indexOf(needle, 0);
        let found = false;
        while (pos !== -1) {
          const prev = pos > 0 ? buf[pos - 1] : 0;
          if (!isIdentCode(prev)) {
            found = true;
            break;
          }
          // MSVC /GF 会把后缀相同的字符串字面量合并存储（如 "qwen2\0" 合并进 "rwkv6qwen2\0"）：
          // 回溯完整标识符，若它本身也是一个已知架构名，则判定为合法的后缀合并字面量而非子串误匹配。
          let start = pos;
          while (start > 0 && isIdentCode(buf[start - 1])) start -= 1;
          const fullToken = buf.subarray(start, pos + arch.length).toString('ascii').toLowerCase();
          if (knownLower.has(fullToken)) {
            found = true;
            break;
          }
          pos = buf.indexOf(needle, pos + 1);
        }
        if (found) set.add(arch);
      }
    } catch (err) {
      pushLog(`读取 llama.dll 架构列表失败，使用内置白名单：${err.message}`, 'warn');
    }
  }
  if (set.size < 10) {
    for (const a of Doc.KNOWN_ARCHITECTURES) if (a !== 'qwen4exp_ple') set.add(a);
  }
  archCache = { key, set };
  return set;
}

function getCombinedLogsText() {
  let fileTail = '';
  try {
    if (logFile && fs.existsSync(logFile)) {
      const st = fs.statSync(logFile);
      const readLen = Math.min(st.size, 384 * 1024);
      const fd = fs.openSync(logFile, 'r');
      try {
        const buf = Buffer.alloc(readLen);
        fs.readSync(fd, buf, 0, readLen, st.size - readLen);
        fileTail = buf.toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    /* 忽略日志读取失败 */
  }
  const memLogs = logBuffer.slice(-500).map((l) => l.line).join('\n');
  return `${fileTail}\n${memLogs}`;
}

async function diagnoseModelReport(opts = {}) {
  const hw = await probeHardware();
  const supportedArchs = getSupportedArchs();
  const dir = (settings.modelsDir || '').trim();
  const modelId = String(opts.modelId || '').trim();
  let fp = typeof opts.filePath === 'string' ? opts.filePath.trim() : '';
  if (fp && !path.isAbsolute(fp) && dir) fp = path.join(dir, fp);
  if (fp && !/\.gguf$/i.test(fp)) fp = `${fp}.gguf`;

  // 若显式路径不存在或未给路径，按 router 一致的规则在磁盘分组里精确匹配（支持子目录名如 Q4_K_M）
  const needFallback = !fp || !fs.existsSync(fp);
  if (needFallback && dir) {
    const sc = scanModels();
    const midLower = modelId.toLowerCase();
    const fnameLower = String(opts.fileName || '').toLowerCase();
    const found = (sc.groups || []).find(
      (g) =>
        (midLower && (g.id.toLowerCase() === midLower || g.baseId.toLowerCase() === midLower)) ||
        (midLower && (g.name.toLowerCase() === midLower || g.name.toLowerCase() === `${midLower}.gguf`)) ||
        (fnameLower && g.name.toLowerCase() === fnameLower)
    );
    if (found && found.filePath) {
      fp = found.filePath;
    } else if (!fp && midLower) {
      const exact = path.join(dir, modelId.toLowerCase().endsWith('.gguf') ? modelId : `${modelId}.gguf`);
      fp = exact;
    }
  } else if (!fp && modelId) {
    if (/\.gguf$/i.test(modelId) && path.isAbsolute(modelId)) fp = modelId;
    else if (dir) fp = path.join(dir, /\.gguf$/i.test(modelId) ? modelId : `${modelId}.gguf`);
  }

  let header = null;
  let fileSize = 0;
  let fileName = fp ? path.basename(fp) : `${modelId || '未知模型'}.gguf`;
  if (fp && fs.existsSync(fp)) {
    try {
      fileSize = fs.statSync(fp).size;
      header = Doc.readGgufHeaderFile(fp);
    } catch {
      header = { ok: false, kind: 'unreadable', error: '文件无法读取（可能被占用或权限不足）' };
    }
  } else if (fp) {
    fileName = path.basename(fp);
  }

  // 分片完整性必须对照「模型文件所在的那个目录」，而不是固定看 modelsDir 根目录
  const containerDir = fp ? path.dirname(fp) : dir;
  const dirFiles = containerDir && fs.existsSync(containerDir) ? listGgufFilesInDir(containerDir) : [];
  const shardCheck = Doc.checkShards(fileName, dirFiles.map((x) => x.name));
  // 多分片模型的显存评估按整套权重总和计算（而不只是首分片大小）
  if (shardCheck.isShard && containerDir) {
    const prefix = fileName.replace(/-\d{5}-of-\d{5}\.gguf$/i, '');
    const shardRe = new RegExp(`^${escapeRegExp(prefix)}-\\d{5}-of-${String(shardCheck.total).padStart(5, '0')}\\.gguf$`, 'i');
    const sum = dirFiles.filter((x) => shardRe.test(x.name)).reduce((acc, x) => acc + (x.size || 0), 0);
    if (sum > 0) fileSize = sum;
  }
  const rep = Doc.buildDiagnosis({
    modelId: modelId || fileName.replace(/\.gguf$/i, ''),
    fileName,
    fileSize,
    header,
    shardCheck,
    logsText: getCombinedLogsText(),
    supportedArchs,
    hardware: hw,
    modelStatus: opts.modelStatus || 'unloaded'
  });
  return { ...rep, filePath: fp && fs.existsSync(fp) ? fp : '' };
}

async function scanAllModelsHealth() {
  const sc = scanModels();
  const hw = await probeHardware();
  const supportedArchs = getSupportedArchs();
  const dir = sc.dir;
  const exists = !!sc.exists;
  const dirCache = new Map();
  const namesInDir = (d) => {
    if (!d || !fs.existsSync(d)) return [];
    if (!dirCache.has(d)) dirCache.set(d, listGgufFilesInDir(d).map((x) => x.name));
    return dirCache.get(d);
  };
  const items = [];
  for (const g of (sc.groups || []).slice(0, 100)) {
    const fp = g.filePath || path.join(g.dir || dir, g.name);
    if (!fs.existsSync(fp)) continue;
    const header = Doc.readGgufHeaderFile(fp);
    const shardCheck = Doc.checkShards(g.name, namesInDir(path.dirname(fp)));
    const rep = Doc.buildDiagnosis({
      modelId: g.id || g.baseId,
      fileName: g.name,
      fileSize: g.size,
      header,
      shardCheck,
      logsText: '', // 批量静态体检只看文件自身状态，不把别的模型报错日志串扰过来
      supportedArchs,
      hardware: hw,
      modelStatus: 'unloaded'
    });
    items.push({
      ...rep,
      baseId: g.baseId,
      inSubdir: !!g.inSubdir,
      relDir: g.relDir || '',
      filePath: fp,
      shardCount: g.shardCount,
      presentShards: g.presentShards
    });
  }
  const okCount = items.filter((x) => x.severity === 'ok').length;
  const warnCount = items.filter((x) => x.severity === 'warning').length;
  const errorCount = items.filter((x) => x.severity === 'error').length;
  return {
    ok: true,
    dir,
    exists,
    total: items.length,
    okCount,
    warnCount,
    errorCount,
    mmprojCount: sc.mmprojCount || 0,
    hiddenShardCount: sc.hiddenShardCount || 0,
    items,
    hardware: hw,
    supportedArchsCount: supportedArchs.size
  };
}

// ---------------------------------------------------------------------------
// 健康检查
// ---------------------------------------------------------------------------

function checkHealth(port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const req = http.get({ host: HOST, port, path: '/health', timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        if (body.length < 2048) body += c;
      });
      res.on('end', () => {
        let status = '';
        try {
          status = JSON.parse(body).status || '';
        } catch {
          /* 非 JSON */
        }
        resolve({
          reachable: true,
          code: res.statusCode,
          ok: res.statusCode === 200 && status === 'ok',
          status
        });
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ reachable: false, code: 0, ok: false, status: 'timeout' });
    });
    req.on('error', () => resolve({ reachable: false, code: 0, ok: false, status: 'down' }));
  });
}

function stopHealthLoop() {
  if (healthTimer) {
    clearInterval(healthTimer);
    healthTimer = null;
  }
  healthFails = 0;
}

function startHealthLoop() {
  stopHealthLoop();
  healthTimer = setInterval(async () => {
    if (state.status !== 'starting' && state.status !== 'running') {
      stopHealthLoop();
      return;
    }
    const port = state.port || DEFAULT_PORT;
    const h = await checkHealth(port, 1200);
    if (state.status === 'starting' && h.ok) {
      setState({
        status: 'running',
        startedAt: Date.now(),
        message: state.external ? state.message : '服务已就绪',
        url: baseUrl(port)
      });
      pushLog(`服务已就绪 · ${baseUrl(port)}`, 'ok');
      healthFails = 0;
    } else if (state.status === 'running') {
      if (h.ok) {
        healthFails = 0;
      } else {
        healthFails += 1;
        if (healthFails >= 4 && state.external) {
          stopHealthLoop();
          pushLog('外部 llama 服务已失去响应，状态恢复为待机。', 'warn');
          setState({ status: 'stopped', external: false, url: '', message: '', pid: null, startedAt: 0 });
        }
      }
    }
  }, 700);
}

// ---------------------------------------------------------------------------
// 启动 / 停止 / 重启
// ---------------------------------------------------------------------------

/** 解析实际传给 -c 的上下文：正整数直接用；0（模型原生）解析为目录内最大模型组的 GGUF nativeCtx，回退 16384 */
function resolveEffectiveCtxSize() {
  if (Number.isInteger(settings.ctxSize) && settings.ctxSize > 0) return settings.ctxSize;
  try {
    const groups = (scanModels().groups || []).slice().sort((a, b) => (b.size || 0) - (a.size || 0));
    for (const g of groups) {
      const nc = Number(g.nativeCtx);
      if (Number.isInteger(nc) && nc >= 1024) return nc;
    }
  } catch {
    /* 扫描失败时走安全回退 */
  }
  return 16384;
}

/** 生成 router 的 `--models-preset` 文件：只为无歧义的多模态模型绑定 mmproj；无配对时返回 null（不传该参数） */
function prepareModelsPreset() {
  const file = path.join(app.getPath('userData'), 'models-preset.ini');
  try {
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch {
    /* 清理旧预设失败不阻塞启动 */
  }
  const modelsDir = (settings.modelsDir || '').trim();
  if (!modelsDir || !fs.existsSync(modelsDir)) return null;
  try {
    const scan = scanModels();
    const projectors = discoverMmprojFiles(modelsDir);
    const built = buildModelsPresetIni(scan.groups || [], projectors);
    if (!built.sections.length) {
      if (built.skipped.length && projectors.length) {
        pushLog(`发现 ${projectors.length} 个 mmproj，但无法无歧义绑定到主模型（${built.skipped.map((s) => s.id).join('、')}），按纯文本启动。`, 'sys');
      }
      return null;
    }
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, built.ini, 'utf8');
    fs.renameSync(tmp, file);
    pushLog(`已生成视觉模型预设：${built.sections.map((s) => `${s.id} ← ${path.basename(s.mmprojPath)}`).join('；')}`, 'sys');
    if (built.skipped.length) {
      pushLog(`未绑定 mmproj 的模型：${built.skipped.map((s) => `${s.id}（${s.reason}）`).join('、')}`, 'info');
    }
    return file;
  } catch (err) {
    pushLog(`生成视觉模型预设失败：${(err && err.message) || err}（继续按纯文本模型启动）`, 'error');
    return null;
  }
}

function buildServeArgs(port, modelsPresetPath = '') {
  const args = ['serve', '--host', HOST, '--port', String(port)];
  const modelsDir = (settings.modelsDir || '').trim();
  if (modelsDir && fs.existsSync(modelsDir)) args.push('--models-dir', modelsDir);
  if (modelsPresetPath && fs.existsSync(modelsPresetPath)) args.push('--models-preset', modelsPresetPath);
  // 始终传明确正整数 -c：杜绝不传 -c 时 router 按默认拆成 n_ctx_slot = 4096
  args.push('-c', String(resolveEffectiveCtxSize()));
  args.push('-np', String(settings.parallelSlots != null ? settings.parallelSlots : 1));
  if (settings.gpuLayers && settings.gpuLayers !== 'auto') args.push('-ngl', String(settings.gpuLayers));
  args.push('-fa', String(settings.flashAttn || 'on'));
  if (settings.kvCacheType && settings.kvCacheType !== 'f16') {
    args.push('-ctk', String(settings.kvCacheType), '-ctv', String(settings.kvCacheType));
  }
  // 显存装不下的权重默认走 mmap（按需从硬盘读）；none 整块载入内存，避免页缓存被挤出后逐 token 落盘拖慢（MoE 模型尤甚）
  if (settings.loadMode && settings.loadMode !== 'auto') {
    args.push('-lm', String(settings.loadMode));
  }
  if (settings.threads > 0) args.push('-t', String(settings.threads));
  if (settings.threadsBatch > 0) args.push('-tb', String(settings.threadsBatch));
  if (settings.batchSize !== 2048) args.push('-b', String(settings.batchSize));
  if (settings.ubatchSize !== 512) args.push('-ub', String(settings.ubatchSize));
  args.push(settings.reasoningPreserve ? '--reasoning-preserve' : '--no-reasoning-preserve');
  return args;
}

async function startServer() {
  if (startingLock) return currentState();
  if (state.status === 'running' || state.status === 'starting' || state.status === 'stopping') return currentState();

  const resolved = resolveLlama();
  if (!resolved) {
    pushLog('未找到 llama.exe：请到「设置」里指定 llama.exe 的位置。', 'error');
    setState({ status: 'error', message: '未找到 llama.exe，请到设置里指定路径', url: '', pid: null });
    return currentState();
  }

  const port = settings.port || DEFAULT_PORT;

  // 端口上是否已经有 llama 服务（上次启动的残留或手动起的）
  const probe = await checkHealth(port, 700);
  if (probe.ok || (probe.reachable && /loading/i.test(probe.status || ''))) {
    setState({
      status: 'running',
      external: true,
      port,
      pid: null,
      url: baseUrl(port),
      startedAt: Date.now(),
      message: `检测到 ${port} 端口已有 llama 服务，已直接接管`
    });
    pushLog(`检测到 ${baseUrl(port)} 已有 llama 服务在运行（非本客户端启动），直接接管。`, 'info');
    startHealthLoop();
    return currentState();
  }
  if (probe.reachable) {
    pushLog(`端口 ${port} 已被其他程序占用（HTTP ${probe.code}），请在「设置」里换一个端口。`, 'error');
    setState({ status: 'error', port, pid: null, url: '', message: `端口 ${port} 被其他程序占用`, startedAt: 0 });
    return currentState();
  }

  const presetPath = prepareModelsPreset();
  const args = buildServeArgs(port, presetPath);

  startingLock = true;
  setState({
    status: 'starting',
    external: false,
    port,
    pid: null,
    url: baseUrl(port),
    message: '正在拉起 llama 服务…',
    startedAt: 0
  });
  pushLog(`$ "${resolved.exe}" ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`, 'cmd');

  let proc;
  try {
    proc = spawn(resolved.exe, args, {
      cwd: path.dirname(resolved.exe),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (err) {
    startingLock = false;
    pushLog(`启动失败：${err.message}`, 'error');
    setState({ status: 'error', message: '无法创建 llama 进程', url: '', pid: null });
    return currentState();
  }

  lockFallbackNotified = false;
  child = proc;
  setState({ pid: proc.pid });
  pushLog(`已创建进程 PID ${proc.pid}，等待服务就绪…`, 'sys');

  const onLlamaLine = (line) => {
    if (LOCK_FALLBACK_RE.test(line) && !lockFallbackNotified) {
      lockFallbackNotified = true;
      pushLog(LOCK_FALLBACK_HINT, 'warn');
      if (win && !win.isDestroyed()) win.webContents.send('llama:lock-fallback', { time: Date.now(), text: LOCK_FALLBACK_HINT });
    }
    pushLog(line, classifyLlamaLine(line));
  };
  attachLineReader(proc.stdout, onLlamaLine);
  attachLineReader(proc.stderr, onLlamaLine);

  proc.on('error', (err) => {
    pushLog(`进程错误：${err.message}`, 'error');
  });

  proc.on('exit', (code, signal) => {
    startingLock = false;
    if (child === proc) child = null;
    stopHealthLoop();
    if (state.status === 'stopping') {
      pushLog('服务已停止。', 'sys');
      setState({ status: 'stopped', pid: null, external: false, url: '', message: '', startedAt: 0 });
    } else if (state.status === 'starting' || state.status === 'running') {
      const why = code !== null && code !== undefined ? `退出码 ${code}` : signal ? `信号 ${signal}` : '未知原因';
      pushLog(`llama 进程意外退出（${why}）。`, 'error');
      setState({
        status: 'error',
        pid: null,
        url: '',
        message: `服务意外退出（${why}）`,
        startedAt: 0
      });
    }
  });

  startHealthLoop();
  return currentState();
}

function stopServer() {
  if (!child) {
    if (state.external) {
      pushLog('当前运行的是外部 llama 服务，本客户端不负责停止它。', 'warn');
    } else if (state.status === 'error' || state.status === 'stopped') {
      setState({ status: 'stopped', message: '', url: '', pid: null, external: false, startedAt: 0 });
    }
    return currentState();
  }
  if (state.status === 'stopping') return currentState();

  const pid = child.pid;
  setState({ status: 'stopping', message: '正在停止服务…' });
  pushLog(`正在停止服务（PID ${pid}）…`, 'sys');

  try {
    execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
  } catch {
    try {
      child.kill();
    } catch {
      /* 忽略 */
    }
  }

  // 兜底：万一 exit 事件没有到达
  setTimeout(() => {
    if (state.status === 'stopping') {
      if (child) {
        try {
          child.kill();
        } catch {
          /* 忽略 */
        }
        child = null;
      }
      stopHealthLoop();
      setState({ status: 'stopped', pid: null, external: false, url: '', message: '', startedAt: 0 });
    }
  }, 6000);

  return currentState();
}

function waitForStatus(target, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const timer = setInterval(() => {
      if (state.status === target || Date.now() - t0 > timeoutMs) {
        clearInterval(timer);
        resolve(state.status === target);
      }
    }, 120);
  });
}

async function restartServer() {
  if (child) {
    stopServer();
    await waitForStatus('stopped', 8000);
  }
  return startServer();
}

function killChildSync() {
  if (!child) return;
  try {
    execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } catch {
    /* 进程可能已退出 */
  }
  child = null;
}

// v3.7 引擎更新后探活：轮询 /health 直到 ok，或服务进入 error 立即失败
async function waitForServerHealthy(timeoutMs = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (state.status === 'error') return { ok: false, message: state.message || '服务启动失败' };
    const h = await checkHealth(settings.port, 1000);
    if (h.ok) return { ok: true };
    await new Promise((r) => setTimeout(r, 400));
  }
  return { ok: false, message: `服务健康检查超时（${Math.round(timeoutMs / 1000)}s）` };
}

// ---------------------------------------------------------------------------
// 汇总信息
// ---------------------------------------------------------------------------

function buildInfo() {
  const r = resolveLlama();
  const os = require('os');
  return {
    appName: APP_NAME,
    appVersion: app.getVersion(),
    isPackaged: app.isPackaged,
    settings: { ...settings },
    themeResolved: resolvedTheme(), // 第三轮 B：当前实际生效的主题（light | dark），供渲染层 / 诊断核对
    effectiveCtxSize: resolveEffectiveCtxSize(),
    systemMemory: { totalBytes: os.totalmem(), freeBytes: os.freemem() },
    state: currentState(),
    llama: r ? { exe: r.exe, dir: path.dirname(r.exe), source: r.source, version: llamaVersion, tag: buildTag(llamaVersion) } : null,
    models: scanModels(),
    logs: logBuffer
  };
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

// 附件读取：文本/代码作为上下文；图片按魔数校验后落盘并返回本次可用的 data URL
const ATTACH_MAX_FILES = 12;
const ATTACH_MAX_BYTES = 256 * 1024;
const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const ATTACH_EXTS = [
  'txt', 'md', 'markdown', 'json', 'csv', 'tsv', 'log', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx',
  'py', 'java', 'c', 'h', 'cpp', 'hpp', 'cs', 'go', 'rs', 'rb', 'php', 'html', 'css', 'scss',
  'xml', 'yaml', 'yml', 'ini', 'toml', 'sh', 'bat', 'ps1', 'sql'
];
const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'];
const IMAGE_EXT_FOR_MIME = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp'
};
// v4.3：视频附件（主进程负责校验/落盘/按需读回）；v4.5 扩展 HEVC/ProRes/MKV/AVI 等容器，浏览器解码失败时由 ffmpeg 兜底
const VIDEO_EXTS = ['mp4', 'm4v', 'webm', 'mov', 'ogv', 'mkv', 'avi', 'wmv', 'flv', 'mts', 'm2ts', '3gp'];
const VIDEO_EXT_FOR_MIME = {
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'video/ogg': 'ogv',
  'video/x-matroska': 'mkv',
  'video/x-msvideo': 'avi',
  'video/x-ms-wmv': 'wmv',
  'video/x-flv': 'flv',
  'video/mp2t': 'mts',
  'video/3gpp': '3gp'
};
const VIDEO_MAX_BYTES = 80 * 1024 * 1024;

function sniffImageMime(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  const head6 = buf.subarray(0, 6).toString('ascii');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
  return '';
}

function sniffVideoMime(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii').toLowerCase();
    if (brand.startsWith('qt')) return 'video/quicktime';
    return 'video/mp4';
  }
  // EBML：webm / mkv 共用容器头，按 DocType 区分
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    const head = buf.subarray(0, Math.min(buf.length, 256)).toString('latin1').toLowerCase();
    if (head.includes('webm')) return 'video/webm';
    return 'video/x-matroska';
  }
  if (buf.subarray(0, 4).toString('ascii') === 'OggS') return 'video/ogg';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'AVI ') return 'video/x-msvideo';
  if (buf[0] === 0x30 && buf[1] === 0x26 && buf[2] === 0xb2 && buf[3] === 0x75) return 'video/x-ms-wmv';
  if (buf.subarray(0, 3).toString('ascii') === 'FLV') return 'video/x-flv';
  // MPEG-TS：188 字节同步字节 0x47
  if (buf[0] === 0x47 && (buf.length < 189 || buf[188] === 0x47)) return 'video/mp2t';
  const brand3 = buf.subarray(4, 8).toString('ascii');
  if (brand3 === '3gp4' || brand3 === '3gp5' || brand3 === '3g2a') return 'video/3gpp';
  return '';
}

function chatImagesDir() {
  return path.join(app.getPath('userData'), 'chat-images');
}

function chatVideosDir() {
  return path.join(app.getPath('userData'), 'chat-videos');
}

function persistChatVideo(buf, mime) {
  const dir = chatVideosDir();
  fs.mkdirSync(dir, { recursive: true });
  const id = `vid_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
  const ext = VIDEO_EXT_FOR_MIME[mime] || 'mp4';
  const filePath = path.join(dir, `${id}.${ext}`);
  fs.writeFileSync(filePath, buf);
  return { id, filePath };
}

function persistChatImage(buf, mime) {
  const dir = chatImagesDir();
  fs.mkdirSync(dir, { recursive: true });
  const id = `img_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
  const ext = IMAGE_EXT_FOR_MIME[mime] || 'png';
  const filePath = path.join(dir, `${id}.${ext}`);
  fs.writeFileSync(filePath, buf);
  return { id, filePath };
}

function readAttachmentFile(filePath) {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error('不是文件');
  const name = path.basename(filePath);
  const ext = path.extname(name).slice(1).toLowerCase();
  const isImageExt = IMAGE_EXTS.includes(ext);
  const isVideoExt = VIDEO_EXTS.includes(ext);

  if (isImageExt) {
    if (stat.size > IMAGE_MAX_BYTES) throw new Error(`图片超过 ${Math.round(IMAGE_MAX_BYTES / 1024 / 1024)} MB 上限`);
    const buf = fs.readFileSync(filePath);
    const mime = sniffImageMime(buf);
    if (!mime) throw new Error('图片格式无效或不受支持（仅支持 PNG / JPG / WebP / GIF / BMP）');
    const saved = persistChatImage(buf, mime);
    return {
      kind: 'image',
      imageId: saved.id,
      name,
      size: stat.size,
      mime,
      dataUrl: `data:${mime};base64,${buf.toString('base64')}`
    };
  }

  if (isVideoExt) {
    if (stat.size > VIDEO_MAX_BYTES) throw new Error(`视频超过 ${Math.round(VIDEO_MAX_BYTES / 1024 / 1024)} MB 上限`);
    const buf = fs.readFileSync(filePath);
    const mime = sniffVideoMime(buf);
    if (!mime) throw new Error('视频格式无效或不受支持（仅支持 MP4 / M4V / WebM / MOV / OGV / MKV / AVI / WMV / FLV / MTS / M2TS / 3GP）');
    const saved = persistChatVideo(buf, mime);
    return {
      kind: 'video',
      videoId: saved.id,
      name,
      size: stat.size,
      mime
    };
  }

  if (stat.size > ATTACH_MAX_BYTES && !IMAGE_EXTS.includes(ext)) {
    // 超过 256KB 的非图片/视频文件不再读入内存；但允许内容其实是图片的大文件走下方魔数识别前先拦 10MB
    if (stat.size > IMAGE_MAX_BYTES) {
      throw new Error(`文件超过 ${Math.round(ATTACH_MAX_BYTES / 1024)} KB 上限（纯文本/代码附件上限 256 KB）`);
    }
  }
  const buf = fs.readFileSync(filePath);
  // 兼容「内容其实是图片、只是扩展名写错」的文件：按魔数识别为图片。
  const sniffedImage = sniffImageMime(buf);
  if (sniffedImage) {
    const saved = persistChatImage(buf, sniffedImage);
    return {
      kind: 'image',
      imageId: saved.id,
      name,
      size: stat.size,
      mime: sniffedImage,
      dataUrl: `data:${sniffedImage};base64,${buf.toString('base64')}`
    };
  }
  // 非图片附件必须先通过扩展名白名单，避免把伪装成 .pdf 等二进制/未知格式按 UTF-8 文本硬读进来。
  if (!ATTACH_EXTS.includes(ext)) {
    throw new Error(`不支持 .${ext || '无扩展名'} 文件，仅支持图片或纯文本/代码文件（txt、md、json、csv、代码等）`);
  }
  if (stat.size > ATTACH_MAX_BYTES) throw new Error(`文件超过 ${Math.round(ATTACH_MAX_BYTES / 1024)} KB 上限`);
  if (buf.includes(0)) throw new Error('仅支持纯文本或图片文件');
  const content = buf.toString('utf8').replace(/^\uFEFF/, '');
  return { kind: 'text', name, size: stat.size, content };
}

function clipboardImageStamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`;
}

function importImageBuffer(buf, rawName) {
  if (!buf || !buf.length) throw new Error('图片内容为空');
  if (buf.length > IMAGE_MAX_BYTES) throw new Error(`图片超过 ${Math.round(IMAGE_MAX_BYTES / 1024 / 1024)} MB 上限`);
  const mime = sniffImageMime(buf);
  if (!mime) throw new Error('图片格式无效或不受支持（仅支持 PNG / JPG / WebP / GIF / BMP）');
  const saved = persistChatImage(buf, mime);
  const ext = IMAGE_EXT_FOR_MIME[mime] || 'png';
  const baseName = String(rawName || '').trim() || `粘贴图片-${clipboardImageStamp()}.${ext}`;
  return {
    kind: 'image',
    imageId: saved.id,
    name: baseName,
    size: buf.length,
    mime,
    dataUrl: `data:${mime};base64,${buf.toString('base64')}`
  };
}

function parseClipboardUriPaths(rawText) {
  const out = [];
  const seen = new Set();
  const add = (p) => {
    const s = String(p || '').trim();
    if (!s) return;
    const key = process.platform === 'win32' ? s.toLowerCase() : s;
    if (seen.has(key)) return;
    try {
      const st = fs.statSync(s);
      if (!st.isFile()) return;
    } catch {
      return;
    }
    seen.add(key);
    out.push(s);
  };
  const lines = String(rawText || '').replace(/\r/g, '').split('\n');
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    if (/^file:\/\//i.test(t)) {
      try {
        add(fileURLToPath(t));
      } catch {
        try {
          add(decodeURIComponent(t.replace(/^file:\/\//i, '')));
        } catch {}
      }
    } else if (path.isAbsolute(t)) {
      add(t);
    }
  }
  return out;
}

// 读取剪贴板里的本地文件列表：资源管理器复制图片/视频文件时走 text/uri-list / FileName，而不是 image/png 位图
async function readClipboardFilePaths() {
  const rawTexts = [];
  if (clipboard && typeof clipboard.read === 'function') {
    let items = [];
    try {
      items = await clipboard.read();
    } catch {}
    for (const item of items || []) {
      const types = Array.isArray(item.types) ? item.types : [];
      const uriType = types.find((t) => /^text\/uri-list$/i.test(t));
      if (uriType) {
        try {
          const blob = await item.getType(uriType);
          if (blob) rawTexts.push(await blob.text());
        } catch {}
      }
      const fileNameType = types.find((t) => /format="?FileName"?/i.test(t));
      if (fileNameType) {
        try {
          const blob = await item.getType(fileNameType);
          if (blob) {
            const buf = Buffer.from(await blob.arrayBuffer());
            const txt = buf.toString('utf8').replace(/\0+/g, '\n');
            rawTexts.push(txt);
          }
        } catch {}
      }
    }
  }
  const all = [];
  const seen = new Set();
  for (const text of rawTexts) {
    for (const p of parseClipboardUriPaths(text)) {
      const key = process.platform === 'win32' ? p.toLowerCase() : p;
      if (seen.has(key)) continue;
      seen.add(key);
      all.push(p);
    }
  }
  const images = [];
  const videos = [];
  for (const p of all) {
    const ext = path.extname(p).slice(1).toLowerCase();
    if (IMAGE_EXTS.includes(ext)) images.push(p);
    else if (VIDEO_EXTS.includes(ext)) videos.push(p);
  }
  return { all, images, videos };
}

async function clipboardHasImageData() {
  if (clipboard && typeof clipboard.has === 'function') {
    for (const mime of ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp']) {
      try {
        if (await clipboard.has(mime)) return true;
      } catch {}
    }
  } else if (clipboard && typeof clipboard.readImage === 'function') {
    try {
      if (!clipboard.readImage().isEmpty()) return true;
    } catch {}
  }
  try {
    const { images } = await readClipboardFilePaths();
    return images.length > 0;
  } catch {
    return false;
  }
}

async function clipboardHasVideoData() {
  try {
    const { videos } = await readClipboardFilePaths();
    return videos.length > 0;
  } catch {
    return false;
  }
}

async function readClipboardVideoAttachment() {
  const { videos } = await readClipboardFilePaths();
  if (!videos.length) return { ok: false, empty: true, error: '剪贴板里没有可粘贴的视频' };
  try {
    const file = readAttachmentFile(videos[0]);
    pushLog(`已从剪贴板读取视频附件：${file.name}`, 'sys');
    return { ok: true, file };
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
}

async function readClipboardImageAttachment() {
  let buf = null;
  if (clipboard && typeof clipboard.read === 'function') {
    let items = [];
    try {
      items = await clipboard.read();
    } catch {}
    for (const item of items || []) {
      const types = Array.isArray(item.types) ? item.types.filter((t) => /^image\//i.test(t)) : [];
      types.sort((a, b) => (b === 'image/png' ? 1 : 0) - (a === 'image/png' ? 1 : 0));
      for (const t of types) {
        try {
          const blob = await item.getType(t);
          if (!blob) continue;
          const candidate = Buffer.from(await blob.arrayBuffer());
          if (candidate.length && sniffImageMime(candidate)) {
            buf = candidate;
            break;
          }
        } catch {}
      }
      if (buf) break;
    }
  }
  if (!buf && clipboard && typeof clipboard.readImage === 'function') {
    try {
      const img = clipboard.readImage();
      if (img && !img.isEmpty()) buf = img.toPNG();
    } catch {}
  }
  if (!buf || !buf.length) {
    // v4.3：资源管理器 / 浏览器「复制图片文件」时剪贴板只有文件路径列表，按本地图片文件读取
    let paths = [];
    try {
      paths = (await readClipboardFilePaths()).images;
    } catch {}
    if (paths.length) {
      const files = [];
      const errors = [];
      for (const p of paths.slice(0, 6)) {
        try {
          const f = readAttachmentFile(p);
          if (f && f.kind === 'image') files.push(f);
        } catch (err) {
          errors.push(`${path.basename(p)}：${(err && err.message) || err}`);
        }
      }
      if (files.length) {
        pushLog(`已从剪贴板读取图片文件：${files.map((f) => f.name).join('、')}`, 'sys');
        return { ok: true, file: files[0], files };
      }
      if (errors.length) return { ok: false, error: errors[0] };
    }
    return { ok: false, empty: true, error: '剪贴板里没有可粘贴的图片' };
  }
  const mime = sniffImageMime(buf);
  if (!mime) return { ok: false, empty: true, error: '剪贴板里没有可粘贴的图片' };
  const ext = IMAGE_EXT_FOR_MIME[mime] || 'png';
  const file = importImageBuffer(buf, `粘贴图片-${clipboardImageStamp()}.${ext}`);
  pushLog(`已从剪贴板读取图片附件：${file.name}`, 'sys');
  return { ok: true, file };
}

function readAttachmentPaths(inputPaths) {
  const paths = (Array.isArray(inputPaths) ? inputPaths : [])
    .map((p) => (typeof p === 'string' ? p.trim() : ''))
    .filter(Boolean);
  if (!paths.length) return { canceled: true, files: [] };
  const files = [];
  const errors = [];
  for (const p of paths.slice(0, ATTACH_MAX_FILES)) {
    try {
      files.push(readAttachmentFile(p));
    } catch (err) {
      errors.push(`${path.basename(p)}：${(err && err.message) || err}`);
    }
  }
  if (paths.length > ATTACH_MAX_FILES) {
    errors.push(`一次最多读取 ${ATTACH_MAX_FILES} 个文件，已忽略其余 ${paths.length - ATTACH_MAX_FILES} 个`);
  }
  if (!files.length && errors.length) {
    return { canceled: false, files: [], errors, error: errors[0] };
  }
  if (files.length) {
    const imageCount = files.filter((f) => f.kind === 'image').length;
    const videoCount = files.filter((f) => f.kind === 'video').length;
    const textCount = files.length - imageCount - videoCount;
    const parts = [];
    if (imageCount) parts.push(`图片 ${imageCount}`);
    if (videoCount) parts.push(`视频 ${videoCount}`);
    if (textCount) parts.push(`文本 ${textCount}`);
    const detail = parts.length > 1 || imageCount || videoCount ? `（${parts.join('、')}）` : '';
    pushLog(`已读取 ${files.length} 个附件${detail}：${files.map((f) => f.name).join('、')}`, 'sys');
  }
  return { canceled: false, files, errors };
}

function loadChatVideoData(videoId) {
  const id = String(videoId || '');
  if (!/^vid_[a-z0-9_]{6,48}$/i.test(id)) return { ok: false, error: '无效的视频标识' };
  const dir = chatVideosDir();
  for (const ext of ['mp4', 'mov', 'webm', 'ogv', 'm4v', 'mkv', 'avi', 'wmv', 'flv', 'mts', 'm2ts', '3gp']) {
    const filePath = path.join(dir, `${id}.${ext}`);
    try {
      if (!fs.existsSync(filePath)) continue;
      const buf = fs.readFileSync(filePath);
      const mime = sniffVideoMime(buf) || `video/${ext === 'mov' ? 'quicktime' : ext === 'ogv' ? 'ogg' : ext === 'mkv' ? 'x-matroska' : ext === 'avi' ? 'x-msvideo' : ext === 'wmv' ? 'x-ms-wmv' : ext === 'flv' ? 'x-flv' : ext === 'mts' || ext === 'm2ts' ? 'mp2t' : 'mp4'}`;
      // v4.3：返回原始字节而非 base64 dataURL，避免 80MB 视频在 IPC 中再膨胀 33%；
      // 渲染层用 Blob URL 交给 <video> 解码，抽帧完成后立即 revoke。
      return { ok: true, mime, ext, bytes: buf };
    } catch {
      return { ok: false, error: '读取视频失败' };
    }
  }
  return { ok: false, error: '视频文件已不存在' };
}

function findChatVideoPath(videoId) {
  const id = String(videoId || '');
  if (!/^vid_[a-z0-9_]{6,48}$/i.test(id)) return '';
  const dir = chatVideosDir();
  for (const ext of ['mp4', 'mov', 'webm', 'ogv', 'm4v', 'mkv', 'avi', 'wmv', 'flv', 'mts', 'm2ts', '3gp']) {
    const filePath = path.join(dir, `${id}.${ext}`);
    try {
      if (fs.existsSync(filePath)) return filePath;
    } catch {}
  }
  return '';
}

function loadChatImage(imageId) {
  const id = String(imageId || '');
  if (!/^img_[a-z0-9_]{6,48}$/i.test(id)) return { ok: false, error: '无效的图片标识' };
  const dir = chatImagesDir();
  for (const ext of ['png', 'jpg', 'webp', 'gif', 'bmp']) {
    const filePath = path.join(dir, `${id}.${ext}`);
    try {
      if (!fs.existsSync(filePath)) continue;
      const buf = fs.readFileSync(filePath);
      const mime = sniffImageMime(buf) || `image/${ext === 'jpg' ? 'jpeg' : ext}`;
      return { ok: true, dataUrl: `data:${mime};base64,${buf.toString('base64')}` };
    } catch {
      return { ok: false, error: '读取图片失败' };
    }
  }
  return { ok: false, error: '图片文件已不存在' };
}

// ---------------------------------------------------------------------------
// v4.4 聊天媒体缓存治理 / v4.5 视频工具探测
// ---------------------------------------------------------------------------

function scanChatMediaDir(dir, kind) {
  const out = [];
  try {
    if (!fs.existsSync(dir)) return out;
    for (const name of fs.readdirSync(dir)) {
      try {
        const st = fs.statSync(path.join(dir, name));
        if (!st.isFile()) continue;
        out.push({ name, size: st.size, mtimeMs: st.mtimeMs });
      } catch {}
    }
  } catch {}
  return out;
}

function mediaRefsFromPayload(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const src = p.refs && typeof p.refs === 'object' ? p.refs : p;
  return {
    imageIds: Array.isArray(src.imageIds) ? src.imageIds : [],
    videoIds: Array.isArray(src.videoIds) ? src.videoIds : [],
    keepImageIds: Array.isArray(src.keepImageIds) ? src.keepImageIds : [],
    keepVideoIds: Array.isArray(src.keepVideoIds) ? src.keepVideoIds : []
  };
}

function computeChatMediaPlan(payload) {
  const refs = mediaRefsFromPayload(payload);
  const imageFiles = scanChatMediaDir(chatImagesDir(), 'image');
  const videoFiles = scanChatMediaDir(chatVideosDir(), 'video');
  return mediaGc.planCleanup({ imageFiles, videoFiles, refs });
}

function ffmpegStatus() {
  const resolved = mediaTools.resolveFfmpeg({ ffmpegPath: settings.ffmpegPath, resourcesPath: process.resourcesPath });
  if (!resolved) return { available: false, path: '', source: 'none', version: '' };
  const probed = mediaTools.probeFfmpeg(resolved.path);
  return {
    available: !!probed.ok,
    path: resolved.path,
    source: resolved.source,
    version: probed.version || '',
    error: probed.ok ? '' : probed.error || ''
  };
}

function chatMediaStats(payload) {
  const plan = computeChatMediaPlan(payload);
  const stats = { images: {}, videos: {} };
  for (const kind of ['images', 'videos']) {
    const dir = kind === 'images' ? chatImagesDir() : chatVideosDir();
    const files = scanChatMediaDir(dir, kind === 'images' ? 'image' : 'video');
    const managed = files.filter((f) => mediaGc.parseManagedFile(f.name, kind === 'images' ? 'image' : 'video'));
    const bytes = managed.reduce((n, f) => n + (Number(f.size) || 0), 0);
    stats[kind] = { count: managed.length, bytes };
  }
  return {
    ok: true,
    images: stats.images,
    videos: stats.videos,
    totalBytes: stats.images.bytes + stats.videos.bytes,
    pendingImages: plan.imageDelete.length,
    pendingVideos: plan.videoDelete.length,
    pendingBytes: plan.summary.deleteBytes,
    ffmpeg: ffmpegStatus(),
    whisperModel: settings.whisperModel || 'base-q5_1'
  };
}

function cleanupChatMedia(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const plan = computeChatMediaPlan(p);
  const deleted = { images: 0, videos: 0 };
  let freedBytes = 0;
  const errors = [];
  const removeList = (dir, files, kind, key) => {
    for (const f of files) {
      const safeName = path.basename(String(f.name || ''));
      if (!mediaGc.parseManagedFile(safeName, kind)) continue;
      const full = path.join(dir, safeName);
      if (path.dirname(full) !== dir) continue;
      try {
        fs.unlinkSync(full);
        deleted[key] += 1;
        freedBytes += Number(f.size) || 0;
      } catch (err) {
        if (err && err.code !== 'ENOENT') errors.push(`${safeName}: ${err.message}`);
      }
    }
  };
  removeList(chatImagesDir(), plan.imageDelete, 'image', 'images');
  removeList(chatVideosDir(), plan.videoDelete, 'video', 'videos');
  const summary = `聊天媒体清理${p.auto ? '（自动）' : ''}：图片 ${deleted.images} 个 / 视频 ${deleted.videos} 个，释放 ${Math.round(freedBytes / 1024)} KB`;
  if (deleted.images || deleted.videos) pushLog(summary, 'sys');
  else if (!p.auto) pushLog(`${summary}（无可清理文件）`, 'sys');
  return {
    ok: true,
    deletedImages: deleted.images,
    deletedVideos: deleted.videos,
    freedBytes,
    plannedBytes: plan.summary.deleteBytes,
    errors
  };
}

// 主进程媒体任务取消表（渲染层按 jobId 取消 ffmpeg 子进程）
const mediaJobs = new Map();

function newMediaJob(jobId) {
  const id = String(jobId || '').slice(0, 80);
  const controller = new AbortController();
  if (id) mediaJobs.set(id, controller);
  return { id, controller, cleanup: () => { if (id) mediaJobs.delete(id); } };
}

async function runFfmpegJob(jobId, fn) {
  const job = newMediaJob(jobId);
  try {
    return await fn(job.controller.signal);
  } finally {
    job.cleanup();
  }
}

function requireFfmpeg() {
  const resolved = mediaTools.resolveFfmpeg({ ffmpegPath: settings.ffmpegPath, resourcesPath: process.resourcesPath });
  if (!resolved) return { ok: false, error: '未找到 ffmpeg。可在「设置 → 媒体与缓存」指定 ffmpeg.exe，或将其加入 PATH。' };
  const probed = mediaTools.probeFfmpeg(resolved.path);
  if (!probed.ok) return { ok: false, error: probed.error || 'ffmpeg 不可用' };
  return { ok: true, path: resolved.path, source: resolved.source, version: probed.version || '' };
}

// ---------------------------------------------------------------------------
// v4.6 本地音轨转写：whisper-cli 解析 / 模型下载与管理 / WAV 提取
// ---------------------------------------------------------------------------

let whisperDownloadJob = null;

function whisperModelsDir() {
  return path.join(app.getPath('userData'), 'models', 'whisper');
}

function whisperModelPath(model) {
  const key = whisperRunner.normalizeModelKey(model || settings.whisperModel);
  if (!key) return '';
  return path.join(whisperModelsDir(), whisperRunner.WHISPER_MODELS[key].file);
}

function resolveWhisperExe() {
  const candidates = [];
  const configured = String(settings.whisperExe || '').trim();
  if (configured) candidates.push({ path: configured, source: 'custom' });
  const exeName = process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli';
  if (process.resourcesPath) candidates.push({ path: path.join(process.resourcesPath, 'whisper', exeName), source: 'bundled' });
  candidates.push({ path: path.join(__dirname, '..', 'vendor', 'whisper', exeName), source: 'bundled' });
  const found = candidates.find((c) => mediaTools.isFile(c.path));
  if (found) return found;
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const p = path.join(dir, exeName);
    if (mediaTools.isFile(p)) return { path: p, source: 'path' };
  }
  return null;
}

function whisperModelInfo(model) {
  const key = whisperRunner.normalizeModelKey(model || settings.whisperModel);
  if (!key) return null;
  const def = whisperRunner.WHISPER_MODELS[key];
  const p = path.join(whisperModelsDir(), def.file);
  let exists = false;
  let bytes = 0;
  try {
    const st = fs.statSync(p);
    exists = st.isFile();
    bytes = st.size;
  } catch {}
  return { key, label: def.label, file: def.file, path: p, exists, bytes, expectedBytes: def.bytes, valid: exists && bytes === def.bytes };
}

function whisperStatusPayload() {
  const exe = resolveWhisperExe();
  const selected = whisperRunner.normalizeModelKey(settings.whisperModel) || 'base-q5_1';
  const models = {};
  for (const key of Object.keys(whisperRunner.WHISPER_MODELS)) models[key] = whisperModelInfo(key);
  return {
    ok: true,
    engine: exe ? { available: true, path: exe.path, source: exe.source } : { available: false, path: '', source: 'none' },
    selected,
    selectedModel: models[selected],
    models,
    downloading: whisperDownloadJob ? { model: whisperDownloadJob.model } : null
  };
}

function whisperDownloadUrls(file) {
  const repoPath = `ggerganov/whisper.cpp/resolve/main/${file}`;
  const official = `https://huggingface.co/${repoPath}`;
  const mirrorBase = String(settings.hfCustomMirror || 'https://hf-mirror.com').trim().replace(/\/+$/, '') || 'https://hf-mirror.com';
  const mirror = `${mirrorBase}/${repoPath}`;
  const route = settings.hfRoute || 'auto';
  if (route === 'official') return [official];
  if (route === 'mirror') return [mirror, official];
  if (route === 'custom') return [mirror, official];
  return [mirror, official];
}

function sendWhisperProgress(payload) {
  try {
    if (win && !win.isDestroyed()) win.webContents.send('whisper:progress', payload);
  } catch {}
}

function downloadWhisperFile(url, partPath, expectedBytes, onProgress, signal) {
  return new Promise((resolve) => {
    let settled = false;
    let ws = null;
    let req = null;
    let bytes = 0;
    let lastSent = 0;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve(r);
    };
    const fail = (err) => {
      try { if (ws) ws.destroy(); } catch {}
      try { if (req) req.abort(); } catch {}
      finish({ ok: false, error: (err && err.message) || String(err), aborted: !!(err && err.aborted) });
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
    (async () => {
      try {
        const ses = session.fromPartition('whisper-model-download');
        if (settings.netProxy) {
          try { await ses.setProxy({ proxyRules: settings.netProxy }); } catch {}
        }
        ws = fs.createWriteStream(partPath);
        const hash = crypto.createHash('sha256');
        req = net.request({ method: 'GET', url, session: ses, redirect: 'follow', useSessionCookies: false });
        req.setHeader('User-Agent', 'LlamaLauncher/4.6');
        req.on('response', (res) => {
          const code = res.statusCode || 0;
          if (code !== 200) {
            res.resume();
            fail(new Error(`下载失败（HTTP ${code}）`));
            return;
          }
          const total = Number(res.headers['content-length']) || expectedBytes || 0;
          res.on('data', (chunk) => {
            if (settled) return;
            bytes += chunk.length;
            if (bytes > expectedBytes + 1024 * 1024) {
              fail(new Error('模型文件大小超出预期'));
              return;
            }
            hash.update(chunk);
            ws.write(chunk);
            const now = Date.now();
            if (now - lastSent >= 250) {
              lastSent = now;
              onProgress(bytes, total);
            }
          });
          res.on('end', () => {
            if (settled) return;
            ws.end(() => {
              if (settled) return;
              onProgress(bytes, total);
              finish({ ok: true, bytes, sha256: hash.digest('hex') });
            });
          });
          res.on('error', (err) => fail(err));
        });
        req.on('error', (err) => fail(err));
        req.end();
      } catch (err) {
        fail(err);
      }
    })();
  });
}

async function downloadWhisperModel(model) {
  const key = whisperRunner.normalizeModelKey(model || settings.whisperModel);
  if (!key) return { ok: false, error: '不支持的转写模型档位' };
  if (whisperDownloadJob) return { ok: false, error: '已有模型正在下载，请等待完成或先取消' };
  const def = whisperRunner.WHISPER_MODELS[key];
  const info = whisperModelInfo(key);
  if (info && info.exists && info.valid) {
    sendWhisperProgress({ model: key, status: 'done', received: info.bytes, total: info.bytes, percent: 100 });
    return { ok: true, model: key, alreadyExists: true, path: info.path, bytes: info.bytes };
  }
  fs.mkdirSync(whisperModelsDir(), { recursive: true });
  const target = path.join(whisperModelsDir(), def.file);
  const part = `${target}.part`;
  const controller = new AbortController();
  whisperDownloadJob = { model: key, controller };
  const errors = [];
  try {
    const urls = whisperDownloadUrls(def.file);
    for (let i = 0; i < urls.length; i++) {
      if (controller.signal.aborted) break;
      try { fs.rmSync(part, { force: true }); } catch {}
      sendWhisperProgress({ model: key, status: 'downloading', received: 0, total: def.bytes, percent: 0, source: i === 0 ? 'primary' : 'fallback' });
      const r = await downloadWhisperFile(urls[i], part, def.bytes, (received, total) => {
        const tot = total || def.bytes;
        const percent = tot > 0 ? Math.min(99, Math.round((received / tot) * 100)) : 0;
        sendWhisperProgress({ model: key, status: 'downloading', received, total: tot, percent });
      }, controller.signal);
      if (r.aborted || controller.signal.aborted) {
        sendWhisperProgress({ model: key, status: 'canceled', received: 0, total: def.bytes, percent: 0 });
        return { ok: false, canceled: true, error: '已取消下载' };
      }
      if (r.ok) {
        if (r.bytes !== def.bytes) {
          errors.push(`文件大小不一致（期望 ${def.bytes}，实际 ${r.bytes}）`);
          try { fs.rmSync(part, { force: true }); } catch {}
          continue;
        }
        if (String(r.sha256).toLowerCase() !== def.sha256) {
          errors.push('SHA256 校验不一致');
          try { fs.rmSync(part, { force: true }); } catch {}
          continue;
        }
        fs.renameSync(part, target);
        sendWhisperProgress({ model: key, status: 'done', received: def.bytes, total: def.bytes, percent: 100 });
        pushLog(`已下载并校验转写模型 ${def.file}（${Math.round(def.bytes / 1024 / 1024)} MB）`, 'sys');
        return { ok: true, model: key, path: target, bytes: def.bytes };
      }
      errors.push(r.error || '下载失败');
    }
    const msg = controller.signal.aborted ? '已取消下载' : `模型下载失败：${errors[errors.length - 1] || '未知错误'}`;
    sendWhisperProgress({ model: key, status: controller.signal.aborted ? 'canceled' : 'error', received: 0, total: def.bytes, percent: 0, error: msg });
    return { ok: false, canceled: controller.signal.aborted, error: msg };
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  } finally {
    try { fs.rmSync(part, { force: true }); } catch {}
    if (whisperDownloadJob && whisperDownloadJob.model === key) whisperDownloadJob = null;
  }
}

function removeWhisperModel(model) {
  const key = whisperRunner.normalizeModelKey(model || settings.whisperModel);
  if (!key) return { ok: false, error: '不支持的转写模型档位' };
  const p = whisperModelPath(key);
  try {
    if (p && fs.existsSync(p)) fs.unlinkSync(p);
    return { ok: true, model: key };
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
}

async function transcribeAudioChunk(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const modelKey = whisperRunner.normalizeModelKey(p.model || settings.whisperModel) || 'base-q5_1';
  const modelInfo = whisperModelInfo(modelKey);
  if (!modelInfo || !modelInfo.exists || !modelInfo.valid) {
    return { ok: false, code: 'MODEL_MISSING', error: '转写模型尚未下载或文件不完整' };
  }
  const exe = resolveWhisperExe();
  if (!exe) return { ok: false, code: 'ENGINE_MISSING', error: '未找到 whisper-cli.exe，请重新安装或配置路径' };
  const b64 = typeof p.wavBase64 === 'string' ? p.wavBase64.replace(/^data:[^;]+;base64,/i, '') : '';
  if (!b64) return { ok: false, error: '缺少音频数据' };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-wav-'));
  const wavPath = path.join(tmpDir, 'chunk.wav');
  try {
    fs.writeFileSync(wavPath, Buffer.from(b64, 'base64'));
    const job = newMediaJob(p.jobId);
    try {
      return await whisperRunner.runWhisperCli(exe.path, {
        wavPath,
        modelPath: modelInfo.path,
        language: p.language || 'auto',
        signal: job.controller.signal,
        timeoutMs: Math.max(30000, Number(p.timeoutMs) || 185000)
      });
    } finally {
      job.cleanup();
    }
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

async function extractAudioFromVideo(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const ff = requireFfmpeg();
  if (!ff.ok) return ff;
  const videoPath = findChatVideoPath(p.videoId);
  if (!videoPath) return { ok: false, error: '视频文件已不存在' };
  const job = newMediaJob(p.jobId);
  try {
    const r = await mediaTools.extractAudioWav(ff.path, videoPath, { signal: job.controller.signal });
    if (!r.ok) return r;
    return { ok: true, bytes: r.bytes, mime: 'audio/wav' };
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  } finally {
    job.cleanup();
  }
}

function registerIpc() {
  // 第三轮 B · L4 首屏防闪烁：preload 同步取初始主题（settings.theme + 系统外观 → light | dark）
  ipcMain.on('theme:sync', (event) => {
    try {
      event.returnValue = { mode: normalizedThemeMode(), resolved: resolvedTheme() };
    } catch {
      event.returnValue = { mode: 'light', resolved: 'light' };
    }
  });
  let skillStore = null;
function getSkillStore() {
  if (!skillStore) skillStore = createSkillStore({ userDataDir: app.getPath('userData') });
  return skillStore;
}

ipcMain.handle('app:info', () => buildInfo());
ipcMain.handle('skills:list', () => getSkillStore().listSkills());
ipcMain.handle('skills:importUrl', async (_e, payload) => {
  const p = payload && typeof payload === 'object' ? payload : {};
  return getSkillStore().installFromUrl(p.url, { category: p.category });
});
ipcMain.handle('skills:importText', async (_e, payload) => {
  const p = payload && typeof payload === 'object' ? payload : {};
  return getSkillStore().installFromText(p.text, {
    category: p.category,
    sourceUrl: p.sourceUrl || '',
    author: p.author || '',
    license: p.license || ''
  });
});
ipcMain.handle('skills:remove', async (_e, id) => getSkillStore().remove(id));
  ipcMain.handle('app:copyText', async (_e, text) => {
    try {
      await clipboard.writeText(String(text == null ? '' : text));
    } catch {}
    return true;
  });

  // 导出文本（对话 Markdown）：LLAMA_SAVE_TEXT_PATH 存在时直接写入用于自动化测试，否则弹系统保存框
  ipcMain.handle('app:saveText', async (_e, payload) => {
    const content = String((payload && payload.content) || '');
    const rawName = String((payload && payload.defaultName) || '对话.md');
    const safeName = rawName.replace(/[\\/:*?"<>|\r\n]/g, ' ').trim() || '对话.md';
    const forced = process.env.LLAMA_SAVE_TEXT_PATH;
    if (forced) {
      try {
        fs.writeFileSync(forced, content, 'utf8');
        return { saved: true, path: forced };
      } catch (err) {
        return { saved: false, error: err.message };
      }
    }
    try {
      const res = await dialog.showSaveDialog(win, {
        title: '导出对话为 Markdown',
        defaultPath: path.join(app.getPath('documents'), safeName),
        filters: [{ name: 'Markdown', extensions: ['md'] }]
      });
      if (res.canceled || !res.filePath) return { saved: false, canceled: true };
      fs.writeFileSync(res.filePath, content, 'utf8');
      return { saved: true, path: res.filePath };
    } catch (err) {
      return { saved: false, error: err.message };
    }
  });
  // 附件：读取本地文本 / 代码文件作为对话上下文（LLAMA_PICK_FILES 用于自动化测试注入路径列表）
  ipcMain.handle('app:pickFiles', async () => {
    try {
      let paths = [];
      const forced = process.env.LLAMA_PICK_FILES;
      if (forced) {
        try {
          const parsed = JSON.parse(forced);
          paths = Array.isArray(parsed) ? parsed : [parsed];
        } catch {
          paths = [forced];
        }
        paths = paths.map(String).filter(Boolean);
      } else {
        const res = await dialog.showOpenDialog(win, {
          title: '添加图片、视频或文本文件',
          defaultPath: app.getPath('documents'),
          properties: ['openFile', 'multiSelections'],
          filters: [
            { name: '图片', extensions: IMAGE_EXTS },
            { name: '视频', extensions: VIDEO_EXTS },
            { name: '文本与代码', extensions: ATTACH_EXTS },
            { name: '所有文件', extensions: ['*'] }
          ]
        });
        if (res.canceled || !res.filePaths.length) return { canceled: true, files: [] };
        paths = res.filePaths;
      }
      return readAttachmentPaths(paths);
    } catch (err) {
      return { canceled: false, files: [], error: (err && err.message) || String(err) };
    }
  });

  // v4.1：从聊天框直接拖入的文件路径（由 preload 的 webUtils.getPathForFile 提供真实本地路径）
  ipcMain.handle('app:readFiles', (_e, paths) => {
    try {
      return readAttachmentPaths(paths);
    } catch (err) {
      return { canceled: false, files: [], error: (err && err.message) || String(err) };
    }
  });

  // v4.1：剪贴板能力探测（右键菜单置灰状态）；v4.3 增加文件列表里的图片/视频识别
  ipcMain.handle('app:clipboardInfo', async () => {
    try {
      let text = '';
      try {
        text = (await clipboard.readText()) || '';
      } catch {}
      const hasImage = await clipboardHasImageData();
      const hasVideo = await clipboardHasVideoData();
      return { hasText: text.length > 0, hasImage, hasVideo };
    } catch {
      return { hasText: false, hasImage: false, hasVideo: false };
    }
  });

  ipcMain.handle('app:readClipboardText', async () => {
    try {
      return (await clipboard.readText()) || '';
    } catch {
      return '';
    }
  });

  // v4.1：系统剪贴板里的截图/图片 → 落盘并返回附件对象；v4.3 兼容复制的图片文件
  ipcMain.handle('app:readClipboardImage', async () => {
    try {
      return await readClipboardImageAttachment();
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });

  ipcMain.handle('app:readClipboardVideo', async () => {
    try {
      return await readClipboardVideoAttachment();
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });

  // v4.3：视频附件按需读回 data URL（渲染层 <video> 拆帧，不依赖 ffmpeg）
  ipcMain.handle('app:loadVideoData', (_e, videoId) => loadChatVideoData(videoId));

  // v4.4：聊天媒体占用统计与孤儿清理
  ipcMain.handle('app:chatMediaStats', (_e, payload) => chatMediaStats(payload));
  ipcMain.handle('app:cleanupChatMedia', (_e, payload) => cleanupChatMedia(payload));

  // v4.5：视频兼容双引擎（ffmpeg 兜底）
  ipcMain.handle('app:mediaToolsStatus', () => ({ ok: true, ffmpeg: ffmpegStatus(), whisper: whisperStatusPayload() }));
  ipcMain.handle('app:pickFfmpeg', async () => {
    try {
      const res = await dialog.showOpenDialog(win, {
        title: '选择 ffmpeg 可执行文件',
        properties: ['openFile'],
        filters: [{ name: 'ffmpeg', extensions: process.platform === 'win32' ? ['exe'] : ['*'] }]
      });
      if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
      const p = res.filePaths[0];
      const probed = mediaTools.probeFfmpeg(p);
      if (!probed.ok) return { ok: false, error: probed.error || '该文件不是可运行的 ffmpeg' };
      return { ok: true, path: p, version: probed.version || '' };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });
  ipcMain.handle('app:probeFfmpeg', async (_e, payload) => {
    const p = payload && typeof payload === 'object' ? String(payload.path || '').trim() : '';
    if (p) {
      const probed = mediaTools.probeFfmpeg(p);
      return probed.ok ? { ok: true, path: p, version: probed.version || '', source: 'custom' } : probed;
    }
    return ffmpegStatus();
  });
  ipcMain.handle('app:mediaJobCancel', (_e, jobId) => {
    const key = String(jobId || '').slice(0, 80);
    const c = mediaJobs.get(key);
    if (c) {
      try { c.abort(); } catch {}
      return { ok: true };
    }
    return { ok: false };
  });
  ipcMain.handle('app:ffmpegProbeVideo', async (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    try {
      const ff = requireFfmpeg();
      if (!ff.ok) return ff;
      const filePath = findChatVideoPath(p.videoId);
      if (!filePath) return { ok: false, error: '视频文件已不存在' };
      const info = await mediaTools.probeVideo(ff.path, filePath);
      if (!info.ok) return info;
      return { ok: true, ...info, engine: 'ffmpeg', ffmpegPath: ff.path };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });
  ipcMain.handle('app:ffmpegProbeFrames', async (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    try {
      const ff = requireFfmpeg();
      if (!ff.ok) return ff;
      const filePath = findChatVideoPath(p.videoId);
      if (!filePath) return { ok: false, error: '视频文件已不存在' };
      return await runFfmpegJob(p.jobId, async (signal) => {
        let duration = Number(p.duration) || 0;
        let width = Number(p.width) || 0;
        let height = Number(p.height) || 0;
        let codec = '';
        if (!(duration > 0)) {
          const info = await mediaTools.probeVideo(ff.path, filePath);
          if (!info.ok) return info;
          duration = info.duration;
          width = info.width;
          height = info.height;
          codec = info.codec;
        }
        const r = await mediaTools.probeFrames(ff.path, filePath, duration, Number(p.count) || 48, { signal });
        if (!r.ok) return r;
        return { ok: true, duration, width, height, codec, frames: r.frames, engine: 'ffmpeg' };
      });
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });
  ipcMain.handle('app:ffmpegExtractFrames', async (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    try {
      const ff = requireFfmpeg();
      if (!ff.ok) return ff;
      const filePath = findChatVideoPath(p.videoId);
      if (!filePath) return { ok: false, error: '视频文件已不存在' };
      const times = (Array.isArray(p.times) ? p.times : []).slice(0, 24).map((t) => Math.max(0, Number(t) || 0));
      if (!times.length) return { ok: false, error: '未指定抽帧时间点' };
      return await runFfmpegJob(p.jobId, async (signal) => {
        const r = await mediaTools.extractFramesAt(ff.path, filePath, times, {
          maxEdge: Number(p.maxEdge) || 768,
          signal
        });
        if (!r.ok) return r;
        return { ok: true, frames: r.frames, engine: 'ffmpeg' };
      });
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });

  // v4.6：本地音轨转写（whisper-cli + 按需模型下载）
  ipcMain.handle('app:whisperStatus', () => whisperStatusPayload());
  ipcMain.handle('app:whisperDownloadModel', async (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    return downloadWhisperModel(p.model || settings.whisperModel);
  });
  ipcMain.handle('app:whisperCancelDownload', () => {
    if (whisperDownloadJob) {
      try { whisperDownloadJob.controller.abort(); } catch {}
      return { ok: true };
    }
    return { ok: false };
  });
  ipcMain.handle('app:whisperRemoveModel', (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    return removeWhisperModel(p.model || settings.whisperModel);
  });
  ipcMain.handle('app:transcribeAudio', (_e, payload) => transcribeAudioChunk(payload));
  ipcMain.handle('app:extractAudioWav', (_e, payload) => extractAudioFromVideo(payload));

  // v4.1：浏览器拖拽 / Ctrl+V 得到的无本地路径图片 File → 字节流落盘
  ipcMain.handle('app:importImageData', (_e, payload) => {
    try {
      const p = payload && typeof payload === 'object' ? payload : {};
      const b64 = typeof p.dataBase64 === 'string' ? p.dataBase64.replace(/^data:[^;]+;base64,/i, '') : '';
      if (!b64) return { ok: false, error: '图片内容为空' };
      if (b64.length > Math.ceil((IMAGE_MAX_BYTES * 4) / 3) + 16) return { ok: false, error: `图片超过 ${Math.round(IMAGE_MAX_BYTES / 1024 / 1024)} MB 上限` };
      const buf = Buffer.from(b64, 'base64');
      const ext = path.extname(String(p.name || '')).slice(1).toLowerCase();
      const fallbackName = `粘贴图片-${clipboardImageStamp()}.${IMAGE_EXTS.includes(ext) ? ext : 'png'}`;
      const file = importImageBuffer(buf, String(p.name || '').trim() || fallbackName);
      return { ok: true, file };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });

  // v4.3：浏览器拖拽 / Ctrl+V 得到的无本地路径视频 File → 校验后落盘，返回视频描述（拆帧由渲染层完成）
  ipcMain.handle('app:importVideoData', (_e, payload) => {
    try {
      const p = payload && typeof payload === 'object' ? payload : {};
      const b64 = typeof p.dataBase64 === 'string' ? p.dataBase64.replace(/^data:[^;]+;base64,/i, '') : '';
      if (!b64) return { ok: false, error: '视频内容为空' };
      if (b64.length > Math.ceil((VIDEO_MAX_BYTES * 4) / 3) + 16) return { ok: false, error: `视频超过 ${Math.round(VIDEO_MAX_BYTES / 1024 / 1024)} MB 上限` };
      const buf = Buffer.from(b64, 'base64');
      const mime = sniffVideoMime(buf);
      if (!mime) return { ok: false, error: '视频格式无效或不受支持（仅支持 MP4 / M4V / WebM / MOV / OGV）' };
      const saved = persistChatVideo(buf, mime);
      const rawName = String(p.name || '').trim();
      const ext = VIDEO_EXT_FOR_MIME[mime] || 'mp4';
      const name = rawName || `粘贴视频-${clipboardImageStamp()}.${ext}`;
      return { ok: true, file: { kind: 'video', videoId: saved.id, name, size: buf.length, mime } };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });

  ipcMain.handle('llama:start', () => startServer());
  ipcMain.handle('app:loadImage', (_e, imageId) => loadChatImage(imageId));
  ipcMain.handle('llama:stop', () => stopServer());
  ipcMain.handle('llama:restart', () => restartServer());

  ipcMain.handle('llama:clearLogs', () => {
    logBuffer = [];
    if (win && !win.isDestroyed()) win.webContents.send('llama:logs-cleared');
    return true;
  });

  ipcMain.handle('llama:openWebui', () => {
    const url = state.status === 'running' && state.url ? state.url : baseUrl(settings.port);
    shell.openExternal(url);
    return url;
  });

  ipcMain.handle('llama:openModelsDir', () => {
    let dir = (settings.modelsDir || '').trim();
    if (!dir) dir = path.join(app.getPath('documents'), 'LlamaModels');
    try {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    } catch {
      /* 忽略 */
    }
    shell.openPath(dir);
    return dir;
  });

  ipcMain.handle('llama:revealExe', () => {
    const r = resolveLlama();
    if (r) shell.showItemInFolder(r.exe);
    return !!r;
  });

  ipcMain.handle('llama:scanModels', () => scanModels());

  ipcMain.handle('llama:pickModelsDir', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: '选择模型目录（存放 .gguf 模型文件）',
      defaultPath: settings.modelsDir || app.getPath('documents'),
      properties: ['openDirectory', 'createDirectory']
    });
    if (res.canceled || !res.filePaths.length) return null;
    settings.modelsDir = res.filePaths[0];
    saveSettings();
    pushLog(`模型目录已设为：${settings.modelsDir}`, 'sys');
    if (child) {
      pushLog('正在重启服务以应用新的模型目录…', 'sys');
      restartServer();
    }
    return { info: buildInfo() };
  });

  ipcMain.handle('llama:pickExe', async () => {
    const r = resolveLlama();
    const res = await dialog.showOpenDialog(win, {
      title: '选择 llama.exe',
      defaultPath: r ? path.dirname(r.exe) : app.getPath('documents'),
      properties: ['openFile'],
      filters: [{ name: 'llama.cpp 启动程序', extensions: ['exe'] }]
    });
    if (res.canceled || !res.filePaths.length) return null;
    settings.llamaExe = res.filePaths[0];
    saveSettings();
    llamaVersion = await probeLlamaVersion(settings.llamaExe);
    pushLog(`llama.exe 已设为：${settings.llamaExe}`, 'sys');
    if (child) {
      pushLog('正在重启服务以应用新的 llama.exe…', 'sys');
      restartServer();
    }
    return { info: buildInfo() };
  });

  ipcMain.handle('llama:setPort', async (_e, value) => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1024 || n > 65535) {
      return { ok: false, message: '端口需为 1024–65535 之间的整数', info: buildInfo() };
    }
    if (n === settings.port) return { ok: true, message: '', info: buildInfo() };
    if (state.status === 'stopping') return { ok: false, message: '服务正在停止，请稍候再试', info: buildInfo() };
    if (state.external) return { ok: false, message: '当前接管的是外部 llama 服务，无法自动切换端口', info: buildInfo() };

    const wasActive = !!child && (state.status === 'running' || state.status === 'starting');
    settings.port = n;
    saveSettings();
    pushLog(`服务端口已设为 ${n}`, 'sys');
    if (wasActive) {
      pushLog('正在重启服务以应用新的端口…', 'sys');
      await restartServer();
      return { ok: true, message: `端口已改为 ${n}，服务正在重启`, info: buildInfo() };
    }
    state.port = n;
    broadcastState();
    return { ok: true, message: '端口已保存', info: buildInfo() };
  });

  // 设置抽屉里的推理参数 / 偏好：白名单原子校验 → 保存 → 仅服务端参数变化时重启服务
  ipcMain.handle('settings:update', async (_e, patch) => {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return { ok: false, message: '无效的设置', info: buildInfo() };
    }
    const validated = validateSettingsPatch(patch);
    if (!validated.ok) {
      return { ok: false, message: validated.message, info: buildInfo() };
    }
    const prev = { ...settings };
    const next = { ...settings, ...validated.value };
    if (next.engineDownloadSource === 'custom' && !(next.engineCustomSources && next.engineCustomSources.length)) {
      return { ok: false, message: '开启自定义加速源前请先填写至少一个加速源地址（https:// 开头）', info: buildInfo() };
    }
    const changed = Object.keys(validated.value).filter((k) => next[k] !== prev[k]);
    if (!changed.length) return { ok: true, message: '', info: buildInfo() };

    const serverChanged = SERVER_SETTING_KEYS.some((k) => changed.includes(k));
    const themeChanged = changed.includes('theme');
    settings = next;
    saveSettings();
    if (themeChanged) applyNativeTheme();

    // v3.6.3（Q-RP-001）：提示只列出本次实际发生变化的字段（changed），避免把未变更字段也写进 toast；
    // 并补齐此前缺失的线程数 / 批处理线程数 / 批大小 / 物理批大小 / KV 缓存精度 / 历史思考保留文案。
    const parts = [];
    if (changed.includes('ctxSize')) {
      parts.push(settings.ctxSize > 0 ? `上下文长度已设为 ${settings.ctxSize}` : `上下文已设为跟随模型原生（当前生效 ${resolveEffectiveCtxSize()}）`);
    }
    if (changed.includes('parallelSlots')) parts.push(`并发槽位已设为 ${settings.parallelSlots}`);
    if (changed.includes('gpuLayers')) {
      const g = settings.gpuLayers;
      parts.push(g === 'auto' ? 'GPU 层数已设为：自动' : g === 'all' ? 'GPU 层数已设为：全部' : `GPU 层数已设为 ${g}`);
    }
    if (changed.includes('flashAttn')) parts.push(`Flash Attention 已设为 ${settings.flashAttn}`);
    if (changed.includes('kvCacheType')) parts.push(`KV 缓存精度已设为 ${settings.kvCacheType}`);
    if (changed.includes('loadMode')) {
      const lm = settings.loadMode;
      parts.push(lm === 'mmap+mlock' ? '模型载入方式已设为：锁定内存（mmap+mlock）' : lm === 'mmap' ? '模型载入方式已设为：仅内存映射（mmap）' : '模型载入方式已设为：自动（auto）');
    }
    if (changed.includes('threads')) {
      parts.push(settings.threads === -1 ? '生成线程数已设为：自动' : `生成线程数已设为 ${settings.threads}`);
    }
    if (changed.includes('threadsBatch')) {
      parts.push(settings.threadsBatch === 0 ? '批处理线程数已设为：默认' : `批处理线程数已设为 ${settings.threadsBatch}`);
    }
    if (changed.includes('batchSize')) parts.push(`批大小已设为 ${settings.batchSize}`);
    if (changed.includes('ubatchSize')) parts.push(`物理批大小已设为 ${settings.ubatchSize}`);
    if (changed.includes('reasoningPreserve')) parts.push(settings.reasoningPreserve ? '历史思考保留已开启' : '历史思考保留已关闭');
    if (changed.includes('temperature')) parts.push(`温度已设为 ${settings.temperature.toFixed(2)}`);
    if (changed.includes('thinkingLevel')) {
      const lv = settings.thinkingLevel;
      const label = lv === 'auto' ? '跟随模板' : lv === 'off' ? '不思考' : lv === 'low' ? '低' : lv === 'medium' ? '中' : '高';
      parts.push(`全局默认思考强度已设为「${label}」（新会话生效，无需重启）`);
    }
    if (['topP', 'topK', 'repeatPenalty', 'maxTokens'].some((k) => changed.includes(k))) {
      parts.push('生成采样参数已更新（下次提问立即生效，无需重启）');
    }
    if (changed.includes('systemPrompt')) parts.push('系统提示词已更新（新会话或下次提问生效）');
    if (themeChanged) parts.push(`外观已切换为「${THEME_LABELS[normalizedThemeMode()] || '浅色'}」`);
    if (['autoStart', 'hfRoute', 'hfCustomMirror', 'hfProxy', 'netProxy', 'hfToken'].some((k) => changed.includes(k))) {
      parts.push('模型下载与网络设置已保存');
    }
    if (['engineDownloadSource', 'engineCustomSource', 'engineCustomSources'].some((k) => changed.includes(k))) {
      parts.push('引擎下载源设置已保存（下次下载生效）');
    }
    if (!parts.length) parts.push('设置已保存');
    let message = parts.join(' · ');

    if (serverChanged) {
      pushLog(
        `服务端推理参数已更新：ctx=${settings.ctxSize > 0 ? settings.ctxSize : `原生(${resolveEffectiveCtxSize()})`}，np=${settings.parallelSlots}，ngl=${settings.gpuLayers}，fa=${settings.flashAttn}，kv=${settings.kvCacheType}，lm=${settings.loadMode}，threads=${settings.threads}`,
        'sys'
      );
      if (child) {
        pushLog('正在重启服务以应用新的推理参数…', 'sys');
        message += ' · 服务重启中';
        restartServer();
      }
    }
    broadcastState();
    return { ok: true, message, info: buildInfo() };
  });

  // 模型智能体检（无需启动 llama 服务也可运行）
  ipcMain.handle('models:diagnose', async (_e, payload) => {
    try {
      const report = await diagnoseModelReport(payload || {});
      pushLog(`模型诊断：${report.fileName} → ${report.verdict}`, report.severity === 'error' ? 'warn' : 'info');
      return { ok: true, report };
    } catch (err) {
      return { ok: false, message: (err && err.message) || String(err) };
    }
  });

  ipcMain.handle('models:scanHealth', async () => {
    try {
      const data = await scanAllModelsHealth();
      pushLog(`模型目录体检完成：共 ${data.total} 个主模型（正常 ${data.okCount} / 注意 ${data.warnCount} / 异常 ${data.errorCount}）`, data.errorCount ? 'warn' : 'sys');
      return data;
    } catch (err) {
      return { ok: false, message: (err && err.message) || String(err) };
    }
  });

  ipcMain.handle('models:hardware', async () => {
    try {
      const hw = await probeHardware(true);
      return { ok: true, hardware: hw };
    } catch (err) {
      return { ok: false, message: (err && err.message) || String(err) };
    }
  });

  ipcMain.handle('models:revealFile', (_e, filePath) => {
    const dir = (settings.modelsDir || '').trim();
    const fp = String(filePath || '');
    try {
      if (!dir || !fp || !fp.toLowerCase().startsWith(dir.toLowerCase())) return { ok: false, message: '只允许打开模型目录内的文件' };
      if (!fs.existsSync(fp)) return { ok: false, message: '文件不存在' };
      shell.showItemInFolder(fp);
      return { ok: true };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  });

  // 只允许打开可信来源的 HTTPS 页面（HF 官方/镜像、GitHub），杜绝任意协议执行
  const ALLOWED_EXTERNAL_HOSTS = new Set(['huggingface.co', 'www.huggingface.co', 'hf-mirror.com', 'github.com', 'www.github.com']);
  ipcMain.handle('app:openExternal', async (_e, rawUrl) => {
    try {
      const u = new URL(String(rawUrl || ''));
      if (!['https:', 'http:'].includes(u.protocol) || !ALLOWED_EXTERNAL_HOSTS.has(u.hostname.toLowerCase())) {
        return { ok: false, message: '出于安全考虑，只允许打开 Hugging Face 或 GitHub 页面' };
      }
      await shell.openExternal(u.toString());
      return { ok: true };
    } catch (err) {
      return { ok: false, message: (err && err.message) || '链接无效' };
    }
  });

  // -------------------------------------------------------------------------
  // Hugging Face 在线检索 / 下载 / 预检 / 线路设置
  // -------------------------------------------------------------------------

  function safeHfCall(fn, fallbackMsg = '操作失败') {
    return Promise.resolve()
      .then(fn)
      .catch((err) => ({ ok: false, error: (err && err.message) || fallbackMsg, code: (err && err.code) || '' }));
  }

  ipcMain.handle('hf:testNetwork', () =>
    safeHfCall(async () => {
      await probeHardware().catch(() => null);
      const r = await getHfService().testNetwork();
      return { ok: true, ...r };
    })
  );

  ipcMain.handle('hf:search', (_e, payload) =>
    safeHfCall(async () => {
      const r = await getHfService().searchModels(payload || {});
      return { ok: true, ...r };
    })
  );

  ipcMain.handle('hf:detail', (_e, repoId) =>
    safeHfCall(async () => {
      await probeHardware(false);
      const r = await getHfService().getRepoDetail(String(repoId || ''));
      return { ok: true, ...r };
    })
  );

  ipcMain.handle('hf:preflight', (_e, payload) =>
    safeHfCall(async () => {
      const r = await getHfService().preflightRemoteFile(payload || {});
      return { ok: true, ...r };
    })
  );

  ipcMain.handle('hf:startDownload', (_e, payload) =>
    safeHfCall(async () => {
      await probeHardware(false);
      return getHfService().startDownload(payload || {});
    })
  );

  ipcMain.handle('hf:cancelDownload', (_e, taskId) => {
    try {
      return getHfService().cancelDownload(String(taskId || ''));
    } catch (err) {
      return { ok: false, message: err.message };
    }
  });

  ipcMain.handle('hf:listDownloads', () => {
    try {
      return { ok: true, tasks: getHfService().getActiveDownloads(), base: getHfService().getLastUsedBase() };
    } catch {
      return { ok: true, tasks: [] };
    }
  });

  ipcMain.handle('hf:recommend', (_e, payload) =>
    safeHfCall(async () => {
      await probeHardware(false);
      const r = await getHfService().recommendModels(payload || {});
      return { ok: true, ...r };
    })
  );

  // v4.7.0 P0-①：Agent 只读工具统一经编排账本（plan → execute → verified）
  ipcMain.handle('orchestrator:runRead', async (_e, payload) => {
    try {
      return await getOrchestratorService().runReadTool(payload || {});
    } catch (err) {
      const code = (err && err.code) || 'ORCHESTRATOR_UNAVAILABLE';
      return { ok: false, status: 'unavailable', code, error: { code, message: (err && err.message) || '编排层不可用' } };
    }
  });
  ipcMain.handle('orchestrator:status', () => {
    try {
      return getOrchestratorService().getStatus();
    } catch (err) {
      const code = (err && err.code) || 'ORCHESTRATOR_UNAVAILABLE';
      return { ok: false, status: 'unavailable', code, error: { code, message: (err && err.message) || '编排层不可用' } };
    }
  });
  // v4.7.0 P0-②：写工具审批门禁（planWrite → awaiting-approval → decideApproval → execute）
  // 写工具没有直连 IPC 兜底：编排层不可用时一律 unavailable，调用方 fail-closed。
  ipcMain.handle('orchestrator:planWrite', (_e, payload) => {
    try {
      return getOrchestratorService().planWriteTool(payload || {});
    } catch (err) {
      const code = (err && err.code) || 'ORCHESTRATOR_UNAVAILABLE';
      return { ok: false, status: 'unavailable', code, error: { code, message: (err && err.message) || '编排层不可用' } };
    }
  });
  ipcMain.handle('orchestrator:decideApproval', async (_e, payload) => {
    try {
      return await getOrchestratorService().decideApproval(payload || {});
    } catch (err) {
      const code = (err && err.code) || 'ORCHESTRATOR_UNAVAILABLE';
      return { ok: false, status: 'unavailable', code, error: { code, message: (err && err.message) || '编排层不可用' } };
    }
  });
  ipcMain.handle('orchestrator:operationState', (_e, payload) => {
    try {
      const operationId = typeof payload === 'string' ? payload : payload && payload.operationId;
      return getOrchestratorService().getOperationState(operationId);
    } catch (err) {
      const code = (err && err.code) || 'ORCHESTRATOR_UNAVAILABLE';
      return { ok: false, status: 'unavailable', code, error: { code, message: (err && err.message) || '编排层不可用' } };
    }
  });
  // v4.7.0 P1-A：恢复入口（账本权威的待处理列表 / 手动对账 / 交人工）。
  // 对账只对 ambiguous 生效并只调用工具只读 reconcile；交人工只对 ambiguous 生效；其余状态网关 fail-closed 拒绝。
  ipcMain.handle('orchestrator:recoveryList', () => {
    try {
      return getOrchestratorService().listRecoveryItems();
    } catch (err) {
      const code = (err && err.code) || 'ORCHESTRATOR_UNAVAILABLE';
      return { ok: false, status: 'unavailable', code, error: { code, message: (err && err.message) || '编排层不可用' } };
    }
  });
  ipcMain.handle('orchestrator:reconcileOperation', async (_e, payload) => {
    try {
      const operationId = typeof payload === 'string' ? payload : payload && payload.operationId;
      return await getOrchestratorService().reconcileOperation(operationId);
    } catch (err) {
      const code = (err && err.code) || 'ORCHESTRATOR_UNAVAILABLE';
      return { ok: false, status: 'unavailable', code, error: { code, message: (err && err.message) || '编排层不可用' } };
    }
  });
  ipcMain.handle('orchestrator:handoffOperation', (_e, payload) => {
    try {
      const operationId = typeof payload === 'string' ? payload : payload && payload.operationId;
      return getOrchestratorService().handoffOperation(operationId);
    } catch (err) {
      const code = (err && err.code) || 'ORCHESTRATOR_UNAVAILABLE';
      return { ok: false, status: 'unavailable', code, error: { code, message: (err && err.message) || '编排层不可用' } };
    }
  });

  // 窗口控制
  ipcMain.handle('win:minimize', () => win && win.minimize());
  ipcMain.handle('win:maximize', () => {
    if (!win) return false;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
    return win.isMaximized();
  });
  // v3.7 引擎更新中心：版本探测 / 一键升级 / 取消 / 手动 zip 导入 / 回滚 / 客户端更新提示
  ipcMain.handle('engine:status', () => getEngineUpdater().getStatus());
  ipcMain.handle('engine:proxyInfo', () => getEngineUpdater().getProxyInfo());
  ipcMain.handle('engine:testSources', (_e, payload) => getEngineUpdater().testSources(payload || {}));
  ipcMain.handle('engine:check', (_e, opts) => getEngineUpdater().check(opts || {}));
  ipcMain.handle('engine:upgrade', (_e, payload) => getEngineUpdater().upgrade(payload || {}));
  ipcMain.handle('engine:cancel', () => getEngineUpdater().cancel());
  ipcMain.handle('engine:pickZip', async () => {
    // 自动化测试注入：LLAMA_PICK_ZIP 指定固定 zip 路径（与 LLAMA_PICK_FILES 同约定）
    if (process.env.LLAMA_PICK_ZIP) return process.env.LLAMA_PICK_ZIP;
    const res = await dialog.showOpenDialog(win, {
      title: '选择 llama.cpp 引擎压缩包（Windows Vulkan x64）',
      defaultPath: app.getPath('downloads'),
      properties: ['openFile'],
      filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }]
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });
  ipcMain.handle('engine:importZip', (_e, payload) => getEngineUpdater().importZip(payload || {}));
  ipcMain.handle('engine:rollback', (_e, backupId) => getEngineUpdater().rollback(String(backupId || '')));
  ipcMain.handle('engine:checkAppUpdate', () => getEngineUpdater().checkAppUpdate());
  ipcMain.handle('engine:openDir', () => {
    const r = resolveLlama();
    if (r) shell.showItemInFolder(r.exe);
    return !!r;
  });
  ipcMain.handle('engine:openBackupsDir', async () => {
    const dir = path.join(app.getPath('userData'), 'engine-backups');
    fs.mkdirSync(dir, { recursive: true });
    await shell.openPath(dir);
    return dir;
  });

  ipcMain.handle('win:close', () => {
    const updater = getEngineUpdater();
    if (updater.isMutating()) return { ok: false, blocked: true, message: '正在替换引擎或重启服务，请稍候再关闭' };
    if (updater.isBusy()) updater.cancel();
    if (win) win.close();
    return { ok: true };
  });
}

// ---------------------------------------------------------------------------
// Hugging Face 服务单例
// ---------------------------------------------------------------------------

let hfService = null;
function getHfService() {
  if (hfService) return hfService;
  hfService = createHfService({
    getSettings: () => settings,
    getModelsDir: () => settings.modelsDir || '',
    getHardware: () => hwCache,
    isArchSupported: (arch) => getSupportedArchs().has(String(arch || '').toLowerCase()),
    log: (msg, level) => pushLog(msg, level),
    onProgress: (task) => {
      if (win && !win.isDestroyed()) win.webContents.send('hf:progress', task);
    },
    onFileDownloaded: () => {}
  });
  return hfService;
}

// ---------------------------------------------------------------------------
// Agent 工具编排服务单例（v4.7.0 P0-①：只读工具接账本）
// 账本放 userData/orchestrator-ledger.json；账本损坏时 fail-closed（不覆盖、不重置），
// 并把不可用状态抛给调用方，由渲染层回退旧直连只读路径。
// ---------------------------------------------------------------------------

// v4.7.0 P1-B：浏览器自动化主进程单例（懒启动系统 Chrome/Edge headless）
// 代理与 system-proxy 一致：settings.netProxy || detectSystemProxy()，作为 --proxy-server 启动参数传入
let browserService = null;
function getBrowserService() {
  if (browserService) return browserService;
  browserService = createBrowserService({
    getProxy: () => settings.netProxy || detectSystemProxy(),
    // 仅测试/本地 fixture 使用：设置后替换默认搜索引擎 URL 模板（含 {q} 占位符）
    searchUrlTemplate: process.env.LLAMA_SEARCH_URL_TEMPLATE || ''
  });
  return browserService;
}

let orchestratorService = null;
let orchestratorInitError = null;
function getOrchestratorService() {
  if (orchestratorService) return orchestratorService;
  if (orchestratorInitError) {
    const e = new Error(orchestratorInitError.message);
    e.code = orchestratorInitError.code;
    throw e;
  }
  try {
    orchestratorService = createOrchestratorService({
      ledgerPath: path.join(app.getPath('userData'), 'orchestrator-ledger.json'),
      deps: {
        scanAllModelsHealth: () => scanAllModelsHealth(),
        diagnoseModelReport: (opts) => diagnoseModelReport(opts),
        probeHardware: (force) => probeHardware(force),
        getHfService: () => getHfService(),
        getModelsDir: () => settings.modelsDir || '',
        getBrowserService: () => getBrowserService()
      },
      eventSink: (evt) => {
        if (!evt) return;
        const tail = evt.operationId ? ` · ${evt.operationId}` : '';
        pushLog(`[编排] ${evt.type}${evt.tool ? ` · ${evt.tool}` : ''}${tail}`, 'sys');
        // 只把事件编号/原因推给渲染层（不含 args 原文），用于刷新可见审批卡
        try {
          if (win && !win.isDestroyed()) {
            win.webContents.send('orchestrator:event', {
              type: evt.type || '',
              operationId: evt.operationId || '',
              approvalId: evt.approvalId || '',
              reason: evt.reason || '',
              source: evt.source || '',
              tool: evt.tool || '',
              status: evt.status || ''
            });
          }
        } catch {
          /* 推送失败不影响编排主流程 */
        }
      }
    });
    return orchestratorService;
  } catch (err) {
    orchestratorInitError = {
      code: (err && err.code) || 'ORCHESTRATOR_INIT_FAILED',
      message: (err && err.message) || String(err)
    };
    const e = new Error(orchestratorInitError.message);
    e.code = orchestratorInitError.code;
    throw e;
  }
}

// ---------------------------------------------------------------------------
// 引擎更新中心单例（v3.7）
// ---------------------------------------------------------------------------

let engineUpdater = null;
function getEngineUpdater() {
  if (engineUpdater) return engineUpdater;
  engineUpdater = createEngineUpdater({
    userDataDir: app.getPath('userData'),
    ghApiBase: process.env.LLAMA_LAUNCHER_GH_API || undefined,
    getEngine: () => {
      const r = resolveLlama();
      return r ? { exe: r.exe, dir: path.dirname(r.exe), source: r.source, version: llamaVersion, tag: buildTag(llamaVersion) } : null;
    },
    getServerState: () => ({ ...state, hasChild: !!child }),
    getSettings: () => settings,
    detectSystemProxy: () => detectSystemProxy(),
    getAppVersion: () => app.getVersion(),
    getBundledDir: () => {
      const c = llamaCandidates().find((x) => x.source === 'bundled');
      return c && c.exe ? path.dirname(c.exe) : '';
    },
    probeVersion: (exe) => probeLlamaVersion(exe),
    stopServerForUpdate: async () => {
      if (!child && !state.external && (state.status === 'stopped' || state.status === 'error')) return true;
      stopServer();
      return waitForStatus('stopped', 10000);
    },
    startServerForUpdate: async () => {
      const cur = await startServer();
      if (cur && cur.status === 'error') throw new Error(cur.message || '服务启动失败');
      return cur;
    },
    waitForHealthy: (timeoutMs) => waitForServerHealthy(timeoutMs || 30000),
    onEngineChanged: (info) => {
      if (info && typeof info.version === 'string') llamaVersion = info.version;
      broadcastState();
    },
    log: (msg, level) => pushLog(msg, level || 'sys'),
    onEvent: (evt) => {
      if (win && !win.isDestroyed()) win.webContents.send('engine:progress', evt);
    }
  });
  return engineUpdater;
}

// ---------------------------------------------------------------------------
// 窗口
// ---------------------------------------------------------------------------

function createWindow() {
  const iconPath = path.join(__dirname, 'assets', 'icon.ico');
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1180,
    minHeight: 720,
    show: false,
    frame: false,
    backgroundColor: THEME_WINDOW_BG[resolvedTheme()] || THEME_WINDOW_BG.light,
    title: APP_NAME,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });
  win.setMenu(null);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  win.once('ready-to-show', () => {
    win.show();
    if (IS_SMOKE) runSmokeTest();
  });
  win.on('closed', () => {
    win = null;
  });
  win.on('maximize', () => win && win.webContents.send('win:maximized', true));
  win.on('unmaximize', () => win && win.webContents.send('win:maximized', false));

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) {
      e.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    }
  });
}

// ---------------------------------------------------------------------------
// 冒烟测试：electron . --smoke-test [--smoke-shot=<png>]
// 流程：待机界面 → 打开/关闭设置抽屉 → 启动服务 → 界面反映运行中 + 模型接口可达
//      → 停止服务 → 无 llama 残留 → 再启动并在运行中退出（验证 before-quit 清理）
// ---------------------------------------------------------------------------

async function runSmokeTest() {
  const shotArg = process.argv.find((a) => a.startsWith('--smoke-shot='));
  const shotPath = shotArg ? shotArg.slice('--smoke-shot='.length) : '';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const report = [];
  const log = (m) => {
    report.push(m);
    console.log('[smoke]', m);
  };
  const js = (code) => win.webContents.executeJavaScript(code);
  const shoot = async (suffix) => {
    if (!shotPath) return;
    try {
      const img = await win.webContents.capturePage();
      fs.writeFileSync(shotPath.replace(/\.png$/i, `${suffix}.png`), img.toPNG());
      log(`captured ${suffix}`);
    } catch (err) {
      log(`capture failed: ${err.message}`);
    }
  };

  try {
    await sleep(1200);
    const ui = await js(`(() => {
      const img = document.querySelector('.brand-logo');
      const bLogo = document.querySelector('.b-logo');
      return {
        logo: !!((img && img.complete && img.naturalWidth > 0) || (bLogo && bLogo.textContent.trim())),
        service: document.body.dataset.service || '',
        view: document.body.dataset.view || '',
        navTabs: ['navChat', 'navModels', 'navAgents'].filter((id) => !!document.getElementById(id)).length,
        hasChat: !!document.getElementById('messages'),
        hasComposer: !!document.getElementById('input'),
        hasSettings: !!document.getElementById('settingsDrawer'),
        hasEmpty: !!document.getElementById('emptyState')
      };
    })()`);
    log(`ui=${JSON.stringify(ui)}`);
    if (!ui.logo) throw new Error('brand logo failed to load');
    if (ui.service !== 'stopped' || !ui.hasChat || !ui.hasComposer || !ui.hasSettings) {
      throw new Error('renderer did not initialise');
    }
    if (ui.view !== 'chat' || ui.navTabs !== 3) throw new Error('v3 navigation not initialised');
    await shoot('-idle');
    log(`initial status=${state.status}`);

    // v3 工作区：模型
    await js(`document.getElementById('navModels').click()`);
    await sleep(320);
    const modelsView = await js(`({
      view: document.body.dataset.view,
      shown: !document.getElementById('viewModels').hidden,
      chatHidden: document.getElementById('viewChat').hidden,
      hasEmpty: !!document.getElementById('modelsEmpty'),
      hasStats: ['statDir', 'statTotal', 'statLoaded'].every((id) => !!document.getElementById(id))
    })`);
    log(`modelsView=${JSON.stringify(modelsView)}`);
    if (modelsView.view !== 'models' || !modelsView.shown || !modelsView.chatHidden || !modelsView.hasEmpty || !modelsView.hasStats) {
      throw new Error('models workspace failed to render');
    }
    await shoot('-models');

    // v3.1.2 工作区：智能体（左侧为类目，右侧为该类目下的小智能体）
    await js(`document.getElementById('navAgents').click()`);
    await sleep(320);
    const agentsView = await js(`(() => {
      const allBtn = document.querySelector('.agent-list-item[data-cat="all"]');
      if (allBtn) allBtn.click();
      return {
        view: document.body.dataset.view,
        shown: !document.getElementById('viewAgents').hidden,
        cards: document.querySelectorAll('.agent-card').length,
        sidebarItems: document.querySelectorAll('.agent-list-item[data-cat]').length,
        catTitle: (document.getElementById('agentsCatTitle') || {}).textContent || ''
      };
    })()`);
    log(`agentsView=${JSON.stringify(agentsView)}`);
    if (agentsView.view !== 'agents' || !agentsView.shown || agentsView.cards < 6 || agentsView.sidebarItems < 4) {
      throw new Error('agents workspace failed to render');
    }

    // 类目点击验证：点击「模型与工具」类目 → 留在智能体页，右侧只显示该类目的工具智能体
    const catClick = await js(`(() => {
      const catBtn = document.querySelector('.agent-list-item[data-cat="ops"]');
      if (!catBtn) return { found: false };
      catBtn.click();
      const activeCats = document.querySelectorAll('.agent-list-item[data-cat].is-active');
      const ids = Array.from(document.querySelectorAll('#agentsGrid .agent-card')).map((c) => c.dataset.id);
      return {
        found: true,
        view: document.body.dataset.view,
        activeCatCount: activeCats.length,
        activeCatId: activeCats[0] && activeCats[0].dataset.cat,
        ids
      };
    })()`);
    log(`categoryClick=${JSON.stringify(catClick)}`);
    if (!catClick.found || catClick.view !== 'agents' || catClick.activeCatCount !== 1 || catClick.activeCatId !== 'ops' || catClick.ids.length < 2 || !catClick.ids.includes('model-doctor')) {
      throw new Error('agent category filtering or stay-in-place behavior failed');
    }
    await js(`(() => { const b = document.querySelector('.agent-list-item[data-cat="all"]'); if (b) b.click(); })()`);
    await sleep(150);
    await shoot('-agents');

    await js(`document.getElementById('btnNewAgent2').click()`);
    await sleep(300);
    const modalOpen = await js(`({
      open: !document.getElementById('agentModal').hidden,
      title: document.getElementById('agentModalTitle').textContent,
      icons: document.querySelectorAll('#agentIconRow .icon-opt').length,
      focused: document.activeElement && document.activeElement.id
    })`);
    log(`agentModal=${JSON.stringify(modalOpen)}`);
    if (!modalOpen.open || modalOpen.icons < 6) throw new Error('agent modal failed to open');
    await shoot('-agent-modal');
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(260);
    const modalClosed = await js(`document.getElementById('agentModal').hidden`);
    log(`agent modal closed=${modalClosed}`);
    if (!modalClosed) throw new Error('agent modal did not close on Escape');

    // 回到对话工作区
    await js(`document.getElementById('navChat').click()`);
    await sleep(300);
    const backChat = await js(`({
      view: document.body.dataset.view,
      shown: !document.getElementById('viewChat').hidden,
      agentChip: document.getElementById('agentChipName').textContent,
      suggestions: document.querySelectorAll('.suggest-card').length
    })`);
    log(`backChat=${JSON.stringify(backChat)}`);
    if (backChat.view !== 'chat' || !backChat.shown || !backChat.agentChip || backChat.suggestions < 1) {
      throw new Error('failed to return to chat workspace');
    }

    // 设置抽屉：打开 → 字段齐全 → 截图 → Esc 关闭
    await js(`document.getElementById('btnSettings').click()`);
    await sleep(450);
    const drawer = await js(`({
      open: document.body.dataset.drawer === 'open',
      visible: document.getElementById('settingsDrawer').classList.contains('is-open'),
      fields: ['inputPort', 'valModelsDir', 'valExe', 'inputCtx', 'selectGpu', 'inputTemp', 'inputSystem', 'toggleAutoStart', 'logView'].every((id) => !!document.getElementById(id)),
      engineNav: !!document.querySelector('.set-nav-item[data-set="engine"]'),
      engineFields: ['engineCurrentTag', 'btnEngineCheck', 'btnEngineUpgrade', 'engineBackupList', 'btnAppUpdateCheck'].every((id) => !!document.getElementById(id))
    })`);
    log(`drawer=${JSON.stringify(drawer)}`);
    if (!drawer.open || !drawer.visible || !drawer.fields) throw new Error('settings drawer failed to open');
    if (!drawer.engineNav || !drawer.engineFields) throw new Error('v3.7 engine update center missing');
    await shoot('-settings');
    // v3.7 引擎更新中心：切到「引擎更新」分区并读取当前引擎信息
    await js(`document.querySelector('.set-nav-item[data-set="engine"]').click()`);
    await sleep(500);
    const engineUi = await js(`({
      active: (document.querySelector('.set-nav-item.is-active') || {}).dataset ? document.querySelector('.set-nav-item.is-active').dataset.set : '',
      sectionShown: !document.querySelector('.set-section[data-set="engine"]').hidden,
      tag: (document.getElementById('engineCurrentTag').textContent || '').trim(),
      meta: (document.getElementById('engineCurrentMeta').textContent || '').trim(),
      dir: (document.getElementById('engineDir').textContent || '').trim()
    })`);
    log(`engineUi=${JSON.stringify(engineUi)}`);
    if (engineUi.active !== 'engine' || !engineUi.sectionShown || !engineUi.tag || engineUi.tag === '未找到' || !engineUi.meta) {
      throw new Error('engine update center failed to render current engine');
    }
    await shoot('-settings-engine');
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(400);
    const drawerClosed = await js(`document.body.dataset.drawer !== 'open'`);
    log(`drawer closed=${drawerClosed}`);
    if (!drawerClosed) throw new Error('settings drawer did not close');

    await startServer();
    log(`start requested -> ${state.status}`);
    const t0 = Date.now();
    while (Date.now() - t0 < 30000 && state.status !== 'running' && state.status !== 'error') await sleep(200);
    log(`waited ${Date.now() - t0}ms -> status=${state.status}${state.message ? ` (${state.message})` : ''}`);
    if (state.status !== 'running') throw new Error(`service did not reach running: ${state.message}`);

    const h = await checkHealth(state.port, 2000);
    log(`health=${JSON.stringify(h)}`);
    if (!h.ok) throw new Error('health not ok');

    await sleep(1300);
    const runningUi = await js(`({
      service: document.body.dataset.service,
      models: document.body.dataset.models,
      banner: !document.getElementById('chatBanner').hidden,
      composerReady: !document.getElementById('btnSend').disabled || !!document.getElementById('input').value
    })`);
    log(`runningUi=${JSON.stringify(runningUi)}`);
    if (runningUi.service !== 'running') throw new Error('renderer not reflecting running state');

    // 渲染进程直接访问 llama-server（验证 CSP/CORS 与模型列表拉取）
    const fetchInfo = await js(`fetch('http://127.0.0.1:${state.port}/v1/models').then((r) => r.json()).then((j) => ({ ok: true, count: (j.data || []).length })).catch((e) => ({ ok: false, error: String(e) }))`);
    log(`renderer fetch /v1/models=${JSON.stringify(fetchInfo)}`);
    if (!fetchInfo.ok) throw new Error(`renderer fetch blocked: ${fetchInfo.error}`);
    await shoot('-running');

    const stoppedRouterPid = state.pid;
    const stoppedPort = state.port;
    stopServer();
    const t1 = Date.now();
    while (Date.now() - t1 < 12000 && state.status !== 'stopped') await sleep(150);
    log(`stop waited ${Date.now() - t1}ms -> status=${state.status}`);
    if (state.status !== 'stopped') throw new Error('stop failed');
    await sleep(400);
    await shoot('-stopped');

    // 只校验本次测试拉起的 router 端口与子进程确实退出，不误伤用户或其它实例正在运行的 llama.exe
    const portStillOpen = await checkHealth(stoppedPort, 1000);
    let ownPidAlive = false;
    if (stoppedRouterPid) {
      try {
        process.kill(stoppedRouterPid, 0);
        ownPidAlive = true;
      } catch {
        ownPidAlive = false;
      }
    }
    log(`after stop: port ${stoppedPort} responding=${portStillOpen.ok}, ownRouterPid ${stoppedRouterPid} alive=${ownPidAlive}`);
    if (portStillOpen.ok || ownPidAlive) throw new Error('own llama server still alive after stop');

    // 再启动一次，然后「服务运行中直接退出」：before-quit 必须清理子进程
    await startServer();
    const t2 = Date.now();
    while (Date.now() - t2 < 30000 && state.status !== 'running' && state.status !== 'error') await sleep(200);
    log(`quit-test restart -> status=${state.status}`);
    if (state.status !== 'running') throw new Error('restart for quit-test failed');

    if (shotPath) fs.writeFileSync(shotPath.replace(/\.png$/i, '.report.txt'), `${report.join('\n')}\nQUIT_WITH_RUNNING\n`, 'utf8');
    log('QUIT_WITH_RUNNING');
    app.quit();
  } catch (err) {
    log(`SMOKE_FAIL ${err.message}`);
    if (shotPath) {
      try {
        await shoot('-fail');
        fs.writeFileSync(shotPath.replace(/\.png$/i, '.report.txt'), `${report.join('\n')}\n`, 'utf8');
      } catch {
        /* 忽略 */
      }
    }
    killChildSync();
    app.exit(1);
  }
}

// ---------------------------------------------------------------------------
// 应用生命周期
// ---------------------------------------------------------------------------

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });

  app.whenReady().then(async () => {
    loadSettings();
    // 第三轮 B：先落 nativeTheme，再建窗口 —— 保证 theme:sync / matchMedia / 窗口底色三处一致
    applyNativeTheme();
    // 「跟随系统」时 OS 外观变化：只同步主窗口底色；渲染层由 matchMedia('(prefers-color-scheme: dark)') 自行跟随
    nativeTheme.on('updated', () => {
      if (win && !win.isDestroyed()) {
        try {
          win.setBackgroundColor(THEME_WINDOW_BG[resolvedTheme()] || THEME_WINDOW_BG.light);
        } catch {
          /* 忽略 */
        }
      }
    });
    state.port = settings.port;
    const r = resolveLlama();
    if (r) llamaVersion = await probeLlamaVersion(r.exe);
    getHfService();
    // v4.7.0 P0-①：编排账本启动恢复——只把在途 dispatched 操作转 ambiguous 等待对账，绝不自动重发请求
    try {
      const rec = getOrchestratorService().recover();
      if (rec && rec.actions && rec.actions.length) {
        pushLog(`编排账本启动恢复：${rec.actions.length} 条未完成操作待处理（不自动重发）`, 'sys');
      }
      const approvalActs = (rec && rec.approvals) || [];
      if (approvalActs.length) {
        const expired = approvalActs.filter((a) => a.action === 'expired').length;
        const handed = approvalActs.filter((a) => a.action === 'escalate-invalidated' || a.action === 'escalate-resume-required').length;
        pushLog(`编排审批启动核对：${approvalActs.length} 条（仍待确认 ${approvalActs.length - expired - handed}，已超时失效 ${expired}，已转人工处理 ${handed}）`, 'sys');
      }
    } catch (err) {
      pushLog(`编排账本不可用：只读工具回退兼容路径；写工具（下载等）在恢复前不可用：${(err && err.message) || err}`, 'warn');
    }
    probeHardware(false).catch(() => {});
    registerIpc();
    createWindow();

    // 启动即拉起服务（冒烟测试下由测试脚本显式控制）
    if (settings.autoStart && !IS_SMOKE) {
      setTimeout(() => {
        startServer().catch(() => {});
      }, 250);
    }
  });

  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => {
    try {
      if (hfService) hfService.cancelAllDownloads();
    } catch {
      /* 忽略 */
    }
    try {
      if (engineUpdater) engineUpdater.cancel();
    } catch {
      /* 忽略 */
    }
    try {
      if (orchestratorService) orchestratorService.dispose();
    } catch {
      /* 忽略 */
    }
    try {
      if (browserService) browserService.dispose().catch(() => {});
    } catch {
      /* 忽略 */
    }
    try {
      if (whisperDownloadJob) whisperDownloadJob.controller.abort();
      for (const c of mediaJobs.values()) c.abort();
    } catch {
      /* 忽略 */
    }
    killChildSync();
  });
}