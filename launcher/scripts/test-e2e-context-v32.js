'use strict';
/**
 * v3.2 T1-3 隔离 Mock E2E（临时 userData + 随机 Mock 端口；不触碰真实 9931 / settings.json）
 * 覆盖：
 * - 服务停止时底栏显示「上下文 —」；启动后解析上限（/v1/models meta.n_ctx → /props?model= → 本地 effectiveCtxSize）
 * - 草稿 input debounce 180ms 更新草稿占用，tooltip 拆分 system/历史/草稿/预留输出，原生训练上限提示
 * - stream_options.include_usage:true；结束 usage 写 conv.ctxBaseline / msg.usage；刷新页面后选回会话数值不丢
 * - 模型切换刷新上限来源；80% 接近上限 / 95% 危险预警与动作文案
 * - 生成中按 per-token predicted_n 实时增长；400 stream_options 降级重试恰好一次并改用 timings 兜底基线
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const REPO = path.resolve(ROOT, '..');
const QAROOT = path.resolve(REPO, 'qa-results', 'v3.2', 't1-3');
const SHOTS = path.join(QAROOT, 'mock-shots');
const ELECTRON_BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const TASKKILL_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const QWEN4_TEMPLATE = `{%- set reasoning_effort = reasoning_effort | default(none) -%}
{%- if reasoning_effort is not none and reasoning_effort not in ('xhigh', 'high', 'low', 'off') -%}
{{- raise_exception('Unexpected reasoning effort ' ~ reasoning_effort) -}}
{%- endif -%}
{%- if enable_thinking is defined and not enable_thinking -%}
{%- set reasoning_effort = none -%}
{%- endif -%}
{%- if reasoning_effort is none -%}
{%- set reasoning_effort = 'high' -%}
{%- endif -%}
{{ reasoning_effort }}`;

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
function writeFakeGguf(fp, { name, arch, template }) {
  const kvs = [kvString('general.architecture', arch), kvString('general.name', name), kvString('tokenizer.chat_template', template)];
  const header = Buffer.alloc(24);
  header.write('GGUF', 0, 'ascii');
  header.writeUInt32LE(3, 4);
  header.writeBigUInt64LE(0n, 8);
  header.writeBigUInt64LE(BigInt(kvs.length), 16);
  fs.writeFileSync(fp, Buffer.concat([header, ...kvs]));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function startMockServer(port, state) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, `http://127.0.0.1:${port}`);
    if (req.method === 'GET' && u.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (req.method === 'GET' && u.pathname === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'Qwen4', object: 'model', owned_by: 'mock', status: { value: 'loaded', args: [] }, meta: { n_ctx: 16384, n_ctx_train: 1048576 } },
          { id: 'PropsModel', object: 'model', owned_by: 'mock', status: { value: 'loaded', args: [] } },
          { id: 'LocalModel', object: 'model', owned_by: 'mock', status: { value: 'loaded', args: [] } }
        ]
      }));
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/props' || u.pathname === '/v1/props')) {
      const model = u.searchParams.get('model') || '';
      state.propsQueries.push({ model, bare: !model });
      let nCtx = 0;
      if (model === 'PropsModel') nCtx = 24576;
      else if (model === 'Qwen4') nCtx = 16384;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        role: model ? 'model' : 'router',
        default_generation_settings: { n_ctx: nCtx },
        total_slots: 1
      }));
      return;
    }
    if (req.method === 'POST' && u.pathname === '/v1/chat/completions') {
    if (req.headers && req.headers['x-launcher-warmup'] === '1') { req.resume(); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'length' }] })); return; }
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', async () => {
        let body = {};
        try { body = JSON.parse(raw); } catch {}
        state.requests.push({ at: Date.now(), body });
        if (typeof state.hook === 'function') {
          try {
            const handled = await state.hook(body, state.requests.length, res);
            if (handled) return;
          } catch (e) {
            if (!res.writableEnded) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: { message: e.message } }));
            }
            return;
          }
        }
        const plan = typeof state.plan === 'function' ? (state.plan(body, state.requests.length) || {}) : {};
        const contentText = plan.content !== undefined ? plan.content : '一二三四五六七八九十';
        const interval = plan.intervalMs !== undefined ? plan.intervalMs : 60;
        const chunks = [];
        let n = 0;
        const perToken = plan.perTokenTimings !== false;
        const chars = Array.from(contentText);
        const piece = Math.max(1, plan.contentPiece || 1);
        for (let i = 0; i < chars.length; i += piece) {
          n += 1;
          const c = { delta: { content: chars.slice(i, i + piece).join('') } };
          if (perToken) c.timings = { prompt_n: 100, prompt_per_second: 60, predicted_n: n, predicted_per_second: 20.5, predicted_ms: 40 };
          chunks.push(c);
        }
        chunks.push({ delta: {}, finishReason: plan.finishReason || 'stop' });
        let finalN = n;
        if (typeof plan.finalPredictedN === 'number') finalN = plan.finalPredictedN;
        const fin = { delta: {} };
        if (plan.finalTimings !== false) {
          fin.timings = {
            prompt_n: plan.promptN !== undefined ? plan.promptN : 100,
            cache_n: plan.cacheN !== undefined ? plan.cacheN : 0,
            predicted_n: finalN,
            predicted_per_second: 20.4,
            predicted_ms: 40
          };
        }
        const wantsUsage = plan.includeUsage !== false && body.stream_options && body.stream_options.include_usage === true;
        if (wantsUsage) {
          fin.usage = plan.usage || { prompt_tokens: 520, completion_tokens: finalN, total_tokens: 520 + finalN, prompt_tokens_details: { cached_tokens: 0 } };
        }
        if (fin.timings || fin.usage) chunks.push(fin);
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        let idx = 0;
        let closed = false;
        res.on('close', () => { closed = true; });
        const sendNext = () => {
          if (closed || res.writableEnded || res.destroyed) return;
          if (idx >= chunks.length) {
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
          const c = chunks[idx++];
          const payload = {
            id: 'chatcmpl-mock-' + state.requests.length,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: body.model || 'Qwen4',
            choices: c.usage ? [] : [{ index: 0, delta: c.delta || {}, finish_reason: c.finishReason || null }]
          };
          if (c.timings) payload.timings = c.timings;
          if (c.usage) payload.usage = c.usage;
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
          setTimeout(sendNext, interval);
        };
        setTimeout(sendNext, plan.initialDelayMs !== undefined ? plan.initialDelayMs : 15);
      });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'mock route not found: ' + u.pathname } }));
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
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
      for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('CDP WebSocket 已断开: ' + why)); }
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
        if (!/Failed to load resource|ERR_CONNECTION_REFUSED|net::ERR_|status of 400|status of 404|status of 500/i.test(txt)) this.consoleErrors.push(txt);
      }
    });
  }
  send(method, params = {}, timeoutMs = 25000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      if (this.closed || this.ws.readyState !== 1) { reject(new Error(`CDP 连接不可用 (readyState=${this.ws.readyState})`)); return; }
      const timer = setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP 命令超时 (${timeoutMs}ms): ${method}`)); }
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
  async waitFor(expression, { timeout = 15000, interval = 100, label = '' } = {}) {
    const start = Date.now();
    let lastErr = null;
    while (Date.now() - start < timeout) {
      try { const v = await this.eval(expression); if (v) return v; }
      catch (e) { if (/CDP WebSocket 已断开|CDP 连接不可用/.test(e.message || '')) throw e; lastErr = e; }
      await sleep(interval);
    }
    throw new Error(`等待超时 (${timeout}ms): ${label || expression}${lastErr ? ` | lastErr=${lastErr.message}` : ''}`);
  }
  async shot(filePath) {
    await sleep(220);
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(r.data, 'base64'));
    return filePath;
  }
  close() { try { this.ws.close(); } catch {} }
}

class Harness {
  constructor() {
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-t13-e2e-'));
    this.userData = path.join(this.base, 'userData');
    this.modelsDir = path.join(this.base, 'models');
    fs.mkdirSync(this.userData, { recursive: true });
    fs.mkdirSync(this.modelsDir, { recursive: true });
    for (const id of ['Qwen4', 'PropsModel', 'LocalModel']) {
      writeFakeGguf(path.join(this.modelsDir, `${id}.gguf`), { name: id, arch: 'qwen4', template: QWEN4_TEMPLATE });
    }
    this.mockState = { requests: [], hook: null, plan: null, propsQueries: [] };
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
      console.error(`  FAIL ${name}\n       ${e.stack || e.message}`);
      try { await this.cdp.shot(path.join(SHOTS, `FAIL-${this.results.length}.png`)); } catch {}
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
      maxTokens: 512,
      ctxSize: 8192,
      parallelSlots: 1,
      flashAttn: 'on',
      kvCacheType: 'f16',
      threads: -1,
      thinkingLevel: 'off',
      systemPrompt: '',
      hfRoute: 'custom',
      hfCustomMirror: 'http://127.0.0.1:9'
    };
    fs.writeFileSync(path.join(this.userData, 'settings.json'), JSON.stringify(settings, null, 2));
  }
  async launch() {
    this.llamaPort = await getFreePort();
    this.writeSettings();
    const portFile = path.join(this.userData, 'DevToolsActivePort');
    try { if (fs.existsSync(portFile)) fs.unlinkSync(portFile); } catch {}
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    this.proc = spawn(ELECTRON_BIN, [ROOT, `--user-data-dir=${this.userData}`, '--remote-debugging-port=0', '--no-first-run', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'], {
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
    await this.cdp.waitFor('!!window.launcher && !!document.getElementById("ctxMeter")', { timeout: 20000, label: '启动台首屏就绪' });
    await sleep(600);
    await this.cdp.eval(`(() => { const b = document.getElementById('btnUpdateLater'); if (b) b.click(); return true; })()`);
    await this.instrumentFetch();
  }
  async instrumentFetch() {
    await this.cdp.eval(`(() => {
      window.__reqBodies = [];
      if (!window.__origFetchForCtx) {
        window.__origFetchForCtx = window.fetch.bind(window);
        window.fetch = function(input, init) {
          try {
            const url = typeof input === 'string' ? input : (input && input.url) || '';
            const b = init && typeof init.body === 'string' ? init.body : null;
            if (/\\/v1\\/chat\\/completions/.test(url) && b && !(init && init.headers && (init.headers['X-Launcher-Warmup'] === '1' || init.headers['x-launcher-warmup'] === '1'))) window.__reqBodies.push(JSON.parse(b));
          } catch {}
          return window.__origFetchForCtx(input, init);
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
      await sleep(1000);
      try { execFileSync(TASKKILL_EXE, ['/pid', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      await sleep(400);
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
  async setInput(sel, value, fireOnlyInput = false) {
    await this.cdp.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) throw new Error('missing input ${sel}');
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      ${fireOnlyInput ? '' : "el.dispatchEvent(new Event('change', { bubbles: true }));"}
      return true;
    })()`);
  }
  async selectModel(id) {
    await this.cdp.eval(`(() => { document.body.click(); const b = document.getElementById('btnModelPicker'); if (b) b.click(); return true; })()`);
    await this.cdp.waitFor(`!document.getElementById('modelMenu').hidden && !!document.querySelector('.m-item[data-model=${JSON.stringify(id)}]')`, { timeout: 6000, label: `模型菜单出现 ${id}` });
    await this.click(`.m-item[data-model=${JSON.stringify(id)}]`);
    await sleep(350);
  }
  async newChat() {
    await this.click('#btnNewChat');
    await sleep(260);
  }
  async meter() {
    return this.cdp.eval(`(() => {
      const m = document.getElementById('ctxMeter');
      if (!m) return null;
      const w = document.getElementById('ctxWarn');
      return {
        text: document.getElementById('ctxText').textContent,
        title: m.title,
        aria: m.getAttribute('aria-label') || '',
        used: m.dataset.used ? Number(m.dataset.used) : null,
        limit: m.dataset.limit ? Number(m.dataset.limit) : null,
        pct: m.dataset.pct ? Number(m.dataset.pct) : null,
        level: m.dataset.level || '',
        source: m.dataset.source || '',
        baseline: m.dataset.baseline || '',
        streaming: Number(m.dataset.streaming || 0),
        cls: m.className,
        fillWidth: document.getElementById('ctxFill').style.width,
        warnHidden: !!(w && w.hidden),
        warnText: w ? w.textContent : '',
        warnClass: w ? w.className : ''
      };
    })()`);
  }
  async latestConv() {
    return this.cdp.eval(`(() => {
      try {
        const list = JSON.parse(localStorage.getItem('llamaLauncher.conversations.v2') || '[]');
        if (!list.length) return null;
        return list.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
      } catch { return null; }
    })()`);
  }
  async waitStreamDone(timeout = 15000) {
    await this.cdp.waitFor(`!document.querySelector('.msg-assistant.is-streaming') && !document.getElementById('btnSend').classList.contains('is-stop')`, { timeout, interval: 100, label: '生成结束' });
    await sleep(240);
  }
  async startSend(text) {
    const before = await this.cdp.eval('window.__reqBodies.length');
    await this.setInput('#input', text);
    await sleep(230);
    await this.cdp.waitFor(`!document.getElementById('btnSend').disabled`, { timeout: 4000, label: '发送按钮可用' });
    await this.click('#btnSend');
    await this.cdp.waitFor(`window.__reqBodies.length > ${before}`, { timeout: 5000, label: '请求已发出' });
  }
  async waitCond(fn, timeout = 8000, interval = 80, label = '') {
    const start = Date.now();
    let last = null;
    while (Date.now() - start < timeout) {
      last = await fn();
      if (last && last.ok) return last;
      await sleep(interval);
    }
    throw new Error(`条件等待超时 (${timeout}ms): ${label} | last=${JSON.stringify(last)}`);
  }
}

async function run() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const h = new Harness();
  let server = null;
  try {
    await h.launch();

    await h.check('服务未启动：底栏优雅显示「上下文 —」且无异常', async () => {
      await h.cdp.waitFor('document.body.dataset.service === "stopped" || document.body.dataset.service === "error"', { timeout: 6000, label: '服务停止态' });
      await sleep(250);
      const m = await h.meter();
      assert.equal(m.text, '上下文 —', `停止态应显示 上下文 —，实际 ${m.text}`);
      assert.equal(m.level, 'none');
      assert(m.title.includes('模型服务未运行'), `tooltip 应说明原因: ${m.title}`);
      await h.cdp.shot(path.join(SHOTS, '00-service-stopped.png'));
      return `text="${m.text}"，title 首行「${m.title.split('\n')[0]}」`;
    });

    server = await startMockServer(h.llamaPort, h.mockState);
    await h.cdp.eval('window.launcher.start()');
    await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '接管 Mock 服务 running' });
    await sleep(450);
    await h.selectModel('Qwen4');

    await h.check('上限解析：/v1/models meta.n_ctx=16384、原生训练上限 1,048,576、tooltip 四段拆分', async () => {
      const got = await h.waitCond(async () => {
        const m = await h.meter();
        return { ok: m.limit === 16384 && m.source === 'models' && m.text.includes('/ 16K'), m };
      }, 6000, 100, '上限 16K');
      const m = got.m;
      assert.equal(m.limit, 16384);
      assert.equal(m.source, 'models');
      assert(m.cls.includes('is-empty') === false);
      assert(m.title.includes('原生训练上下文：1,048,576'), `tooltip 应区分原生训练上限: ${m.title}`);
      assert(m.title.includes('不是当前槽位可用上限'), 'tooltip 应说明不是当前槽位可用上限');
      assert(m.title.includes('system ≈') && m.title.includes('历史 ≈') && m.title.includes('草稿 ≈') && m.title.includes('预留输出 maxTokens：512'), `tooltip 拆分缺失: ${m.title}`);
      await h.cdp.shot(path.join(SHOTS, '01-limit-resolved.png'));
      return `${m.text}；source=${m.source}；title 含原生训练上限与四段拆分`;
    });

    await h.check('草稿 input debounce 180ms：仅改草稿占用与 tooltip 草稿拆分', async () => {
      await h.newChat();
      await sleep(300);
      const before = await h.meter();
      await h.setInput('#input', '你好世界abcd', true);
      const immediate = await h.cdp.eval("document.getElementById('ctxText').textContent");
      await sleep(320);
      const after = await h.meter();
      const delta = after.used - before.used;
      assert.equal(delta, 4 + 8, `草稿 你好世界abcd 按 Qwen4 校准系数应增加 ${4 + 8} tokens，实际 ${delta}`);
      assert(after.title.includes(`草稿 ≈ ${4 + 8}`), `tooltip 应显示草稿 ≈ ${4 + 8}: ${after.title}`);
      console.log(`       (immediate="${immediate}" → debounced used=${after.used}, +${delta})`);
      await h.cdp.shot(path.join(SHOTS, '02-draft-debounce.png'));
      return `${after.text}；used ${before.used}→${after.used}（+${delta}）`;
    });

    await h.check('模型切换刷新上限：/props?model= 24576 → 本地 effectiveCtxSize 8192 → /v1/models 16384', async () => {
      await h.newChat();
      await h.selectModel('PropsModel');
      const props = await h.waitCond(async () => {
        const m = await h.meter();
        return { ok: m.limit === 24576 && m.source === 'props', m };
      }, 5000, 100, 'props 上限 24576');
      assert(props.m.text.includes('/ 24K'), `应显示 24K: ${props.m.text}`);
      assert(props.m.title.includes('/props?model= default_generation_settings.n_ctx'), `来源文案不符: ${props.m.title}`);
      assert(h.mockState.propsQueries.some((q) => q.model === 'PropsModel' && !q.bare), `/props 必须带 ?model=，实际 ${JSON.stringify(h.mockState.propsQueries)}`);

      await h.selectModel('LocalModel');
      const local = await h.waitCond(async () => {
        const m = await h.meter();
        return { ok: m.limit === 8192 && m.source === 'local', m };
      }, 5000, 100, 'local 上限 8192');
      assert(local.m.text.includes('/ 8K'), `应显示 8K: ${local.m.text}`);
      assert(local.m.title.includes('本地设置 effectiveCtxSize 回退'), `回退来源文案不符: ${local.m.title}`);

      await h.selectModel('Qwen4');
      const back = await h.waitCond(async () => {
        const m = await h.meter();
        return { ok: m.limit === 16384 && m.source === 'models', m };
      }, 5000, 100, '切回 models 上限 16384');
      await h.cdp.shot(path.join(SHOTS, '03-model-switch-limit.png'));
      return `PropsModel→24K(${props.m.source})；LocalModel→8K(${local.m.source})；Qwen4→16K(${back.m.source})`;
    });

    await h.check('usage 基线：请求带 stream_options.include_usage；结束写 conv.ctxBaseline / msg.usage 并显示 ≈ 530', async () => {
      await h.newChat();
      h.mockState.plan = () => ({
        content: '一二三四五六七八九十',
        intervalMs: 40,
        includeUsage: true,
        usage: { prompt_tokens: 520, completion_tokens: 10, total_tokens: 530 }
      });
      const reqBefore = h.mockState.requests.length;
      await h.startSend('请回答十个字');
      const live = await h.waitCond(async () => {
        const m = await h.meter();
        return { ok: m.streaming > 0, m };
      }, 4000, 50, '生成中用量增长');
      await h.waitStreamDone();
      const req = h.mockState.requests[reqBefore] && h.mockState.requests[reqBefore].body;
      assert(req && req.stream_options && req.stream_options.include_usage === true, `请求应带 stream_options.include_usage=true: ${JSON.stringify(req && req.stream_options)}`);
      const conv = await h.latestConv();
      const lastMsg = (conv.messages || []).filter((m) => m.role === 'assistant').pop();
      assert(lastMsg && lastMsg.usage && lastMsg.usage.prompt_tokens === 520, `msg.usage 应保存: ${JSON.stringify(lastMsg && lastMsg.usage)}`);
      assert(conv.ctxBaseline && conv.ctxBaseline.promptTokens === 520 && conv.ctxBaseline.completionTokens === 10, `conv.ctxBaseline 不符: ${JSON.stringify(conv.ctxBaseline)}`);
      assert.equal(conv.ctxBaseline.messageCount, conv.messages.length);
      assert.equal(conv.ctxBaseline.source, 'usage');
      const end = await h.meter();
      assert.equal(end.used, 530, `基线后已用应为 530，实际 ${end.used}`);
      assert.equal(end.baseline, '1');
      assert(end.text.includes('上下文 ≈ 530 / 16K') && end.text.includes('已用 3%'), `结束文案不符: ${end.text}`);
      assert(end.title.includes('当前已应用基线'), 'tooltip 应标注已应用基线');
      await h.cdp.shot(path.join(SHOTS, '04-baseline-done.png'));
      return `流式峰值 streaming=${live.m.streaming}；结束 ${end.text}；baseline=${JSON.stringify({ promptTokens: conv.ctxBaseline.promptTokens, completionTokens: conv.ctxBaseline.completionTokens })}`;
    });

    await h.check('刷新页面后选回会话：ctxBaseline 持久化不丢（无需重新请求）', async () => {
      await h.cdp.send('Page.reload');
      await h.cdp.waitFor('!!window.launcher && !!document.getElementById("ctxMeter")', { timeout: 15000, label: '刷新后首屏' });
      await sleep(700);
      await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 8000, label: '刷新后服务状态' });
      await h.instrumentFetch();
      await h.cdp.waitFor(`document.querySelectorAll('#convList .conv-item, .conv-item').length > 0`, { timeout: 6000, label: '会话列表' });
      await h.cdp.eval(`(() => { const items = Array.from(document.querySelectorAll('.conv-item')); const hit = items.find((x) => /十个字/.test(x.textContent || '')) || items[0]; if (hit) hit.click(); return true; })()`);
      const got = await h.waitCond(async () => {
        const m = await h.meter();
        return { ok: m.limit === 16384 && m.baseline === '1' && m.used === 530, m };
      }, 6000, 100, '重载后基线 530');
      assert(got.m.text.includes('上下文 ≈ 530 / 16K'), `重载后显示不符: ${got.m.text}`);
      await h.cdp.shot(path.join(SHOTS, '05-reload-persisted.png'));
      return `重载并选回会话：${got.m.text}，baseline=${got.m.baseline}`;
    });

    await h.check('预警阈值：≥80% 接近上限（黄）；≥95% 危险并提示新开对话/降低输出上限/关闭思考（红）', async () => {
      await h.newChat();
      h.mockState.plan = () => ({
        content: '暖',
        intervalMs: 30,
        includeUsage: true,
        usage: { prompt_tokens: 13000, completion_tokens: 100, total_tokens: 13100 }
      });
      await h.startSend('预警测试一');
      await h.waitStreamDone();
      const warn = await h.meter();
      assert.equal(warn.used, 13100);
      assert.equal(warn.pct, 80);
      assert.equal(warn.level, 'warn', `80% 应为 warn，实际 ${JSON.stringify(warn)}`);
      assert(warn.cls.includes('is-warn') && !warn.cls.includes('is-danger'));
      assert.equal(warn.warnHidden, false);
      assert.equal(warn.warnText, '上下文接近上限');
      await h.cdp.shot(path.join(SHOTS, '06-warn-80.png'));

      h.mockState.plan = () => ({
        content: '危险测试'.repeat(12),
        intervalMs: 45,
        includeUsage: true,
        usage: { prompt_tokens: 16000, completion_tokens: 100, total_tokens: 16100 }
      });
      const beforeSend = await h.cdp.eval('window.__reqBodies.length');
      await h.startSend('预警测试二');
      const live = await h.waitCond(async () => {
        const m = await h.meter();
        return { ok: m.streaming > 0 && m.used > 13100, m };
      }, 4000, 50, '危险轮生成中用量增长');
      await h.waitStreamDone();
      const danger = await h.meter();
      assert.equal(danger.used, 16100);
      assert.equal(danger.level, 'danger');
      assert(danger.cls.includes('is-danger'));
      assert.equal(danger.warnHidden, false);
      assert(danger.warnText.includes('新开对话') && danger.warnText.includes('降低输出上限') && danger.warnText.includes('关闭思考'), `危险提示缺失: ${danger.warnText}`);
      assert(danger.title.includes('已用 + 预留输出超过上限'), 'tooltip 应说明已用+预留输出超限');
      assert.equal(danger.pct, 98);
      await h.cdp.shot(path.join(SHOTS, '07-danger-95.png'));
      const reqs = await h.cdp.eval(`window.__reqBodies.slice(${beforeSend})`);
      assert(reqs[0] && reqs[0].stream_options && reqs[0].stream_options.include_usage === true);
      return `80%：${warn.text} / ${warn.warnText}；95%：${danger.text} / ${danger.warnText}（生成中增长到 ${live.m.used}）`;
    });

    await h.check('400 stream_options 降级：恰好重试一次，改用 timings.prompt_n+cache_n 兜底基线', async () => {
      await h.newChat();
      const before = h.mockState.requests.length;
      h.mockState.plan = () => ({
        content: '一二三四五六七八九十',
        intervalMs: 35,
        includeUsage: false,
        promptN: 100,
        cacheN: 20,
        finalPredictedN: 10
      });
      h.mockState.hook = async (body, reqIndex, res) => {
        if (body.stream_options) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'unknown field: stream_options include_usage' } }));
          return true;
        }
        return false;
      };
      await h.startSend('测试 400 stream_options 降级');
      await h.waitStreamDone();
      h.mockState.hook = null;
      const reqs = h.mockState.requests.slice(before).map((r) => r.body);
      assert.equal(reqs.length, 2, `应恰好请求 2 次，实际 ${reqs.length}`);
      assert(reqs[0].stream_options && reqs[0].stream_options.include_usage === true, '首次应带 stream_options');
      assert(!('stream_options' in reqs[1]), '重试必须删除 stream_options');
      assert.equal(reqs[1].timings_per_token, true, 'stream_options 400 不应误删 timings_per_token');
      const conv = await h.latestConv();
      const lastMsg = (conv.messages || []).filter((m) => m.role === 'assistant').pop();
      assert.equal(lastMsg.usageDegraded, true);
      assert(!lastMsg.timingsDegraded, '不应误触 timings 降级');
      assert(!lastMsg.usage, '降级后无服务端 usage');
      assert(conv.ctxBaseline && conv.ctxBaseline.source === 'timings' && conv.ctxBaseline.promptTokens === 120 && conv.ctxBaseline.completionTokens === 10, `timings 兜底基线不符: ${JSON.stringify(conv.ctxBaseline)}`);
      const end = await h.meter();
      assert.equal(end.used, 130, `兜底基线后已用应为 130，实际 ${end.used}`);
      assert.equal(end.baseline, '1');
      await h.cdp.shot(path.join(SHOTS, '08-stream-options-400-degraded.png'));
      return `请求 2 次，重试 timings_per_token 保留；baseline=${JSON.stringify({ promptTokens: 120, completionTokens: 10, source: 'timings' })}；${end.text}`;
    });

    await h.check('运行期无未捕获异常 / 意外 console.error', async () => {
      assert.equal(h.cdp.exceptions.length, 0, `未捕获异常：${h.cdp.exceptions.join(' | ')}`);
      const errs = h.cdp.consoleErrors.filter((x) => !/status of 400|status of 500|Failed to load resource/i.test(x));
      assert.equal(errs.length, 0, `意外 console.error：${errs.join(' | ')}`);
      return 'exceptions=0, unexpected consoleErrors=0';
    });
  } finally {
    try { if (server) { server.closeAllConnections && server.closeAllConnections(); await new Promise((r) => server.close(() => r())); } } catch {}
    await h.cleanup();
    fs.mkdirSync(QAROOT, { recursive: true });
    const passed = h.results.filter((x) => x.status === 'passed').length;
    const failed = h.results.length - passed;
    const out = { suite: 'v3.2 T1-3 mock E2E', at: new Date().toISOString(), passed, failed, results: h.results };
    fs.writeFileSync(path.join(QAROOT, 'e2e-mock-result.json'), JSON.stringify(out, null, 2));
    console.log(`\nv3.2 T1-3 mock E2E: ${passed} passed / ${failed} failed`);
    if (failed) process.exitCode = 1;
  }
}

run().catch((e) => { console.error(e); process.exitCode = 1; });
