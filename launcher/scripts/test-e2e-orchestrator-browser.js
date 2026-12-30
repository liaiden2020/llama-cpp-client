'use strict';
/**
 * v4.7.0 P1-B 浏览器自动化接入 · Electron 端到端验证（真实主进程 + preload + 渲染层 + 真实 Chrome + 本地 HTTP fixture）
 *
 * 隔离：临时 userData + 随机端口 + 本地 fixture + Mock HF（与既有 E2E 共用 harness）。
 * 覆盖：
 *   E2E-1 打开网页 → 快照卡（URL/标题/可见元素/固定安全说明），0 POST，账本 browser-open verified
 *   E2E-2 重新观察 → 新快照卡，账本 browser-observe verified
 *   E2E-3 提交表单 → 审批卡 awaiting（危险徽标）→ 批准 → verified；审批前 0 POST、0 attempt；批准后恰 1 POST 字段正确
 *   E2E-4 拒绝 → rejected；0 POST、无按钮残留；卡片文案为浏览器语义
 *   E2E-5 点击后无成功标记 → handoff(VERIFY_FAILED)；浏览器文案不含「下载」；待人工分区出现；不重试
 *   E2E-6 awaiting 关闭重启 → 待处理 1 → 面板「浏览器 · 提交表单」→ 面板批准 → verified 恰 1 次新 POST
 *   E2E-7 伪造 ambiguous + 对账页命中 → 面板待核对 → 对账 → committed → verified；0 新 POST
 *   E2E-8 无对账规格 → 对账 unknown 仍待核对 → 交人工 handoff 只读；0 新 POST
 *   E2E-9 账本损坏 fail-closed：侧栏错误态、工具错误「编排层不可用」，fixture 0 新请求
 *   E2E-10 提交表单缺按钮 → 纯文本错误 + 模板，无审批卡、不写账本
 *
 * 用法：node scripts/test-e2e-orchestrator-browser.js [--out=...] [--shots=...]
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const H = require('./e2e-harness-v44.js');

const ROOT = path.resolve(__dirname, '..');
const argOut = process.argv.find((a) => a.startsWith('--out='));
const argShots = process.argv.find((a) => a.startsWith('--shots='));
const argOnly = process.argv.find((a) => a.startsWith('--only='));
const ONLY = argOnly ? argOnly.slice('--only='.length).split(',').map((s) => s.trim()).filter(Boolean) : [];
const OUT_FILE = argOut ? path.resolve(argOut.slice('--out='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.7.0', 'p1-b-browser', 'e2e.json');
const SHOTS = argShots ? path.resolve(argShots.slice('--shots='.length)) : path.resolve(path.dirname(OUT_FILE), 'shots');

const { sleep, getFreePort, startMockHfServer, Harness, switchAgentViaMenu, resetComposer, assistantCount } = H;

// ----------------------------------------------------------------------
// 本地 fixture
// ----------------------------------------------------------------------

const FORM_PAGES = {
  form: { title: '表单页', marker: '提交成功' },
  nomarker: { title: '无标记页', marker: '已收到，无标记' }
};

function makeFormHtml(pageKey) {
  const cfg = FORM_PAGES[pageKey];
  return `<!doctype html><html><head><meta charset="utf-8"><title>${cfg.title}</title></head>
<body>
  <h1>${cfg.title}</h1>
  <form id="f">
    <input placeholder="姓名" name="name">
    <input placeholder="留言" name="note">
    <select aria-label="城市"><option value="">请选择</option><option value="西安">西安</option><option value="北京">北京</option></select>
    <input placeholder="备注" value="SECRET_PREFILL">
    <input type="password" placeholder="密码" value="SECRET_PW">
    <input type="hidden" name="hiddenfield" value="SECRET_HIDDEN">
    <button type="button" id="btn">提交</button>
  </form>
  <div id="status"></div>
  <script>
    document.getElementById('btn').addEventListener('click', function () {
      var f = document.getElementById('f');
      fetch('/api/submit', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ page: ${JSON.stringify(pageKey)}, name: f.querySelector('input[name=name]').value, note: f.querySelector('input[name=note]').value, city: f.querySelector('select').value })
      }).then(function (r) { return r.json(); }).then(function (d) { document.getElementById('status').textContent = d.marker || ''; });
    });
  </script>
</body></html>`;
}

function startFixture() {
  const state = { posts: [], clicks: 0, requests: 0 };
  const server = http.createServer((req, res) => {
    state.requests += 1;
    const u = new URL(req.url, 'http://127.0.0.1');
    const sendHtml = (html, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    };
    const sendJson = (obj) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'POST' && u.pathname === '/api/submit') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let data = {};
        try { data = JSON.parse(body || '{}'); } catch { data = {}; }
        state.posts.push({ page: data.page || '', name: data.name || '', note: data.note || '', city: data.city || '', at: Date.now() });
        const cfg = FORM_PAGES[data.page] || FORM_PAGES.form;
        sendJson({ ok: true, marker: cfg.marker || '' });
      });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/click') {
      state.clicks += 1;
      req.resume();
      req.on('end', () => sendJson({ ok: true }));
      return;
    }
    if (u.pathname === '/form' || u.pathname === '/nomarker') return sendHtml(makeFormHtml(u.pathname.slice(1)));
    if (u.pathname === '/status') {
      const name = u.searchParams.get('name') || '';
      const hits = state.posts.filter((p) => p.name === name).length;
      const text = hits > 0 ? `已收到 ${name}（共 ${hits} 次）` : `未收到 ${name}`;
      return sendHtml(`<!doctype html><html><head><meta charset="utf-8"><title>对账页</title></head><body><h1>对账页</h1><div id="s">${text}</div></body></html>`);
    }
    sendHtml('not found', 404);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, state }));
  });
}

// ----------------------------------------------------------------------
// 账本 / UI 辅助
// ----------------------------------------------------------------------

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
  await h.cdp.waitFor(
    `document.querySelectorAll('#msgStream .msg-assistant').length > ${prev} && !document.querySelector('.tool-card.is-pending') && !document.querySelector('#msgStream .msg-assistant.is-streaming')`,
    { timeout, interval: 120, label: `工具回合完成: ${text.split('\n')[0]}` }
  );
  await sleep(350);
}
function cardExpr(opId, expr) {
  return `(() => { const c = document.querySelector('.tool-card[data-op=' + JSON.stringify(${JSON.stringify(opId)}) + ']'); if (!c) return null; ${expr} })()`;
}
async function waitCardPhase(h, opId, phase, timeout = 12000, label = '') {
  await waitForNode(() => h.cdp.eval(cardExpr(opId, `return (c.dataset.apPhase || '') === ${JSON.stringify(phase)};`)).then((v) => v === true), timeout, label || `卡片 ${opId} 进入 ${phase}`);
  return h.cdp.eval(cardExpr(opId, `return {
    phase: c.dataset.apPhase,
    text: (c.textContent || '').replace(/\\s+/g, ' ').trim(),
    title: ((c.querySelector('.ap-title') || {}).textContent || '').trim(),
    pill: ((c.querySelector('.ap-pill') || {}).textContent || '').trim(),
    pillBad: !!c.querySelector('.ap-pill.pill-bad'),
    buttons: Array.from(c.querySelectorAll('[data-ap-act]')).map((b) => ({ act: b.dataset.apAct, label: b.textContent, disabled: b.disabled })),
    resolveButtons: Array.from(c.querySelectorAll('[data-ap-resolve]')).map((b) => ({ act: b.dataset.apResolve, label: (b.textContent || '').trim(), disabled: b.disabled })),
    rows: Array.from(c.querySelectorAll('.ap-row')).map((r) => (r.textContent || '').replace(/\\s+/g, ' ').trim()),
    foot: ((c.querySelector('.ap-foot') || {}).textContent || '').trim()
  };`));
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
async function openSavedConv(h, matchText) {
  await waitForNode(() => h.cdp.eval(`(() => { const items = Array.from(document.querySelectorAll('.conv-item')); const el = items.find((x) => (x.textContent || '').includes(${JSON.stringify(matchText)})) || items[0]; if (!el) return false; el.click(); return true; })()`), 10000, '打开已保存会话');
  await sleep(500);
}
function readSnapshotCardExpr() {
  return `(() => {
    const cards = Array.from(document.querySelectorAll('#msgStream .tool-card .bw-card'));
    const c = cards[cards.length - 1];
    if (!c) return null;
    return {
      count: cards.length,
      tag: ((c.querySelector('.bw-tag') || {}).textContent || '').trim(),
      url: ((c.querySelector('.bw-url') || {}).textContent || '').trim(),
      title: ((c.querySelector('.bw-title') || {}).textContent || '').trim(),
      countText: ((c.querySelector('.bw-count') || {}).textContent || '').trim(),
      names: Array.from(c.querySelectorAll('.bw-node .bw-name')).map((x) => (x.textContent || '').trim()),
      roles: Array.from(c.querySelectorAll('.bw-node .bw-role')).map((x) => (x.textContent || '').trim()),
      sec: ((c.querySelector('.bw-sec') || {}).textContent || '').trim(),
      text: (c.textContent || '').replace(/\\s+/g, ' ').trim()
    };
  })()`;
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
  const err = { name: 'ToolError', code: 'CLICK_OUTCOME_UNKNOWN', message: '点击提交后结果未知（响应超时或进程中断）', sent: true, retryable: false };
  op.attempts = [{ attemptId: 'att_e2e_click_' + Date.now(), n: 1, status: 'ambiguous', idempotencyKey: op.operationId, startedAt: Date.now() - 4000, finishedAt: Date.now() - 1500, error: err }];
  op.lastError = err;
  op.reconciliation = null;
  op.updatedAt = Date.now();
  fs.writeFileSync(lp, JSON.stringify(led, null, 2), 'utf8');
}

function submitBlock(base, { page = 'form', name, city = '', reconcileName = '', waitMs = 0, marker = '提交成功', includeButton = true } = {}) {
  const lines = ['提交表单', `页面: ${base}/${page}`];
  if (name) lines.push(`字段: 姓名 = ${name}`);
  if (city) lines.push(`下拉: 城市 = ${city}`);
  if (includeButton) lines.push('按钮: 提交');
  lines.push(`成功标记: ${marker}`);
  if (reconcileName) {
    lines.push(`对账页: ${base}/status?name=${encodeURIComponent(reconcileName)}`);
    lines.push(`对账标记: 已收到 ${reconcileName}`);
  }
  if (waitMs) lines.push(`等待毫秒: ${waitMs}`);
  return lines.join('\n');
}

async function main() {
  const h = new Harness();
  const fixture = await startFixture();
  const base = `http://127.0.0.1:${fixture.server.address().port}`;
  const results = [];
  fs.mkdirSync(SHOTS, { recursive: true });
  console.log('P1-B browser automation E2E (Electron + real Chrome + local fixture)');
  console.log(`tmp=${h.base} fixture=${base}`);
  const lp = () => ledgerPathOf(h.userData);
  let hfServer = null;

  async function check(name, fn) {
    if (ONLY.length && !ONLY.includes(name.split(' ')[0])) {
      console.log('  skip ' + name);
      return;
    }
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
    await switchAgentViaMenu(h, 'browser-pilot');

    // ---------------------------------------------------------------
    let openOp = null;
    await check('E2E-1 打开网页 → 快照卡（URL/标题/可见元素/固定安全说明），password/hidden/预填值不出现，0 POST，账本 browser-open verified', async () => {
      const posts0 = fixture.state.posts.length;
      const req0 = fixture.state.requests;
      await sendToolTurn(h, `打开 ${base}/form`);
      const card = await waitForNode(() => h.cdp.eval(readSnapshotCardExpr()), 6000, 'E2E-1 快照卡出现');
      assert.strictEqual(card.tag, '页面快照');
      assert(card.url.includes('/form'), card.url);
      assert.strictEqual(card.title, '表单页');
      assert(card.names.includes('姓名') && card.names.includes('提交'), JSON.stringify(card.names));
      assert.strictEqual(card.names.includes('密码'), false, 'password 输入框不得出现在快照：' + JSON.stringify(card.names));
      assert.strictEqual(card.text.includes('SECRET_'), false, '预填/隐藏值不得出现在卡片：' + card.text.slice(0, 300));
      assert(card.sec.includes('仅读取当前页面可见元素与可见文本') && card.sec.includes('不读取密码框、Cookie 或本地存储') && card.sec.includes('提交表单需先审批，点击后不会自动重试'), card.sec);
      assert(card.countText.includes('可见元素'), card.countText);
      const op = latestOp(lp(), (x) => x.tool === 'browser-open');
      assert(op && op.status === 'verified', JSON.stringify(op && { s: op.status, e: op.lastError }));
      openOp = op;
      assert(op.observation && op.observation.evidence && op.observation.evidence.kind === 'browser-page', JSON.stringify(op.observation));
      assert.strictEqual(fixture.state.posts.length, posts0, '只读打开不得产生 POST');
      assert(fixture.state.requests > req0, '应真实访问本地页面');
      await h.cdp.shot(path.join(SHOTS, '01-browser-snapshot.png'));
      return { operationId: op.operationId, nodes: card.names.length };
    });

    // ---------------------------------------------------------------
    await check('E2E-2 重新观察 → 追加新快照卡（重新观察标签），账本 browser-observe verified，0 POST', async () => {
      const posts0 = fixture.state.posts.length;
      await sendToolTurn(h, '重新观察当前页面');
      const card = await waitForNode(async () => {
        const c = await h.cdp.eval(readSnapshotCardExpr());
        if (!c || c.count < 2) return null;
        return c.tag === '重新观察' ? c : null;
      }, 6000, 'E2E-2 重新观察快照卡');
      assert.strictEqual(card.tag, '重新观察');
      assert(card.title === '表单页' && card.url.includes('/form'), `${card.title} ${card.url}`);
      assert(card.sec.includes('点击后不会自动重试'));
      const op = latestOp(lp(), (x) => x.tool === 'browser-observe');
      assert(op && op.status === 'verified', JSON.stringify(op && { s: op.status, e: op.lastError }));
      assert.strictEqual(fixture.state.posts.length, posts0);
      return { cards: card.count, operationId: op.operationId };
    });

    // ---------------------------------------------------------------
    let ok3Op = null;
    await check('E2E-3 提交表单 → 审批卡 awaiting（危险徽标/字段行）→ 批准 → verified；审批前 0 POST、0 attempt；批准后恰 1 POST 字段正确', async () => {
      const posts0 = fixture.state.posts.length;
      await sendToolTurn(h, submitBlock(base, { name: '提交丙', city: '西安', reconcileName: '提交丙' }));
      const op = await waitForNode(() => latestOp(lp(), (x) => x.tool === 'browser-submit' && x.args.url.endsWith('/form') && x.status === 'awaiting-approval') || null, 6000, 'E2E-3 账本 awaiting-approval');
      ok3Op = op;
      const v0 = await waitCardPhase(h, op.operationId, 'awaiting', 6000, 'E2E-3 卡片 awaiting');
      assert.strictEqual(v0.title, '向网页提交表单');
      assert.strictEqual(v0.pillBad, true, '危险徽标 pill-bad 必须存在');
      assert(v0.pill.includes('浏览器 · 提交表单'), v0.pill);
      assert(v0.rows.some((r) => r.includes('字段 1') && r.includes('姓名 = 提交丙')), JSON.stringify(v0.rows));
      assert(v0.rows.some((r) => r.includes('城市 = 西安')), JSON.stringify(v0.rows));
      assert(v0.rows.some((r) => r.includes('成功标记')), JSON.stringify(v0.rows));
      assert(v0.rows.some((r) => r.includes('GET ' + base + '/status')), JSON.stringify(v0.rows));
      assert(v0.buttons.some((b) => b.act === 'approve' && b.label === '批准并提交' && !b.disabled), JSON.stringify(v0.buttons));
      assert(v0.buttons.some((b) => b.act === 'reject' && b.label === '拒绝' && !b.disabled), JSON.stringify(v0.buttons));
      assert(v0.text.includes('批准前') || v0.text.includes('不会') || v0.foot.includes('编排账本'), '卡片应含安全说明/账本脚注');
      assert.strictEqual(v0.text.includes('下载'), false, '浏览器审批卡不应出现下载措辞：' + v0.text.slice(0, 200));
      await sleep(350);
      assert.strictEqual(fixture.state.posts.length, posts0, '批准前 0 POST');
      const led0 = readLedger(lp()).operations[op.operationId];
      assert.strictEqual((led0.attempts || []).length, 0, '批准前 0 attempt');
      await h.cdp.shot(path.join(SHOTS, '02-approval-awaiting.png'));
      const clickRes = await h.cdp.eval(cardExpr(op.operationId, `const b = c.querySelector('[data-ap-act="approve"]'); if (!b) return 'NO_BTN'; b.click(); return 'OK';`));
      assert.strictEqual(clickRes, 'OK');
      const v1 = await waitCardPhase(h, op.operationId, 'verified', 12000, 'E2E-3 卡片 verified');
      assert(v1.text.includes('已提交并确认成功'), v1.text.slice(0, 160));
      assert(v1.text.includes('已核验：成功标记已在页面出现'), v1.text.slice(0, 200));
      assert(v1.text.includes('命中页面文字'), v1.text.slice(0, 200));
      assert.strictEqual(v1.buttons.length, 0);
      assert.strictEqual(v1.resolveButtons.length, 0);
      const done = await waitForNode(() => {
        const o = readLedger(lp()).operations[op.operationId];
        return o && o.status === 'verified' ? o : null;
      }, 8000, 'E2E-3 账本 verified');
      assert.strictEqual(done.attempts.length, 1, '只应执行一次');
      assert.strictEqual(done.result.matched, true);
      const added = fixture.state.posts.slice(posts0);
      assert.strictEqual(added.length, 1, '批准后应恰 1 次 POST');
      assert.deepStrictEqual({ name: added[0].name, city: added[0].city }, { name: '提交丙', city: '西安' });
      const eq = await h.cdp.eval(`window.launcher.orchestrator.operationState(${JSON.stringify(op.operationId)})`);
      assert(eq && eq.ok && eq.resultSummary && eq.resultSummary.kind === 'browser-submit' && eq.resultSummary.matched === true, JSON.stringify(eq && eq.resultSummary));
      assert.strictEqual(JSON.stringify(eq.resultSummary).includes('提交丙'), false, 'resultSummary 不得泄漏字段值');
      await h.cdp.shot(path.join(SHOTS, '03-approved-verified.png'));
      return { operationId: op.operationId, attempts: done.attempts.length, waitedMs: done.result.waitedMs };
    });

    // ---------------------------------------------------------------
    await check('E2E-4 拒绝 → rejected：0 POST、0 attempt、无按钮残留，浏览器拒绝文案不含「下载」', async () => {
      const posts0 = fixture.state.posts.length;
      await sendToolTurn(h, submitBlock(base, { name: '拒绝丁' }));
      const op = await waitForNode(() => latestOp(lp(), (x) => x.tool === 'browser-submit' && x.args.fields && x.args.fields[0] && x.args.fields[0].value === '拒绝丁' && x.status === 'awaiting-approval') || null, 6000, 'E2E-4 账本 awaiting');
      await waitCardPhase(h, op.operationId, 'awaiting', 6000, 'E2E-4 卡片 awaiting');
      const clickRes = await h.cdp.eval(cardExpr(op.operationId, `const b = c.querySelector('[data-ap-act="reject"]'); if (!b) return 'NO_BTN'; b.click(); return 'OK';`));
      assert.strictEqual(clickRes, 'OK');
      const v = await waitCardPhase(h, op.operationId, 'rejected', 8000, 'E2E-4 卡片 rejected');
      assert(v.text.includes('已拒绝 · 未执行任何操作'), v.text.slice(0, 140));
      assert(v.text.includes('未打开提交页面'), v.text.slice(0, 200));
      assert.strictEqual(v.text.includes('下载'), false, '浏览器拒绝卡不应出现下载措辞：' + v.text.slice(0, 200));
      assert.strictEqual(v.buttons.length, 0, '拒绝后不得残留按钮');
      assert.strictEqual(v.resolveButtons.length, 0);
      const rej = await waitForNode(() => {
        const o = readLedger(lp()).operations[op.operationId];
        return o && o.status === 'rejected' ? o : null;
      }, 6000, 'E2E-4 账本 rejected');
      assert.strictEqual(rej.attempts.length, 0);
      assert.strictEqual(fixture.state.posts.length, posts0, '拒绝后 0 POST');
      await h.cdp.shot(path.join(SHOTS, '04-rejected.png'));
      return { operationId: op.operationId, attempts: 0 };
    });

    // ---------------------------------------------------------------
    let handoffOp = null;
    await check('E2E-5 点击后无成功标记 → handoff(VERIFY_FAILED)：浏览器文案不含「下载」、不重试、POST 恰 1 次；待人工分区出现', async () => {
      const posts0 = fixture.state.posts.length;
      await sendToolTurn(h, submitBlock(base, { page: 'nomarker', name: '校验失败戊', waitMs: 600 }));
      const op = await waitForNode(() => latestOp(lp(), (x) => x.tool === 'browser-submit' && x.args.url.endsWith('/nomarker') && x.status === 'awaiting-approval') || null, 6000, 'E2E-5 账本 awaiting');
      handoffOp = op;
      await waitCardPhase(h, op.operationId, 'awaiting', 6000, 'E2E-5 卡片 awaiting');
      const clickRes = await h.cdp.eval(cardExpr(op.operationId, `const b = c.querySelector('[data-ap-act="approve"]'); if (!b) return 'NO_BTN'; b.click(); return 'OK';`));
      assert.strictEqual(clickRes, 'OK');
      const v = await waitCardPhase(h, op.operationId, 'handoff', 12000, 'E2E-5 卡片 handoff');
      assert(v.text.includes('结果校验未通过，已停止自动化'), v.text.slice(0, 200));
      assert(v.text.includes('不会自动重试'), v.text.slice(0, 240));
      assert.strictEqual(v.text.includes('下载'), false, 'handoff 浏览器卡片不应出现「下载」：' + v.text.slice(0, 300));
      assert.strictEqual(v.buttons.length, 0);
      assert.strictEqual(v.resolveButtons.length, 0);
      const done = await waitForNode(() => {
        const o = readLedger(lp()).operations[op.operationId];
        return o && o.status === 'handoff' ? o : null;
      }, 8000, 'E2E-5 账本 handoff');
      assert.strictEqual(done.lastError.code, 'VERIFY_FAILED');
      assert(done.lastError.message.includes('仍未看到成功标记'), done.lastError.message);
      assert.strictEqual(done.attempts.length, 1, '不得重试');
      assert.strictEqual(fixture.state.posts.length, posts0 + 1, '点击恰 1 次');
      await sleep(400);
      assert.strictEqual(fixture.state.posts.length, posts0 + 1, '不得后台重试');
      // 待人工分区出现
      const st = await waitEntry(h, (p) => !p.entryHidden && p.entrySub.includes('人工处理 1'), 8000, 'E2E-5 恢复入口显示人工处理 1');
      assert.notStrictEqual(st.entryTone, 'error');
      await h.cdp.shot(path.join(SHOTS, '05-card-handoff-verify-failed.png'));
      const p = await openPanel(h);
      const it = p.items.find((x) => x.op === op.operationId);
      assert(it && it.kind === 'handoff', JSON.stringify(p.items.map((x) => [x.kind, x.op])));
      assert(it.text.includes('浏览器 · 提交表单') || it.text.includes('向网页提交表单'), it.text.slice(0, 200));
      assert(it.text.includes('永不自动执行') || it.text.includes('只读'), it.text.slice(0, 240));
      assert.strictEqual(it.buttons.length, 0, 'handoff 项不得有执行按钮');
      assert.strictEqual(it.text.includes('下载'), false, 'handoff 面板项不应出现「下载」：' + it.text.slice(0, 240));
      await closePanel(h);
      return { operationId: op.operationId, reason: done.lastError.code, attempts: done.attempts.length };
    });

    // ---------------------------------------------------------------
    let restartOp = null;
    await check('E2E-6 awaiting 时关闭重启：新对话从账本找回待确认 1 → 面板显示「浏览器 · 提交表单」→ 面板批准 → verified 恰 1 次新 POST', async () => {
      const posts0 = fixture.state.posts.length;
      await sendToolTurn(h, submitBlock(base, { name: '重启己', city: '北京' }));
      const op = await waitForNode(() => latestOp(lp(), (x) => x.tool === 'browser-submit' && x.args.fields && x.args.fields[0] && x.args.fields[0].value === '重启己' && x.status === 'awaiting-approval') || null, 6000, 'E2E-6 账本 awaiting');
      restartOp = op;
      await waitCardPhase(h, op.operationId, 'awaiting', 6000, 'E2E-6 卡片 awaiting');
      assert.strictEqual(fixture.state.posts.length, posts0, '批准前 0 POST');
      await h.closeWindow();
      await sleep(250);
      await h.launchSession('main');
      await sleep(450);
      const st = await waitEntry(h, (p) => !p.entryHidden && p.entrySub.includes('待确认 1'), 8000, 'E2E-6 重启后入口待确认 1');
      assert.strictEqual(st.title, '新对话', `重启后应落在新对话，实际 ${st.title}`);
      assert.strictEqual(await h.cdp.eval(`document.querySelectorAll('.tool-card[data-ap-phase]').length`), 0, '新对话 DOM 不应有审批卡');
      assert.strictEqual(fixture.state.posts.length, posts0, '重启不得自动执行');
      const p = await openPanel(h);
      const it = p.items.find((x) => x.op === op.operationId);
      assert(it && it.kind === 'approval', JSON.stringify(p.items.map((x) => [x.kind, x.op])));
      assert(it.text.includes('向网页提交表单'), it.text.slice(0, 200));
      assert(it.text.includes('浏览器 · 提交表单'), it.text.slice(0, 260));
      assert(it.buttons.some((b) => b.act === 'approve' && b.label === '批准并提交' && !b.disabled), JSON.stringify(it.buttons));
      assert.strictEqual(it.hasTimer, true, '待确认项应显示倒计时');
      await h.cdp.shot(path.join(SHOTS, '06-panel-awaiting-restart.png'));
      await clickPanelAct(h, 'approve', op.operationId);
      const done = await waitForNode(() => {
        const o = readLedger(lp()).operations[op.operationId];
        return o && o.status === 'verified' ? o : null;
      }, 15000, 'E2E-6 面板批准后账本 verified');
      assert.strictEqual(done.attempts.length, 1, '跨重启批准只执行一次');
      assert.strictEqual(fixture.state.posts.length, posts0 + 1, '批准后恰 1 次 POST');
      const added = fixture.state.posts[fixture.state.posts.length - 1];
      assert.deepStrictEqual({ name: added.name, city: added.city }, { name: '重启己', city: '北京' });
      await waitEntry(h, (q) => q.open === true && q.items.every((x) => x.kind === 'handoff') && !q.entrySub.includes('待确认'), 8000, 'E2E-6 批准后待确认项消失');
      await closePanel(h);
      await openSavedConv(h, '提交表单');
      const v = await waitCardPhase(h, op.operationId, 'verified', 8000, 'E2E-6 会话卡回填 verified');
      assert(v.text.includes('已提交并确认成功'), v.text.slice(0, 160));
      assert.strictEqual(v.buttons.length, 0);
      return { operationId: op.operationId, attempts: done.attempts.length };
    });

    // ---------------------------------------------------------------
    let recOp = null;
    await check('E2E-7 伪造 ambiguous + 对账页命中：重启后待核对 1 → 面板对账 → committed → verified；0 新 POST', async () => {
      await switchAgentViaMenu(h, 'browser-pilot');
      await sendToolTurn(h, submitBlock(base, { name: '对账庚', reconcileName: '对账庚' }));
      const op = await waitForNode(() => latestOp(lp(), (x) => x.tool === 'browser-submit' && x.args.fields && x.args.fields[0] && x.args.fields[0].value === '对账庚' && x.status === 'awaiting-approval') || null, 6000, 'E2E-7 账本 awaiting');
      recOp = op;
      await waitCardPhase(h, op.operationId, 'awaiting', 6000, 'E2E-7 卡片 awaiting');
      const postsBeforeApprove = fixture.state.posts.length;
      const clickRes = await h.cdp.eval(cardExpr(op.operationId, `const b = c.querySelector('[data-ap-act="approve"]'); if (!b) return 'NO_BTN'; b.click(); return 'OK';`));
      assert.strictEqual(clickRes, 'OK');
      await waitCardPhase(h, op.operationId, 'verified', 12000, 'E2E-7 卡片 verified');
      assert.strictEqual(fixture.state.posts.length, postsBeforeApprove + 1);
      await h.closeWindow();
      await sleep(300);
      fabricateAmbiguous(lp(), op.operationId);
      const postsFrozen = fixture.state.posts.length;
      await h.launchSession('main');
      await sleep(450);
      const st = await waitEntry(h, (p) => !p.entryHidden && p.entrySub.includes('待核对 1'), 8000, 'E2E-7 入口待核对 1');
      assert.strictEqual(st.title, '新对话');
      await sleep(600);
      assert.strictEqual(readLedger(lp()).operations[op.operationId].status, 'ambiguous', '启动恢复不得自动重试/改变 ambiguous');
      assert.strictEqual(readLedger(lp()).operations[op.operationId].attempts.length, 1);
      assert.strictEqual(fixture.state.posts.length, postsFrozen, '重启不得产生新 POST');
      const p = await openPanel(h);
      const it = p.items.find((x) => x.op === op.operationId);
      assert(it && it.kind === 'ambiguous', JSON.stringify(p.items.map((x) => [x.kind, x.op])));
      assert(it.buttons.some((b) => b.act === 'reconcile' && !b.disabled), JSON.stringify(it.buttons));
      assert(it.buttons.some((b) => b.act === 'handoff' && !b.disabled), JSON.stringify(it.buttons));
      assert.strictEqual(it.buttons.some((b) => b.act === 'approve' || b.act === 'reject'), false);
      await h.cdp.shot(path.join(SHOTS, '07-panel-ambiguous-browser.png'));
      await clickPanelAct(h, 'reconcile', op.operationId);
      const done = await waitForNode(() => {
        const o = readLedger(lp()).operations[op.operationId];
        return o && o.status === 'verified' ? o : null;
      }, 12000, 'E2E-7 对账后 verified');
      assert.strictEqual(done.attempts.length, 1, '对账不得重试/增加 attempt');
      assert(done.reconciliation && done.reconciliation.status === 'committed', JSON.stringify(done.reconciliation));
      assert.strictEqual(fixture.state.posts.length, postsFrozen, '对账不得产生新 POST');
      await waitEntry(h, (q) => q.open === true && q.items.every((x) => x.kind !== 'ambiguous' && x.kind !== 'approval'), 8000, 'E2E-7 对账后待核对项消失');
      await closePanel(h);
      await openSavedConv(h, '提交表单');
      const v = await waitCardPhase(h, op.operationId, 'verified', 8000, 'E2E-7 会话卡回填 verified');
      assert(v.text.includes('已提交并确认成功'), v.text.slice(0, 160));
      await h.cdp.shot(path.join(SHOTS, '07b-card-reconciled-verified.png'));
      return { operationId: op.operationId, reconciliation: done.reconciliation.status, attempts: done.attempts.length };
    });

    // ---------------------------------------------------------------
    let noSpecOp = null;
    await check('E2E-8 无对账规格：ambiguous 对账 → unknown 仍待核对 → 交人工 handoff 只读；0 新 POST', async () => {
      await switchAgentViaMenu(h, 'browser-pilot');
      await sendToolTurn(h, submitBlock(base, { name: '无规格辛' }));
      const op = await waitForNode(() => latestOp(lp(), (x) => x.tool === 'browser-submit' && x.args.fields && x.args.fields[0] && x.args.fields[0].value === '无规格辛' && x.status === 'awaiting-approval') || null, 6000, 'E2E-8 账本 awaiting');
      noSpecOp = op;
      await waitCardPhase(h, op.operationId, 'awaiting', 6000, 'E2E-8 卡片 awaiting');
      const clickRes = await h.cdp.eval(cardExpr(op.operationId, `const b = c.querySelector('[data-ap-act="approve"]'); if (!b) return 'NO_BTN'; b.click(); return 'OK';`));
      assert.strictEqual(clickRes, 'OK');
      await waitCardPhase(h, op.operationId, 'verified', 12000, 'E2E-8 卡片 verified');
      await h.closeWindow();
      await sleep(300);
      fabricateAmbiguous(lp(), op.operationId);
      const postsFrozen = fixture.state.posts.length;
      await h.launchSession('main');
      await sleep(450);
      await waitEntry(h, (p) => !p.entryHidden && p.entrySub.includes('待核对 1') && p.entrySub.includes('人工处理 1'), 8000, 'E2E-8 入口待核对 1 + 人工处理 1');
      const p = await openPanel(h);
      const it = p.items.find((x) => x.op === op.operationId);
      assert(it && it.kind === 'ambiguous', JSON.stringify(p.items.map((x) => [x.kind, x.op])));
      await clickPanelAct(h, 'reconcile', op.operationId);
      const afterRec = await waitForNode(() => {
        const o = readLedger(lp()).operations[op.operationId];
        return o && o.reconciliation && o.reconciliation.status === 'unknown' ? o : null;
      }, 10000, 'E2E-8 对账 unknown');
      assert.strictEqual(afterRec.status, 'ambiguous', '无对账规格必须保持 ambiguous');
      assert.strictEqual(afterRec.attempts.length, 1);
      assert.strictEqual(fixture.state.posts.length, postsFrozen, '对账不得产生新 POST');
      const p2 = await waitEntry(h, (q) => q.open === true && q.items.some((x) => x.op === op.operationId && x.kind === 'ambiguous'), 6000, 'E2E-8 对账后仍在待核对');
      const it2 = p2.items.find((x) => x.op === op.operationId);
      assert(it2.buttons.some((b) => b.act === 'reconcile' && !b.disabled) && it2.buttons.some((b) => b.act === 'handoff' && !b.disabled), JSON.stringify(it2.buttons));
      await clickPanelAct(h, 'handoff', op.operationId);
      const handed = await waitForNode(() => {
        const o = readLedger(lp()).operations[op.operationId];
        return o && o.status === 'handoff' ? o : null;
      }, 8000, 'E2E-8 交人工 handoff');
      assert.strictEqual(handed.attempts.length, 1);
      assert.strictEqual(fixture.state.posts.length, postsFrozen, '交人工不得产生新 POST');
      const p3 = await waitEntry(h, (q) => q.open === true && q.items.every((x) => x.kind === 'handoff') && q.entrySub.includes('人工处理 2'), 8000, 'E2E-8 面板仅剩人工处理项');
      assert(p3.items.length === 2 && p3.items.every((x) => x.buttons.length === 0), JSON.stringify(p3.items.map((x) => [x.kind, x.buttons])));
      await h.cdp.shot(path.join(SHOTS, '08-panel-handoff-readonly.png'));
      await closePanel(h);
      assert.strictEqual(readLedger(lp()).operations[op.operationId].status, 'handoff');
      return { operationId: op.operationId, reconciliation: afterRec.reconciliation.status };
    });

    // ---------------------------------------------------------------
    await check('E2E-9 账本损坏 fail-closed：侧栏错误态、发送打开网址 → 工具错误「编排层不可用」，fixture 0 新请求、无快照卡', async () => {
      await h.closeWindow();
      await sleep(200);
      const goodLedger = fs.readFileSync(lp(), 'utf8');
      fs.writeFileSync(lp(), '{broken-ledger-json', 'utf8');
      try {
        await h.launchSession('main');
        await sleep(500);
        const st = await waitEntry(h, (p) => !p.entryHidden && p.entryTone === 'error' && p.entrySub.includes('编排层不可用'), 8000, 'E2E-9 入口错误态');
        assert.strictEqual(st.entryCount, '!');
        await switchAgentViaMenu(h, 'browser-pilot');
        const req0 = fixture.state.requests;
        const posts0 = fixture.state.posts.length;
        await sendToolTurn(h, `打开 ${base}/form`);
        const cardInfo = await h.cdp.eval(`(() => {
          const cards = Array.from(document.querySelectorAll('#msgStream .tool-card'));
          const c = cards[cards.length - 1];
          if (!c) return null;
          return { text: (c.textContent || '').replace(/\\s+/g, ' ').trim(), hasBw: !!c.querySelector('.bw-card'), hasErr: !!c.querySelector('.tc-error-text') };
        })()`);
        assert(cardInfo && cardInfo.hasErr && !cardInfo.hasBw, JSON.stringify(cardInfo));
        assert(cardInfo.text.includes('账本文件不可用') || cardInfo.text.includes('编排层不可用'), cardInfo.text.slice(0, 220));
        assert.strictEqual(fixture.state.requests, req0, '账本损坏时不得访问 fixture 页面，也不得启动浏览器');
        assert.strictEqual(fixture.state.posts.length, posts0);
        await h.cdp.shot(path.join(SHOTS, '09-ledger-corrupt-failclosed.png'));
        return { error: st.entrySub, toolError: cardInfo.text.slice(0, 90), requests: 0 };
      } finally {
        try { await h.closeWindow(); } catch { /* ignore */ }
        await sleep(200);
        fs.writeFileSync(lp(), goodLedger, 'utf8');
      }
    });

    // ---------------------------------------------------------------
    await check('E2E-10 提交表单缺按钮 → 纯文本错误 + 模板；无审批卡、不写账本；只发「提交表单」显示模板', async () => {
      await h.launchSession('main');
      await sleep(450);
      await switchAgentViaMenu(h, 'browser-pilot');
      const opsBefore = Object.keys(readLedger(lp()).operations || {}).length;
      const cardsBefore = await h.cdp.eval(`document.querySelectorAll('#msgStream .tool-card').length`);
      const posts0 = fixture.state.posts.length;
      const req0 = fixture.state.requests;
      await sendToolTurn(h, submitBlock(base, { name: '', includeButton: false }));
      const txt = await h.cdp.eval(`(() => { const msgs = document.querySelectorAll('#msgStream .msg-assistant .msg-content'); const m = msgs[msgs.length - 1]; return m ? (m.textContent || '').replace(/\\s+/g, ' ').trim() : ''; })()`);
      assert(txt.includes('指令有误') && txt.includes('缺少「按钮: 名称」'), txt.slice(0, 260));
      assert(txt.includes('网页助手 · 提交表单模板') && txt.includes('按钮: 提交'), txt.slice(0, 400));
      assert(txt.includes('不读取密码框') && txt.includes('不会自动重试'), '模板应含安全说明：' + txt.slice(-260));
      const cardsAfter = await h.cdp.eval(`document.querySelectorAll('#msgStream .tool-card').length`);
      assert.strictEqual(cardsAfter, cardsBefore, '解析失败不得产生审批卡/工具卡');
      assert.strictEqual(await h.cdp.eval(`document.querySelectorAll('.tool-card[data-ap-phase="awaiting"]').length`), 0);
      assert.strictEqual(Object.keys(readLedger(lp()).operations || {}).length, opsBefore, '解析失败不得写账本');
      assert.strictEqual(fixture.state.posts.length, posts0);
      assert.strictEqual(fixture.state.requests, req0, '解析失败不得访问 fixture');
      await h.cdp.shot(path.join(SHOTS, '10-invalid-command-help.png'));
      // 只发「提交表单」→ 模板（无错误行）
      await sendToolTurn(h, '提交表单');
      const txt2 = await h.cdp.eval(`(() => { const msgs = document.querySelectorAll('#msgStream .msg-assistant .msg-content'); const m = msgs[msgs.length - 1]; return m ? (m.textContent || '').replace(/\\s+/g, ' ').trim() : ''; })()`);
      assert(txt2.includes('网页助手 · 提交表单模板') && txt2.includes('按钮: 提交'), txt2.slice(0, 220));
      assert.strictEqual(txt2.includes('指令有误'), false, '只发「提交表单」不应报错：' + txt2.slice(0, 120));
      assert.strictEqual(Object.keys(readLedger(lp()).operations || {}).length, opsBefore);
      return { errorLinePresent: true, ledgerUnchanged: true };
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
    try {
      await new Promise((r) => fixture.server.close(r));
    } catch {
      /* ignore */
    }
  }

  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.filter((r) => r.status === 'failed').length;
  console.log(`\n结果：通过 ${passed}，失败 ${failed}（共 ${results.length}）`);
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify({ suite: 'orchestrator browser automation E2E (Electron)', at: new Date().toISOString(), electron: H.ELECTRON_BIN, passed, failed, total: results.length, shotsDir: SHOTS, tests: results }, null, 2), 'utf8');
  console.log(`结果已写入 ${OUT_FILE}`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('E2E 脚本异常：', err);
  process.exit(1);
});