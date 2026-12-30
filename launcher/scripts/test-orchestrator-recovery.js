'use strict';
/**
 * v4.7.0 P1-A 恢复入口与 UI · 服务层单元测试（纯 Node，无 Electron 依赖）
 *
 * 覆盖：
 *   A. 恢复列表投影（空白 / 待确认 / 混合分组排序 / 过期自愈 / describe 失败降级 / 安全白名单）
 *   B. 手动对账（unknown / committed / not_committed 用尽 / 交人工幂等 / 对账不调用 invoke）
 *   C. fail-closed 白名单（awaiting 拒绝对账与交人工；planned 拒绝对账，绝不触发 execute；
 *      对账转 planned 的重试额度场景立即转人工）
 *   D. 审批超时定时器遇到瞬时持久化异常：退避重试 sweep 后仍收敛 handoff（不静默吞掉超时）
 *
 * 用法：node scripts/test-orchestrator-recovery.js [--out=../qa-results/v4.7.0/p1-a-recovery/unit.json]
 */

const assert = require('assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { OP_STATUS } = require('../src/shared/agent-orchestrator.js');
const { createOrchestratorService, DEFAULT_APPROVAL_TTL_MS } = require('../src/main/orchestrator-service.js');

const argOut = process.argv.find((a) => a.startsWith('--out='));
const OUT_FILE = argOut ? path.resolve(argOut.slice('--out='.length)) : '';

const results = [];
let currentSuite = '';
function suite(name) {
  currentSuite = name;
  console.log(`\n[${name}]`);
}
async function test(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ suite: currentSuite, name, status: 'passed', durationMs: Date.now() - started, detail: detail === undefined ? '' : String(detail) });
    console.log(`  ok  ${name}`);
  } catch (err) {
    results.push({ suite: currentSuite, name, status: 'failed', durationMs: Date.now() - started, detail: (err && err.stack) || String(err) });
    console.log(`  FAIL ${name}\n       ${(err && err.message) || err}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BASE_ARGS = { repoId: 'MockLab/Qwen4-Visual-GGUF', files: [{ path: 'Qwen4-Visual-Q4_K_M.gguf', size: 4200000000 }] };

function makeDeps(tmpRoot, opts = {}) {
  const calls = { startDownload: [], active: 0, detail: [], search: 0 };
  const state = { tasks: [], seq: 0, startImpl: null, activeImpl: null };
  const modelsDir = opts.modelsDir || path.join(tmpRoot, 'models-' + crypto.randomBytes(3).toString('hex'));
  fs.mkdirSync(modelsDir, { recursive: true });
  const hf = {
    startDownload(payload) {
      calls.startDownload.push(JSON.parse(JSON.stringify(payload)));
      if (state.startImpl) return state.startImpl(payload);
      state.seq += 1;
      const task = {
        taskId: 'hf_fake_' + state.seq,
        repoId: payload.repoId,
        status: 'running',
        fileIndex: 0,
        fileCount: payload.files.length,
        currentFile: payload.files[0] ? path.basename(payload.files[0].path) : '',
        totalBytes: payload.files.reduce((s, f) => s + (Number(f.size) || 0), 0),
        loadedBytes: 0,
        results: [],
        files: payload.files
      };
      state.tasks.push(task);
      return { ok: true, task: { ...task } };
    },
    getActiveDownloads() {
      calls.active += 1;
      if (state.activeImpl) return state.activeImpl();
      return state.tasks.map((t) => ({ ...t }));
    },
    searchModels: async () => ({ items: [{ id: 'MockLab/Qwen4-Visual-GGUF' }], base: 'mock-base' }),
    getRepoDetail: async (repoId) => {
      calls.detail.push(repoId);
      return {
        repo: { id: repoId, author: repoId.split('/')[0], downloads: 10, likes: 1, lastModified: '2026-12-20T00:00:00Z', isStrataRepo: false },
        groups: [{ key: 'main::Q4_K_M', role: 'main', label: 'Q4_K_M', totalBytes: 4200000000, shardCount: 1, isFit: true, isRecommended: true }],
        base: 'mock-base'
      };
    },
    recommendModels: async () => ({ intent: 'x', items: [], topPick: null })
  };
  const deps = {
    scanAllModelsHealth: async () => ({ ok: true, dir: modelsDir, exists: true, total: 0, okCount: 0, warnCount: 0, errorCount: 0, items: [] }),
    diagnoseModelReport: async (o) => ({ modelId: o.modelId || 'X', verdict: '体检通过', severity: 'ok', summary: 'mock' }),
    probeHardware: async () => ({ gpuName: 'MockGPU' }),
    getHfService: () => hf,
    getModelsDir: () => modelsDir
  };
  return { deps, calls, state, modelsDir, hf };
}

function freshLedger(tmpRoot, name) {
  const dir = path.join(tmpRoot, name.replace(/[^a-zA-Z0-9_-]/g, '_'));
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'orchestrator-ledger.json');
}

function readLedger(lp) {
  return JSON.parse(fs.readFileSync(lp, 'utf8'));
}
function ledgerOp(lp, opId) {
  return readLedger(lp).operations[opId];
}

function makeSvc(tmpRoot, name, { fakeClock = false, ttl, hfTimeout, extraTools = [] } = {}) {
  const ledgerPath = freshLedger(tmpRoot, name);
  const bundle = makeDeps(tmpRoot);
  if (Number.isFinite(hfTimeout)) bundle.deps.hfDownloadTimeoutMs = hfTimeout;
  let nowMs = 1700000000000;
  const clock = fakeClock ? () => nowMs : undefined;
  const opts = { ledgerPath, deps: bundle.deps, now: clock, extraTools };
  if (Number.isFinite(ttl)) opts.approvalTtlMs = ttl;
  const svc = createOrchestratorService(opts);
  return {
    svc,
    ledgerPath,
    ...bundle,
    getNow: () => nowMs,
    advance: (ms) => {
      nowMs += ms;
    }
  };
}

async function makeAmbiguous(ctx, args) {
  ctx.state.startImpl = () => new Promise(() => {});
  const r = ctx.svc.planWriteTool({ tool: 'hf-download', args });
  const d = await ctx.svc.decideApproval({ approvalId: r.approvalId, decision: 'approved' });
  assert.strictEqual(d.operationStatus, OP_STATUS.AMBIGUOUS, '构造 ambiguous 失败：' + JSON.stringify(d));
  ctx.state.startImpl = null;
  return r;
}

function writePartFile(modelsDir, relPath, size) {
  fs.mkdirSync(modelsDir, { recursive: true });
  const fp = path.join(modelsDir, path.basename(relPath) + '.part');
  fs.writeFileSync(fp, Buffer.alloc(Math.max(size, 4), 1));
  return fp;
}

/** 写工具经 approval:'required' 审批：requestApproval + approved 后落 planned（不执行） */
function approveToPlanned(c, opId) {
  const apr = c.svc.orchestrator.requestApproval(opId);
  const d = c.svc.orchestrator.decideApproval(apr.approvalId, 'approved');
  assert.strictEqual(d.ok, true, JSON.stringify(d));
  assert.strictEqual(d.operationStatus, OP_STATUS.PLANNED, JSON.stringify(d));
  return apr;
}

function makeFlakyTool({ approval = 'none', maxAttempts = 1, timeoutMs = 30, reconcileStatus = 'not_committed', describeThrows = false } = {}) {
  const stats = { invoke: 0, reconcile: 0, verify: 0 };
  const def = {
    name: 'flaky-write',
    description: '故障注入写工具',
    risk: 'write',
    approval,
    maxAttempts,
    timeoutMs,
    inputSchema: { type: 'object', properties: { x: { type: 'string' } } },
    validate: () => null,
    describe(args) {
      if (describeThrows) throw new Error('describe boom');
      return { title: '故障注入操作', toolLabel: '故障注入', rows: [{ label: '参数', value: String(args.x || '') }], approveLabel: '执行' };
    },
    async invoke() {
      stats.invoke += 1;
      return new Promise(() => {}); // 超时 → ambiguous（s ent=true）
    },
    async verify() {
      stats.verify += 1;
      return { ok: true };
    },
    async reconcile() {
      stats.reconcile += 1;
      return { status: reconcileStatus };
    }
  };
  return { def, stats };
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-orch-recovery-'));
  console.log('orchestrator-service P1-A recovery tests');
  console.log(`tmp=${tmpRoot}`);

  // =====================================================================
  suite('A 恢复列表投影（账本权威）');
  // =====================================================================

  await test('R1 空账本：listRecoveryItems 返回 ok + 空列表 + 全零计数', async () => {
    const c = makeSvc(tmpRoot, 'r1', { fakeClock: true });
    const res = c.svc.listRecoveryItems();
    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(res.items, []);
    assert.deepStrictEqual(res.counts, { approval: 0, ambiguous: 0, handoff: 0, total: 0 });
    c.svc.dispose();
  });

  await test('R2 待确认投影：字段完整、排序即唯一、白名单预览含仓库/保存到、不泄漏 args/argsDigest/result 原文', async () => {
    const c = makeSvc(tmpRoot, 'r2', { fakeClock: true });
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    const res = c.svc.listRecoveryItems();
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.items.length, 1);
    assert.deepStrictEqual(res.counts, { approval: 1, ambiguous: 0, handoff: 0, total: 1 });
    const it = res.items[0];
    assert.strictEqual(it.kind, 'approval');
    assert.strictEqual(it.operationId, r.operationId);
    assert.strictEqual(it.tool, 'hf-download');
    assert.strictEqual(it.toolLabel, '模型下载');
    assert.strictEqual(it.title, '开始下载模型文件');
    assert.strictEqual(it.risk, 'write');
    assert.strictEqual(it.status, OP_STATUS.AWAITING_APPROVAL);
    assert.strictEqual(it.approvalId, r.approvalId);
    assert.strictEqual(it.approvalStatus, 'pending');
    assert.strictEqual(it.expiresAt, r.expiresAt);
    assert.strictEqual(it.ttlMs, DEFAULT_APPROVAL_TTL_MS);
    assert.strictEqual(it.attempts, 0);
    assert.strictEqual(it.reason, null);
    assert.strictEqual(it.error, null);
    assert.strictEqual(it.preview.approveLabel, '批准并下载');
    assert(it.preview.rows.some((x) => x.label === '仓库' && x.value === BASE_ARGS.repoId), JSON.stringify(it.preview.rows));
    assert(it.preview.rows.some((x) => x.label === '保存到'), JSON.stringify(it.preview.rows));
    assert.strictEqual(Object.prototype.hasOwnProperty.call(it, 'args'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(it, 'result'), false);
    const raw = JSON.stringify(it);
    assert.strictEqual(raw.includes('argsDigest'), false, '恢复投影不应带 argsDigest');
    assert.strictEqual(c.calls.startDownload.length, 0, '列表 projection 不得执行任何工具');
    c.svc.dispose();
  });

  await test('R3 混合分组与排序：待确认 → 待核对 → 已转人工；计数与状态投影一致', async () => {
    const c = makeSvc(tmpRoot, 'r3', { fakeClock: true, hfTimeout: 60 });
    const p = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS }); // 待确认
    const a = await makeAmbiguous(c, BASE_ARGS); // 待核对（超时）
    // 已转人工：verify 失败（任务不在列表且磁盘无成品）
    c.state.startImpl = (payload) => ({ ok: true, task: { taskId: 'hf_ghost', repoId: payload.repoId, status: 'running' } });
    c.state.activeImpl = () => [];
    const h0 = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    const hd = await c.svc.decideApproval({ approvalId: h0.approvalId, decision: 'approved' });
    assert.strictEqual(hd.operationStatus, OP_STATUS.HANDOFF, JSON.stringify(hd));
    c.state.startImpl = null;
    c.state.activeImpl = null;
    const res = c.svc.listRecoveryItems();
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.items.length, 3, JSON.stringify(res.items.map((i) => [i.kind, i.operationId])));
    assert.deepStrictEqual(res.items.map((i) => i.kind), ['approval', 'ambiguous', 'handoff']);
    assert.deepStrictEqual(res.counts, { approval: 1, ambiguous: 1, handoff: 1, total: 3 });
    assert.strictEqual(res.items[0].operationId, p.operationId);
    assert.strictEqual(res.items[1].operationId, a.operationId);
    assert(res.items[1].error && res.items[1].error.code, 'ambiguous 应带 lastError 摘要');
    assert.strictEqual(res.items[2].operationId, h0.operationId);
    assert.strictEqual(res.items[2].reason, 'VERIFY_FAILED');
    // handoff 项不带任何可执行入口的批准信息（approvalId 可保留用于追溯，但 status/approvalStatus 显示已决）
    assert.strictEqual(res.items[2].status, OP_STATUS.HANDOFF);
    assert.strictEqual(res.items[2].approvalStatus, 'approved');
    c.svc.dispose();
  });

  await test('R4 过期 pending 自愈：listRecoveryItems 先 sweep → 不再列待确认，转为 handoff(approval-timeout)', async () => {
    const c = makeSvc(tmpRoot, 'r4', { fakeClock: true });
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    c.advance(DEFAULT_APPROVAL_TTL_MS + 1000);
    const res = c.svc.listRecoveryItems();
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.counts.approval, 0, '过期审批不得再出现在待确认');
    assert.strictEqual(res.counts.handoff, 1);
    const it = res.items[0];
    assert.strictEqual(it.kind, 'handoff');
    assert.strictEqual(it.operationId, r.operationId);
    assert.strictEqual(it.reason, 'approval-timeout');
    assert.strictEqual(ledgerOp(c.ledgerPath, r.operationId).status, OP_STATUS.HANDOFF);
    assert.strictEqual(c.calls.startDownload.length, 0);
    c.svc.dispose();
  });

  await test('R5 describe 抛错降级：列表仍成功，preview 退化为标题 + 工具名，不阻断其他项', async () => {
    const flaky = makeFlakyTool({ timeoutMs: 25, describeThrows: true });
    const c = makeSvc(tmpRoot, 'r5', { extraTools: [flaky.def] });
    const planned = c.svc.orchestrator.plan({ tool: 'flaky-write', args: { x: '1' } });
    approveToPlanned(c, planned.operationId);
    const ex = await c.svc.orchestrator.execute(planned.operationId);
    assert.strictEqual(ex.status, OP_STATUS.AMBIGUOUS, JSON.stringify(ex));
    const res = c.svc.listRecoveryItems();
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.items.length, 1);
    const it = res.items[0];
    assert.strictEqual(it.kind, 'ambiguous');
    assert.strictEqual(it.title, '故障注入写工具');
    assert.strictEqual(it.toolLabel, 'flaky-write');
    assert.deepStrictEqual(it.preview.rows, []);
    c.svc.dispose();
  });

  // =====================================================================
  suite('B 手动对账 / 交人工（只读 reconcile，绝不重放）');
  // =====================================================================

  await test('R6 对账 unknown（无任务/无成品）：保持 ambiguous，reconciliationStatus=unknown，不新增下载，列表显示上次对账', async () => {
    const c = makeSvc(tmpRoot, 'r6', { fakeClock: true, hfTimeout: 80 });
    const r = await makeAmbiguous(c, BASE_ARGS);
    c.state.activeImpl = () => [];
    writePartFile(c.modelsDir, 'Qwen4-Visual-Q4_K_M.gguf', 4096); // 仅有 .part：既未完成也不可判未提交 → unknown
    const res = await c.svc.reconcileOperation(r.operationId);
    assert.strictEqual(res.ok, true, JSON.stringify(res));
    assert.strictEqual(res.operationStatus, OP_STATUS.AMBIGUOUS);
    assert.strictEqual(res.reconciliationStatus, 'unknown');
    assert.strictEqual(res.state.status, OP_STATUS.AMBIGUOUS);
    assert.strictEqual(c.calls.startDownload.length, 1, '对账绝不能再调用 startDownload');
    const list = c.svc.listRecoveryItems();
    const it = list.items.find((i) => i.operationId === r.operationId);
    assert(it, '仍应在待核对列表');
    assert.strictEqual(it.kind, 'ambiguous');
    assert.strictEqual(it.reconciliation.status, 'unknown');
    assert(it.reconciliation.at > 0);
    c.svc.dispose();
  });

  await test('R7 对账 committed（任务列表命中）：verified、列表移除、不新增下载', async () => {
    const c = makeSvc(tmpRoot, 'r7', { fakeClock: true, hfTimeout: 80 });
    const r = await makeAmbiguous(c, BASE_ARGS);
    c.state.activeImpl = () => [{ taskId: 'hf_recovered', repoId: BASE_ARGS.repoId, status: 'running', currentFile: 'Qwen4-Visual-Q4_K_M.gguf', results: [], fileCount: 1, totalBytes: 4200000000 }];
    const res = await c.svc.reconcileOperation(r.operationId);
    assert.strictEqual(res.ok, true, JSON.stringify(res));
    assert.strictEqual(res.operationStatus, OP_STATUS.VERIFIED);
    assert.strictEqual(res.reconciliationStatus, 'committed');
    assert.strictEqual(res.state.status, OP_STATUS.VERIFIED);
    assert.strictEqual(c.calls.startDownload.length, 1, '对账只读，不得重发');
    const list = c.svc.listRecoveryItems();
    assert.strictEqual(list.items.some((i) => i.operationId === r.operationId), false, '已完成不再出现在待处理');
    c.svc.dispose();
  });

  await test('R8 对账 not_committed 且次数用尽：failed（NOT_COMMITTED_ATTEMPTS_EXHAUSTED）、列表移除、不重试', async () => {
    const c = makeSvc(tmpRoot, 'r8', { fakeClock: true, hfTimeout: 80 });
    const r = await makeAmbiguous(c, BASE_ARGS);
    c.state.activeImpl = () => [];
    const res = await c.svc.reconcileOperation(r.operationId);
    assert.strictEqual(res.ok, true, JSON.stringify(res));
    assert.strictEqual(res.operationStatus, OP_STATUS.FAILED);
    assert.strictEqual(res.reconciliationStatus, 'not_committed');
    assert.strictEqual(res.state.status, OP_STATUS.FAILED);
    assert.strictEqual(res.state.error.code, 'NOT_COMMITTED_ATTEMPTS_EXHAUSTED');
    assert.strictEqual(c.calls.startDownload.length, 1, 'maxAttempts=1 已用尽，绝不重试');
    assert.strictEqual(c.svc.listRecoveryItems().items.some((i) => i.operationId === r.operationId), false);
    c.svc.dispose();
  });

  await test('R9 交人工：ambiguous → handoff（reason 可见）、重复交人工 alreadySettled、之后对账只返回只读态', async () => {
    const c = makeSvc(tmpRoot, 'r9', { fakeClock: true, hfTimeout: 80 });
    const r = await makeAmbiguous(c, BASE_ARGS);
    const h = c.svc.handoffOperation(r.operationId);
    assert.strictEqual(h.ok, true, JSON.stringify(h));
    assert.strictEqual(h.operationStatus, OP_STATUS.HANDOFF);
    assert.strictEqual(h.state.status, OP_STATUS.HANDOFF);
    assert(h.state.reason, 'handoff 必须带只读原因');
    const h2 = c.svc.handoffOperation(r.operationId);
    assert.strictEqual(h2.ok, true);
    assert.strictEqual(h2.alreadySettled, true);
    const rec = c.svc.reconcileOperation(r.operationId);
    const recRes = await rec;
    assert.strictEqual(recRes.ok, true);
    assert.strictEqual(recRes.alreadySettled, true);
    assert.strictEqual(recRes.operationStatus, OP_STATUS.HANDOFF);
    assert.strictEqual(c.calls.startDownload.length, 1, '交人工后不得再执行');
    const list = c.svc.listRecoveryItems();
    assert.strictEqual(list.counts.handoff, 1);
    assert.strictEqual(list.items[0].kind, 'handoff');
    assert.strictEqual(list.items[0].operationId, r.operationId);
    c.svc.dispose();
  });

  // =====================================================================
  suite('C fail-closed 白名单（非 ambiguous 一律拒绝，planned 绝不 execute）');
  // =====================================================================

  await test('R10 awaiting-approval：对账 → NOT_RECONCILABLE、交人工 → NOT_HANDOFFABLE；账本不变、不执行', async () => {
    const c = makeSvc(tmpRoot, 'r10', { fakeClock: true });
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    const recRes = await c.svc.reconcileOperation(r.operationId);
    assert.strictEqual(recRes.ok, false);
    assert.strictEqual(recRes.code, 'NOT_RECONCILABLE');
    assert.strictEqual(recRes.operationStatus, OP_STATUS.AWAITING_APPROVAL);
    const handRes = c.svc.handoffOperation(r.operationId);
    assert.strictEqual(handRes.ok, false);
    assert.strictEqual(handRes.code, 'NOT_HANDOFFABLE');
    assert.strictEqual(ledgerOp(c.ledgerPath, r.operationId).status, OP_STATUS.AWAITING_APPROVAL, '被拒请求不得改账本');
    assert.strictEqual(c.calls.startDownload.length, 0, '被拒请求不得触发执行');
    c.svc.dispose();
  });

  await test('R11 planned（未审批直通工具）：reconcileOperation 拒绝 NOT_RECONCILABLE，绝不调用 resume/execute', async () => {
    const flaky = makeFlakyTool({ approval: 'none', maxAttempts: 1, timeoutMs: 40 });
    const c = makeSvc(tmpRoot, 'r11', { extraTools: [flaky.def] });
    const planned = c.svc.orchestrator.plan({ tool: 'flaky-write', args: { x: 'p' } });
    approveToPlanned(c, planned.operationId);
    assert.strictEqual(c.svc.orchestrator.getOperation(planned.operationId).status, OP_STATUS.PLANNED);
    const res = await c.svc.reconcileOperation(planned.operationId);
    assert.strictEqual(res.ok, false, JSON.stringify(res));
    assert.strictEqual(res.code, 'NOT_RECONCILABLE');
    assert.strictEqual(res.operationStatus, OP_STATUS.PLANNED);
    const handRes = c.svc.handoffOperation(planned.operationId);
    assert.strictEqual(handRes.ok, false);
    assert.strictEqual(handRes.code, 'NOT_HANDOFFABLE');
    assert.strictEqual(flaky.stats.invoke, 0, 'planned 操作必须保持未执行');
    assert.strictEqual(ledgerOp(c.ledgerPath, planned.operationId).status, OP_STATUS.PLANNED);
    c.svc.dispose();
  });

  await test('R12 对账 not_committed 但仍有重试额度（maxAttempts=2）：编排层转 planned 后网关立即转 handoff，不重放 invoke', async () => {
    const flaky = makeFlakyTool({ approval: 'none', maxAttempts: 2, timeoutMs: 25, reconcileStatus: 'not_committed' });
    const c = makeSvc(tmpRoot, 'r12', { extraTools: [flaky.def] });
    const planned = c.svc.orchestrator.plan({ tool: 'flaky-write', args: { x: 'retry' } });
    approveToPlanned(c, planned.operationId);
    const ex = await c.svc.orchestrator.execute(planned.operationId);
    assert.strictEqual(ex.status, OP_STATUS.AMBIGUOUS, JSON.stringify(ex));
    assert.strictEqual(flaky.stats.invoke, 1);
    const res = await c.svc.reconcileOperation(planned.operationId);
    assert.strictEqual(res.ok, true, JSON.stringify(res));
    assert.strictEqual(res.reconciliationStatus, 'not_committed');
    assert.strictEqual(res.retryable, true);
    assert.strictEqual(res.escalatedToHandoff, true, '网关必须把 planned 立即转人工');
    assert.strictEqual(res.operationStatus, OP_STATUS.HANDOFF);
    assert.strictEqual(ledgerOp(c.ledgerPath, planned.operationId).status, OP_STATUS.HANDOFF);
    assert.strictEqual(flaky.stats.invoke, 1, '绝不能再次 invoke');
    assert.strictEqual(flaky.stats.reconcile, 1);
    // 再次调用 reconcile 已是 handoff：幂等只读，不再触发 reconcile
    const again = await c.svc.reconcileOperation(planned.operationId);
    assert.strictEqual(again.ok, true);
    assert.strictEqual(again.alreadySettled, true);
    assert.strictEqual(flaky.stats.reconcile, 1);
    c.svc.dispose();
  });

  await test('R13 未知 / 空 operationId：OPERATION_NOT_FOUND，对账与交人工均不改账本', async () => {
    const c = makeSvc(tmpRoot, 'r13', { fakeClock: true });
    for (const bad of ['', '   ', 'op_missing']) {
      const r1 = await c.svc.reconcileOperation(bad);
      assert.strictEqual(r1.ok, false);
      assert.strictEqual(r1.code, 'OPERATION_NOT_FOUND');
      const r2 = c.svc.handoffOperation(bad);
      assert.strictEqual(r2.ok, false);
      assert.strictEqual(r2.code, 'OPERATION_NOT_FOUND');
    }
    assert.strictEqual(c.svc.listRecoveryItems().items.length, 0);
    c.svc.dispose();
  });

  await test('R14 审批超时定时器遇到瞬时持久化异常：退避重试 sweep 后仍收敛 handoff（expired），不执行工具', async () => {
    const c = makeSvc(tmpRoot, 'r14', { ttl: 80 });
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    const orch = c.svc.orchestrator;
    const origExpire = orch.expireApproval.bind(orch);
    let failTimes = 2;
    let calls = 0;
    orch.expireApproval = (approvalId) => {
      calls += 1;
      if (failTimes > 0) {
        failTimes -= 1;
        throw new Error('EPERM: 模拟瞬时文件占用');
      }
      return origExpire(approvalId);
    };
    try {
      const deadline = Date.now() + 4000;
      let op = null;
      while (Date.now() < deadline) {
        op = ledgerOp(c.ledgerPath, r.operationId);
        if (op && op.status === OP_STATUS.HANDOFF && op.approvals[0].status === 'expired') break;
        await sleep(40);
      }
      assert(op && op.status === OP_STATUS.HANDOFF, `应退避重试收敛到 handoff，实际 ${op && op.status}`);
      assert.strictEqual(op.approvals[0].status, 'expired');
      assert.strictEqual(calls, 3, '两次瞬时失败 + 第三次成功');
      assert.strictEqual(c.calls.startDownload.length, 0, '超时重试只 sweep，不执行工具');
    } finally {
      orch.expireApproval = origExpire;
      c.svc.dispose();
    }
  });

  // =====================================================================
  // 汇总
  // =====================================================================
  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.filter((r) => r.status === 'failed').length;
  console.log(`\n=== P1-A 恢复入口单元测试：${passed} 通过 / ${failed} 失败 / 共 ${results.length} ===`);
  if (OUT_FILE) {
    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    fs.writeFileSync(
      OUT_FILE,
      JSON.stringify({ generatedAt: new Date().toISOString(), suite: 'test-orchestrator-recovery', total: results.length, passed, failed, results }, null, 2),
      'utf8'
    );
    console.log(`结果已写入 ${OUT_FILE}`);
  }
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});