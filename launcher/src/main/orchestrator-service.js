'use strict';

/**
 * Llama 启动台 · orchestrator-service.js（v4.7.0 P0-①：只读工具接账本）
 *
 * 位置：主进程侧编排服务。把 launcher 现有的三个「只读工具」注册进 agent-orchestrator 的账本状态机：
 *   - model-doctor  : 模型体检（scan 全库扫描 / diagnose 单模型诊断）
 *   - hf-search     : Hugging Face 只读检索（search / recommend / detail）
 *   - prompt-studio : 提示词工坊离线预处理（领域识别 + 3 个关键问题 + 默认预选）
 *
 * 设计约束（对应 docs/v4.7.0-Agent工具编排与浏览器自动化-设计与发布评审.md 第 5 节 P0-①）：
 *   1. 三个工具全部 risk:'read' / approval:'none'，不改变任何写操作行为，不引入审批 UI。
 *   2. 每次调用走 plan → execute → verified（或 failed）完整落账；参数先经 JSON Schema 子集 + 跨字段 validate 校验。
 *   3. 只读工具无副作用：invoke 内部抛出的异常一律包装成 ToolError({ sent:false })，账本落 failed 终态，
 *      不进入 ambiguous；仅当进程在 dispatched 期间崩溃时由启动 recover() 转 ambiguous 等待对账，绝不自动重发。
 *   4. 本服务只暴露 runReadTool：非只读工具 / 未注册工具一律拒绝，不提供写入口。
 *
 * 依赖注入 deps（主进程传入，单测可替换为假实现）：
 *   { scanAllModelsHealth, diagnoseModelReport, probeHardware, getHfService }
 */

const { Orchestrator, OrchestratorError, ToolError, OP_STATUS } = require('../shared/agent-orchestrator');
const PromptStudio = require('../renderer/prompt-studio.js');

const READ_TOOL_NAMES = Object.freeze(['model-doctor', 'hf-search', 'prompt-studio']);
const HF_REPO_ID_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HF_SORTS = Object.freeze(['downloads', 'likes', 'lastModified']);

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

function createOrchestratorService({ ledgerPath, deps = {}, now, eventSink = null, extraTools = [] } = {}) {
  if (!ledgerPath) throw new OrchestratorError('LEDGER_REQUIRED', '必须提供 ledgerPath');
  const readDefs = buildReadToolDefs(deps);
  const allDefs = readDefs.concat(Array.isArray(extraTools) ? extraTools : []);
  const defsByName = new Map(allDefs.map((d) => [d.name, d]));
  const orch = new Orchestrator({ ledgerPath, tools: allDefs, now, eventSink });
  let lastRecover = null;

  function toolMetas() {
    return readDefs.map((def) => {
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
      return { ok: true, status: OP_STATUS.VERIFIED, operationId: planned.operationId, tool, result: rec.result };
    }
    const lastErr = (rec && rec.lastError) || { code: 'NOT_VERIFIED', message: `工具执行未通过核验（状态：${executed.status}）` };
    return failure(lastErr.code || 'NOT_VERIFIED', lastErr.message || '工具执行失败', {
      status: executed.status || 'failed',
      operationId: planned.operationId,
      tool
    });
  }

  /** 进程启动恢复：只把在途 dispatched 操作转 ambiguous 并列出待处理动作，绝不自动重发任何请求。 */
  function recover() {
    const res = orch.recover();
    lastRecover = { at: typeof now === 'function' ? now() : Date.now(), changed: !!res.changed, actions: res.actions };
    return res;
  }

  function getStatus() {
    const ops = orch.listOperations();
    const byStatus = {};
    for (const op of ops) byStatus[op.status] = (byStatus[op.status] || 0) + 1;
    return {
      ok: true,
      ledgerPath,
      tools: toolMetas(),
      operations: { total: ops.length, byStatus },
      lastRecover
    };
  }

  return {
    ledgerPath,
    orchestrator: orch,
    runReadTool,
    recover,
    getStatus,
    listTools: () => orch.getToolNames(),
    listOperations: () => orch.listOperations(),
    getOperation: (id) => orch.getOperation(id)
  };
}

module.exports = {
  createOrchestratorService,
  buildReadToolDefs,
  READ_TOOL_NAMES,
  HF_REPO_ID_RE
};