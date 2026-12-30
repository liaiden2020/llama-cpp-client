'use strict';
/**
 * v4.7.0 P0-② 写工具审批门禁 · Electron 端到端验证（真实主进程 + 真实 preload + 真实渲染层 + Mock HF）
 *
 * 隔离：临时 userData/modelsDir + 随机端口 + 本地 Mock HF（含 8KB 迷你 GGUF 与 /resolve/main Range 支持）。
 * 覆盖（对应设计稿 §9.2）：
 *   A1 模型猎手「帮我下载 MockLab/Mini-GGUF 的 Q4_K_M」→ 审批卡 awaiting；未点击前 0 文件请求、0 账本 attempt
 *   A2 点击「批准并下载」→ 已完成卡片、下载落盘、下载面板出现任务；账本 verified / attempts=1
 *   A3 重复决定（直接 IPC 重放 approved/rejected）→ already-settled，不再执行、不再请求文件
 *   A4 第二个仓库 → 点击「拒绝」→ rejected 卡片、账本 rejected、文件请求 0；再批准 already-settled
 *   A5 超时（LLAMA_APPROVAL_TTL_MS=4000）→ 卡片自动变「已超时失效」、账本 expired+handoff、文件请求 0
 *   A6 重启（pending 未过期）→ 卡片对账仍待确认；点击批准 → verified，attempts 仍为 1（不是 2 次）
 *   A7 重启（pending 已过期：改账本 requestedAt 拨早）→ 正常关闭重启 + recover+sweep 后卡片对账「已超时失效」、handoff、0 文件请求
 *   A8 非法 decision（INVALID_DECISION，卡片仍待确认且随后可拒绝）＋ 账本损坏后发下载 → 无审批卡、无直连下载、无 HF 请求、显示编排层不可用
 *
 * 用法：node scripts/test-e2e-orchestrator-approval.js [--out=../qa-results/v4.7.0/p0-2-approval/e2e.json] [--shots=...]
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const H = require('./e2e-harness-v44.js');

const ROOT = path.resolve(__dirname, '..');
const argOut = process.argv.find((a) => a.startsWith('--out='));
const argShots = process.argv.find((a) => a.startsWith('--shots='));
const OUT_FILE = argOut ? path.resolve(argOut.slice('--out='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.7.0', 'p0-2-approval', 'e2e.json');
const SHOTS = argShots ? path.resolve(argShots.slice('--shots='.length)) : path.resolve(path.dirname(OUT_FILE), 'shots');

const { sleep, getFreePort, startMockHfServer, Harness, switchAgentViaMenu, resetComposer, assistantCount } = H;

const MINI_REPO = 'MockLab/Mini-GGUF';
const MINI_FILE = 'Mini-Q4_K_M.gguf';
const MINI_SIZE = 8192;
const TEXT_REPO = 'MockLab/Text-Model-GGUF';
const MINI_TURN = '帮我下载 MockLab/Mini-GGUF 的 Q4_K_M';
const TEXT_TURN = '帮我下载 MockLab/Text-Model-GGUF 的 Q4_K_M';

function ledgerPathOf(userData) {
  return path.join(userData, 'orchestrator-ledger.json');
}
function readLedger(lp) {
  return JSON.parse(fs.readFileSync(lp, 'utf8'));
}
function latestOp(lp, pred) {
  const ops = Object.values(readLedger(lp).operations || {});
  const hit = ops.filter(pred);
  hit.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return hit[0] || null;
}
async function waitForNode(predicate, timeout = 8000, label = '条件成立') {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const v = await predicate();
      if (v) return v;
    } catch {
      /* 轮询期间忽略瞬时错误 */
    }
    await sleep(90);
  }
  throw new Error(`等待超时 (${timeout}ms): ${label}`);
}
async function sendToolTurn(h, text, { timeout = 30000 } = {}) {
  await resetComposer(h);
  const prev = await assistantCount(h);
  await h.setInput('#input', text);
  await h.click('#btnSend');
  await h.cdp.waitFor(`document.querySelectorAll('#msgStream .msg-assistant').length > ${prev} && !document.querySelector('.tool-card.is-pending') && !document.querySelector('#msgStream .msg-assistant.is-streaming')`, { timeout, interval: 120, label: `工具回合完成: ${text}` });
  await sleep(350);
}
function cardExpr(opId, expr) {
  return `(() => { const c = document.querySelector('.tool-card[data-op=' + JSON.stringify(${JSON.stringify(opId)}) + ']'); if (!c) return null; ${expr} })()`;
}
async function waitCardPhase(h, opId, phase, timeout = 10000, label = '') {
  await waitForNode(() => h.cdp.eval(cardExpr(opId, `return (c.dataset.apPhase || '') === ${JSON.stringify(phase)};`)).then((v) => v === true), timeout, label || `卡片 ${opId} 进入 ${phase}`);
  return h.cdp.eval(cardExpr(opId, `return { phase: c.dataset.apPhase, text: (c.textContent || '').replace(/\\s+/g, ' ').trim(), buttons: Array.from(c.querySelectorAll('[data-ap-act]')).map((b) => ({ act: b.dataset.apAct, label: b.textContent, disabled: b.disabled })), timer: (c.querySelector('[data-ap-expires]') || {}).textContent || '', dim: c.classList.contains('is-dim') };`));
}
async function clickCardAct(h, opId, act) {
  const r = await h.cdp.eval(cardExpr(opId, `const b = c.querySelector('[data-ap-act=' + JSON.stringify(${JSON.stringify(act)}) + ']'); if (!b) return 'NO_BTN'; b.click(); return 'OK';`));
  assert.strictEqual(r, 'OK', `卡片 ${opId} 找不到可点击的 ${act} 按钮`);
}
function killHard(h) {
  try {
    execFileSync('taskkill', ['/pid', String(h.proc.pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {
    /* 进程可能已退出 */
  }
  try {
    if (h.cdp) h.cdp.close();
  } catch {
    /* ignore */
  }
  h.cdp = null;
}
/** 重启后启动台落在「新对话」，点击侧栏里已保存的会话以渲染历史消息（含审批卡） */
async function openSavedConv(h, matchText) {
  await waitForNode(() => h.cdp.eval(`(() => { const items = Array.from(document.querySelectorAll('.conv-item')); const el = items.find((x) => (x.textContent || '').includes(${JSON.stringify(matchText)})) || items[0]; if (!el) return false; el.click(); return true; })()`), 10000, '恢复已保存会话');
  await sleep(500);
}

async function main() {
  const h = new Harness();
  const results = [];
  fs.mkdirSync(SHOTS, { recursive: true });
  console.log('P0-② orchestrator write-gate E2E (Electron + Mock HF)');
  console.log(`tmp=${h.base}`);
  const lp = () => ledgerPathOf(h.userData);
  const fileHits = (repo) => h.hfHits.filter((x) => x.includes('/resolve/main/') && (!repo || x.includes(`/${repo}/resolve/main/`)));

  let hfServer = null;
  async function check(name, fn) {
    const t0 = Date.now();
    try {
      const detail = await fn();
      results.push({ name, status: 'passed', durationMs: Date.now() - t0, detail: detail === undefined ? '' : (typeof detail === 'string' ? detail : JSON.stringify(detail)) });
      console.log(`  ok  ${name}${detail !== undefined ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 260) : ''}`);
    } catch (e) {
      const msg = (e && e.message) || String(e);
      results.push({ name, status: 'failed', durationMs: Date.now() - t0, detail: (e && e.stack ? e.stack.split('\n').slice(0, 5).join('\n       ') : msg) });
      console.error(`  FAIL ${name}\n       ${msg}`);
      try {
        if (h.cdp) await h.cdp.shot(path.join(SHOTS, `fail-${results.filter((r) => r.status === 'failed').length}.png`));
      } catch {
        /* 截图失败不影响结果 */
      }
    }
  }

  try {
    h.hfPort = await getFreePort();
    hfServer = await startMockHfServer(h.hfPort, h.hfHits);
    await h.launchSession('main');
    await h.click('#navChat');
    await sleep(250);
    await H.waitToastGone(h);
    await switchAgentViaMenu(h, 'model-scout');

    // ---------------------------------------------------------------
    // A1：下载意图 → 审批卡 awaiting，未点击前零副作用
    let miniOp1 = null;
    await check('A1 模型猎手下载意图 → 审批卡 awaiting；未点击前 0 文件请求、0 落盘、账本 attempts=0', async () => {
      await sendToolTurn(h, MINI_TURN);
      const op = await waitForNode(() => {
        const o = latestOp(lp(), (x) => x.tool === 'hf-download' && x.args.repoId === MINI_REPO && x.status === 'awaiting-approval');
        return o || null;
      }, 6000, '账本出现 awaiting-approval 的 hf-download');
      miniOp1 = op;
      assert.strictEqual(op.risk, 'write');
      assert.strictEqual(op.needsApproval, true);
      assert.strictEqual(op.attempts.length, 0, '计划阶段不得派发 attempt');
      assert.strictEqual(op.approvals.length, 1);
      assert.strictEqual(op.approvals[0].status, 'pending');
      assert.strictEqual(op.meta.source, 'executeToolTurn');
      assert.strictEqual(op.meta.approvalTtlMs, 600000, '默认 TTL 应为 10 分钟');
      assert.deepStrictEqual(op.args.files, [{ path: MINI_FILE, size: MINI_SIZE }], '应选中 Q4_K_M 量化文件清单');
      // 只读 detail 操作也落账为 verified（读路径同时回归）
      const det = latestOp(lp(), (x) => x.tool === 'hf-search' && x.args.action === 'detail' && x.args.repoId === MINI_REPO);
      assert(det && det.status === 'verified', '下载意图前的 detail 应作为只读操作 verified 落账');

      const view = await waitCardPhase(h, op.operationId, 'awaiting', 6000, '审批卡 awaiting');
      assert(view.text.includes('需要你确认'), `卡片应含「需要你确认」：${view.text.slice(0, 120)}`);
      assert(view.text.includes('开始下载模型文件'), '卡片标题应为「开始下载模型文件」');
      assert(view.text.includes(MINI_REPO) && view.text.includes(MINI_FILE), '卡片应展示仓库与文件名');
      assert(view.text.includes('写入操作 · 模型下载'), '卡片应展示写入操作标签');
      assert(/^\d{2}:\d{2}$/.test(view.timer), `倒计时应为 mm:ss，实际 ${view.timer}`);
      assert.strictEqual(view.buttons.length, 2);
      assert(view.buttons.some((b) => b.act === 'approve' && b.label === '批准并下载'), '应有「批准并下载」按钮');
      assert(view.buttons.some((b) => b.act === 'reject' && b.label === '拒绝'), '应有「拒绝」按钮');
      assert.strictEqual(view.dim, false);

      assert.strictEqual(fileHits(MINI_REPO).length, 0, '未点击批准前不得有任何文件字节请求');
      const fp = path.join(h.modelsDir, MINI_FILE);
      assert.strictEqual(fs.existsSync(fp), false, '未点击批准前模型目录不应出现目标文件');
      assert.strictEqual(fileHits().length, 0, '整个 Mock HF 应尚无任何 /resolve/main 请求');
      await h.cdp.shot(path.join(SHOTS, '01-approval-awaiting.png'));
      return { operationId: op.operationId, approvalId: op.approvals[0].approvalId, timer: view.timer, detailOp: det.operationId };
    });

    // ---------------------------------------------------------------
    // A2：点击批准 → verified、下载落盘、下载面板出现任务
    await check('A2 点击「批准并下载」→ 已完成卡片 + 文件落盘 8192B + 下载面板出现任务 + 账本 verified/attempts=1', async () => {
      assert(miniOp1, 'A1 未拿到操作编号');
      const approvalId = miniOp1.approvals[0].approvalId;
      await clickCardAct(h, miniOp1.operationId, 'approve');
      const op = await waitForNode(() => {
        const o = readLedger(lp()).operations[miniOp1.operationId];
        return o && o.status === 'verified' ? o : null;
      }, 15000, '账本操作 verified');
      assert.strictEqual(op.approvals[0].status, 'approved');
      assert.strictEqual(op.approvals[0].approvalId, approvalId);
      assert(op.approvals[0].decidedAt > 0);
      assert.strictEqual(op.attempts.length, 1, '只应有一次 attempt');
      assert.strictEqual(op.attempts[0].status, 'verified');
      assert.strictEqual(op.observation.source, 'verify');
      assert.strictEqual(op.observation.evidence.kind, 'download-task');
      assert(op.result && /^hf_/.test(op.result.taskId), `result 应带 taskId：${JSON.stringify(op.result)}`);

      const view = await waitCardPhase(h, miniOp1.operationId, 'verified', 8000, '卡片 verified');
      assert(view.text.includes('已完成'), `卡片应显示已完成：${view.text.slice(0, 120)}`);
      assert(view.text.includes('已批准并开始下载'), '卡片应显示「已批准并开始下载」');
      assert(view.text.includes(op.result.taskId), '卡片应展示任务编号');
      assert(view.text.includes(MINI_FILE), '卡片应展示文件名');
      assert.strictEqual(view.buttons.length, 0, '已完成卡片不应再有决定按钮');
      assert.strictEqual(view.dim, false);

      const fp = path.join(h.modelsDir, MINI_FILE);
      await waitForNode(() => fs.existsSync(fp) && fs.statSync(fp).size === MINI_SIZE, 12000, '迷你 GGUF 落盘（8192 字节）');
      const head = Buffer.alloc(4);
      const fd = fs.openSync(fp, 'r');
      fs.readSync(fd, head, 0, 4, 0);
      fs.closeSync(fd);
      assert.strictEqual(head.toString('ascii'), 'GGUF', '落盘文件应以 GGUF 魔数开头');
      assert(fileHits(MINI_REPO).length >= 1, '批准后应出现 /resolve/main 文件请求');

      // 下载面板（hf:progress → upsertDlTask → renderDlDock）
      await waitForNode(() => h.cdp.eval(`(() => { const d = document.getElementById('dlDock'); return !!d && !d.hidden && /Mini-GGUF/.test(d.textContent || '') ? true : (document.querySelectorAll('.dl-item').length > 0); })()`), 8000, '下载面板出现任务');
      await h.cdp.shot(path.join(SHOTS, '02-approval-verified.png'));
      return { taskId: op.result.taskId, fileHits: fileHits(MINI_REPO).length, attempts: op.attempts.length };
    });

    // ---------------------------------------------------------------
    // A3：重复决定重放 → already-settled，不二次执行
    await check('A3 重复决定（IPC 重放 approved / rejected）→ already-settled，账本保持 verified，不再请求文件', async () => {
      const opBefore = readLedger(lp()).operations[miniOp1.operationId];
      const approvalId = miniOp1.approvals[0].approvalId;
      const hitsBefore = fileHits(MINI_REPO).length;
      const r1 = await h.cdp.eval(`window.launcher.orchestrator.decideApproval({ approvalId: ${JSON.stringify(approvalId)}, decision: 'approved' })`);
      assert.strictEqual(r1.ok, true, JSON.stringify(r1));
      assert.strictEqual(r1.alreadySettled, true);
      assert.strictEqual(r1.approvalStatus, 'approved');
      assert.strictEqual(r1.operationStatus, 'verified');
      const r2 = await h.cdp.eval(`window.launcher.orchestrator.decideApproval({ approvalId: ${JSON.stringify(approvalId)}, decision: 'rejected' })`);
      assert.strictEqual(r2.ok, true, JSON.stringify(r2));
      assert.strictEqual(r2.alreadySettled, true);
      assert.strictEqual(r2.approvalStatus, 'approved', '已批准的审批不应被迟到的拒绝改写');
      await sleep(700);
      const opAfter = readLedger(lp()).operations[miniOp1.operationId];
      assert.strictEqual(opAfter.status, 'verified');
      assert.strictEqual(opAfter.approvals[0].status, 'approved');
      assert.strictEqual(opAfter.attempts.length, opBefore.attempts.length, '重放不得追加 attempt');
      assert.strictEqual(fileHits(MINI_REPO).length, hitsBefore, '重放不得再请求文件');
      const view = await waitCardPhase(h, miniOp1.operationId, 'verified', 3000, '卡片仍 verified');
      assert(view.text.includes('已批准并开始下载'));
      return { approvalId, alreadySettled: true, fileHits: hitsBefore };
    });

    // ---------------------------------------------------------------
    // A4：第二个仓库 → 点击拒绝 → rejected
    await check('A4 第二个仓库 → 点击「拒绝」→ 已拒绝卡片、账本 rejected、该仓库文件请求 0；再批准 already-settled', async () => {
      await sendToolTurn(h, TEXT_TURN);
      const op = await waitForNode(() => latestOp(lp(), (x) => x.tool === 'hf-download' && x.args.repoId === TEXT_REPO && x.status === 'awaiting-approval') || null, 6000, '第二个仓库存账 awaiting-approval');
      await waitCardPhase(h, op.operationId, 'awaiting', 6000, '拒绝前卡片 awaiting');
      await clickCardAct(h, op.operationId, 'reject');
      const rejected = await waitForNode(() => {
        const o = readLedger(lp()).operations[op.operationId];
        return o && o.status === 'rejected' ? o : null;
      }, 6000, '账本操作 rejected');
      assert.strictEqual(rejected.approvals[0].status, 'rejected');
      assert.strictEqual(rejected.attempts.length, 0, '拒绝不得派发 attempt');
      const view = await waitCardPhase(h, op.operationId, 'rejected', 6000, '卡片 rejected');
      assert(view.text.includes('已拒绝'), '卡片应显示已拒绝');
      assert(view.text.includes('未执行任何操作'), '卡片应显示未执行任何操作');
      assert.strictEqual(view.dim, true, '已拒绝卡片应为降色态');
      assert.strictEqual(view.buttons.length, 0, '已拒绝卡片不应再有按钮');
      assert.strictEqual(fileHits(TEXT_REPO).length, 0, '被拒绝的仓库不得出现任何文件请求');
      const approvalId = op.approvals[0].approvalId;
      const late = await h.cdp.eval(`window.launcher.orchestrator.decideApproval({ approvalId: ${JSON.stringify(approvalId)}, decision: 'approved' })`);
      assert.strictEqual(late.ok, true, JSON.stringify(late));
      assert.strictEqual(late.alreadySettled, true);
      assert.strictEqual(late.approvalStatus, 'rejected');
      assert.strictEqual(late.operationStatus, 'rejected');
      await sleep(500);
      assert.strictEqual(fileHits(TEXT_REPO).length, 0, '迟到的批准不得让被拒绝的操作复活');
      assert.strictEqual(readLedger(lp()).operations[op.operationId].attempts.length, 0);
      await h.cdp.shot(path.join(SHOTS, '03-approval-rejected.png'));
      return { operationId: op.operationId, approvalId, status: rejected.status };
    });

    // ---------------------------------------------------------------
    // A5：超时（LLAMA_APPROVAL_TTL_MS=4000）
    await check('A5 超时（LLAMA_APPROVAL_TTL_MS=4000）：不点击等 ~5s → 卡片自动「已超时失效」、账本 expired+handoff、文件请求 0', async () => {
      await h.closeWindow();
      process.env.LLAMA_APPROVAL_TTL_MS = '4000';
      try {
        await h.launchSession('ttl');
        await h.click('#navChat');
        await sleep(250);
        await H.waitToastGone(h);
        await switchAgentViaMenu(h, 'model-scout');
        const hitsBefore = fileHits(MINI_REPO).length;
        await sendToolTurn(h, MINI_TURN);
        const op = await waitForNode(() => latestOp(lp(), (x) => x.tool === 'hf-download' && x.args.repoId === MINI_REPO && x.status === 'awaiting-approval') || null, 6000, 'TTL 会话账本 awaiting-approval');
        assert.strictEqual(op.meta.approvalTtlMs, 4000, 'TTL 应来自环境变量并落入账本 meta');
        const v0 = await waitCardPhase(h, op.operationId, 'awaiting', 5000, 'TTL 卡片 awaiting');
        const parts = v0.timer.split(':').map((x) => parseInt(x, 10));
        assert(parts.length === 2 && parts[0] * 60 + parts[1] <= 5, `初始倒响应 <= 00:05，实际 ${v0.timer}`);
        // 不点击，等定时器到期（主进程 approval.expired → orchestrator:event → 卡片对账）
        await waitForNode(() => {
          const o = readLedger(lp()).operations[op.operationId];
          return o && o.status === 'handoff' && o.approvals[0].status === 'expired';
        }, 9000, '账本审批超时失效（expired + handoff）');
        const expiredOp = readLedger(lp()).operations[op.operationId];
        assert.strictEqual(expiredOp.attempts.length, 0, '超时不得派发 attempt');
        const view = await waitCardPhase(h, op.operationId, 'expired', 6000, '卡片自动变为 expired');
        assert(view.text.includes('审批已超时失效'), `卡片应显示超时失效：${view.text.slice(0, 140)}`);
        assert(view.text.includes('未执行任何操作'));
        assert.strictEqual(view.buttons.length, 0, '超时卡片不应再有按钮');
        assert.strictEqual(view.dim, true);
        assert.strictEqual(view.timer, '', '超时后不再显示倒计时');
        assert.strictEqual(fileHits(MINI_REPO).length, hitsBefore, '超时不得产生任何文件请求');
        const approvalId = op.approvals[0].approvalId;
        const late = await h.cdp.eval(`window.launcher.orchestrator.decideApproval({ approvalId: ${JSON.stringify(approvalId)}, decision: 'approved' })`);
        assert.strictEqual(late.ok, true, JSON.stringify(late));
        assert.strictEqual(late.alreadySettled, true);
        assert.strictEqual(late.approvalStatus, 'expired');
        assert.strictEqual(late.operationStatus, 'handoff');
        await sleep(400);
        assert.strictEqual(readLedger(lp()).operations[op.operationId].attempts.length, 0, '迟到批准不得执行');
        assert.strictEqual(fileHits(MINI_REPO).length, hitsBefore);
        await h.cdp.shot(path.join(SHOTS, '04-approval-expired.png'));
        return { operationId: op.operationId, approvalId, ttlMs: op.meta.approvalTtlMs, status: expiredOp.status };
      } finally {
        delete process.env.LLAMA_APPROVAL_TTL_MS;
        await h.closeWindow();
      }
    });

    // ---------------------------------------------------------------
    // A6：重启（pending 未过期）仍可批准，只执行一次
    let a6Op = null;
    await check('A6 重启（pending 未过期，默认 TTL）：强杀 → 重启 → 卡片对账仍「待确认」→ 点击批准 → verified，attempts=1', async () => {
      await h.launchSession('main');
      await sleep(400);
      // 重启后默认落在「新对话」，先点回已保存会话再发，确保本轮审批卡写入同一会话
      await openSavedConv(h, '帮我下载');
      await switchAgentViaMenu(h, 'model-scout');
      await sendToolTurn(h, MINI_TURN);
      const op = await waitForNode(() => latestOp(lp(), (x) => x.tool === 'hf-download' && x.args.repoId === MINI_REPO && x.status === 'awaiting-approval') || null, 6000, 'A6 账本 awaiting-approval');
      a6Op = op;
      await waitCardPhase(h, op.operationId, 'awaiting', 5000, 'A6 卡片 awaiting');
      assert.strictEqual(op.attempts.length, 0);
      // 等 Chromium 把 localStorage 会话落盘（DOMStorage 异步刷盘；强杀前给足时间，模拟真实崩溃前的已持久化会话）
      await sleep(6000);
      // 模拟崩溃：强杀
      killHard(h);
      await sleep(700);
      await h.launchSession('main');
      await sleep(400);
      await openSavedConv(h, '帮我下载');
      // 恢复后：卡片由 localStorage 恢复 + 挂载对账 operationState → 仍 awaiting
      const view0 = await waitCardPhase(h, op.operationId, 'awaiting', 8000, '重启后卡片对账仍 awaiting');
      assert(view0.text.includes('需要你确认'), '重启后卡片应仍显示需要你确认');
      assert(view0.buttons.some((b) => b.act === 'approve' && !b.disabled), '重启后应仍可点击批准');
      const ledgerAfterRestart = readLedger(lp()).operations[op.operationId];
      assert.strictEqual(ledgerAfterRestart.status, 'awaiting-approval');
      assert.strictEqual(ledgerAfterRestart.approvals[0].status, 'pending');
      assert.strictEqual(ledgerAfterRestart.attempts.length, 0, '重启恢复不得执行');
      assert.strictEqual(fileHits(MINI_REPO).length > 0, true, '（A2 已下载过，Mini 仓库此前已有文件请求）');
      const hitsBeforeApprove = fileHits(MINI_REPO).length;
      await clickCardAct(h, op.operationId, 'approve');
      const done = await waitForNode(() => {
        const o = readLedger(lp()).operations[op.operationId];
        return o && o.status === 'verified' ? o : null;
      }, 20000, 'A6 批准后账本 verified');
      assert.strictEqual(done.approvals[0].status, 'approved');
      assert.strictEqual(done.attempts.length, 1, '跨重启批准只应执行一次（attempts=1）');
      assert.strictEqual(done.attempts[0].status, 'verified');
      assert(done.result && done.result.taskId, '应带 taskId');
      await waitCardPhase(h, op.operationId, 'verified', 8000, 'A6 卡片 verified');
      await sleep(500);
      assert.strictEqual(readLedger(lp()).operations[op.operationId].attempts.length, 1, '不得追加第二次 attempt');
      assert(fileHits(MINI_REPO).length >= hitsBeforeApprove, '批准后应实际发起下载请求');
      const replay = await h.cdp.eval(`window.launcher.orchestrator.decideApproval({ approvalId: ${JSON.stringify(op.approvals[0].approvalId)}, decision: 'approved' })`);
      assert.strictEqual(replay.alreadySettled, true);
      await sleep(500);
      assert.strictEqual(readLedger(lp()).operations[op.operationId].attempts.length, 1);
      await h.cdp.shot(path.join(SHOTS, '05-restart-pending-approved.png'));
      return { operationId: op.operationId, attempts: done.attempts.length, taskId: done.result.taskId };
    });

    // ---------------------------------------------------------------
    // A7：重启（pending 已过期）
    await check('A7 重启（pending 已过期）：关闭重启 → 改账本 requestedAt 拨早 → 重启 recover+sweep → 卡片「已超时失效」、handoff、0 新文件请求', async () => {
      await switchAgentViaMenu(h, 'model-scout');
      await sendToolTurn(h, MINI_TURN);
      const op = await waitForNode(() => latestOp(lp(), (x) => x.tool === 'hf-download' && x.args.repoId === MINI_REPO && x.status === 'awaiting-approval') || null, 6000, 'A7 账本 awaiting-approval');
      await waitCardPhase(h, op.operationId, 'awaiting', 5000, 'A7 卡片 awaiting');
      await sleep(1200);
      // 等 Chromium 把 localStorage 会话落盘（DOMStorage 异步刷盘）后正常关闭；A6 已单独覆盖强杀崩溃恢复
      await h.closeWindow();
      await sleep(500);
      // 把 requestedAt 拨早到 12 分钟前（> 10 分钟 TTL），模拟长时间离线后重启
      const led = readLedger(lp());
      led.operations[op.operationId].approvals[0].requestedAt = Date.now() - 12 * 60 * 1000;
      fs.writeFileSync(lp(), JSON.stringify(led, null, 2), 'utf8');
      const hitsBefore = fileHits(MINI_REPO).length;
      await h.launchSession('main');
      await sleep(400);
      // 主进程 whenReady 内 recover+sweep 应已把该操作置 handoff、审批 expired
      const expired = await waitForNode(() => {
        const o = readLedger(lp()).operations[op.operationId];
        return o && o.status === 'handoff' && o.approvals[0].status === 'expired' ? o : null;
      }, 6000, 'A7 启动 recover+sweep 过期该审批');
      assert.strictEqual(expired.lastError && expired.lastError.message, 'approval-timeout');
      assert.strictEqual(expired.attempts.length, 0, '过期审批不得执行');
      // 重启后启动台落在新对话：点开保存的会话，卡片挂载对账 → 过期态
      await openSavedConv(h, '帮我下载');
      const view = await waitCardPhase(h, op.operationId, 'expired', 8000, 'A7 重启后卡片对账为 expired');
      assert(view.text.includes('审批已超时失效'), `重启后卡片应显示超时失效：${view.text.slice(0, 140)}`);
      assert.strictEqual(view.buttons.length, 0, '过期卡片不应有按钮');
      const approvalId = op.approvals[0].approvalId;
      const late = await h.cdp.eval(`window.launcher.orchestrator.decideApproval({ approvalId: ${JSON.stringify(approvalId)}, decision: 'approved' })`);
      assert.strictEqual(late.ok, true, JSON.stringify(late));
      assert.strictEqual(late.alreadySettled, true);
      assert.strictEqual(late.approvalStatus, 'expired');
      await sleep(500);
      assert.strictEqual(fileHits(MINI_REPO).length, hitsBefore, '过期后不得产生文件请求');
      assert.strictEqual(readLedger(lp()).operations[op.operationId].attempts.length, 0);
      await h.cdp.shot(path.join(SHOTS, '06-restart-expired.png'));
      return { operationId: op.operationId, approvalId, reason: expired.lastError.message };
    });

    // ---------------------------------------------------------------
    // A8：非法 decision + 编排层不可用
    await check('A8 非法 decision → INVALID_DECISION 卡片仍待确认且随后可拒绝；账本损坏后发下载 → 无审批卡、无直连下载、无 HF 请求、显示编排层不可用', async () => {
      // (a) 非法 decision
      await switchAgentViaMenu(h, 'model-scout');
      await sendToolTurn(h, MINI_TURN);
      const op = await waitForNode(() => latestOp(lp(), (x) => x.tool === 'hf-download' && x.args.repoId === MINI_REPO && x.status === 'awaiting-approval') || null, 6000, 'A8 账本 awaiting-approval');
      await waitCardPhase(h, op.operationId, 'awaiting', 5000, 'A8 卡片 awaiting');
      const approvalId = op.approvals[0].approvalId;
      const bad = await h.cdp.eval(`window.launcher.orchestrator.decideApproval({ approvalId: ${JSON.stringify(approvalId)}, decision: 'ok' })`);
      assert.strictEqual(bad.ok, false, JSON.stringify(bad));
      assert.strictEqual(bad.code, 'INVALID_DECISION');
      const afterBad = readLedger(lp()).operations[op.operationId];
      assert.strictEqual(afterBad.status, 'awaiting-approval', '非法 decision 不得改变操作状态');
      assert.strictEqual(afterBad.approvals[0].status, 'pending', '非法 decision 不得消耗审批');
      const view0 = await waitCardPhase(h, op.operationId, 'awaiting', 3000, '非法 decision 后卡片仍待确认');
      assert.strictEqual(view0.buttons.length, 2, '卡片应仍有两个可点按钮');
      await clickCardAct(h, op.operationId, 'reject');
      await waitForNode(() => {
        const o = readLedger(lp()).operations[op.operationId];
        return o && o.status === 'rejected';
      }, 6000, '非法 decision 后仍可正常拒绝');
      await waitCardPhase(h, op.operationId, 'rejected', 5000, '卡片 rejected');

      // (b) 破坏账本 → 编排层不可用
      await h.closeWindow();
      fs.writeFileSync(lp(), '{broken-ledger-json', 'utf8');
      const beforeBytes = fs.readFileSync(lp());
      await h.launchSession('main');
      await sleep(400);
      const st = await h.cdp.eval('window.launcher.orchestrator.status()');
      assert.strictEqual(st.ok, false, '损坏账本后 status 应 unavailable');
      assert.strictEqual(st.status, 'unavailable');
      await h.click('#navChat');
      await sleep(250);
      await H.waitToastGone(h);
      await switchAgentViaMenu(h, 'model-scout');
      const hitsBefore = h.hfHits.length;
      const cardsBefore = await h.cdp.eval(`document.querySelectorAll('#msgStream .tool-response').length`);
      await sendToolTurn(h, MINI_TURN);
      const cardsAfter = await h.cdp.eval(`document.querySelectorAll('#msgStream .tool-response').length`);
      assert(cardsAfter > cardsBefore, '应新增一张错误卡');
      const lastInfo = await h.cdp.eval(`(() => { const els = document.querySelectorAll('#msgStream .tool-response'); const el = els[els.length - 1]; return { text: (el.textContent || '').replace(/\\s+/g, ' ').trim(), actBtns: el.querySelectorAll('[data-ap-act]').length, apCards: el.querySelectorAll('.tool-card[data-ap-phase]').length }; })()`);
      assert.strictEqual(lastInfo.apCards, 0, '编排层不可用时不得出现审批卡');
      assert.strictEqual(lastInfo.actBtns, 0, '不得出现可点击的批准/拒绝按钮');
      assert(lastInfo.text.includes('编排层不可用'), `应显示编排层不可用：${lastInfo.text.slice(0, 160)}`);
      assert.strictEqual(h.hfHits.length, hitsBefore, '编排层不可用时写工具不得直连下载、也不应再发 HF 请求');
      assert(fs.readFileSync(lp()).equals(beforeBytes), '损坏账本不得被静默改写/清空');
      // 收尾：修复账本（还原为合法 JSON 空账本）以免遗留脏数据
      await h.closeWindow();
      fs.writeFileSync(lp(), JSON.stringify({ version: 1, operations: {} }, null, 2), 'utf8');
      return { badDecision: bad.code, statusAfterCorrupt: st.status, hfHitsDelta: h.hfHits.length - hitsBefore };
    });
  } finally {
    try {
      await h.cleanup();
    } catch {
      /* ignore */
    }
    try {
      if (hfServer) hfServer.close();
    } catch {
      /* ignore */
    }
  }

  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.filter((r) => r.status === 'failed').length;
  console.log(`\n结果：通过 ${passed}，失败 ${failed}（共 ${results.length}）`);
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify({ suite: 'orchestrator write-gate approval E2E (Electron)', at: new Date().toISOString(), electron: H.ELECTRON_BIN, passed, failed, total: results.length, shotsDir: SHOTS, tests: results }, null, 2), 'utf8');
  console.log(`结果已写入 ${OUT_FILE}`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('E2E 脚本异常：', err);
  process.exit(1);
});