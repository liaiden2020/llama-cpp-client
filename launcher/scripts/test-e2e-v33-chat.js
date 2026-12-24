'use strict';
/**
 * v3.3 隔离 E2E（Mock OpenAI 兼容服务 + 临时 userData + 随机端口）
 * 不触碰用户 9931 服务与真实 settings.json。
 * 覆盖：模型·思考合一浮层 / 聊天框下方技能入口 / 图片上传-预览-多模态请求-历史重放 /
 * 非视觉模型拦截 / mmproj 错误中文化 / 窄屏布局。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const QAROOT = path.resolve(ROOT, '..', 'qa-results', 'v3.3', 'e2e');
const SHOTS = path.join(QAROOT, 'shots');
const POC_PNG = path.resolve(ROOT, '..', 'qa-results', 'v3.3', 'poc', 'poc-shapes.png');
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
const PLAIN_TEMPLATE = `{%- for m in messages -%}{{ m.content }}{%- endfor -%}`;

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
        data: [
          { id: 'MockQwen4', object: 'model', created: 1700000000, owned_by: 'mock', status: { value: 'loaded' }, architecture: { input_modalities: ['text', 'image'] }, meta: { n_ctx: 16384 } },
          { id: 'PlainModel', object: 'model', created: 1700000000, owned_by: 'mock', status: { value: 'unloaded' }, architecture: { input_modalities: ['text'] }, meta: { n_ctx: 16384 } },
          { id: 'LegacyModel', object: 'model', created: 1700000000, owned_by: 'mock', status: { value: 'unloaded' }, meta: { n_ctx: 16384 } }
        ]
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
        const disabled = body.chat_template_kwargs && body.chat_template_kwargs.enable_thinking === false;
        const reasoningText = disabled ? '' : 'mock-thinking-steps';
        const contentText = `Mock 答案：${(body.messages || []).length} 条上下文`;
        const chunks = [];
        for (const r of reasoningText) chunks.push({ delta: { reasoning_content: r } });
        for (let i = 0; i < contentText.length; i += 5) chunks.push({ delta: { content: contentText.slice(i, i + 5) } });
        chunks.push({ delta: {}, timings: { predicted_per_second: 25.5, prompt_per_second: 60, predicted_n: 64 } });
        chunks.push({ delta: {}, finishReason: 'stop' });
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        });
        let idx = 0;
        const sendNext = () => {
          if (res.writableEnded || res.destroyed) return;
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
            model: body.model || 'MockQwen4',
            choices: [{ index: 0, delta: c.delta || {}, finish_reason: c.finishReason || null }]
          };
          if (c.timings) payload.timings = c.timings;
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
          setTimeout(sendNext, 6);
        };
        setTimeout(sendNext, 20);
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
  constructor() {
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-t11-e2e-'));
    this.userData = path.join(this.base, 'userData');
    this.modelsDir = path.join(this.base, 'models');
    fs.mkdirSync(this.userData, { recursive: true });
    fs.mkdirSync(this.modelsDir, { recursive: true });
    writeFakeGguf(path.join(this.modelsDir, 'MockQwen4.gguf'), { name: 'MockQwen4', arch: 'qwen4', template: QWEN4_TEMPLATE });
    writeFakeGguf(path.join(this.modelsDir, 'PlainModel.gguf'), { name: 'PlainModel', arch: 'llama', template: PLAIN_TEMPLATE });
    writeFakeGguf(path.join(this.modelsDir, 'LegacyModel.gguf'), { name: 'LegacyModel', arch: 'qwen4', template: QWEN4_TEMPLATE });
    this.noteTxt = path.join(this.base, '备注.txt');
    fs.writeFileSync(this.noteTxt, '这是随图片一起发送的文本备注。', 'utf8');
    this.pickFiles = [POC_PNG, this.noteTxt];
    this.mockState = { requests: [], hook: null };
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
    }
  }
  writeLegacySettings() {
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
      hfRoute: 'custom',
      hfCustomMirror: 'http://127.0.0.1:9'
    };
    fs.writeFileSync(path.join(this.userData, 'settings.json'), JSON.stringify(settings, null, 2));
  }
  async launch({ preserveSettings = false } = {}) {
    if (!this.llamaPort) this.llamaPort = await getFreePort();
    if (!preserveSettings) this.writeLegacySettings();
    const portFile = path.join(this.userData, 'DevToolsActivePort');
    try { if (fs.existsSync(portFile)) fs.unlinkSync(portFile); } catch {}
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    env.LLAMA_PICK_FILES = JSON.stringify(this.pickFiles);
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
      if (!window.__origFetchForThinking) {
        window.__origFetchForThinking = window.fetch.bind(window);
        window.fetch = function(input, init) {
          try {
            const url = typeof input === 'string' ? input : (input && input.url) || '';
            const b = init && typeof init.body === 'string' ? init.body : null;
            if (/\\/v1\\/chat\\/completions/.test(url) && b && !(init && init.headers && (init.headers['X-Launcher-Warmup'] === '1' || init.headers['x-launcher-warmup'] === '1'))) window.__reqBodies.push(JSON.parse(b));
          } catch {}
          return window.__origFetchForThinking(input, init);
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
  async activeLevel() {
    return this.cdp.eval(`(() => { const a = document.querySelector('.thinking-opt.is-active'); return a ? a.dataset.level : ''; })()`);
  }
  async send(text, timeout = 30000) {
    const before = await this.cdp.eval('window.__reqBodies.length');
    await this.setInput('#input', text);
    await this.cdp.waitFor(`!document.getElementById('btnSend').disabled`, { timeout: 4000, label: '发送按钮可用' });
    await this.click('#btnSend');
    try {
      await this.cdp.waitFor(`window.__reqBodies.length > ${before} && !document.querySelector('.msg-assistant.is-streaming') && (() => { const rows = document.querySelectorAll('#messages .msg-assistant'); const last = rows[rows.length - 1]; return !!(last && last.querySelector('.msg-actions')); })()`, { timeout, interval: 120, label: '回复完成' });
    } catch (e) {
      const diag = await this.cdp.eval(`(() => ({
        reqBodies: window.__reqBodies.length,
        service: document.body.dataset.service,
        btnDisabled: document.getElementById('btnSend').disabled,
        inputVal: (document.getElementById('input').value || '').slice(0, 30),
        streamingRows: document.querySelectorAll('.msg-assistant.is-streaming').length,
        assistantRows: document.querySelectorAll('.msg-assistant').length,
        messagesText: (document.getElementById('messages')?.innerText || '').slice(-400)
      }))()`);
      throw new Error(`${e.message} | diag=${JSON.stringify(diag)} | mockRequests=${this.mockState.requests.length} | mockLast=${JSON.stringify(this.mockState.requests.slice(-1))}`);
    }
    await sleep(200);
    const lastReq = await this.cdp.eval('window.__reqBodies[window.__reqBodies.length - 1]');
    const info = await this.cdp.eval(`(() => {
      const rows = Array.from(document.querySelectorAll('#messages .msg-assistant'));
      const last = rows[rows.length - 1];
      if (!last) return null;
      const think = last.querySelector('.msg-think');
      return {
        assistantCount: rows.length,
        hasReasoning: !!last.querySelector('.reasoning'),
        reasoningLen: (last.querySelector('.reasoning-body')?.textContent || '').length,
        thinkText: think ? think.textContent : '',
        thinkClass: think ? think.className : '',
        thinkTitle: think ? think.title : '',
        content: (last.querySelector('.msg-content')?.textContent || '').slice(0, 80)
      };
    })()`);
    return { req: lastReq, ui: info };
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
  async readDiskSettings() {
    try { return JSON.parse(fs.readFileSync(path.join(this.userData, 'settings.json'), 'utf8')); } catch { return null; }
  }
}

async function pressEsc(h) {
  await h.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await h.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await sleep(180);
}

async function pickModel(h, id) {
  await h.cdp.eval(`(() => { const m = document.getElementById('modelMenu'); if (m && m.hidden) document.getElementById('btnModelPicker').click(); return true; })()`);
  await h.cdp.waitFor(`!document.getElementById('modelMenu').hidden && !!document.querySelector('.m-item[data-model=${JSON.stringify(id)}]')`, { timeout: 6000, label: `模型菜单出现 ${id}` });
  await h.click(`.m-item[data-model=${JSON.stringify(id)}]`);
  await sleep(200);
}

async function attachViaPicker(h) {
  await h.click('#btnAttach');
  await h.cdp.waitFor(`!document.getElementById('attachRow').hidden && document.querySelectorAll('#attachRow .attach-chip').length > 0`, { timeout: 8000, label: '附件预览出现' });
  await sleep(250);
}

async function sendAndWait(h, timeout = 30000) {
  const before = await h.cdp.eval('window.__reqBodies.length');
  await h.click('#btnSend');
  await h.cdp.waitFor(`window.__reqBodies.length > ${before} && !document.querySelector('.msg-assistant.is-streaming')`, { timeout, interval: 120, label: '请求发出且回复结束' });
  await sleep(350);
  return h.cdp.eval('window.__reqBodies[window.__reqBodies.length - 1]');
}

async function run() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const pngB64 = fs.readFileSync(POC_PNG).toString('base64');
  const h = new Harness();
  let server = null;
  try {
    await h.launch();
    server = await startMockServer(h.llamaPort, h.mockState);
    await h.mockState && (h.mockState.hook = async (body, idx, res) => {
      if (body && body.model === 'LegacyModel') {
        const hasImg = (body.messages || []).some((m) => m && Array.isArray(m.content) && m.content.some((p) => p && p.type === 'image_url'));
        if (hasImg) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'image input is not supported - hint: if this is unexpected, you may need to provide the mmproj' } }));
          return true;
        }
      }
      return false;
    });
    await h.cdp.eval('window.launcher.start()');
    await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '接管 Mock 服务 running' });
    await sleep(600);
    await h.click('#navChat');
    await sleep(300);

    await h.check('结构：模型·思考入口与技能入口位于聊天框下方 dock，头部不再占用', async () => {
      const dom = await h.cdp.eval(`(() => {
        const dock = document.getElementById('composerDock');
        const composer = document.querySelector('.composer');
        const head = document.querySelector('.chat-head');
        const model = document.getElementById('btnModelPicker');
        const skill = document.getElementById('btnAgentChip');
        const ctx = document.getElementById('ctxMeter');
        const r = (el) => { const b = el.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height), top: Math.round(b.top), bottom: Math.round(b.bottom), right: Math.round(b.right) }; };
        return {
          dockInShell: !!(dock && dock.closest('.composer-shell')),
          dockAfterComposer: !!(composer && dock && (composer.compareDocumentPosition(dock) & Node.DOCUMENT_POSITION_FOLLOWING)),
          modelInDock: !!(dock && dock.querySelector('#btnModelPicker')),
          skillInDock: !!(dock && dock.querySelector('#btnAgentChip')),
          thinkingInModelMenu: !!document.querySelector('#modelMenu #thinkingSwitch'),
          thinkingInFoot: !!document.querySelector('.composer-foot #thinkingSwitch'),
          modelInHead: !!(head && head.querySelector('#btnModelPicker, #modelMenu')),
          agentInHead: !!(head && head.querySelector('#btnAgentChip, #agentMenu')),
          kicker: (skill && skill.querySelector('.dock-kicker') ? skill.querySelector('.dock-kicker').textContent : ''),
          sub: document.getElementById('modelPickerSub') ? document.getElementById('modelPickerSub').textContent : '',
          ctxOverflow: (() => { const c = document.getElementById('ctxMeter'); const t = document.getElementById('ctxText'); return { self: c.scrollWidth - c.clientWidth, text: t ? t.scrollWidth - t.clientWidth : 0 }; })(),
          rects: { composer: r(composer), dock: r(dock), model: r(model), skill: r(skill), ctx: r(ctx) },
          vw: window.innerWidth,
          overflowX: document.documentElement.scrollWidth - window.innerWidth
        };
      })()`);
      assert(dom.dockInShell && dom.dockAfterComposer, 'dock 必须在输入框之后');
      assert(dom.modelInDock && dom.skillInDock, '模型入口与技能入口都必须在 dock 内');
      assert(dom.thinkingInModelMenu && !dom.thinkingInFoot, '思考强度必须在模型弹层内，不再占底栏');
      assert(!dom.modelInHead && !dom.agentInHead, 'chat-head 不应再保留模型/技能按钮');
      assert.equal(dom.kicker.trim(), '技能');
      assert(dom.sub.includes('思考'), `模型按钮应显示当前思考摘要，实际 ${dom.sub}`);
      assert(dom.rects.dock.top >= dom.rects.composer.bottom - 2, `dock 应在输入框下方: composer.bottom=${dom.rects.composer.bottom}, dock.top=${dom.rects.dock.top}`);
      assert(dom.rects.model.h > 28 && dom.rects.skill.h > 28, '模型/技能按钮应可见');
      assert(dom.rects.skill.x >= dom.rects.model.right - 1, '技能入口应在模型入口右侧');
      assert(dom.rects.ctx.x > dom.rects.skill.right - 1, '上下文条应在右侧');
      assert(dom.overflowX <= 1, `1440 默认布局不应横向溢出: ${dom.overflowX}`);
      assert(dom.ctxOverflow.self <= 1 && dom.ctxOverflow.text <= 1, `1440 上下文条不应内部横向溢出: ${JSON.stringify(dom.ctxOverflow)}`);
      await h.cdp.shot(path.join(SHOTS, '01-dock-default-1440.png'));
      return `composer.bottom=${dom.rects.composer.bottom}, dock.top=${dom.rects.dock.top}, model=${dom.rects.model.w}x${dom.rects.model.h}, skill=${dom.rects.skill.w}x${dom.rects.skill.h}, sub=${dom.sub}`;
    });

    await h.check('模型·思考合一弹层：向上展开、视觉徽标正确、同层选模型+选思考强度且面板保持打开', async () => {
      await h.click('#btnModelPicker');
      await h.cdp.waitFor(`!document.getElementById('modelMenu').hidden && document.querySelectorAll('#modelMenuList .m-item').length >= 3`, { timeout: 5000, label: '模型弹层出现' });
      await sleep(200);
      const info = await h.cdp.eval(`(() => {
        const menu = document.getElementById('modelMenu');
        const btn = document.getElementById('btnModelPicker');
        const seg = document.getElementById('thinkingSeg');
        const more = document.getElementById('btnThinkingMore');
        const r = (el) => { const b = el.getBoundingClientRect(); return { left: Math.round(b.left), top: Math.round(b.top), right: Math.round(b.right), bottom: Math.round(b.bottom), w: Math.round(b.width), h: Math.round(b.height) }; };
        const items = Array.from(document.querySelectorAll('#modelMenuList .m-item')).map((x) => ({
          id: x.dataset.model,
          vision: x.querySelector('.m-vision') ? x.querySelector('.m-vision').textContent : '',
          visionClass: x.querySelector('.m-vision') ? x.querySelector('.m-vision').className : '',
          selected: x.classList.contains('is-selected')
        }));
        return {
          menu: r(menu), btn: r(btn), seg: r(seg), more: r(more),
          overflowX: menu.scrollWidth - menu.clientWidth,
          title: menu.querySelector('.dock-pop-title') ? menu.querySelector('.dock-pop-title').textContent : '',
          thinkLabel: menu.querySelector('.thinking-label') ? menu.querySelector('.thinking-label').textContent : '',
          items,
          levels: Array.from(seg.querySelectorAll('.thinking-opt')).map((b) => ({ level: b.dataset.level, text: b.textContent.trim(), disabled: b.disabled })),
          active: Array.from(seg.querySelectorAll('.thinking-opt.is-active')).map((b) => b.dataset.level),
          expanded: btn.getAttribute('aria-expanded'),
          vw: window.innerWidth, vh: window.innerHeight
        };
      })()`);
      assert(info.expanded === 'true', '按钮 aria-expanded 应为 true');
      assert(info.menu.bottom <= info.btn.top + 2, `弹层应向上展开: menu.bottom=${info.menu.bottom}, btn.top=${info.btn.top}`);
      assert(Math.abs(info.menu.left - info.btn.left) <= 4, `弹层应与模型按钮左对齐: menu.left=${info.menu.left}, btn.left=${info.btn.left}`);
      assert(info.menu.top >= 0 && info.menu.left >= 0 && info.menu.right <= info.vw, `弹层应完整在视口内: ${JSON.stringify(info.menu)}`);
      assert(info.overflowX <= 1, `模型弹层不应出现横向滚动: scrollWidth-clientWidth=${info.overflowX}`);
      assert.equal(info.title.trim(), '模型');
      assert.equal(info.thinkLabel.trim(), '思考强度');
      assert(info.seg.h >= 26 && info.more.h >= 22, '思考分段与更多按钮应可见');
      assert(info.seg.top >= info.menu.top && info.seg.bottom <= info.menu.bottom, '思考区应在同一弹层内可见');
      const mock = info.items.find((x) => x.id === 'MockQwen4');
      const plain = info.items.find((x) => x.id === 'PlainModel');
      const legacy = info.items.find((x) => x.id === 'LegacyModel');
      assert(mock && mock.vision === '视觉' && /is-on/.test(mock.visionClass), `MockQwen4 应显示视觉徽标: ${JSON.stringify(mock)}`);
      assert(plain && plain.vision === '文本' && /is-off/.test(plain.visionClass), `PlainModel 应显示文本徽标: ${JSON.stringify(plain)}`);
      assert(legacy && !legacy.vision, `LegacyModel 能力未知不应打标: ${JSON.stringify(legacy)}`);
      assert.deepEqual(info.levels.map((x) => x.level), ['auto', 'off', 'low', 'medium', 'high']);
      assert(info.levels.every((x) => !x.disabled), 'Qwen4 模型五档思考都应可用');
      assert.equal(info.active.join(','), 'medium', '初始 active 应为全局默认 medium');
      await h.cdp.shot(path.join(SHOTS, '02-model-thinking-popover.png'));

      // 点选 PlainModel：面板保持打开，按钮摘要刷新
      await h.click('.m-item[data-model="PlainModel"]');
      await sleep(200);
      const afterPlain = await h.cdp.eval(`(() => ({
        open: !document.getElementById('modelMenu').hidden,
        expanded: document.getElementById('btnModelPicker').getAttribute('aria-expanded'),
        name: document.getElementById('modelName').textContent,
        selected: Array.from(document.querySelectorAll('#modelMenuList .m-item.is-selected')).map((x) => x.dataset.model)
      }))()`);
      assert(afterPlain.open && afterPlain.expanded === 'true', '选择模型后弹层应保持打开');
      assert.equal(afterPlain.name, 'PlainModel');
      assert.deepEqual(afterPlain.selected, ['PlainModel']);

      // 同一面板内继续选模型 MockQwen4 + 思考 high，面板仍保持打开
      await h.click('.m-item[data-model="MockQwen4"]');
      await sleep(180);
      await h.cdp.waitFor(`!document.getElementById('modelMenu').hidden`, { timeout: 2000, label: '模型切换后弹层仍打开' });
      await h.click('#modelMenu .thinking-opt[data-level="high"]');
      await sleep(220);
      const afterHigh = await h.cdp.eval(`(() => ({
        open: !document.getElementById('modelMenu').hidden,
        name: document.getElementById('modelName').textContent,
        sub: document.getElementById('modelPickerSub').textContent,
        active: Array.from(document.querySelectorAll('#modelMenu .thinking-opt.is-active')).map((x) => x.dataset.level),
        focusedInside: document.getElementById('modelMenu').contains(document.activeElement)
      }))()`);
      assert(afterHigh.open, '选思考档位后弹层仍应保持打开');
      assert.equal(afterHigh.name, 'MockQwen4');
      assert.equal(afterHigh.active.join(','), 'high');
      assert(afterHigh.sub.includes('高'), `模型按钮摘要应显示思考·高，实际 ${afterHigh.sub}`);
      await h.cdp.shot(path.join(SHOTS, '03-model-thinking-selected.png'));

      // Esc 关闭并把焦点还给触发按钮
      await pressEsc(h);
      const closed = await h.cdp.eval(`(() => ({ hidden: document.getElementById('modelMenu').hidden, expanded: document.getElementById('btnModelPicker').getAttribute('aria-expanded'), focus: document.activeElement && document.activeElement.id }))()`);
      assert(closed.hidden && closed.expanded === 'false', 'Esc 应关闭弹层');
      assert.equal(closed.focus, 'btnModelPicker', `关闭后焦点应回到模型按钮，实际 ${closed.focus}`);
      return `视觉徽标=${info.items.map((x) => x.id + ':' + (x.vision || '—')).join(', ')}；同层选模型+思考 high 保持打开；Esc 焦点恢复`;
    });

    await h.check('技能入口：聊天框下方展开向上浮层，选择技能生效并可切回通用助手', async () => {
      await h.click('#btnAgentChip');
      await h.cdp.waitFor(`!document.getElementById('agentMenu').hidden && document.querySelectorAll('#agentMenu .am-item').length >= 2`, { timeout: 5000, label: '技能菜单出现' });
      await sleep(200);
      const menu = await h.cdp.eval(`(() => {
        const m = document.getElementById('agentMenu');
        const b = document.getElementById('btnAgentChip');
        const r = (el) => { const x = el.getBoundingClientRect(); return { left: Math.round(x.left), top: Math.round(x.top), right: Math.round(x.right), bottom: Math.round(x.bottom), w: Math.round(x.width), h: Math.round(x.height) }; };
        return {
          rect: r(m), btn: r(b), vw: window.innerWidth,
          count: m.querySelectorAll('.am-item').length,
          overflowX: m.scrollWidth - m.clientWidth,
          current: m.querySelector('.am-item.is-current .am-name') ? m.querySelector('.am-item.is-current .am-name').textContent : '',
          manage: m.querySelector('.am-skill-library') ? m.querySelector('.am-skill-library').textContent : '',
          manageAgents: m.querySelector('[data-manage-agents]') ? m.querySelector('[data-manage-agents]').textContent : '',
          firstName: m.querySelector('.am-item:not(.is-current) .am-name') ? m.querySelector('.am-item:not(.is-current) .am-name').textContent : '',
          firstId: m.querySelector('.am-item:not(.is-current)') ? m.querySelector('.am-item:not(.is-current)').dataset.agent : ''
        };
      })()`);
      assert(menu.rect.bottom <= menu.btn.top + 2, `技能菜单应向上展开: menu.bottom=${menu.rect.bottom}, btn.top=${menu.btn.top}`);
      assert(Math.abs(menu.rect.left - menu.btn.left) <= 4, '技能菜单应与技能按钮左对齐');
      assert(menu.rect.left >= 0 && menu.rect.right <= menu.vw && menu.rect.top >= 0, '技能菜单应完整在视口内');
      assert(menu.manage.includes('技能库与导入'), `底部技能库入口应更新为技能文案: ${menu.manage}`);
      assert(menu.manageAgents.includes('管理全部智能体'), `底部智能体管理入口应保留: ${menu.manageAgents}`);
      assert(menu.overflowX <= 1, `技能菜单不应出现横向滚动: scrollWidth-clientWidth=${menu.overflowX}`);
      assert(menu.count >= 2 && menu.firstId, '技能列表应至少 2 项');
      await h.cdp.shot(path.join(SHOTS, '04-skills-menu.png'));

      // 选一个非当前技能
      await h.click(`#agentMenu .am-item[data-agent=${JSON.stringify(menu.firstId)}]`);
      await sleep(250);
      const after = await h.cdp.eval(`(() => ({ hidden: document.getElementById('agentMenu').hidden, name: document.getElementById('agentChipName').textContent, expanded: document.getElementById('btnAgentChip').getAttribute('aria-expanded') }))()`);
      assert(after.hidden && after.expanded === 'false', '选择技能后菜单应关闭');
      assert.equal(after.name, menu.firstName, `技能按钮应显示新技能 ${menu.firstName}，实际 ${after.name}`);

      // 切回通用助手（保证后续模型入口可见）
      await h.click('#btnAgentChip');
      await h.cdp.waitFor(`!document.getElementById('agentMenu').hidden`, { timeout: 3000, label: '技能菜单重开' });
      const hasGeneral = await h.cdp.eval(`(() => { const it = Array.from(document.querySelectorAll('#agentMenu .am-item')).find((x) => { const n = x.querySelector('.am-name'); return n && n.textContent.trim() === '通用助手'; }); if (!it) return ''; const id = it.dataset.agent; it.click(); return id; })()`);
      assert(hasGeneral, '技能列表应包含「通用助手」');
      await sleep(250);
      const back = await h.cdp.eval(`(() => ({ name: document.getElementById('agentChipName').textContent, modelHidden: document.getElementById('btnModelPicker').hidden }))()`);
      assert.equal(back.name, '通用助手');
      assert.equal(back.modelHidden, false, '通用助手应显示模型入口');
      return `技能数=${menu.count}，已切换至「${menu.firstName}」再切回「通用助手」`;
    });

    await h.check('图片上传：缩略图预览 + 图片/文本同发，请求体为 OpenAI 多模态 content 且原图字节一致', async () => {
      await pickModel(h, 'MockQwen4');
      await pressEsc(h);
      await h.click('#btnAttach');
      await h.cdp.waitFor(`!document.getElementById('attachRow').hidden && document.querySelectorAll('#attachRow .attach-chip.is-image').length === 1 && document.querySelectorAll('#attachRow .attach-chip:not(.is-image)').length === 1`, { timeout: 8000, label: '图片与文本附件预览出现' });
      await h.cdp.waitFor(`(() => { const img = document.querySelector('.attach-thumb'); return !!(img && img.complete && img.naturalWidth === 320); })()`, { timeout: 5000, label: '缩略图解码完成' });
      const att = await h.cdp.eval(`(() => {
        const img = document.querySelector('.attach-thumb');
        const imgChip = document.querySelector('.attach-chip.is-image');
        const txtChip = document.querySelector('.attach-chip:not(.is-image)');
        return {
          thumbSrc: img ? img.src.slice(0, 30) : '',
          thumbW: img ? img.naturalWidth : 0,
          imgName: imgChip ? imgChip.title : '',
          txtName: txtChip ? txtChip.title : '',
          sendDisabled: document.getElementById('btnSend').disabled,
          ctxText: document.getElementById('ctxText').textContent
        };
      })()`);
      assert(/^data:image\/png;base64,/.test(att.thumbSrc), `缩略图应为持久化图片 data URL: ${att.thumbSrc}`);
      assert.equal(att.thumbW, 320);
      assert.equal(att.imgName, 'poc-shapes.png');
      assert.equal(att.txtName, '备注.txt');
      assert.equal(att.sendDisabled, false, '仅附件（含 1 张图）且未输入文字时应允许纯图发送');
      await h.setInput('#input', '看看这张图里有什么？');
      await h.cdp.waitFor(`!document.getElementById('btnSend').disabled`, { timeout: 3000, label: '带图片发送按钮可用' });
      await h.cdp.shot(path.join(SHOTS, '05-attachments-preview.png'));
      const req = await sendAndWait(h);
      assert.equal(req.model, 'MockQwen4');
      assert.equal(req.reasoning_effort, 'xhigh', '思考 high 应映射为 reasoning_effort=xhigh');
      assert(!('chat_template_kwargs' in req), 'high 档不得混发 chat_template_kwargs');
      const lastUser = req.messages[req.messages.length - 1];
      assert(Array.isArray(lastUser.content), '带图片的 user.content 应为数组');
      const textPart = lastUser.content.find((p) => p.type === 'text');
      const imgParts = lastUser.content.filter((p) => p.type === 'image_url');
      assert(textPart && textPart.text.includes('看看这张图里有什么'), '应包含用户输入文本');
      assert(textPart.text.includes('备注.txt') && textPart.text.includes('这是随图片一起发送的文本备注'), '文本附件应一并拼入上下文');
      assert.equal(imgParts.length, 1, '应恰好携带 1 张图片');
      assert.equal(imgParts[0].image_url.url, `data:image/png;base64,${pngB64}`, '发送的 base64 必须与原 PNG 字节完全一致');
      const ui = await h.cdp.eval(`(() => {
        const row = document.querySelector('.msg-user');
        const img = row ? row.querySelector('.msg-image-item img') : null;
        return {
          count: document.querySelectorAll('.msg-user .msg-image-item').length,
          w: img ? img.naturalWidth : 0,
          srcPrefix: img ? img.src.slice(0, 22) : '',
          fileChip: row && row.querySelector('.msg-file') ? row.querySelector('.msg-file').textContent : '',
          assistantDone: !!document.querySelector('.msg-assistant .msg-actions')
        };
      })()`);
      assert(ui.count >= 1 && ui.w === 320 && /^data:image\/png;base64,/.test(ui.srcPrefix), `用户消息应显示图片缩略图: ${JSON.stringify(ui)}`);
      assert(ui.fileChip.includes('备注.txt'), '用户消息应保留文本附件 chip');
      assert(ui.assistantDone, '助手回复应正常结束');
      await h.cdp.shot(path.join(SHOTS, '06-image-sent.png'));

      // 持久化：会话只存元数据，chat-images 落盘原图，localStorage 不含 dataUrl
      const imgDir = path.join(h.userData, 'chat-images');
      const files = fs.existsSync(imgDir) ? fs.readdirSync(imgDir) : [];
      assert(files.length >= 1 && files.every((f) => /^img_[a-z0-9_]+\.[a-z]+$/i.test(f)), `chat-images 应存在规范命名文件: ${JSON.stringify(files)}`);
      const diskMatch = files.some((f) => fs.readFileSync(path.join(imgDir, f)).equals(fs.readFileSync(POC_PNG)));
      assert(diskMatch, 'chat-images 中应保存与原 PNG 完全一致的文件（不经 base64 重编码）');
      const stored = await h.cdp.eval(`(() => { const list = JSON.parse(localStorage.getItem('llamaLauncher.conversations.v2') || '[]'); const conv = list.slice().sort((a,b)=>(b.updatedAt||0)-(a.updatedAt||0))[0]; const um = (conv.messages || []).find(m => m.role === 'user' && m.attachments); const im = um ? um.attachments.find(a => a.kind === 'image') : null; return { im, hasData: !!(im && im.dataUrl) }; })()`);
      assert(stored.im && stored.im.imageId && /^img_/.test(stored.im.imageId), '会话附件应存 imageId');
      assert(!stored.hasData, 'localStorage 不应保存 dataUrl（避免体积膨胀）');
      return `请求 model=${req.model} effort=${req.reasoning_effort}，content parts=${lastUser.content.map((p) => p.type).join('+')}，原图 ${Math.round(pngB64.length * 0.75 / 1024)}KB 字节一致；落盘 ${files.length} 个文件`;
    });

    await h.check('纯图片发送：无文字也能发送，content 仅含 image_url', async () => {
      await attachViaPicker(h);
      // 移除文本附件，只保留图片
      await h.click('#attachRow .attach-chip:not(.is-image) .attach-x');
      await sleep(200);
      const pre = await h.cdp.eval(`(() => ({ imgs: document.querySelectorAll('#attachRow .attach-chip.is-image').length, txts: document.querySelectorAll('#attachRow .attach-chip:not(.is-image)').length, disabled: document.getElementById('btnSend').disabled, val: document.getElementById('input').value }))()`);
      assert.equal(pre.imgs, 1);
      assert.equal(pre.txts, 0);
      assert.equal(pre.val, '');
      assert.equal(pre.disabled, false, '纯图片且输入为空时应允许发送');
      const req = await sendAndWait(h);
      const lastUser = req.messages[req.messages.length - 1];
      assert(Array.isArray(lastUser.content) && lastUser.content.length === 1 && lastUser.content[0].type === 'image_url', `纯图片 content 应只含 image_url: ${JSON.stringify(lastUser.content && lastUser.content.map((p) => p.type))}`);
      const uiImages = await h.cdp.eval(`document.querySelectorAll('.msg-user .msg-image-item').length`);
      assert(uiImages >= 2, '两个用户消息都应显示图片');
      await h.cdp.shot(path.join(SHOTS, '07-pure-image-sent.png'));
      return `纯图 content parts=[image_url]；当前图片消息数=${uiImages}`;
    });

    await h.check('重启窗口后历史图片从磁盘异步重放，仍可正常显示', async () => {
      await h.closeWindow();
      await h.launch({ preserveSettings: true });
      await h.cdp.eval('window.launcher.start()');
      await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '重启后接管 Mock 服务' });
      await h.click('#navChat');
      await h.cdp.waitFor(`document.querySelectorAll('#convList .conv-item').length >= 1`, { timeout: 6000, label: '重启后会话列表恢复' });
      await h.click('#convList .conv-item');
      await sleep(250);
      await h.cdp.waitFor(`document.querySelectorAll('.msg-user .msg-image-item img').length >= 2`, { timeout: 10000, label: '历史图片节点重放' });
      await h.cdp.waitFor(`Array.from(document.querySelectorAll('.msg-user .msg-image-item img')).every((img) => img.complete && img.naturalWidth === 320)`, { timeout: 8000, label: '历史图片异步加载完成' });
      const info = await h.cdp.eval(`(() => {
        const imgs = Array.from(document.querySelectorAll('.msg-user .msg-image-item img'));
        return { count: imgs.length, widths: imgs.map((i) => i.naturalWidth), prefixes: imgs.map((i) => i.src.slice(0, 22)), missing: document.querySelectorAll('.msg-image-missing').length };
      })()`);
      assert(info.count >= 2 && info.widths.every((w) => w === 320), `历史图片应全部恢复 320 宽: ${JSON.stringify(info)}`);
      assert(info.missing === 0, '不应出现图片缺失占位');
      await h.cdp.shot(path.join(SHOTS, '08-history-replay.png'));
      return `重启后重放 ${info.count} 张图片，naturalWidth=${info.widths.join('/')}`;
    });

    await h.check('非视觉模型：加图即显示原因并禁用发送，移除图片恢复', async () => {
      await pickModel(h, 'PlainModel');
      await pressEsc(h);
      await attachViaPicker(h);
      await h.setInput('#input', '文字问题');
      await sleep(200);
      const blocked = await h.cdp.eval(`(() => {
        const hint = document.getElementById('visionHint');
        return {
          hintHidden: hint.hidden,
          hintText: hint.textContent,
          hintVisible: !!(hint.offsetWidth || hint.offsetHeight),
          sendDisabled: document.getElementById('btnSend').disabled,
          sendTitle: document.getElementById('btnSend').title
        };
      })()`);
      assert(!blocked.hintHidden && blocked.hintVisible, '应显示视觉能力提示条');
      assert(blocked.hintText.includes('未启用视觉输入') && blocked.hintText.includes('mmproj'), `提示文案应解释 mmproj，实际 ${blocked.hintText}`);
      assert.equal(blocked.sendDisabled, true, '非视觉模型带图片时发送必须禁用');
      await h.cdp.shot(path.join(SHOTS, '09-vision-blocked.png'));
      // 移除图片后恢复可发送、提示消失
      await h.click('#attachRow .attach-chip.is-image .attach-x');
      await sleep(220);
      const restored = await h.cdp.eval(`(() => ({ hintHidden: document.getElementById('visionHint').hidden, sendDisabled: document.getElementById('btnSend').disabled }))()`);
      assert(restored.hintHidden, '移除图片后提示应隐藏');
      assert.equal(restored.sendDisabled, false, '纯文本仍应可发送');
      await h.setInput('#input', '');
      await pickModel(h, 'MockQwen4');
      await pressEsc(h);
      return `提示=「${blocked.hintText.slice(0, 40)}…」，发送禁用；移除后恢复`;
    });

    await h.check('能力未知模型（旧引擎）：服务端 mmproj 报错中文化为可执行提示', async () => {
      await pickModel(h, 'LegacyModel');
      await pressEsc(h);
      await attachViaPicker(h);
      await h.setInput('#input', '这张图是什么');
      const pre = await h.cdp.eval(`(() => ({ hintHidden: document.getElementById('visionHint').hidden, disabled: document.getElementById('btnSend').disabled }))()`);
      assert(pre.hintHidden, '能力未知模型不应提前报错，应放行到服务端确认');
      assert.equal(pre.disabled, false);
      const before = await h.cdp.eval('window.__reqBodies.length');
      await h.click('#btnSend');
      await h.cdp.waitFor(`window.__reqBodies.length > ${before} && !!document.querySelector('.msg-assistant .msg-error')`, { timeout: 10000, label: '服务端错误返回并展示' });
      await sleep(250);
      const err = await h.cdp.eval(`(() => { const els = document.querySelectorAll('.msg-assistant .msg-error'); const last = els[els.length - 1]; return last ? last.textContent : ''; })()`);
      assert(err.includes('当前模型未启用视觉输入（mmproj 未加载）'), `错误应中文化为 mmproj 提示，实际：${err}`);
      assert(err.includes('原始错误'), '应保留原始错误便于排查');
      await h.cdp.shot(path.join(SHOTS, '10-legacy-error.png'));
      await pickModel(h, 'MockQwen4');
      await pressEsc(h);
      return `错误文案=「${err.slice(0, 56)}…」`;
    });

    await h.check('响应式 1920/1280/1024/820：dock 换行不溢出，窄屏弹层仍在视口内', async () => {
      const wide = [];
      for (const [vw, vh] of [[1920, 1080], [1280, 720], [1366, 768]]) {
        await h.cdp.send('Emulation.setDeviceMetricsOverride', { width: vw, height: vh, deviceScaleFactor: 1, mobile: false });
        await sleep(280);
        const m = await h.cdp.eval(`(() => {
          const c = document.getElementById('ctxMeter'), t = document.getElementById('ctxText');
          const mr = document.getElementById('btnModelPicker').getBoundingClientRect();
          const sr = document.getElementById('btnAgentChip').getBoundingClientRect();
          const cr = c.getBoundingClientRect();
          return { overflow: document.documentElement.scrollWidth - window.innerWidth, ctxSelf: c.scrollWidth - c.clientWidth, ctxText: t ? t.scrollWidth - t.clientWidth : 0, modelTop: Math.round(mr.top), skillTop: Math.round(sr.top), ctxTop: Math.round(cr.top), ctxRight: Math.round(cr.right), vw: window.innerWidth };
        })()`);
        assert(m.overflow <= 1, `${vw}: 页面横向溢出 ${m.overflow}`);
        assert(m.ctxSelf <= 1 && m.ctxText <= 1, `${vw}: 上下文条内部溢出 ${JSON.stringify(m)}`);
        assert(Math.abs(m.modelTop - m.skillTop) <= 1 && Math.abs(m.modelTop - m.ctxTop) <= 8, `${vw}: dock 应单行对齐 ${JSON.stringify(m)}`);
        assert(m.ctxRight <= m.vw, `${vw}: 上下文条超出视口`);
        wide.push(`${vw}:${m.overflow}`);
      }
      await h.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 768, deviceScaleFactor: 1, mobile: false });
      await sleep(350);
      const w1024 = await h.cdp.eval(`(() => {
        const r = (sel) => { const b = document.querySelector(sel).getBoundingClientRect(); return { left: Math.round(b.left), right: Math.round(b.right), top: Math.round(b.top), bottom: Math.round(b.bottom), w: Math.round(b.width), h: Math.round(b.height) }; };
        return { overflow: document.documentElement.scrollWidth - window.innerWidth, model: r('#btnModelPicker'), skill: r('#btnAgentChip'), ctx: r('#ctxMeter'), dock: r('#composerDock'), vw: window.innerWidth };
      })()`);
      assert(w1024.overflow <= 1, `1024 不应横向溢出: ${w1024.overflow}`);
      assert(w1024.model.w > 60 && w1024.skill.w > 60 && w1024.ctx.w > 60, '1024 三块信息都应可见');
      assert(w1024.skill.left >= w1024.model.right - 2, '1024 模型与技能不应重叠');
      await h.cdp.shot(path.join(SHOTS, '11-narrow-1024.png'));

      await h.cdp.send('Emulation.setDeviceMetricsOverride', { width: 820, height: 720, deviceScaleFactor: 1, mobile: false });
      await sleep(350);
      await h.click('#btnModelPicker');
      await h.cdp.waitFor(`!document.getElementById('modelMenu').hidden`, { timeout: 3000, label: '820 模型弹层打开' });
      await sleep(220);
      const w820 = await h.cdp.eval(`(() => {
        const m = document.getElementById('modelMenu').getBoundingClientRect();
        const b = document.getElementById('btnModelPicker').getBoundingClientRect();
        return {
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          menu: { left: Math.round(m.left), top: Math.round(m.top), right: Math.round(m.right), bottom: Math.round(m.bottom), h: Math.round(m.height) },
          btn: { left: Math.round(b.left), top: Math.round(b.top), w: Math.round(b.width) },
          vw: window.innerWidth, vh: window.innerHeight,
          thinkingVisible: (() => { const s = document.getElementById('thinkingSeg').getBoundingClientRect(); return s.width > 0 && s.height > 0; })()
        };
      })()`);
      assert(w820.overflow <= 1, `820 不应横向溢出: ${w820.overflow}`);
      assert(w820.menu.left >= 0 && w820.menu.right <= w820.vw && w820.menu.top >= 0 && w820.menu.bottom <= w820.vh, `820 弹层应完整在视口: ${JSON.stringify(w820.menu)} vs ${w820.vw}x${w820.vh}`);
      assert(w820.thinkingVisible, '820 弹层内思考区仍可见');
      await h.cdp.shot(path.join(SHOTS, '12-narrow-820-popover.png'));
      await pressEsc(h);
      await h.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      await sleep(250);
      return `宽屏单行(${wide.join(',')})；1024 无溢出，三块可见；820 弹层 ${Math.round(w820.menu.right - w820.menu.left)}x${w820.menu.h} 在 ${w820.vw}x${w820.vh} 视口内`;
    });

    await h.check('运行期无未捕获异常/console.error（图片与菜单主流程）', async () => {
      assert.equal(h.cdp.exceptions.length, 0, `页面异常: ${h.cdp.exceptions.join(' | ')}`);
      assert.equal(h.cdp.consoleErrors.length, 0, `console.error: ${h.cdp.consoleErrors.join(' | ')}`);
      return 'exceptions=0, consoleErrors=0（已过滤预期网络错误）';
    });
  } finally {
    if (h) await h.cleanup();
    if (server) try { server.close(); } catch {}
  }
  const passed = h.results.filter((r) => r.status === 'passed').length;
  const failed = h.results.filter((r) => r.status === 'failed').length;
  const out = { suite: 'v3.3 chat E2E', at: new Date().toISOString(), passed, failed, results: h.results };
  fs.writeFileSync(path.join(QAROOT, 'e2e-result.json'), JSON.stringify(out, null, 2));
  console.log(`\nv3.3 chat E2E: ${passed} passed / ${failed} failed`);
  if (failed) process.exitCode = 1;
}

run().catch((e) => { console.error(e); process.exitCode = 1; });
