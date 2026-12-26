'use strict';
/**
 * v3.6.2 TC-LOAD-007 改口径复测 —— 跨入口共享在途预热
 * 口径：v3.6 起聊天区为全局单流，双会话并发不可达（原口径）；改为验证「模型工作区后台预热在途 × 聊天首轮发送」共享同一预热 Promise。
 *   L007-P 探针：预热在途时点「新对话」被全局单流拦截（toast「正在生成回复，请先停止生成」），会话不切换、原会话继续流式。
 *   L007-S 主验证：模型工作区点「加载」→ 后台预热在途 → 切到聊天发送 → 预热请求累计仍 1 次 → 正常回复，性能元信息体现「预热 Xs」。
 * 复用 test-e2e-v362-load007-share.js 的 Harness / Mock；L007-P 的触发条件改为 Mock 侧「预热请求已到达且仍在途」，
 * 不依赖被遮挡/最小化窗口下可能停滞的阶段文案刷新（测试环境伪影，见 run-0x 归档）。
 * 输出：qa-results/v3.6.2/tc-load-007-recal/results.json + shots/*.png
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const QAROOT = path.resolve(ROOT, '..', 'qa-results', 'v3.6.2', 'tc-load-007-recal');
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
            const hangMs = cfg.warmHangMs || 42000;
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
    // TC-LOAD-007（改口径复测）
    // ============================================================
    await h.check('L007-P 并发会话探针：流式/预热在途时点击「新对话」与发送第二会话是否被全局单流拦截', async () => {
      await newChatWithModel(h, 'ConcModel', '并发测试 A');
      const c0 = h.chats('ConcModel').length;
      const w0 = h.warms('ConcModel').length;
      await h.click('#btnSend');
      // 改口径复测：触发条件改为 Mock 侧「预热请求已到达且仍在途」
      await waitUntil(() => h.warms('ConcModel').length > w0, 6000, 30, 'ConcModel 预热请求已发出（Mock 侧）');
      await sleep(250);
      const warmRec = h.warms('ConcModel')[w0];
      assert(warmRec && warmRec.respondedAt === 0, '探针时刻预热应仍在途（Mock warmDelayMs=2500）');
      const warmInFlightAtProbe = warmRec.respondedAt === 0;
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
      h.obs.l007probe = { probe, perf: m.perf, warms: h.warms('ConcModel').length - w0, chats: h.chats('ConcModel').length - c0, warmInFlightAtProbe, warmDelayMs: h.mockState.cfg.ConcModel.warmDelayMs };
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
      const warmStillInFlightAfterSend = (h.warms('ShareModel')[w0] || {}).respondedAt === 0;
      const stage = await h.cdp.waitFor(`(() => { const t = document.querySelector('.msg-assistant.is-streaming .stream-wait-hint'); const s = (t && t.textContent) || ''; return /正在预热模型|正在等待模型响应/.test(s) ? s : ''; })()`, { timeout: 3000, interval: 40, label: '聊天首轮进入等待/预热阶段' });
      await sleep(180);
      await h.cdp.shot(path.join(SHOTS, '12b-load007-shared-inflight-wait.png'));
      const m = await waitReplyDone(h, 'ShareModel', c0, 10000);
      h.obs.l007shared = { stage, perf: m.perf, warms: h.warms('ShareModel').length - w0, chats: h.chats('ShareModel').length - c0, switchAfterWarmMs: tSwitch - tWarmStart, warmDelayMs: h.mockState.cfg.ShareModel.warmDelayMs, warmStillInFlightAfterSend };
      await h.cdp.shot(path.join(SHOTS, '12c-load007-shared-inflight-reply.png'));
      assert.equal(h.warms('ShareModel').length - w0, 1, '后台预热与聊天首轮应共享同一在途预热，只发 1 次预热请求');
      assert.equal(h.chats('ShareModel').length - c0, 1, '应发出 1 次真实对话请求');
      assert(m.text.includes('Mock v3.6 扩展回答') && !m.error, `应正常回复: ${JSON.stringify(m)}`);
      assert(/预热\s*[\d.]+s/.test(m.perf), `聊天首轮等待了在途预热，性能元信息应体现实测等待时长: ${m.perf}`);
      return `预热请求累计 ${h.warms('ShareModel').length - w0} 次（后台发起 1 次，聊天复用同一在途 Promise）；聊天等待阶段「${stage}」；切到聊天距预热发出 ${tSwitch - tWarmStart}ms；perf=「${m.perf}」`;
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
      suite: 'test-e2e-v362-load007-recal.js',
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
    console.log(`\nv3.6.2 TC-LOAD-007 改口径复测: ${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
  } catch (e) {
    console.error('v3.6.2 TC-LOAD-007 改口径复测 运行失败:', e);
    try {
      fs.writeFileSync(path.join(QAROOT, 'results.json'), JSON.stringify({ suite: 'test-e2e-v362-load007-recal.js', startedAt: h.startedAt, finishedAt: new Date().toISOString(), fatal: String(e && e.stack || e), results: h.results, observations: h.obs }, null, 2));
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

run().catch((e) => { console.error('v3.6.2 TC-LOAD-007 改口径复测 运行失败:', e); process.exitCode = 1; });
