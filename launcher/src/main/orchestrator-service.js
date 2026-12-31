'use strict';

/**
 * Llama 启动台 · orchestrator-service.js（v4.7.0 P0-①：只读工具接账本；P0-②：写工具审批门禁）
 *
 * 位置：主进程侧编排服务。把 launcher 的「只读工具」与「写工具」注册进 agent-orchestrator 的账本状态机：
 *   - model-doctor  : 模型体检（scan 全库扫描 / diagnose 单模型诊断）           [read]
 *   - hf-search     : Hugging Face 只读检索（search / recommend / detail）      [read]
 *   - prompt-studio : 提示词工坊离线预处理（领域识别 + 3 个关键问题 + 默认预选） [read]
 *   - hf-download   : 开始下载 Hugging Face 仓库的 GGUF 文件到本地模型目录      [write · 必须审批]
 *
 * 设计约束（对应 docs/v4.7.0-Agent工具编排与浏览器自动化-设计与发布评审.md 第 5 节 P0-① / P0-②）：
 *   1. 只读工具 risk:'read' / approval:'none'，走 runReadTool（plan → execute → verify 全流程落账）。
 *   2. 写工具 risk:'write' / approval:'required'，只能经 planWriteTool → awaiting-approval，
 *      再由 decideApproval 接受白名单决定（'approved' | 'rejected'）后执行；渲染层无法携带参数，也不存在直连写入口。
 *   3. 审批绑定账本中的 approvalId + operationId + round + argsDigest；批准后在同一个 decideApproval 调用内 execute，
 *      执行前 orchestration 层二次校验 approved 审批与当前参数摘要匹配。
 *   4. 审批有效期默认 10 分钟（approvalTimeoutMs / 环境变量 LLAMA_APPROVAL_TTL_MS 覆盖，测试用）：
 *      到点未决定 → 审批 expired + 操作 escalate(handoff)，迟到批准/重复回复一律 already-settled，不执行。
 *   5. 重启恢复：未过期 pending 仍可继续批准（只执行一次）；已过期 pending 自动失效；
 *      无 pending 的僵尸 awaiting-approval → handoff；已批准但未 execute 的写操作 → handoff(resume-required)，不自动执行；
 *      在途 dispatched → ambiguous（由 Orchestrator.recover 负责），绝不自动重发。
 *   6. 写工具没有任何直连回退：账本损坏等导致编排层不可用时，planWriteTool 返回 unavailable，调用方必须 fail-closed。
 *
 * 依赖注入 deps（主进程传入，单测可替换为假实现）：
 *   { scanAllModelsHealth, diagnoseModelReport, probeHardware, getHfService, getModelsDir }
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  Orchestrator,
  OrchestratorError,
  ToolError,
  OP_STATUS,
  TERMINAL_STATUSES,
  APPROVAL_DECISIONS
} = require('../shared/agent-orchestrator');
const PromptStudio = require('../renderer/prompt-studio.js');
const Doc = require('../shared/model-doctor');
const { buildBrowserToolDefs } = require('./browser-tools');

const READ_TOOL_NAMES = Object.freeze(['model-doctor', 'hf-search', 'prompt-studio']);
const WRITE_TOOL_NAMES = Object.freeze(['hf-download']);
// v4.7.0 P1-B：仅在 deps.getBrowserService 存在时注册（既有不注入浏览器依赖的测试/工具清单保持不变）
const BROWSER_READ_TOOL_NAMES = Object.freeze(['browser-open', 'browser-observe', 'web-search', 'browser-read', 'browser-find']);
const BROWSER_WRITE_TOOL_NAMES = Object.freeze(['browser-submit']);
const HF_REPO_ID_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HF_SORTS = Object.freeze(['downloads', 'likes', 'lastModified']);
const DEFAULT_APPROVAL_TTL_MS = 10 * 60 * 1000;
// 审批超时定时器遇到瞬时持久化异常（如文件被占用）时的退避重试：最多 3 次，间隔 250 / 500 / 750ms。
const APPROVAL_EXPIRY_MAX_RETRIES = 3;
const APPROVAL_EXPIRY_RETRY_MS = 250;
const MAX_DOWNLOAD_FILES = 16;
const MAX_FILE_PATH_LEN = 512;
const SAFE_REPO_FILE_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;
const RECOVERY_KIND_ORDER = Object.freeze({ approval: 0, ambiguous: 1, handoff: 2 });
const TOOL_FALLBACK_LABELS = Object.freeze({
  'model-doctor': '模型体检',
  'hf-search': '模型检索',
  'prompt-studio': '提示词工坊',
  'hf-download': '模型下载',
  'browser-open': '网页浏览',
  'browser-observe': '网页观察',
  'web-search': '联网搜索',
  'browser-read': '网页正文',
  'browser-find': '页内检索',
  'browser-submit': '网页提交'
});

function clone(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function statFileSize(fp) {
  try {
    const st = fs.statSync(fp);
    return st.isFile() ? st.size : -1;
  } catch {
    return -1;
  }
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function wrapToolError(err, code, fallbackMessage) {
  if (err instanceof ToolError) return err;
  return new ToolError({
    code: (err && typeof err.code === 'string' && err.code) || code,
    message: (err && err.message) || fallbackMessage || code,
    sent: false,
    retryable: false,
    cause: err
  });
}

function buildReadToolDefs(deps = {}) {
  const probeHardware = typeof deps.probeHardware === 'function' ? deps.probeHardware : async () => null;

  const modelDoctor = {
    name: 'model-doctor',
    risk: 'read',
    approval: 'none',
    maxAttempts: 1,
    description: '模型体检：scan 全库扫描 / diagnose 单模型诊断',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['scan', 'diagnose'] },
        modelId: { type: 'string', minLength: 1 },
        filePath: { type: 'string', minLength: 1 },
        modelStatus: { type: 'string', minLength: 1 }
      }
    },
    validate(args) {
      const errors = [];
      if (args.action === 'scan') {
        for (const k of ['modelId', 'filePath', 'modelStatus']) {
          if (args[k] !== undefined) errors.push(`scan 不接受 ${k}`);
        }
      } else if (args.action === 'diagnose') {
        if (!isNonEmptyString(args.modelId) && !isNonEmptyString(args.filePath)) errors.push('diagnose 需要 modelId 或 filePath');
      }
      return errors;
    },
    async invoke(args) {
      try {
        if (args.action === 'scan') {
          const scan = await deps.scanAllModelsHealth();
          if (!scan || scan.ok === false) {
            throw new ToolError({ code: 'MODEL_SCAN_FAILED', message: (scan && (scan.message || scan.error)) || '全库体检失败', sent: false });
          }
          return scan;
        }
        const opts = {};
        if (isNonEmptyString(args.modelId)) opts.modelId = args.modelId;
        if (isNonEmptyString(args.filePath)) opts.filePath = args.filePath;
        if (isNonEmptyString(args.modelStatus)) opts.modelStatus = args.modelStatus;
        const rep = await deps.diagnoseModelReport(opts);
        if (!rep || typeof rep !== 'object') {
          throw new ToolError({ code: 'MODEL_DIAGNOSE_FAILED', message: '无法读取该模型的诊断信息', sent: false });
        }
        return rep;
      } catch (err) {
        throw wrapToolError(err, args.action === 'scan' ? 'MODEL_SCAN_FAILED' : 'MODEL_DIAGNOSE_FAILED', '模型体检失败');
      }
    },
    verify(result) {
      if (!result || typeof result !== 'object') return { ok: false, error: { message: '模型体检返回为空' } };
      if (Array.isArray(result.items) && typeof result.total === 'number') {
        return {
          ok: true,
          evidence: { kind: 'model-scan', total: result.total, okCount: result.okCount || 0, warnCount: result.warnCount || 0, errorCount: result.errorCount || 0 }
        };
      }
      if (typeof result.verdict === 'string' && typeof result.severity === 'string') {
        return { ok: true, evidence: { kind: 'model-diagnosis', modelId: result.modelId || '', severity: result.severity } };
      }
      return { ok: false, error: { message: '模型体检返回结构异常（缺少 items/total 或 verdict/severity）' } };
    }
  };

  const hfSearch = {
    name: 'hf-search',
    risk: 'read',
    approval: 'none',
    maxAttempts: 1,
    description: 'Hugging Face 只读检索：search / recommend / detail',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['search', 'recommend', 'detail'] },
        query: { type: 'string', minLength: 1 },
        repoId: { type: 'string', minLength: 3 },
        intent: { type: 'string', minLength: 1 },
        sort: { type: 'string', enum: HF_SORTS },
        limit: { type: 'integer', minimum: 1, maximum: 50 }
      }
    },
    validate(args) {
      const errors = [];
      if (args.action === 'detail') {
        if (!isNonEmptyString(args.repoId)) errors.push('detail 需要 repoId');
        else if (!HF_REPO_ID_RE.test(args.repoId.trim())) errors.push('repoId 格式应为 作者/仓库名');
        for (const k of ['query', 'intent', 'sort', 'limit']) {
          if (args[k] !== undefined) errors.push(`detail 不接受 ${k}`);
        }
      } else if (args.action === 'search') {
        if (!isNonEmptyString(args.query)) errors.push('search 需要 query');
        for (const k of ['repoId', 'intent']) {
          if (args[k] !== undefined) errors.push(`search 不接受 ${k}`);
        }
      } else if (args.action === 'recommend') {
        if (!isNonEmptyString(args.intent)) errors.push('recommend 需要 intent');
        for (const k of ['repoId', 'query', 'sort']) {
          if (args[k] !== undefined) errors.push(`recommend 不接受 ${k}`);
        }
      }
      return errors;
    },
    async invoke(args) {
      try {
        const svc = deps.getHfService();
        if (!svc) throw new ToolError({ code: 'HF_SERVICE_UNAVAILABLE', message: 'Hugging Face 服务不可用', sent: false });
        if (args.action === 'detail') {
          await probeHardware(false);
          return await svc.getRepoDetail(String(args.repoId).trim());
        }
        if (args.action === 'search') {
          return await svc.searchModels({ query: args.query, sort: args.sort || 'downloads', limit: args.limit || 12 });
        }
        await probeHardware(false);
        return await svc.recommendModels({ intent: args.intent, limit: args.limit || 6 });
      } catch (err) {
        throw wrapToolError(err, `HF_${String(args.action || '').toUpperCase()}_FAILED`, '搜索 Hugging Face 失败');
      }
    },
    verify(result) {
      if (!result || typeof result !== 'object') return { ok: false, error: { message: 'Hugging Face 返回为空' } };
      if (result.repo && typeof result.repo === 'object' && Array.isArray(result.groups)) {
        return { ok: true, evidence: { kind: 'hf-detail', repoId: result.repo.id || '', groups: result.groups.length } };
      }
      if (Array.isArray(result.items)) {
        return { ok: true, evidence: { kind: 'hf-list', count: result.items.length, base: result.base || '' } };
      }
      return { ok: false, error: { message: 'Hugging Face 返回结构异常（缺少 repo/groups 或 items）' } };
    }
  };

  const promptStudio = {
    name: 'prompt-studio',
    risk: 'read',
    approval: 'none',
    maxAttempts: 1,
    description: '提示词工坊离线预处理：领域识别 + 3 个关键问题 + 默认预选',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['userText'],
      properties: {
        userText: { type: 'string', minLength: 1 }
      }
    },
    validate(args) {
      return isNonEmptyString(args.userText) ? [] : ['userText 不能为空白'];
    },
    async invoke(args) {
      try {
        const userText = String(args.userText);
        const domain = PromptStudio.detectDomain(userText);
        const questions = PromptStudio.buildQuestions(domain, userText);
        const selections = PromptStudio.defaultSelections(questions);
        const domainLabel = (PromptStudio.DOMAINS.find((d) => d.key === domain) || {}).label || '提示词';
        return { domain, domainLabel, questions, selections, userInput: userText };
      } catch (err) {
        throw wrapToolError(err, 'PROMPT_STUDIO_FAILED', '提示词工坊预处理失败');
      }
    },
    verify(result) {
      if (!result || typeof result.domain !== 'string' || !Array.isArray(result.questions) || !result.questions.length || !result.selections || typeof result.selections !== 'object') {
        return { ok: false, error: { message: '提示词工坊返回结构异常' } };
      }
      return { ok: true, evidence: { kind: 'prompt-studio', domain: result.domain, questionCount: result.questions.length } };
    }
  };

  return [modelDoctor, hfSearch, promptStudio];
}

// ---------------------------------------------------------------------------
// 写工具契约（v4.7.0 P0-②：审批门禁）
// ---------------------------------------------------------------------------

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function basenameOf(p) {
  return String(p || '').split('/').pop() || '';
}

/** hf-download 跨字段参数校验（validateSchema 不支持数组元素子 schema，所以放这里） */
function validateHfDownloadArgs(args) {
  const errors = [];
  const repoId = typeof args.repoId === 'string' ? args.repoId.trim() : '';
  if (!HF_REPO_ID_RE.test(repoId)) errors.push('repoId 格式应为 作者/仓库名');
  const files = args.files;
  if (!Array.isArray(files)) {
    errors.push('files 应为数组');
    return errors;
  }
  if (files.length > MAX_DOWNLOAD_FILES) errors.push(`files 一次最多 ${MAX_DOWNLOAD_FILES} 个文件`);
  const seenBase = new Set();
  files.forEach((f, i) => {
    const at = `files[${i}]`;
    if (!isPlainObject(f)) {
      errors.push(`${at} 应为对象 { path, size? }`);
      return;
    }
    const extra = Object.keys(f).filter((k) => k !== 'path' && k !== 'size');
    if (extra.length) errors.push(`${at} 不允许的字段：${extra.join(', ')}`);
    const p = f.path;
    if (typeof p !== 'string' || !p) {
      errors.push(`${at}.path 必须是非空字符串`);
      return;
    }
    if (p.length >= MAX_FILE_PATH_LEN || !SAFE_REPO_FILE_RE.test(p) || p.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
      errors.push(`${at}.path 含非法路径：${p}`);
    }
    if (!/\.gguf$/i.test(p)) errors.push(`${at}.path 必须是 .gguf 文件`);
    const base = basenameOf(p).toLowerCase();
    if (seenBase.has(base)) errors.push(`${at}.path 文件名重复：${basenameOf(p)}`);
    seenBase.add(base);
    if (f.size !== undefined) {
      if (!Number.isInteger(f.size) || f.size < 0) errors.push(`${at}.size 必须是非负整数`);
    }
  });
  return errors;
}

function normalizeDownloadFiles(files) {
  const list = Array.isArray(files) ? files : [];
  return list.map((f) => {
    const p = String((f && f.path) || '');
    return { path: p, name: basenameOf(p), size: Number.isInteger(f && f.size) ? f.size : 0 };
  });
}

/**
 * 写工具契约：
 *   hf-download —— 开始下载 Hugging Face 仓库中的 GGUF 文件到本地模型目录。
 *   真实副作用：联网下载 + 写入模型目录。复用 hf-service.startDownload（同步校验、同步 tasks.set，
 *   所有 throw 都发生在 tasks.set 之前 → 可安全判 sent:false 落 failed；未知异常/超时 → ambiguous 不重发）。
 *   verify   ：任务列表（getActiveDownloads）存在 taskId，或磁盘上已出现全部成品文件且大小匹配。
 *   reconcile：任务列表匹配同批文件 → committed；磁盘成品完整 → committed；无成品且无 .part → not_committed；其余 unknown。
 */
function buildWriteToolDefs(deps = {}) {
  const getModelsDir = typeof deps.getModelsDir === 'function' ? deps.getModelsDir : () => '';
  const getHf = () => (typeof deps.getHfService === 'function' ? deps.getHfService() : deps.getHfService) || null;

  function inspectTargetFiles(files) {
    const dir = getModelsDir() || '';
    const out = { dir, total: 0, finalCount: 0, finalComplete: 0, partCount: 0, names: [] };
    if (!dir || !Array.isArray(files)) return out;
    for (const f of files) {
      const name = f && (f.name || basenameOf(f.path));
      if (!name) continue;
      out.total += 1;
      out.names.push(name);
      const finalSize = statFileSize(path.join(dir, name));
      const partSize = statFileSize(path.join(dir, `${name}.part`));
      if (finalSize >= 0) {
        out.finalCount += 1;
        const expected = Number(f.size) || 0;
        if (!expected || finalSize === expected) out.finalComplete += 1;
      }
      if (partSize >= 0) out.partCount += 1;
    }
    return out;
  }

  function activeDownloadTasks() {
    const svc = getHf();
    if (!svc || typeof svc.getActiveDownloads !== 'function') return [];
    try {
      const list = svc.getActiveDownloads();
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  const hfDownload = {
    name: 'hf-download',
    risk: 'write',
    approval: 'required',
    maxAttempts: 1,
    // 20s 为线上默认；单测可通过 deps.hfDownloadTimeoutMs 注入更短的超时来验证 ambiguous 分支
    timeoutMs: Number.isFinite(deps.hfDownloadTimeoutMs) && deps.hfDownloadTimeoutMs > 0 ? deps.hfDownloadTimeoutMs : 20000,
    approvalTimeoutMs: DEFAULT_APPROVAL_TTL_MS,
    description: '开始下载 Hugging Face 仓库中的 GGUF 文件到本地模型目录（需要审批）',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['repoId', 'files'],
      properties: {
        repoId: { type: 'string', minLength: 3 },
        files: { type: 'array', minItems: 1 }
      }
    },
    validate(args) {
      return validateHfDownloadArgs(args);
    },
    describe(args) {
      const repoId = String(args.repoId).trim();
      const files = normalizeDownloadFiles(args.files);
      const totalBytes = files.reduce((acc, f) => acc + (f.size || 0), 0);
      const dir = getModelsDir() || '';
      const names = files.map((f) => f.name);
      const rows = [
        { label: '仓库', value: repoId, mono: true },
        {
          label: '文件',
          value: names.join('、'),
          sub: files.length > 1 ? `${files.length} 个文件` : '单文件',
          mono: true
        },
        { label: '大小', value: totalBytes > 0 ? Doc.formatBytes(totalBytes) : '以服务端为准' },
        { label: '保存到', value: dir || '（尚未设置模型目录）', mono: true, path: true }
      ];
      return {
        title: '开始下载模型文件',
        toolLabel: '模型下载',
        danger: false,
        rows,
        note: '批准后将在后台开始下载，支持断点续传与取消；进度会出现在右下角的下载面板。',
        hint: '批准前不会写入磁盘',
        approveLabel: '批准并下载'
      };
    },
    async invoke(args) {
      const svc = getHf();
      if (!svc || typeof svc.startDownload !== 'function') {
        throw new ToolError({ code: 'HF_SERVICE_UNAVAILABLE', message: 'Hugging Face 服务不可用', sent: false, retryable: false });
      }
      if (typeof deps.probeHardware === 'function') {
        try {
          await deps.probeHardware(false);
        } catch {
          /* 硬件探针失败不阻断下载任务创建（与 legacy 路径一致） */
        }
      }
      const repoId = String(args.repoId).trim();
      const files = normalizeDownloadFiles(args.files).map((f) => ({ path: f.path, size: f.size || 0 }));
      let r = null;
      try {
        // 线上 hf-service.startDownload 为同步返回；await 同时兼容同步值与 Promise（单测注入超时用）
        r = await svc.startDownload({ repoId, files, preflight: true, force: false });
      } catch (err) {
        // hf-service.startDownload 的全部校验/抛出都在 tasks.set 之前：确定未提交
        throw new ToolError({
          code: 'HF_DOWNLOAD_FAILED',
          message: (err && err.message) || '下载任务创建失败',
          sent: false,
          retryable: false,
          cause: err
        });
      }
      if (!r || r.ok === false || !r.task || !r.task.taskId) {
        throw new ToolError({
          code: 'HF_DOWNLOAD_FAILED',
          message: (r && (r.message || r.error)) || '下载任务创建失败',
          sent: false,
          retryable: false
        });
      }
      const t = r.task;
      return {
        taskId: t.taskId,
        repoId: t.repoId || repoId,
        status: t.status || 'running',
        files: files.map((f) => ({ path: f.path, name: basenameOf(f.path), size: f.size || 0 }))
      };
    },
    verify(result) {
      if (!result || typeof result !== 'object' || !result.taskId) {
        return { ok: false, error: { message: '下载工具返回缺少 taskId' } };
      }
      const task = activeDownloadTasks().find((t) => t && t.taskId === result.taskId);
      if (task) {
        return {
          ok: true,
          evidence: { kind: 'download-task', taskId: result.taskId, state: task.status, repoId: task.repoId || result.repoId || '' }
        };
      }
      const disk = inspectTargetFiles(result.files);
      if (disk.total > 0 && disk.finalComplete === disk.total) {
        return { ok: true, evidence: { kind: 'download-task', taskId: result.taskId, state: 'on-disk', files: disk.names } };
      }
      return { ok: false, error: { message: '下载任务未出现在任务列表，且磁盘未找到对应成品文件' } };
    },
    reconcile(args) {
      const repoId = String(args.repoId).trim();
      const files = normalizeDownloadFiles(args.files);
      const names = files.map((f) => f.name.toLowerCase());
      const expectedTotal = files.reduce((acc, f) => acc + (f.size || 0), 0);
      const tasks = activeDownloadTasks();
      const match = tasks.find((t) => {
        if (!t || t.repoId !== repoId) return false;
        const hit = new Set();
        for (const r of t.results || []) {
          if (r && r.name) hit.add(String(r.name).toLowerCase());
        }
        if (t.currentFile) hit.add(String(t.currentFile).toLowerCase());
        for (const n of names) {
          if (hit.has(n)) return true;
        }
        return t.fileCount === files.length && expectedTotal > 0 && t.totalBytes === expectedTotal;
      });
      if (match) {
        return { status: 'committed', evidence: { kind: 'download-task', taskId: match.taskId, state: match.status, repoId, matchedBy: 'task-list' } };
      }
      const disk = inspectTargetFiles(files);
      if (disk.total > 0 && disk.finalComplete === disk.total) {
        return { status: 'committed', evidence: { kind: 'download-task', state: 'on-disk', repoId, files: disk.names } };
      }
      if (disk.finalCount === 0 && disk.partCount === 0) {
        return { status: 'not_committed', evidence: { dir: disk.dir, files: names } };
      }
      return { status: 'unknown', evidence: { dir: disk.dir, finalCount: disk.finalCount, partCount: disk.partCount } };
    }
  };

  return [hfDownload];
}

function createOrchestratorService({ ledgerPath, deps = {}, now, eventSink = null, extraTools = [], approvalTtlMs } = {}) {
  if (!ledgerPath) throw new OrchestratorError('LEDGER_REQUIRED', '必须提供 ledgerPath');
  const clock = typeof now === 'function' ? now : () => Date.now();
  const readDefs = buildReadToolDefs(deps);
  const writeDefs = buildWriteToolDefs(deps);
  const browserDefs = typeof deps.getBrowserService === 'function' ? buildBrowserToolDefs(deps) : { read: [], write: [] };
  const allReadDefs = readDefs.concat(browserDefs.read || []);
  const allWriteDefs = writeDefs.concat(browserDefs.write || []);
  const allDefs = allReadDefs.concat(allWriteDefs, Array.isArray(extraTools) ? extraTools : []);
  const defsByName = new Map(allDefs.map((d) => [d.name, d]));
  const orch = new Orchestrator({ ledgerPath, tools: allDefs, now: clock, eventSink });
  let lastRecover = null;
  const approvalTimers = new Map(); // approvalId -> Timeout（仅内存；重启后由 recover/sweep 重新武装）

  function toolMetas(defs) {
    return defs.map((def) => {
      const registered = orch.tools.get(def.name);
      return {
        name: def.name,
        risk: registered.risk,
        approval: registered.approval,
        maxAttempts: registered.maxAttempts,
        timeoutMs: registered.timeoutMs,
        description: def.description || '',
        inputSchema: def.inputSchema || null
      };
    });
  }

  function failure(code, message, extra = {}) {
    return { ok: false, status: extra.status || 'failed', code, error: { code, message }, ...extra };
  }

  // ---------- 审批有效期（TTL）与定时器 ----------

  function resolveApprovalTtl(def) {
    if (Number.isFinite(approvalTtlMs) && approvalTtlMs > 0) return Math.round(approvalTtlMs);
    const envRaw = process.env.LLAMA_APPROVAL_TTL_MS;
    if (typeof envRaw === 'string' && envRaw.trim() !== '') {
      const envTtl = Number(envRaw);
      if (Number.isFinite(envTtl) && envTtl > 0) return Math.round(envTtl);
    }
    if (def && Number.isFinite(def.approvalTimeoutMs) && def.approvalTimeoutMs > 0) return def.approvalTimeoutMs;
    return DEFAULT_APPROVAL_TTL_MS;
  }

  function ttlOfRecord(rec) {
    const m = rec && rec.meta;
    if (m && Number.isFinite(m.approvalTtlMs) && m.approvalTtlMs > 0) return m.approvalTtlMs;
    const def = rec ? defsByName.get(rec.tool) : null;
    return resolveApprovalTtl(def);
  }

  function clearApprovalTimer(approvalId) {
    const h = approvalTimers.get(approvalId);
    if (h) {
      clearTimeout(h);
      approvalTimers.delete(approvalId);
    }
  }

  function clearAllApprovalTimers() {
    for (const id of Array.from(approvalTimers.keys())) clearApprovalTimer(id);
  }

  /**
   * 到期定时器触发的重试：瞬时持久化异常不能让「超时失效」被静默吞掉。
   * sweepApprovals 只改账本状态（含僵尸 awaiting-approval → handoff），绝不执行工具；
   * 若 sweep 仍抛错则退避再试，超过上限交由下一次 sweep / 启动 recover / 恢复面板刷新兜底。
   */
  function scheduleApprovalExpiryRetry(approvalId, attempt) {
    if (attempt > APPROVAL_EXPIRY_MAX_RETRIES) return;
    const rh = setTimeout(() => {
      approvalTimers.delete(approvalId);
      let swept = true;
      try {
        sweepApprovals({ atStartup: false });
      } catch {
        swept = false;
      }
      // sweep 内部对单条操作吞掉的 expire-failed 不会抛出：以账本是否仍停在 awaiting-approval 为准决定是否继续退避
      const found = findApprovalRecord(approvalId);
      const unresolved = !!(found && found.rec.status === OP_STATUS.AWAITING_APPROVAL);
      if (!swept || unresolved) scheduleApprovalExpiryRetry(approvalId, attempt + 1);
    }, APPROVAL_EXPIRY_RETRY_MS * attempt);
    if (rh && typeof rh.unref === 'function') rh.unref();
    approvalTimers.set(approvalId, rh);
  }

  function armApprovalTimer(approvalId, expiresAt) {
    clearApprovalTimer(approvalId);
    const delay = Math.max(0, Number(expiresAt) - clock());
    const h = setTimeout(() => {
      approvalTimers.delete(approvalId);
      let needRetry = false;
      try {
        const out = expireApprovalInternal(approvalId, 'approval-timeout');
        needRetry = !!(out && out.ok === false && out.reason === 'expire-failed');
      } catch {
        needRetry = true;
      }
      if (needRetry) scheduleApprovalExpiryRetry(approvalId, 1);
    }, Math.min(delay + 15, 2147483647));
    if (h && typeof h.unref === 'function') h.unref();
    approvalTimers.set(approvalId, h);
  }

  function findApprovalRecord(approvalId) {
    const ops = orch.listOperations();
    for (const rec of ops) {
      const approval = (rec.approvals || []).find((a) => a.approvalId === approvalId);
      if (approval) return { rec, approval };
    }
    return null;
  }

  /**
   * 到期未决审批：expireApproval（审批记录 expired）+ escalate(handoff)（操作进终态，避免僵尸 awaiting-approval）。
   * 只对「当前仍 pending 且已到 expiresAt」的审批生效；批准/拒绝/过期先到者生效，后到者得 already-settled。
   */
  function expireApprovalInternal(approvalId, reason = 'approval-timeout') {
    const found = findApprovalRecord(approvalId);
    if (!found) return { ok: false, reason: 'not-found' };
    const { rec, approval } = found;
    if (approval.status !== 'pending') {
      clearApprovalTimer(approvalId);
      return { ok: false, reason: 'already-settled', approvalStatus: approval.status, operationStatus: rec.status, operationId: rec.operationId };
    }
    const ttl = ttlOfRecord(rec);
    const expiresAt = (Number(approval.requestedAt) || 0) + ttl;
    if (clock() < expiresAt) {
      armApprovalTimer(approvalId, expiresAt);
      return { ok: false, reason: 'not-due', expiresAt, operationId: rec.operationId };
    }
    clearApprovalTimer(approvalId);
    let res;
    try {
      res = orch.expireApproval(approvalId);
    } catch (err) {
      return { ok: false, reason: (err && err.code) || 'expire-failed', operationId: rec.operationId };
    }
    if (!res || !res.ok) {
      return {
        ok: false,
        reason: (res && res.reason) || 'already-settled',
        approvalStatus: res && res.approvalStatus,
        operationStatus: res && res.operationStatus,
        operationId: rec.operationId
      };
    }
    let operationStatus = res.operationStatus;
    try {
      const esc = orch.escalate(rec.operationId, reason);
      if (esc && esc.ok) operationStatus = esc.status;
      else {
        const after = orch.getOperation(rec.operationId);
        if (after) operationStatus = after.status;
      }
    } catch {
      const after = orch.getOperation(rec.operationId);
      if (after) operationStatus = after.status;
    }
    return { ok: true, reason, approvalId, operationId: rec.operationId, approvalStatus: res.approvalStatus || 'expired', operationStatus };
  }

  /**
   * 扫描全部操作：仅处理「未决审批 / 僵尸 awaiting-approval / 已批准未执行（planned）」三类，
   * 不执行任何工具调用。启动 recover 与测试（手动调用）使用；定时器到期路径只处理对应 approvalId。
   */
  function sweepApprovals({ atStartup = false } = {}) {
    const nowTs = clock();
    const actions = [];
    const ops = orch.listOperations();
    for (const rec of ops) {
      if (rec.status === OP_STATUS.AWAITING_APPROVAL) {
        const pending = (rec.approvals || []).filter((a) => a.status === 'pending');
        const bound = pending.find((a) => a.round === rec.round && a.argsDigest === rec.argsDigest);
        if (!bound) {
          // 僵尸 awaiting-approval（无与当前轮次+摘要绑定的 pending 审批）：过期残留审批并转 handoff
          for (const a of pending) {
            try {
              orch.expireApproval(a.approvalId);
            } catch {
              /* 忽略 */
            }
            clearApprovalTimer(a.approvalId);
          }
          let status = rec.status;
          try {
            const esc = orch.escalate(rec.operationId, 'approval-invalidated');
            if (esc && esc.ok) status = esc.status;
          } catch {
            /* 忽略 */
          }
          actions.push({ operationId: rec.operationId, action: 'escalate-invalidated', status });
          continue;
        }
        const ttl = ttlOfRecord(rec);
        const expiresAt = (Number(bound.requestedAt) || 0) + ttl;
        if (nowTs >= expiresAt) {
          const r = expireApprovalInternal(bound.approvalId, 'approval-timeout');
          actions.push({ operationId: rec.operationId, approvalId: bound.approvalId, action: 'expired', status: r.operationStatus || OP_STATUS.HANDOFF });
        } else {
          armApprovalTimer(bound.approvalId, expiresAt);
          if (atStartup) actions.push({ operationId: rec.operationId, approvalId: bound.approvalId, action: 'await-approval', expiresAt });
        }
      } else if (rec.status === OP_STATUS.PLANNED && rec.needsApproval) {
        // 已批准但进程在 execute 之前中断：不自动执行（批准只对当次生效），转人工接管，由用户重新发起
        let status = rec.status;
        try {
          const esc = orch.escalate(rec.operationId, 'resume-required');
          if (esc && esc.ok) status = esc.status;
        } catch {
          /* 忽略 */
        }
        actions.push({ operationId: rec.operationId, action: 'escalate-resume-required', status });
      }
    }
    for (const approvalId of Array.from(approvalTimers.keys())) {
      const found = findApprovalRecord(approvalId);
      if (!found || found.approval.status !== 'pending') clearApprovalTimer(approvalId);
    }
    return { ok: true, scannedAt: nowTs, actions };
  }

  /**
   * 只读工具唯一入口：plan → execute → verify 全流程落账。
   * 返回 { ok:true, status:'verified', operationId, tool, result } 或 { ok:false, status, code, operationId?, error:{code,message} }。
   */
  async function runReadTool({ tool, args = {}, meta = {} } = {}) {
    const def = defsByName.get(tool);
    if (!def) return failure('UNKNOWN_TOOL', `未注册的工具：${tool}`, { status: 'rejected' });
    if (def.risk !== 'read') return failure('NOT_A_READ_TOOL', `工具 ${tool} 不是只读工具，不能走 runReadTool`, { status: 'rejected' });
    if (!orch.tools.has(tool)) return failure('UNKNOWN_TOOL', `工具 ${tool} 未注册到编排器`, { status: 'rejected' });

    let planned;
    try {
      planned = orch.plan({ tool, args, meta });
    } catch (err) {
      if (err instanceof OrchestratorError) return failure(err.code || 'VALIDATION', err.message, { status: 'rejected' });
      return failure((err && err.code) || 'PLAN_FAILED', (err && err.message) || String(err), { status: 'failed' });
    }

    // 只读工具永远不需要审批；若契约被误配成需要审批，拒绝执行（fail-closed，绝不跳过审批）
    if (planned.needsApproval || planned.status === OP_STATUS.AWAITING_APPROVAL) {
      try {
        orch.escalate(planned.operationId, 'read-tool-requires-approval');
      } catch {
        /* 仅记录尽力而为 */
      }
      return failure('NOT_AUTHORIZED', '只读工具不应要求审批，已拒绝执行', { status: 'rejected', operationId: planned.operationId });
    }

    let executed;
    try {
      executed = await orch.execute(planned.operationId);
    } catch (err) {
      const rec = orch.getOperation(planned.operationId);
      const code = (err && err.code) || 'EXECUTE_FAILED';
      return failure(code, (err && err.message) || String(err), { status: (rec && rec.status) || 'failed', operationId: planned.operationId });
    }

    const rec = orch.getOperation(planned.operationId);
    if (executed.status === OP_STATUS.VERIFIED) {
      return { ok: true, status: OP_STATUS.VERIFIED, operationId: planned.operationId, tool, result: orch.resultOf(planned.operationId) };
    }
    const lastErr = (rec && rec.lastError) || { code: 'NOT_VERIFIED', message: `工具执行未通过核验（状态：${executed.status}）` };
    return failure(lastErr.code || 'NOT_VERIFIED', lastErr.message || '工具执行失败', {
      status: executed.status || 'failed',
      operationId: planned.operationId,
      tool
    });
  }

  /**
   * 写工具第一步：计划 + 申请审批（不执行）。
   * 返回 { ok:true, status:'awaiting-approval', operationId, approvalId, tool, risk, danger, title, toolLabel, preview, expiresAt, ttlMs, requestedAt }
   * 或 { ok:false, status:'rejected'|'failed'|'unavailable', code, error:{code,message}, operationId? }。
   * 非写工具 / 未知工具 / 校验失败一律不落账。
   */
  function planWriteTool({ tool, args = {}, meta = {} } = {}) {
    const def = defsByName.get(tool);
    if (!def) return failure('UNKNOWN_TOOL', `未注册的工具：${tool}`, { status: 'rejected' });
    if (def.risk !== 'write') return failure('NOT_A_WRITE_TOOL', `工具 ${tool} 不是写工具，不能走 planWriteTool`, { status: 'rejected' });
    if (!orch.tools.has(tool)) return failure('UNKNOWN_TOOL', `工具 ${tool} 未注册到编排器`, { status: 'rejected' });

    const ttl = resolveApprovalTtl(def);
    let planned;
    try {
      planned = orch.plan({ tool, args, meta: { ...(isPlainObject(meta) ? meta : {}), approvalTtlMs: ttl } });
    } catch (err) {
      if (err instanceof OrchestratorError) return failure(err.code || 'VALIDATION', err.message, { status: 'rejected' });
      return failure((err && err.code) || 'PLAN_FAILED', (err && err.message) || String(err), { status: 'failed' });
    }

    // 写工具必须进入 awaiting-approval；若契约被误配成无需审批，fail-closed 转 handoff
    if (!planned.needsApproval || planned.status !== OP_STATUS.AWAITING_APPROVAL) {
      try {
        orch.escalate(planned.operationId, 'write-tool-missing-approval');
      } catch {
        /* 忽略 */
      }
      return failure('APPROVAL_NOT_REQUIRED_BUG', '写工具未要求审批，已拒绝（fail-closed）', { status: 'rejected', operationId: planned.operationId });
    }

    let approval;
    try {
      approval = orch.requestApproval(planned.operationId);
    } catch (err) {
      try {
        orch.escalate(planned.operationId, 'approval-request-failed');
      } catch {
        /* 忽略 */
      }
      return failure((err && err.code) || 'APPROVAL_REQUEST_FAILED', (err && err.message) || '申请审批失败', {
        status: 'failed',
        operationId: planned.operationId
      });
    }

    let preview;
    try {
      preview = typeof def.describe === 'function' ? def.describe(clone(planned.args)) : null;
    } catch {
      preview = null;
    }
    if (!preview || typeof preview !== 'object') {
      preview = { title: def.description || tool, toolLabel: tool, danger: false, rows: [], note: '', hint: '', approveLabel: '批准' };
    }
    const expiresAt = Number(approval.requestedAt) + ttl;
    armApprovalTimer(approval.approvalId, expiresAt);

    return {
      ok: true,
      status: OP_STATUS.AWAITING_APPROVAL,
      operationId: planned.operationId,
      approvalId: approval.approvalId,
      tool,
      risk: 'write',
      danger: !!preview.danger,
      title: preview.title || def.description || tool,
      toolLabel: preview.toolLabel || tool,
      preview,
      expiresAt,
      ttlMs: ttl,
      requestedAt: approval.requestedAt
    };
  }

  /**
   * 写工具第二步：接受审批决定并执行。
   *   - decision 只接受 'approved' | 'rejected'（网关白名单；编排层 decideApproval 另有白名单，双层防护）；
   *   - 到点未决 → 直接按超时失效处理，返回 already-settled + approvalStatus:'expired'，不执行；
   *   - already-settled（重复点击 / 已拒绝 / 已超时）→ 幂等返回，不重新执行；
   *   - approved → 立即 execute（渲染层不能直接调用 execute）；rejected → rejected 终态。
   */
  async function decideApproval({ approvalId, decision } = {}) {
    const id = typeof approvalId === 'string' ? approvalId.trim() : '';
    if (!id) return { ok: false, code: 'APPROVAL_NOT_FOUND', error: { code: 'APPROVAL_NOT_FOUND', message: '缺少审批编号' } };
    if (!APPROVAL_DECISIONS.includes(decision)) {
      return { ok: false, code: 'INVALID_DECISION', error: { code: 'INVALID_DECISION', message: '审批决定只接受 approved 或 rejected' } };
    }
    const found = findApprovalRecord(id);
    if (!found) {
      return { ok: false, code: 'APPROVAL_NOT_FOUND', error: { code: 'APPROVAL_NOT_FOUND', message: '找不到该审批记录' } };
    }
    const { rec: rec0, approval: approval0 } = found;
    if (approval0.status !== 'pending') {
      clearApprovalTimer(id);
      return {
        ok: true,
        alreadySettled: true,
        approvalId: id,
        approvalStatus: approval0.status,
        operationId: rec0.operationId,
        operationStatus: rec0.status
      };
    }
    const ttl = ttlOfRecord(rec0);
    const expiresAt = (Number(approval0.requestedAt) || 0) + ttl;
    if (clock() >= expiresAt) {
      const r = expireApprovalInternal(id, 'approval-timeout');
      const after = orch.getOperation(rec0.operationId);
      return {
        ok: true,
        alreadySettled: true,
        expired: true,
        approvalId: id,
        approvalStatus: 'expired',
        operationId: rec0.operationId,
        operationStatus: r.operationStatus || (after && after.status) || OP_STATUS.HANDOFF
      };
    }
    clearApprovalTimer(id);
    let res;
    try {
      res = orch.decideApproval(id, decision);
    } catch (err) {
      const code = (err && err.code) || 'DECIDE_FAILED';
      return { ok: false, code, error: { code, message: (err && err.message) || '审批失败' }, approvalId: id };
    }
    if (!res || res.ok === false) {
      const reason = res && res.reason;
      if (reason === 'already-settled') {
        return {
          ok: true,
          alreadySettled: true,
          approvalId: id,
          approvalStatus: res.approvalStatus,
          operationId: res.operationId,
          operationStatus: res.operationStatus
        };
      }
      if (reason === 'approval-stale-binding') {
        let operationStatus = res.operationStatus;
        try {
          const esc = orch.escalate(res.operationId, 'approval-stale-binding');
          if (esc && esc.ok) operationStatus = esc.status;
          else {
            const after = orch.getOperation(res.operationId);
            if (after) operationStatus = after.status;
          }
        } catch {
          const after = orch.getOperation(res.operationId);
          if (after) operationStatus = after.status;
        }
        return {
          ok: false,
          code: 'APPROVAL_STALE_BINDING',
          approvalId: id,
          operationId: res.operationId,
          operationStatus,
          error: { code: 'APPROVAL_STALE_BINDING', message: '审批绑定的参数已变化，本次审批已失效，未执行' }
        };
      }
      if (reason === 'invalid-decision') {
        return { ok: false, code: 'INVALID_DECISION', approvalId: id, error: { code: 'INVALID_DECISION', message: '审批决定只接受 approved 或 rejected' } };
      }
      return { ok: false, code: (res && res.reason) || 'DECIDE_FAILED', approvalId: id, error: { code: (res && res.reason) || 'DECIDE_FAILED', message: '审批决定未被接受' } };
    }

    if (decision === 'rejected') {
      return { ok: true, decision: 'rejected', approvalId: id, operationId: res.operationId, operationStatus: res.operationStatus || OP_STATUS.REJECTED };
    }

    // 已批准：在同一个调用内立即执行（写工具唯一执行入口；渲染层没有 execute IPC）
    let execRes = null;
    try {
      execRes = await orch.execute(res.operationId);
    } catch (err) {
      const after = orch.getOperation(res.operationId);
      let status = (after && after.status) || OP_STATUS.FAILED;
      if (after && !TERMINAL_STATUSES.has(status) && status !== OP_STATUS.AMBIGUOUS) {
        // 已批准但无法执行（如审批绑定缺失 / 次数用尽）：不留僵尸操作，转人工接管
        try {
          const esc = orch.escalate(res.operationId, 'execute-error');
          if (esc && esc.ok) status = esc.status;
        } catch {
          /* 忽略 */
        }
      }
      const code = (err && err.code) || 'EXECUTE_FAILED';
      return {
        ok: false,
        decision: 'approved',
        approvalId: id,
        operationId: res.operationId,
        operationStatus: status,
        code,
        error: { code, message: (err && err.message) || '执行失败' }
      };
    }

    const rec = orch.getOperation(res.operationId);
    const status = (execRes && execRes.status) || (rec && rec.status) || OP_STATUS.FAILED;
    const out = { ok: true, decision: 'approved', approvalId: id, operationId: res.operationId, operationStatus: status };
    if (rec && rec.result) out.result = rec.result;
    if (status !== OP_STATUS.VERIFIED) {
      const le = (rec && rec.lastError) || {};
      out.error = { code: le.code || 'NOT_VERIFIED', message: le.message || `工具执行未通过核验（状态：${status}）` };
    }
    return out;
  }

  /**
   * 结果摘要（卡片/恢复面板安全投影）：hf-download 保持既有形状 { taskId, repoId, status, fileCount }；
   * browser-submit 单独分支（不含页面文本 / 字段值，只含命中方式与耗时）。
   */
  function summarizeResult(rec) {
    const result = rec && rec.result;
    if (!result || typeof result !== 'object') return null;
    if (result.taskId) {
      return {
        taskId: result.taskId,
        repoId: result.repoId || '',
        status: result.status || '',
        fileCount: Array.isArray(result.files) ? result.files.length : 0
      };
    }
    if (rec.tool === 'browser-submit' && typeof result.matched === 'boolean') {
      return {
        kind: 'browser-submit',
        url: String((rec.args && rec.args.url) || ''),
        finalUrl: String(result.finalUrl || ''),
        title: String(result.title || ''),
        matched: result.matched,
        matchedBy: result.matchedBy || null,
        matchedText: String(result.matchedText || ''),
        waitedMs: Number(result.waitedMs) || 0,
        expect: {
          text: String((result.expect && result.expect.text) || (rec.args && rec.args.expect && rec.args.expect.text) || ''),
          urlIncludes: String(
            (result.expect && result.expect.urlIncludes) || (rec.args && rec.args.expect && rec.args.expect.urlIncludes) || ''
          )
        }
      };
    }
    return null;
  }

  /**
   * 卡片对账用的安全投影：不含完整 args / 原始结果，只含状态与摘要。
   */
  function getOperationState(operationId) {
    const id = typeof operationId === 'string' ? operationId.trim() : '';
    if (!id) return { ok: false, status: 'unknown', code: 'OPERATION_NOT_FOUND', error: { code: 'OPERATION_NOT_FOUND', message: '缺少操作编号' } };
    const rec = orch.getOperation(id);
    if (!rec) return { ok: false, status: 'unknown', code: 'OPERATION_NOT_FOUND', error: { code: 'OPERATION_NOT_FOUND', message: '找不到该操作' } };
    const ttl = ttlOfRecord(rec);
    const all = Array.isArray(rec.approvals) ? rec.approvals : [];
    const bound = all.filter((a) => a.round === rec.round && a.argsDigest === rec.argsDigest);
    const approval = bound.length ? bound[bound.length - 1] : all.length ? all[all.length - 1] : null;
    const out = {
      ok: true,
      operationId: rec.operationId,
      tool: rec.tool,
      risk: rec.risk,
      status: rec.status,
      approvalId: approval ? approval.approvalId : null,
      approvalStatus: approval ? approval.status : null,
      expiresAt: approval && approval.status === 'pending' ? Number(approval.requestedAt) + ttl : null,
      ttlMs: ttl,
      attempts: (rec.attempts || []).length,
      createdAt: rec.createdAt || 0,
      updatedAt: rec.updatedAt || 0,
      decidedAt: approval && approval.decidedAt ? approval.decidedAt : 0,
      resultSummary: null,
      error: null,
      reason: null
    };
    out.resultSummary = summarizeResult(rec);
    if (rec.lastError) {
      out.error = { code: rec.lastError.code || 'ERROR', message: rec.lastError.message || '' };
    }
    if (rec.status === OP_STATUS.HANDOFF) {
      const le = rec.lastError || {};
      out.reason = le.code === 'HANDOFF' ? le.message || 'handoff' : le.code || 'handoff';
    }
    return out;
  }

  // ---------- v4.7.0 P1-A：恢复入口（账本权威找回 / 手动对账 / 交人工） ----------

  function boundApprovalOf(rec) {
    const all = Array.isArray(rec && rec.approvals) ? rec.approvals : [];
    const bound = all.filter((a) => a.round === rec.round && a.argsDigest === rec.argsDigest);
    return bound.length ? bound[bound.length - 1] : all.length ? all[all.length - 1] : null;
  }

  /** 白名单预览（来自工具 describe，绝不透传 args / 原始结果）；生成失败降级为标题 + 工具名。 */
  function buildSafePreview(rec) {
    const def = defsByName.get(rec.tool);
    const fallbackLabel = TOOL_FALLBACK_LABELS[rec.tool] || rec.tool;
    const fallback = { title: (def && def.description) || `${fallbackLabel}操作`, toolLabel: fallbackLabel, rows: [], note: '', hint: '', approveLabel: '', danger: false };
    if (!def || typeof def.describe !== 'function') return fallback;
    try {
      const pv = def.describe(clone(rec.args || {}));
      if (!pv || typeof pv !== 'object') return fallback;
      const rows = Array.isArray(pv.rows)
        ? pv.rows
            .filter((r) => r && typeof r === 'object')
            .map((r) => {
              const row = { label: String(r.label || ''), value: String(r.value == null ? '' : r.value) };
              if (r.mono) row.mono = true;
              if (r.path) row.path = true;
              if (r.sub) row.sub = String(r.sub);
              return row;
            })
            .filter((r) => r.label)
        : [];
      return {
        title: String(pv.title || fallback.title),
        toolLabel: String(pv.toolLabel || fallback.toolLabel),
        rows,
        note: String(pv.note || ''),
        hint: String(pv.hint || ''),
        approveLabel: String(pv.approveLabel || ''),
        danger: !!pv.danger
      };
    } catch {
      return fallback;
    }
  }

  /** 单条待处理操作投影：只含状态 / 编号 / 摘要 / 白名单预览，不含完整 args 与原始结果。 */
  function buildRecoveryItem(rec, kind) {
    const ttl = ttlOfRecord(rec);
    const approval = boundApprovalOf(rec);
    const preview = buildSafePreview(rec);
    const toolLabel = (preview && preview.toolLabel) || TOOL_FALLBACK_LABELS[rec.tool] || rec.tool;
    const item = {
      kind,
      operationId: rec.operationId,
      tool: rec.tool,
      toolLabel,
      title: (preview && preview.title) || toolLabel,
      risk: rec.risk || 'write',
      status: rec.status,
      approvalId: approval ? approval.approvalId : null,
      approvalStatus: approval ? approval.status : null,
      expiresAt: approval && approval.status === 'pending' ? Number(approval.requestedAt) + ttl : null,
      ttlMs: ttl,
      createdAt: rec.createdAt || 0,
      updatedAt: rec.updatedAt || 0,
      decidedAt: approval && approval.decidedAt ? approval.decidedAt : 0,
      attempts: (rec.attempts || []).length,
      reason: null,
      error: null,
      reconciliation: null,
      resultSummary: null,
      preview
    };
    item.resultSummary = summarizeResult(rec);
    if (rec.lastError) item.error = { code: rec.lastError.code || 'ERROR', message: rec.lastError.message || '' };
    if (kind === 'handoff') {
      const le = rec.lastError || {};
      item.reason = le.code === 'HANDOFF' ? le.message || 'handoff' : le.code || 'handoff';
    }
    if (rec.reconciliation && typeof rec.reconciliation === 'object') {
      item.reconciliation = { status: rec.reconciliation.status || 'unknown', at: rec.reconciliation.at || 0 };
    }
    return item;
  }

  /**
   * 账本权威的待处理列表：待确认（有未过期 pending 审批）/ 待核对（ambiguous）/ 已转人工（handoff）。
   * 调用前先 sweep 自愈（过期 / 僵尸 / 已批准未执行），sweep 只改账本状态，不调用任何工具。
   */
  function listRecoveryItems() {
    try {
      sweepApprovals({ atStartup: false });
    } catch {
      /* 列表仍按当前账本尽力投影 */
    }
    const items = [];
    for (const rec of orch.listOperations()) {
      if (rec.status === OP_STATUS.AWAITING_APPROVAL) {
        const approval = boundApprovalOf(rec);
        if (!approval || approval.status !== 'pending') continue;
        const expiresAt = Number(approval.requestedAt) + ttlOfRecord(rec);
        if (clock() >= expiresAt) continue; // 已到点（sweep 理论已处理），不提供批准入口
        items.push(buildRecoveryItem(rec, 'approval'));
      } else if (rec.status === OP_STATUS.AMBIGUOUS) {
        items.push(buildRecoveryItem(rec, 'ambiguous'));
      } else if (rec.status === OP_STATUS.HANDOFF) {
        items.push(buildRecoveryItem(rec, 'handoff'));
      }
    }
    items.sort((a, b) => RECOVERY_KIND_ORDER[a.kind] - RECOVERY_KIND_ORDER[b.kind] || (b.updatedAt || 0) - (a.updatedAt || 0));
    const counts = { approval: 0, ambiguous: 0, handoff: 0, total: items.length };
    for (const it of items) counts[it.kind] += 1;
    return { ok: true, items, counts };
  }

  function recoveryFailure(code, message, extra = {}) {
    return { ok: false, code, error: { code, message }, ...extra };
  }

  /**
   * 手动对账（仅 ambiguous）：调用 orch.resume(id) → ambiguous 只进入 _reconcileAndAdvance（工具只读 reconcile），
   * 绝不触发 execute / invoke。其他状态一律拒绝（planned 走 resume 会执行，绝不能从 UI 入口触发）。
   */
  async function reconcileOperation(operationId) {
    const id = typeof operationId === 'string' ? operationId.trim() : '';
    if (!id) return recoveryFailure('OPERATION_NOT_FOUND', '缺少操作编号', { operationId: '', operationStatus: 'unknown' });
    const rec = orch.getOperation(id);
    if (!rec) {
      return recoveryFailure('OPERATION_NOT_FOUND', '找不到该操作', { operationId: id, operationStatus: 'unknown', state: getOperationState(id) });
    }
    if (rec.status === OP_STATUS.HANDOFF) {
      return { ok: true, alreadySettled: true, operationId: id, operationStatus: OP_STATUS.HANDOFF, reconciliationStatus: null, state: getOperationState(id) };
    }
    if (rec.status !== OP_STATUS.AMBIGUOUS) {
      return recoveryFailure('NOT_RECONCILABLE', `操作当前状态为 ${rec.status}，只有结果待核对（ambiguous）的操作可以手动对账`, {
        operationId: id,
        operationStatus: rec.status,
        state: getOperationState(id)
      });
    }
    let resumed;
    try {
      resumed = await orch.resume(id);
    } catch (err) {
      const code = (err && err.code) || 'RECONCILE_FAILED';
      return recoveryFailure(code, (err && err.message) || '对账失败', { operationId: id, operationStatus: rec.status, state: getOperationState(id) });
    }
    let status = (resumed && resumed.status) || (orch.getOperation(id) || {}).status || OP_STATUS.AMBIGUOUS;
    const reconciliationStatus = (resumed && resumed.reconciliation && resumed.reconciliation.status) || null;
    let escalated = false;
    // 对账确认未提交且仍有重试额度时编排层会转 planned；P1-A 不允许自动重放，立即转人工，避免留下可执行僵尸。
    if (status === OP_STATUS.PLANNED) {
      try {
        const esc = orch.escalate(id, 'reconcile-retry-manual');
        if (esc && esc.ok) {
          status = esc.status;
          escalated = true;
        }
      } catch {
        const after = orch.getOperation(id);
        if (after) status = after.status;
      }
    }
    const out = {
      ok: true,
      operationId: id,
      operationStatus: status,
      reconciliationStatus,
      retryable: !!(resumed && resumed.retryable),
      state: getOperationState(id)
    };
    if (escalated) out.escalatedToHandoff = true;
    return out;
  }

  /** 交人工（仅 ambiguous）：escalate → handoff；handoff 幂等；其他状态拒绝，不改账本、不执行。 */
  function handoffOperation(operationId, reason = 'manual-handoff') {
    const id = typeof operationId === 'string' ? operationId.trim() : '';
    if (!id) return recoveryFailure('OPERATION_NOT_FOUND', '缺少操作编号', { operationId: '', operationStatus: 'unknown' });
    const rec = orch.getOperation(id);
    if (!rec) {
      return recoveryFailure('OPERATION_NOT_FOUND', '找不到该操作', { operationId: id, operationStatus: 'unknown', state: getOperationState(id) });
    }
    if (rec.status === OP_STATUS.HANDOFF) {
      return { ok: true, alreadySettled: true, operationId: id, operationStatus: OP_STATUS.HANDOFF, state: getOperationState(id) };
    }
    if (rec.status !== OP_STATUS.AMBIGUOUS) {
      return recoveryFailure('NOT_HANDOFFABLE', `操作当前状态为 ${rec.status}，只有结果待核对（ambiguous）的操作可以交人工处理`, {
        operationId: id,
        operationStatus: rec.status,
        state: getOperationState(id)
      });
    }
    try {
      const esc = orch.escalate(id, typeof reason === 'string' && reason.trim() ? reason.trim() : 'manual-handoff');
      if (!esc || !esc.ok) {
        const after = orch.getOperation(id);
        if (after && after.status === OP_STATUS.HANDOFF) {
          return { ok: true, alreadySettled: true, operationId: id, operationStatus: OP_STATUS.HANDOFF, state: getOperationState(id) };
        }
        return recoveryFailure('NOT_HANDOFFABLE', `操作无法转人工（${(esc && esc.reason) || 'already-terminal'}）`, {
          operationId: id,
          operationStatus: (after && after.status) || rec.status,
          state: getOperationState(id)
        });
      }
    } catch (err) {
      return recoveryFailure('HANDOFF_FAILED', (err && err.message) || '转人工失败', { operationId: id, operationStatus: rec.status, state: getOperationState(id) });
    }
    return { ok: true, operationId: id, operationStatus: OP_STATUS.HANDOFF, state: getOperationState(id) };
  }

  /** 进程启动恢复：在途 dispatched → ambiguous（不重发）；再 sweep 审批（过期/僵尸/已批准未执行）与重新武装定时器。 */
  function recover() {
    const res = orch.recover();
    let sweep = { ok: false, actions: [] };
    try {
      sweep = sweepApprovals({ atStartup: true });
    } catch {
      /* sweep 失败不影响 recover 结果返回 */
    }
    const approvals = sweep.actions || [];
    const retention = res.retention || null;
    const changed = !!(res.changed || approvals.some((a) => a.action !== 'await-approval'));
    lastRecover = { at: clock(), changed, actions: res.actions, approvals, retention };
    // changed 为「编排层恢复 + 审批核对」的合并结果；approvals 单独列出，便于渲染层/日志区分
    // retention 为启动归档结果（v4.8.0 P6；失败 fail-safe，不影响 recover 主结果）
    return { ...res, changed, approvals };
  }

  /**
   * v4.8.0 P7：备份恢复后从磁盘重载账本并重新走启动恢复语义（dispatched→ambiguous + 审批 sweep）。
   * 清理旧内存定时器，避免旧审批定时器引用已恢复掉的记录。
   */
  function reloadLedger() {
    clearAllApprovalTimers();
    orch.reloadFromDisk();
    const res = orch.recover();
    let sweep = { ok: false, actions: [] };
    try {
      sweep = sweepApprovals({ atStartup: true });
    } catch {
      /* sweep 失败不影响 reload 结果返回 */
    }
    const approvals = sweep.actions || [];
    lastRecover = {
      at: clock(),
      changed: !!(res.changed || approvals.some((a) => a.action !== 'await-approval')),
      actions: res.actions,
      approvals,
      retention: res.retention || null
    };
    return { ...res, changed: lastRecover.changed, approvals };
  }

  function getStatus() {
    const ops = orch.listOperations();
    const byStatus = {};
    for (const op of ops) byStatus[op.status] = (byStatus[op.status] || 0) + 1;
    return {
      ok: true,
      ledgerPath,
      tools: toolMetas(allReadDefs),
      writeTools: toolMetas(allWriteDefs),
      operations: { total: ops.length, byStatus },
      lastRecover
    };
  }

  function listWriteTools() {
    return toolMetas(allWriteDefs);
  }

  /** v4.8.0 P8：多步 Agent 循环使用的完整工具定义（读 + 写，附 risk 与 JSON Schema） */
  function listToolDefinitions() {
    return { ok: true, tools: toolMetas(allDefs) };
  }

  function dispose() {
    clearAllApprovalTimers();
  }

  return {
    ledgerPath,
    orchestrator: orch,
    runReadTool,
    planWriteTool,
    decideApproval,
    getOperationState,
    listRecoveryItems,
    reconcileOperation,
    handoffOperation,
    sweepApprovals,
    recover,
    reloadLedger,
    applyRetention: (opts) => orch.applyRetention(opts),
    getStatus,
    listWriteTools,
    listToolDefinitions,
    dispose,
    listTools: () => orch.getToolNames(),
    listOperations: () => orch.listOperations(),
    getOperation: (id) => orch.getOperation(id)
  };
}

module.exports = {
  createOrchestratorService,
  buildReadToolDefs,
  buildWriteToolDefs,
  validateHfDownloadArgs,
  READ_TOOL_NAMES,
  WRITE_TOOL_NAMES,
  BROWSER_READ_TOOL_NAMES,
  BROWSER_WRITE_TOOL_NAMES,
  HF_REPO_ID_RE,
  DEFAULT_APPROVAL_TTL_MS
};