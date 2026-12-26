'use strict';
/**
 * v3.6.2 TC-LOAD-007 改口径复测（跨入口共享在途预热）+ 加载/预热边界回归 Mock E2E
 * 说明：复制自 test-e2e-v36-load-ext.js，仅改输出目录（qa-results/v3.6.2/tc-load-007-share），不改任何断言
 * 隔离：临时 userData + 随机端口 Mock 服务，不触碰真实 settings / 9931 服务 / 真实模型目录。
 * 运行：node scripts/test-e2e-v36-load-ext.js
 * 输出：qa-results/v3.6.0/e2e-load-ext/results.json + shots/*.png
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const QAROOT = path.resolve(ROOT, '..', 'qa-results', 'v3.6.2', 'tc-load-007-share');
const SHOTS = path.join(QAROOT, 'shots');
const ELECTRON_BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const QWEN4_TEMPLATE = `{%- set reasoning_effort = reasoning_effort | default(none) -%}
{%- if reasoning_effort is none -%}{%- set reasoning_effort = 'high' -%}{%- endif -%}
{{ reasoning_effort }}`;

const MODEL_NAMES = [
  'ErrWarmModel',   // 预热返回 HTTP 500
  'HangWarmModel',  // 预热挂起 42s（v3.6.3 起客户端 30s 超时）
  'OtherModel',     // 对照组：正常预热
  'LoadStopModel',  // 加载阶段被停止
  'WarmStopModel',  // 预热阶段被停止
  'ConcModel',      // 并发探针
  'ShareModel',     // 后台预热 × 聊天共享 in-flight
  'WsModel',        // 模型工作区显式加载/卸载/重载
  'ThLow',          // 阈值下界（加载 <1000ms、预热 <500ms）
  'ThHigh'          // 阈值上界（加载 ≈1.4s、预热 ≈0.6s）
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
        architecture: { input_modalities: ['text', 'image'] },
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
          if (state.models[id] === 'loaded') return sendJson(200, { success: true, already: true });
          state.models[id] = 'loading';
          const delay = cfg.loadDelayMs != null ? cfg.loadDelayMs : state.loadDelayMs;
          setTimeout(() => {
            if (state.models[id] !== 'loading') return;
            state.models[id] = 'loaded';
            state.loadedAt[id] = Date.now();
          }, delay).unref();
          return sendJson(200, { success: true });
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
          const rec = { model, at: Date.now(), kind: cfg.warm || 'ok', body, clientAborted: false, closedAt: 0, respondedAt: 0 };
          state.warmRequests.push(rec);
          res.on('close', () => {
            if (!res.writableEnded) { rec.clientAborted = true; rec.closedAt = Date.now(); }
          });
          if (rec.kind === 'http500') {
            setTimeout(() => {
              rec.respondedAt = Date.now();
              sendJson(500, { error: { message: 'mock warmup failure 500', type: 'server_error' } });
            }, cfg.warmDelayMs || 0).unref();
            return;
          }
          if (rec.kind === 'hang') {
            const hangMs = cfg.warmHangMs || 25000;
            setTimeout(() => {
              rec.respondedAt = Date.now();
              sendJson(200, { id: 'chatcmpl-warmup', object: 'chat.completion', model, choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'length' }], timings: { prompt_n: 220, predicted_n: 1, predicted_per_second: 0 } });
            }, hangMs).unref();
            return;
          }
          setTimeout(() => {
            rec.respondedAt = Date.now();
            sendJson(200, { id: 'chatcmpl-warmup', object: 'chat.completion', model, choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'length' }], timings: { prompt_n: 220, predicted_n: 1, predicted_per_second: 0 } });
          }, cfg.warmDelayMs != null ? cfg.warmDelayMs : state.warmBaseDelayMs).unref();
          return;
        }
        state.requests.push({ id: model, at: Date.now(), body });
        const lastUser = [...(body.messages || [])].reverse().find((m) => m && m.role === 'user');
        const lastText = lastUser ? (typeof lastUser.content === 'string' ? lastUser.content : JSON.stringify(lastUser.content)) : '';
        const text = `Mock v3.6 扩展回答：${lastText.slice(0, 12)}`;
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
          const payload = { id: 'chatcmpl-v36-ext', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: model || 'Mock', choices: [{ index: 0, delta: c.delta || {}, finish_reason: c.finishReason || null }] };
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
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v36-loadext-'));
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
      models: {
        ErrWarmModel: 'loaded', HangWarmModel: 'loaded', OtherModel: 'loaded',
        LoadStopModel: 'unloaded', WarmStopModel: 'loaded', ConcModel: 'loaded', ShareModel: 'unloaded',
        WsModel: 'unloaded', ThLow: 'unloaded', ThHigh: 'unloaded'
      },
      cfg: {
        ErrWarmModel: { warm: 'http500', warmDelayMs: 260 },
        HangWarmModel: { warm: 'hang', warmHangMs: 42000 },
        WarmStopModel: { warmDelayMs: 4000 },
        ConcModel: { warmDelayMs: 2500 },
        ShareModel: { loadDelayMs: 600, warmDelayMs: 3500 },
        WsModel: { loadDelayMs: 900, warmDelayMs: 3000 },
        LoadStopModel: { loadDelayMs: 5000, warmDelayMs: 620 },
        ThLow: { loadDelayMs: 300, warmDelayMs: 380 },
        ThHigh: { loadDelayMs: 900, warmDelayMs: 560 }
      },
      loadedAt: {},
      unloadedAt: {},
      loadDelayMs: 1100,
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
  unloads(model) { return this.mockState.unloadRequests.filter((r) => r.id === model); }
  async check(name, fn) {
    const t0 = Date.now();
    try { const v = await this.cdp.eval('document.visibilityState'); console.log(`  [${new Date().toISOString().slice(11, 19)} vis=${v}] ${name.slice(0, 24)}`); } catch {}
    try {
      const detail = await fn();
      this.results.push({ name, status: 'passed', durationMs: Date.now() - t0, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
      console.log(`  ok  ${name}${detail ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`);
    } catch (e) {
      let diag = '';
      try {
        diag = await this.cdp.eval(`JSON.stringify({hidden:document.hidden,vis:document.visibilityState,streaming:!!document.querySelector('.msg-assistant.is-streaming'),wait:(document.querySelector('.msg-assistant.is-streaming .msg-stream-wait')?.innerText||'').slice(0,80),msgs:document.querySelectorAll('.msg-assistant').length,toast:(document.getElementById('toast')?.textContent||'').trim()})`);
        const n = this.results.filter((r) => r.status === 'failed').length + 1;
        await this.cdp.shot(path.join(SHOTS, `fail-${n}.png`));
      } catch (e2) { diag = 'diag-error:' + (e2 && e2.message); }
      this.results.push({ name, status: 'failed', durationMs: Date.now() - t0, detail: (e.message || String(e)) + ' | diag=' + diag });
      console.error(`  FAIL ${name}\n       ${e.message || e}\n       diag=${diag}`);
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
    // v3.6.2 诊断：窗口被其他窗口完全遮挡时 Chromium 会把页面标为 hidden，900ms 阶段刷新定时器会跳过 DOM 更新（测试环境伪影）
    this.vis = { before: await this.cdp.eval('JSON.stringify({h:document.hidden,v:document.visibilityState})') };
    try { await this.cdp.send('Page.bringToFront'); } catch {}
    await sleep(200);
    this.vis.after = await this.cdp.eval('JSON.stringify({h:document.hidden,v:document.visibilityState})');
    console.log('  可见性诊断 bringToFront 前/后:', this.vis.before, '->', this.vis.after);
    await this.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await this.cdp.waitFor('!!window.launcher && !!document.getElementById("navChat")', { timeout: 20000, label: '启动台首屏就绪' });
    await sleep(500);
    await this.cdp.eval(`(() => { const b = document.getElementById('btnUpdateLater'); if (b) b.click(); return true; })()`);
    await this.pinTopmost();
    this.vis = this.vis || {};
    this.vis.afterPin = await this.cdp.eval('JSON.stringify({h:document.hidden,v:document.visibilityState})');
    console.log('  置顶后可见性:', this.vis.afterPin);
  }
  // v3.6.2 测试夹具：窗口被其他窗口完全遮挡时 Chromium 会把页面置为 hidden 并节流定时器，
  // 导致「加载→预热」阶段提示的 900ms 刷新被跳过（测试环境伪影）。把被测窗口钉为置顶，保证全程可见。
  async pinTopmost() {
    const ps = `
Add-Type -Namespace W -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f); [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);'
$p = Get-Process -Id ${this.proc.pid}
$h = $p.MainWindowHandle
if ($h -ne 0) { [W.U]::ShowWindow($h, 9) | Out-Null; [W.U]::SetWindowPos($h, [IntPtr](-1), 0, 0, 0, 0, 0x0003) | Out-Null; [W.U]::SetForegroundWindow($h) | Out-Null; Write-Output ("pinned hwnd=" + $h) } else { Write-Output 'no-window' }
`;
    try {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 12000 });
      this.vis = this.vis || {};
      this.vis.pin = String(out || '').trim();
      console.log('  pinTopmost:', this.vis.pin);
    } catch (e) { console.log('  pinTopmost 失败:', e.message); }
    await sleep(300);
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

function parsePerf(perf) {
  const num = (re) => { const m = String(perf || '').match(re); return m ? Number(m[1]) : null; };
  return {
    load: num(/加载\s*([\d.]+)s/),
    warm: num(/预热\s*([\d.]+)s/),
    first: num(/首字\s*([\d.]+)s/),
    contentTps: num(/正文\s*([\d.]+)\s*tok\/s/),
    hasLoad: /加载\s*[\d.]+s/.test(perf || ''),
    hasWarm: /预热\s*[\d.]+s/.test(perf || '')
  };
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
    return {
      count: all.length,
      text: (m.querySelector('.msg-content')?.innerText || '').trim(),
      perf: (m.querySelector('.msg-perf')?.textContent || '').trim(),
      wait: (m.querySelector('.msg-stream-wait')?.innerText || '').trim(),
      stopped: !!m.querySelector('.msg-stopped'),
      stoppedText: (m.querySelector('.msg-stopped')?.textContent || '').trim(),
      error: (m.querySelector('.msg-error')?.textContent || '').trim(),
      streaming: m.classList.contains('is-streaming'),
      model: (m.querySelector('.m-model')?.textContent || '').trim()
    };
  })()`;
}

const isStreamingExpr = `!!document.querySelector('.msg-assistant.is-streaming')`;

async function newChatWithModel(h, modelId, text) {
  await pickModel(h, modelId);
  await pressEsc(h);
  await h.click('#btnNewChat');
  await sleep(260);
  await h.setInput('#input', text);
}

async function waitReplyDone(h, modelId, beforeChatCount, timeout = 12000) {
  await waitUntil(async () => h.chats(modelId).length > beforeChatCount && !(await h.cdp.eval(isStreamingExpr)), timeout, 80, `${modelId} 真实请求发出且回复结束`);
  await sleep(260);
  return h.cdp.eval(lastAssistantExpr());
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
    // TC-LOAD-005 预热失败/30s 超时降级（v3.6.3：客户端预热超时上限由 20s 调为 30s，见 Q-LOAD-004）
    // ============================================================
    await h.check('L005-A1 场景A（预热 HTTP 500）：预热阶段出现→仍发出真实对话并得到回复、无错误无卡死', async () => {
      await newChatWithModel(h, 'ErrWarmModel', '预热返回 500 也要正常回答');
      const beforeChat = h.chats('ErrWarmModel').length;
      const beforeWarm = h.warms('ErrWarmModel').length;
      await h.click('#btnSend');
      const warmStage = await h.cdp.waitFor(`(() => { const t = document.querySelector('.msg-assistant.is-streaming .stream-wait-hint'); return t && t.textContent.includes('正在预热模型') ? t.textContent : ''; })()`, { timeout: 4000, interval: 40, label: '500 场景预热阶段' }).catch(() => '');
      const m = await waitReplyDone(h, 'ErrWarmModel', beforeChat);
      h.obs.l005a = { warmStage, warm: h.warms('ErrWarmModel')[beforeWarm], chatAt: h.chats('ErrWarmModel')[beforeChat].at, perf: m.perf };
      const w = h.warms('ErrWarmModel')[beforeWarm];
      assert(w && w.kind === 'http500', '应发出 1 次带 X-Launcher-Warmup 的预热请求');
      assert.equal(h.warms('ErrWarmModel').length, beforeWarm + 1, '应只预热 1 次');
      assert(h.chats('ErrWarmModel').length === beforeChat + 1, '预热 500 后应继续发出真实对话请求');
      assert(h.chats('ErrWarmModel')[beforeChat].at >= w.at, '真实对话请求应在预热失败之后发出');
      assert(m.text.includes('Mock v3.6 扩展回答'), `应显示真实回复: ${JSON.stringify(m.text)}`);
      assert(!m.error, `不应显示错误: ${m.error}`);
      assert(!m.wait && !m.streaming, `气泡不应停留在等待阶段: ${JSON.stringify(m.wait)}`);
      assert(!m.stopped, '不应被标记为已停止');
      await h.cdp.shot(path.join(SHOTS, '01-load005a-http500-reply.png'));
      return `预热阶段=${warmStage ? '可见' : '未捕获(耗时<轮询间隔)'}；预热500后真实请求发出并正常回复；perf=${m.perf}`;
    });

    await h.check('L005-A2 场景A续：warmedModels 记录该模型（同会话再发不重复预热）；另一模型首轮仍预热 1 次', async () => {
      const warmA = h.warms('ErrWarmModel').length;
      const chatA = h.chats('ErrWarmModel').length;
      await h.setInput('#input', '预热失败后再问一次');
      await h.click('#btnSend');
      const m2 = await waitReplyDone(h, 'ErrWarmModel', chatA, 8000);
      assert.equal(h.warms('ErrWarmModel').length, warmA, '同一模型第二次发送不应再预热');
      assert(m2.text.includes('Mock v3.6 扩展回答') && !m2.error, `第二条消息应正常回复: ${JSON.stringify(m2)}`);
      await newChatWithModel(h, 'OtherModel', '切换另一个模型首轮');
      const beforeChatB = h.chats('OtherModel').length;
      const beforeWarmB = h.warms('OtherModel').length;
      await h.click('#btnSend');
      const m3 = await waitReplyDone(h, 'OtherModel', beforeChatB, 8000);
      const w3 = h.warms('OtherModel').length - beforeWarmB;
      h.obs.l005a.other = { warm: w3, perf: m3.perf };
      assert.equal(w3, 1, `另一模型首轮应预热 1 次，实际 ${w3}`);
      assert(m3.text.includes('Mock v3.6 扩展回答') && !m3.error, '另一模型应正常回复');
      return `ErrWarmModel 第二轮预热 +0；OtherModel 首轮预热 ${w3} 次，perf=${m3.perf}`;
    });

    await h.check('L005-B1 场景B（预热挂起 42s，客户端 30s 超时）：阶段可见→约 30s 松开→真实对话与回复正常', async () => {
      await newChatWithModel(h, 'HangWarmModel', '预热挂起超过 30 秒也要能回答');
      const beforeChat = h.chats('HangWarmModel').length;
      const beforeWarm = h.warms('HangWarmModel').length;
      const tSend = Date.now();
      await h.click('#btnSend');
      const stage = await h.cdp.waitFor(`(() => { const t = document.querySelector('.msg-assistant.is-streaming .stream-wait-hint'); return t && t.textContent.includes('正在预热模型') ? t.textContent : ''; })()`, { timeout: 4000, interval: 50, label: '挂起场景预热阶段出现' });
      await waitUntil(() => h.warms('HangWarmModel').length > beforeWarm, 2000, 40, '挂起的预热请求到达 Mock');
      await sleep(1700);
      const detail = await h.cdp.eval(`document.querySelector('.msg-assistant.is-streaming .stream-load-hint')?.textContent || ''`);
      await h.cdp.shot(path.join(SHOTS, '02-load005b-hang-warmup-stage.png'));
      await waitUntil(() => h.chats('HangWarmModel').length > beforeChat, 36000, 100, '30s 超时后真实对话请求发出');
      const w = h.warms('HangWarmModel')[beforeWarm];
      const tChat = h.chats('HangWarmModel')[beforeChat].at - w.at;
      await waitUntil(async () => !(await h.cdp.eval(isStreamingExpr)), 8000, 80, '挂起场景回复结束');
      await sleep(260);
      const m = await h.cdp.eval(lastAssistantExpr());
      h.obs.l005b = { stage, detail, clientAborted: w.clientAborted, abortedAfterMs: w.clientAborted ? w.closedAt - w.at : null, chatAfterWarmMs: tChat, perf: m.perf, modelAfter: m.model };
      await h.cdp.shot(path.join(SHOTS, '03-load005b-hang-reply.png'));
      assert(stage.includes('正在预热模型'), `应显示预热阶段: ${stage}`);
      assert(detail.includes('已等待') && /约 3–20 秒/.test(detail), `预热阶段说明应含已等待秒数与 3–20 秒估计: ${detail}`);
      assert(w && w.kind === 'hang', '应发出 1 次挂起预热请求');
      assert.equal(h.warms('HangWarmModel').length, beforeWarm + 1, '应只尝试预热 1 次');
      assert(w.clientAborted, '客户端应在 30s 超时后主动断开挂起的预热连接');
      assert(w.closedAt - w.at >= 29000 && w.closedAt - w.at <= 31500, `预热连接应在约 30s 断开，实际 ${w.closedAt - w.at}ms`);
      assert(tChat >= 29000 && tChat <= 33000, `真实对话请求应在约 30s 后发出，实际 ${tChat}ms`);
      assert(m.text.includes('Mock v3.6 扩展回答'), `应显示真实回复: ${JSON.stringify(m.text)}`);
      assert(!m.error, `不应显示错误: ${m.error}`);
      assert(!m.wait && !m.streaming, '气泡不应停留在等待阶段');
      assert(!m.stopped, '不应被标记为已停止');
      return `预热阶段可见(已等待 ${detail.match(/已等待 \d+s/)?.[0] || '?'})；预热连接 ${w.closedAt - w.at}ms 断开；真实请求于预热发出后 ${tChat}ms 发出；恢复回复；perf=${m.perf}`;
    });

    // 注：本检查按 TC-LOAD-005 预期「性能元信息不出现虚假『预热 30s』」保持严格断言。
    // 挂起预热在 30s 被客户端超时断开后不得写成真实预热耗时（warmMs=0 不计显示）；
    // 若该断言失败，属于产品行为与用例预期的差异（缺陷候选），不得通过放宽断言掩盖。
    await h.check('L005-B2 场景B预期核对：性能元信息不应出现「预热 30s」；warmedModels 记录该模型（再发不重复预热）', async () => {
      const m = await h.cdp.eval(lastAssistantExpr());
      const p = parsePerf(m.perf);
      const warmBefore2 = h.warms('HangWarmModel').length;
      const chatBefore2 = h.chats('HangWarmModel').length;
      await h.setInput('#input', '超时降级后再问一次');
      await h.click('#btnSend');
      const m2 = await waitReplyDone(h, 'HangWarmModel', chatBefore2, 8000);
      h.obs.l005b.second = { warmDelta: h.warms('HangWarmModel').length - warmBefore2, perf: m2.perf };
      assert(m2.text.includes('Mock v3.6 扩展回答') && !m2.error, `第二条消息应正常回复: ${JSON.stringify(m2)}`);
      assert.equal(h.warms('HangWarmModel').length, warmBefore2, '超时后 warmedModels 应已记录该模型，第二条消息不再预热');
      assert(!p.hasWarm, `用例预期：性能元信息不出现虚假「预热 30s」，实际 perf=「${m.perf}」（warmMs=${p.warm}s）`);
      return `pref 含预热=${p.hasWarm}（warm=${p.warm}s）；第二轮预热 +0`;
    });

    // ============================================================
    // TC-LOAD-009 性能元信息阈值与口径
    // ============================================================
    await h.check('L009-1 阈值下界夹逼（Mock 加载延迟 300ms → 首个 700ms 轮询命中；预热 380ms）：不显示「加载」「预热」', async () => {
      await newChatWithModel(h, 'ThLow', '阈值下界测试');
      const beforeChat = h.chats('ThLow').length;
      const beforeWarm = h.warms('ThLow').length;
      await h.click('#btnSend');
      const m = await waitReplyDone(h, 'ThLow', beforeChat, 10000);
      const p = parsePerf(m.perf);
      h.obs.l009low = { perf: m.perf, load: p.load, warm: p.warm, first: p.first, contentTps: p.contentTps, loadAt: h.loads('ThLow')[0]?.at, loadedAt: h.mockState.loadedAt.ThLow, warmAt: h.warms('ThLow')[beforeWarm]?.at, warmRespondedAt: h.warms('ThLow')[beforeWarm]?.respondedAt };
      await h.cdp.shot(path.join(SHOTS, '10-load009-thlow-reply.png'));
      assert.equal(h.warms('ThLow').length, beforeWarm + 1, '应预热 1 次');
      assert(m.text.includes('Mock v3.6 扩展回答') && !m.error, `应正常回复: ${JSON.stringify(m)}`);
      assert(!p.hasLoad, `loadMs<1000 不应显示「加载 Xs」: ${m.perf}`);
      assert(!p.hasWarm, `warmMs<500 不应显示「预热 Xs」: ${m.perf}`);
      assert(p.first != null && p.first < 0.5, `首字应只统计真实回复: ${p.first}`);
      assert(p.contentTps != null, `应显示正文 tok/s: ${m.perf}`);
      return `perf=「${m.perf}」`;
    });

    await h.check('L009-2 阈值上界夹逼（Mock 加载延迟 900ms → 第三个 700ms 轮询命中 ≈1.4s；预热 560ms → ≈0.6s）：显示「加载 1.4s」「预热 0.6s」', async () => {
      await newChatWithModel(h, 'ThHigh', '阈值上界测试');
      const beforeChat = h.chats('ThHigh').length;
      const beforeWarm = h.warms('ThHigh').length;
      await h.click('#btnSend');
      const m = await waitReplyDone(h, 'ThHigh', beforeChat, 12000);
      const p = parsePerf(m.perf);
      h.obs.l009high = { perf: m.perf, load: p.load, warm: p.warm, first: p.first, contentTps: p.contentTps, loadAt: h.loads('ThHigh')[0]?.at, loadedAt: h.mockState.loadedAt.ThHigh, warmAt: h.warms('ThHigh')[beforeWarm]?.at, warmRespondedAt: h.warms('ThHigh')[beforeWarm]?.respondedAt };
      await h.cdp.shot(path.join(SHOTS, '11-load009-thhigh-reply.png'));
      assert.equal(h.warms('ThHigh').length, beforeWarm + 1, '应预热 1 次');
      assert(m.text.includes('Mock v3.6 扩展回答') && !m.error, `应正常回复: ${JSON.stringify(m)}`);
      assert(p.hasLoad && p.load >= 1.0 && p.load < 2.0, `loadMs≥1000 应显示「加载 Xs」(预期≈1.4s): ${m.perf}`);
      assert(p.hasWarm && p.warm >= 0.5 && p.warm < 0.75, `warmMs≥500 应显示「预热 Xs」(预期≈0.6s): ${m.perf}`);
      assert(p.first != null && p.first < 0.5, `首字应只统计真实回复（不应含 1.4s 加载 + 0.6s 预热）: ${p.first}`);
      assert.equal(p.contentTps, 24.6, `正文 tok/s 应取最终 timings.predicted_per_second=24.6: ${p.contentTps}`);
      return `perf=「${m.perf}」`;
    });

    await h.check('L009-3 首字与 tok/s 仅统计真实回复：带加载+预热的首轮 与 无加载无预热的第二轮对照（差值 ≤0.1）', async () => {
      const m1 = await h.cdp.eval(lastAssistantExpr());
      const p1 = parsePerf(m1.perf);
      await h.setInput('#input', '阈值上界第二轮对照');
      const beforeChat = h.chats('ThHigh').length;
      await h.click('#btnSend');
      const m2 = await waitReplyDone(h, 'ThHigh', beforeChat, 8000);
      const p2 = parsePerf(m2.perf);
      h.obs.l009cmp = { turn1: m1.perf, turn2: m2.perf, dTps: Math.abs(p1.contentTps - p2.contentTps), dFirst: Math.abs(p1.first - p2.first) };
      assert(!p2.hasLoad && !p2.hasWarm, `第二轮不应出现加载/预热: ${m2.perf}`);
      assert(p1.first != null && p2.first != null, '两轮均应显示首字');
      assert(Math.abs(p1.first - p2.first) <= 0.1, `两轮首字差应 ≤0.1s: 带加载预热=${p1.first} 无=${p2.first}`);
      assert(Math.abs(p1.contentTps - p2.contentTps) <= 0.1, `两轮正文 tok/s 差应 ≤0.1: ${p1.contentTps} vs ${p2.contentTps}`);
      assert(p1.first < 0.5, `带加载+预热的首轮首字应 <0.5s（证明未计入约 2s 的加载+预热）: ${p1.first}`);
      return `首轮: ${m1.perf} ｜ 二轮: ${m2.perf}`;
    });

    // ============================================================
    // TC-LOAD-006 停止加载/预热后再次发送
    // ============================================================
    await h.check('L006-1a 加载阶段点击停止：气泡进入已停止、无残留等待、不发送对话请求', async () => {
      await newChatWithModel(h, 'LoadStopModel', '重新发送测试');
      const c0 = h.chats('LoadStopModel').length;
      const l0 = h.loads('LoadStopModel').length;
      await h.click('#btnSend');
      const stage = await h.cdp.waitFor(`(() => { const t = document.querySelector('.msg-assistant.is-streaming .stream-wait-hint'); return t && t.textContent.includes('正在加载模型') ? t.textContent : ''; })()`, { timeout: 4000, interval: 50, label: '加载阶段出现' });
      await sleep(700);
      await h.cdp.shot(path.join(SHOTS, '04-load006-loading-before-stop.png'));
      await h.click('#btnSend'); // 生成中变停止
      await h.cdp.waitFor(`!${isStreamingExpr}`, { timeout: 3000, label: '停止后收尾' });
      await sleep(250);
      const m = await h.cdp.eval(lastAssistantExpr());
      await h.cdp.shot(path.join(SHOTS, '05-load006-loading-stopped.png'));
      h.obs.l006load = { stage, stopped: m, loads: h.loads('LoadStopModel').length - l0 };
      assert(m.stopped && m.stoppedText.includes('已停止'), `应显示已停止: ${JSON.stringify(m)}`);
      assert(!m.wait, `停止后不应残留等待元素: ${JSON.stringify(m.wait)}`);
      assert(!m.error, `用户停止不应显示错误: ${m.error}`);
      assert.equal(h.chats('LoadStopModel').length, c0, '加载阶段停止后不应发出对话请求');
      assert.equal(h.loads('LoadStopModel').length, l0 + 1, '应已发出 1 次 /models/load');
      return `已停止，无残留等待；perf=「${m.perf}」`;
    });

    await h.check('L006-1b 停止后再次发送：重新进入加载阶段→预热→回复，无「已在加载中」卡死，不重复 POST /models/load', async () => {
      const c0 = h.chats('LoadStopModel').length;
      const l0 = h.loads('LoadStopModel').length;
      const w0 = h.warms('LoadStopModel').length;
      await h.setInput('#input', '重新发送测试');
      await h.click('#btnSend');
      const stage = await h.cdp.waitFor(`(() => { const t = document.querySelector('.msg-assistant.is-streaming .stream-wait-hint'); return t && t.textContent.includes('正在加载模型') ? t.textContent : ''; })()`, { timeout: 4000, interval: 50, label: '再次发送后重新进入加载阶段' });
      const stageWarm = await h.cdp.waitFor(`(() => { const t = document.querySelector('.msg-assistant.is-streaming .stream-wait-hint'); return t && t.textContent.includes('正在预热模型') ? t.textContent : ''; })()`, { timeout: 8000, interval: 50, label: '加载完成后进入预热阶段' });
      const m = await waitReplyDone(h, 'LoadStopModel', c0, 14000);
      h.obs.l006loadResend = { stage, stageWarm, perf: m.perf, loads: h.loads('LoadStopModel').length - l0, warms: h.warms('LoadStopModel').length - w0 };
      await h.cdp.shot(path.join(SHOTS, '06-load006-loading-replied.png'));
      assert(m.text.includes('Mock v3.6 扩展回答'), `应得到回复: ${JSON.stringify(m.text)}`);
      assert(!m.error && !m.wait && !m.stopped, `不应报错/卡死: ${JSON.stringify(m)}`);
      assert(stageWarm.includes('正在预热模型'), `应重新进入预热阶段: ${stageWarm}`);
      assert.equal(h.loads('LoadStopModel').length, l0, '服务端仍为 loading 状态时不应重复 POST /models/load');
      assert.equal(h.warms('LoadStopModel').length, w0 + 1, '加载完成后应预热 1 次');
      assert(m.perf.includes('预热'), `此次预热（Mock 620ms）应体现在性能元信息: ${m.perf}`);
      return `再次进入加载阶段(「${stage}」)→预热阶段(「${stageWarm}」)→回复；load 请求 +0；perf=「${m.perf}」`;
    });

    await h.check('L006-2a 预热阶段点击停止：气泡进入已停止、无残留等待、不发送对话请求（预热请求仍 1 次在途）', async () => {
      await newChatWithModel(h, 'WarmStopModel', '这次在预热中停止');
      const c0 = h.chats('WarmStopModel').length;
      const w0 = h.warms('WarmStopModel').length;
      await h.click('#btnSend');
      const stage = await h.cdp.waitFor(`(() => { const t = document.querySelector('.msg-assistant.is-streaming .stream-wait-hint'); return t && t.textContent.includes('正在预热模型') ? t.textContent : ''; })()`, { timeout: 4000, interval: 50, label: '预热阶段出现' });
      await sleep(450);
      await h.cdp.shot(path.join(SHOTS, '07-load006-warm-before-stop.png'));
      await h.click('#btnSend');
      await h.cdp.waitFor(`!${isStreamingExpr}`, { timeout: 3000, label: '停止后收尾' });
      await sleep(200);
      const m = await h.cdp.eval(lastAssistantExpr());
      h.obs.l006warm = { stage, stopped: m, warms: h.warms('WarmStopModel').length - w0, tStop: Date.now() };
      await h.cdp.shot(path.join(SHOTS, '08-load006-warm-stopped.png'));
      assert(m.stopped && m.stoppedText.includes('已停止'), `应显示已停止: ${JSON.stringify(m)}`);
      assert(!m.wait, `停止后不应残留等待元素: ${JSON.stringify(m.wait)}`);
      assert(!m.error, `用户停止不应显示错误: ${m.error}`);
      assert.equal(h.chats('WarmStopModel').length, c0, '预热阶段停止后不应发出对话请求');
      assert.equal(h.warms('WarmStopModel').length, w0 + 1, '预热请求应已发出 1 次');
      return `已停止，无残留等待；预热请求 1 次仍在途`;
    });

    await h.check('L006-2b 预热中停止后立即再次发送：共享同一在途预热（不重复预热）→真实回复正常', async () => {
      const c0 = h.chats('WarmStopModel').length;
      const w0 = h.warms('WarmStopModel').length;
      const tResend = Date.now();
      await h.setInput('#input', '预热中停止后重新发送');
      await h.click('#btnSend');
      const stage = await h.cdp.waitFor(`(() => { const t = document.querySelector('.msg-assistant.is-streaming .stream-wait-hint'); return t && t.textContent || ''; })()`, { timeout: 4000, interval: 50, label: '再次发送后出现等待阶段' });
      const m = await waitReplyDone(h, 'WarmStopModel', c0, 15000);
      const wRec = h.warms('WarmStopModel')[w0 - 1]; // 仍是停止前发出的那一次在途预热
      h.obs.l006warmResend = { stage, perf: m.perf, warms: h.warms('WarmStopModel').length - w0, resendToReplyMs: Date.now() - tResend, warmRespondedAt: wRec.respondedAt, warmAt: wRec.at };
      await h.cdp.shot(path.join(SHOTS, '09-load006-warm-replied.png'));
      assert(m.text.includes('Mock v3.6 扩展回答'), `应得到回复: ${JSON.stringify(m.text)}`);
      assert(!m.error && !m.wait && !m.stopped, `不应报错/卡死: ${JSON.stringify(m)}`);
      assert.equal(h.warms('WarmStopModel').length, w0, '再次发送应复用仍在途的预热请求，不重复预热');
      assert.equal(h.chats('WarmStopModel').length, c0 + 1, '应发出 1 次真实对话请求');
      return `再次发送阶段「${stage}」→复用在途预热(${wRec.respondedAt - wRec.at}ms)→回复；预热请求 +0；perf=「${m.perf}」`;
    });

    // ============================================================
    // TC-LOAD-007 并发会话（UI 可行性探针）
    // ============================================================
    await h.check('L007-P 并发会话探针：流式/预热在途时点击「新对话」与发送第二会话是否被全局单流拦截', async () => {
      await newChatWithModel(h, 'ConcModel', '并发测试 A');
      const c0 = h.chats('ConcModel').length;
      const w0 = h.warms('ConcModel').length;
      await h.click('#btnSend');
      await h.cdp.waitFor(`(() => { const t = document.querySelector('.msg-assistant.is-streaming .stream-wait-hint'); return t && t.textContent.includes('正在预热模型') ? t.textContent : ''; })()`, { timeout: 4000, interval: 40, label: 'ConcModel 预热阶段' });
      await sleep(250);
      const probe = await h.cdp.eval(`(() => {
        const before = document.querySelectorAll('.msg-assistant').length;
        const rowsBefore = document.querySelectorAll('.conv-item').length;
        document.getElementById('btnNewChat').click();
        const toastEl = document.getElementById('toast');
        return {
          toast: (toastEl.textContent || '').trim(),
          toastClass: toastEl.className,
          rowsBefore,
          rowsAfter: document.querySelectorAll('.conv-item').length,
          msgRowsBefore: before,
          msgRowsAfter: document.querySelectorAll('.msg-assistant').length,
          stillStreaming: !!document.querySelector('.msg-assistant.is-streaming'),
          sendAria: document.getElementById('btnSend').getAttribute('aria-label'),
          inputDisabled: document.getElementById('input').disabled
        };
      })()`);
      await sleep(150);
      await h.cdp.shot(path.join(SHOTS, '12-load007-concurrent-blocked.png'));
      const m = await waitReplyDone(h, 'ConcModel', c0, 12000);
      h.obs.l007probe = { probe, perf: m.perf, warms: h.warms('ConcModel').length - w0, chats: h.chats('ConcModel').length - c0 };
      assert(probe.stillStreaming, '点击新对话后原会话应仍在途（未被切换）');
      assert(/正在生成回复/.test(probe.toast), `应提示正在生成回复: ${JSON.stringify(probe)}`);
      assert.equal(probe.msgRowsAfter, probe.msgRowsBefore, '点击新对话不应切走当前会话');
      assert(m.text.includes('Mock v3.6 扩展回答') && !m.error, '探针会话本身应正常完成');
      return `拦截提示「${probe.toast}」；按钮 aria=${probe.sendAria}；会话行 ${probe.rowsBefore}→${probe.rowsAfter}；消息行 ${probe.msgRowsBefore}→${probe.msgRowsAfter}；streaming=${probe.stillStreaming}`;
    });

    await h.check('L007-S 共享 in-flight 替代路径：模型工作区后台预热在途时切到聊天发送，共享同一预热 Promise（预热请求仍 1 次）', async () => {
      await h.click('#navModels');
      await sleep(350);
      await h.cdp.waitFor(`!!document.querySelector('.model-card[data-id="ShareModel"]') && !!document.querySelector('.model-card[data-id="ShareModel"] [data-act="load"]')`, { timeout: 9000, interval: 120, label: 'ShareModel 卡片出现加载按钮' });
      const w0 = h.warms('ShareModel').length;
      const c0 = h.chats('ShareModel').length;
      const clickRes = await h.cdp.eval(`(() => { const b = document.querySelector('.model-card[data-id="ShareModel"] [data-act="load"]'); if (!b) return 'NO_BTN'; if (b.disabled) return 'DISABLED'; b.click(); return 'OK'; })()`);
      assert.equal(clickRes, 'OK', `点击 ShareModel 加载失败: ${clickRes}`);
      await waitUntil(() => h.warms('ShareModel').length > w0, 6000, 40, 'ShareModel 后台预热请求发出');
      const tWarmStart = h.warms('ShareModel')[w0].at;
      await h.click('#navChat');
      await sleep(160);
      const tSwitch = Date.now();
      await pickModel(h, 'ShareModel');
      await pressEsc(h);
      await h.click('#btnNewChat');
      await sleep(200);
      await h.setInput('#input', '后台预热在途时直接聊天');
      await h.click('#btnSend');
      const stage = await h.cdp.waitFor(`(() => { const t = document.querySelector('.msg-assistant.is-streaming .stream-wait-hint'); const s = (t && t.textContent) || ''; return /正在预热模型|正在等待模型响应/.test(s) ? s : ''; })()`, { timeout: 3000, interval: 40, label: '聊天首轮进入等待/预热阶段' });
      await sleep(180);
      await h.cdp.shot(path.join(SHOTS, '12b-load007-shared-inflight-wait.png'));
      const m = await waitReplyDone(h, 'ShareModel', c0, 10000);
      h.obs.l007shared = { stage, perf: m.perf, warms: h.warms('ShareModel').length - w0, chats: h.chats('ShareModel').length - c0, switchAfterWarmMs: tSwitch - tWarmStart };
      await h.cdp.shot(path.join(SHOTS, '12c-load007-shared-inflight-reply.png'));
      assert.equal(h.warms('ShareModel').length - w0, 1, '后台预热与聊天首轮应共享同一在途预热，只发 1 次预热请求');
      assert.equal(h.chats('ShareModel').length - c0, 1, '应发出 1 次真实对话请求');
      assert(m.text.includes('Mock v3.6 扩展回答') && !m.error, `应正常回复: ${JSON.stringify(m)}`);
      assert(/预热\s*[\d.]+s/.test(m.perf), `聊天首轮等待了在途预热，性能元信息应体现实测等待时长: ${m.perf}`);
      return `预热请求累计 ${h.warms('ShareModel').length - w0} 次（后台发起 1 次，聊天复用同一在途 Promise）；聊天等待阶段「${stage}」；切到聊天距预热发出 ${tSwitch - tWarmStart}ms；perf=「${m.perf}」`;
    });

    // ============================================================
    // TC-LOAD-008 模型工作区显式加载后台预热 / 卸载清除 / 重载再预热
    // ============================================================
    await h.check('L008-a 模型工作区显式加载：状态到已加载后 1500ms 轮询周期内后台预热 1 次（无聊天消息）', async () => {
      await h.click('#navModels');
      await sleep(350);
      await h.cdp.waitFor(`!!document.querySelector('.model-card[data-id="WsModel"]')`, { timeout: 9000, interval: 120, label: '模型工作区出现 WsModel 卡片' });
      await sleep(400);
      const cardBefore = await h.cdp.eval(`(() => { const c = document.querySelector('.model-card[data-id="WsModel"]'); if (!c) return null; return { status: c.dataset.status, chip: (c.querySelector('.mc-chip')?.textContent || '').trim(), acts: Array.from(c.querySelectorAll('.mc-actions button')).map((b) => ({ act: b.dataset.act || '', label: b.textContent.trim(), disabled: b.disabled })) }; })()`);
      await h.cdp.eval(`(() => { const c = document.querySelector('.model-card[data-id="WsModel"]'); if (c) c.scrollIntoView({ block: 'center' }); return true; })()`);
      await sleep(200);
      await h.cdp.shot(path.join(SHOTS, '13-load008-ws-unloaded-card.png'));
      const l0 = h.loads('WsModel').length;
      const w0 = h.warms('WsModel').length;
      const tClick = Date.now();
      const clickRes = await h.cdp.eval(`(() => { const c = document.querySelector('.model-card[data-id="WsModel"]'); const b = c && c.querySelector('[data-act="load"]'); if (!b) return 'NO_LOAD_BTN'; if (b.disabled) return 'DISABLED'; b.click(); return 'OK'; })()`);
      assert.equal(clickRes, 'OK', `点击加载按钮失败: ${clickRes}；卡片=${JSON.stringify(cardBefore)}`);
      await waitUntil(() => h.mockState.models.WsModel === 'loaded', 6000, 50, 'Mock 侧 WsModel 变为 loaded');
      const tLoaded = h.mockState.loadedAt.WsModel || Date.now();
      await waitUntil(() => h.warms('WsModel').length > w0, 6000, 60, '加载完成后后台预热请求出现');
      const w = h.warms('WsModel')[w0];
      h.obs.l008a = { cardBefore, tClicked: tClick, loadedAfterClickMs: tLoaded - tClick, loadToWarmMs: w.at - tLoaded, warmDelayMs: h.mockState.cfg.WsModel.warmDelayMs, warmAt: w.at };
      await sleep(300);
      await h.cdp.shot(path.join(SHOTS, '14-load008-ws-loaded-card.png'));
      assert.equal(h.loads('WsModel').length, l0 + 1, '应发出 1 次 POST /models/load');
      assert.equal(h.warms('WsModel').length - w0, 1, '后台应预热 1 次');
      assert.equal(h.chats('WsModel').length, 0, '此时尚未在聊天区发消息');
      assert(w.at - tLoaded <= 2500, `后台预热应在加载完成后约 1 个 1500ms 轮询周期内开始，实际 ${w.at - tLoaded}ms`);
      assert(w.body && w.body.max_tokens === 1 && w.body.cache_prompt === true, '后台预热应使用 max_tokens=1、cache_prompt=true 的质量中性请求');
      return `卡片 ${cardBefore.status}→点击加载；加载 ${tLoaded - tClick}ms 完成；完成后 ${w.at - tLoaded}ms 内发起后台预热（max_tokens=1, cache_prompt=true）`;
    });

    await h.check('L008-b 后台预热完成后聊天首轮不再预热（warmedModels 已记录），回复正常', async () => {
      const w0 = h.warms('WsModel').length;
      const c0 = h.chats('WsModel').length;
      await waitUntil(() => h.warms('WsModel')[w0 - 1] && h.warms('WsModel')[w0 - 1].respondedAt > 0, 8000, 100, '后台预热请求已完成响应');
      await sleep(300);
      await h.click('#navChat');
      await sleep(250);
      await newChatWithModel(h, 'WsModel', '后台预热后首轮发送');
      await h.click('#btnSend');
      const m = await waitReplyDone(h, 'WsModel', c0, 8000);
      h.obs.l008b = { perf: m.perf, warms: h.warms('WsModel').length - w0, chats: h.chats('WsModel').length - c0 };
      await h.cdp.shot(path.join(SHOTS, '15-load008-chat-first-turn.png'));
      assert(m.text.includes('Mock v3.6 扩展回答') && !m.error, `应正常回复: ${JSON.stringify(m)}`);
      assert.equal(h.warms('WsModel').length, w0, '后台预热已记录该模型，聊天首轮不应再次预热');
      assert(!/预热\s*[\d.]+s/.test(m.perf), `首轮性能元信息不应出现预热耗时: ${m.perf}`);
      return `首轮预热 +0；perf=「${m.perf}」`;
    });

    await h.check('L008-c 卸载清除 warmedModels 与追踪器：重载后再次后台预热 1 次，聊天首轮不再预热', async () => {
      const w0 = h.warms('WsModel').length;
      await h.click('#navModels');
      await sleep(350);
      await h.cdp.waitFor(`!!document.querySelector('.model-card[data-id="WsModel"]') && !!document.querySelector('.model-card[data-id="WsModel"] [data-act="unload"]')`, { timeout: 6000, interval: 100, label: 'WsModel 卡片出现卸载按钮' });
      await h.cdp.eval(`(() => { const c = document.querySelector('.model-card[data-id="WsModel"]'); c.scrollIntoView({ block: 'center' }); return true; })()`);
      await sleep(200);
      const clickUnload = await h.cdp.eval(`(() => { const b = document.querySelector('.model-card[data-id="WsModel"] [data-act="unload"]'); if (!b) return 'NO_UNLOAD_BTN'; if (b.disabled) return 'DISABLED'; b.click(); return 'OK'; })()`);
      assert.equal(clickUnload, 'OK', `点击卸载失败: ${clickUnload}`);
      await waitUntil(() => h.mockState.models.WsModel === 'unloaded', 5000, 50, 'Mock 侧 WsModel 变为 unloaded');
      await h.cdp.waitFor(`!!document.querySelector('.model-card[data-id="WsModel"] [data-act="load"]')`, { timeout: 5000, interval: 100, label: '卸载后卡片恢复加载按钮' });
      // 卸载后重新加载
      const tReload = Date.now();
      const clickLoad = await h.cdp.eval(`(() => { const b = document.querySelector('.model-card[data-id="WsModel"] [data-act="load"]'); if (!b) return 'NO_LOAD_BTN'; if (b.disabled) return 'DISABLED'; b.click(); return 'OK'; })()`);
      assert.equal(clickLoad, 'OK', `重载点击失败: ${clickLoad}`);
      await waitUntil(() => h.mockState.models.WsModel === 'loaded', 6000, 50, '重载后 Mock 侧 WsModel 变为 loaded');
      await waitUntil(() => h.warms('WsModel').length > w0, 7000, 60, '重载完成后再次后台预热');
      const w = h.warms('WsModel')[w0];
      await waitUntil(() => w.respondedAt > 0, 8000, 100, '重载后的后台预热完成');
      await sleep(250);
      await h.cdp.shot(path.join(SHOTS, '16-load008-ws-reloaded-warmed.png'));
      // 重载预热后聊天首轮仍不再预热
      const c0 = h.chats('WsModel').length;
      await h.click('#navChat');
      await sleep(250);
      await newChatWithModel(h, 'WsModel', '重载预热后首轮发送');
      await h.click('#btnSend');
      const m = await waitReplyDone(h, 'WsModel', c0, 8000);
      await h.cdp.shot(path.join(SHOTS, '17-load008-chat-after-reload.png'));
      h.obs.l008c = { unloads: h.unloads('WsModel').length, warms: h.warms('WsModel').length - w0, perf: m.perf, reloadToWarmMs: w.at - (h.mockState.loadedAt.WsModel || tReload) };
      assert.equal(h.unloads('WsModel').length, 1, '应发出 1 次 POST /models/unload');
      assert.equal(h.loads('WsModel').length, 2, '应共发出 2 次 POST /models/load（首次 + 重载）');
      assert.equal(h.warms('WsModel').length - w0, 1, '重载后应再次后台预热 1 次（说明卸载清除了 warmedModels）');
      assert(m.text.includes('Mock v3.6 扩展回答') && !m.error, `重载后聊天应正常回复: ${JSON.stringify(m)}`);
      assert(!/预热\s*[\d.]+s/.test(m.perf), `重载并后台预热后首轮不应再预热: ${m.perf}`);
      return `unload ${h.unloads('WsModel').length} 次；load 累计 ${h.loads('WsModel').length} 次；重载后后台预热 +${h.warms('WsModel').length - w0}；重载后首轮 perf=「${m.perf}」`;
    });

    await h.check('L-Z 无页面异常与未捕获错误', async () => {
      assert.equal(h.cdp.exceptions.length, 0, `页面异常: ${h.cdp.exceptions.join(' | ')}`);
      assert.equal(h.cdp.consoleErrors.length, 0, `控制台错误: ${h.cdp.consoleErrors.join(' | ')}`);
      return 'exceptions=0, consoleErrors=0';
    });

    try { h.vis = h.vis || {}; h.vis.end = await h.cdp.eval('JSON.stringify({h:document.hidden,v:document.visibilityState})'); } catch {}
    const passed = h.results.filter((r) => r.status === 'passed').length;
    const failed = h.results.filter((r) => r.status === 'failed').length;
    h.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(QAROOT, 'results.json'), JSON.stringify({
      suite: 'test-e2e-v362-load007-share.js',
      startedAt: h.startedAt,
      finishedAt: h.finishedAt,
      electron: process.versions.electron || null,
      node: process.version,
      llamaPort: h.llamaPort,
      visibility: h.vis || null,
      passed,
      failed,
      results: h.results,
      observations: h.obs
    }, null, 2));
    console.log(`\nv3.6 load-ext E2E: ${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
  } catch (e) {
    console.error('v3.6 load-ext E2E 运行失败:', e);
    try {
      fs.writeFileSync(path.join(QAROOT, 'results.json'), JSON.stringify({ suite: 'test-e2e-v362-load007-share.js', startedAt: h.startedAt, finishedAt: new Date().toISOString(), fatal: String(e && e.stack || e), results: h.results, observations: h.obs }, null, 2));
    } catch {}
    process.exitCode = 1;
  } finally {
    if (server) {
      try { server.close(); } catch {}
      try { if (server.closeAllConnections) server.closeAllConnections(); } catch {}
    }
    await h.cleanup();
    // 确保挂起的 unref 定时器不阻塞退出
    setTimeout(() => process.exit(process.exitCode || 0), 500).unref();
  }
}

run().catch((e) => { console.error('v3.6 load-ext E2E 运行失败:', e); process.exitCode = 1; });