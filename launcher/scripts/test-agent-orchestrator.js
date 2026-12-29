'use strict';

/**
 * Agent 工具编排运行时 + 浏览器自动化流程 · 可复核测试
 *
 * 运行：
 *   node scripts/test-agent-orchestrator.js [--out=../qa-results/v4.7.0/agent-orchestrator/results.json]
 *
 * 两部分：
 *   A. 纯 Node：Orchestrator 状态机 / 审批白名单 / 崩溃窗口 / 新进程恢复 / 对账 / 重复副作用计数（fake 工具 + 真实账本文件）
 *   B. 真实浏览器：headless Chrome（CDP）+ 本地 fixture HTTP 服务，验证旧句柄真实失效、语义重定位、
 *      同名歧义接管、观测失败非空集、tab 切换策略、焦点失效、以及「浏览器提交订单」的审批/超时/对账端到端流程。
 *
 * 所有临时数据写在系统临时目录，测试结束清理；不触碰 launcher 真实配置或用户数据。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const {
  Orchestrator,
  OrchestratorError,
  ToolError,
  OP_STATUS,
  ATTEMPT_STATUS,
  validateSchema,
  digestOf
} = require('../src/shared/agent-orchestrator.js');
const {
  launchChrome,
  findChromeExecutable,
  BrowserAutomation,
  matchSemantic
} = require('../src/shared/browser-automation.js');

const argOut = process.argv.find((a) => a.startsWith('--out='));
const OUT_FILE = argOut ? path.resolve(argOut.slice('--out='.length)) : null;

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-orch-test-'));
const results = [];
let passed = 0;
let failed = 0;

async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    passed += 1;
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log(`  ok  ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    failed += 1;
    const text = (err && err.stack) || String(err);
    results.push({ name, ok: false, ms: Date.now() - t0, error: text });
    console.error(`FAIL  ${name}\n      ${text.split('\n').slice(0, 5).join('\n      ')}`);
  }
}

function section(title) {
  console.log(`\n== ${title} ==`);
}

function makeLedger(name) {
  return path.join(tmpRoot, `${name}.json`);
}

async function readLedger(ledgerPath) {
  return JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
}

/**
 * 可注入故障的「订单提交」工具（模拟一个支持幂等键的服务端）：
 *   mode = ok | throw-before | throw-before-noretry | throw-after-commit | unknown-error
 *          | hang-before-commit | hang-after-commit | crash-after-commit
 *   idempotencyKey = ctx.operationId → 服务端按 key 去重，commits 只在首次出现时 +1
 */
function makeCommitTool(opts = {}) {
  const state = { invokes: 0, commits: 0, objects: new Map(), mode: opts.mode || 'ok', attemptLog: [] };
  const tool = {
    name: opts.name || 'submit_order',
    risk: 'write',
    approval: 'required',
    maxAttempts: opts.maxAttempts || 2,
    timeoutMs: opts.timeoutMs === undefined ? 500 : opts.timeoutMs,
    inputSchema: {
      type: 'object',
      required: ['orderId'],
      additionalProperties: false,
      properties: {
        orderId: { type: 'string', minLength: 1 },
        note: { type: 'string' }
      }
    },
    idempotency: { supported: true, mechanism: 'operationId as server idempotency key' },
    async invoke(args, ctx) {
      state.invokes += 1;
      state.attemptLog.push({ attemptId: ctx.attemptId, idempotencyKey: ctx.idempotencyKey, n: ctx.attempt, mode: state.mode });
      const mode = state.mode;
      if (mode === 'throw-before') {
        throw new ToolError({ code: 'rejected-before-send', message: '请求尚未发出即被前置校验拒绝', sent: false, retryable: true });
      }
      if (mode === 'throw-before-noretry') {
        throw new ToolError({ code: 'validation', message: '确定未发送且不可重试', sent: false, retryable: false });
      }
      if (mode === 'hang-before-commit') {
        return await new Promise((_, reject) => {
          ctx.signal.addEventListener('abort', () => reject(new ToolError({ code: 'timeout', message: '请求已发出但超时', sent: true })), { once: true });
        });
      }
      // —— 业务提交（按幂等键去重）——
      if (!state.objects.has(ctx.idempotencyKey)) {
        state.commits += 1;
        state.objects.set(ctx.idempotencyKey, { orderId: args.orderId, note: args.note || '' });
      }
      if (mode === 'throw-after-commit') {
        throw new ToolError({ code: 'timeout', message: '业务已提交但响应丢失', sent: true });
      }
      if (mode === 'unknown-error') {
        throw new Error('ECONNRESET');
      }
      if (mode === 'hang-after-commit') {
        return await new Promise((_, reject) => {
          ctx.signal.addEventListener('abort', () => reject(new ToolError({ code: 'timeout', message: '业务已提交但响应超时', sent: true })), { once: true });
        });
      }
      if (mode === 'crash-after-commit') {
        // 永不返回：模拟进程在「已派发、已提交、响应未回」窗口被杀死
        return await new Promise(() => {});
      }
      return { orderRef: `ord:${args.orderId}` };
    },
    verify(result) {
      if (opts.verifyFails) return { ok: false, error: { message: '业务校验未通过' } };
      if (opts.verifyHangOnce && !state._verifyHangConsumed) {
        state._verifyHangConsumed = true;
        return new Promise(() => {});
      }
      return { ok: true, evidence: { orderRef: result && result.orderRef } };
    },
    reconcile(args, ctx) {
      const obj = state.objects.get(ctx.operationId);
      return { status: obj ? 'committed' : 'not_committed', evidence: { object: obj || null } };
    }
  };
  return { tool, state };
}

async function waitForLedger(ledgerPath, predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await readLedger(ledgerPath);
      if (predicate(last)) return last;
    } catch {
      /* 文件可能正在原子替换 */
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`等待账本条件超时，最后状态：${JSON.stringify(last && Object.values(last.operations || {}).map((o) => ({ id: o.operationId, status: o.status })))}`);
}

// ======================================================================
// 本地 fixture HTTP 服务（浏览器测试用）
// ======================================================================

function makeFormHtml({ title, extraInForm = '' }) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>
<body>
  <h1>订单</h1>
  <div id="app">
    <form data-business-container="order" id="order-form">
      ${extraInForm}
      <input name="item" aria-label="商品名称" value="机械键盘">
      <button id="submit-order" data-testid="submit-order" type="button">提交订单</button>
      <button id="rerender" type="button">重新渲染</button>
      <div id="status" data-testid="order-status">待提交</div>
    </form>
  </div>
  <script>
    window.__submitCount = 0;
    window.__rerender = function () {
      var app = document.getElementById('app');
      app.innerHTML = app.innerHTML;
    };
    document.getElementById('app').addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.id) return;
      if (t.id === 'rerender') { window.__rerender(); return; }
      if (t.id === 'submit-order') {
        window.__submitCount += 1;
        var input = document.querySelector('input[name="item"]');
        var item = input ? input.value : '';
        var opId = window.__opId || ('ui-' + window.__submitCount);
        fetch('/api/order', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ opId: opId, item: item }) })
          .then(function (r) { return r.json(); })
          .then(function () { var s = document.getElementById('status'); if (s) s.textContent = '已提交'; })
          .catch(function () { var s = document.getElementById('status'); if (s) s.textContent = '提交失败'; });
      }
    });
  </script>
</body></html>`;
}

const AMBIGUOUS_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>列表</title></head>
<body>
  <h1>列表</h1>
  <ul id="list">
    <li data-business-container>记录<button type="button">删除</button></li>
    <li data-business-container>记录<button type="button">删除</button></li>
  </ul>
  <script>
    window.__deleteClicks = 0;
    window.__rerender = function () { var l = document.getElementById('list'); l.innerHTML = l.innerHTML; };
    document.getElementById('list').addEventListener('click', function (e) {
      if (e.target && e.target.tagName === 'BUTTON') window.__deleteClicks += 1;
    });
  </script>
</body></html>`;

async function startFixtureServer() {
  const state = { posts: 0, orders: new Map(), slow: false, slowDelayMs: 1500 };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const sendHtml = (html) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    };
    if (u.pathname === '/form') return sendHtml(makeFormHtml({ title: '订单表单' }));
    if (u.pathname === '/form-v2') return sendHtml(makeFormHtml({ title: '订单表单 V2' }));
    if (u.pathname === '/form-v3') return sendHtml(makeFormHtml({ title: '订单表单 V3', extraInForm: '<p>VIP 通道</p>' }));
    if (u.pathname === '/ambiguous') return sendHtml(AMBIGUOUS_HTML);
    if (u.pathname === '/api/order' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let data = {};
        try { data = JSON.parse(body || '{}'); } catch { data = {}; }
        state.posts += 1;
        if (data.opId && !state.orders.has(data.opId)) {
          state.orders.set(data.opId, { opId: data.opId, item: data.item || '', at: Date.now() });
        }
        const reply = () => {
          if (res.writableEnded) return;
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, opId: data.opId || null }));
        };
        if (state.slow) setTimeout(reply, state.slowDelayMs);
        else setTimeout(reply, 10);
      });
      return;
    }
    if (u.pathname === '/api/order' && req.method === 'GET') {
      const opId = u.searchParams.get('opId');
      const found = state.orders.get(opId);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ found: !!found, order: found || null, posts: state.posts }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}`, state };
}

// ======================================================================
// 主流程
// ======================================================================

async function runOrchestratorTests() {
  section('A1. 参数校验 / 审批门禁 / 白名单 / 终态');

  await test('plan 参数校验失败不落账本、不调用工具', async () => {
    const { tool, state } = makeCommitTool();
    const ledger = makeLedger('validate');
    const orch = new Orchestrator({ ledgerPath: ledger, tools: [tool] });
    assert.throws(() => orch.plan({ tool: 'submit_order', args: { orderId: '' } }), (e) => e instanceof OrchestratorError && e.code === 'VALIDATION');
    assert.throws(() => orch.plan({ tool: 'submit_order', args: { orderId: 'A', extra: 1 } }), (e) => e.code === 'VALIDATION');
    assert.throws(() => orch.plan({ tool: 'not_exist', args: {} }), (e) => e.code === 'UNKNOWN_TOOL');
    assert.equal(orch.listOperations().length, 0);
    assert.equal(state.invokes, 0);
    assert.equal(fs.existsSync(ledger), false);
    const schemaCheck = validateSchema({ type: 'object', required: ['n'], properties: { n: { type: 'integer', minimum: 1 } } }, { n: 0 });
    assert.equal(schemaCheck.ok, false);
  });

  await test('写操作未审批不得执行：execute 抛 NOT_AUTHORIZED、工具 0 次调用', async () => {
    const { tool, state } = makeCommitTool();
    const orch = new Orchestrator({ ledgerPath: makeLedger('approval-gate'), tools: [tool] });
    const op = orch.plan({ tool: 'submit_order', args: { orderId: 'A1' } });
    assert.equal(op.status, OP_STATUS.AWAITING_APPROVAL);
    await assert.rejects(() => orch.execute(op.operationId), (e) => e.code === 'NOT_AUTHORIZED');
    assert.equal(state.invokes, 0);
    // 只读工具无需审批可直接执行
    const readTool = { name: 'read_order', risk: 'read', async invoke(args) { return { ok: true, args }; } };
    const orch2 = new Orchestrator({ ledgerPath: makeLedger('approval-gate-read'), tools: [readTool] });
    const rop = orch2.plan({ tool: 'read_order', args: { id: 'x' } });
    assert.equal(rop.status, OP_STATUS.PLANNED);
    const rres = await orch2.execute(rop.operationId);
    assert.equal(rres.status, OP_STATUS.VERIFIED);
  });

  await test('审批决定白名单：pending / 空 / 拼写错误 / 大小写不符一律未授权，不执行工具', async () => {
    const badValues = ['pending', '', 'approved ', 'Approved', 'approve', 'reject', 'yes', 'true', null, undefined, 1];
    let invokes = 0;
    const { tool } = makeCommitTool();
    const countingTool = { ...tool, invoke: async (...a) => { invokes += 1; return tool.invoke(...a); } };
    const orch = new Orchestrator({ ledgerPath: makeLedger('approval-whitelist'), tools: [countingTool] });
    for (const bad of badValues) {
      const op = orch.plan({ tool: 'submit_order', args: { orderId: `B-${String(bad)}` } });
      const apr = orch.requestApproval(op.operationId);
      const r = orch.decideApproval(apr.approvalId, bad);
      assert.equal(r.ok, false, `非法决定 ${JSON.stringify(bad)} 不应成功`);
      assert.ok(['invalid-decision', 'already-settled'].includes(r.reason));
      const rec = orch.getOperation(op.operationId);
      assert.equal(rec.status, OP_STATUS.AWAITING_APPROVAL, `非法决定 ${JSON.stringify(bad)} 后仍应等待审批`);
      await assert.rejects(() => orch.execute(op.operationId), (e) => e.code === 'NOT_AUTHORIZED');
    }
    assert.equal(invokes, 0);
  });

  await test('拒绝是终态：重复 decide / 再次 execute 均不复活、不执行', async () => {
    const { tool, state } = makeCommitTool();
    const orch = new Orchestrator({ ledgerPath: makeLedger('reject-terminal'), tools: [tool] });
    const op = orch.plan({ tool: 'submit_order', args: { orderId: 'C1' } });
    const apr = orch.requestApproval(op.operationId);
    const r1 = orch.decideApproval(apr.approvalId, 'rejected');
    assert.equal(r1.ok, true);
    assert.equal(r1.status, 'rejected');
    assert.equal(orch.getOperation(op.operationId).status, OP_STATUS.REJECTED);
    const r2 = orch.decideApproval(apr.approvalId, 'approved');
    assert.equal(r2.ok, false);
    assert.equal(r2.reason, 'already-settled');
    assert.equal(orch.getOperation(op.operationId).status, OP_STATUS.REJECTED);
    await assert.rejects(() => orch.execute(op.operationId), (e) => e.code === 'ILLEGAL_STATE');
    assert.equal(state.invokes, 0);
    // 重启后从账本读到仍是 rejected 终态
    const orch2 = new Orchestrator({ ledgerPath: orch.ledgerPath, tools: [tool] });
    assert.equal(orch2.getOperation(op.operationId).status, OP_STATUS.REJECTED);
    const rec = orch2.recover();
    assert.equal(rec.actions.some((a) => a.operationId === op.operationId), false);
  });

  await test('审批绑定参数摘要：账本参数被替换（模拟跨轮次/参数变更）后旧批准失效', async () => {
    const { tool, state } = makeCommitTool();
    const ledger = makeLedger('approval-binding');
    const orch = new Orchestrator({ ledgerPath: ledger, tools: [tool] });
    const op = orch.plan({ tool: 'submit_order', args: { orderId: 'D-original' } });
    const apr = orch.requestApproval(op.operationId);
    // 模拟：操作进入新一轮 / 参数被替换（账本 args / argsDigest 变化），旧 approval 仍指向旧摘要
    const raw = await readLedger(ledger);
    raw.operations[op.operationId].args.orderId = 'D-tampered';
    raw.operations[op.operationId].argsDigest = digestOf({ orderId: 'D-tampered' });
    fs.writeFileSync(ledger, JSON.stringify(raw, null, 2));
    const orch2 = new Orchestrator({ ledgerPath: ledger, tools: [tool] });
    const r = orch2.decideApproval(apr.approvalId, 'approved');
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'approval-stale-binding');
    assert.equal(orch2.getOperation(op.operationId).status, OP_STATUS.AWAITING_APPROVAL);
    await assert.rejects(() => orch2.execute(op.operationId), (e) => e.code === 'NOT_AUTHORIZED');
    assert.equal(state.invokes, 0);
  });

  await test('审批过期后不可执行', async () => {
    const { tool, state } = makeCommitTool();
    const orch = new Orchestrator({ ledgerPath: makeLedger('approval-expire'), tools: [tool] });
    const op = orch.plan({ tool: 'submit_order', args: { orderId: 'E1' } });
    const apr = orch.requestApproval(op.operationId);
    const exp = orch.expireApproval(apr.approvalId);
    assert.equal(exp.ok, true);
    const r = orch.decideApproval(apr.approvalId, 'approved');
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'already-settled');
    await assert.rejects(() => orch.execute(op.operationId), (e) => e.code === 'NOT_AUTHORIZED');
    assert.equal(state.invokes, 0);
  });

  section('A2. 正常路径 / 确定失败 / 模糊失败 / 对账');

  await test('正常路径：plan → 审批 → execute → verified；1 次调用、1 次提交；attempt 完整经历 dispatched → observed → verified', async () => {
    const events = [];
    const { tool, state } = makeCommitTool();
    const orch = new Orchestrator({ ledgerPath: makeLedger('happy'), tools: [tool], eventSink: (e) => events.push(e) });
    const op = orch.plan({ tool: 'submit_order', args: { orderId: 'F1' } });
    const apr = orch.requestApproval(op.operationId);
    assert.equal(orch.decideApproval(apr.approvalId, 'approved').ok, true);
    const res = await orch.execute(op.operationId);
    assert.equal(res.status, OP_STATUS.VERIFIED);
    const rec = orch.getOperation(op.operationId);
    assert.equal(rec.attempts.length, 1);
    assert.equal(rec.attempts[0].status, ATTEMPT_STATUS.VERIFIED);
    assert.equal(rec.attempts[0].idempotencyKey, op.operationId);
    assert.equal(rec.observation.source, 'verify');
    assert.equal(state.invokes, 1);
    assert.equal(state.commits, 1);
    assert.equal(state.objects.size, 1);
    const types = events.map((e) => e.type);
    const iDispatch = types.indexOf('attempt.dispatched');
    const iObserved = types.indexOf('attempt.observed');
    const iVerified = types.indexOf('operation.verified');
    assert.ok(iDispatch >= 0 && iObserved > iDispatch && iVerified > iObserved, '事件顺序应为 dispatched → observed → verified');
    // 事件不含参数原文
    for (const e of events) assert.equal(JSON.stringify(e).includes('F1'), false);
  });

  await test('同一工具两次调用身份独立：两个 operationId / attemptId / approvalId 互不串扰', async () => {
    const { tool } = makeCommitTool();
    const orch = new Orchestrator({ ledgerPath: makeLedger('multi-instance'), tools: [tool] });
    const op1 = orch.plan({ tool: 'submit_order', args: { orderId: 'G1' } });
    const op2 = orch.plan({ tool: 'submit_order', args: { orderId: 'G1' } });
    assert.notEqual(op1.operationId, op2.operationId);
    const a1 = orch.requestApproval(op1.operationId);
    const a2 = orch.requestApproval(op2.operationId);
    assert.notEqual(a1.approvalId, a2.approvalId);
    orch.decideApproval(a2.approvalId, 'approved');
    assert.equal(orch.getOperation(op1.operationId).status, OP_STATUS.AWAITING_APPROVAL);
    await assert.rejects(() => orch.execute(op1.operationId), (e) => e.code === 'NOT_AUTHORIZED');
    orch.decideApproval(a1.approvalId, 'approved');
    const r1 = await orch.execute(op1.operationId);
    const r2 = await orch.execute(op2.operationId);
    assert.equal(r1.status, OP_STATUS.VERIFIED);
    assert.equal(r2.status, OP_STATUS.VERIFIED);
    assert.notEqual(r1.operation.attempts[0].attemptId, r2.operation.attempts[0].attemptId);
  });

  await test('明确未提交（sent:false, retryable）→ 回 planned → 新 attempt 重试成功；两次 attempt 各自完整经历 dispatched → observed', async () => {
    const events = [];
    const { tool, state } = makeCommitTool({ mode: 'throw-before', maxAttempts: 2 });
    const orch = new Orchestrator({ ledgerPath: makeLedger('retry-before-send'), tools: [tool], eventSink: (e) => events.push(e) });
    const op = orch.plan({ tool: 'submit_order', args: { orderId: 'H1' } });
    const apr = orch.requestApproval(op.operationId);
    orch.decideApproval(apr.approvalId, 'approved');
    const r1 = await orch.execute(op.operationId);
    assert.equal(r1.status, OP_STATUS.PLANNED);
    let rec = orch.getOperation(op.operationId);
    assert.equal(rec.attempts.length, 1);
    assert.equal(rec.attempts[0].status, ATTEMPT_STATUS.FAILED);
    assert.equal(state.invokes, 1);
    assert.equal(state.commits, 0);
    state.mode = 'ok';
    const r2 = await orch.execute(op.operationId);
    assert.equal(r2.status, OP_STATUS.VERIFIED);
    rec = orch.getOperation(op.operationId);
    assert.equal(rec.attempts.length, 2);
    assert.notEqual(rec.attempts[0].attemptId, rec.attempts[1].attemptId);
    assert.equal(rec.attempts[1].idempotencyKey, op.operationId);
    assert.equal(rec.attempts[1].status, ATTEMPT_STATUS.VERIFIED);
    assert.equal(state.invokes, 2);
    assert.equal(state.commits, 1);
    assert.equal(state.objects.size, 1);
    const dispatched = events.filter((e) => e.type === 'attempt.dispatched');
    assert.equal(dispatched.length, 2, '两次 attempt 都必须有 dispatched 落盘事件');
  });

  await test('明确未提交但不可重试 → failed 终态；次数用尽也不得再执行', async () => {
    const { tool, state } = makeCommitTool({ mode: 'throw-before-noretry', maxAttempts: 3 });
    const orch = new Orchestrator({ ledgerPath: makeLedger('fail-terminal'), tools: [tool] });
    const op = orch.plan({ tool: 'submit_order', args: { orderId: 'I1' } });
    const apr = orch.requestApproval(op.operationId);
    orch.decideApproval(apr.approvalId, 'approved');
    const r = await orch.execute(op.operationId);
    assert.equal(r.status, OP_STATUS.FAILED);
    await assert.rejects(() => orch.execute(op.operationId), (e) => e.code === 'ILLEGAL_STATE');
    assert.equal(state.invokes, 1);

    // retryable=true 但 maxAttempts=1 → 第 1 次失败即 failed
    const t2 = makeCommitTool({ mode: 'throw-before', maxAttempts: 1 });
    const orch2 = new Orchestrator({ ledgerPath: makeLedger('fail-exhausted'), tools: [t2.tool] });
    const op2 = orch2.plan({ tool: 'submit_order', args: { orderId: 'I2' } });
    const ap2 = orch2.requestApproval(op2.operationId);
    orch2.decideApproval(ap2.approvalId, 'approved');
    const r2 = await orch2.execute(op2.operationId);
    assert.equal(r2.status, OP_STATUS.FAILED);
    await assert.rejects(() => orch2.execute(op2.operationId), (e) => e.code === 'ILLEGAL_STATE');
    assert.equal(t2.state.invokes, 1);
  });

  await test('提交后响应丢失（ToolError.sent:true）→ ambiguous，不自动重发；resume 对账 committed → verified，业务提交仍 1 次', async () => {
    const { tool, state } = makeCommitTool({ mode: 'throw-after-commit' });
    const orch = new Orchestrator({ ledgerPath: makeLedger('ambiguous-committed'), tools: [tool] });
    const op = orch.plan({ tool: 'submit_order', args: { orderId: 'J1' } });
    const apr = orch.requestApproval(op.operationId);
    orch.decideApproval(apr.approvalId, 'approved');
    const r = await orch.execute(op.operationId);
    assert.equal(r.status, OP_STATUS.AMBIGUOUS);
    assert.equal(r.attempt.status, ATTEMPT_STATUS.AMBIGUOUS);
    assert.equal(state.invokes, 1);
    assert.equal(state.commits, 1);
    assert.equal(orch.getOperation(op.operationId).status, OP_STATUS.AMBIGUOUS);
    await assert.rejects(() => orch.execute(op.operationId), (e) => e.code === 'ILLEGAL_STATE');
    const resumed = await orch.resume(op.operationId);
    assert.equal(resumed.status, OP_STATUS.VERIFIED);
    const rec = orch.getOperation(op.operationId);
    assert.equal(rec.observation.source, 'reconcile');
    assert.equal(rec.reconciliation.status, 'committed');
    assert.equal(rec.attempts.length, 1);
    assert.equal(state.invokes, 1, '对账后不得再次调用工具');
    assert.equal(state.commits, 1);
    assert.equal(state.objects.size, 1);
    // 终态再次 resume 幂等
    const again = await orch.resume(op.operationId);
    assert.equal(again.status, OP_STATUS.VERIFIED);
    assert.equal(state.invokes, 1);
  });

  await test('普通未知异常（非 ToolError）→ 按「可能已提交」进 ambiguous，不归入安全未提交', async () => {
    const { tool, state } = makeCommitTool({ mode: 'unknown-error' });
    const orch = new Orchestrator({ ledgerPath: makeLedger('ambiguous-unknown'), tools: [tool] });
    const op = orch.plan({ tool: 'submit_order', args: { orderId: 'K1' } });
    const apr = orch.requestApproval(op.operationId);
    orch.decideApproval(apr.approvalId, 'approved');
    const r = await orch.execute(op.operationId);
    assert.equal(r.status, OP_STATUS.AMBIGUOUS);
    assert.equal(state.invokes, 1);
    assert.equal(state.commits, 1);
    const resumed = await orch.resume(op.operationId);
    assert.equal(resumed.status, OP_STATUS.VERIFIED);
    assert.equal(state.invokes, 1);
  });

  await test('真实超时（挂起）→ ambiguous；对账 not_committed 才允许同身份新 attempt 重试；业务提交最终 1 次', async () => {
    const { tool, state } = makeCommitTool({ mode: 'hang-before-commit', timeoutMs: 150, maxAttempts: 2 });
    const orch = new Orchestrator({ ledgerPath: makeLedger('timeout-then-reconcile'), tools: [tool] });
    const op = orch.plan({ tool: 'submit_order', args: { orderId: 'L1' } });
    const apr = orch.requestApproval(op.operationId);
    orch.decideApproval(apr.approvalId, 'approved');
    const r = await orch.execute(op.operationId);
    assert.equal(r.status, OP_STATUS.AMBIGUOUS);
    assert.equal(r.attempt.error.code, 'timeout');
    assert.equal(state.invokes, 1);
    assert.equal(state.commits, 0);
    const rec1 = await orch.resume(op.operationId);
    assert.equal(rec1.status, OP_STATUS.PLANNED);
    assert.equal(rec1.reconciliation.status, 'not_committed');
    assert.equal(state.invokes, 1, '对账 not_committed 后不应自动派发，需显式 execute/resume');
    state.mode = 'ok';
    const rec2 = await orch.resume(op.operationId);
    assert.equal(rec2.status, OP_STATUS.VERIFIED);
    const rec = orch.getOperation(op.operationId);
    assert.equal(rec.attempts.length, 2);
    assert.equal(rec.attempts[0].idempotencyKey, op.operationId);
    assert.equal(rec.attempts[1].idempotencyKey, op.operationId);
    assert.notEqual(rec.attempts[0].attemptId, rec.attempts[1].attemptId);
    assert.equal(state.invokes, 2);
    assert.equal(state.commits, 1);
    assert.equal(state.objects.size, 1);
  });

  await test('对账返回 unknown → 保持 ambiguous，停止写操作；escalate 才转 handoff', async () => {
    const { tool, state } = makeCommitTool({ mode: 'throw-after-commit' });
    const unknownReconcileTool = { ...tool, reconcile: () => ({ status: 'unknown', evidence: { reason: '查询服务暂不可用' } }) };
    const orch = new Orchestrator({ ledgerPath: makeLedger('reconcile-unknown'), tools: [unknownReconcileTool] });
    const op = orch.plan({ tool: 'submit_order', args: { orderId: 'M1' } });
    const apr = orch.requestApproval(op.operationId);
    orch.decideApproval(apr.approvalId, 'approved');
    await orch.execute(op.operationId);
    const r = await orch.resume(op.operationId);
    assert.equal(r.status, OP_STATUS.AMBIGUOUS);
    assert.equal(r.reconciliation.status, 'unknown');
    assert.equal(state.invokes, 1);
    await assert.rejects(() => orch.execute(op.operationId), (e) => e.code === 'ILLEGAL_STATE');
    const esc = orch.escalate(op.operationId, '对账不可用，人工接管');
    assert.equal(esc.ok, true);
    assert.equal(orch.getOperation(op.operationId).status, OP_STATUS.HANDOFF);
    assert.equal(state.invokes, 1);
  });

  await test('工具没有对账能力时 ambiguous 保持不动（不猜、不重发）', async () => {
    const { tool, state } = makeCommitTool({ mode: 'throw-after-commit' });
    const noReconcileTool = { ...tool };
    delete noReconcileTool.reconcile;
    const orch = new Orchestrator({ ledgerPath: makeLedger('no-reconcile'), tools: [noReconcileTool] });
    const op = orch.plan({ tool: 'submit_order', args: { orderId: 'N1' } });
    const apr = orch.requestApproval(op.operationId);
    orch.decideApproval(apr.approvalId, 'approved');
    await orch.execute(op.operationId);
    const r = await orch.resume(op.operationId);
    assert.equal(r.status, OP_STATUS.AMBIGUOUS);
    assert.equal(r.reason, 'no-reconcile-capability');
    assert.equal(state.invokes, 1);
  });

  await test('verify 未通过 → handoff（动作不重放）；verify 正常才 verified', async () => {
    const { tool, state } = makeCommitTool({ verifyFails: true });
    const orch = new Orchestrator({ ledgerPath: makeLedger('verify-fail'), tools: [tool] });
    const op = orch.plan({ tool: 'submit_order', args: { orderId: 'O1' } });
    const apr = orch.requestApproval(op.operationId);
    orch.decideApproval(apr.approvalId, 'approved');
    const r = await orch.execute(op.operationId);
    assert.equal(r.status, OP_STATUS.HANDOFF);
    const rec = orch.getOperation(op.operationId);
    assert.equal(rec.attempts[0].status, ATTEMPT_STATUS.OBSERVED);
    assert.equal(state.invokes, 1);
    await assert.rejects(() => orch.execute(op.operationId), (e) => e.code === 'ILLEGAL_STATE');
  });

  section('A3. 崩溃窗口 / 新进程恢复 / 重复派发防护 / 账本完整性');

  await test('崩溃在 dispatched（已派发、已提交、响应未回）：落盘为 dispatched；新实例 recover 强制转 ambiguous 且不重发；对账后 verified', async () => {
    const { tool, state } = makeCommitTool({ mode: 'crash-after-commit', timeoutMs: 0, maxAttempts: 1 });
    const ledger = makeLedger('crash-in-flight');
    const orch1 = new Orchestrator({ ledgerPath: ledger, tools: [tool] });
    const op = orch1.plan({ tool: 'submit_order', args: { orderId: 'P1' } });
    const apr = orch1.requestApproval(op.operationId);
    orch1.decideApproval(apr.approvalId, 'approved');
    // 不 await：execute 会在落盘 dispatched、调用 invoke（提交后永不返回）后一直挂起
    orch1.execute(op.operationId).catch(() => {});
    const onDisk = await waitForLedger(ledger, (l) => l.operations[op.operationId].status === OP_STATUS.DISPATCHED);
    assert.equal(onDisk.operations[op.operationId].attempts[0].status, ATTEMPT_STATUS.DISPATCHED);
    assert.equal(state.invokes, 1);
    assert.equal(state.commits, 1);

    // 新进程：新 Orchestrator 实例读取同一账本
    const orch2 = new Orchestrator({ ledgerPath: ledger, tools: [tool] });
    const recovery = orch2.recover();
    const action = recovery.actions.find((a) => a.operationId === op.operationId);
    assert.deepEqual({ action: action.action, from: action.from, to: action.to }, { action: 'reconcile', from: OP_STATUS.DISPATCHED, to: OP_STATUS.AMBIGUOUS });
    const afterRecover = orch2.getOperation(op.operationId);
    assert.equal(afterRecover.status, OP_STATUS.AMBIGUOUS);
    assert.equal(afterRecover.attempts[0].status, ATTEMPT_STATUS.AMBIGUOUS);
    assert.equal(state.invokes, 1, 'recover 不得重发请求');
    assert.equal(state.commits, 1);

    const resumed = await orch2.resume(op.operationId);
    assert.equal(resumed.status, OP_STATUS.VERIFIED);
    assert.equal(resumed.operation.observation.source, 'reconcile');
    assert.equal(state.invokes, 1, '对账 committed 后不得重发');
    assert.equal(state.commits, 1);
    assert.equal(state.objects.size, 1);
  });

  await test('崩溃在 dispatched（未提交）：recover → ambiguous → 对账 not_committed → 同操作身份新 attempt 重试成功', async () => {
    const { tool, state } = makeCommitTool({ mode: 'crash-before-commit-pending', timeoutMs: 0, maxAttempts: 2 });
    // 用 hang 且不提交的方式模拟：临时包装 invoke
    const origInvoke = tool.invoke;
    let first = true;
    tool.invoke = async (args, ctx) => {
      if (first) {
        first = false;
        state.invokes += 1;
        state.attemptLog.push({ attemptId: ctx.attemptId, idempotencyKey: ctx.idempotencyKey, n: ctx.attempt, mode: 'crash-before-commit' });
        return await new Promise(() => {}); // 永不返回、未提交
      }
      return origInvoke(args, ctx);
    };
    const ledger = makeLedger('crash-not-committed');
    const orch1 = new Orchestrator({ ledgerPath: ledger, tools: [tool] });
    const op = orch1.plan({ tool: 'submit_order', args: { orderId: 'Q1' } });
    const apr = orch1.requestApproval(op.operationId);
    orch1.decideApproval(apr.approvalId, 'approved');
    orch1.execute(op.operationId).catch(() => {});
    await waitForLedger(ledger, (l) => l.operations[op.operationId].status === OP_STATUS.DISPATCHED);
    assert.equal(state.invokes, 1);
    assert.equal(state.commits, 0);

    const orch2 = new Orchestrator({ ledgerPath: ledger, tools: [tool] });
    const recovery = orch2.recover();
    assert.equal(recovery.actions.find((a) => a.operationId === op.operationId).action, 'reconcile');
    const r1 = await orch2.resume(op.operationId);
    assert.equal(r1.status, OP_STATUS.PLANNED);
    assert.equal(r1.reconciliation.status, 'not_committed');
    assert.equal(state.invokes, 1);
    const r2 = await orch2.execute(op.operationId);
    assert.equal(r2.status, OP_STATUS.VERIFIED);
    const rec = orch2.getOperation(op.operationId);
    assert.equal(rec.attempts.length, 2);
    assert.equal(rec.attempts[0].idempotencyKey, op.operationId);
    assert.equal(rec.attempts[1].idempotencyKey, op.operationId);
    assert.notEqual(rec.attempts[0].attemptId, rec.attempts[1].attemptId);
    assert.equal(state.invokes, 2);
    assert.equal(state.commits, 1);
    assert.equal(state.objects.size, 1);
  });

  await test('响应与 observed 已落盘、verify 前崩溃：新实例 recover 给 resume-verify，不重放动作', async () => {
    const events = [];
    const { tool, state } = makeCommitTool({ verifyHangOnce: true });
    const ledger = makeLedger('crash-after-observed');
    const orch1 = new Orchestrator({ ledgerPath: ledger, tools: [tool], eventSink: (e) => events.push(e) });
    const op = orch1.plan({ tool: 'submit_order', args: { orderId: 'R1' } });
    const apr = orch1.requestApproval(op.operationId);
    orch1.decideApproval(apr.approvalId, 'approved');
    orch1.execute(op.operationId).catch(() => {});
    const onDisk = await waitForLedger(ledger, (l) => l.operations[op.operationId].status === OP_STATUS.OBSERVED);
    assert.equal(onDisk.operations[op.operationId].attempts[0].status, ATTEMPT_STATUS.OBSERVED);
    assert.equal(state.invokes, 1);
    assert.equal(state.commits, 1);

    const orch2 = new Orchestrator({ ledgerPath: ledger, tools: [tool] });
    const recovery = orch2.recover();
    const action = recovery.actions.find((a) => a.operationId === op.operationId);
    assert.equal(action.action, 'resume-verify');
    const resumed = await orch2.resume(op.operationId);
    assert.equal(resumed.status, OP_STATUS.VERIFIED);
    assert.equal(state.invokes, 1, 'resume-verify 不得重新调用工具');
    assert.equal(state.commits, 1);
  });

  await test('并发重复 execute 同一操作只派发 1 次；重复 plan 同一 operationId 被拒', async () => {
    const { tool, state } = makeCommitTool();
    const orch = new Orchestrator({ ledgerPath: makeLedger('concurrent-execute'), tools: [tool] });
    const op = orch.plan({ tool: 'submit_order', args: { orderId: 'S1' }, operationId: 'op-fixed-1' });
    assert.throws(() => orch.plan({ tool: 'submit_order', args: { orderId: 'S1' }, operationId: 'op-fixed-1' }), (e) => e.code === 'DUPLICATE_OPERATION');
    const apr = orch.requestApproval(op.operationId);
    orch.decideApproval(apr.approvalId, 'approved');
    const p1 = orch.execute(op.operationId);
    const p2 = orch.execute(op.operationId);
    await assert.rejects(p2, (e) => e.code === 'ILLEGAL_STATE');
    const r1 = await p1;
    assert.equal(r1.status, OP_STATUS.VERIFIED);
    assert.equal(state.invokes, 1);
    assert.equal(orch.getOperation(op.operationId).attempts.length, 1);
  });

  await test('账本损坏 fail-closed（不静默清空）；原子写后账本始终是合法 JSON', async () => {
    const bad = makeLedger('corrupt');
    fs.writeFileSync(bad, '{ not valid json', 'utf8');
    assert.throws(() => new Orchestrator({ ledgerPath: bad, tools: [] }), (e) => e instanceof OrchestratorError && e.code === 'LEDGER_CORRUPT');
    assert.equal(fs.readFileSync(bad, 'utf8'), '{ not valid json', '损坏账本不得被覆盖/清空');
    // 正常账本可被再次解析
    const { tool } = makeCommitTool();
    const ledger = makeLedger('atomic');
    const orch = new Orchestrator({ ledgerPath: ledger, tools: [tool] });
    const op = orch.plan({ tool: 'submit_order', args: { orderId: 'T1' } });
    orch.requestApproval(op.operationId);
    const raw = JSON.parse(fs.readFileSync(ledger, 'utf8'));
    assert.equal(raw.version, 1);
    assert.ok(raw.operations[op.operationId]);
    assert.equal(fs.readdirSync(tmpRoot).filter((f) => f.includes('.tmp-')).length, 0, '不应残留临时文件');
  });
}

async function runBrowserTests() {
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    console.error('\nSKIP 浏览器部分：未找到 Chrome/Edge（可设置 CHROME_PATH）');
    results.push({ name: 'browser-suite', ok: false, skipped: true, error: 'no chrome executable' });
    throw new Error('NO_CHROME');
  }
  const site = await startFixtureServer();
  let chrome = null;
  let auto = null;
  try {
    chrome = await launchChrome({ chromePath });
    auto = new BrowserAutomation(chrome.connection);
    await auto.init();

    const pageEval = async (expr) => {
      const r = await auto.conn.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, auto.active.sessionId);
      if (r.exceptionDetails) throw new Error(`pageEval exception: ${JSON.stringify(r.exceptionDetails).slice(0, 300)}`);
      return r.result && r.result.value;
    };
    const nodeByName = (snapshot, name) => snapshot.nodes.find((n) => n.name === name);
    const statusText = (snapshot) => {
      const n = snapshot.nodes.find((x) => x.testId === 'order-status');
      return n ? n.name : null;
    };

    section('B1. 语义快照 / 真实旧句柄失效 / 语义重定位 / 歧义接管 / 观测失败');

    await test('浏览器 · observe 返回语义快照与完整代数（session/target/context/document/snapshot）', async () => {
      const nav = await auto.navigate(`${site.base}/form`);
      assert.equal(nav.ok, true, nav.error || '');
      const obs = await auto.observe();
      assert.equal(obs.ok, true);
      const snap = obs.snapshot;
      assert.equal(snap.url, `${site.base}/form`);
      const btn = snap.nodes.find((n) => n.testId === 'submit-order');
      assert.ok(btn, '应采集到「提交订单」按钮');
      assert.equal(btn.name, '提交订单');
      assert.equal(btn.role, 'button');
      assert.equal(btn.ref.targetId, snap.targetId);
      assert.equal(btn.ref.sessionId, snap.sessionId);
      assert.equal(btn.ref.documentGeneration, snap.documentGeneration);
      assert.equal(btn.ref.snapshotGeneration, snap.snapshotGeneration);
      assert.equal(btn.ref.contextGeneration, snap.contextGeneration);
      assert.ok(btn.ref.semantic.containerText.includes('待提交'), `容器文本应包含表单状态：${btn.ref.semantic.containerText}`);
    });

    await test('浏览器 · 新鲜快照上的 ref 直接执行且不做重定位（区分「误判陈旧」）', async () => {
      await auto.navigate(`${site.base}/form`);
      const obs = await auto.observe();
      const btn = obs.snapshot.nodes.find((n) => n.testId === 'submit-order');
      assert.ok(btn);
      const postsBefore = site.state.posts;
      const res = await auto.act(btn, { type: 'click' });
      assert.equal(res.action.ok, true, JSON.stringify(res.action));
      assert.equal(res.action.relocated, null, '新鲜 ref 不应触发语义重定位');
      const waited = await auto.waitFor((s) => statusText(s) === '已提交', { timeoutMs: 3000 });
      assert.equal(waited.matched, true);
      assert.equal(site.state.posts, postsBefore + 1);
    });

    await test('浏览器 · 同文档重渲染令旧句柄真实失效（isConnected=false）→ 语义重定位唯一 → 点击新按钮生效', async () => {
      await auto.navigate(`${site.base}/form`);
      const obs = await auto.observe();
      const submit = nodeByName(obs.snapshot, '提交订单');
      assert.ok(submit);
      const postsBefore = site.state.posts;
      // 页面脚本原地重渲染：documentGeneration 不变，旧 DOM 节点被替换（真实 stale，不是人工抛错）
      await pageEval('window.__rerender()');
      const res = await auto.act(submit, { type: 'click' });
      assert.equal(res.action.ok, true, JSON.stringify(res.action));
      assert.equal(res.action.executed, true);
      assert.ok(res.action.relocated, '应记录重定位信息');
      assert.equal(res.action.relocated.stale, 'stale-handle');
      assert.notEqual(res.action.relocated.toRefId, submit.ref.refId);
      assert.equal(res.observation.ok, true);
      const waited = await auto.waitFor((s) => statusText(s) === '已提交', { timeoutMs: 3000 });
      assert.equal(waited.matched, true, '点击后页面状态应变为 已提交');
      assert.equal(site.state.posts, postsBefore + 1, '应只提交一次');
      assert.equal(await pageEval('window.__submitCount'), 1);
    });

    await test('浏览器 · 导航换文档后旧 ref 判 stale-document → 重观察 + 语义重定位 → 在新页面点击生效', async () => {
      await auto.navigate(`${site.base}/form`);
      const obs = await auto.observe();
      const submit = nodeByName(obs.snapshot, '提交订单');
      const docGenBefore = obs.snapshot.documentGeneration;
      await auto.navigate(`${site.base}/form-v2`);
      const postsBefore = site.state.posts;
      const res = await auto.act(submit, { type: 'click' });
      assert.equal(res.action.ok, true, JSON.stringify(res.action));
      assert.equal(res.action.relocated && res.action.relocated.stale, 'stale-document');
      assert.ok(auto.active.documentGeneration > docGenBefore);
      const waited = await auto.waitFor((s) => statusText(s) === '已提交', { timeoutMs: 3000 });
      assert.equal(waited.matched, true);
      assert.equal(site.state.posts, postsBefore + 1);
    });

    await test('浏览器 · 容器文案变化严格匹配落空时，放宽 containerText 后按 role+name+testId 唯一重定位', async () => {
      await auto.navigate(`${site.base}/form`);
      const obs = await auto.observe();
      const submit = nodeByName(obs.snapshot, '提交订单');
      await auto.navigate(`${site.base}/form-v3`);
      const postsBefore = site.state.posts;
      const res = await auto.act(submit, { type: 'click' });
      assert.equal(res.action.ok, true, JSON.stringify(res.action));
      assert.equal(res.action.relocated && res.action.relocated.stale, 'stale-document');
      const waited = await auto.waitFor((s) => statusText(s) === '已提交', { timeoutMs: 3000 });
      assert.equal(waited.matched, true);
      assert.equal(site.state.posts, postsBefore + 1);
    });

    await test('浏览器 · 同名同容器歧义：不猜测、不点击，返回 relocate-ambiguous + needsHandoff', async () => {
      await auto.navigate(`${site.base}/ambiguous`);
      const obs = await auto.observe();
      const del = nodeByName(obs.snapshot, '删除');
      assert.ok(del);
      await pageEval('window.__rerender()');
      const clicksBefore = await pageEval('window.__deleteClicks');
      const res = await auto.act(del, { type: 'click' });
      assert.equal(res.action.ok, false);
      assert.equal(res.action.executed, false);
      assert.equal(res.action.error, 'relocate-ambiguous');
      assert.equal(res.action.candidateCount, 2);
      assert.equal(res.needsHandoff, true);
      assert.equal(res.observation.ok, true);
      assert.equal(await pageEval('window.__deleteClicks'), clicksBefore, '歧义时不得执行点击');
    });

    await test('浏览器 · 纯函数 matchSemantic：严格匹配优先、0 匹配时放宽 containerText、多匹配原样返回', async () => {
      const nodes = [
        { role: 'button', name: '删除', testId: '', containerText: 'A 删除' },
        { role: 'button', name: '删除', testId: '', containerText: 'A 删除' },
        { role: 'button', name: '提交', testId: 't1', containerText: '新 提交' }
      ];
      assert.equal(matchSemantic(nodes, { role: 'button', name: '删除', testId: '', containerText: 'A 删除' }).length, 2);
      assert.equal(matchSemantic(nodes, { role: 'button', name: '提交', testId: 't1', containerText: '旧 提交' }).length, 1);
      assert.equal(matchSemantic(nodes, { role: 'button', name: '不存在', testId: '', containerText: 'x' }).length, 0);
    });

    await test('浏览器 · 观测失败不返回伪空集：关闭 active target 后 observe() → ok:false、snapshot:null', async () => {
      // 先确保有可用页面；本用例会关闭当前 active target，放在浏览器部分的最后
      await auto.navigate(`${site.base}/form`);
      const good = await auto.observe();
      assert.equal(good.ok, true);
      const activeTargetId = auto.active.targetId;
      await auto.closeTarget(activeTargetId);
      const broken = await auto.observe();
      assert.equal(broken.ok, false, '关闭后观测必须失败');
      assert.equal(broken.snapshot, null, '失败时不得返回快照对象');
      assert.ok(typeof broken.error === 'string' && broken.error.length > 0);
      assert.equal(Array.isArray(broken.snapshot), false);
    });

    section('B2. 等待 / 多 tab 策略 / 焦点失效 / 意图隔离（需要重新初始化）');

    // 重新初始化一个新的浏览器会话，避免上一步关闭 active target 影响
    await auto.close();
    await chrome.close();
    chrome = await launchChrome({ chromePath });
    auto = new BrowserAutomation(chrome.connection);
    await auto.init();
    const pageEval2 = async (expr) => {
      const r = await auto.conn.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, auto.active.sessionId);
      if (r.exceptionDetails) throw new Error(`pageEval exception: ${JSON.stringify(r.exceptionDetails).slice(0, 300)}`);
      return r.result && r.result.value;
    };
    const statusText2 = (snapshot) => {
      const n = snapshot.nodes.find((x) => x.testId === 'order-status');
      return n ? n.name : null;
    };

    await test('浏览器 · waitFor：条件已成立走快速路径（不等满超时）；不成立超时返回 timedOut', async () => {
      await auto.navigate(`${site.base}/form`);
      const quick = await auto.waitFor((s) => s.url === `${site.base}/form`, { timeoutMs: 2000 });
      assert.equal(quick.matched, true);
      assert.equal(quick.timedOut, false);
      assert.ok(quick.waitedMs < 500, `快速路径不应等满超时，实际 ${quick.waitedMs}ms`);
      const miss = await auto.waitFor(() => false, { timeoutMs: 150, intervalMs: 30 });
      assert.equal(miss.matched, false);
      assert.equal(miss.timedOut, true);
      assert.ok(miss.waitedMs >= 140 && miss.waitedMs < 1500);
    });

    await test('浏览器 · createTab 前台/后台意图按次传参，连续调用互不串扰', async () => {
      await auto.navigate(`${site.base}/form`);
      const a0 = auto.active.targetId;
      const tBg = await auto.createTab(`${site.base}/form-v2`, { background: true });
      assert.equal(tBg.switched, false);
      assert.equal(auto.active.targetId, a0);
      assert.equal(tBg.background, true);
      const tFg = await auto.createTab(`${site.base}/form`, { background: false });
      assert.equal(tFg.switched, true, JSON.stringify(tFg));
      assert.equal(auto.active.targetId, tFg.targetId);
      assert.equal(tFg.focus.focused, true);
      assert.equal(tFg.focus.visible, true);
      const tBg2 = await auto.createTab(`${site.base}/form-v2`, { background: true });
      assert.equal(tBg2.switched, false);
      assert.equal(auto.active.targetId, tFg.targetId, '上一次的前台意图不得被下一次后台动作复用');
      await auto.closeTarget(tBg.targetId);
      await auto.closeTarget(tBg2.targetId);
    });

    await test('浏览器 · 新 tab 策略：manual 不切换；unique-new-tab 唯一且重读真实焦点成功才 switched；多 tab 歧义不切换', async () => {
      await auto.navigate(`${site.base}/form`);
      const obs = await auto.observe();
      const submit = nodeByName(obs.snapshot, '提交订单');
      assert.ok(submit);
      const ctxBefore = auto.contextGeneration;
      const activeBefore = auto.active.targetId;

      const t1 = await auto.conn.send('Target.createTarget', { url: `${site.base}/form-v2`, background: true });
      const manual = await auto.handleNewTargets('manual');
      assert.equal(manual.switched, false);
      assert.equal(manual.reason, 'policy-manual');
      assert.equal(manual.pending.length, 1);
      assert.equal(auto.active.targetId, activeBefore, 'manual 策略不得切换');

      const sw = await auto.handleNewTargets('unique-new-tab');
      assert.equal(sw.switched, true, JSON.stringify(sw));
      assert.equal(sw.toTargetId, t1.targetId);
      assert.equal(sw.fromTargetId, activeBefore);
      assert.equal(sw.focus.focused, true);
      assert.equal(sw.focus.visible, true);
      assert.ok(auto.contextGeneration > ctxBefore);
      assert.equal(auto.active.targetId, t1.targetId);

      // 切换后旧 ref 立即失效（stale-session / stale-target），语义重定位到新 tab 的按钮才执行
      const res = await auto.act(submit, { type: 'click' });
      assert.ok(['stale-session', 'stale-target'].includes(res.action.relocated && res.action.relocated.stale), JSON.stringify(res.action));
      assert.equal(res.action.ok, true);
      const waited = await auto.waitFor((s) => statusText2(s) === '已提交', { timeoutMs: 3000 });
      assert.equal(waited.matched, true);

      const activeNow = auto.active.targetId;
      const t2 = await auto.conn.send('Target.createTarget', { url: `${site.base}/form`, background: true });
      const t3 = await auto.conn.send('Target.createTarget', { url: `${site.base}/ambiguous`, background: true });
      const multi = await auto.handleNewTargets('unique-new-tab');
      assert.equal(multi.switched, false);
      assert.equal(multi.reason, 'ambiguous-multiple-new-tabs');
      assert.equal(multi.needsHandoff, true);
      assert.equal(multi.pending.length, 2);
      assert.equal(auto.active.targetId, activeNow, '多新 tab 时不应按顺序/末位猜测切换');
      await auto.closeTarget(t2.targetId);
      await auto.closeTarget(t3.targetId);
    });

    await test('浏览器 · 仅焦点变化（另一 tab 置前）也使旧上下文失效：syncFocus → contextGeneration++、旧 ref 判 stale-context', async () => {
      await auto.navigate(`${site.base}/form`);
      const obs = await auto.observe();
      const submit = nodeByName(obs.snapshot, '提交订单');
      assert.ok(submit);
      const aTarget = auto.active.targetId;
      const ctxBefore = auto.contextGeneration;
      const tab = await auto.createTab(`${site.base}/form-v2`, { background: true });
      assert.equal(tab.switched, false);
      const fB = await auto.bringToFront(tab.targetId);
      assert.equal(fB.focused, true, JSON.stringify(fB));
      const synced = await auto.syncFocus();
      assert.equal(synced.changed, true, '焦点变化必须被识别');
      assert.equal(synced.focus.focused, false);
      assert.equal(synced.focus.visible, false);
      assert.ok(auto.contextGeneration > ctxBefore);
      // 用户把焦点切回原页后，旧 ref 仍因 contextGeneration 过期被判 stale-context → 重观察 + 语义重定位
      await auto.bringToFront(aTarget);
      const res = await auto.act(submit, { type: 'click' });
      assert.equal(res.action.relocated && res.action.relocated.stale, 'stale-context');
      assert.equal(res.action.ok, true);
      const waited = await auto.waitFor((s) => statusText2(s) === '已提交', { timeoutMs: 3000 });
      assert.equal(waited.matched, true);
      await auto.closeTarget(tab.targetId);
    });

    section('B3. 端到端：浏览器提交订单 × 工具编排（审批拒绝 / 正常 / 响应超时对账）');

    const waitMsForClick = 1500;
    const browserTool = {
      name: 'browser.submit_order',
      risk: 'write',
      approval: 'required',
      maxAttempts: 1,
      timeoutMs: 600,
      inputSchema: {
        type: 'object',
        required: ['orderId'],
        additionalProperties: false,
        properties: { orderId: { type: 'string', minLength: 1 }, waitMs: { type: 'integer', minimum: 50, maximum: 5000 } }
      },
      idempotency: { supported: true, mechanism: 'operationId 写入页面 opId，服务端按 opId 去重' },
      async invoke(args, ctx) {
        await pageEval2(`window.__opId = ${JSON.stringify(ctx.operationId)}`);
        const obs = await auto.observe();
        if (!obs.ok) throw new ToolError({ code: 'observe-failed', message: obs.error, sent: false, retryable: true });
        const btn = obs.snapshot.nodes.find((n) => n.testId === 'submit-order');
        if (!btn) throw new ToolError({ code: 'locator-missing', message: '找不到提交订单按钮', sent: false, retryable: false });
        const actRes = await auto.act(btn, { type: 'click' });
        if (!actRes.action.ok) {
          throw new ToolError({ code: 'click-failed', message: actRes.action.error || 'click failed', sent: actRes.action.executed === true, retryable: true });
        }
        const waited = await auto.waitFor((s) => statusText2(s) === '已提交', { timeoutMs: args.waitMs || waitMsForClick });
        if (!waited.matched) {
          throw new ToolError({ code: 'timeout-waiting-confirm', message: '等待页面提交确认超时（请求可能已提交）', sent: true });
        }
        return { orderRef: `ord:${args.orderId}`, confirmedBy: 'page-status' };
      },
      verify(result) {
        return result && result.confirmedBy === 'page-status' ? { ok: true, evidence: { confirmedBy: result.confirmedBy, orderRef: result.orderRef } } : { ok: false };
      },
      async reconcile(args, ctx) {
        const r = await fetch(`${site.base}/api/order?opId=${encodeURIComponent(ctx.operationId)}`);
        const data = await r.json();
        if (data.found) return { status: 'committed', evidence: { order: data.order, source: 'GET /api/order' } };
        return { status: 'not_committed', evidence: { source: 'GET /api/order', posts: data.posts } };
      }
    };

    const e2eLedger = makeLedger('browser-e2e');
    const orch = new Orchestrator({ ledgerPath: e2eLedger, tools: [browserTool] });

    await test('E2E · 审批被拒：不点击、不提交，操作终态 rejected', async () => {
      await auto.navigate(`${site.base}/form`);
      const postsBefore = site.state.posts;
      const op = orch.plan({ tool: 'browser.submit_order', args: { orderId: 'WEB-REJECTED' } });
      const apr = orch.requestApproval(op.operationId);
      const dec = orch.decideApproval(apr.approvalId, 'rejected');
      assert.equal(dec.ok, true);
      assert.equal(dec.status, 'rejected');
      await assert.rejects(() => orch.execute(op.operationId), (e) => e.code === 'ILLEGAL_STATE');
      assert.equal(site.state.posts, postsBefore);
      assert.equal(await pageEval2('window.__submitCount'), 0);
      assert.equal(await pageEval2('document.getElementById("status").textContent'), '待提交');
    });

    await test('E2E · 批准后执行：浏览器点击提交 → 页面确认 → verified；1 次调用 = 1 次提交', async () => {
      await auto.navigate(`${site.base}/form`);
      const postsBefore = site.state.posts;
      const op = orch.plan({ tool: 'browser.submit_order', args: { orderId: 'WEB-OK' } });
      const apr = orch.requestApproval(op.operationId);
      assert.equal(orch.decideApproval(apr.approvalId, 'approved').ok, true);
      const res = await orch.execute(op.operationId);
      assert.equal(res.status, OP_STATUS.VERIFIED, JSON.stringify(res.operation && res.operation.lastError));
      const rec = orch.getOperation(op.operationId);
      assert.equal(rec.attempts.length, 1);
      assert.equal(rec.attempts[0].idempotencyKey, op.operationId);
      assert.equal(site.state.posts, postsBefore + 1);
      assert.ok(site.state.orders.has(op.operationId), '服务端应记录该操作对应的订单');
      assert.equal(await pageEval2('document.getElementById("status").textContent'), '已提交');
    });

    await test('E2E · 服务端已提交但响应延迟 → 工具超时 → ambiguous；resume 对账 committed → verified，不重复提交', async () => {
      await auto.navigate(`${site.base}/form`);
      site.state.slow = true;
      const postsBefore = site.state.posts;
      const op = orch.plan({ tool: 'browser.submit_order', args: { orderId: 'WEB-SLOW', waitMs: 350 } });
      const apr = orch.requestApproval(op.operationId);
      orch.decideApproval(apr.approvalId, 'approved');
      const res = await orch.execute(op.operationId);
      assert.equal(res.status, OP_STATUS.AMBIGUOUS, JSON.stringify(res.operation && res.operation.lastError));
      assert.equal(res.attempt.status, ATTEMPT_STATUS.AMBIGUOUS);
      assert.equal(res.attempt.error.code, 'timeout-waiting-confirm', `超时路径应来自页面确认等待：${JSON.stringify(res.attempt.error)}`);
      assert.equal(site.state.posts, postsBefore + 1);
      assert.ok(site.state.orders.has(op.operationId));
      assert.equal(await pageEval2('window.__submitCount'), 1);
      await assert.rejects(() => orch.execute(op.operationId), (e) => e.code === 'ILLEGAL_STATE');
      const resumed = await orch.resume(op.operationId);
      assert.equal(resumed.status, OP_STATUS.VERIFIED, JSON.stringify(resumed.reconciliation));
      assert.equal(resumed.operation.observation.source, 'reconcile');
      assert.equal(site.state.posts, postsBefore + 1, '对账确认后不得再次提交');
      assert.equal(await pageEval2('window.__submitCount'), 1);
      const rec = orch.getOperation(op.operationId);
      assert.equal(rec.attempts.length, 1);
      site.state.slow = false;
    });
  } finally {
    try {
      if (auto) auto.close();
    } catch {
      /* ignore */
    }
    try {
      if (chrome) await chrome.close();
    } catch {
      /* ignore */
    }
    try {
      site.server.close();
    } catch {
      /* ignore */
    }
  }
}

async function main() {
  console.log('agent-orchestrator + browser-automation tests');
  console.log(`node=${process.version} chrome=${findChromeExecutable() || 'NOT_FOUND'} tmp=${tmpRoot}`);
  await runOrchestratorTests();
  try {
    await runBrowserTests();
  } catch (err) {
    if (!/NO_CHROME/.test(String(err && err.message))) throw err;
  }
  console.log(`\n==== 结果：通过 ${passed}，失败 ${failed} ====`);
  if (OUT_FILE) {
    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    fs.writeFileSync(
      OUT_FILE,
      JSON.stringify(
        {
          suite: 'agent-orchestrator + browser-automation',
          ranAt: new Date().toISOString(),
          node: process.version,
          platform: process.platform,
          chrome: findChromeExecutable(),
          passed,
          failed,
          tests: results
        },
        null,
        2
      ),
      'utf8'
    );
    console.log(`结果已写入：${OUT_FILE}`);
  }
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* 临时目录清理失败不影响结果 */
  }
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});