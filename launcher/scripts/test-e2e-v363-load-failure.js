'use strict';
/**
 * v3.6.3 模型加载失败 / 超时 / 加载中停止 / 单流拦截 实测 E2E（RM-LOAD-001 失败分支 + TC-LOAD-001 / 004 / 006）
 * 隔离：临时 userData + 随机端口 Mock 服务，不触碰真实 settings / 9931 服务 / 真实模型目录。
 * 覆盖：
 *   F0 源码常量核对：pollModelLoaded 4 分钟（240000ms）超时、WARMUP_TIMEOUT_MS=30000、失败/超时文案与诊断按钮
 *   F1 POST /models/load 返回 HTTP 500 → 气泡「模型加载请求失败：HTTP 500」+ 诊断按钮 + 未发对话请求
 *   F2 /models/load 成功但 /v1/models status=failed → 气泡「模型加载失败：…」+ 诊断按钮 + 未发对话请求
 *   F3 状态长期 loading：通过 CDP 加速 performance.now 触发 240000ms 超时 → 「模型加载等待超时（超过 4 分钟）：…」+ 诊断按钮 + 未发对话请求
 *   F4 加载等待期间点停止 → 「已停止生成」、无错误、未发对话请求、无残留等待阶段
 *   F5 加载等待期间 Enter 发送被忽略、点「新对话」被「正在生成回复，请先停止生成」拦截、POST /models/load 仅 1 次；加载完成后正常回复
 * 运行：node scripts/test-e2e-v363-load-failure.js
 * 输出：qa-results/v3.6.3/load-failure/results.json + shots/*.png
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const QAROOT = path.resolve(ROOT, '..', 'qa-results', 'v3.6.3', 'load-failure');
const SHOTS = path.join(QAROOT, 'shots');
const ELECTRON_BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const QWEN4_TEMPLATE = `{%- set reasoning_effort = reasoning_effort | default(none) -%}
{%- if reasoning_effort is none -%}{%- set reasoning_effort = 'high' -%}{%- endif -%}
{{ reasoning_effort }}`;

const MODEL_NAMES = [
  'Fail500Model',    // POST /models/load 返回 HTTP 500（非 JSON）
  'FailStatusModel', // /models/load 成功，但加载后状态变为 failed
  'TimeoutModel',    // 状态长期 loading，用于 4 分钟超时分支（加速时钟）
  'StopLoadModel',   // 加载等待期间点停止
  'GuardModel'       // 加载等待期间单流拦截（Enter / 新对话）
];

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
  const sizePad = Buffer.alloc(2 * 1024 * 1024, 0);
  const header = Buffer.alloc(24);
  header.write('GGUF', 0, 'ascii');
  header.writeUInt32LE(3, 4);
  header.writeBigUInt64LE(0n, 8);
  header.writeBigUInt64LE(3n, 16);
  const kvs = [kvString('general.architecture', arch), kvString('general.name', name), kvString('tokenizer.chat_template', template)];
  fs.writeFileSync(fp, Buffer.concat([header, ...kvs, sizePad]));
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
    const sendJson = (code, obj) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'GET' && u.pathname === '/health') return sendJson(200, { status: 'ok' });
    if (req.method === 'GET' && u.pathname === '/v1/models') {
      state.modelPolls.push({ at: Date.now() });
      const data = Object.entries(state.models).map(([id, st]) => ({
        id,
        object: 'model',
        created: 1700000000,
        owned_by: 'mock',
        status: { value: st },
        architecture: { input_modalities: ['text'] },
        meta: { n_ctx: 16384 }
      }));
      return sendJson(200, { object: 'list', data });
    }
    if (req.method === 'GET' && (u.pathname === '/props' || u.pathname === '/v1/props')) {
      return sendJson(200, { default_generation_settings: { n_ctx: 16384 } });
    }
    if (req.method === 'POST' && (u.pathname === '/models/load' || u.pathname === '/v1/models/load' || u.pathname === '/models/unload' || u.pathname === '/v1/models/unload')) {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw); } catch {}
        const id = body.model;
        if (!(id in state.models)) return sendJson(404, { error: { message: `model not found: ${id}` } });
        const isLoad = /\/models\/load$/.test(u.pathname);
        const cfg = state.cfg[id] || {};
        if (isLoad) {
          state.loadRequests.push({ id, at: Date.now(), body });
          if (cfg.loadHttp && cfg.loadHttp !== 200) {
            // 失败分支①：加载请求直接失败（非 JSON 纯文本响应，客户端应显示 HTTP <status>）
            if (res.writableEnded || res.destroyed) return;
            res.writeHead(cfg.loadHttp, { 'Content-Type': 'text/plain' });
            res.end('Internal Server Error');
            return;
          }
          if (state.models[id] === 'loaded') return sendJson(200, { success: true, already: true });
          state.models[id] = 'loading';
          sendJson(200, { success: true });
          if (cfg.neverComplete) return; // 保持 loading，用于超时分支
          const delay = cfg.loadDelayMs != null ? cfg.loadDelayMs : state.loadDelayMs;
          setTimeout(() => {
            if (state.models[id] !== 'loading') return;
            if (cfg.loadResult === 'failed') {
              state.models[id] = 'failed';
              state.failedAt[id] = Date.now();
            } else {
              state.models[id] = 'loaded';
              state.loadedAt[id] = Date.now();
            }
          }, delay).unref();
          return;
        }
        state.unloadRequests.push({ id, at: Date.now(), body });
        state.models[id] = 'unloaded';
        state.unloadedAt[id] = Date.now();
        return sendJson(200, { success: true });
      });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/v1/chat/completions') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw); } catch {}
        const model = body.model || '';
        const cfg = state.cfg[model] || {};
        const isWarm = req.headers['x-launcher-warmup'] === '1' || body.max_tokens === 1;
        if (isWarm) {
          const rec = { model, at: Date.now(), respondedAt: 0 };
          state.warmRequests.push(rec);
          setTimeout(() => {
            rec.respondedAt = Date.now();
            sendJson(200, { id: 'chatcmpl-warmup', object: 'chat.completion', model, choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'length' }], timings: { prompt_n: 220, predicted_n: 1, predicted_per_second: 0 } });
          }, cfg.warmDelayMs != null ? cfg.warmDelayMs : state.warmBaseDelayMs).unref();
          return;
        }
        state.requests.push({ id: model, at: Date.now(), body });
        const lastUser = [...(body.messages || [])].reverse().find((m) => m && m.role === 'user');
        const lastText = lastUser ? (typeof lastUser.content === 'string' ? lastUser.content : JSON.stringify(lastUser.content)) : '';
        const text = `Mock v3.6.3 回答：${lastText.slice(0, 12)}`;
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        const chunks = [];
        for (let i = 0; i < text.length; i += 6) chunks.push({ delta: { content: text.slice(i, i + 6) } });
        chunks.push({ delta: {}, timings: { predicted_per_second: 24.6, prompt_per_second: 55, predicted_n: 40 } });
        chunks.push({ delta: {}, finishReason: 'stop' });
        let idx = 0;
        const tick = () => {
          if (res.writableEnded || res.destroyed) return;
          if (idx >= chunks.length) { res.write('data: [DONE]\n\n'); res.end(); return; }
          const c = chunks[idx++];
          const payload = { id: 'chatcmpl-v363-lf', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: model || 'Mock', choices: [{ index: 0, delta: c.delta || {}, finish_reason: c.finishReason || null }] };
          if (c.timings) payload.timings = c.timings;
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
          setTimeout(tick, 4).unref();
        };
        setTimeout(tick, 15).unref();
      });
      return;
    }
    sendJson(404, { error: { message: 'mock route not found: ' + u.pathname } });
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
    await sleep(250);
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(r.data, 'base64'));
    return filePath;
  }
  close() { try { this.ws.close(); } catch {} }
}

class Harness {
  constructor() {
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v363-loadfail-'));
    this.userData = path.join(this.base, 'userData');
    this.modelsDir = path.join(this.base, 'models');
    fs.mkdirSync(this.userData, { recursive: true });
    fs.mkdirSync(this.modelsDir, { recursive: true });
    for (const name of MODEL_NAMES) {
      writeFakeGguf(path.join(this.modelsDir, `${name}.gguf`), { name, arch: 'qwen4', template: QWEN4_TEMPLATE });
    }
    this.mockState = {
      requests: [],
      warmRequests: [],
      loadRequests: [],
      unloadRequests: [],
      modelPolls: [],
      models: Object.fromEntries(MODEL_NAMES.map((n) => [n, 'unloaded'])),
      cfg: {
        Fail500Model: { loadHttp: 500 },
        FailStatusModel: { loadDelayMs: 600, loadResult: 'failed' },
        TimeoutModel: { neverComplete: true },
        StopLoadModel: { loadDelayMs: 6000, warmDelayMs: 120 },
        GuardModel: { loadDelayMs: 4200, warmDelayMs: 120 }
      },
      loadedAt: {},
      failedAt: {},
      unloadedAt: {},
      loadDelayMs: 1000,
      warmBaseDelayMs: 60
    };
    this.cdp = null;
    this.proc = null;
    this.results = [];
    this.obs = {};
    this.llamaPort = 0;
    this.startedAt = '';
    this.finishedAt = '';
  }
  chats(model) { return this.mockState.requests.filter((r) => r.id === model); }
  warms(model) { return this.mockState.warmRequests.filter((r) => r.model === model); }
  loads(model) { return this.mockState.loadRequests.filter((r) => r.id === model); }
  async check(name, fn) {
    const t0 = Date.now();
    try {
      const detail = await fn();
      this.results.push({ name, status: 'passed', durationMs: Date.now() - t0, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
      console.log(`  ok  ${name}${detail ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`);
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
    await this.cdp.waitFor('!!window.launcher && !!document.getElementById("navChat")', { timeout: 20000, label: '启动台首屏就绪' });
    await sleep(500);
    await this.cdp.eval(`(() => { const b = document.getElementById('btnUpdateLater'); if (b) b.click(); return true; })()`);
  }
  async closeWindow() {
    if (this.cdp) {
      try { await this.cdp.eval('window.launcher.win.close(), true'); } catch {}
      this.cdp.close();
      this.cdp = null;
    }
    if (this.proc && this.proc.exitCode === null) {
      await sleep(800);
      try { execFileSync('taskkill', ['/pid', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      await sleep(350);
    }
  }
  async cleanup() {
    await this.closeWindow();
    try { fs.rmSync(this.base, { recursive: true, force: true }); } catch {}
  }
  async click(sel) {
    const r = await this.cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return 'MISSING'; el.click(); return 'OK'; })()`);
    assert(r === 'OK', `点击失败，找不到元素 ${sel}`);
  }
  async setInput(sel, value) {
    await this.cdp.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) throw new Error('missing input ${sel}');
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
  }
  async toast() {
    return this.cdp.eval(`(() => { const t = document.getElementById('toast'); return { text: (t?.textContent || '').trim(), show: !!(t && t.classList.contains('is-show')), cls: t?.className || '' }; })()`);
  }
  async clearToast() {
    return this.cdp.eval("(() => { const t = document.getElementById('toast'); if (t) { t.classList.remove('is-show', 'is-error'); t.textContent = ''; } return true; })()");
  }
}

async function waitUntil(fn, timeout = 8000, interval = 60, label = '') {
  const t0 = Date.now();
  let lastErr = null;
  while (Date.now() - t0 < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { lastErr = e; }
    await sleep(interval);
  }
  throw new Error(`等待超时 (${timeout}ms): ${label}${lastErr ? ` | lastErr=${lastErr.message}` : ''}`);
}

async function pressEsc(h) {
  await h.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await h.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await sleep(180);
}

async function pickModel(h, id) {
  const hidden = await h.cdp.eval(`!document.getElementById('btnModelPicker').hidden`);
  if (!hidden) return;
  await h.cdp.eval(`(() => { const m = document.getElementById('modelMenu'); if (m && m.hidden) document.getElementById('btnModelPicker').click(); return true; })()`);
  await h.cdp.waitFor(`!document.getElementById('modelMenu').hidden && !!document.querySelector('.m-item[data-model=${JSON.stringify(id)}]')`, { timeout: 6000, label: `模型菜单出现 ${id}` });
  await h.click(`.m-item[data-model=${JSON.stringify(id)}]`);
  await sleep(200);
}

function lastAssistantExpr() {
  return `(() => {
    const all = document.querySelectorAll('.msg-assistant');
    const m = all[all.length - 1];
    if (!m) return null;
    const btn = m.querySelector('.msg-err-tools button');
    return {
      count: all.length,
      text: (m.querySelector('.msg-content')?.innerText || '').trim(),
      perf: (m.querySelector('.msg-perf')?.textContent || '').trim(),
      wait: (m.querySelector('.msg-stream-wait')?.innerText || '').trim(),
      waitVisible: !!m.querySelector('.msg-stream-wait'),
      stopped: !!m.querySelector('.msg-stopped'),
      stoppedText: (m.querySelector('.msg-stopped')?.textContent || '').trim(),
      error: (m.querySelector('.msg-error')?.textContent || '').trim(),
      diag: (btn?.textContent || '').trim(),
      diagModel: (btn?.dataset?.msgDiag || ''),
      diagCount: m.querySelectorAll('.msg-err-tools button').length,
      streaming: m.classList.contains('is-streaming'),
      model: (m.querySelector('.m-model')?.textContent || '').trim()
    };
  })()`;
}

const waitStageExpr = `(() => { const t = document.querySelector('.msg-assistant.is-streaming .msg-stream-wait'); const s = t ? t.innerText.trim() : ''; return (t && s.includes('正在加载模型')) ? s : ''; })()`;

async function newChatWithModel(h, modelId, text) {
  await pickModel(h, modelId);
  await pressEsc(h);
  await h.click('#btnNewChat');
  await sleep(260);
  await h.setInput('#input', text);
}

/** 发送首条消息并等待「等待阶段结束且出现终态」：返回最后一条 assistant 气泡快照与 toast */
async function sendAndWaitTerminal(h, modelId, timeout = 15000) {
  const c0 = h.chats(modelId).length;
  await h.click('#btnSend');
  await waitUntil(async () => {
    const m = await h.cdp.eval(lastAssistantExpr());
    return m && !m.streaming && (m.error || m.stopped || (m.text && h.chats(modelId).length > c0));
  }, timeout, 80, `${modelId} 进入终态`);
  const snap = await h.cdp.eval(lastAssistantExpr());
  const toast = await h.toast();
  return { snap, toast };
}

async function run() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const h = new Harness();
  h.startedAt = new Date().toISOString();
  let server = null;
  try {
    await h.launch();
    server = await startMockServer(h.llamaPort, h.mockState);
    await h.cdp.eval('window.launcher.start()');
    await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '接管 Mock 服务 running' });
    await sleep(500);
    await h.click('#navChat');
    await sleep(250);

    // ============================================================
    // F0 源码口径核对（白盒）
    // ============================================================
    await h.check('F0 源码常量核对：pollModelLoaded 超时 240000ms、WARMUP_TIMEOUT_MS=30000、失败/超时文案与诊断按钮存在', async () => {
      const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'app.js'), 'utf8');
      assert(appSrc.includes('const WARMUP_TIMEOUT_MS = 30000;'), 'WARMUP_TIMEOUT_MS 应为 30000');
      assert(appSrc.includes('await pollModelLoaded(base, modelId, signal, 240000);'), 'pollModelLoaded 超时应为 240000ms（4 分钟）');
      assert(appSrc.includes('模型加载请求失败：${errText || `HTTP ${res.status}`}'), '加载请求失败文案');
      assert(appSrc.includes('模型加载失败：请到「模型」工作区查看日志，或点下方「诊断模型为什么报错」'), '加载状态 failed 文案');
      assert(appSrc.includes('模型加载等待超时（超过 4 分钟）：请到「模型」工作区查看运行日志，或关闭后台大内存程序后重试'), '加载超时文案');
      assert(appSrc.includes("diagBtn.textContent = '诊断模型为什么报错';") && appSrc.includes('diagBtn.dataset.msgDiag ='), '诊断按钮');
      // 失败/停止/超时统一路径：ensureModelReadyForChat 抛错或 Abort → prepOk=false → 跳过生成循环
      assert(/if \(!prepOk\) \{\s*\/\/ 加载\/预热阶段失败或被用户停止：跳过生成，直接进入收尾/.test(appSrc), 'prepOk=false 时跳过生成直接收尾');
      return 'WARMUP_TIMEOUT_MS=30000；poll 超时=240000ms；三类失败文案 + 诊断按钮 + prepOk 短路路径均在源码中';
    });

    // ============================================================
    // F1 /models/load 返回 HTTP 500
    // ============================================================
    await h.check('F1 POST /models/load 返回 HTTP 500：气泡显示「模型加载请求失败：HTTP 500」+ 诊断按钮，未发出对话请求，无残留等待阶段', async () => {
      await h.clearToast();
      await newChatWithModel(h, 'Fail500Model', '加载请求返回500的场景');
      const { snap, toast } = await sendAndWaitTerminal(h, 'Fail500Model', 10000);
      h.obs.f1 = { snap, toast, loads: h.loads('Fail500Model').length, chats: h.chats('Fail500Model').length, warms: h.warms('Fail500Model').length };
      await h.cdp.shot(path.join(SHOTS, '01-F1-load-http500-error.png'));
      assert.equal(snap.error, '模型加载请求失败：HTTP 500', `错误文案不符: ${JSON.stringify(snap.error)}`);
      assert.equal(snap.diag, '诊断模型为什么报错', `诊断按钮缺失/文案不符: ${JSON.stringify(snap.diag)}`);
      assert.equal(snap.diagModel, 'Fail500Model', '诊断按钮应绑定当前模型 id');
      assert.equal(snap.diagCount, 1, '诊断按钮应恰好 1 个');
      assert(!snap.text, `失败气泡不应有正文: ${JSON.stringify(snap.text)}`);
      assert(!snap.stopped, '不应标记为已停止');
      assert(!snap.waitVisible && !snap.streaming, `气泡不应残留等待阶段/生成态: wait=${JSON.stringify(snap.wait)} streaming=${snap.streaming}`);
      assert.equal(h.loads('Fail500Model').length, 1, `POST /models/load 应恰好 1 次，实际 ${h.loads('Fail500Model').length}`);
      assert.equal(h.chats('Fail500Model').length, 0, `加载失败后不得发出对话请求，实际 ${h.chats('Fail500Model').length}`);
      assert.equal(h.warms('Fail500Model').length, 0, '加载失败后不得预热');
      assert.equal(toast.text, '生成失败：模型加载请求失败：HTTP 500', `错误 toast 文案不符: ${JSON.stringify(toast.text)}`);
      assert(toast.show && /is-error|is-err|error/.test(toast.cls), `失败 toast 应为错误样式: ${toast.cls}`);
      return `error=「${snap.error}」；诊断按钮=「${snap.diag}」(model=${snap.diagModel})；toast=「${toast.text}」；loads=1、chats=0、warms=0`;
    });

    // ============================================================
    // F2 /models/load 成功但状态 failed
    // ============================================================
    await h.check('F2 /models/load 返回成功但 /v1/models 状态变为 failed：气泡显示「模型加载失败：…」+ 诊断按钮，未发出对话请求', async () => {
      await h.clearToast();
      await newChatWithModel(h, 'FailStatusModel', '加载后状态failed的场景');
      await h.click('#btnSend');
      const stage = await h.cdp.waitFor(waitStageExpr, { timeout: 4000, interval: 40, label: 'F2 加载阶段出现' }).catch(() => '');
      await waitUntil(async () => {
        const m = await h.cdp.eval(lastAssistantExpr());
        return m && !m.streaming && m.error;
      }, 12000, 80, 'FailStatusModel 出现错误终态');
      const snap = await h.cdp.eval(lastAssistantExpr());
      const toast = await h.toast();
      h.obs.f2 = { stage, snap, toast, loads: h.loads('FailStatusModel').length, chats: h.chats('FailStatusModel').length };
      await h.cdp.shot(path.join(SHOTS, '02-F2-load-status-failed-error.png'));
      assert(stage && /正在加载模型/.test(stage) && stage.includes('45–150 秒'), `加载阶段应显示「正在加载模型…」与 45–150 秒估计: ${JSON.stringify(stage)}`);
      assert.equal(snap.error, '模型加载失败：请到「模型」工作区查看日志，或点下方「诊断模型为什么报错」', `错误文案不符: ${JSON.stringify(snap.error)}`);
      assert.equal(snap.diag, '诊断模型为什么报错', `诊断按钮缺失/文案不符: ${JSON.stringify(snap.diag)}`);
      assert.equal(snap.diagModel, 'FailStatusModel', '诊断按钮应绑定当前模型 id');
      assert(!snap.text && !snap.stopped && !snap.waitVisible && !snap.streaming, `失败气泡不应有正文/停止标记/残留阶段: ${JSON.stringify(snap)}`);
      assert.equal(h.loads('FailStatusModel').length, 1, `POST /models/load 应恰好 1 次，实际 ${h.loads('FailStatusModel').length}`);
      assert.equal(h.chats('FailStatusModel').length, 0, `加载失败后不得发出对话请求，实际 ${h.chats('FailStatusModel').length}`);
      assert.equal(h.warms('FailStatusModel').length, 0, '加载失败后不得预热');
      assert.equal(toast.text, '生成失败：模型加载失败：请到「模型」工作区查看日志，或点下方「诊断模型为什么报错」', `错误 toast 文案不符: ${JSON.stringify(toast.text)}`);
      return `加载阶段=${JSON.stringify(stage)}；error=「${snap.error}」；诊断按钮=「${snap.diag}」；toast=「${toast.text}」；loads=1、chats=0`;
    });

    // ============================================================
    // F3 加载等待超时（4 分钟，加速 performance.now 时钟）
    // ============================================================
    await h.check('F3 /v1/models 长期 loading：加速时钟触发 240000ms 超时 → 气泡显示「模型加载等待超时（超过 4 分钟）：…」+ 诊断按钮，未发出对话请求', async () => {
      await h.clearToast();
      await newChatWithModel(h, 'TimeoutModel', '加载超时的场景');
      const polls0 = h.mockState.modelPolls.length;
      // 仅加速页面 performance.now（+30000ms/300ms），setTimeout 与真实网络仍是真实时间
      const patch = await h.cdp.eval(`(() => {
        window.__origPerfNow = performance.now.bind(performance);
        window.__perfBias = 0;
        window.__perfProxy = function () { return window.__origPerfNow() + window.__perfBias; };
        try { performance.now = window.__perfProxy; } catch (e) { Object.defineProperty(performance, 'now', { value: window.__perfProxy, configurable: true }); }
        window.__perfTimer = setInterval(() => { window.__perfBias += 30000; }, 300);
        return { overridden: performance.now === window.__perfProxy, now: performance.now() };
      })()`);
      assert(patch && patch.overridden === true, `无法覆盖 performance.now: ${JSON.stringify(patch)}`);
      const tSend = Date.now();
      await h.click('#btnSend');
      let errAtBias = 0;
      let realElapsed = 0;
      try {
        await waitUntil(async () => {
          const m = await h.cdp.eval(lastAssistantExpr());
          if (m && !m.streaming && m.error) return true;
          return false;
        }, 20000, 80, 'TimeoutModel 超时错误终态');
        realElapsed = Date.now() - tSend;
        errAtBias = await h.cdp.eval('window.__perfBias || 0');
      } finally {
        await h.cdp.eval(`(() => { try { clearInterval(window.__perfTimer); } catch (e) {} window.__perfBias = 0; if (window.__origPerfNow) { try { performance.now = window.__origPerfNow; } catch (e) { try { delete performance.now; } catch (e2) {} } } delete window.__perfTimer; delete window.__perfProxy; delete window.__origPerfNow; return true; })()`);
      }
      const snap = await h.cdp.eval(lastAssistantExpr());
      const toast = await h.toast();
      h.obs.f3 = { realElapsed, errAtBias, snap, toast, pollsDuring: h.mockState.modelPolls.length - polls0, loads: h.loads('TimeoutModel').length, chats: h.chats('TimeoutModel').length, mockStatus: h.mockState.models.TimeoutModel };
      await h.cdp.shot(path.join(SHOTS, '03-F3-load-timeout-error.png'));
      assert.equal(snap.error, '模型加载等待超时（超过 4 分钟）：请到「模型」工作区查看运行日志，或关闭后台大内存程序后重试', `超时文案不符: ${JSON.stringify(snap.error)}`);
      assert.equal(snap.diag, '诊断模型为什么报错', `诊断按钮缺失/文案不符: ${JSON.stringify(snap.diag)}`);
      assert.equal(snap.diagModel, 'TimeoutModel', '诊断按钮应绑定当前模型 id');
      assert(!snap.text && !snap.stopped && !snap.waitVisible && !snap.streaming, `超时气泡不应有正文/停止标记/残留阶段: ${JSON.stringify(snap)}`);
      assert.equal(h.mockState.models.TimeoutModel, 'loading', 'Mock 侧应仍为 loading（确为超时分支而非状态 failed）');
      assert(realElapsed < 15000, `真实耗时 ${realElapsed}ms 应远小于 4 分钟（加速时钟生效）`);
      assert(errAtBias >= 240000, `超时触发时累计加速偏差应 ≥ 240000ms，实际 ${errAtBias}`);
      assert.equal(h.loads('TimeoutModel').length, 1, `POST /models/load 应恰好 1 次，实际 ${h.loads('TimeoutModel').length}`);
      assert.equal(h.chats('TimeoutModel').length, 0, `加载超时后不得发出对话请求，实际 ${h.chats('TimeoutModel').length}`);
      assert.equal(h.warms('TimeoutModel').length, 0, '加载超时后不得预热');
      assert.equal(toast.text, '生成失败：模型加载等待超时（超过 4 分钟）：请到「模型」工作区查看运行日志，或关闭后台大内存程序后重试', `错误 toast 文案不符: ${JSON.stringify(toast.text)}`);
      return `真实耗时=${realElapsed}ms（页面时钟+${errAtBias}ms 触发 240000ms 阈值）；error=「${snap.error}」；诊断按钮=「${snap.diag}」；loads=1、chats=0、warms=0`;
    });

    // ============================================================
    // F4 加载等待期间点停止
    // ============================================================
    await h.check('F4 加载等待期间点停止：气泡显示「已停止生成」、无错误、未发出对话请求、无残留等待阶段；Mock 随后完成加载也不自动补发', async () => {
      await h.clearToast();
      await newChatWithModel(h, 'StopLoadModel', '加载中点击停止的场景');
      await h.click('#btnSend');
      const stage = await h.cdp.waitFor(waitStageExpr, { timeout: 4000, interval: 40, label: 'F4 加载阶段出现' });
      const btnState = await h.cdp.eval(`(() => { const b = document.getElementById('btnSend'); return { isStop: b.classList.contains('is-stop'), aria: b.getAttribute('aria-label') }; })()`);
      await h.cdp.shot(path.join(SHOTS, '04-F4-loading-stage-before-stop.png'));
      const loadsAtStop = h.loads('StopLoadModel').length;
      await h.click('#btnSend'); // 生成中该按钮即「停止」
      await waitUntil(async () => {
        const m = await h.cdp.eval(lastAssistantExpr());
        return m && !m.streaming;
      }, 5000, 60, 'F4 停止后气泡结束');
      const snap = await h.cdp.eval(lastAssistantExpr());
      const toast = await h.toast();
      h.obs.f4 = { stage, btnState, snap, toast, loadsAtStop };
      await h.cdp.shot(path.join(SHOTS, '05-F4-stopped-during-load.png'));
      assert(/正在加载模型/.test(stage) && /已等待\s*\d+s/.test(stage) && stage.includes('45–150 秒'), `加载阶段应含「正在加载模型」「已等待 Ns」「45–150 秒」: ${JSON.stringify(stage)}`);
      assert(btnState.isStop && btnState.aria === '停止生成', `加载等待期间发送按钮应为停止态: ${JSON.stringify(btnState)}`);
      assert.equal(loadsAtStop, 1, '停止前 POST /models/load 应已发出 1 次');
      assert(snap.stopped === true && snap.stoppedText === '已停止生成', `应显示「已停止生成」: ${JSON.stringify(snap.stoppedText)}`);
      assert(!snap.error, `停止不应显示错误: ${JSON.stringify(snap.error)}`);
      assert(!snap.text, `停止后不应有正文: ${JSON.stringify(snap.text)}`);
      assert(!snap.waitVisible && !snap.streaming, '不应残留等待阶段/生成态');
      assert.equal(snap.diagCount, 0, '停止场景不应出现诊断按钮');
      assert(!/生成失败/.test(toast.text), `停止不应出现生成失败 toast: ${JSON.stringify(toast.text)}`);
      assert.equal(h.chats('StopLoadModel').length, 0, `停止后不得发出对话请求，实际 ${h.chats('StopLoadModel').length}`);
      // 等 Mock 侧加载完成（6s），确认不会自动补发请求
      await waitUntil(() => h.mockState.models.StopLoadModel === 'loaded', 9000, 80, 'Mock 侧 StopLoadModel 加载完成（请求后 6s）');
      await sleep(900);
      const after = await h.cdp.eval(lastAssistantExpr());
      assert.equal(h.chats('StopLoadModel').length, 0, '加载完成后也不应自动补发对话请求');
      assert.equal(after.stopped && !!after.stoppedText && !after.error, true, `气泡应保持已停止终态: ${JSON.stringify(after)}`);
      return `阶段文案=「${stage.slice(0, 46)}…」；按钮=${btnState.aria}；停止后 stopped=true、error 空、chats=0；Mock 6s 加载完成后仍 chats=0`;
    });

    // ============================================================
    // F5 加载等待期间单流拦截：Enter 被忽略、新对话被拦截、POST /models/load 仅 1 次；加载完成后正常回复
    // ============================================================
    await h.check('F5 加载等待期间再次发送/点「新对话」被全局单流拦截：无第二条消息、POST /models/load 仍为 1 次、会话不被切走；加载完成后正常回复', async () => {
      await h.clearToast();
      await newChatWithModel(h, 'GuardModel', '加载中单流拦截的场景');
      await h.click('#btnSend');
      await h.cdp.waitFor(waitStageExpr, { timeout: 4000, interval: 40, label: 'F5 加载阶段出现' });
      const before = await h.cdp.eval(`(() => ({ msgs: document.querySelectorAll('#msgStream .msg').length, convs: document.querySelectorAll('#convList .conv-item').length, activeConv: document.querySelector('#convList .conv-item.is-active')?.textContent?.trim() || '', input: document.getElementById('input').value, streaming: !!document.querySelector('.msg-assistant.is-streaming') }))()`);
      // ① 输入文字后按 Enter：stream 为真时 keydown 处理器直接 return，不发请求、不追加消息
      await h.setInput('#input', '加载中被拦截的第二条');
      await h.cdp.eval(`(() => { const el = document.getElementById('input'); el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true })); return true; })()`);
      await sleep(450);
      const afterEnter = await h.cdp.eval(`(() => ({ msgs: document.querySelectorAll('#msgStream .msg').length, input: document.getElementById('input').value, streaming: !!document.querySelector('.msg-assistant.is-streaming') }))()`);
      // ② 点「新对话」：被 startNewChat 的单流守卫拦下并 toast
      await h.click('#btnNewChat');
      const guardToast = await h.cdp.waitFor(`(() => { const t = document.getElementById('toast'); const s = (t && t.textContent) || ''; return (t && t.classList.contains('is-show') && s.includes('正在生成回复，请先停止生成')) ? s : ''; })()`, { timeout: 3000, interval: 40, label: '新对话单流拦截 toast' });
      await sleep(250);
      const afterNew = await h.cdp.eval(`(() => ({ msgs: document.querySelectorAll('#msgStream .msg').length, convs: document.querySelectorAll('#convList .conv-item').length, activeConv: document.querySelector('#convList .conv-item.is-active')?.textContent?.trim() || '', streaming: !!document.querySelector('.msg-assistant.is-streaming') }))()`);
      const loadsDuring = h.loads('GuardModel').length;
      const chatsDuring = h.chats('GuardModel').length;
      await h.cdp.shot(path.join(SHOTS, '06-F5-single-flow-guard.png'));
      assert.equal(before.msgs, 2, `加载中应有 用户+助手 两条消息气泡，实际 ${before.msgs}`);
      assert.equal(afterEnter.msgs, before.msgs, 'Enter 不应追加新消息');
      assert.equal(afterEnter.input, '加载中被拦截的第二条', 'Enter 被忽略后输入框文本应保留');
      assert.equal(afterEnter.streaming, true, 'Enter 被忽略后仍应处于加载等待态');
      assert.equal(afterNew.msgs, before.msgs, '点新对话被拦截后消息不变');
      assert.equal(afterNew.convs, before.convs, '点新对话被拦截后会话列表不变');
      assert.equal(afterNew.activeConv, before.activeConv, '点新对话被拦截后当前会话不变');
      assert.equal(afterNew.streaming, true, '点新对话被拦截后仍在加载等待');
      assert.equal(loadsDuring, 1, `加载等待期间 POST /models/load 应仍为 1 次，实际 ${loadsDuring}`);
      assert.equal(chatsDuring, 0, `加载完成前不应发出对话请求，实际 ${chatsDuring}`);
      // 等待加载完成 → 预热 → 正常回复
      await waitUntil(async () => {
        const m = await h.cdp.eval(lastAssistantExpr());
        return m && !m.streaming && m.text.includes('Mock v3.6.3 回答');
      }, 15000, 100, 'GuardModel 加载完成后正常回复');
      const snap = await h.cdp.eval(lastAssistantExpr());
      const toast = await h.toast();
      h.obs.f5 = { before, afterEnter, afterNew, guardToast, loadsDuring, chatsDuring, snap, toast, totalLoads: h.loads('GuardModel').length, totalChats: h.chats('GuardModel').length, totalWarms: h.warms('GuardModel').length };
      await h.cdp.shot(path.join(SHOTS, '07-F5-reply-after-guard.png'));
      assert(snap.text.includes('Mock v3.6.3 回答') && !snap.error && !snap.stopped, `加载完成后应正常回复: ${JSON.stringify(snap)}`);
      assert(!snap.waitVisible, '完成后不应残留等待阶段');
      assert.equal(h.loads('GuardModel').length, 1, `整个流程 POST /models/load 应恰好 1 次，实际 ${h.loads('GuardModel').length}`);
      assert.equal(h.chats('GuardModel').length, 1, `整个流程对话请求应恰好 1 次，实际 ${h.chats('GuardModel').length}`);
      assert.equal(h.warms('GuardModel').length, 1, '加载完成后应预热 1 次');
      assert(!/生成失败/.test(toast.text), `正常完成后不应有失败 toast: ${JSON.stringify(toast.text)}`);
      return `加载中 Enter：消息数 ${before.msgs}→${afterEnter.msgs}（输入保留）；新对话被拦 toast=「${guardToast}」，会话/消息不变；loads=1、chats 加载中=0→完成后 1、warms=1；回复=「${snap.text.slice(0, 26)}…」`;
    });

    await h.check('F-Z 无页面异常与未捕获错误', async () => {
      assert.equal(h.cdp.exceptions.length, 0, `页面异常: ${h.cdp.exceptions.join(' | ')}`);
      assert.equal(h.cdp.consoleErrors.length, 0, `控制台错误: ${h.cdp.consoleErrors.join(' | ')}`);
      return 'exceptions=0, consoleErrors=0';
    });

    const passed = h.results.filter((r) => r.status === 'passed').length;
    const failed = h.results.filter((r) => r.status === 'failed').length;
    h.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(QAROOT, 'results.json'), JSON.stringify({
      suite: 'test-e2e-v363-load-failure.js',
      version: '3.6.3',
      startedAt: h.startedAt,
      finishedAt: h.finishedAt,
      electron: process.versions.electron || null,
      node: process.version,
      llamaPort: h.llamaPort,
      passed,
      failed,
      results: h.results,
      observations: h.obs
    }, null, 2));
    console.log(`\nv3.6.3 load-failure E2E: ${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
  } catch (e) {
    console.error('v3.6.3 load-failure E2E 运行失败:', e);
    try {
      fs.writeFileSync(path.join(QAROOT, 'results.json'), JSON.stringify({ suite: 'test-e2e-v363-load-failure.js', version: '3.6.3', startedAt: h.startedAt, finishedAt: new Date().toISOString(), fatal: String(e && e.stack || e), results: h.results, observations: h.obs }, null, 2));
    } catch {}
    process.exitCode = 1;
  } finally {
    if (server) {
      try { server.close(); } catch {}
      try { if (server.closeAllConnections) server.closeAllConnections(); } catch {}
    }
    await h.cleanup();
    setTimeout(() => process.exit(process.exitCode || 0), 500).unref();
  }
}

run().catch((e) => { console.error('v3.6.3 load-failure E2E 运行失败:', e); process.exitCode = 1; });