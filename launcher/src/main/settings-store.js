'use strict';

/**
 * v4.8.0 架构 P1a · 设置存储（纯 Node，可脱离 Electron 单测）
 *
 * 职责（从 main.js 原样搬移，行为等价）：
 *   - DEFAULT_SETTINGS / SERVER_SETTING_KEYS
 *   - validateSettingsPatch：白名单原子校验（任一键非法即整体拒绝）
 *   - sanitizeSettings：读盘容错归一化（逐键回退 + 旧键迁移）
 *   - describeSettingsChange：设置变更 toast 文案（只列实际变化的字段）
 *   - createSettingsStore：settings.json 的加载 / 保存
 *
 * 不依赖 electron：userDataDir 与 fs 由调用方注入（main.js 用 app.getPath('userData') + node:fs）。
 */

const path = require('node:path');

const DEFAULT_PORT = 9931;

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

/**
 * 设置变更 toast 文案：只列本次实际发生变化的字段（changed），避免把未变更字段也写进提示。
 * v3.6.3（Q-RP-001）口径原样保留：线程数 / 批处理线程数 / 批大小 / 物理批大小 / KV 缓存精度 / 历史思考保留均有专属文案。
 *
 * @param {string[]} changed 实际发生变化的键（next[k] !== prev[k]）
 * @param {object} next 变更后的完整设置
 * @param {{ effectiveCtxSize?: () => number, themeLabel?: () => string }} [opts]
 * @returns {string} 以 ' · ' 连接的提示文案；无命中字段时为「设置已保存」
 */
function describeSettingsChange(changed, next, opts) {
  const o = opts || {};
  const effectiveCtxSize = typeof o.effectiveCtxSize === 'function' ? o.effectiveCtxSize : () => next.ctxSize;
  const themeLabel = typeof o.themeLabel === 'function' ? o.themeLabel : () => '浅色';
  const parts = [];
  if (changed.includes('ctxSize')) {
    parts.push(next.ctxSize > 0 ? `上下文长度已设为 ${next.ctxSize}` : `上下文已设为跟随模型原生（当前生效 ${effectiveCtxSize()}）`);
  }
  if (changed.includes('parallelSlots')) parts.push(`并发槽位已设为 ${next.parallelSlots}`);
  if (changed.includes('gpuLayers')) {
    const g = next.gpuLayers;
    parts.push(g === 'auto' ? 'GPU 层数已设为：自动' : g === 'all' ? 'GPU 层数已设为：全部' : `GPU 层数已设为 ${g}`);
  }
  if (changed.includes('flashAttn')) parts.push(`Flash Attention 已设为 ${next.flashAttn}`);
  if (changed.includes('kvCacheType')) parts.push(`KV 缓存精度已设为 ${next.kvCacheType}`);
  if (changed.includes('loadMode')) {
    const lm = next.loadMode;
    parts.push(lm === 'mmap+mlock' ? '模型载入方式已设为：锁定内存（mmap+mlock）' : lm === 'mmap' ? '模型载入方式已设为：仅内存映射（mmap）' : '模型载入方式已设为：自动（auto）');
  }
  if (changed.includes('threads')) {
    parts.push(next.threads === -1 ? '生成线程数已设为：自动' : `生成线程数已设为 ${next.threads}`);
  }
  if (changed.includes('threadsBatch')) {
    parts.push(next.threadsBatch === 0 ? '批处理线程数已设为：默认' : `批处理线程数已设为 ${next.threadsBatch}`);
  }
  if (changed.includes('batchSize')) parts.push(`批大小已设为 ${next.batchSize}`);
  if (changed.includes('ubatchSize')) parts.push(`物理批大小已设为 ${next.ubatchSize}`);
  if (changed.includes('reasoningPreserve')) parts.push(next.reasoningPreserve ? '历史思考保留已开启' : '历史思考保留已关闭');
  if (changed.includes('temperature')) parts.push(`温度已设为 ${next.temperature.toFixed(2)}`);
  if (changed.includes('thinkingLevel')) {
    const lv = next.thinkingLevel;
    const label = lv === 'auto' ? '跟随模板' : lv === 'off' ? '不思考' : lv === 'low' ? '低' : lv === 'medium' ? '中' : '高';
    parts.push(`全局默认思考强度已设为「${label}」（新会话生效，无需重启）`);
  }
  if (['topP', 'topK', 'repeatPenalty', 'maxTokens'].some((k) => changed.includes(k))) {
    parts.push('生成采样参数已更新（下次提问立即生效，无需重启）');
  }
  if (changed.includes('systemPrompt')) parts.push('系统提示词已更新（新会话或下次提问生效）');
  if (changed.includes('theme')) parts.push(`外观已切换为「${themeLabel()}」`);
  if (['autoStart', 'hfRoute', 'hfCustomMirror', 'hfProxy', 'netProxy', 'hfToken'].some((k) => changed.includes(k))) {
    parts.push('模型下载与网络设置已保存');
  }
  if (['engineDownloadSource', 'engineCustomSource', 'engineCustomSources'].some((k) => changed.includes(k))) {
    parts.push('引擎下载源设置已保存（下次下载生效）');
  }
  if (!parts.length) parts.push('设置已保存');
  return parts.join(' · ');
}

/**
 * settings.json 读写（userDataDir 与 fs 注入，便于纯 Node 单测；行为与 main.js 原 loadSettings/saveSettings 等价）。
 *   load(): 文件不存在 / 解析失败 → 返回 DEFAULT_SETTINGS 副本（不抛错）
 *   save(settings): mkdir -p + 写 JSON（2 空格缩进）；失败返回 { ok:false, error }，由调用方记日志
 */
function createSettingsStore({ userDataDir, fs }) {
  const file = path.join(userDataDir, 'settings.json');
  return {
    file,
    load() {
      try {
        return sanitizeSettings(JSON.parse(fs.readFileSync(file, 'utf8')));
      } catch {
        /* 首次运行没有设置文件 / 文件损坏：回退默认值 */
        return { ...DEFAULT_SETTINGS };
      }
    },
    save(settings) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(settings, null, 2), 'utf8');
        return { ok: true };
      } catch (err) {
        return { ok: false, error: (err && err.message) || String(err) };
      }
    }
  };
}

module.exports = {
  DEFAULT_PORT,
  DEFAULT_SETTINGS,
  SERVER_SETTING_KEYS,
  validateSettingsPatch,
  sanitizeSettings,
  describeSettingsChange,
  createSettingsStore
};
