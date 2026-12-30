'use strict';
/**
 * v4.7.0 P1-B 浏览器自动化接入 · 单元 / 集成测试（纯 Node + 真实 Chrome + 本地 HTTP fixture，无 Electron 依赖）
 *
 * 覆盖：
 *   C 契约：URL 策略、browser-submit 参数校验、describe 投影与截断、条件注册（不注入依赖时不注册）、网页指令解析
 *   S 服务生命周期：缺 Chrome → BROWSER_UNAVAILABLE；代理参数 --proxy-server / 带凭证拒绝；懒启动 + 串行 + 空闲回收 + dispose 幂等；
 *                进程死亡自愈（真实 launchChrome 外包一层记录 proc）
 *   I 真实 Chrome 集成：快照只读（password/hidden/预填值不泄漏）、歧义/缺失 0 填写 0 提交、标记预存在拒绝、
 *                     正常提交恰 1 次 POST + matched、无标记 matched:false、慢页面轮询命中、对账 probe 命中/未命中 0 POST
 *   P 代理：真实 Chrome 经 --proxy-server 启动参数走本地 HTTP 代理（非回环假域名），代理计数 > 0
 *   E 编排端到端：读工具 verified；审批前 0 POST、拒绝 0 POST、批准 1 POST；重启 recover → 待确认 → 批准 1 POST；
 *                伪造 ambiguous + 对账命中 → committed → verified 0 新 POST；无对账规格 → unknown → 交人工只读；
 *                点击后无成功标记 → handoff(VERIFY_FAILED) 不重试 0 新 POST；预检失败 → failed 0 POST；
 *                点击结果未知 sent:true → ambiguous 不自动重试；标记已存在 → failed 0 POST
 *
 * 用法：node scripts/test-orchestrator-browser.js [--out=../qa-results/v4.7.0/p1-b-browser/unit.json]
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const { createBrowserService, matchExpectation, summarizeSnapshot, MAX_SNAPSHOT_NODES } = require('../src/main/browser-service.js');
const {
  buildBrowserToolDefs,
  validateUrlString,
  validateBrowserOpenArgs,
  validateBrowserObserveArgs,
  validateBrowserSubmitArgs,
  describeBrowserSubmit
} = require('../src/main/browser-tools.js');
const { createOrchestratorService } = require('../src/main/orchestrator-service.js');
const { findChromeExecutable, launchChrome, BrowserAutomation } = require('../src/shared/browser-automation.js');
const BrowserCommand = require('../src/renderer/browser-command.js');

const argOut = process.argv.find((a) => a.startsWith('--out='));
const OUT_FILE = argOut ? path.resolve(argOut.slice('--out='.length)) : '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let currentSuite = '';
function suite(name) {
  currentSuite = name;
  console.log(`\n[${name}]`);
}
async function test(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ suite: currentSuite, name, status: 'passed', durationMs: Date.now() - t0, detail: detail === undefined ? '' : String(detail) });
    console.log(`  ok  ${name}${detail !== undefined ? ' — ' + String(detail).slice(0, 200) : ''}`);
  } catch (err) {
    const detail = (err && err.stack) || String(err);
    results.push({ suite: currentSuite, name, status: 'failed', durationMs: Date.now() - t0, detail });
    console.log(`  FAIL ${name}\n       ${(err && err.message) || err}`);
  }
}

function freshLedger(tmpRoot, name) {
  const dir = path.join(tmpRoot, 'ledger-' + name.replace(/[^a-zA-Z0-9_-]/g, '_'));
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'orchestrator-ledger.json');
}
function readLedger(lp) {
  return JSON.parse(fs.readFileSync(lp, 'utf8'));
}
function latestOp(lp, pred) {
  const ops = Object.values(readLedger(lp).operations || {});
  const hit = ops.filter(pred).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return hit[0] || null;
}

// ======================================================================
// 本地 HTTP fixture
// ======================================================================

const FORM_PAGES = {
  form: { title: '表单页', marker: '提交成功' },
  'form-slow': { title: '慢表单页', marker: '提交成功', delayMs: 700 },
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

const AMBIGUOUS_FORM_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>歧义表单</title></head>
<body><h1>歧义表单</h1>
  <input placeholder="姓名"><input placeholder="姓名">
  <button type="button" onclick="fetch('/api/click',{method:'POST'})">提交</button>
  <button type="button" onclick="fetch('/api/click',{method:'POST'})">提交</button>
</body></html>`;

// 仅字段歧义（提交按钮唯一）：验证字段级唯一性预检独立生效
const AMBIGUOUS_FIELD_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>字段歧义表单</title></head>
<body><h1>字段歧义表单</h1>
  <input placeholder="姓名"><input placeholder="姓名">
  <button type="button" onclick="fetch('/api/click',{method:'POST'})">提交</button>
</body></html>`;

// 仅提交按钮歧义（字段唯一）
const AMBIGUOUS_SUBMIT_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>按钮歧义表单</title></head>
<body><h1>按钮歧义表单</h1>
  <input placeholder="姓名">
  <button type="button" onclick="fetch('/api/click',{method:'POST'})">提交</button>
  <button type="button" onclick="fetch('/api/click',{method:'POST'})">提交</button>
</body></html>`;

const MISSING_FORM_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>缺按钮页</title></head>
<body><h1>缺按钮页</h1><input placeholder="姓名"><p>此页没有提交按钮</p></body></html>`;

const ALREADY_FORM_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>已有标记</title></head>
<body><h1>已有标记</h1>
  <input placeholder="姓名"><button type="button" onclick="fetch('/api/click',{method:'POST'})">提交</button>
  <div id="status">提交成功</div>
</body></html>`;

// 点击时页面侧抛错：Runtime.callFunctionOn 返回 exceptionDetails → action{ok:false, dispatched:true, uncertain:true}
// 用于验证 P4 点击结果未知（sent:true → 编排层 ambiguous 不重试）的真实服务路径。
const CLICK_THROW_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>点击异常页</title></head>
<body><h1>点击异常页</h1>
  <input placeholder="姓名">
  <button type="button" id="btn">提交</button>
  <script>
    document.getElementById('btn').click = function () { throw new Error('simulated click exception'); };
  </script>
</body></html>`;

function startFixture() {
  const state = { posts: [], clicks: 0 };
  const server = http.createServer((req, res) => {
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
        const respond = () => sendJson({ ok: true, marker: cfg.marker || '' });
        if (cfg.delayMs) setTimeout(respond, cfg.delayMs);
        else respond();
      });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/click') {
      state.clicks += 1;
      req.resume();
      req.on('end', () => sendJson({ ok: true }));
      return;
    }
    if (u.pathname === '/form' || u.pathname === '/form-slow' || u.pathname === '/nomarker') {
      return sendHtml(makeFormHtml(u.pathname.slice(1)));
    }
    if (u.pathname === '/ambiguous') return sendHtml(AMBIGUOUS_FORM_HTML);
    if (u.pathname === '/ambiguous-field') return sendHtml(AMBIGUOUS_FIELD_HTML);
    if (u.pathname === '/ambiguous-submit') return sendHtml(AMBIGUOUS_SUBMIT_HTML);
    if (u.pathname === '/missing') return sendHtml(MISSING_FORM_HTML);
    if (u.pathname === '/already') return sendHtml(ALREADY_FORM_HTML);
    if (u.pathname === '/clickthrow') return sendHtml(CLICK_THROW_HTML);
    if (u.pathname === '/status') {
      const name = u.searchParams.get('name') || '';
      const hits = state.posts.filter((p) => p.name === name).length;
      const text = hits > 0 ? `已收到 ${name}（共 ${hits} 次）` : `未收到 ${name}`;
      return sendHtml(`<!doctype html><html><head><meta charset="utf-8"><title>对账页</title></head><body><h1>对账页</h1><div id="s">${text}</div></body></html>`);
    }
    if (u.pathname === '/popup') {
      return sendHtml(`<!doctype html><html><head><meta charset="utf-8"><title>弹窗页</title></head><body><h1>弹窗页</h1><button type="button" id="open" onclick="window.open('/form','_blank')">打开弹窗</button></body></html>`);
    }
    sendHtml('not found', 404);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}`, state }));
  });
}

function startFakeProxy() {
  const state = { hits: [] };
  const server = http.createServer((req, res) => {
    state.hits.push({ url: req.url, method: req.method });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('<!doctype html><html><head><meta charset="utf-8"><title>代理页</title></head><body><h1>来自代理</h1><button type="button">代理按钮</button></body></html>');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, state }));
  });
}

// ======================================================================
// 主流程
// ======================================================================

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-orch-browser-'));
  console.log('orchestrator browser automation tests (P1-B)');
  console.log(`node=${process.version} chrome=${findChromeExecutable() || 'NOT_FOUND'} tmp=${tmpRoot}`);
  const chromePath = findChromeExecutable();
  let fixture = null;
  let proxy = null;
  const services = [];
  const track = (svc) => {
    services.push(svc);
    return svc;
  };

  try {
    fixture = await startFixture();
    const base = fixture.base;

    // ==================================================================
    suite('C 契约（纯函数：URL 策略 / 参数校验 / describe / 条件注册 / 指令解析）');
    // ==================================================================

    await test('C1 URL 策略：仅 http/https；拒绝凭证、超长与其它协议', async () => {
      assert.strictEqual(validateUrlString('http://127.0.0.1:8000/form').ok, true);
      assert.strictEqual(validateUrlString('https://example.com/a?b=1').ok, true);
      assert.strictEqual(validateUrlString(`http://example.com/${'a'.repeat(2100)}`).code, 'URL_TOO_LONG');
      assert.strictEqual(validateUrlString('ftp://example.com/x').code, 'URL_SCHEME_BLOCKED');
      assert.strictEqual(validateUrlString('javascript:alert(1)').ok, false);
      assert.strictEqual(validateUrlString('file:///C:/Windows/win.ini').code, 'URL_SCHEME_BLOCKED');
      assert.strictEqual(validateUrlString('http://user:pass@example.com/').code, 'URL_HAS_CREDENTIALS');
      assert.strictEqual(validateUrlString('').ok, false);
      assert.deepStrictEqual(validateBrowserOpenArgs({ url: 'https://example.com' }), []);
      assert.strictEqual(validateBrowserOpenArgs({ url: 'https://example.com', extra: 1 }).length > 0, true);
      assert.strictEqual(validateBrowserOpenArgs({}).length > 0, true);
      assert.deepStrictEqual(validateBrowserObserveArgs(undefined), []);
      assert.deepStrictEqual(validateBrowserObserveArgs({}), []);
      assert.strictEqual(validateBrowserObserveArgs({ x: 1 }).length > 0, true);
    });

    const validSubmit = {
      url: 'http://127.0.0.1:8000/form',
      fields: [
        { target: { role: 'textbox', name: '姓名' }, value: '张三' },
        { target: { role: 'combobox', name: '城市' }, value: '西安' }
      ],
      submit: { role: 'button', name: '提交' },
      expect: { text: '提交成功' },
      waitMs: 3000,
      reconcile: { url: 'http://127.0.0.1:8000/status', text: '已收到 张三' }
    };

    await test('C2 browser-submit 参数校验：必填、角色白名单、重复目标、等待范围、字节上限', async () => {
      const baseArgs = () => JSON.parse(JSON.stringify(validSubmit));
      assert.deepStrictEqual(validateBrowserSubmitArgs(baseArgs()), []);
      let a = baseArgs(); delete a.url; assert(validateBrowserSubmitArgs(a).some((e) => e.includes('url')));
      a = baseArgs(); delete a.submit; assert(validateBrowserSubmitArgs(a).some((e) => e.includes('submit')));
      a = baseArgs(); delete a.expect; assert(validateBrowserSubmitArgs(a).some((e) => e.includes('expect')));
      a = baseArgs(); a.expect = {}; assert(validateBrowserSubmitArgs(a).length > 0);
      a = baseArgs(); a.fields[0].target.role = 'button'; assert(validateBrowserSubmitArgs(a).length > 0, '字段角色只能是 textbox/combobox');
      a = baseArgs(); a.submit = { role: 'link', name: '提交' }; assert(validateBrowserSubmitArgs(a).length > 0);
      a = baseArgs(); a.fields = [a.fields[0], { target: { role: 'textbox', name: '姓名' }, value: '李四' }]; assert(validateBrowserSubmitArgs(a).some((e) => e.includes('重复')));
      a = baseArgs(); a.waitMs = 499; assert(validateBrowserSubmitArgs(a).length > 0);
      a = baseArgs(); a.waitMs = 10001; assert(validateBrowserSubmitArgs(a).length > 0);
      a = baseArgs(); a.waitMs = 500; assert.deepStrictEqual(validateBrowserSubmitArgs(a), []);
      a = baseArgs(); a.fields = Array.from({ length: 11 }, (_, i) => ({ target: { role: 'textbox', name: '字段' + i }, value: 'v' }));
      assert(validateBrowserSubmitArgs(a).some((e) => e.includes('10')));
      a = baseArgs(); a.reconcile = { text: '已收到' }; assert(validateBrowserSubmitArgs(a).length > 0, 'reconcile 缺 url 应报错');
      a = baseArgs(); a.reconcile = { url: 'http://127.0.0.1:8000/status' }; assert(validateBrowserSubmitArgs(a).length > 0, 'reconcile 缺标记应报错');
      a = baseArgs(); a.extra = 1; assert(validateBrowserSubmitArgs(a).length > 0);
      a = baseArgs(); a.fields[0].value = 'x'.repeat(2001); assert(validateBrowserSubmitArgs(a).length > 0);
      a = baseArgs(); a.fields = Array.from({ length: 10 }, (_, i) => ({ target: { role: 'textbox', name: 'f' + i, containerText: 'c'.repeat(120) }, value: 'v'.repeat(1500) }));
      assert(validateBrowserSubmitArgs(a).some((e) => /字节|大小|16/.test(e)), '超过 16KB 应拒绝：' + JSON.stringify(validateBrowserSubmitArgs(a)));
      // 模型仅写 text 或仅写 urlIncludes 都合法
      a = baseArgs(); a.expect = { urlIncludes: '/done' }; delete a.reconcile; delete a.waitMs;
      assert.deepStrictEqual(validateBrowserSubmitArgs(a), []);
    });

    await test('C3 describe 投影：危险徽标、页面/字段/按钮/成功标记/对账依据/等待上限、值截断到 40', async () => {
      const d = describeBrowserSubmit(validSubmit);
      assert.strictEqual(d.title, '向网页提交表单');
      assert.strictEqual(d.toolLabel, '浏览器 · 提交表单');
      assert.strictEqual(d.danger, true);
      assert.strictEqual(d.approveLabel, '批准并提交');
      assert(d.hint.includes('只读对账') && d.hint.includes('不会重新提交'), d.hint);
      assert(d.note.includes('不读取密码框') && d.note.includes('不会自动重试'), d.note);
      const row = (label) => d.rows.find((r) => r.label === label);
      assert.strictEqual(row('页面').value, validSubmit.url);
      assert(row('字段 1').value.includes('姓名 = 张三'), JSON.stringify(row('字段 1')));
      assert.strictEqual(row('字段 1').sub, '字段');
      assert(row('字段 2').value.includes('城市 = 西安'));
      assert.strictEqual(row('字段 2').sub, '下拉');
      assert.strictEqual(row('按钮').value, '提交');
      assert.strictEqual(row('成功标记').value, '文字「提交成功」');
      assert.strictEqual(row('对账依据').value, `GET ${validSubmit.reconcile.url}`);
      assert.strictEqual(row('对账依据').sub, '文字「已收到 张三」');
      assert.strictEqual(row('等待上限').value, '3000 毫秒');
      const longVal = JSON.parse(JSON.stringify(validSubmit));
      longVal.fields = [{ target: { role: 'textbox', name: '留言', testId: 'note-input' }, value: '甲'.repeat(80) }];
      delete longVal.reconcile; delete longVal.waitMs;
      const d2 = describeBrowserSubmit(longVal);
      const f = d2.rows.find((r) => r.label === '字段 1');
      assert(f.value.includes('…'), '长值应截断加省略号：' + f.value);
      assert(f.value.length <= '字段 1'.length + 60, f.value);
      assert(f.sub.includes('testId') && f.sub.includes('note-input'), f.sub);
      assert.strictEqual(d2.rows.find((r) => r.label === '对账依据').value, '未提供（结果未知时只能交人工）');
      assert.strictEqual(d2.rows.find((r) => r.label === '等待上限').value, '5000 毫秒');
      const d3 = describeBrowserSubmit({ ...validSubmit, fields: [] });
      assert.strictEqual(d3.rows.find((r) => r.label === '填写').value, '（不填写字段，仅点击按钮）');
      const d4 = describeBrowserSubmit({ ...validSubmit, expect: { urlIncludes: '/success' } });
      assert(d4.rows.find((r) => r.label === '成功标记').value.includes('地址包含 /success'), '仅 urlIncludes 时成功标记行应显示地址片段');
    });

    await test('C4 条件注册：不注入 getBrowserService 时仅 3 读 1 写；注入后 5 读 2 写且 browser-submit 元数据正确', async () => {
      const ledA = freshLedger(tmpRoot, 'c4a');
      const svcA = createOrchestratorService({ ledgerPath: ledA, deps: {} });
      const stA = svcA.getStatus();
      assert.deepStrictEqual(stA.tools.map((t) => t.name), ['model-doctor', 'hf-search', 'prompt-studio']);
      assert.deepStrictEqual(stA.writeTools.map((t) => t.name), ['hf-download']);
      svcA.dispose();

      const ledB = freshLedger(tmpRoot, 'c4b');
      const stub = { open: async () => ({ url: 'http://x/', finalUrl: 'http://x/', title: 'X', nodes: [], nodeCount: 0, totalNodes: 0, truncated: false }) };
      const svcB = createOrchestratorService({ ledgerPath: ledB, deps: { getBrowserService: () => stub } });
      const stB = svcB.getStatus();
      assert.deepStrictEqual(stB.tools.map((t) => t.name), ['model-doctor', 'hf-search', 'prompt-studio', 'browser-open', 'browser-observe']);
      assert.deepStrictEqual(stB.writeTools.map((t) => t.name), ['hf-download', 'browser-submit']);
      const bo = stB.tools.find((t) => t.name === 'browser-open');
      const bs = stB.writeTools.find((t) => t.name === 'browser-submit');
      assert.strictEqual(bo.risk, 'read'); assert.strictEqual(bo.approval, 'none'); assert.strictEqual(bo.maxAttempts, 1); assert.ok(!bo.timeoutMs);
      assert.strictEqual(bs.risk, 'write'); assert.strictEqual(bs.approval, 'required'); assert.strictEqual(bs.maxAttempts, 1); assert.ok(!bs.timeoutMs);
      // 读工具经账本 verified，账本 evidence 为 kind=browser-page
      const rr = await svcB.runReadTool({ tool: 'browser-open', args: { url: 'http://x/' } });
      assert.strictEqual(rr.ok, true, JSON.stringify(rr));
      assert.strictEqual(rr.status, 'verified');
      assert.strictEqual(rr.result.title, 'X');
      const ledOp = latestOp(ledB, (x) => x.tool === 'browser-open');
      assert.strictEqual(ledOp.observation.evidence.kind, 'browser-page', JSON.stringify(ledOp.observation));
      svcB.dispose();
    });

    await test('C5 网页指令解析：open/observe/help/submit 块；缺按钮与未知键报错含行号；模板提示', async () => {
      assert.deepStrictEqual(BrowserCommand.parseBrowserCommand('打开 https://example.com/a?b=1'), { kind: 'open', url: 'https://example.com/a?b=1' });
      assert.strictEqual(BrowserCommand.parseBrowserCommand('重新观察当前页面').kind, 'observe');
      assert.strictEqual(BrowserCommand.parseBrowserCommand('你好').kind, 'help');
      assert.strictEqual(BrowserCommand.parseBrowserCommand('提交表单').kind, 'help');
      assert.strictEqual(BrowserCommand.parseBrowserCommand('打开 ftp://x.example').kind, 'submit-invalid');
      const block = [
        '提交表单',
        '页面: http://127.0.0.1:8000/form',
        '字段: 姓名 = 张三',
        '下拉: 城市 = 西安',
        '按钮: 提交',
        '成功标记: 提交成功',
        '对账页: http://127.0.0.1:8000/status',
        '对账标记: 已收到 张三',
        '等待毫秒: 3000'
      ].join('\n');
      const parsed = BrowserCommand.parseBrowserCommand(block);
      assert.strictEqual(parsed.kind, 'submit');
      assert.strictEqual(parsed.args.url, 'http://127.0.0.1:8000/form');
      assert.deepStrictEqual(parsed.args.fields, [
        { target: { role: 'textbox', name: '姓名' }, value: '张三' },
        { target: { role: 'combobox', name: '城市' }, value: '西安' }
      ]);
      assert.deepStrictEqual(parsed.args.submit, { role: 'button', name: '提交' });
      assert.deepStrictEqual(parsed.args.expect, { text: '提交成功' });
      assert.deepStrictEqual(parsed.args.reconcile, { url: 'http://127.0.0.1:8000/status', text: '已收到 张三' });
      assert.strictEqual(parsed.args.waitMs, 3000);
      // 解析结果必须能直接通过主进程校验
      assert.deepStrictEqual(validateBrowserSubmitArgs(parsed.args), []);
      const bad1 = BrowserCommand.parseBrowserCommand('提交表单\n页面: http://127.0.0.1:8000/form\n成功标记: 提交成功');
      assert.strictEqual(bad1.kind, 'submit-invalid');
      assert(bad1.error.includes('按钮'), bad1.error);
      const help1 = BrowserCommand.formatSubmitHelp(bad1.error);
      assert(help1.includes('指令有误') && help1.includes('按钮: 提交') && help1.includes('提交表单'));
      const bad2 = BrowserCommand.parseBrowserCommand('提交表单\n页面: http://127.0.0.1:8000/form\n按钮: 提交\n成功标记: ok\n颜色: 红');
      assert.strictEqual(bad2.kind, 'submit-invalid');
      assert(bad2.error.includes('第 5 行') && bad2.error.includes('颜色'), bad2.error);
      const bad3 = BrowserCommand.parseBrowserCommand('提交表单\n页面: http://127.0.0.1:8000/form\n按钮: 提交\n成功标记: ok\n对账标记: x');
      assert.strictEqual(bad3.kind, 'submit-invalid');
      assert(bad3.error.includes('对账页'), bad3.error);
    });

    await test('C6 纯函数：matchExpectation 空白归一化与优先级；summarizeSnapshot 60 条截断且投影字段完整', async () => {
      assert.deepStrictEqual(matchExpectation('  提交\n  成功 ', 'http://x/', { text: '提交 成功', urlIncludes: '/ok' }), { matched: true, matchedBy: 'text', matchedText: '提交 成功' });
      assert.deepStrictEqual(matchExpectation('body', 'http://x/ok', { text: '提交成功', urlIncludes: '/ok' }), { matched: true, matchedBy: 'url', matchedText: '/ok' });
      assert.strictEqual(matchExpectation('body', 'http://x/', { text: '无' }).matched, false);
      const nodes = Array.from({ length: 70 }, (_, i) => ({ role: 'button', name: 'B' + i, testId: 't' + i, containerText: 'c' + i, ref: { secret: 'x' } }));
      const sum = summarizeSnapshot({ url: 'http://final/', title: 'T', nodes }, 'http://req/');
      assert.strictEqual(sum.url, 'http://req/');
      assert.strictEqual(sum.finalUrl, 'http://final/');
      assert.strictEqual(sum.nodeCount, MAX_SNAPSHOT_NODES);
      assert.strictEqual(sum.totalNodes, 70);
      assert.strictEqual(sum.truncated, true);
      assert.deepStrictEqual(Object.keys(sum.nodes[0]).sort(), ['containerText', 'name', 'role', 'testId']);
    });

    // ==================================================================
    suite('S 服务生命周期（替身 launch / 真实 Chrome）');
    // ==================================================================

    await test('S1 缺 Chrome（launch 失败）→ BROWSER_UNAVAILABLE sent:false；browser-open 失败不落 dispatched、不重试', async () => {
      const launches = [];
      const svc = createBrowserService({
        getProxy: () => '',
        launch: async (o) => { launches.push(o); throw new Error('no chrome here'); }
      });
      await assert.rejects(() => svc.open('http://127.0.0.1:1/'), (e) => e.code === 'BROWSER_UNAVAILABLE' && e.sent === false);
      assert.strictEqual(launches.length, 1);
      assert.strictEqual(svc.status().alive, false);
      assert.strictEqual(svc.status().lastErrorCode, 'BROWSER_UNAVAILABLE');
      const led = freshLedger(tmpRoot, 's1');
      const orch = createOrchestratorService({ ledgerPath: led, deps: { getBrowserService: () => svc } });
      const r = await orch.runReadTool({ tool: 'browser-open', args: { url: 'http://127.0.0.1:1/' } });
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.status, 'failed');
      assert.strictEqual(r.error.code, 'BROWSER_UNAVAILABLE');
      const op = latestOp(led, (x) => x.tool === 'browser-open');
      assert(op && op.status === 'failed' && op.attempts.length === 1, JSON.stringify(op && { s: op.status, a: op.attempts && op.attempts.length }));
      orch.dispose();
      await svc.dispose();
    });

    await test('S2 代理参数：--proxy-server 传入启动参数；空代理不传；带凭证 / 非法代理 → BROWSER_PROXY_UNSUPPORTED 且不启动', async () => {
      const seen = [];
      const failLaunch = async (o) => { seen.push({ extraArgs: o.extraArgs.slice() }); throw new Error('stop'); };
      const mk = (proxy) => createBrowserService({ getProxy: () => proxy, launch: failLaunch });
      let svc = mk('');
      await assert.rejects(() => svc.open('http://x.example/'), (e) => e.code === 'BROWSER_UNAVAILABLE');
      assert.deepStrictEqual(seen.pop().extraArgs, []);
      await svc.dispose();

      svc = mk('http://127.0.0.1:7890');
      await assert.rejects(() => svc.open('http://x.example/'), (e) => e.code === 'BROWSER_UNAVAILABLE');
      assert.deepStrictEqual(seen.pop().extraArgs, ['--proxy-server=http://127.0.0.1:7890']);
      await svc.dispose();

      svc = mk('127.0.0.1:7891');
      await assert.rejects(() => svc.open('http://x.example/'), (e) => e.code === 'BROWSER_UNAVAILABLE');
      assert.deepStrictEqual(seen.pop().extraArgs, ['--proxy-server=http://127.0.0.1:7891']);
      await svc.dispose();

      const seenBefore = seen.length;
      for (const bad of ['http://user:secret@127.0.0.1:7890', 'socks5://127.0.0.1:1080']) {
        const s2 = mk(bad);
        await assert.rejects(() => s2.open('http://x.example/'), (e) => e.code === 'BROWSER_PROXY_UNSUPPORTED' && e.sent === false, `代理 ${bad} 应拒绝`);
        assert.strictEqual(s2.status().alive, false);
        await s2.dispose();
      }
      assert.strictEqual(seen.length, seenBefore, '代理不支持时不得调用 launch');
    });

    if (chromePath) {
      await test('S3 真实 Chrome：懒启动、发起前未启动；observe 先于 open → NO_PAGE 且不启动；短空闲自动回收；dispose 幂等；回收后再调用可重新启动', async () => {
        const svc = track(createBrowserService({ getProxy: () => '', idleMs: 650 }));
        try {
          assert.strictEqual(svc.status().alive, false, '构造后不得启动浏览器');
          await assert.rejects(() => svc.observe(), (e) => e.code === 'NO_PAGE');
          assert.strictEqual(svc.status().alive, false, 'NO_PAGE 不得触发懒启动');
          const r1 = await svc.open(`${base}/form`);
          assert.strictEqual(r1.title, '表单页');
          assert.strictEqual(svc.status().alive, true);
          assert.strictEqual(svc.status().hasOpenedPage, true);
          // 空闲回收
          const deadline = Date.now() + 5000;
          while (Date.now() < deadline && svc.status().alive) await sleep(120);
          assert.strictEqual(svc.status().alive, false, '空闲超时应回收浏览器');
          assert.strictEqual(svc.status().hasOpenedPage, false);
          // 回收后再打开 → 重新启动成功
          const r2 = await svc.open(`${base}/form`);
          assert.strictEqual(r2.title, '表单页');
          assert.strictEqual(svc.status().alive, true);
          // dispose 幂等
          await svc.dispose();
          await svc.dispose();
          assert.strictEqual(svc.status().disposed, true);
          assert.strictEqual(svc.status().alive, false);
          await assert.rejects(() => svc.open(`${base}/form`), (e) => e.code === 'BROWSER_DISPOSED');
          return `空闲回收后重启 OK`;
        } catch (e) {
          await svc.dispose().catch(() => {});
          throw e;
        }
      });

      await test('S4 真实 Chrome：串行队列（并发 open/observe 顺序执行）；进程被杀后自愈重启', async () => {
        let launchCount = 0;
        let lastProc = null;
        const svc = track(createBrowserService({
          getProxy: () => '',
          idleMs: 60000,
          launch: async (opts) => {
            launchCount += 1;
            const res = await launchChrome(opts);
            lastProc = res.proc;
            return res;
          }
        }));
        try {
          const [a, b] = await Promise.all([svc.open(`${base}/form`), svc.observe()]);
          assert.strictEqual(a.title, '表单页');
          assert.strictEqual(b.title, '表单页', 'observe 应排在 open 之后执行');
          assert.strictEqual(launchCount, 1, '并发调用只应启动一次浏览器');
          // 杀掉 Chrome 进程树 → 下一次调用自愈重启
          if (lastProc && lastProc.pid) {
            try { require('child_process').execFileSync('taskkill', ['/pid', String(lastProc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ }
            await sleep(700);
            const c = await svc.open(`${base}/form`);
            assert.strictEqual(c.title, '表单页');
            assert.strictEqual(launchCount, 2, '进程死亡后应重新启动');
          }
          return `launches=${launchCount}`;
        } finally {
          await svc.dispose().catch(() => {});
        }
      });
    } else {
      console.log('  skip 未找到 Chrome，跳过 S3/S4/I/P/E 真实浏览器用例');
    }

    // ==================================================================
    suite('I 真实 Chrome 集成（服务层）');
    // ==================================================================
    if (chromePath) {
      const svc = track(createBrowserService({ getProxy: () => '', idleMs: 45000 }));

      await test('I1 快照只读：可见元素可读；password / hidden 不出现；预填 value 不进名称；不含敏感值', async () => {
        const snap = await svc.open(`${base}/form`);
        assert.strictEqual(snap.title, '表单页');
        assert.strictEqual(snap.url, `${base}/form`);
        assert.strictEqual(snap.finalUrl, `${base}/form`);
        assert.strictEqual(snap.truncated, false);
        const names = snap.nodes.map((n) => n.name);
        assert(names.includes('姓名') && names.includes('提交'), JSON.stringify(names));
        const json = JSON.stringify(snap);
        assert.strictEqual(json.includes('密码'), false, 'password 输入框不得出现在快照：' + json.slice(0, 300));
        assert.strictEqual(json.includes('hiddenfield'), false, 'hidden 输入框不得出现在快照');
        const noteNode = snap.nodes.find((n) => n.name === '备注');
        assert(noteNode, '预填 input 应以 placeholder 备注作为名称：' + JSON.stringify(names));
        assert.strictEqual(json.includes('SECRET_PREFILL'), false, '预填 value 不得泄漏到快照');
        assert.strictEqual(json.includes('SECRET_PW'), false);
        assert.strictEqual(json.includes('SECRET_HIDDEN'), false);
        // 重新观察
        const ob = await svc.observe();
        assert.strictEqual(ob.title, '表单页');
        assert.strictEqual(ob.url, `${base}/form`);
        assert(ob.nodes.length >= 4);
      });

      await test('I2 歧义 / 缺失 / 标记已存在：全部在点击前拒绝（sent:false），0 次点击 0 次 POST', async () => {
        const clicksBefore = fixture.state.clicks;
        const postsBefore = fixture.state.posts.length;
        await assert.rejects(
          () => svc.submit({ url: `${base}/ambiguous`, fields: [{ target: { role: 'textbox', name: '姓名' }, value: 'x' }], submit: { role: 'button', name: '提交' }, expect: { text: '提交成功' }, waitMs: 600 }),
          (e) => e.code === 'TARGET_AMBIGUOUS' && e.sent === false
        );        // 字段歧义（提交按钮唯一）必须独立在填写前拒绝
        await assert.rejects(
          () => svc.submit({ url: `${base}/ambiguous-field`, fields: [{ target: { role: 'textbox', name: '姓名' }, value: 'x' }], submit: { role: 'button', name: '提交' }, expect: { text: '提交成功' }, waitMs: 600 }),
          (e) => e.code === 'TARGET_AMBIGUOUS' && e.sent === false && /字段「姓名」/.test(e.message)
        );
        // 提交按钮歧义（字段唯一）必须独立在填写前拒绝
        await assert.rejects(
          () => svc.submit({ url: `${base}/ambiguous-submit`, fields: [{ target: { role: 'textbox', name: '姓名' }, value: 'x' }], submit: { role: 'button', name: '提交' }, expect: { text: '提交成功' }, waitMs: 600 }),
          (e) => e.code === 'TARGET_AMBIGUOUS' && e.sent === false && /提交按钮「提交」匹配到 2 个元素/.test(e.message) && !/点击前/.test(e.message)
        );
        await assert.rejects(
          () => svc.submit({ url: `${base}/missing`, fields: [], submit: { role: 'button', name: '提交' }, expect: { text: '提交成功' }, waitMs: 600 }),
          (e) => e.code === 'TARGET_NOT_FOUND' && e.sent === false
        );
        await assert.rejects(
          () => svc.submit({ url: `${base}/already`, fields: [{ target: { role: 'textbox', name: '姓名' }, value: 'x' }], submit: { role: 'button', name: '提交' }, expect: { text: '提交成功' }, waitMs: 600 }),
          (e) => e.code === 'MARKER_ALREADY_PRESENT' && e.sent === false
        );
        await assert.rejects(
          () => svc.submit({ url: `${base}/form`, fields: [{ target: { role: 'textbox', name: '不存在的字段' }, value: 'x' }], submit: { role: 'button', name: '提交' }, expect: { text: '提交成功' }, waitMs: 600 }),
          (e) => e.code === 'TARGET_NOT_FOUND' && e.sent === false
        );
        assert.strictEqual(fixture.state.clicks, clicksBefore, '预检失败不得点击任何按钮');
        assert.strictEqual(fixture.state.posts.length, postsBefore, '预检失败不得产生 POST');
      });

      await test('I3 正常提交：填写文本框/下拉框并点击一次 → matched(text) 且服务端恰 1 次 POST 字段正确', async () => {
        const before = fixture.state.posts.length;
        const r = await svc.submit({
          url: `${base}/form`,
          fields: [
            { target: { role: 'textbox', name: '姓名' }, value: '张三' },
            { target: { role: 'textbox', name: '留言' }, value: '你好世界' },
            { target: { role: 'combobox', name: '城市' }, value: '西安' }
          ],
          submit: { role: 'button', name: '提交' },
          expect: { text: '提交成功' },
          waitMs: 3000,
          reconcile: { url: `${base}/status`, text: '已收到 张三' }
        });
        assert.strictEqual(r.matched, true, JSON.stringify(r));
        assert.strictEqual(r.matchedBy, 'text');
        assert.strictEqual(r.matchedText, '提交成功');
        assert(r.waitedMs >= 0 && r.waitedMs < 3000, `waitedMs=${r.waitedMs}`);
        assert(r.finalUrl.includes('/form'), r.finalUrl);
        const added = fixture.state.posts.slice(before);
        assert.strictEqual(added.length, 1, '点击一次应恰产生 1 次 POST');
        assert.deepStrictEqual({ name: added[0].name, note: added[0].note, city: added[0].city }, { name: '张三', note: '你好世界', city: '西安' });
        // 提交后读取页签仍可用（临时页签已关闭并切回）
        const snap = await svc.observe();
        assert.strictEqual(snap.title, '表单页');
      });

      await test('I4 慢页面轮询：成功标记延迟 700ms 出现，waitMs 3000 内命中且耗时 ≥ 延迟', async () => {
        const before = fixture.state.posts.length;
        const r = await svc.submit({
          url: `${base}/form-slow`,
          fields: [{ target: { role: 'textbox', name: '姓名' }, value: '慢' }],
          submit: { role: 'button', name: '提交' },
          expect: { text: '提交成功' },
          waitMs: 3500
        });
        assert.strictEqual(r.matched, true, JSON.stringify(r));
        assert(r.waitedMs >= 550, `应在标记出现后才命中：waitedMs=${r.waitedMs}`);
        assert.strictEqual(fixture.state.posts.length, before + 1);
      });

      await test('I5 无成功标记：等待上限内未命中 → 正常返回 matched:false（不抛错、不自动重试），POST 恰 1 次', async () => {
        const before = fixture.state.posts.length;
        const r = await svc.submit({
          url: `${base}/nomarker`,
          fields: [{ target: { role: 'textbox', name: '姓名' }, value: '无标记' }],
          submit: { role: 'button', name: '提交' },
          expect: { text: '提交成功' },
          waitMs: 600
        });
        assert.strictEqual(r.matched, false);
        assert(r.waitedMs >= 550, `waitedMs=${r.waitedMs}`);
        assert(r.finalUrl.includes('/nomarker'));
        assert.strictEqual(fixture.state.posts.length, before + 1, '不得重试');
      });

      await test('I6 对账 probe：命中 / 未命中均只读，0 新 POST；结果含 matchedBy 与 url', async () => {
        const before = fixture.state.posts.length;
        const hit = await svc.probe(`${base}/status?name=${encodeURIComponent('张三')}`, { text: '已收到 张三' });
        assert.strictEqual(hit.ok, true, JSON.stringify(hit));
        assert.strictEqual(hit.matched, true);
        assert.strictEqual(hit.matchedBy, 'text');
        assert(hit.url.includes('/status'), hit.url);
        const miss = await svc.probe(`${base}/status?name=${encodeURIComponent('从未提交')}`, { text: '已收到 从未提交' });
        assert.strictEqual(miss.ok, true);
        assert.strictEqual(miss.matched, false);
        const badUrl = await svc.probe('http://127.0.0.1:1/unreachable', { text: 'x' });
        assert.strictEqual(badUrl.ok, false, '导航失败应返回 ok:false');
        assert.strictEqual(badUrl.reason, 'navigate-failed');
        assert.strictEqual(fixture.state.posts.length, before, '对账不得产生 POST');
      });

      // ================================================================
      suite('P 代理（真实 Chrome 经 --proxy-server 走本地 HTTP 代理）');
      // ================================================================
      await test('P1 非回环假域名经代理返回页面：launch 参数生效且代理计数 > 0', async () => {
        proxy = await startFakeProxy();
        const psvc = track(createBrowserService({ getProxy: () => `http://127.0.0.1:${proxy.port}`, idleMs: 5000 }));
        try {
          const snap = await psvc.open('http://browser-proxy-test.invalid/hello');
          assert.strictEqual(snap.title, '代理页', JSON.stringify(snap).slice(0, 300));
          assert(snap.nodes.some((n) => n.name === '代理按钮'), JSON.stringify(snap.nodes.map((n) => n.name)));
          assert(proxy.state.hits.length >= 1, '代理应收到请求');
          assert(proxy.state.hits.some((h) => /browser-proxy-test\.invalid/.test(h.url)), JSON.stringify(proxy.state.hits));
          assert.strictEqual(psvc.status().hasProxy, true);
          assert.strictEqual(psvc.status().proxy, `http://127.0.0.1:${proxy.port}`);
        } finally {
          await psvc.dispose().catch(() => {});
        }
      });

      // ================================================================
      suite('E 编排端到端（真实 BrowserService + 真实 Chrome + 本地 fixture）');
      // ================================================================
      const esvc = track(createBrowserService({ getProxy: () => '', idleMs: 45000 }));
      const deps = { getBrowserService: () => esvc };
      const ledgerOf = (name) => freshLedger(tmpRoot, name);
      const submitArgs = (over = {}) => ({
        url: `${base}/form`,
        fields: [{ target: { role: 'textbox', name: '姓名' }, value: '编排甲' }, { target: { role: 'combobox', name: '城市' }, value: '西安' }],
        submit: { role: 'button', name: '提交' },
        expect: { text: '提交成功' },
        waitMs: 3000,
        ...over
      });

      await test('E1 读工具 browser-open 走编排账本：verified + evidence kind=browser-page；browser-observe 亦然', async () => {
        const led = ledgerOf('e1');
        const orch = createOrchestratorService({ ledgerPath: led, deps });
        const r = await orch.runReadTool({ tool: 'browser-open', args: { url: `${base}/form` } });
        assert.strictEqual(r.ok, true, JSON.stringify(r).slice(0, 300));
        assert.strictEqual(r.status, 'verified');
        assert.strictEqual(r.result.title, '表单页');
        const op1 = latestOp(led, (x) => x.operationId === r.operationId);
        assert.strictEqual(op1.observation.evidence.kind, 'browser-page');
        assert.strictEqual(op1.observation.evidence.title, '表单页');
        const r2 = await orch.runReadTool({ tool: 'browser-observe', args: {} });
        assert.strictEqual(r2.ok, true, JSON.stringify(r2).slice(0, 300));
        assert.strictEqual(r2.status, 'verified');
        const ops = Object.values(readLedger(led).operations);
        assert.strictEqual(ops.length, 2);
        assert(ops.every((o) => o.status === 'verified'));
        // 非法 URL 在读工具层被拒且不落账
        const r3 = await orch.runReadTool({ tool: 'browser-open', args: { url: 'ftp://x' } });
        assert.strictEqual(r3.ok, false);
        assert.strictEqual(r3.code, 'VALIDATION');
        orch.dispose();
      });

      await test('E2 审批门禁：计划 awaiting 且 0 填写 0 POST；拒绝 0 POST；批准后 verified 恰 1 POST；resultSummary 仅安全投影', async () => {
        const led = ledgerOf('e2');
        const orch = createOrchestratorService({ ledgerPath: led, deps });
        const posts0 = fixture.state.posts.length;
        // 拒绝路径
        const p1 = orch.planWriteTool({ tool: 'browser-submit', args: submitArgs({ fields: [{ target: { role: 'textbox', name: '姓名' }, value: '拒绝甲' }] }) });
        assert.strictEqual(p1.ok, true, JSON.stringify(p1));
        assert.strictEqual(p1.status, 'awaiting-approval');
        assert.strictEqual(p1.danger, true);
        assert.strictEqual(p1.title, '向网页提交表单');
        assert.strictEqual(p1.preview.toolLabel, '浏览器 · 提交表单');
        assert.strictEqual(p1.preview.approveLabel, '批准并提交');
        await sleep(200);
        assert.strictEqual(fixture.state.posts.length, posts0, '审批前不得 POST');
        const opRec0 = latestOp(led, (x) => x.operationId === p1.operationId);
        assert.strictEqual((opRec0.attempts || []).length, 0, '审批前不得有 attempt');
        const rej = await orch.decideApproval({ approvalId: p1.approvalId, decision: 'rejected' });
        assert.strictEqual(rej.ok, true);
        assert.strictEqual(rej.operationStatus, 'rejected');
        assert.strictEqual(fixture.state.posts.length, posts0, '拒绝后不得 POST');
        // 批准路径
        const p2 = orch.planWriteTool({ tool: 'browser-submit', args: submitArgs({ fields: [{ target: { role: 'textbox', name: '姓名' }, value: '批准乙' }, { target: { role: 'combobox', name: '城市' }, value: '西安' }] }) });
        assert.strictEqual(p2.ok, true, JSON.stringify(p2));
        assert.strictEqual(fixture.state.posts.length, posts0, '审批前不得 POST');
        const dec = await orch.decideApproval({ approvalId: p2.approvalId, decision: 'approved' });
        assert.strictEqual(dec.ok, true, JSON.stringify(dec).slice(0, 400));
        assert.strictEqual(dec.operationStatus, 'verified', JSON.stringify(dec).slice(0, 400));
        assert.strictEqual(dec.result.matched, true);
        assert.strictEqual(dec.result.matchedBy, 'text');
        const added = fixture.state.posts.slice(posts0);
        assert.strictEqual(added.length, 1, '批准后应恰 1 次 POST');
        assert.strictEqual(added[0].name, '批准乙');
        assert.strictEqual(added[0].city, '西安');
        const st = orch.getOperationState(p2.operationId);
        assert(st.resultSummary && st.resultSummary.kind === 'browser-submit', JSON.stringify(st.resultSummary));
        assert.strictEqual(st.resultSummary.matched, true);
        assert.strictEqual(st.resultSummary.matchedBy, 'text');
        const sumJson = JSON.stringify(st.resultSummary);
        assert.strictEqual(sumJson.includes('批准乙'), false, 'resultSummary 不得包含字段值');
        // 重复决定幂等，不再执行
        const again = await orch.decideApproval({ approvalId: p2.approvalId, decision: 'approved' });
        assert.strictEqual(again.ok, true);
        assert.strictEqual(again.alreadySettled, true);
        assert.strictEqual(fixture.state.posts.length, posts0 + 1, '重复批准不得再次提交');
        orch.dispose();
      });

      await test('E3 重启恢复：awaiting-approval 跨实例 recover → 待确认 → 账本批准 → verified 恰 1 次新 POST', async () => {
        const led = ledgerOf('e3');
        const orch1 = createOrchestratorService({ ledgerPath: led, deps });
        const p = orch1.planWriteTool({ tool: 'browser-submit', args: submitArgs({ fields: [{ target: { role: 'textbox', name: '姓名' }, value: '重启丙' }] }) });
        assert.strictEqual(p.ok, true);
        orch1.dispose();
        const postsBefore = fixture.state.posts.length;
        const orch2 = createOrchestratorService({ ledgerPath: led, deps });
        const rec = orch2.recover();
        assert(rec, 'recover 应返回结果');
        const st0 = orch2.getOperationState(p.operationId);
        assert.strictEqual(st0.status, 'awaiting-approval');
        const list = orch2.listPendingOperations ? orch2.listPendingOperations() : null;
        if (list) assert(list.items.some((i) => i.operationId === p.operationId), '待处理列表应包含该操作');
        assert.strictEqual(fixture.state.posts.length, postsBefore, '恢复不得自动执行');
        const dec = await orch2.decideApproval({ approvalId: p.approvalId, decision: 'approved' });
        assert.strictEqual(dec.operationStatus, 'verified', JSON.stringify(dec).slice(0, 400));
        assert.strictEqual(fixture.state.posts.length, postsBefore + 1);
        const op = readLedger(led).operations[p.operationId];
        assert.strictEqual(op.attempts.length, 1, '跨重启批准只执行一次');
        orch2.dispose();
      });

      await test('E4 伪造 ambiguous + 对账页命中 → reconcile committed → verified；0 新 POST', async () => {
        const led = ledgerOf('e4');
        const orch = createOrchestratorService({ ledgerPath: led, deps });
        const args = submitArgs({
          fields: [{ target: { role: 'textbox', name: '姓名' }, value: '对账丁' }],
          reconcile: { url: `${base}/status?name=${encodeURIComponent('对账丁')}`, text: '已收到 对账丁' }
        });
        const p = orch.planWriteTool({ tool: 'browser-submit', args });
        assert.strictEqual(p.ok, true);
        // 先真实提交一次，使对账页出现「已收到 对账丁」，然后伪造账本为 ambiguous（模拟点击后进程中断）
        const dec = await orch.decideApproval({ approvalId: p.approvalId, decision: 'approved' });
        assert.strictEqual(dec.operationStatus, 'verified');
        const postsAfterReal = fixture.state.posts.length;
        orch.dispose();
        const ledJson = readLedger(led);
        const op = ledJson.operations[p.operationId];
        op.status = 'ambiguous';
        op.attempts[0].status = 'ambiguous';
        op.attempts[0].error = { code: 'CLICK_OUTCOME_UNKNOWN', message: '点击提交后结果未知', sent: true, retryable: false };
        op.lastError = op.attempts[0].error;
        op.reconciliation = null;
        fs.writeFileSync(led, JSON.stringify(ledJson, null, 2), 'utf8');
        const orch2 = createOrchestratorService({ ledgerPath: led, deps });
        orch2.recover();
        const before = orch2.getOperationState(p.operationId);
        assert.strictEqual(before.status, 'ambiguous');
        assert(orch2.listRecoveryItems().items.some((i) => i.operationId === p.operationId && i.kind === 'ambiguous'), '待处理列表应含待核对项');
        const rr = await orch2.reconcileOperation(p.operationId);
        assert.strictEqual(rr.ok, true, JSON.stringify(rr).slice(0, 400));
        const after = orch2.getOperationState(p.operationId);
        assert.strictEqual(after.status, 'verified', JSON.stringify(after).slice(0, 400));
        const ledOp = latestOp(led, (x) => x.operationId === p.operationId);
        assert(ledOp.reconciliation && ledOp.reconciliation.status === 'committed', JSON.stringify(ledOp.reconciliation));
        assert.strictEqual(orch2.listRecoveryItems().items.some((i) => i.operationId === p.operationId), false, 'verified 后应从待处理列表移除');
        assert.strictEqual(fixture.state.posts.length, postsAfterReal, '对账不得产生新 POST');
        orch2.dispose();
      });

      await test('E5 ambiguous 无对账规格：对账仍 unknown（绝不 not_committed）→ 保持 ambiguous → 交人工 handoff 只读；0 新 POST', async () => {
        const led = ledgerOf('e5');
        const orch = createOrchestratorService({ ledgerPath: led, deps });
        const args = submitArgs({ fields: [{ target: { role: 'textbox', name: '姓名' }, value: '无规格戊' }] });
        delete args.reconcile;
        const p = orch.planWriteTool({ tool: 'browser-submit', args });
        const dec = await orch.decideApproval({ approvalId: p.approvalId, decision: 'approved' });
        assert.strictEqual(dec.operationStatus, 'verified');
        const postsNow = fixture.state.posts.length;
        orch.dispose();
        const ledJson = readLedger(led);
        const op = ledJson.operations[p.operationId];
        op.status = 'ambiguous';
        op.attempts[0].status = 'ambiguous';
        op.lastError = { code: 'CLICK_OUTCOME_UNKNOWN', message: '点击提交后结果未知', sent: true, retryable: false };
        op.reconciliation = null;
        fs.writeFileSync(led, JSON.stringify(ledJson, null, 2), 'utf8');
        const orch2 = createOrchestratorService({ ledgerPath: led, deps });
        orch2.recover();
        const rr = await orch2.reconcileOperation(p.operationId);
        assert.strictEqual(rr.ok, true, JSON.stringify(rr).slice(0, 400));
        const st = orch2.getOperationState(p.operationId);
        assert.strictEqual(st.status, 'ambiguous', '无对账规格必须保持 ambiguous：' + JSON.stringify(st).slice(0, 300));
        const item1 = orch2.listRecoveryItems().items.find((i) => i.operationId === p.operationId);
        assert(item1 && item1.kind === 'ambiguous', JSON.stringify(item1 || null));
        assert(item1.reconciliation && item1.reconciliation.status === 'unknown', JSON.stringify(item1.reconciliation));
        assert.strictEqual(fixture.state.posts.length, postsNow);
        const hand = await orch2.handoffOperation(p.operationId);
        assert.strictEqual(hand.ok, true, JSON.stringify(hand));
        const st2 = orch2.getOperationState(p.operationId);
        assert.strictEqual(st2.status, 'handoff');
        const item2 = orch2.listRecoveryItems().items.find((i) => i.operationId === p.operationId);
        assert(item2 && item2.kind === 'handoff', JSON.stringify(item2 || null));
        assert.strictEqual(fixture.state.posts.length, postsNow);
        orch2.dispose();
      });

      await test('E6 点击后无成功标记：verify 失败 → handoff(VERIFY_FAILED)，POST 恰 1 次、不自动重试、错误说明含等待上限', async () => {
        const led = ledgerOf('e6');
        const orch = createOrchestratorService({ ledgerPath: led, deps });
        const before = fixture.state.posts.length;
        const p = orch.planWriteTool({
          tool: 'browser-submit',
          args: submitArgs({
            url: `${base}/nomarker`,
            fields: [{ target: { role: 'textbox', name: '姓名' }, value: '校验失败己' }],
            waitMs: 600
          })
        });
        assert.strictEqual(p.ok, true);
        const dec = await orch.decideApproval({ approvalId: p.approvalId, decision: 'approved' });
        assert.strictEqual(dec.operationStatus, 'handoff', JSON.stringify(dec).slice(0, 400));
        const st = orch.getOperationState(p.operationId);
        assert.strictEqual(st.status, 'handoff');
        assert.strictEqual(st.reason, 'VERIFY_FAILED', JSON.stringify(st).slice(0, 300));
        assert(st.error && st.error.message.includes('仍未看到成功标记'), JSON.stringify(st.error));
        assert.strictEqual(fixture.state.posts.length, before + 1, '点击恰 1 次，不自动重试');
        await sleep(300);
        assert.strictEqual(fixture.state.posts.length, before + 1, '不得后台重试');
        orch.dispose();
      });

      await test('E7 点击前预检失败（缺按钮）→ failed sent:false、POST 0 次；账本 attempts=1', async () => {
        const led = ledgerOf('e7');
        const orch = createOrchestratorService({ ledgerPath: led, deps });
        const before = fixture.state.posts.length;
        const p = orch.planWriteTool({
          tool: 'browser-submit',
          args: submitArgs({ url: `${base}/missing`, fields: [], submit: { role: 'button', name: '提交' } })
        });
        const dec = await orch.decideApproval({ approvalId: p.approvalId, decision: 'approved' });
        assert.strictEqual(dec.ok, true, '审批已受理并执行（执行失败体现在 operationStatus）');
        assert.strictEqual(dec.operationStatus, 'failed', JSON.stringify(dec).slice(0, 400));
        const st = orch.getOperationState(p.operationId);
        assert.strictEqual(st.status, 'failed');
        assert.strictEqual(st.error.code, 'TARGET_NOT_FOUND', JSON.stringify(st.error));
        const op = readLedger(led).operations[p.operationId];
        assert.strictEqual(op.attempts.length, 1);
        assert.strictEqual(op.attempts[0].error.sent, false);
        assert.strictEqual(fixture.state.posts.length, before);
        orch.dispose();
      });

      await test('E8 点击结果未知（sent:true 替身）→ ambiguous 不自动重试；controller.state 不泄漏 result；结果摘要安全', async () => {
        const led = ledgerOf('e8');
        let submitCalls = 0;
        let probes = 0;
        const unknownSvc = {
          async submit() {
            submitCalls += 1;
            const err = new Error('点击提交后结果未知（响应超时）');
            err.code = 'CLICK_OUTCOME_UNKNOWN';
            err.sent = true;
            throw err;
          },
          async probe() {
            probes += 1;
            return { ok: true, matched: false, matchedBy: null, matchedText: '', url: `${base}/status` };
          }
        };
        const orch = createOrchestratorService({ ledgerPath: led, deps: { getBrowserService: () => unknownSvc } });
        const p = orch.planWriteTool({
          tool: 'browser-submit',
          args: submitArgs({
            fields: [{ target: { role: 'textbox', name: '姓名' }, value: '未知庚' }],
            reconcile: { url: `${base}/status`, text: '已收到 未知庚' }
          })
        });
        assert.strictEqual(p.ok, true);
        const dec = await orch.decideApproval({ approvalId: p.approvalId, decision: 'approved' });
        assert.strictEqual(dec.operationStatus, 'ambiguous', JSON.stringify(dec).slice(0, 400));
        const st = orch.getOperationState(p.operationId);
        assert.strictEqual(st.status, 'ambiguous');
        assert.strictEqual(st.error.code, 'CLICK_OUTCOME_UNKNOWN');
        assert.strictEqual(submitCalls, 1, 'sent:true 不得自动重试');
        const stJson = JSON.stringify(st);
        assert.strictEqual(stJson.includes('未知庚'), false, 'operationState 不得泄漏字段值');
        // 对账未命中 → 仍 unknown → 保持 ambiguous，绝不 not_committed，也不重试
        const rr = await orch.reconcileOperation(p.operationId);
        assert.strictEqual(rr.ok, true, JSON.stringify(rr).slice(0, 300));
        const st2 = orch.getOperationState(p.operationId);
        assert.strictEqual(st2.status, 'ambiguous');
        const it2 = orch.listRecoveryItems().items.find((i) => i.operationId === p.operationId);
        assert(it2 && it2.kind === 'ambiguous' && it2.reconciliation && it2.reconciliation.status === 'unknown', JSON.stringify(it2 && it2.reconciliation));
        assert.strictEqual(submitCalls, 1, '对账不得再调用 submit');
        assert.strictEqual(probes, 1);
        orch.dispose();
      });

      await test('E9 点击时页面抛错（dispatched:true, ok:false）→ CLICK_OUTCOME_UNKNOWN sent:true → 编排层 ambiguous 不重试；attempts=1', async () => {
        const led = ledgerOf('e9');
        const svc = track(createBrowserService({ getProxy: () => '', getChromePath: () => chromePath, idleMs: 60000 }));
        await assert.rejects(
          () => svc.submit({
            url: `${base}/clickthrow`,
            fields: [{ target: { role: 'textbox', name: '姓名' }, value: '异常壬' }],
            submit: { role: 'button', name: '提交' },
            expect: { text: '提交成功' },
            waitMs: 600
          }),
          (e) => e && e.code === 'CLICK_OUTCOME_UNKNOWN' && e.sent === true
        );
        const orch = createOrchestratorService({ ledgerPath: led, deps: { getBrowserService: () => svc } });
        const p = orch.planWriteTool({
          tool: 'browser-submit',
          args: submitArgs({
            url: `${base}/clickthrow`,
            fields: [{ target: { role: 'textbox', name: '姓名' }, value: '异常壬' }],
            expect: { text: '提交成功' },
            waitMs: 600
          })
        });
        assert.strictEqual(p.ok, true);
        const dec = await orch.decideApproval({ approvalId: p.approvalId, decision: 'approved' });
        assert.strictEqual(dec.operationStatus, 'ambiguous', JSON.stringify(dec).slice(0, 400));
        const st = orch.getOperationState(p.operationId);
        assert.strictEqual(st.status, 'ambiguous');
        assert.strictEqual(st.error.code, 'CLICK_OUTCOME_UNKNOWN');
        const op = readLedger(led).operations[p.operationId];
        assert.strictEqual(op.attempts.length, 1, 'sent:true 不得自动重试');
        assert.strictEqual(op.attempts[0].error.sent, true);
        assert.strictEqual(JSON.stringify(st).includes('异常壬'), false, 'operationState 不得泄漏字段值');
        orch.dispose();
      });
    }

    // ==================================================================
    // 汇总
    // ==================================================================
  } finally {
    for (const svc of services) {
      try { await svc.dispose(); } catch { /* ignore */ }
    }
    try { if (fixture) await new Promise((r) => fixture.server.close(r)); } catch { /* ignore */ }
    try { if (proxy) await new Promise((r) => proxy.server.close(r)); } catch { /* ignore */ }
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.length - passed;
  console.log(`\nSUMMARY: ${passed}/${results.length} passed, ${failed} failed`);
  if (OUT_FILE) {
    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ suite: 'p1-b-browser-unit', node: process.version, chrome: chromePath, passed, failed, total: results.length, results }, null, 2), 'utf8');
    console.log(`out=${OUT_FILE}`);
  }
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('FATAL', err && err.stack ? err.stack : err);
  process.exit(2);
});