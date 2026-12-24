'use strict';
/**
 * v3.2 T1-2 隔离 E2E（Mock OpenAI 兼容服务 + 临时 userData + 随机端口）
 * 不触碰用户 9931 服务与真实 %APPDATA%\Llama 启动台\settings.json。
 *
 * 覆盖：
 * - 请求带 timings_per_token:true；服务端 per-token timings 时思考/正文实时速度与 token 分段显示；
 * - 结束后用最终 timings.predicted_per_second 覆盖正文速度；
 * - 旧版引擎不返回 per-token timings：首 token 2s 后自动切客户端滑窗 ≈ 估算，结束由最终 timings 校准；
 * - 关闭思考（off）无思考块、仅显示正文速度；
 * - 400 timings_per_token 降级重试恰好一次并自动进入 ≈ 估算；
 * - 停止生成 / 报错 / 空回答无「思考中」残留；
 * - 高频流式只改文本节点且有节流；usage 末 chunk 透传；运行期 0 异常。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const QAROOT = path.resolve(ROOT, '..', 'qa-results', 'v3.2', 't1-2');
const SHOTS = path.join(QAROOT, 'mock-shots');
const ELECTRON_BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');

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
  const kvs = [
    kvString('general.architecture', arch),
    kvString('general.name', name),
    kvString('tokenizer.chat_template', template)
  ];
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
        data: [{ id: 'Qwen4', object: 'model', created: 1700000000, owned_by: 'mock' }]
      }));
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/props' || u.pathname === '/v1/props')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        default_generation_settings: { n_ctx: 16384 },
        chat_template_caps: { reasoning_effort_levels: ['high', 'high', 'low', 'off'], reasoning_effort_rejected: ['minimal', 'medium', 'max'] }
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
        const rec = { at: Date.now(), body };
        state.requests.push(rec);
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
        if (plan.httpError) {
          res.writeHead(plan.httpError.status || 500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: plan.httpError.message || 'mock error' } }));
          return;
        }
        const disabled = body.chat_template_kwargs && body.chat_template_kwargs.enable_thinking === false;
        const reasoningText = disabled ? '' : (plan.reasoning !== undefined ? plan.reasoning : '一二三四五六七八九十甲乙丙丁戊己庚辛');
        const contentText = plan.content !== undefined ? plan.content : 'ABCDEFGHIJKLMNOPQRSTUVWX';
        const interval = plan.intervalMs !== undefined ? plan.intervalMs : 60;
        const perToken = plan.perTokenTimings !== undefined ? !!plan.perTokenTimings : !!body.timings_per_token;
        const rTps = plan.reasoningTps !== undefined ? plan.reasoningTps : 14.2;
        const cTps = plan.contentTps !== undefined ? plan.contentTps : 21.6;
        const finalTps = plan.finalTps !== undefined ? plan.finalTps : 20.4;
        const chunks = [];
        let n = 0;
        if (reasoningText) {
          const rl = Array.from(reasoningText);
          const piece = Math.max(1, plan.reasoningPiece || 1);
          for (let i = 0; i < rl.length; i += piece) {
            n += 1;
            const c = { delta: { reasoning_content: rl.slice(i, i + piece).join('') } };
            if (perToken) c.timings = { prompt_n: 30, prompt_per_second: 60, predicted_n: n, predicted_per_second: n === 1 ? 0 : rTps, predicted_ms: n === 1 ? 0.001 : 70 };
            chunks.push(c);
          }
        }
        if (contentText) {
          const cl = Array.from(contentText);
          const piece = Math.max(1, plan.contentPiece || 1);
          for (let i = 0; i < cl.length; i += piece) {
            n += 1;
            const c = { delta: { content: cl.slice(i, i + piece).join('') } };
            if (perToken) {
              const liveTps = plan.dynamicTps ? Math.max(1, cTps + ((n % 5) - 2) * 0.6) : cTps;
              c.timings = { prompt_n: 30, prompt_per_second: 60, predicted_n: n, predicted_per_second: liveTps, predicted_ms: 40 };
            }
            chunks.push(c);
          }
        }
        // finish chunk 与最终 timing/usage chunk 分开，模拟 llama.cpp
        chunks.push({ delta: {}, finishReason: plan.finishReason || 'stop' });
        if (plan.finalTimings !== false || plan.includeUsage) {
          const fin = { delta: {} };
          if (plan.finalTimings !== false) fin.timings = { prompt_n: 30, prompt_per_second: 60, cache_n: 0, predicted_n: n, predicted_per_second: finalTps, predicted_ms: 40 };
          if (plan.includeUsage) {
            fin.usage = plan.usage || { prompt_tokens: 520, completion_tokens: n, total_tokens: 520 + n, prompt_tokens_details: { cached_tokens: 128 } };
          }
          chunks.push(fin);
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        });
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
        setTimeout(sendNext, plan.initialDelayMs !== undefined ? plan.initialDelayMs : 20);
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
        if (!/Failed to load resource|ERR_CONNECTION_REFUSED|net::ERR_|status of 400|status of 404|status of 500/i.test(txt)) this.consoleErrors.push(txt);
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
  async waitFor(expression, { timeout = 15000, interval = 100, label = '' } = {}) {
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
    await sleep(260);
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(r.data, 'base64'));
    return filePath;
  }
  close() { try { this.ws.close(); } catch {} }
}

class Harness {
  constructor() {
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-t12-e2e-'));
    this.userData = path.join(this.base, 'userData');
    this.modelsDir = path.join(this.base, 'models');
    fs.mkdirSync(this.userData, { recursive: true });
    fs.mkdirSync(this.modelsDir, { recursive: true });
    writeFakeGguf(path.join(this.modelsDir, 'Qwen4.gguf'), { name: 'Qwen4', arch: 'qwen4', template: QWEN4_TEMPLATE });
    this.mockState = { requests: [], hook: null, plan: null };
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
      try { await h.shot(path.join(SHOTS, `FAIL-${this.results.length}.png`)); } catch {}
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
      maxTokens: 4096,
      ctxSize: 16384,
      parallelSlots: 1,
      flashAttn: 'on',
      kvCacheType: 'f16',
      threads: -1,
      thinkingLevel: 'high',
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
      if (!window.__origFetchForSpeed) {
        window.__origFetchForSpeed = window.fetch.bind(window);
        window.fetch = function(input, init) {
          try {
            const url = typeof input === 'string' ? input : (input && input.url) || '';
            const b = init && typeof init.body === 'string' ? init.body : null;
            if (/\\/v1\\/chat\\/completions/.test(url) && b && !(init && init.headers && (init.headers['X-Launcher-Warmup'] === '1' || init.headers['x-launcher-warmup'] === '1'))) window.__reqBodies.push(JSON.parse(b));
          } catch {}
          return window.__origFetchForSpeed(input, init);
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
      try { execFileSync('taskkill', ['/pid', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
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
  async selectModel(id) {
    await this.cdp.eval(`(() => { document.body.click(); const b = document.getElementById('btnModelPicker'); if (b) b.click(); return true; })()`);
    await this.cdp.waitFor(`!document.getElementById('modelMenu').hidden && !!document.querySelector('.m-item[data-model=${JSON.stringify(id)}]')`, { timeout: 6000, label: `模型菜单出现 ${id}` });
    await this.click(`.m-item[data-model=${JSON.stringify(id)}]`);
    await sleep(300);
  }
  async switchLevel(lv) {
    const r = await this.cdp.eval(`(() => {
      const btn = document.querySelector('.thinking-opt[data-level=${JSON.stringify(lv)}]');
      if (!btn) return { ok: false, why: 'missing' };
      if (btn.disabled) return { ok: false, why: 'disabled:' + (btn.title || '') };
      btn.click();
      return { ok: true, active: Array.from(document.querySelectorAll('.thinking-opt.is-active')).map(x => x.dataset.level) };
    })()`);
    assert(r.ok, `无法切换档位 ${lv}: ${r.why}`);
    await sleep(150);
  }
  async newChat() {
    await this.click('#btnNewChat');
    await sleep(220);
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
  async latestAssistant() {
    return this.cdp.eval(`(() => {
      const rows = Array.from(document.querySelectorAll('#messages .msg-assistant'));
      const last = rows[rows.length - 1];
      if (!last) return null;
      const r = last.querySelector('.reasoning');
      return {
        streaming: last.classList.contains('is-streaming'),
        reasoningStats: r ? ((r.querySelector('.reasoning-stats')?.textContent) || '') : '',
        reasoningBody: r ? ((r.querySelector('.reasoning-body')?.textContent) || '') : '',
        hasReasoning: !!r,
        perf: (last.querySelector('.msg-perf')?.textContent || '').trim(),
        perfHidden: !!(last.querySelector('.msg-perf')?.hidden),
        content: (last.querySelector('.msg-content')?.textContent || '').trim(),
        stopped: (last.querySelector('.msg-stopped')?.textContent || '').trim(),
        error: (last.querySelector('.msg-error')?.textContent || '').trim(),
        think: (last.querySelector('.msg-think')?.textContent || '').trim(),
        thinkClass: (last.querySelector('.msg-think')?.className || ''),
        messageText: (document.getElementById('messages')?.innerText || '')
      };
    })()`);
  }
  async startSend(text) {
    const before = await this.cdp.eval('window.__reqBodies.length');
    await this.setInput('#input', text);
    await this.cdp.waitFor(`!document.getElementById('btnSend').disabled`, { timeout: 4000, label: '发送按钮可用' });
    await this.click('#btnSend');
    await this.cdp.waitFor(`window.__reqBodies.length > ${before}`, { timeout: 5000, label: '请求已发出' });
  }
  async waitStreamDone(timeout = 20000) {
    await this.cdp.waitFor(`!document.querySelector('.msg-assistant.is-streaming') && !document.getElementById('btnSend').classList.contains('is-stop')`, { timeout, interval: 100, label: '生成结束' });
    await sleep(180);
  }
  async waitForCondition(fn, timeout = 8000, interval = 80, label = '') {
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
    server = await startMockServer(h.llamaPort, h.mockState);
    await h.cdp.eval('window.launcher.start()');
    await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '接管 Mock 服务 running' });
    await sleep(450);
    await h.selectModel('Qwen4');

    await h.check('服务端 per-token timings：思考/正文实时分段显示 + 结束校准 + usage 透传', async () => {
      await h.newChat();
      h.mockState.plan = () => ({
        reasoning: '一二三四五六七八九十甲乙丙丁戊己庚辛',
        content: 'ABCDEFGHIJKLMNOPQRSTUVWX',
        reasoningTps: 14.2,
        contentTps: 21.6,
        finalTps: 20.4,
        intervalMs: 100,
        includeUsage: true
      });
      const reqBefore = h.mockState.requests.length;
      await h.startSend('测试分段速度：服务端 timings');
      const req = h.mockState.requests[reqBefore] && h.mockState.requests[reqBefore].body;
      assert(req && req.timings_per_token === true, `请求应带 timings_per_token:true，实际 ${JSON.stringify(req && req.timings_per_token)}`);

      const liveReason = await h.waitForCondition(async () => {
        const s = await h.latestAssistant();
        return {
          ok: !!(s && s.streaming && s.reasoningStats.includes('思考中') && s.reasoningStats.includes('14.2 tok/s') && /已思考 \d+ tokens/.test(s.reasoningStats) && s.perf.includes('思考 14.2 tok/s')),
          s
        };
      }, 6000, 70, '思考中实时速度 14.2 tok/s');

      const liveContent = await h.waitForCondition(async () => {
        const s = await h.latestAssistant();
        return {
          ok: !!(s && s.streaming && s.reasoningStats.includes('思考完成') && s.reasoningStats.includes('14.2 tok/s') && s.perf.includes('正文 21.6 tok/s') && s.perf.includes('首字') && s.perf.includes('思考首字')),
          s
        };
      }, 6000, 70, '正文实时速度 21.6 tok/s + 思考完成');
      await h.cdp.shot(path.join(SHOTS, '01-server-timings-live.png'));

      await h.waitStreamDone(12000);
      const end = await h.latestAssistant();
      const conv = await h.latestConv();
      const lastMsg = (conv.messages || []).filter((m) => m.role === 'assistant').pop();
      assert(!end.messageText.includes('思考中'), `结束后不应残留 思考中: ${end.messageText}`);
      assert(end.reasoningStats.includes('思考完成') && end.reasoningStats.includes('14.2 tok/s') && end.reasoningStats.includes('18 tokens'), `结束思考统计不符: ${end.reasoningStats}`);
      assert(end.perf.includes('思考 14.2 tok/s'), `最终 meta 应含思考速度: ${end.perf}`);
      assert(end.perf.includes('正文 20.4 tok/s'), `最终正文速度必须等于 timings 20.4: ${end.perf}`);
      assert(!end.perf.includes('正文 21.6 tok/s'), `结束应覆盖流式 21.6 为 20.4: ${end.perf}`);
      assert(end.perf.includes('首字') && end.perf.includes('思考首字') && end.perf.includes('用时'), `最终 meta 缺字段: ${end.perf}`);
      assert.equal(lastMsg.tps, 20.4, `msg.tps 应校准为 20.4，实际 ${lastMsg.tps}`);
      assert.equal(lastMsg.contentTps, 20.4, `msg.contentTps=20.4，实际 ${lastMsg.contentTps}`);
      assert.equal(lastMsg.reasoningTps, 14.2, `msg.reasoningTps=14.2，实际 ${lastMsg.reasoningTps}`);
      assert.equal(lastMsg.reasoningTokens, 18, `msg.reasoningTokens=18，实际 ${lastMsg.reasoningTokens}`);
      assert.equal(lastMsg.contentTokens, 24, `msg.contentTokens=24，实际 ${lastMsg.contentTokens}`);
      assert.equal(lastMsg.reasoningApprox, false);
      assert.equal(lastMsg.contentApprox, false);
      assert(lastMsg.thinkingFirstMs > 0 && lastMsg.ttftMs > lastMsg.thinkingFirstMs, `首字/思考首字时间顺序不符: think=${lastMsg.thinkingFirstMs}, ttft=${lastMsg.ttftMs}`);
      assert(lastMsg.usage && lastMsg.usage.prompt_tokens === 520 && lastMsg.usage.completion_tokens === 42, `usage 未透传: ${JSON.stringify(lastMsg.usage)}`);
      await h.cdp.shot(path.join(SHOTS, '02-server-timings-done.png'));
      return `流式「${liveReason.s.reasoningStats}」→「${liveContent.s.perf}」；结束「${end.perf}」，tokens=${lastMsg.reasoningTokens}/${lastMsg.contentTokens}，usage.prompt_tokens=${lastMsg.usage.prompt_tokens}`;
    });

    await h.check('旧版无 per-token timings：2s 后自动 ≈ 滑窗估算，结束用 timings 校准', async () => {
      await h.newChat();
      h.mockState.plan = () => ({
        reasoning: '思'.repeat(26),
        content: '答'.repeat(12),
        perTokenTimings: false,
        finalTps: 18.4,
        intervalMs: 100
      });
      await h.startSend('测试旧版引擎无 per-token timings');
      const approx = await h.waitForCondition(async () => {
        const s = await h.latestAssistant();
        return {
          ok: !!(s && s.streaming && s.reasoningStats.includes('思考中') && s.reasoningStats.includes('≈') && /≈\d+\.\d tok\/s/.test(s.reasoningStats)),
          s
        };
      }, 7000, 80, '2s 后思考 ≈ 估算');
      assert(!/思考 \d+\.\d tok\/s/.test(approx.s.perf) || approx.s.perf.includes('思考 ≈'), `估算期间 meta 应带 ≈: ${approx.s.perf}`);
      await h.cdp.shot(path.join(SHOTS, '03-fallback-approx-live.png'));
      await h.waitStreamDone(12000);
      const end = await h.latestAssistant();
      const conv = await h.latestConv();
      const lastMsg = (conv.messages || []).filter((m) => m.role === 'assistant').pop();
      assert(!end.messageText.includes('思考中'), `结束后不应残留 思考中: ${end.messageText}`);
      assert(end.reasoningStats.includes('思考完成') && end.reasoningStats.includes('≈'), `思考统计应保留估算标记: ${end.reasoningStats}`);
      assert(end.perf.includes('正文 18.4 tok/s'), `结束正文速度应校准为 18.4: ${end.perf}`);
      assert(!end.perf.includes('≈18.4'), `结束正文不应带 ≈: ${end.perf}`);
      assert.equal(lastMsg.tps, 18.4);
      assert.equal(lastMsg.reasoningApprox, true, '思考阶段应标记 approx');
      assert.equal(lastMsg.contentApprox, false, '正文阶段结束由 timings 校准，approx=false');
      assert.equal(lastMsg.contentTps, 18.4);
      await h.cdp.shot(path.join(SHOTS, '04-fallback-done.png'));
      return `流式估算「${approx.s.reasoningStats}」→ 校准「${end.perf}」；reasoningApprox=${lastMsg.reasoningApprox}`;
    });

    await h.check('不思考档：无思考块，仅显示正文速度', async () => {
      await h.newChat();
      await h.switchLevel('off');
      h.mockState.plan = () => ({
        reasoning: '不应显示',
        content: '正文内容测试一二三四五六七八九十',
        contentTps: 24.2,
        finalTps: 23.6,
        intervalMs: 80
      });
      const reqBefore = h.mockState.requests.length;
      await h.startSend('测试不思考仅正文速度');
      const req = h.mockState.requests[reqBefore].body;
      assert(req.chat_template_kwargs && req.chat_template_kwargs.enable_thinking === false, 'off 应发 enable_thinking=false');
      const live = await h.waitForCondition(async () => {
        const s = await h.latestAssistant();
        return { ok: !!(s && s.streaming && s.perf.includes('正文 24.2 tok/s') && !s.perf.includes('思考')), s };
      }, 4000, 70, 'off 流式正文速度');
      await h.waitStreamDone(8000);
      const end = await h.latestAssistant();
      const conv = await h.latestConv();
      const lastMsg = (conv.messages || []).filter((m) => m.role === 'assistant').pop();
      assert.equal(end.hasReasoning, false, 'off 不应渲染思考块');
      assert(end.perf.includes('正文 23.6 tok/s'), `结束正文速度应为 23.6: ${end.perf}`);
      assert(!end.perf.includes('思考'), `off 的 meta 不应出现思考速度: ${end.perf}`);
      assert(!end.messageText.includes('思考中'));
      assert.equal(lastMsg.reasoningTokens || 0, 0);
      await h.cdp.shot(path.join(SHOTS, '05-off-body-only.png'));
      return `流式「${live.s.perf}」→ 结束「${end.perf}」；hasReasoning=${end.hasReasoning}`;
    });

    await h.check('400 timings_per_token：降级重试恰好一次 + 自动 ≈ 估算', async () => {
      await h.newChat();
      const before = h.mockState.requests.length;
      h.mockState.plan = () => ({
        reasoning: '思'.repeat(24),
        content: '答'.repeat(8),
        perTokenTimings: false,
        finalTps: 17.6,
        intervalMs: 100
      });
      h.mockState.hook = async (body, reqIndex, res) => {
        if (body.timings_per_token) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'unknown field: timings_per_token' } }));
          return true;
        }
        return false;
      };
      await h.startSend('测试 400 timings_per_token 降级');
      const approx = await h.waitForCondition(async () => {
        const s = await h.latestAssistant();
        return { ok: !!(s && s.streaming && s.reasoningStats.includes('思考中') && s.reasoningStats.includes('≈')), s };
      }, 7000, 80, '降级后 ≈ 估算');
      await h.waitStreamDone(12000);
      h.mockState.hook = null;
      const reqs = h.mockState.requests.slice(before).map((r) => r.body);
      assert.equal(reqs.length, 2, `应恰好请求 2 次（400+重试 1 次），实际 ${reqs.length}`);
      assert.equal(reqs[0].timings_per_token, true, '首次应带 timings_per_token:true');
      assert(!('timings_per_token' in reqs[1]), '重试必须删除 timings_per_token');
      const end = await h.latestAssistant();
      const conv = await h.latestConv();
      const lastMsg = (conv.messages || []).filter((m) => m.role === 'assistant').pop();
      assert(lastMsg.timingsDegraded === true, '消息应记录 timingsDegraded=true');
      assert(!lastMsg.thinkingDegraded, 'timings 400 不应误触思考降级');
      assert(!end.thinkClass.includes('is-degraded'), `思考元信息不应标已降级: ${end.think}`);
      assert(!end.messageText.includes('思考中'));
      assert(end.perf.includes('正文 17.6 tok/s'), `结束正文速度应为 17.6: ${end.perf}`);
      await h.cdp.shot(path.join(SHOTS, '06-timings-400-degraded.png'));
      return `请求 2 次：${JSON.stringify(reqs.map((r) => ({ timings_per_token: r.timings_per_token })))}；流式「${approx.s.reasoningStats}」→「${end.perf}」`;
    });

    await h.check('停止 / 报错 / 空回答：均不残留「思考中」', async () => {
      const details = [];
      // 1) 停止生成（思考中）
      await h.newChat();
      h.mockState.plan = () => ({
        reasoning: '思'.repeat(90),
        content: '答'.repeat(20),
        reasoningTps: 12.5,
        contentTps: 20,
        finalTps: 18,
        intervalMs: 100
      });
      await h.startSend('测试停止生成');
      await h.waitForCondition(async () => {
        const s = await h.latestAssistant();
        return { ok: !!(s && s.streaming && s.reasoningStats.includes('思考中')), s };
      }, 4000, 60, '思考中出现');
      await sleep(250);
      await h.click('#btnSend');
      await h.waitStreamDone(5000);
      let end = await h.latestAssistant();
      assert(end.stopped.includes('已停止生成'), `停止后应有已停止提示: ${JSON.stringify(end)}`);
      assert(!end.messageText.includes('思考中'), `停止后仍残留 思考中: ${end.messageText}`);
      assert(end.reasoningStats.includes('思考已停止'), `停止后思考标题应为已停止: ${end.reasoningStats}`);
      details.push(`停止→「${end.reasoningStats}」`);

      // 2) 报错（500）
      await h.newChat();
      let errored = false;
      h.mockState.hook = async (body, reqIndex, res) => {
        if (!errored) {
          errored = true;
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'mock server failure' } }));
          return true;
        }
        return false;
      };
      await h.startSend('测试报错');
      await h.waitStreamDone(6000);
      h.mockState.hook = null;
      end = await h.latestAssistant();
      assert(end.error.includes('mock server failure'), `应显示错误信息: ${end.error}`);
      assert(!end.messageText.includes('思考中'), `报错后仍残留 思考中: ${end.messageText}`);
      details.push(`报错→error="${end.error}"`);

      // 3) 空回答
      await h.newChat();
      h.mockState.plan = () => ({ reasoning: '', content: '', finalTimings: false, intervalMs: 30 });
      await h.startSend('测试空回答');
      await h.waitStreamDone(5000);
      end = await h.latestAssistant();
      assert(end && !end.hasReasoning, '空回答不应出现思考块');
      assert(!end.messageText.includes('思考中'), `空回答仍残留 思考中: ${end.messageText}`);
      assert(!end.error, `空回答不应报错: ${end.error}`);
      details.push(`空回答→perf="${end.perf}"`);
      await h.cdp.shot(path.join(SHOTS, '07-stop-error-empty-clean.png'));
      return details.join('；');
    });

    await h.check('高频流式：仅文本节点更新、80ms 节流、页面保持响应', async () => {
      await h.newChat();
      h.mockState.plan = () => ({
        reasoning: '',
        content: '长回答性能测试。'.repeat(18),
        contentTps: 30.0,
        dynamicTps: true,
        finalTps: 29.8,
        intervalMs: 12
      });
      await h.cdp.eval(`(() => {
        window.__speedMut = 0;
        window.__speedFrames = 0;
        window.__speedStop = false;
        window.__speedObs = new MutationObserver((muts) => {
          for (const m of muts) {
            const t = m.target;
            const el = t.nodeType === 3 ? t.parentElement : t;
            if (el && el.closest && el.closest('.msg-perf, .reasoning-stats')) window.__speedMut += 1;
          }
        });
        window.__speedObs.observe(document.getElementById('messages'), { subtree: true, childList: true, characterData: true });
        const tick = () => {
          if (window.__speedStop) return;
          window.__speedFrames += 1;
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
        return true;
      })()`);
      const t0 = Date.now();
      await h.startSend('测试高频流式节流');
      await h.waitStreamDone(12000);
      const elapsed = Date.now() - t0;
      const m = await h.cdp.eval(`(() => {
        window.__speedStop = true;
        if (window.__speedObs) window.__speedObs.disconnect();
        return { mut: window.__speedMut, frames: window.__speedFrames };
      })()`);
      const end = await h.latestAssistant();
      assert(end.perf.includes('正文 29.8 tok/s'), `结束正文速度应为 29.8: ${end.perf}`);
      assert(m.mut >= 4, `速度文本应有多次流式更新，实际 ${m.mut}`);
      assert(m.mut < 90, `速度文本更新应被 80ms 节流（预期 <90 次），实际 ${m.mut}`);
      assert(m.frames >= 12, `流式期间页面应保持响应（rAF 帧数=${m.frames}, ${elapsed}ms）`);
      return `更新 ${m.mut} 次 / ${elapsed}ms，rAF ${m.frames} 帧，最终「${end.perf}」`;
    });

    await h.check('运行期无未捕获异常 / 意外 console.error', async () => {
      assert(h.cdp.exceptions.length === 0, `未捕获异常：${h.cdp.exceptions.join(' | ')}`);
      const errs = h.cdp.consoleErrors.filter((x) => !/status of 400|status of 500|Failed to load resource/i.test(x));
      assert(errs.length === 0, `意外 console.error：${errs.join(' | ')}`);
      return 'exceptions=0, unexpected consoleErrors=0';
    });
  } finally {
    try { if (server) { server.closeAllConnections && server.closeAllConnections(); await new Promise((r) => server.close(() => r())); } } catch {}
    await h.cleanup();
    fs.mkdirSync(QAROOT, { recursive: true });
    const passed = h.results.filter((x) => x.status === 'passed').length;
    const failed = h.results.length - passed;
    const out = { suite: 'v3.2 T1-2 mock E2E', at: new Date().toISOString(), passed, failed, results: h.results };
    fs.writeFileSync(path.join(QAROOT, 'e2e-mock-result.json'), JSON.stringify(out, null, 2));
    console.log(`\nv3.2 T1-2 mock E2E: ${passed} passed / ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
  }
}

run().catch((e) => { console.error(e); process.exitCode = 1; });
