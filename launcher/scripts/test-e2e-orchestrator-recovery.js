'use strict';
/**
 * v4.7.0 P1-A 恢复入口与 UI · Electron 端到端验证（真实主进程 + preload + 渲染层 + Mock HF）
 *
 * 隔离：临时 userData/modelsDir + 随机端口 + 本地 Mock HF（与 P0-② 同一 harness）。
 * 覆盖：
 *   P1 重启后落在「新对话」也能从账本找回无卡片待确认（Mini 仓库）→ 面板批准 → verified + 落盘 + 会话卡回填
 *   P2 另一待确认（Text 仓库）→ 面板拒绝 → rejected、0 attempt、0 文件请求；对账接口对 awaiting fail-closed
 *   P3 伪造 crashed-dispatched → 账本 ambiguous → 重启不重发；面板/卡片都有「对账 / 交人工」；卡片对账 → unknown 仍待核对
 *   P4 面板「交人工」→ handoff：无执行按钮、原因可见、卡片同步只读；再次重启仍只读且不重发
 *   P5 对账 not_committed 且次数用尽 → failed；失败项从入口与面板移除，仅剩既有人工处理只读项；卡片 failed
 *   P6 账本损坏 → 入口错误态 + 面板错误 + 重试按钮，无任何执行入口
 *
 * 用法：node scripts/test-e2e-orchestrator-recovery.js [--out=...] [--shots=...]
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const H = require('./e2e-harness-v44.js');

const ROOT = path.resolve(__dirname, '..');
const argOut = process.argv.find((a) => a.startsWith('--out='));
const argShots = process.argv.find((a) => a.startsWith('--shots='));
const OUT_FILE = argOut ? path.resolve(argOut.slice('--out='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.7.0', 'p1-a-recovery', 'e2e.json');
const SHOTS = argShots ? path.resolve(argShots.slice('--shots='.length)) : path.resolve(path.dirname(OUT_FILE), 'shots');

const { sleep, getFreePort, startMockHfServer, Harness, switchAgentViaMenu, resetComposer, assistantCount } = H;

const MINI_REPO = 'MockLab/Mini-GGUF';
const MINI_FILE = 'Mini-Q4_K_M.gguf';
const MINI_SIZE = 8192;
const TEXT_REPO = 'MockLab/Text-Model-GGUF';
const TEXT_FILE = 'Text-Model-Q4_K_M.gguf';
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
  return h.cdp.eval(cardExpr(opId, `return {
    phase: c.dataset.apPhase,
    text: (c.textContent || '').replace(/\\s+/g, ' ').trim(),
    buttons: Array.from(c.querySelectorAll('[data-ap-act]')).map((b) => ({ act: b.dataset.apAct, label: b.textContent, disabled: b.disabled })),
    resolveButtons: Array.from(c.querySelectorAll('[data-ap-resolve]')).map((b) => ({ act: b.dataset.apResolve, label: (b.textContent || '').trim(), disabled: b.disabled })),
    timer: (c.querySelector('[data-ap-expires]') || {}).textContent || '',
    dim: c.classList.contains('is-dim')
  };`));
}
async function openSavedConv(h, matchText) {
  await waitForNode(() => h.cdp.eval(`(() => { const items = Array.from(document.querySelectorAll('.conv-item')); const el = items.find((x) => (x.textContent || '').includes(${JSON.stringify(matchText)})) || items[0]; if (!el) return false; el.click(); return true; })()`), 10000, '打开已保存会话');
  await sleep(500);
}
function readPanelExpr() {
  return `(() => {
    const modal = document.getElementById('recoveryModal');
    const open = !!modal && !modal.hidden;
    const entry = document.getElementById('rvEntry');
    const items = Array.from(document.querySelectorAll('#recoveryBody .rv-item')).map((el) => ({
      kind: el.dataset.rvItem || '',
      op: el.dataset.rvOp || '',
      status: el.dataset.rvStatus || '',
      text: (el.textContent || '').replace(/\\s+/g, ' ').trim(),
      buttons: Array.from(el.querySelectorAll('[data-rv-act]')).map((b) => ({ act: b.dataset.rvAct, label: (b.textContent || '').trim(), disabled: !!b.disabled })),
      hasTimer: !!el.querySelector('[data-ap-expires]')
    }));
    const errEl = document.querySelector('#recoveryBody .rv-empty.is-error');
    return {
      open,
      entryHidden: !entry || entry.hidden,
      entryCount: (document.getElementById('rvEntryCount') || {}).textContent || '',
      entrySub: (document.getElementById('rvEntrySub') || {}).textContent || '',
      entryTone: (entry && entry.dataset.rvTone) || '',
      items,
      errText: errEl ? (errEl.textContent || '').replace(/\\s+/g, ' ').trim() : '',
      errorItems: document.querySelectorAll('#recoveryBody .rv-empty.is-error').length,
      bodyText: ((document.getElementById('recoveryBody') || {}).textContent || '').replace(/\\s+/g, ' ').trim(),
      title: (document.getElementById('chatHeadTitle') || {}).textContent || ''
    };
  })()`;
}
async function readPanel(h) {
  return h.cdp.eval(readPanelExpr());
}
async function waitEntry(h, pred, timeout = 8000, label = '恢复入口满足条件') {
  return waitForNode(async () => {
    const p = await readPanel(h);
    return pred(p) ? p : null;
  }, timeout, label);
}
async function openPanel(h) {
  await h.cdp.eval(`(() => { const e = document.getElementById('rvEntry'); if (!e || e.hidden) return false; e.click(); return true; })()`);
  await waitForNode(() => h.cdp.eval(`(() => { const m = document.getElementById('recoveryModal'); return !!m && !m.hidden; })()`), 4000, '恢复面板打开');
  await sleep(450);
  return readPanel(h);
}
async function closePanel(h) {
  await h.cdp.eval(`(() => { const b = document.getElementById('btnRecoveryClose'); if (b && !b.disabled) b.click(); })()`);
  await waitForNode(() => h.cdp.eval(`(() => { const m = document.getElementById('recoveryModal'); return !m || m.hidden; })()`), 3000, '恢复面板关闭');
  await sleep(120);
}
async function clickPanelAct(h, act, opId) {
  const r = await h.cdp.eval(`(() => {
    const item = document.querySelector('#recoveryBody .rv-item[data-rv-op=' + JSON.stringify(${JSON.stringify(opId)}) + ']');
    if (!item) return 'NO_ITEM';
    const b = item.querySelector('[data-rv-act=' + JSON.stringify(${JSON.stringify(act)}) + ']');
    if (!b) return 'NO_BTN';
    if (b.disabled) return 'DISABLED';
    b.click();
    return 'OK';
  })()`);
  assert.strictEqual(r, 'OK', `面板项 ${opId} 无法点击 ${act}：${r}`);
}
function fabricateAmbiguous(lp, opId) {
  const led = readLedger(lp);
  const op = led.operations[opId];
  assert(op, `账本缺少操作 ${opId}`);
  const apr = op.approvals && op.approvals[op.approvals.length - 1];
  assert(apr, `操作 ${opId} 缺少审批记录`);
  op.status = 'ambiguous';
  apr.status = 'approved';
  apr.decidedAt = Date.now();
  const err = { name: 'CrashInFlight', code: 'CRASH_IN_FLIGHT', message: '进程在等待工具响应期间中断，结果未知，需对账', sent: true, retryable: false };
  op.attempts = [{ attemptId: 'att_e2e_crash_' + Date.now(), n: 1, status: 'ambiguous', idempotencyKey: op.operationId, startedAt: Date.now() - 4000, finishedAt: Date.now() - 1500, error: err }];
  op.lastError = err;
  op.reconciliation = null;
  op.updatedAt = Date.now();
  fs.writeFileSync(lp, JSON.stringify(led, null, 2), 'utf8');
}

async function main() {
  const h = new Harness();
  const results = [];
  fs.mkdirSync(SHOTS, { recursive: true });
  console.log('P1-A orchestrator recovery entry E2E (Electron + Mock HF)');
  console.log(`tmp=${h.base}`);
  const lp = () => ledgerPathOf(h.userData);
  const fileHits = (repo) => h.hfHits.filter((x) => x.includes('/resolve/main/') && (!repo || x.includes(`/${repo}/resolve/main/`)));

  let hfServer = null;
  async function check(name, fn) {
    const t0 = Date.now();
    try {
      const detail = await fn();
      results.push({ name, status: 'passed', durationMs: Date.now() - t0, detail: detail === undefined ? '' : typeof detail === 'string' ? detail : JSON.stringify(detail) });
      console.log(`  ok  ${name}${detail !== undefined ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 260) : ''}`);
    } catch (e) {
      const msg = (e && e.message) || String(e);
      results.push({ name, status: 'failed', durationMs: Date.now() - t0, detail: e && e.stack ? e.stack.split('\n').slice(0, 6).join('\n       ') : msg });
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
    // P1：重启落在新对话 → 从账本找回待确认并批准
    let p1Op = null;
    await check('P1 重启后新对话从账本找回无卡片待确认：入口显示待确认 1 → 面板批准 → verified + 落盘 8192B + 会话卡回填', async () => {
      await sendToolTurn(h, MINI_TURN);
      const op = await waitForNode(() => latestOp(lp(), (x) => x.tool === 'hf-download' && x.args.repoId === MINI_REPO && x.status === 'awaiting-approval') || null, 6000, 'P1 账本 awaiting-approval');
      p1Op = op;
      await waitCardPhase(h, op.operationId, 'awaiting', 6000, 'P1 卡片 awaiting');
      assert.strictEqual(h.hfHits.filter((x) => x.includes('/resolve/main/')).length, 0, '批准前不得有文件请求');
      // 同会话内入口也应出现（事件驱动刷新）
      const p0 = await waitEntry(h, (p) => !p.entryHidden && p.entryCount === '1' && p.entrySub.includes('待确认 1'), 5000, 'P1 入口显示待确认 1');
      assert.strictEqual(p0.entryTone, 'action');
      // 正常关窗重启：让 Chromium 干净落盘 localStorage 会话快照（强杀时落盘时序会抖动，曾致 P1 会话卡回退为占位）；
      // 重启后仍落「新对话」，DOM 没有任何审批卡，入口只能来自账本，再点开保存会话核对卡片回填。
      await h.closeWindow();
      await sleep(250);
      await h.launchSession('main');
      await sleep(450);
      // 重启后默认落在「新对话」：当前 DOM 没有任何审批卡，入口只能来自账本
      const st = await waitEntry(h, (p) => !p.entryHidden && p.entryCount === '1' && p.entrySub.includes('待确认 1') && p.entryTone === 'action', 8000, 'P1 重启后入口显示待确认 1');
      assert.strictEqual(st.title, '新对话', `重启后应落在新对话，实际 ${st.title}`);
      assert.strictEqual(await h.cdp.eval(`document.querySelectorAll('.tool-card[data-ap-phase]').length`), 0, '新对话 DOM 中不应有审批卡');
      const p = await openPanel(h);
      assert.strictEqual(p.open, true);
      assert.strictEqual(p.items.length, 1, JSON.stringify(p.items));
      const it = p.items[0];
      assert.strictEqual(it.kind, 'approval');
      assert.strictEqual(it.op, op.operationId);
      assert.strictEqual(it.status, 'awaiting-approval');
      assert(it.text.includes('开始下载模型文件') && it.text.includes(MINI_REPO) && it.text.includes(MINI_FILE), `面板项应展示标题与仓库/文件：${it.text.slice(0, 160)}`);
      assert(it.buttons.some((b) => b.act === 'approve' && b.label === '批准并下载' && !b.disabled), JSON.stringify(it.buttons));
      assert(it.buttons.some((b) => b.act === 'reject' && b.label === '拒绝' && !b.disabled), JSON.stringify(it.buttons));
      assert.strictEqual(it.hasTimer, true, '待确认项应显示倒计时');
      await h.cdp.shot(path.join(SHOTS, '01-panel-approval-from-ledger.png'));
      await clickPanelAct(h, 'approve', op.operationId);
      const done = await waitForNode(() => {
        const o = readLedger(lp()).operations[op.operationId];
        return o && o.status === 'verified' ? o : null;
      }, 20000, 'P1 面板批准后账本 verified');
      assert.strictEqual(done.approvals[0].status, 'approved');
      assert.strictEqual(done.attempts.length, 1, '跨重启批准只执行一次');
      assert(done.result && /^hf_/.test(done.result.taskId), '应带 taskId');
      await waitForNode(() => fs.existsSync(path.join(h.modelsDir, MINI_FILE)) && fs.statSync(path.join(h.modelsDir, MINI_FILE)).size === MINI_SIZE, 12000, 'P1 目标文件落盘 8192B');
      assert(fileHits(MINI_REPO).length >= 1, '批准后应有文件请求');
      await waitEntry(h, (q) => q.entryHidden === true && q.open === true && q.items.length === 0 && q.bodyText.includes('没有待处理操作'), 8000, 'P1 批准后面板清空且入口隐藏');
      await h.cdp.shot(path.join(SHOTS, '02-panel-empty-after-approved.png'));
      await closePanel(h);
      await openSavedConv(h, '帮我下载');
      const view = await waitCardPhase(h, op.operationId, 'verified', 8000, 'P1 会话卡回填 verified');
      assert(view.text.includes('已完成'), view.text.slice(0, 120));
      assert.strictEqual(view.buttons.length, 0);
      return { operationId: op.operationId, taskId: done.result.taskId, attempts: done.attempts.length, fileHits: fileHits(MINI_REPO).length };
    });

    // ---------------------------------------------------------------
    // P2：重启从账本找回待确认并拒绝；对账接口对 awaiting fail-closed
    await check('P2 重启后从账本找回待确认（Text 仓库）→ 对账接口对 awaiting 返回 NOT_RECONCILABLE（不执行）→ 面板拒绝 → rejected、0 attempt、0 文件请求', async () => {
      await switchAgentViaMenu(h, 'model-scout');
      await sendToolTurn(h, TEXT_TURN);
      const op = await waitForNode(() => latestOp(lp(), (x) => x.tool === 'hf-download' && x.args.repoId === TEXT_REPO && x.status === 'awaiting-approval') || null, 6000, 'P2 账本 awaiting-approval');
      await waitCardPhase(h, op.operationId, 'awaiting', 6000, 'P2 卡片 awaiting');
      await h.closeWindow();
      await sleep(250);
      await h.launchSession('main');
      await sleep(450);
      const st = await waitEntry(h, (p) => !p.entryHidden && p.entryCount === '1' && p.entrySub.includes('待确认 1'), 8000, 'P2 重启后入口待确认 1');
      assert.strictEqual(st.title, '新对话');
      const p = await openPanel(h);
      assert.strictEqual(p.items.length, 1);
      assert.strictEqual(p.items[0].op, op.operationId);
      assert.strictEqual(p.items[0].kind, 'approval');
      // 对账接口对非 ambiguous fail-closed（渲染层直接调 IPC 也不得绕过）
      const bad = await h.cdp.eval(`window.launcher.orchestrator.reconcileOperation(${JSON.stringify(op.operationId)})`);
      assert.strictEqual(bad.ok, false, JSON.stringify(bad));
      assert.strictEqual(bad.code, 'NOT_RECONCILABLE');
      const badHand = await h.cdp.eval(`window.launcher.orchestrator.handoffOperation(${JSON.stringify(op.operationId)})`);
      assert.strictEqual(badHand.ok, false, JSON.stringify(badHand));
      assert.strictEqual(badHand.code, 'NOT_HANDOFFABLE');
      assert.strictEqual(readLedger(lp()).operations[op.operationId].status, 'awaiting-approval', '被拒请求不得改账本');
      assert.strictEqual(fileHits(TEXT_REPO).length, 0);
      await clickPanelAct(h, 'reject', op.operationId);
      const rej = await waitForNode(() => {
        const o = readLedger(lp()).operations[op.operationId];
        return o && o.status === 'rejected' ? o : null;
      }, 8000, 'P2 面板拒绝后账本 rejected');
      assert.strictEqual(rej.approvals[0].status, 'rejected');
      assert.strictEqual(rej.attempts.length, 0, '拒绝不得派发 attempt');
      assert.strictEqual(fileHits(TEXT_REPO).length, 0, '被拒绝仓库不得产生文件请求');
      await waitEntry(h, (q) => q.entryHidden === true && q.open === true && q.items.length === 0, 8000, 'P2 拒绝后入口隐藏且面板清空');
      await closePanel(h);
      await openSavedConv(h, '帮我下载');
      const view = await waitCardPhase(h, op.operationId, 'rejected', 8000, 'P2 会话卡 rejected');
      assert(view.text.includes('已拒绝') && view.text.includes('未执行任何操作'), view.text.slice(0, 140));
      assert.strictEqual(view.buttons.length, 0);
      return { operationId: op.operationId, rejected: true };
    });

    // ---------------------------------------------------------------
    // P3：伪造 crashed-dispatched → ambiguous → 重启不重发 → 卡片对账 unknown
    let p3Op = null;
    await check('P3 账本 ambiguous（crashed-dispatched）重启不重发：入口待核对 1、面板/卡片都有「对账/交人工」；卡片对账 → unknown 仍待核对且 0 新请求', async () => {
      await switchAgentViaMenu(h, 'model-scout');
      await sendToolTurn(h, TEXT_TURN);
      const op = await waitForNode(() => latestOp(lp(), (x) => x.tool === 'hf-download' && x.args.repoId === TEXT_REPO && x.status === 'awaiting-approval') || null, 6000, 'P3 账本 awaiting-approval');
      p3Op = op;
      await waitCardPhase(h, op.operationId, 'awaiting', 6000, 'P3 卡片 awaiting');
      await h.closeWindow();
      await sleep(250);
      fabricateAmbiguous(lp(), op.operationId);
      fs.writeFileSync(path.join(h.modelsDir, TEXT_FILE + '.part'), Buffer.alloc(4096, 1)); // 仅有 .part → reconcile 判 unknown
      const textHitsBefore = fileHits(TEXT_REPO).length;
      await h.launchSession('main');
      await sleep(450);
      const st = await waitEntry(h, (p) => !p.entryHidden && p.entryCount === '1' && p.entrySub.includes('待核对 1') && p.entryTone === 'action', 8000, 'P3 入口显示待核对 1');
      assert.strictEqual(st.title, '新对话');
      await sleep(1200);
      const led = readLedger(lp()).operations[op.operationId];
      assert.strictEqual(led.status, 'ambiguous', '启动恢复不得改变 ambiguous 终态');
      assert.strictEqual(led.attempts.length, 1, '重启不得追加 attempt');
      assert.strictEqual(fileHits(TEXT_REPO).length, textHitsBefore, '重启恢复不得产生新请求');
      assert.strictEqual(fileHits(TEXT_REPO).length, 0, 'Text 仓库自始至终 0 文件请求');

      const p = await openPanel(h);
      assert.strictEqual(p.items.length, 1, JSON.stringify(p.items));
      const it = p.items[0];
      assert.strictEqual(it.kind, 'ambiguous');
      assert.strictEqual(it.op, op.operationId);
      assert.strictEqual(it.status, 'ambiguous');
      assert(it.text.includes('结果') || it.text.includes('CRASH_IN_FLIGHT') || it.text.includes('中断'), `应展示原因：${it.text.slice(0, 160)}`);
      assert(it.buttons.some((b) => b.act === 'reconcile' && !b.disabled), JSON.stringify(it.buttons));
      assert(it.buttons.some((b) => b.act === 'handoff' && !b.disabled), JSON.stringify(it.buttons));
      assert.strictEqual(it.buttons.some((b) => b.act === 'approve' || b.act === 'reject'), false, '待核对项不得提供批准/拒绝');
      await h.cdp.shot(path.join(SHOTS, '03-panel-ambiguous.png'));
      await closePanel(h);

      await openSavedConv(h, '帮我下载');
      const v0 = await waitCardPhase(h, op.operationId, 'ambiguous', 8000, 'P3 会话卡 ambiguous');
      assert(v0.text.includes('结果待核对'), v0.text.slice(0, 140));
      assert(v0.resolveButtons.some((b) => b.act === 'reconcile' && b.label === '对账' && !b.disabled), JSON.stringify(v0.resolveButtons));
      assert(v0.resolveButtons.some((b) => b.act === 'handoff' && b.label === '交人工' && !b.disabled), JSON.stringify(v0.resolveButtons));
      assert.strictEqual(v0.buttons.length, 0, 'ambiguous 卡片不得有批准/拒绝');
      await h.cdp.shot(path.join(SHOTS, '04-card-ambiguous.png'));

      // 卡片「对账」→ 只读 reconcile → unknown 仍 ambiguous
      const clickRes = await h.cdp.eval(cardExpr(op.operationId, `const b = c.querySelector('[data-ap-resolve="reconcile"]'); if (!b) return 'NO_BTN'; b.click(); return 'OK';`));
      assert.strictEqual(clickRes, 'OK');
      const rec = await waitForNode(() => {
        const o = readLedger(lp()).operations[op.operationId];
        return o && o.reconciliation && o.reconciliation.status === 'unknown' ? o : null;
      }, 8000, 'P3 对账 reconciliation=unknown');
      assert.strictEqual(rec.status, 'ambiguous');
      assert.strictEqual(rec.attempts.length, 1);
      assert.strictEqual(fileHits(TEXT_REPO).length, 0, '对账不得产生文件请求');
      const v1 = await waitCardPhase(h, op.operationId, 'ambiguous', 5000, 'P3 对账后卡片仍 ambiguous');
      assert(v1.resolveButtons.every((b) => b.disabled === false), '对账仍无法确认后按钮应恢复可用：' + JSON.stringify(v1.resolveButtons));
      const p1 = await readPanel(h); // 面板若未开则只读
      assert.strictEqual(p1.open, false);
      void p1;
      return { operationId: op.operationId, reconciliation: rec.reconciliation.status, attempts: rec.attempts.length };
    });

    // ---------------------------------------------------------------
    // P4：面板交人工 → handoff 只读；重启后仍只读且不重发
    await check('P4 面板「交人工」→ handoff：原因可见、无执行按钮、卡片同步只读；再次重启仍只读且 0 新请求', async () => {
      assert(p3Op, 'P3 未拿到操作');
      const opId = p3Op.operationId;
      await waitEntry(h, (p) => !p.entryHidden && p.entryCount === '1' && p.entrySub.includes('待核对 1'), 6000, 'P4 入口待核对 1');
      const p0 = await openPanel(h);
      assert.strictEqual(p0.items.length, 1);
      assert.strictEqual(p0.items[0].kind, 'ambiguous');
      assert(p0.items[0].text.includes('上次对账'), `面板应显示上次对账：${p0.items[0].text.slice(0, 180)}`);
      await clickPanelAct(h, 'handoff', opId);
      const hand = await waitForNode(() => {
        const o = readLedger(lp()).operations[opId];
        return o && o.status === 'handoff' ? o : null;
      }, 8000, 'P4 账本转 handoff');
      assert.strictEqual(hand.attempts.length, 1);
      assert.strictEqual(fileHits(TEXT_REPO).length, 0);
      assert.strictEqual(hand.reconciliation && hand.reconciliation.status, 'unknown', '交人工保留上次对账记录');
      const p = await waitEntry(h, (q) => q.open === true && q.items.length === 1 && q.items[0].kind === 'handoff' && q.items[0].op === opId && q.entrySub.includes('人工处理 1') && q.entryTone === 'info', 8000, 'P4 面板转已转人工且入口为只读样式');
      const it = p.items[0];
      assert.strictEqual(it.buttons.length, 0, 'handoff 项不得有任何执行按钮：' + JSON.stringify(it.buttons));
      assert(it.text.includes('原因：') && it.text.includes('永不自动执行'), it.text.slice(0, 200));
      assert(it.text.includes('进程在等待工具响应期间中断') || it.text.includes('CRASH_IN_FLIGHT'), `应展示原因：${it.text.slice(0, 200)}`);
      await h.cdp.shot(path.join(SHOTS, '05-panel-handoff-readonly.png'));
      // 卡片同步为 handoff 只读
      const v = await waitCardPhase(h, opId, 'handoff', 8000, 'P4 会话卡 handoff');
      assert(v.text.includes('需人工处理') || v.text.includes('人工处理'), v.text.slice(0, 140));
      assert.strictEqual(v.resolveButtons.length, 0, 'handoff 卡片不得有对账/交人工按钮');
      assert.strictEqual(v.buttons.length, 0, 'handoff 卡片不得有批准/拒绝按钮');
      // 幂等：对已转人工再调 IPC 只返回 alreadySettled
      const again = await h.cdp.eval(`window.launcher.orchestrator.handoffOperation(${JSON.stringify(opId)})`);
      assert.strictEqual(again.ok, true, JSON.stringify(again));
      assert.strictEqual(again.alreadySettled, true);
      // 再次重启：仍只读、不执行、不重发
      await h.closeWindow();
      await sleep(350);
      await h.launchSession('main');
      await sleep(500);
      const st2 = await waitEntry(h, (q) => !q.entryHidden && q.entryCount === '1' && q.entrySub.includes('人工处理 1'), 8000, 'P4 重启后入口人工处理 1');
      assert.strictEqual(st2.title, '新对话');
      const p2 = await openPanel(h);
      assert.strictEqual(p2.items.length, 1);
      assert.strictEqual(p2.items[0].kind, 'handoff');
      assert.strictEqual(p2.items[0].buttons.length, 0);
      await closePanel(h);
      assert.strictEqual(readLedger(lp()).operations[opId].status, 'handoff');
      assert.strictEqual(readLedger(lp()).operations[opId].attempts.length, 1, '重启后 handoff 不得再执行');
      assert.strictEqual(fileHits(TEXT_REPO).length, 0);
      return { operationId: opId, status: 'handoff', restartsKeptReadOnly: true };
    });

    // ---------------------------------------------------------------
    // P5：对账 not_committed 且次数用尽 → failed
    await check('P5 对账 not_committed（无任务/无成品/无 .part）→ failed（NOT_COMMITTED_ATTEMPTS_EXHAUSTED）；失败项从入口与面板移除、仅剩既有人工处理只读项、卡片 failed、0 请求', async () => {
      await openSavedConv(h, '帮我下载');
      await switchAgentViaMenu(h, 'model-scout');
      await sendToolTurn(h, TEXT_TURN);
      const op = await waitForNode(() => latestOp(lp(), (x) => x.tool === 'hf-download' && x.args.repoId === TEXT_REPO && x.status === 'awaiting-approval') || null, 6000, 'P5 账本 awaiting-approval');
      await waitCardPhase(h, op.operationId, 'awaiting', 6000, 'P5 卡片 awaiting');
      await h.closeWindow();
      await sleep(250);
      fabricateAmbiguous(lp(), op.operationId);
      const part = path.join(h.modelsDir, TEXT_FILE + '.part');
      if (fs.existsSync(part)) fs.unlinkSync(part);
      const finalFp = path.join(h.modelsDir, TEXT_FILE);
      assert.strictEqual(fs.existsSync(finalFp), false);
      await h.launchSession('main');
      await sleep(450);
      // P4 留下的 handoff 仍在账本：此时总计数 2（待核对 1 · 人工处理 1）
      const st = await waitEntry(h, (p) => !p.entryHidden && p.entryCount === '2' && p.entrySub.includes('待核对 1') && p.entrySub.includes('人工处理 1'), 8000, 'P5 入口待核对 1（另有 P4 留下的 1 项已转人工）');
      assert.strictEqual(st.title, '新对话');
      const p = await openPanel(h);
      assert(p.items.some((i) => i.kind === 'handoff' && i.op === p3Op.operationId), '应仍列出 P4 的 handoff 只读项：' + JSON.stringify(p.items.map((i) => [i.kind, i.op])));
      const ambItem = p.items.find((i) => i.op === op.operationId);
      assert(ambItem && ambItem.kind === 'ambiguous', '应出现新的待核对项：' + JSON.stringify(p.items.map((i) => [i.kind, i.op])));
      await clickPanelAct(h, 'reconcile', op.operationId);
      const failed = await waitForNode(() => {
        const o = readLedger(lp()).operations[op.operationId];
        return o && o.status === 'failed' ? o : null;
      }, 8000, 'P5 对账后账本 failed');
      assert.strictEqual(failed.lastError && failed.lastError.code, 'NOT_COMMITTED_ATTEMPTS_EXHAUSTED', JSON.stringify(failed.lastError));
      assert.strictEqual(failed.attempts.length, 1, '不得重试');
      assert.strictEqual(fileHits(TEXT_REPO).length, 0);
      // 失败项从待处理移除；只剩 P4 的 handoff 只读项（入口 tone=info，计数 1）
      await waitEntry(h, (q) => q.open === true && q.items.length === 1 && q.items[0].kind === 'handoff' && q.items[0].op === p3Op.operationId && q.entryCount === '1' && q.entrySub.includes('人工处理 1') && q.entryTone === 'info', 8000, 'P5 失败项移除、仅剩人工处理只读项');
      const after = await readPanel(h);
      assert(!after.bodyText.includes('没有待处理操作'), '仍有人工处理项时不应显示空态');
      await closePanel(h);
      await openSavedConv(h, '帮我下载');
      const v = await waitCardPhase(h, op.operationId, 'failed', 8000, 'P5 会话卡 failed');
      assert(v.text.includes('执行失败') && v.text.includes('对账确认未提交'), v.text.slice(0, 160));
      assert.strictEqual(v.buttons.length, 0);
      assert.strictEqual(v.resolveButtons.length, 0);
      return { operationId: op.operationId, errorCode: failed.lastError.code, attempts: failed.attempts.length };
    });

    // ---------------------------------------------------------------
    // P6：账本损坏 → 入口错误态 + 面板错误 + 重试
    await check('P6 账本损坏 → 入口显示错误态（编排层不可用）→ 面板错误提示 + 重试按钮，无任何执行入口，损坏账本字节不变', async () => {
      await h.closeWindow();
      fs.writeFileSync(lp(), '{broken-ledger-json', 'utf8');
      const before = fs.readFileSync(lp());
      await h.launchSession('main');
      await sleep(500);
      const st = await waitEntry(h, (p) => !p.entryHidden && p.entryTone === 'error' && p.entrySub.includes('编排层不可用'), 8000, 'P6 入口错误态');
      assert.strictEqual(st.entryCount, '!');
      const p = await openPanel(h);
      assert.strictEqual(p.errorItems, 1, JSON.stringify(p));
      assert(p.errText.includes('无法读取编排账本'), p.errText);
      assert(p.errText.includes('重试'), p.errText);
      assert.strictEqual(p.items.length, 0);
      // 面板里除「重试」外没有任何动作按钮
      const acts = await h.cdp.eval(`Array.from(document.querySelectorAll('#recoveryBody [data-rv-act]')).map((b) => b.dataset.rvAct)`);
      assert.deepStrictEqual(acts, ['retry'], '账本不可用时面板只能有重试按钮');
      const apBtns = await h.cdp.eval(`document.querySelectorAll('[data-ap-act],[data-ap-resolve]').length`);
      assert.strictEqual(apBtns, 0);
      await h.cdp.shot(path.join(SHOTS, '06-panel-unavailable.png'));
      // 重试仍失败但保持错误态不崩溃
      await h.cdp.eval(`(() => { const b = document.querySelector('#recoveryBody [data-rv-act="retry"]'); if (b) b.click(); })()`);
      await sleep(500);
      const p2 = await readPanel(h);
      assert.strictEqual(p2.errorItems, 1);
      assert(fs.readFileSync(lp()).equals(before), '损坏账本不得被改写/清空');
      await h.closeWindow();
      fs.writeFileSync(lp(), JSON.stringify({ version: 1, operations: {} }, null, 2), 'utf8');
      return { error: st.entrySub, errorPanel: true };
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
  fs.writeFileSync(OUT_FILE, JSON.stringify({ suite: 'orchestrator recovery entry E2E (Electron)', at: new Date().toISOString(), electron: H.ELECTRON_BIN, passed, failed, total: results.length, shotsDir: SHOTS, tests: results }, null, 2), 'utf8');
  console.log(`结果已写入 ${OUT_FILE}`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('E2E 脚本异常：', err);
  process.exit(1);
});