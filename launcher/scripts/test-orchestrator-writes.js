'use strict';
/**
 * v4.7.0 P0-② 写工具审批门禁 · 单元/接线测试（纯 Node，无 Electron 依赖）
 *
 * 覆盖：
 *   A. 写工具注册与入口隔离（hf-download 契约、只读/写入口互不串用、未知工具）
 *   B. 参数校验（repoId / files / path / size / 重复 basename / 多余字段；失败不落账、不调服务）
 *   C. 计划与审批（awaiting-approval、未批准不可执行、决定白名单、批准只执行一次、重复点击 already-settled、拒绝终态、绑定失效）
 *   D. TTL 与超时（到点未决失效、定时器自动过期、批准后过期不追溯、环境变量覆盖 TTL）
 *   E. 执行失败语义（invoke 失败 → failed 非 ambiguous；超时 → ambiguous 不重发；verify 失败 → handoff；reconcile 三态）
 *   F. 重启与恢复（未过期 pending 可批且只执行一次、过期 pending 自动失效、planned 不自动执行、dispatched 不重发、僵尸 awaiting-approval、账本损坏 fail-closed）
 *   G. 读路径回归与状态投影（runReadTool 仍走账本；getOperationState 不泄漏 args/result 原文）
 *
 * 用法：node scripts/test-orchestrator-writes.js [--out=../qa-results/v4.7.0/p0-2-approval/unit.json]
 */

const assert = require('assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { digestOf, OP_STATUS } = require('../src/shared/agent-orchestrator.js');
const { createOrchestratorService, WRITE_TOOL_NAMES, DEFAULT_APPROVAL_TTL_MS } = require('../src/main/orchestrator-service.js');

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
    getModelsDir: () => modelsDir,
    ...(opts.deps || {})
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
function ledgerOps(lp) {
  const f = readLedger(lp);
  return Object.values(f.operations || {});
}

/** 与 hf-service 一致：文件平铺保存在 modelsDir/<basename>（内容以 GGUF 魔数开头） */
function writeFinalFile(modelsDir, relPath, size) {
  fs.mkdirSync(modelsDir, { recursive: true });
  const fp = path.join(modelsDir, path.basename(relPath));
  const buf = Buffer.alloc(Math.max(size, 4), 0);
  buf.write('GGUF', 0, 'ascii');
  fs.writeFileSync(fp, buf);
  return fp;
}
function writePartFile(modelsDir, relPath, size) {
  fs.mkdirSync(modelsDir, { recursive: true });
  const fp = path.join(modelsDir, path.basename(relPath) + '.part');
  fs.writeFileSync(fp, Buffer.alloc(Math.max(size, 4), 1));
  return fp;
}

function makeSvc(tmpRoot, name, { fakeClock = false, ttl, hfTimeout, deps: depOverride } = {}) {
  const ledgerPath = freshLedger(tmpRoot, name);
  const bundle = makeDeps(tmpRoot, { deps: depOverride });
  if (Number.isFinite(hfTimeout)) bundle.deps.hfDownloadTimeoutMs = hfTimeout;
  let nowMs = 1700000000000;
  const clock = fakeClock ? () => nowMs : undefined;
  const opts = { ledgerPath, deps: bundle.deps, now: clock };
  if (Number.isFinite(ttl)) opts.approvalTtlMs = ttl;
  const svc = createOrchestratorService(opts);
  return {
    svc,
    ledgerPath,
    ...bundle,
    getNow: () => nowMs,
    setNow: (v) => {
      nowMs = v;
    },
    advance: (ms) => {
      nowMs += ms;
    }
  };
}

function reopenSvc(ctx, { ttl, hfTimeout } = {}) {
  const opts = { ledgerPath: ctx.ledgerPath, deps: ctx.deps, now: ctx.svc.orchestrator.now };
  if (Number.isFinite(ttl)) opts.approvalTtlMs = ttl;
  if (Number.isFinite(hfTimeout)) ctx.deps.hfDownloadTimeoutMs = hfTimeout;
  return createOrchestratorService(opts);
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-orch-writes-'));
  console.log('orchestrator-service write-gate tests');
  console.log(`tmp=${tmpRoot}`);

  // =====================================================================
  suite('A 写工具注册与入口隔离');
  // =====================================================================

  await test('S1 写工具注册：hf-download risk=write / approval=required / maxAttempts=1；status.tools 与 writeTools 隔离', async () => {
    const c = makeSvc(tmpRoot, 's1', { fakeClock: true });
    const st = c.svc.getStatus();
    assert.strictEqual(st.ok, true);
    assert.deepStrictEqual(st.writeTools.map((t) => t.name), [...WRITE_TOOL_NAMES]);
    const w = st.writeTools[0];
    assert.strictEqual(w.risk, 'write');
    assert.strictEqual(w.approval, 'required');
    assert.strictEqual(w.maxAttempts, 1);
    assert.strictEqual(w.timeoutMs, 20000);
    assert.strictEqual(st.tools.some((t) => t.name === 'hf-download'), false, 'status.tools 只应列只读工具');
    assert.deepStrictEqual(c.svc.listWriteTools().map((t) => t.name), ['hf-download']);
    assert.strictEqual(c.svc.listTools().includes('hf-download'), true, '编排器内部工具表应含写工具');
    // 服务对象不得直接暴露裸 plan / execute 快捷方式
    assert.strictEqual(typeof c.svc.plan, 'undefined');
    assert.strictEqual(typeof c.svc.execute, 'undefined');
    assert.strictEqual(typeof c.svc.runWriteTool, 'undefined');
    c.svc.dispose();
    return `ttl 默认 ${DEFAULT_APPROVAL_TTL_MS}ms`;
  });

  await test('S2 只读工具不能走 planWriteTool（NOT_A_WRITE_TOOL，不落账、不调服务）', async () => {
    const c = makeSvc(tmpRoot, 's2', { fakeClock: true });
    const r = c.svc.planWriteTool({ tool: 'hf-search', args: { action: 'detail', repoId: 'MockLab/Qwen4-Visual-GGUF' } });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 'NOT_A_WRITE_TOOL');
    assert.strictEqual(r.status, 'rejected');
    assert.strictEqual(fs.existsSync(c.ledgerPath), false);
    assert.strictEqual(c.calls.detail.length + c.calls.startDownload.length, 0);
    c.svc.dispose();
  });

  await test('S3 未知工具 / 写工具不能走 runReadTool（拒绝且不落账）', async () => {
    const c = makeSvc(tmpRoot, 's3', { fakeClock: true });
    const r1 = c.svc.planWriteTool({ tool: 'hf-delete', args: {} });
    assert.strictEqual(r1.ok, false);
    assert.strictEqual(r1.code, 'UNKNOWN_TOOL');
    const r2 = await c.svc.runReadTool({ tool: 'hf-download', args: BASE_ARGS });
    assert.strictEqual(r2.ok, false);
    assert.strictEqual(r2.code, 'NOT_A_READ_TOOL');
    assert.strictEqual(r2.status, 'rejected');
    assert.strictEqual(fs.existsSync(c.ledgerPath), false);
    assert.strictEqual(c.calls.startDownload.length, 0);
    c.svc.dispose();
  });

  // =====================================================================
  suite('B 参数校验（fail-closed：不落账、不申请审批、不调 startDownload）');
  // =====================================================================

  const bigFiles = Array.from({ length: 17 }, (_, i) => ({ path: `part-${i}.gguf`, size: 1000 }));
  const dupFiles = [
    { path: 'a/model-Q4.gguf', size: 1000 },
    { path: 'b/model-Q4.gguf', size: 1000 }
  ];
  const invalidCases = [
    ['B1 缺 repoId', { files: BASE_ARGS.files }, 'repoId'],
    ['B2 repoId 非法（空格）', { repoId: 'bad repo/x', files: BASE_ARGS.files }, 'repoId'],
    ['B3 repoId 非 owner/name 两段', { repoId: 'justname', files: BASE_ARGS.files }, 'repoId'],
    ['B4 files 空数组', { repoId: BASE_ARGS.repoId, files: [] }, 'files'],
    ['B5 files 超过 16 个', { repoId: BASE_ARGS.repoId, files: bigFiles }, 'files'],
    ['B6 path 含 .. 穿越', { repoId: BASE_ARGS.repoId, files: [{ path: '../evil.gguf', size: 10 }] }, 'path'],
    ['B7 path 含中间 .. 段', { repoId: BASE_ARGS.repoId, files: [{ path: 'a/../b.gguf', size: 10 }] }, 'path'],
    ['B8 path 绝对路径', { repoId: BASE_ARGS.repoId, files: [{ path: '/etc/x.gguf', size: 10 }] }, 'path'],
    ['B9 path 反斜杠', { repoId: BASE_ARGS.repoId, files: [{ path: 'a\\b.gguf', size: 10 }] }, 'path'],
    ['B10 非 .gguf 文件', { repoId: BASE_ARGS.repoId, files: [{ path: 'README.md', size: 10 }] }, 'path'],
    ['B11 重复 basename', { repoId: BASE_ARGS.repoId, files: dupFiles }, '重复'],
    ['B12 size 为负', { repoId: BASE_ARGS.repoId, files: [{ path: 'a.gguf', size: -1 }] }, 'size'],
    ['B13 size 非整数', { repoId: BASE_ARGS.repoId, files: [{ path: 'a.gguf', size: 1.5 }] }, 'size'],
    ['B14 files 项夹带多余字段', { repoId: BASE_ARGS.repoId, files: [{ path: 'a.gguf', size: 10, url: 'http://evil' }] }, 'url'],
    ['B15 顶层多余字段', { repoId: BASE_ARGS.repoId, files: BASE_ARGS.files, force: true }, 'force']
  ];

  for (const [name, args, expectText] of invalidCases) {
    await test(`S4 参数校验 ${name} → VALIDATION`, async () => {
      const c = makeSvc(tmpRoot, 'b-' + name.slice(0, 2), { fakeClock: true });
      const r = c.svc.planWriteTool({ tool: 'hf-download', args });
      assert.strictEqual(r.ok, false, '非法参数必须被拒绝');
      assert.strictEqual(r.code, 'VALIDATION', `期望 VALIDATION，实际 ${r.code}`);
      assert.strictEqual(r.status, 'rejected');
      assert(r.error && typeof r.error.message === 'string' && r.error.message.includes(expectText), `错误信息应包含 ${expectText}：${r.error && r.error.message}`);
      assert.strictEqual(fs.existsSync(c.ledgerPath), false, '校验失败不应写账本');
      assert.strictEqual(c.calls.startDownload.length, 0, '校验失败不应调用 startDownload');
      c.svc.dispose();
    });
  }

  // =====================================================================
  suite('C 计划与审批');
  // =====================================================================

  await test('S5 计划即等待：返回 awaiting-approval + 预览 + expiresAt；账本落 awaiting-approval 且未派发任何 attempt', async () => {
    const c = makeSvc(tmpRoot, 's5', { fakeClock: true });
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS, meta: { source: 'unit' } });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.status, OP_STATUS.AWAITING_APPROVAL);
    assert.strictEqual(r.tool, 'hf-download');
    assert.strictEqual(r.risk, 'write');
    assert(/^op_/.test(r.operationId));
    assert(/^apr_/.test(r.approvalId));
    assert.strictEqual(r.ttlMs, DEFAULT_APPROVAL_TTL_MS);
    assert.strictEqual(r.expiresAt - r.requestedAt, DEFAULT_APPROVAL_TTL_MS);
    assert.strictEqual(r.danger, false);
    assert(r.preview && Array.isArray(r.preview.rows) && r.preview.rows.length >= 3, '预览应包含行数据');
    assert.strictEqual(r.title, r.preview.title);
    assert(r.preview.approveLabel && r.preview.note && r.preview.hint, '预览应带审批按钮文案/说明/提示');
    const rec = ledgerOp(c.ledgerPath, r.operationId);
    assert.strictEqual(rec.status, OP_STATUS.AWAITING_APPROVAL);
    assert.strictEqual(rec.needsApproval, true);
    assert.strictEqual(rec.risk, 'write');
    assert.deepStrictEqual(rec.args, BASE_ARGS);
    assert.strictEqual(rec.argsDigest, digestOf(BASE_ARGS));
    assert.strictEqual(rec.attempts.length, 0, '计划阶段不得派发 attempt');
    assert.strictEqual(rec.approvals.length, 1);
    assert.strictEqual(rec.approvals[0].status, 'pending');
    assert.strictEqual(rec.approvals[0].approvalId, r.approvalId);
    assert.strictEqual(rec.meta.approvalTtlMs, DEFAULT_APPROVAL_TTL_MS);
    assert.strictEqual(c.calls.startDownload.length, 0);
    c.svc.dispose();
  });

  await test('S6 未批准不可执行：直接调编排层 execute 抛 NOT_AUTHORIZED；pending 审批不算批准', async () => {
    const c = makeSvc(tmpRoot, 's6', { fakeClock: true });
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    await assert.rejects(() => c.svc.orchestrator.execute(r.operationId), (e) => e && e.code === 'NOT_AUTHORIZED');
    assert.strictEqual(c.calls.startDownload.length, 0);
    assert.strictEqual(ledgerOp(c.ledgerPath, r.operationId).status, OP_STATUS.AWAITING_APPROVAL);
    c.svc.dispose();
  });

  await test('S7 决定白名单：非法 decision 不改账本（approval 仍 pending、op 仍 awaiting-approval），随后合法批准仍可用', async () => {
    const c = makeSvc(tmpRoot, 's7', { fakeClock: true });
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    const before = fs.readFileSync(c.ledgerPath, 'utf8');
    for (const bad of ['yes', 'approve', 'APPROVED', true, null, 'approved ', 1, {}]) {
      const d = await c.svc.decideApproval({ approvalId: r.approvalId, decision: bad });
      assert.strictEqual(d.ok, false, `decision=${JSON.stringify(bad)} 应被拒绝`);
      assert.strictEqual(d.code, 'INVALID_DECISION');
    }
    assert.strictEqual(fs.readFileSync(c.ledgerPath, 'utf8'), before, '非法决定不得改写账本');
    assert.strictEqual(c.calls.startDownload.length, 0);
    const ok = await c.svc.decideApproval({ approvalId: r.approvalId, decision: 'approved' });
    assert.strictEqual(ok.ok, true, JSON.stringify(ok));
    assert.strictEqual(ok.operationStatus, OP_STATUS.VERIFIED);
    assert.strictEqual(c.calls.startDownload.length, 1);
    c.svc.dispose();
  });

  await test('S8 批准 → verified：startDownload 只调一次（preflight:true, force:false），episode 记录 approved + 证据 kind=download-task', async () => {
    const c = makeSvc(tmpRoot, 's8', { fakeClock: true });
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    const d = await c.svc.decideApproval({ approvalId: r.approvalId, decision: 'approved' });
    assert.strictEqual(d.ok, true, JSON.stringify(d));
    assert.strictEqual(d.decision, 'approved');
    assert.strictEqual(d.operationId, r.operationId);
    assert.strictEqual(d.operationStatus, OP_STATUS.VERIFIED);
    assert(d.result && /^hf_fake_/.test(d.result.taskId), 'result 应带 taskId');
    assert.strictEqual(d.error, undefined);
    assert.strictEqual(c.calls.startDownload.length, 1);
    assert.deepStrictEqual(c.calls.startDownload[0], { repoId: BASE_ARGS.repoId, files: BASE_ARGS.files, preflight: true, force: false });
    const rec = ledgerOp(c.ledgerPath, r.operationId);
    assert.strictEqual(rec.status, OP_STATUS.VERIFIED);
    assert.strictEqual(rec.approvals[0].status, 'approved');
    assert(rec.approvals[0].decidedAt > 0);
    assert.strictEqual(rec.attempts.length, 1);
    assert.strictEqual(rec.attempts[0].status, 'verified');
    assert.strictEqual(rec.observation.source, 'verify');
    assert.strictEqual(rec.observation.evidence.kind, 'download-task');
    assert.strictEqual(rec.observation.evidence.taskId, d.result.taskId);
    c.svc.dispose();
  });

  await test('S9 重复决定幂等：第二次 approve / reject 均 already-settled，不再执行、不写账本', async () => {
    const c = makeSvc(tmpRoot, 's9', { fakeClock: true });
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    const d1 = await c.svc.decideApproval({ approvalId: r.approvalId, decision: 'approved' });
    assert.strictEqual(d1.operationStatus, OP_STATUS.VERIFIED);
    const snapshot = fs.readFileSync(c.ledgerPath, 'utf8');
    const d2 = await c.svc.decideApproval({ approvalId: r.approvalId, decision: 'approved' });
    assert.strictEqual(d2.ok, true);
    assert.strictEqual(d2.alreadySettled, true);
    assert.strictEqual(d2.approvalStatus, 'approved');
    assert.strictEqual(d2.operationStatus, OP_STATUS.VERIFIED);
    assert.strictEqual(d2.operationId, r.operationId);
    const d3 = await c.svc.decideApproval({ approvalId: r.approvalId, decision: 'rejected' });
    assert.strictEqual(d3.alreadySettled, true);
    assert.strictEqual(d3.approvalStatus, 'approved');
    assert.strictEqual(c.calls.startDownload.length, 1, '重复决定不得再次执行');
    assert.strictEqual(fs.readFileSync(c.ledgerPath, 'utf8'), snapshot, 'already-settled 不应改写账本');
    c.svc.dispose();
  });

  await test('S10 拒绝：op 终态 rejected、approval rejected、不执行；之后再批准 already-settled 且 invoke 仍为 0', async () => {
    const c = makeSvc(tmpRoot, 's10', { fakeClock: true });
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    const d = await c.svc.decideApproval({ approvalId: r.approvalId, decision: 'rejected' });
    assert.strictEqual(d.ok, true);
    assert.strictEqual(d.decision, 'rejected');
    assert.strictEqual(d.operationStatus, OP_STATUS.REJECTED);
    const rec = ledgerOp(c.ledgerPath, r.operationId);
    assert.strictEqual(rec.status, OP_STATUS.REJECTED);
    assert.strictEqual(rec.approvals[0].status, 'rejected');
    assert.strictEqual(rec.attempts.length, 0);
    const late = await c.svc.decideApproval({ approvalId: r.approvalId, decision: 'approved' });
    assert.strictEqual(late.alreadySettled, true);
    assert.strictEqual(late.approvalStatus, 'rejected');
    assert.strictEqual(late.operationStatus, OP_STATUS.REJECTED);
    assert.strictEqual(c.calls.startDownload.length, 0);
    c.svc.dispose();
  });

  await test('S11 绑定失效：账本参数摘要与审批不符 → APPROVAL_STALE_BINDING，approval 置 expired、op 转 handoff、不执行', async () => {
    const c = makeSvc(tmpRoot, 's11', { fakeClock: true });
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    // 模拟账本被改写：参数与其摘要不再匹配
    const led = readLedger(c.ledgerPath);
    led.operations[r.operationId].args.files[0].path = 'Other-Q8_0.gguf';
    fs.writeFileSync(c.ledgerPath, JSON.stringify(led, null, 2), 'utf8');
    const svc2 = reopenSvc(c);
    const d = await svc2.decideApproval({ approvalId: r.approvalId, decision: 'approved' });
    assert.strictEqual(d.ok, false, JSON.stringify(d));
    assert.strictEqual(d.code, 'APPROVAL_STALE_BINDING');
    assert.strictEqual(d.operationId, r.operationId);
    assert.strictEqual(d.operationStatus, OP_STATUS.HANDOFF);
    const rec = ledgerOp(c.ledgerPath, r.operationId);
    assert.strictEqual(rec.status, OP_STATUS.HANDOFF);
    assert.strictEqual(rec.approvals[0].status, 'expired');
    assert.strictEqual(rec.attempts.length, 0);
    assert.strictEqual(c.calls.startDownload.length, 0, '绑定失效绝不能执行');
    assert.strictEqual(ledgerOp(c.ledgerPath, r.operationId).args.files[0].path, 'Other-Q8_0.gguf', '原始参数不被静默改写');
    svc2.dispose();
    c.svc.dispose();
  });

  await test('S11b 审批编号不存在 / 缺失：APPROVAL_NOT_FOUND，不崩溃、不改账本', async () => {
    const c = makeSvc(tmpRoot, 's11b', { fakeClock: true });
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    const before = fs.readFileSync(c.ledgerPath, 'utf8');
    const d1 = await c.svc.decideApproval({ approvalId: 'apr_nope', decision: 'approved' });
    assert.strictEqual(d1.ok, false);
    assert.strictEqual(d1.code, 'APPROVAL_NOT_FOUND');
    const d2 = await c.svc.decideApproval({ decision: 'rejected' });
    assert.strictEqual(d2.ok, false);
    assert.strictEqual(d2.code, 'APPROVAL_NOT_FOUND');
    assert.strictEqual(fs.readFileSync(c.ledgerPath, 'utf8'), before);
    c.svc.dispose();
  });

  // =====================================================================
  suite('D TTL 与超时');
  // =====================================================================

  await test('S12 到点未决再决定：直接按超时失效（alreadySettled + expired + handoff），不执行', async () => {
    const c = makeSvc(tmpRoot, 's12', { fakeClock: true, ttl: 60000 });
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    assert.strictEqual(r.ttlMs, 60000);
    c.advance(60000);
    const d = await c.svc.decideApproval({ approvalId: r.approvalId, decision: 'approved' });
    assert.strictEqual(d.ok, true, JSON.stringify(d));
    assert.strictEqual(d.alreadySettled, true);
    assert.strictEqual(d.expired, true);
    assert.strictEqual(d.approvalStatus, 'expired');
    assert.strictEqual(d.operationStatus, OP_STATUS.HANDOFF);
    const rec = ledgerOp(c.ledgerPath, r.operationId);
    assert.strictEqual(rec.status, OP_STATUS.HANDOFF);
    assert.strictEqual(rec.approvals[0].status, 'expired');
    assert.strictEqual(c.calls.startDownload.length, 0);
    c.svc.dispose();
  });

  await test('S13 定时器到期自动失效（短 TTL 真实计时）：审批 expired、操作 handoff；随后批准 already-settled', async () => {
    const c = makeSvc(tmpRoot, 's13', { ttl: 140 });
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    assert.strictEqual(r.ttlMs, 140);
    await sleep(380);
    const rec = ledgerOp(c.ledgerPath, r.operationId);
    assert.strictEqual(rec.approvals[0].status, 'expired', '定时器到点后审批应为 expired');
    assert.strictEqual(rec.status, OP_STATUS.HANDOFF, '定时器到点后操作应转 handoff');
    assert.strictEqual(rec.attempts.length, 0);
    const d = await c.svc.decideApproval({ approvalId: r.approvalId, decision: 'approved' });
    assert.strictEqual(d.alreadySettled, true);
    assert.strictEqual(d.approvalStatus, 'expired');
    assert.strictEqual(c.calls.startDownload.length, 0);
    c.svc.dispose();
  });

  await test('S14 批准先到：TTL 过后 sweep 不改写已批准/已验证结果；expireApproval 手动调用返回 already-settled', async () => {
    const c = makeSvc(tmpRoot, 's14', { fakeClock: true, ttl: 60000 });
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    const d = await c.svc.decideApproval({ approvalId: r.approvalId, decision: 'approved' });
    assert.strictEqual(d.operationStatus, OP_STATUS.VERIFIED);
    c.advance(120000);
    const sw = c.svc.sweepApprovals();
    assert.strictEqual(sw.ok, true);
    const rec = ledgerOp(c.ledgerPath, r.operationId);
    assert.strictEqual(rec.status, OP_STATUS.VERIFIED);
    assert.strictEqual(rec.approvals[0].status, 'approved');
    const ex = c.svc.orchestrator.expireApproval(r.approvalId);
    assert.strictEqual(ex.ok, false);
    assert.strictEqual(ex.reason, 'already-settled');
    c.svc.dispose();
  });

  await test('S15 环境变量 LLAMA_APPROVAL_TTL_MS 覆盖默认 TTL 并随账本持久化（跨重启一致）', async () => {
    const prev = process.env.LLAMA_APPROVAL_TTL_MS;
    process.env.LLAMA_APPROVAL_TTL_MS = '1234';
    try {
      const c = makeSvc(tmpRoot, 's15', { fakeClock: true });
      const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
      assert.strictEqual(r.ttlMs, 1234);
      assert.strictEqual(r.expiresAt - r.requestedAt, 1234);
      assert.strictEqual(ledgerOp(c.ledgerPath, r.operationId).meta.approvalTtlMs, 1234);
      process.env.LLAMA_APPROVAL_TTL_MS = '999999';
      const svc2 = reopenSvc(c); // 即便重启后 env 变了，已落账的操作仍按发起时 TTL 判定
      c.advance(1300);
      const d = await svc2.decideApproval({ approvalId: r.approvalId, decision: 'approved' });
      assert.strictEqual(d.alreadySettled, true);
      assert.strictEqual(d.approvalStatus, 'expired');
      assert.strictEqual(c.calls.startDownload.length, 0);
      svc2.dispose();
      c.svc.dispose();
    } finally {
      if (prev === undefined) delete process.env.LLAMA_APPROVAL_TTL_MS;
      else process.env.LLAMA_APPROVAL_TTL_MS = prev;
    }
  });

  // =====================================================================
  suite('E 执行失败语义（failed / ambiguous / handoff / reconcile）');
  // =====================================================================

  await test('S16 invoke 失败（startDownload 抛错）→ failed 终态、sent=false、attempts=1、非 ambiguous；不重试', async () => {
    const c = makeSvc(tmpRoot, 's16', { fakeClock: true });
    c.state.startImpl = () => {
      const e = new Error('模型目录不可写');
      e.code = 'MODELS_DIR_NOT_WRITABLE';
      throw e;
    };
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    const d = await c.svc.decideApproval({ approvalId: r.approvalId, decision: 'approved' });
    assert.strictEqual(d.ok, true, JSON.stringify(d));
    assert.strictEqual(d.operationStatus, OP_STATUS.FAILED);
    assert(d.error && d.error.message.includes('模型目录不可写'), `error 应带原因：${JSON.stringify(d.error)}`);
    const rec = ledgerOp(c.ledgerPath, r.operationId);
    assert.strictEqual(rec.status, OP_STATUS.FAILED);
    assert.strictEqual(rec.attempts.length, 1);
    assert.strictEqual(rec.attempts[0].status, 'failed');
    const st = c.svc.getOperationState(r.operationId);
    assert.strictEqual(st.status, OP_STATUS.FAILED);
    assert.strictEqual(st.attempts, 1);
    assert(st.error && st.error.code, '状态投影应带错误码');
    const again = await c.svc.decideApproval({ approvalId: r.approvalId, decision: 'approved' });
    assert.strictEqual(again.alreadySettled, true);
    assert.strictEqual(c.calls.startDownload.length, 1, 'failed 后不得重试');
    c.svc.dispose();
  });

  await test('S17 执行超时（挂起 Promise）→ ambiguous、attempts=1；再次决定 already-settled 不重发', async () => {
    const c = makeSvc(tmpRoot, 's17', { fakeClock: true, hfTimeout: 140 });
    c.state.startImpl = () => new Promise(() => {});
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    const d = await c.svc.decideApproval({ approvalId: r.approvalId, decision: 'approved' });
    assert.strictEqual(d.operationStatus, OP_STATUS.AMBIGUOUS, JSON.stringify(d));
    assert.strictEqual(d.ok, true);
    const rec = ledgerOp(c.ledgerPath, r.operationId);
    assert.strictEqual(rec.status, OP_STATUS.AMBIGUOUS);
    assert.strictEqual(rec.attempts.length, 1);
    assert.strictEqual(rec.attempts[0].status, 'ambiguous');
    const again = await c.svc.decideApproval({ approvalId: r.approvalId, decision: 'approved' });
    assert.strictEqual(again.alreadySettled, true);
    assert.strictEqual(again.operationStatus, OP_STATUS.AMBIGUOUS);
    assert.strictEqual(c.calls.startDownload.length, 1, 'ambiguous 后不得自动重发');
    c.svc.dispose();
  });

  await test('S18 verify 失败（任务不在列表且磁盘无成品）→ handoff、VERIFY_FAILED、approval 仍 approved', async () => {
    const c = makeSvc(tmpRoot, 's18', { fakeClock: true });
    c.state.startImpl = (payload) => ({ ok: true, task: { taskId: 'hf_ghost_1', repoId: payload.repoId, status: 'running' } });
    c.state.activeImpl = () => [];
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    const d = await c.svc.decideApproval({ approvalId: r.approvalId, decision: 'approved' });
    assert.strictEqual(d.operationStatus, OP_STATUS.HANDOFF, JSON.stringify(d));
    assert(d.error && d.error.code === 'VERIFY_FAILED', `应带 VERIFY_FAILED：${JSON.stringify(d.error)}`);
    const rec = ledgerOp(c.ledgerPath, r.operationId);
    assert.strictEqual(rec.status, OP_STATUS.HANDOFF);
    assert.strictEqual(rec.approvals[0].status, 'approved');
    const st = c.svc.getOperationState(r.operationId);
    assert.strictEqual(st.status, OP_STATUS.HANDOFF);
    assert.strictEqual(st.reason, 'VERIFY_FAILED');
    c.svc.dispose();
  });

  async function makeAmbiguous(ctx, args) {
    ctx.state.startImpl = () => new Promise(() => {});
    const r = ctx.svc.planWriteTool({ tool: 'hf-download', args });
    const d = await ctx.svc.decideApproval({ approvalId: r.approvalId, decision: 'approved' });
    assert.strictEqual(d.operationStatus, OP_STATUS.AMBIGUOUS, '构造 ambiguous 失败：' + JSON.stringify(d));
    ctx.state.startImpl = null;
    return r;
  }

  await test('S19 对账 committed（任务列表命中 repoId + 文件名）→ verified，证据来源 reconcile', async () => {
    const c = makeSvc(tmpRoot, 's19', { fakeClock: true, hfTimeout: 120 });
    const r = await makeAmbiguous(c, BASE_ARGS);
    c.state.activeImpl = () => [{ taskId: 'hf_recovered_1', repoId: BASE_ARGS.repoId, status: 'running', currentFile: 'Qwen4-Visual-Q4_K_M.gguf', results: [], fileCount: 1, totalBytes: 4200000000 }];
    const res = await c.svc.orchestrator.resume(r.operationId);
    assert.strictEqual(res.status, OP_STATUS.VERIFIED, JSON.stringify(res.reconciliation));
    assert.strictEqual(res.operation.observation.source, 'reconcile');
    assert.strictEqual(c.calls.startDownload.length, 1, '对账不得再次调 startDownload');
    c.svc.dispose();
  });

  await test('S20 对账 committed（磁盘成品完整）→ verified', async () => {
    const c = makeSvc(tmpRoot, 's20', { fakeClock: true, hfTimeout: 120 });
    const args = { repoId: 'MockLab/Qwen4-Visual-GGUF', files: [{ path: 'Mini-2B-Q4.gguf', size: 8192 }] };
    const r = await makeAmbiguous(c, args);
    c.state.activeImpl = () => [];
    writeFinalFile(c.modelsDir, args.files[0].path, 8192);
    const res = await c.svc.orchestrator.resume(r.operationId);
    assert.strictEqual(res.status, OP_STATUS.VERIFIED, JSON.stringify(res.reconciliation));
    assert.strictEqual(c.calls.startDownload.length, 1);
    c.svc.dispose();
  });

  await test('S21 对账 not_committed 且次数用尽 → failed（NOT_COMMITTED_ATTEMPTS_EXHAUSTED）；仅有 .part 时 unknown 保持 ambiguous', async () => {
    const c = makeSvc(tmpRoot, 's21', { fakeClock: true, hfTimeout: 120 });
    const args = { repoId: 'MockLab/Qwen4-Visual-GGUF', files: [{ path: 'Mini-2B-Q4.gguf', size: 8192 }] };
    const r1 = await makeAmbiguous(c, args);
    c.state.activeImpl = () => [];
    const res1 = await c.svc.orchestrator.resume(r1.operationId);
    assert.strictEqual(res1.status, OP_STATUS.FAILED, JSON.stringify(res1.reconciliation));
    assert.strictEqual(ledgerOp(c.ledgerPath, r1.operationId).lastError.code, 'NOT_COMMITTED_ATTEMPTS_EXHAUSTED');
    assert.strictEqual(c.calls.startDownload.length, 1, 'not_committed 且 maxAttempts=1 不得重试');

    const r2 = await makeAmbiguous(c, { repoId: 'MockLab/Qwen4-Visual-GGUF', files: [{ path: 'Part-Only-Q4.gguf', size: 8192 }] });
    writePartFile(c.modelsDir, 'Part-Only-Q4.gguf', 4096);
    const res2 = await c.svc.orchestrator.resume(r2.operationId);
    assert.strictEqual(res2.status, OP_STATUS.AMBIGUOUS, '只有 .part 未完成时应判 unknown 保持 ambiguous');
    assert.strictEqual(res2.reconciliation.status, 'unknown');
    assert.strictEqual(ledgerOp(c.ledgerPath, r2.operationId).status, OP_STATUS.AMBIGUOUS);
    c.svc.dispose();
  });

  // =====================================================================
  suite('F 重启与恢复（不自动重发、批准只执行一次）');
  // =====================================================================

  await test('S22 重启：未过期 pending 仍可批准且只执行一次；recover 给出 await-approval 并重新武装定时器', async () => {
    const c = makeSvc(tmpRoot, 's22', { fakeClock: true });
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    c.svc.dispose();
    c.advance(30000);
    const svc2 = reopenSvc(c);
    const rec0 = svc2.recover();
    assert.strictEqual(rec0.changed, false, '未过期 pending 的恢复不应改写账本');
    assert(rec0.approvals.some((a) => a.operationId === r.operationId && a.action === 'await-approval'), JSON.stringify(rec0.approvals));
    assert.strictEqual(ledgerOp(c.ledgerPath, r.operationId).status, OP_STATUS.AWAITING_APPROVAL);
    assert.strictEqual(c.calls.startDownload.length, 0, 'recover 不得执行');
    const d = await svc2.decideApproval({ approvalId: r.approvalId, decision: 'approved' });
    assert.strictEqual(d.ok, true, JSON.stringify(d));
    assert.strictEqual(d.operationStatus, OP_STATUS.VERIFIED);
    assert.strictEqual(c.calls.startDownload.length, 1);
    const again = await svc2.decideApproval({ approvalId: r.approvalId, decision: 'approved' });
    assert.strictEqual(again.alreadySettled, true);
    assert.strictEqual(c.calls.startDownload.length, 1, '跨重启后批准仍只执行一次');
    svc2.dispose();
  });

  await test('S23 重启：过期 pending 自动失效 → approval expired、op handoff、原因 approval-timeout；迟到批准 already-settled', async () => {
    const c = makeSvc(tmpRoot, 's23', { fakeClock: true });
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    c.svc.dispose();
    c.advance(DEFAULT_APPROVAL_TTL_MS + 1);
    const svc2 = reopenSvc(c);
    const rec0 = svc2.recover();
    assert.strictEqual(rec0.changed, true);
    assert(rec0.approvals.some((a) => a.operationId === r.operationId && a.action === 'expired'), JSON.stringify(rec0.approvals));
    const rec = ledgerOp(c.ledgerPath, r.operationId);
    assert.strictEqual(rec.status, OP_STATUS.HANDOFF);
    assert.strictEqual(rec.approvals[0].status, 'expired');
    const st = svc2.getOperationState(r.operationId);
    assert.strictEqual(st.status, OP_STATUS.HANDOFF);
    assert.strictEqual(st.reason, 'approval-timeout');
    assert.strictEqual(st.approvalStatus, 'expired');
    const d = await svc2.decideApproval({ approvalId: r.approvalId, decision: 'approved' });
    assert.strictEqual(d.alreadySettled, true);
    assert.strictEqual(d.approvalStatus, 'expired');
    assert.strictEqual(c.calls.startDownload.length, 0);
    svc2.dispose();
  });

  await test('S24 重启：planned（已批准但未执行）→ 转 handoff(resume-required)，绝不自动执行', async () => {
    const c = makeSvc(tmpRoot, 's24', { fakeClock: true });
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    // 模拟“批准落账后、execute 之前进程崩溃”：直接调编排层 decideApproval，不经过服务的 execute
    const raw = c.svc.orchestrator.decideApproval(r.approvalId, 'approved');
    assert.strictEqual(raw.ok, true);
    assert.strictEqual(ledgerOp(c.ledgerPath, r.operationId).status, OP_STATUS.PLANNED);
    c.svc.dispose();
    const svc2 = reopenSvc(c);
    const rec0 = svc2.recover();
    assert(rec0.actions.some((a) => a.operationId === r.operationId && a.action === 'execute'), '编排层原始动作应列出 execute');
    assert(rec0.approvals.some((a) => a.operationId === r.operationId && a.action === 'escalate-resume-required'), JSON.stringify(rec0.approvals));
    const rec = ledgerOp(c.ledgerPath, r.operationId);
    assert.strictEqual(rec.status, OP_STATUS.HANDOFF, '已批准未执行的写操作必须转 handoff');
    assert.strictEqual(rec.attempts.length, 0, '恢复过程绝不能自动执行');
    assert.strictEqual(c.calls.startDownload.length, 0);
    const st = svc2.getOperationState(r.operationId);
    assert.strictEqual(st.reason, 'resume-required');
    svc2.dispose();
  });

  await test('S25 重启：dispatched（崩溃在等待响应）→ ambiguous，不重发；恢复后仍不可被再次决定执行', async () => {
    const c = makeSvc(tmpRoot, 's25', { fakeClock: true, hfTimeout: 60000 });
    c.state.startImpl = () => new Promise(() => {});
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    const pending = c.svc.decideApproval({ approvalId: r.approvalId, decision: 'approved' }); // 不 await，模拟进程在等待响应时中断
    // 等待 dispatched 落盘
    for (let i = 0; i < 100; i += 1) {
      if (fs.existsSync(c.ledgerPath) && ledgerOp(c.ledgerPath, r.operationId).status === OP_STATUS.DISPATCHED) break;
      await sleep(5);
    }
    assert.strictEqual(ledgerOp(c.ledgerPath, r.operationId).status, OP_STATUS.DISPATCHED);
    await sleep(40); // 等 invoke 越过 probeHardware 微任务，真正调用 startDownload（随后挂在挂起 Promise 上）
    assert.strictEqual(c.calls.startDownload.length, 1, 'invoke 应已向 startDownload 派发一次');
    const svc2 = reopenSvc(c);
    const rec0 = svc2.recover();
    assert.strictEqual(rec0.changed, true);
    assert(rec0.actions.some((a) => a.operationId === r.operationId && a.from === OP_STATUS.DISPATCHED && a.to === OP_STATUS.AMBIGUOUS));
    const rec = ledgerOp(c.ledgerPath, r.operationId);
    assert.strictEqual(rec.status, OP_STATUS.AMBIGUOUS);
    assert.strictEqual(rec.attempts.length, 1);
    assert.strictEqual(rec.attempts[0].status, 'ambiguous');
    // 二次恢复不重复改写、不执行
    const rec1 = svc2.recover();
    assert.strictEqual(rec1.changed, false);
    assert.strictEqual(c.calls.startDownload.length, 1, '重启恢复不得重发下载请求');
    const d = await svc2.decideApproval({ approvalId: r.approvalId, decision: 'approved' });
    assert.strictEqual(d.alreadySettled, true);
    assert.strictEqual(c.calls.startDownload.length, 1);
    svc2.dispose();
    // 让挂起的 Promise 不再阻塞退出（unref 由 orchestrator 超时定时器承担）
    void pending;
    c.svc.dispose();
  });

  await test('S26 僵尸 awaiting-approval（账本中审批被改为非 pending）→ recover 过期残留审批并转 handoff(approval-invalidated)', async () => {
    const c = makeSvc(tmpRoot, 's26', { fakeClock: true });
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    c.svc.dispose();
    const led = readLedger(c.ledgerPath);
    led.operations[r.operationId].approvals[0].status = 'expired'; // 手工制造“无 pending 的 awaiting-approval”
    fs.writeFileSync(c.ledgerPath, JSON.stringify(led, null, 2), 'utf8');
    const svc2 = reopenSvc(c);
    const rec0 = svc2.recover();
    assert(rec0.approvals.some((a) => a.operationId === r.operationId && a.action === 'escalate-invalidated'), JSON.stringify(rec0.approvals));
    const rec = ledgerOp(c.ledgerPath, r.operationId);
    assert.strictEqual(rec.status, OP_STATUS.HANDOFF);
    const d = await svc2.decideApproval({ approvalId: r.approvalId, decision: 'approved' });
    assert.strictEqual(d.alreadySettled, true);
    assert.strictEqual(c.calls.startDownload.length, 0);
    svc2.dispose();
  });

  await test('S27 账本损坏 → 编排服务构造抛 LEDGER_CORRUPT（fail-closed，原文件字节不变，不静默清空）', async () => {
    const c = makeSvc(tmpRoot, 's27', { fakeClock: true });
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    c.svc.dispose();
    fs.writeFileSync(c.ledgerPath, '{not valid json', 'utf8');
    const before = fs.readFileSync(c.ledgerPath);
    assert.throws(
      () => createOrchestratorService({ ledgerPath: c.ledgerPath, deps: c.deps }),
      (e) => e && e.code === 'LEDGER_CORRUPT',
      '损坏账本必须 fail-closed'
    );
    assert(fs.readFileSync(c.ledgerPath).equals(before), '损坏账本不得被覆盖/清空');
    void r;
  });

  // =====================================================================
  suite('G 读路径回归与状态投影');
  // =====================================================================

  await test('S28 读路径回归：runReadTool(hf-search detail) 仍 verified；写操作与读操作共用账本且互不干扰', async () => {
    const c = makeSvc(tmpRoot, 's28', { fakeClock: true });
    const r = await c.svc.runReadTool({ tool: 'hf-search', args: { action: 'detail', repoId: 'MockLab/Qwen4-Visual-GGUF' } });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.status, OP_STATUS.VERIFIED);
    assert.strictEqual(c.calls.detail.length, 1);
    const w = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    const d = await c.svc.decideApproval({ approvalId: w.approvalId, decision: 'approved' });
    assert.strictEqual(d.operationStatus, OP_STATUS.VERIFIED);
    const ops = ledgerOps(c.ledgerPath);
    assert.strictEqual(ops.length, 2);
    const byStatus = c.svc.getStatus().operations.byStatus;
    assert.strictEqual(byStatus[OP_STATUS.VERIFIED], 2);
    c.svc.dispose();
  });

  await test('S29 getOperationState 安全投影：只含摘要字段，不含 args / argsDigest / result 原文 / 审批原文', async () => {
    const c = makeSvc(tmpRoot, 's29', { fakeClock: true });
    const r = c.svc.planWriteTool({ tool: 'hf-download', args: BASE_ARGS });
    const st0 = c.svc.getOperationState(r.operationId);
    assert.strictEqual(st0.ok, true);
    assert.strictEqual(st0.status, OP_STATUS.AWAITING_APPROVAL);
    assert.strictEqual(st0.approvalStatus, 'pending');
    assert.strictEqual(st0.approvalId, r.approvalId);
    assert.strictEqual(st0.expiresAt, r.expiresAt);
    assert.strictEqual(st0.ttlMs, DEFAULT_APPROVAL_TTL_MS);
    assert.strictEqual(st0.attempts, 0);
    assert.strictEqual(st0.resultSummary, null);
    const d = await c.svc.decideApproval({ approvalId: r.approvalId, decision: 'approved' });
    const st1 = c.svc.getOperationState(r.operationId);
    assert.strictEqual(st1.status, OP_STATUS.VERIFIED);
    assert.strictEqual(st1.approvalStatus, 'approved');
    assert.strictEqual(st1.expiresAt, null, '已决审批不再展示倒计时');
    assert.deepStrictEqual(st1.resultSummary, { taskId: d.result.taskId, repoId: BASE_ARGS.repoId, status: 'running', fileCount: 1 });
    const raw = JSON.stringify(st1);
    assert.strictEqual(raw.includes('Qwen4-Visual-Q4_K_M.gguf'), false, '投影不应泄漏文件路径/args 原文');
    assert.strictEqual(raw.includes('argsDigest'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(st1, 'args'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(st1, 'result'), false);
    assert.strictEqual(c.svc.getOperationState('op_missing').ok, false);
    assert.strictEqual(c.svc.getOperationState('op_missing').code, 'OPERATION_NOT_FOUND');
    c.svc.dispose();
  });

  await test('S30 buildWriteToolDefs 可独立构造：返回 hf-download 定义（含 describe/verify/reconcile/invoke）', async () => {
    const { buildWriteToolDefs, validateHfDownloadArgs } = require('../src/main/orchestrator-service.js');
    const b = makeDeps(tmpRoot);
    const defs = buildWriteToolDefs(b.deps);
    assert.strictEqual(Array.isArray(defs), true);
    assert.strictEqual(defs.length, 1);
    const d = defs[0];
    assert.strictEqual(d.name, 'hf-download');
    for (const fn of ['describe', 'invoke', 'verify', 'reconcile']) assert.strictEqual(typeof d[fn], 'function', `缺少 ${fn}`);
    assert.strictEqual(typeof validateHfDownloadArgs, 'function');
    const preview = d.describe(BASE_ARGS);
    assert.strictEqual(preview.title, '开始下载模型文件');
    assert.strictEqual(preview.toolLabel, '模型下载');
    assert.strictEqual(preview.danger, false);
    assert.strictEqual(preview.approveLabel, '批准并下载');
    assert(preview.rows.some((x) => x.label === '仓库' && x.value === BASE_ARGS.repoId));
    assert(preview.rows.some((x) => x.label === '保存到'));
  });

  // =====================================================================
  // 汇总
  // =====================================================================
  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.filter((r) => r.status === 'failed').length;
  console.log(`\n=== 单元测试：${passed} 通过 / ${failed} 失败 / 共 ${results.length} ===`);
  if (OUT_FILE) {
    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    fs.writeFileSync(
      OUT_FILE,
      JSON.stringify({ kind: 'orchestrator-writes-unit', generatedAt: new Date().toISOString(), node: process.version, tmpRoot, total: results.length, passed, failed, results }, null, 2),
      'utf8'
    );
    console.log(`written: ${OUT_FILE}`);
  }
  process.exitCode = failed ? 1 : 0;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});