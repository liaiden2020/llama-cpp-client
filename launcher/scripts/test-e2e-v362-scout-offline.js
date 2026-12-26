'use strict';
/**
 * v3.6.2 模型猎手离线分支专项 E2E（TC-AGENT-005 / Q-AGENT-001 待确认项取证）
 *
 * 离线模拟方式：在隔离 userData 的 settings.json 里把 hfProxy 指向死代理 127.0.0.1:9，
 * 使 hf-service 对 hf-mirror.com / huggingface.co 的所有请求都 ECONNREFUSED，
 * 不改系统 hosts、不断网、不影响真实配置；恢复场景则用第二个隔离 userData（不带代理）。
 *
 * 覆盖：
 *  A 离线：模型猎手出人话错误卡 + 「重新检测」「网络设置」入口，不卡在「执行中」，不调用对话接口
 *  B 离线：点「重新检测」可再次执行并再次给出错误卡，不卡死、可继续操作
 *  C 恢复：网络可用时（同一构建、另一隔离配置）模型猎手正常出推荐列表
 *  D 全程无未捕获异常 / console.error
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const QAROOT = path.resolve(ROOT, '..', 'qa-results', 'v3.6.2', 'e2e-scout-offline');
const SHOTS = path.join(QAROOT, 'shots');
const ELECTRON_BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const DEAD_PROXY = '127.0.0.1:65400';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function strField(s) {
  const b = Buffer.from(String(s), 'utf8');
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(b.length));
  return Buffer.concat([len, b]);
}
function kvString(key, value) {
  const type = Buffer.alloc(4);
  type.writeUInt32LE(8);
  return Buffer.concat([strField(key), type, strField(value)]);
}
function writeFakeGguf(fp, { name, arch }) {
  const kvs = [kvString('general.architecture', arch), kvString('general.name', name)];
  const header = Buffer.alloc(24);
  header.write('GGUF', 0, 'ascii');
  header.writeUInt32LE(3, 4);
  header.writeBigUInt64LE(0n, 8);
  header.writeBigUInt64LE(BigInt(kvs.length), 16);
  fs.writeFileSync(fp, Buffer.concat([header, ...kvs]));
}
function getFreePort() {
  return new Promise((resolve, reject) => {
    const net = require('net');
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.exceptions = [];
    this.consoleErrors = [];
    this.closed = false;
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', (e) => reject(e));
    });
    const onDead = (why) => {
      this.closed = true;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error('CDP WebSocket 已断开: ' + why));
      }
      this.pending.clear();
    };
    this.ws.addEventListener('close', () => onDead('close'));
    this.ws.addEventListener('error', () => onDead('error'));
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message}: ${msg.error.data || ''}`));
        else resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails || {};
        this.exceptions.push(d.exception && d.exception.description ? d.exception.description : d.text || 'unknown exception');
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        const txt = (msg.params.args || []).map((a) => a.value || a.description || '').join(' ');
        if (!/Failed to load resource|ERR_CONNECTION_REFUSED|net::ERR_|status of 400|status of 404|status of 500|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN/i.test(txt)) this.consoleErrors.push(txt);
      }
    });
  }
  send(method, params = {}, timeoutMs = 25000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      if (this.closed || this.ws.readyState !== 1) {
        reject(new Error(`CDP 连接不可用 (readyState=${this.ws.readyState})`));
        return;
      }
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 命令超时 (${timeoutMs}ms): ${method}`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
        timer
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`页面执行异常: ${(d.exception && d.exception.description) || d.text}\n表达式: ${expression.slice(0, 200)}`);
    }
    return r.result ? r.result.value : undefined;
  }
  async waitFor(expression, { timeout = 15000, interval = 120, label = '' } = {}) {
    const start = Date.now();
    let lastErr = null;
    while (Date.now() - start < timeout) {
      try {
        const v = await this.eval(expression);
        if (v) return v;
      } catch (e) {
        if (/CDP WebSocket 已断开|CDP 连接不可用/.test(e.message || '')) throw e;
        lastErr = e;
      }
      await sleep(interval);
    }
    throw new Error(`等待超时 (${timeout}ms): ${label || expression}${lastErr ? ` | lastErr=${lastErr.message}` : ''}`);
  }
  async shot(filePath) {
    await sleep(300);
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(r.data, 'base64'));
    return filePath;
  }
  close() { try { this.ws.close(); } catch {} }
}

class Harness {
  constructor(tag, { deadProxy }) {
    this.tag = tag;
    this.deadProxy = deadProxy;
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), `llama-scout-${tag}-`));
    this.userData = path.join(this.base, 'userData');
    this.modelsDir = path.join(this.base, 'models');
    fs.mkdirSync(this.userData, { recursive: true });
    fs.mkdirSync(this.modelsDir, { recursive: true });
    writeFakeGguf(path.join(this.modelsDir, 'MockScout.gguf'), { name: 'MockScout', arch: 'llama' });
    this.cdp = null;
    this.proc = null;
    this.results = [];
    this.llamaPort = 0;
  }
  async check(name, fn) {
    const t0 = Date.now();
    try {
      const detail = await fn();
      this.results.push({ name, status: 'passed', durationMs: Date.now() - t0, detail: detail || '' });
      console.log(`  ok  ${name}${detail ? ' — ' + detail : ''}`);
    } catch (e) {
      this.results.push({ name, status: 'failed', durationMs: Date.now() - t0, detail: e.message || String(e) });
      console.error(`  FAIL ${name}\n       ${e.message || e}`);
    }
  }
  writeSettings() {
    const settings = {
      port: this.llamaPort,
      modelsDir: this.modelsDir,
      autoStart: false,
      closeToTray: false,
      temperature: 0.7,
      topP: 0.95,
      topK: 20,
      repeatPenalty: 1.05,
      maxTokens: 256,
      ctxSize: 16384,
      parallelSlots: 1,
      flashAttn: 'on',
      kvCacheType: 'f16',
      threads: -1,
      thinkingLevel: 'medium',
      systemPrompt: '',
      hfRoute: 'auto',
      hfCustomMirror: '',
      hfProxy: this.deadProxy ? DEAD_PROXY : ''
    };
    fs.writeFileSync(path.join(this.userData, 'settings.json'), JSON.stringify(settings, null, 2));
    return settings;
  }
  async launch() {
    this.llamaPort = await getFreePort();
    this.settings = this.writeSettings();
    const portFile = path.join(this.userData, 'DevToolsActivePort');
    try { if (fs.existsSync(portFile)) fs.unlinkSync(portFile); } catch {}
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    this.proc = spawn(ELECTRON_BIN, [ROOT, `--user-data-dir=${this.userData}`, '--remote-debugging-port=0', '--no-first-run'], {
      cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    this.proc.stderr.on('data', (b) => { stderr += b.toString('utf8'); });
    this.proc.stdout.on('data', () => {});
    const start = Date.now();
    let wsUrl = '';
    while (Date.now() - start < 35000) {
      if (this.proc.exitCode !== null) throw new Error(`Electron 提前退出 code=${this.proc.exitCode}\n${stderr.slice(-1500)}`);
      if (fs.existsSync(portFile)) {
        try {
          const lines = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
          if (lines[0] && Number(lines[0]) > 0) {
            const res = await fetch(`http://127.0.0.1:${lines[0]}/json/list`, { signal: AbortSignal.timeout(1500) });
            const list = await res.json();
            const page = list.find((t) => t.type === 'page' && /index\.html/.test(t.url));
            if (page && page.webSocketDebuggerUrl) { wsUrl = page.webSocketDebuggerUrl; break; }
          }
        } catch {}
      }
      await sleep(200);
    }
    if (!wsUrl) throw new Error(`35 秒内未找到 Electron 调试目标\n${stderr.slice(-1200)}`);
    this.cdp = new CdpClient(wsUrl);
    await this.cdp.ready;
    await this.cdp.send('Runtime.enable');
    await this.cdp.send('Page.enable');
    await this.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await this.cdp.waitFor('!!window.launcher && !!document.getElementById("navAgents")', { timeout: 20000, label: '启动台首屏就绪' });
    await sleep(600);
    await this.cdp.eval(`(() => { const b = document.getElementById('btnUpdateLater'); if (b) b.click(); return true; })()`);
    await this.instrumentFetch();
  }
  async instrumentFetch() {
    await this.cdp.eval(`(() => {
      window.__reqBodies = [];
      if (!window.__origFetchScout) {
        window.__origFetchScout = window.fetch.bind(window);
        window.fetch = function(input, init) {
          try {
            const url = typeof input === 'string' ? input : (input && input.url) || '';
            const b = init && typeof init.body === 'string' ? init.body : null;
            if (/\\/v1\\/chat\\/completions/.test(url) && b) window.__reqBodies.push(JSON.parse(b));
          } catch {}
          return window.__origFetchScout(input, init);
        };
      }
      return true;
    })()`);
  }
  async closeWindow() {
    if (this.cdp) {
      try { await this.cdp.eval('window.launcher.win.close(), true'); } catch {}
      this.cdp.close();
      this.cdp = null;
    }
    if (this.proc && this.proc.exitCode === null) {
      await sleep(900);
      try { execFileSync('taskkill', ['/pid', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      await sleep(350);
    }
  }
  async cleanup() {
    await this.closeWindow();
    try { fs.rmSync(this.base, { recursive: true, force: true }); } catch {}
  }
  async click(sel) {
    const r = await this.cdp.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) return 'MISSING';
      el.click();
      return 'OK';
    })()`);
    assert(r === 'OK', `点击失败，找不到元素 ${sel}`);
  }
  async setInput(sel, value) {
    await this.cdp.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) throw new Error('missing input ${sel}');
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
  }
}

async function chooseSkill(h, id) {
  const open = await h.cdp.eval(`!document.getElementById('agentMenu').hidden`);
  if (!open) {
    await h.click('#btnAgentChip');
    await h.cdp.waitFor(`!document.getElementById('agentMenu').hidden`, { timeout: 4000, label: '技能菜单打开' });
  }
  await sleep(180);
  await h.click(`.am-item[data-agent=${JSON.stringify(id)}]`);
  await h.cdp.waitFor(`document.getElementById('agentChipName').textContent.trim() !== ''`, { timeout: 3000, label: '技能切换完成' });
  await sleep(260);
}

const CARD_READY = `(() => { const cards = document.querySelectorAll('.tool-response'); const last = cards[cards.length - 1]; return !!(last && (last.querySelector('.tc-error-text') || last.querySelector('.tc-hf-list'))) && !document.querySelector('.msg-assistant.is-streaming'); })()`;

function readCard(h) {
  return h.cdp.eval(`(() => {
    const cards = document.querySelectorAll('.tool-response');
    const last = cards[cards.length - 1];
    const items = last ? Array.from(last.querySelectorAll('.tc-hf-list [data-model], .tc-hf-list .hf-item, .tc-hf-list li')) : [];
    return {
      err: last ? ((last.querySelector('.tc-error-text') || {}).textContent || '').trim() : '',
      hasList: !!(last && last.querySelector('.tc-hf-list')),
      listCount: items.length,
      actions: last ? Array.from(last.querySelectorAll('[data-diag-act="retry-tool-msg"], [data-hf-act="open-net-settings"]')).map((b) => b.textContent.trim()) : [],
      pending: !!(last && last.querySelector('.is-pending')),
      streaming: !!document.querySelector('.msg-assistant.is-streaming'),
      inputUsable: (() => { const i = document.getElementById('input'); return !!i && !i.disabled; })(),
      reqCount: window.__reqBodies.length
    };
  })()`);
}

async function playScout(h, { shotPrefix }) {
  await chooseSkill(h, 'model-scout');
  const st = await h.cdp.eval(`(() => ({ name: document.getElementById('agentChipName').textContent.trim(), modelHidden: document.getElementById('btnModelPicker').hidden }))()`);
  assert.equal(st.name, '模型猎手', `应切到模型猎手，实际 ${st.name}`);
  assert(st.modelHidden, '模型猎手为工具技能，应隐藏模型入口');
  const beforeReq = await h.cdp.eval('window.__reqBodies.length');
  await h.setInput('#input', '推荐适合我 16G 显卡的最新开源模型');
  await sleep(100);
  const t0 = Date.now();
  await h.click('#btnSend');
  await h.cdp.waitFor(CARD_READY, { timeout: 30000, interval: 150, label: '模型猎手结果卡出现' });
  const elapsedMs = Date.now() - t0;
  await sleep(400);
  const res = await readCard(h);
  await h.cdp.shot(path.join(SHOTS, `${shotPrefix}.png`));
  assert.equal(res.reqCount, beforeReq, '模型猎手不应调用 /v1/chat/completions');
  assert(!res.pending, '不应停留在「执行中」');
  assert(!res.streaming, '不应停留在流式生成状态');
  assert(res.inputUsable, '结果出现后输入框应仍可用');
  return { ...res, elapsedMs, beforeReq };
}

async function runOffline() {
  const h = new Harness('offline', { deadProxy: true });
  try {
    await h.launch();
    let first = null;
    const settingsPath = path.join(h.userData, 'settings.json');
    await h.check('P0a 诊断：设置文件落盘内容与主进程读回是否一致', async () => {
      const txt = fs.readFileSync(settingsPath, 'utf8');
      const onDisk = JSON.parse(txt);
      const before = await h.cdp.eval('window.launcher.hf.testNetwork()');
      const setRes = await h.cdp.eval(`window.launcher.updateSettings({ hfProxy: ${JSON.stringify(DEAD_PROXY)} })`);
      const after = await h.cdp.eval('window.launcher.hf.testNetwork()');
      const routesOf = (r) => ((r && r.routes) || []).map((x) => `${x.key}:${x.ok ? 'OK' : 'FAIL'}(${x.message})`).join(' | ');
      const txt2 = fs.readFileSync(settingsPath, 'utf8');
      console.log(`    [诊断] 启动前写入 hfProxy=${DEAD_PROXY}；磁盘现值 hfProxy=${JSON.stringify(JSON.parse(txt2).hfProxy)} port=${JSON.parse(txt2).port}`);
      console.log(`    [诊断] 运行时 testNetwork（文件值）：${routesOf(before)}`);
      console.log(`    [诊断] updateSettings 返回：${JSON.stringify(setRes && { ok: setRes.ok, message: setRes.message })}`);
      console.log(`    [诊断] 运行时 testNetwork（IPC 设值后）：${routesOf(after)}`);
      return `磁盘 hfProxy=${JSON.stringify(onDisk.hfProxy)}；文件值线路=${routesOf(before)}；IPC设值后=${routesOf(after)}`;
    });
    await h.check('P0b 前置：死代理对本进程网络生效（testNetwork 两条公共线路均应失败）', async () => {
      const r = await h.cdp.eval('window.launcher.hf.testNetwork()');
      const routes = (r && r.routes) || [];
      const summary = routes.map((x) => `${x.key}:${x.ok ? 'OK' : 'FAIL'}(${x.message})`).join(' | ');
      assert(routes.length >= 2, `testNetwork 应返回两条公共线路，实际 ${routes.length}`);
      assert(!r.ok, `死代理下 testNetwork 应判定全部线路不可用，实际 ok=${r.ok}；${summary}`);
      assert(routes.every((x) => !x.ok), `死代理下每条线路都应失败；${summary}`);
      return summary;
    });
    await h.check('A 离线（代理不可用）：模型猎手出人话错误卡 + 重新检测 / 网络设置入口，不卡在执行中', async () => {
      first = await playScout(h, { shotPrefix: '01-scout-hfproxy-dead' });
      assert(!first.hasList, '离线时不应出现推荐列表');
      assert(first.err.length > 0, '应给出人话错误卡文案');
      assert(/失败|异常|HTTP\s*\d{3}|超时|网络/.test(first.err), `错误卡应说明失败原因：${first.err}`);
      assert(first.actions.some((t) => t.includes('重新检测')), `错误卡应有「重新检测」：${JSON.stringify(first.actions)}`);
      assert(first.actions.some((t) => t.includes('网络')), `错误卡应有「网络设置」入口：${JSON.stringify(first.actions)}`);
      assert(first.elapsedMs < 25000, `离线错误应在 25 秒内给出，实测 ${first.elapsedMs}ms`);
      return `用时 ${first.elapsedMs}ms；err=「${first.err.slice(0, 60)}」；按钮=${first.actions.join('/')}`;
    });
    await h.check('B 离线：点「重新检测」可再次执行并再次给出错误卡，不卡死', async () => {
      assert(first && first.actions.length, '前置：错误卡需带按钮');
      const beforeReq = await h.cdp.eval('window.__reqBodies.length');
      const t0 = Date.now();
      await h.click('[data-diag-act="retry-tool-msg"]');
      await h.cdp.waitFor(`(() => { const cards = document.querySelectorAll('.tool-response'); const last = cards[cards.length - 1]; return !!(last && !last.querySelector('.is-pending')) && !document.querySelector('.msg-assistant.is-streaming'); })()`, { timeout: 30000, interval: 150, label: '重新检测结束' });
      const elapsedMs = Date.now() - t0;
      await sleep(400);
      const res = await readCard(h);
      await h.cdp.shot(path.join(SHOTS, '02-scout-retry-still-offline.png'));
      assert.equal(res.reqCount, beforeReq, '重新检测不应调用 /v1/chat/completions');
      assert(!res.pending, '重新检测后不应卡在执行中');
      assert(res.err.length > 0 || res.hasList, '应给出结果或人话错误卡');
      assert(res.inputUsable, '重新检测后输入框应可用');
      return `重试用时 ${elapsedMs}ms；err=「${res.err.slice(0, 50)}」`;
    });
    await h.check('D1 离线会话运行期无未捕获异常 / console.error（已过滤预期网络错误）', async () => {
      assert.equal(h.cdp.exceptions.length, 0, `页面异常: ${h.cdp.exceptions.join(' | ')}`);
      assert.equal(h.cdp.consoleErrors.length, 0, `console.error: ${h.cdp.consoleErrors.join(' | ')}`);
      return 'exceptions=0, consoleErrors=0';
    });
    return { settings: { hfProxy: DEAD_PROXY, hfRoute: 'auto' }, first, results: h.results, exceptions: h.cdp ? h.cdp.exceptions.slice() : [], consoleErrors: h.cdp ? h.cdp.consoleErrors.slice() : [] };
  } finally {
    await h.cleanup();
  }
}

async function runOnline() {
  const h = new Harness('online', { deadProxy: false });
  try {
    await h.launch();
    let res = null;
    await h.check('C 恢复（网络可用）：模型猎手正常出推荐列表，不再出错误卡', async () => {
      res = await playScout(h, { shotPrefix: '03-scout-online-recovered' });
      assert(res.hasList, `网络可用时应出推荐列表；实际 err=「${res.err}」`);
      assert(res.listCount > 0, `推荐列表应有条目，实际 ${res.listCount}`);
      return `列表条目 ${res.listCount} 条；用时 ${res.elapsedMs}ms`;
    });
    await h.check('D2 在线会话运行期无未捕获异常 / console.error', async () => {
      assert.equal(h.cdp.exceptions.length, 0, `页面异常: ${h.cdp.exceptions.join(' | ')}`);
      assert.equal(h.cdp.consoleErrors.length, 0, `console.error: ${h.cdp.consoleErrors.join(' | ')}`);
      return 'exceptions=0, consoleErrors=0';
    });
    return { settings: { hfProxy: '', hfRoute: 'auto' }, online: res, results: h.results, exceptions: h.cdp ? h.cdp.exceptions.slice() : [], consoleErrors: h.cdp ? h.cdp.consoleErrors.slice() : [] };
  } finally {
    await h.cleanup();
  }
}

async function run() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const startedAt = new Date().toISOString();
  console.log(`模型猎手离线分支专项 E2E（离线模拟：hfProxy=${DEAD_PROXY}）`);
  const offline = await runOffline();
  const online = await runOnline();
  const results = [...offline.results, ...online.results];
  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.filter((r) => r.status === 'failed').length;
  const out = {
    suite: 'v3.6.2 模型猎手离线分支专项 E2E',
    at: new Date().toISOString(),
    startedAt,
    isolated: '临时 userData + 随机端口 + 假 GGUF；离线用 hfProxy 指向死代理 127.0.0.1:9，未改系统 hosts / 未影响真实配置',
    passed,
    failed,
    offline: { settings: offline.settings, first: offline.first, exceptions: offline.exceptions, consoleErrors: offline.consoleErrors },
    online: { settings: online.settings, card: online.online, exceptions: online.exceptions, consoleErrors: online.consoleErrors },
    results
  };
  fs.writeFileSync(path.join(QAROOT, 'results.json'), JSON.stringify(out, null, 2));
  console.log(`\n模型猎手离线分支 E2E：${passed} passed / ${failed} failed`);
  if (failed) process.exitCode = 1;
}

run().catch((e) => { console.error(e); process.exitCode = 1; });

