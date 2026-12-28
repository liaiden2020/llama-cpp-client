'use strict';
/**
 * v4.1.0 输入体验优化 隔离 E2E
 *   1. 从系统文件管理器拖入图片 / 文本 → 悬停遮罩 + 附件区直接出现（不依赖「选择文件」对话框）
 *   2. 系统剪贴板文本 Ctrl+V → 输入框；右键聊天框 → 中文编辑菜单（剪切 / 复制 / 粘贴 / 粘贴图片 / 全选）
 *   3. 系统剪贴板图片 Ctrl+V / 右键「粘贴图片」→ 直接生成图片附件
 *   4. 带粘贴图片发送 → /v1/chat/completions 请求 content 含 image_url(data URL)
 *   5. 非法文件拒绝、页面不跳转、聊天页外不误触发、无渲染异常
 *
 * 隔离：临时 userData / modelsDir / 随机端口 / Mock llama 服务；不触碰真实 %APPDATA%\Llama 启动台。
 * 用法：node scripts/test-e2e-v41-input.js [--out=results.json] [--shots=shots]
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const zlib = require('zlib');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const QAROOT = path.resolve(ROOT, '..', 'qa-results', 'v4.1.0', 'input');
const argOut = process.argv.find((a) => a.startsWith('--out='));
const argShots = process.argv.find((a) => a.startsWith('--shots='));
const OUT_FILE = argOut ? path.resolve(argOut.slice('--out='.length)) : path.join(QAROOT, 'results.json');
const SHOTS = argShots ? path.resolve(argShots.slice('--shots='.length)) : path.join(QAROOT, 'shots');
const ELECTRON_BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const QWEN4_TEMPLATE = `{%- set reasoning_effort = reasoning_effort | default(none) -%}
{%- if reasoning_effort is none -%}{%- set reasoning_effort = 'high' -%}{%- endif -%}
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
  const sizePad = Buffer.alloc(2 * 1024 * 1024, 0);
  const header = Buffer.alloc(24);
  header.write('GGUF', 0, 'ascii');
  header.writeUInt32LE(3, 4);
  header.writeBigUInt64LE(0n, 8);
  header.writeBigUInt64LE(3n, 16);
  const kvs = [kvString('general.architecture', arch), kvString('general.name', name), kvString('tokenizer.chat_template', template)];
  fs.writeFileSync(fp, Buffer.concat([header, ...kvs, sizePad]));
}

// --- 生成一张有辨识度的真实渐变 PNG（用于拖拽/粘贴/消息气泡截图） ---
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}
function makePng(width, height, pixelFn) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixelFn(x, y, width, height);
      raw[row + 1 + x * 3] = r;
      raw[row + 2 + x * 3] = g;
      raw[row + 3 + x * 3] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolor RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}
function makeSamplePng() {
  return makePng(320, 200, (x, y, w, h) => {
    const u = x / w;
    const v = y / h;
    // 白瓷底 + 青瓷渐层 + 一轮月白圆
    const dx = u - 0.72;
    const dy = v - 0.32;
    const circle = dx * dx + dy * dy < 0.018;
    if (circle) return [245, 248, 243];
    return [Math.round(118 + 92 * u), Math.round(154 + 68 * v), Math.round(148 + 74 * u)];
  });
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
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'GET' && u.pathname === '/health') return sendJson(200, { status: 'ok' });
    if (req.method === 'GET' && u.pathname === '/v1/models') {
      return sendJson(200, {
        object: 'list',
        data: [
          { id: 'VisModel', object: 'model', created: 1700000000, owned_by: 'mock', status: { value: 'loaded' }, architecture: { input_modalities: ['text', 'image'] }, meta: { n_ctx: 16384 } }
        ]
      });
    }
    if (req.method === 'GET' && (u.pathname === '/props' || u.pathname === '/v1/props')) return sendJson(200, { default_generation_settings: { n_ctx: 16384 } });
    if (req.method === 'POST' && (u.pathname === '/models/load' || u.pathname === '/v1/models/load' || u.pathname === '/models/unload' || u.pathname === '/v1/models/unload')) {
      req.resume();
      req.on('end', () => sendJson(200, { success: true }));
      return;
    }
    if (req.method === 'POST' && u.pathname === '/v1/chat/completions') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw); } catch {}
        if (req.headers['x-launcher-warmup'] === '1' || body.max_tokens === 1) {
          state.warmRequests.push({ at: Date.now(), body });
          return sendJson(200, { id: 'chatcmpl-warmup', object: 'chat.completion', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'length' }], timings: { prompt_n: 220, predicted_n: 1, predicted_per_second: 0 } });
        }
        state.requests.push({ at: Date.now(), body });
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        const text = '图片已收到，画面很清晰。';
        const chunks = [];
        for (let i = 0; i < text.length; i += 2) chunks.push({ delta: { content: text.slice(i, i + 2) } });
        chunks.push({ delta: {}, timings: { predicted_per_second: 24.6, prompt_per_second: 55, predicted_n: 12, prompt_n: 320 } });
        chunks.push({ delta: {}, finishReason: 'stop' });
        let ci = 0;
        const tick = () => {
          if (res.writableEnded || res.destroyed) return;
          if (ci >= chunks.length) { res.write('data: [DONE]\n\n'); res.end(); return; }
          const c = chunks[ci++];
          const payload = { id: 'chatcmpl-input', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model || 'VisModel', choices: [{ index: 0, delta: c.delta || {}, finish_reason: c.finishReason || null }] };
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
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v41-input-'));
    this.modelsDir = path.join(this.base, 'models');
    this.dataDir = path.join(this.base, 'data');
    fs.mkdirSync(this.modelsDir, { recursive: true });
    fs.mkdirSync(this.dataDir, { recursive: true });
    writeFakeGguf(path.join(this.modelsDir, 'VisModel.gguf'), { name: 'VisModel', arch: 'qwen4', template: QWEN4_TEMPLATE });
    this.files = {
      png: path.join(this.dataDir, '白瓷样张.png'),
      txt: path.join(this.dataDir, '备注.txt'),
      fake: path.join(this.dataDir, '坏图.png')
    };
    fs.writeFileSync(this.files.png, makeSamplePng());
    fs.writeFileSync(this.files.txt, '拖拽进来的文本附件\n第二行内容\n', 'utf8');
    fs.writeFileSync(this.files.fake, Buffer.from('hello', 'utf8'));
    this.mockState = { requests: [], warmRequests: [] };
    this.cdp = null;
    this.proc = null;
    this.results = [];
    this.obs = {};
    this.anyExceptions = [];
    this.anyConsoleErrors = [];
    this.llamaPort = 0;
    this.userData = '';
    this.startedAt = new Date().toISOString();
    this.finishedAt = '';
  }
  async check(name, fn) {
    const t0 = Date.now();
    try {
      const detail = await fn();
      this.results.push({ name, status: 'passed', durationMs: Date.now() - t0, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
      console.log(`  ok  ${name}${detail ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`);
    } catch (e) {
      let diag = '';
      try {
        diag = await this.cdp.eval(`JSON.stringify({toast:(document.getElementById('toast')?.textContent||'').trim(),toastShow:document.getElementById('toast')?.classList.contains('is-show'),chips:document.querySelectorAll('#attachRow .attach-chip').length,overlay:!!document.getElementById('chatDropOverlay')&&!document.getElementById('chatDropOverlay').hidden,menu:!!document.getElementById('inputCtxMenu')&&!document.getElementById('inputCtxMenu').hidden,url:location.href})`);
        const n = this.results.filter((r) => r.status === 'failed').length + 1;
        await this.cdp.shot(path.join(SHOTS, `fail-${n}.png`));
      } catch (e2) { diag = 'diag-error:' + (e2 && e2.message); }
      const errMsg = (e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n       ') : (e.message || String(e))) + ' | diag=' + diag;
      this.results.push({ name, status: 'failed', durationMs: Date.now() - t0, detail: errMsg });
      console.error(`  FAIL ${name}\n       ${errMsg}`);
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
  async launchSession(name) {
    this.llamaPort = await getFreePort();
    this.userData = path.join(this.base, 'userData-' + name);
    fs.mkdirSync(this.userData, { recursive: true });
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
    await this.cdp.waitFor('!!window.launcher && !!document.getElementById("navChat")', { timeout: 20000, label: '启动台首屏就绪' });
    await sleep(500);
    await this.cdp.eval(`(() => { const b = document.getElementById('btnUpdateLater'); if (b) b.click(); return true; })()`);
  }
  async closeWindow() {
    if (this.cdp) {
      this.anyExceptions.push(...this.cdp.exceptions);
      this.anyConsoleErrors.push(...this.cdp.consoleErrors);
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

// ---------------------------------------------------------------------------
// 系统剪贴板 / CDP 输入辅助
// ---------------------------------------------------------------------------
function runPowerShell(script) {
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], { windowsHide: true, stdio: 'pipe' });
}
function setClipboardText(text) {
  const b64 = Buffer.from(String(text), 'utf8').toString('base64');
  runPowerShell(`Add-Type -AssemblyName System.Windows.Forms; $t=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')); [System.Windows.Forms.Clipboard]::SetText($t); Start-Sleep -Milliseconds 80`);
}
function setClipboardImage(pngPath) {
  const p = pngPath.replace(/'/g, "''");
  runPowerShell(`Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $img=[System.Drawing.Image]::FromFile('${p}'); [System.Windows.Forms.Clipboard]::SetImage($img); Start-Sleep -Milliseconds 80; $img.Dispose()`);
}
function getClipboardText() {
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', `Add-Type -AssemblyName System.Windows.Forms; [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([System.Windows.Forms.Clipboard]::GetText()))`], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).toString('utf8').trim();
  return Buffer.from(out, 'base64').toString('utf8');
}
async function waitClipboardText(expected, timeout = 4000) {
  const start = Date.now();
  let last = '';
  while (Date.now() - start < timeout) {
    last = getClipboardText();
    if (last === expected) return last;
    await sleep(100);
  }
  throw new Error(`剪贴板内容等待超时：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(last)}`);
}

async function pressEsc(h) {
  await h.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await h.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await sleep(180);
}
async function pressCtrlV(h) {
  const base = { modifiers: 2, key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86 };
  await h.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
  await sleep(40);
  await h.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  await sleep(350);
}
async function rightClickAt(h, x, y) {
  await h.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await h.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'right', buttons: 2, clickCount: 1 });
  await h.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'right', buttons: 0, clickCount: 1 });
  await sleep(220);
}
async function centerOf(h, sel) {
  const r = await h.cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const b = el.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2, w: b.width, h: b.height }; })()`);
  assert(r, `找不到元素坐标 ${sel}`);
  return r;
}
function dragData(paths) {
  const uriList = paths.map((p) => encodeURI('file:///' + p.replace(/\\/g, '/'))).join('\r\n');
  return {
    items: [{ mimeType: 'text/uri-list', data: uriList }, { mimeType: 'text/plain', data: paths[0] }],
    files: paths,
    dragOperationsMask: 1
  };
}
async function dispatchDrag(h, type, x, y, data) {
  await h.cdp.send('Input.dispatchDragEvent', { type, x, y, data });
}
async function dragFilesTo(h, paths, x, y, { onOverlay } = {}) {
  const data = dragData(paths);
  await dispatchDrag(h, 'dragEnter', x, y, data);
  await sleep(120);
  await dispatchDrag(h, 'dragOver', x, y, data);
  await sleep(220);
  if (onOverlay) await onOverlay();
  await dispatchDrag(h, 'drop', x, y, data);
  await sleep(450);
}

async function pickModel(h, id) {
  await h.cdp.eval(`(() => { const m = document.getElementById('modelMenu'); if (m && m.hidden) document.getElementById('btnModelPicker').click(); return true; })()`);
  await h.cdp.waitFor(`!document.getElementById('modelMenu').hidden && !!document.querySelector('.m-item[data-model=${JSON.stringify(id)}]')`, { timeout: 6000, label: `模型菜单出现 ${id}` });
  await h.click(`.m-item[data-model=${JSON.stringify(id)}]`);
  await sleep(200);
}

async function boot(h, server, modelId) {
  await h.cdp.eval('window.launcher.start()');
  await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '接管 Mock 服务 running' });
  await sleep(500);
  await h.click('#navChat');
  await sleep(250);
  await pickModel(h, modelId);
  await pressEsc(h);
  await sleep(200);
  return server;
}

function toastExpr() {
  return `(() => { const t = document.getElementById('toast'); return { text: (t?.textContent || '').trim(), show: !!(t && t.classList.contains('is-show')), cls: t?.className || '' }; })()`;
}
async function waitToast(h, regexSource, timeout = 6000) {
  return h.cdp.waitFor(`(() => { const t = document.getElementById('toast'); const s = (t && t.textContent) || ''; return (t && t.classList.contains('is-show') && new RegExp(${JSON.stringify(regexSource)}).test(s)) ? s : ''; })()`, { timeout, interval: 60, label: 'toast /' + regexSource + '/' });
}
async function waitToastGone(h, timeout = 9000) {
  try {
    await h.cdp.waitFor(`(() => { const t = document.getElementById('toast'); return !t || !t.classList.contains('is-show'); })()`, { timeout, interval: 120, label: 'toast 自动消失' });
  } catch {}
}
async function openCtxViaEvent(h, selStart, selEnd) {
  await h.cdp.eval(`(() => {
    const i = document.getElementById('input');
    i.focus();
    i.setSelectionRange(${selStart}, ${selEnd});
    const r = i.getBoundingClientRect();
    i.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 24, clientY: r.top + 20, button: 2 }));
    return true;
  })()`);
  await h.cdp.waitFor(`(() => { const m = document.getElementById('inputCtxMenu'); return !!(m && !m.hidden && m.getBoundingClientRect().width > 0); })()`, { timeout: 3000, label: '右键菜单出现' });
}
function chipsExpr() {
  return `(() => ({ rowHidden: !!document.getElementById('attachRow')?.hidden, chips: Array.from(document.querySelectorAll('#attachRow .attach-chip')).map((c) => ({ cls: c.className, name: (c.querySelector('.attach-name')?.textContent || ''), size: (c.querySelector('.attach-size')?.textContent || ''), thumb: (c.querySelector('img.attach-thumb')?.getAttribute('src') || '').slice(0, 34), hasRemove: !!c.querySelector('.attach-x') })) }))()`;
}
async function clearChips(h) {
  await h.cdp.eval(`(() => { for (let i = 0; i < 12; i++) { const x = document.querySelector('#attachRow .attach-x'); if (!x) break; x.click(); } return true; })()`);
  await sleep(150);
}
async function resetComposer(h) {
  await clearChips(h);
  await h.setInput('#input', '');
  try { await h.cdp.eval(`(() => { const m = document.getElementById('inputCtxMenu'); if (m) { m.hidden = true; } return true; })()`); } catch {}
  await sleep(80);
}
function overlayVisibleExpr() {
  return `(() => { const o = document.getElementById('chatDropOverlay'); if (!o || o.hidden) return false; const r = o.getBoundingClientRect(); const cs = getComputedStyle(o); return r.width > 100 && r.height > 100 && cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0.01; })()`;
}
async function waitChips(h, count, timeout = 6000) {
  await h.cdp.waitFor(`document.querySelectorAll('#attachRow .attach-chip').length === ${count}`, { timeout, interval: 80, label: `附件 chip = ${count}` });
  return h.cdp.eval(chipsExpr());
}
async function contextMenuState(h) {
  return h.cdp.eval(`(() => { const m = document.getElementById('inputCtxMenu'); if (!m) return { exists: false }; const r = m.getBoundingClientRect(); const items = Array.from(m.querySelectorAll('.ctx-item')).map((b) => ({ cmd: b.dataset.cmd || '', text: (b.textContent || '').trim(), disabled: !!b.disabled, hidden: b.hidden || getComputedStyle(b).display === 'none' })); return { exists: true, hidden: !!m.hidden, w: r.width, h: r.height, x: r.left, y: r.top, items }; })()`);
}

async function run() {
  const h = new Harness();
  fs.mkdirSync(SHOTS, { recursive: true });
  let server = null;
  console.log(`[v4.1.0 input E2E] base=${h.base}`);
  try {
    await h.launchSession('main');
    const mockPort = h.llamaPort;
    server = await startMockServer(mockPort, h.mockState);
    await boot(h, server, 'VisModel');

    const composer = await centerOf(h, '.b-composer');
    const inputRect = await centerOf(h, '#input');
    const textClick = { x: inputRect.x - inputRect.w / 2 + 24, y: inputRect.y };

    await h.check('TC-INPUT-001 拖入文件管理器图片：悬停出现投放遮罩，松手后进入附件区', async () => {
      let overlayDuringDrag = false;
      await dragFilesTo(h, [h.files.png], composer.x, composer.y, {
        onOverlay: async () => {
          if (await h.cdp.eval(overlayVisibleExpr())) {
            overlayDuringDrag = true;
            await h.cdp.shot(path.join(SHOTS, '01-drag-overlay.png'));
          }
        }
      });
      assert(overlayDuringDrag, '拖拽悬停在聊天区时未出现可见的投放遮罩 #chatDropOverlay');
      await h.cdp.waitFor('document.querySelectorAll("#attachRow .attach-chip").length === 1', { timeout: 6000, interval: 80, label: '拖入图片后出现 1 个附件 chip' });
      const chips = await h.cdp.eval(chipsExpr());
      assert.strictEqual(chips.chips.length, 1, '应出现 1 个附件');
      assert.strictEqual(chips.chips[0].name, '白瓷样张.png', '附件名应为原文件名 白瓷样张.png');
      assert(/attach-chip is-image/.test(chips.chips[0].cls), '附件 chip 应带 is-image');
      assert(chips.chips[0].thumb.startsWith('data:image/png;base64,'), '缩略图应为 data:image/png');
      const overlayAfter = await h.cdp.eval(overlayVisibleExpr());
      assert(!overlayAfter, '松手后投放遮罩应隐藏');
      const toastText = await waitToast(h, '已添加 1 个附件（图片 1 张）');
      assert(/白瓷样张\.png/.test(JSON.stringify(chips)), 'chip 中应保留文件名');
      const url = await h.cdp.eval('location.href');
      assert(/index\.html$/.test(url.split('?')[0]), `拖放后页面不应跳转，当前 URL=${url}`);
      await h.cdp.waitFor(`document.activeElement && document.activeElement.id === 'input'`, { timeout: 2000, interval: 80, label: '拖入后自动聚焦输入框' });
      await waitToastGone(h);
      await h.cdp.shot(path.join(SHOTS, '02-drag-added.png'));
      return { overlayDuringDrag, toast: toastText, chip: chips.chips[0].name, url: 'index.html', autoFocus: true };
    });

    await clearChips(h);

    await h.check('TC-INPUT-002 同时拖入文本 + 图片多文件：全部进入附件区', async () => {
      await dragFilesTo(h, [h.files.txt, h.files.png], composer.x, composer.y);
      const chips = await waitChips(h, 2);
      const names = chips.chips.map((c) => c.name).sort();
      assert.deepStrictEqual(names, ['备注.txt', '白瓷样张.png'].sort(), `附件名不符: ${JSON.stringify(names)}`);
      const img = chips.chips.find((c) => c.name === '白瓷样张.png');
      const txt = chips.chips.find((c) => c.name === '备注.txt');
      assert(/is-image/.test(img.cls), '图片 chip 应带 is-image');
      assert(!/is-image/.test(txt.cls), '文本 chip 不应带 is-image');
      assert.strictEqual(chips.rowHidden, false, 'attachRow 应可见');
      const toastText = await h.cdp.eval(toastExpr()).then((t) => t.text);
      assert(/已添加 2 个附件（图片 1 张）/.test(toastText), `toast 应为已添加 2 个附件（图片 1 张），实际: ${toastText}`);
      await h.cdp.shot(path.join(SHOTS, '03-drag-mixed.png'));
      return { names, toast: toastText };
    });

    await clearChips(h);

    await h.check('TC-INPUT-003 拖入伪装图片坏图.png：被拒绝、不进入附件区、页面不跳转', async () => {
      const before = await h.cdp.eval('location.href');
      await dragFilesTo(h, [h.files.fake], composer.x, composer.y);
      const toastText = await waitToast(h, '坏图\\.png');
      assert(/格式无效|未添加|没有可添加/.test(toastText), `应提示图片无效原因，实际: ${toastText}`);
      const chips = await h.cdp.eval(chipsExpr());
      assert.strictEqual(chips.chips.length, 0, '非法文件不应进入附件区');
      assert(!(await h.cdp.eval(overlayVisibleExpr())), 'drop 后遮罩应隐藏');
      const after = await h.cdp.eval('location.href');
      assert.strictEqual(after, before, '拖入非法文件后页面 URL 不应变化');
      return { toast: toastText };
    });

    await clearChips(h);
    await h.setInput('#input', '');
    await sleep(100);

    await h.check('TC-INPUT-004 系统剪贴板文本 Ctrl+V：直接粘贴进聊天输入框', async () => {
      setClipboardText('来自剪贴板的文本 123');
      await h.cdp.eval(`(() => { const i = document.getElementById('input'); i.focus(); i.value = '前文 '; i.setSelectionRange(i.value.length, i.value.length); return true; })()`);
      await pressCtrlV(h);
      await h.cdp.waitFor(`document.getElementById('input').value.includes('来自剪贴板的文本 123')`, { timeout: 3000, interval: 80, label: 'Ctrl+V 文本进入输入框' });
      const val = await h.cdp.eval(`document.getElementById('input').value`);
      assert.strictEqual(val, '前文 来自剪贴板的文本 123', `粘贴结果不符: ${val}`);
      return { value: val };
    });

    await h.check('TC-INPUT-005 聊天框右键：出现中文编辑菜单，选项状态随选区与剪贴板变化', async () => {
      setClipboardText('菜单粘贴文本');
      await h.setInput('#input', '选中这段文字');
      await h.cdp.eval(`(() => { const i = document.getElementById('input'); i.focus(); i.setSelectionRange(0, 4); return true; })()`);
      await rightClickAt(h, textClick.x, textClick.y);
      await h.cdp.waitFor(`(() => { const m = document.getElementById('inputCtxMenu'); return !!(m && !m.hidden && m.getBoundingClientRect().width > 0); })()`, { timeout: 3000, label: '右键菜单出现' });
      let st = await contextMenuState(h);
      const labels = st.items.filter((i) => !i.hidden).map((i) => i.text);
      for (const need of ['剪切', '复制', '粘贴', '全选']) assert(labels.some((t) => t.includes(need)), `菜单缺少「${need}」: ${JSON.stringify(labels)}`);
      const find = (cmd) => st.items.find((i) => i.cmd === cmd);
      assert(find('cut') && !find('cut').disabled, '有选区时「剪切」应可用');
      assert(find('copy') && !find('copy').disabled, '有选区时「复制」应可用');
      assert(find('paste') && !find('paste').disabled, '剪贴板有文本时「粘贴」应可用');
      const pasteImgItem = st.items.find((i) => i.cmd === 'paste-image');
      assert(pasteImgItem === undefined || pasteImgItem.hidden || pasteImgItem.disabled, '纯文本剪贴板时不应出现可用的「粘贴图片」');
      await waitToastGone(h);
      await h.cdp.shot(path.join(SHOTS, '04-context-menu.png'));

      await pressEsc(h);
      assert((await contextMenuState(h)).hidden, 'Escape 应关闭右键菜单');

      // 无选区 → 剪切/复制禁用
      await h.cdp.eval(`(() => { const i = document.getElementById('input'); i.focus(); i.setSelectionRange(8, 8); return true; })()`);
      await rightClickAt(h, inputRect.x, inputRect.y);
      await h.cdp.waitFor(`(() => { const m = document.getElementById('inputCtxMenu'); return !!(m && !m.hidden); })()`, { timeout: 2500, label: '右键菜单再次出现' });
      st = await contextMenuState(h);
      assert(st.items.find((i) => i.cmd === 'cut').disabled, '无选区时「剪切」应禁用');
      assert(st.items.find((i) => i.cmd === 'copy').disabled, '无选区时「复制」应禁用');
      // 点击菜单外关闭
      const msgBox = await centerOf(h, '#messages');
      await h.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: msgBox.x, y: msgBox.y, button: 'left', buttons: 1, clickCount: 1 });
      await h.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: msgBox.x, y: msgBox.y, button: 'left', buttons: 0, clickCount: 1 });
      await sleep(180);
      assert((await contextMenuState(h)).hidden, '点击菜单外应关闭右键菜单');
      return { labels };
    });

    await h.check('TC-INPUT-006 右键菜单「粘贴」：在光标处插入文本并保留前后文', async () => {
      setClipboardText('粘贴内容');
      await h.setInput('#input', '前面后面');
      // 覆盖真实右键点击定位光标的变量：用 contextmenu 事件保留在「前」与「后」之间的光标，验证命令在光标处插入
      await openCtxViaEvent(h, 2, 2);
      await h.click('#inputCtxMenu .ctx-item[data-cmd="paste"]');
      await h.cdp.waitFor(`document.getElementById('input').value === '前面粘贴内容后面'`, { timeout: 3000, interval: 80, label: '右键粘贴插入到光标处' });
      assert((await contextMenuState(h)).hidden, '点击粘贴后菜单应关闭');
      const focused = await h.cdp.eval(`document.activeElement && document.activeElement.id`);
      assert.strictEqual(focused, 'input', '粘贴后焦点应回到输入框');
      await h.cdp.shot(path.join(SHOTS, '05-context-pasted.png'));
      return { value: '前面粘贴内容后面', focused };
    });

    await h.check('TC-INPUT-007 剪贴板图片 Ctrl+V：生成图片附件且不写入文本', async () => {
      await resetComposer(h);
      await h.setInput('#input', '先写一句');
      setClipboardImage(h.files.png);
      await h.cdp.eval(`(() => { const i = document.getElementById('input'); i.focus(); const n = i.value.length; i.setSelectionRange(n, n); return true; })()`);
      await pressCtrlV(h);
      const chips = await waitChips(h, 1, 6000);
      const chip = chips.chips[0];
      assert(/is-image/.test(chip.cls), '粘贴图片应生成图片附件 chip');
      assert(/^粘贴图片-\d{8}-\d{6}(-\d+)?\.png$/.test(chip.name), `粘贴图片命名不符: ${chip.name}`);
      assert(chip.thumb.startsWith('data:image/png;base64,'), '粘贴图片缩略图应为 data:image/png');
      const val = await h.cdp.eval(`document.getElementById('input').value`);
      assert.strictEqual(val, '先写一句', `图片粘贴不应改动已输入文本，实际: ${val}`);
      const toastText = await waitToast(h, '已添加 1 个附件（图片 1 张）');
      const persisted = fs.readdirSync(path.join(h.userData, 'chat-images')).filter((f) => /^img_.*\.png$/.test(f));
      assert(persisted.length >= 1, '粘贴图片应落盘到 userData/chat-images');
      await waitToastGone(h);
      await h.cdp.shot(path.join(SHOTS, '06-clipboard-image-pasted.png'));
      return { chip: chip.name, toast: toastText, persisted: persisted.length, textPreserved: val };
    });

    await h.check('TC-INPUT-008 剪贴板图片右键菜单「粘贴图片」：同样生成图片附件', async () => {
      await resetComposer(h);
      await waitToastGone(h);
      setClipboardImage(h.files.png);
      await h.cdp.eval(`(() => { const i = document.getElementById('input'); i.focus(); i.setSelectionRange(0, 0); return true; })()`);
      await rightClickAt(h, inputRect.x, inputRect.y);
      await h.cdp.waitFor(`(() => { const m = document.getElementById('inputCtxMenu'); return !!(m && !m.hidden); })()`, { timeout: 3000, label: '右键菜单出现（图片剪贴板）' });
      const st = await contextMenuState(h);
      const pasteImg = st.items.find((i) => i.cmd === 'paste-image');
      assert(pasteImg && !pasteImg.hidden && !pasteImg.disabled, `图片剪贴板应显示可用的「粘贴图片」项: ${JSON.stringify(st.items)}`);
      assert(pasteImg.text.includes('粘贴图片'), '菜单项文案应含「粘贴图片」');
      await h.cdp.shot(path.join(SHOTS, '07-context-image-menu.png'));
      await h.click('#inputCtxMenu .ctx-item[data-cmd="paste-image"]');
      const chips = await waitChips(h, 1, 6000);
      assert(/is-image/.test(chips.chips[0].cls), '右键粘贴图片应生成图片附件 chip');
      assert(/^粘贴图片-/.test(chips.chips[0].name), `右键粘贴图片命名不符: ${chips.chips[0].name}`);
      return { chip: chips.chips[0].name };
    });

    await h.check('TC-INPUT-009 发送带粘贴图片的消息：请求含 image_url 且气泡显示图片', async () => {
      // 复用上一条留下的 1 个粘贴图片附件
      await h.setInput('#input', '请看这张截图');
      const reqBefore = h.mockState.requests.length;
      await h.click('#btnSend');
      const start = Date.now();
      while (h.mockState.requests.length <= reqBefore && Date.now() - start < 8000) await sleep(100);
      assert(h.mockState.requests.length > reqBefore, '未向 Mock /v1/chat/completions 发出请求');
      const req = h.mockState.requests[h.mockState.requests.length - 1];
      const msgs = (req.body && req.body.messages) || [];
      const last = msgs[msgs.length - 1] || {};
      const parts = Array.isArray(last.content) ? last.content : [];
      const imgPart = parts.find((p) => p && p.type === 'image_url');
      const textPart = parts.find((p) => p && p.type === 'text');
      assert(imgPart, `请求最后一条消息应包含 image_url 分段，实际: ${JSON.stringify(parts).slice(0, 300)}`);
      assert(/^data:image\/png;base64,/.test(imgPart.image_url.url), 'image_url 应为 data:image/png URL');
      assert(textPart && textPart.text.includes('请看这张截图'), '请求应包含文本内容');
      assert.strictEqual((await h.cdp.eval(chipsExpr())).chips.length, 0, '发送后附件区应清空');
      await h.cdp.waitFor(`Array.from(document.querySelectorAll('#msgStream img')).some((im) => (im.getAttribute('src') || '').startsWith('data:image'))`, { timeout: 6000, label: '用户消息气泡显示图片' });
      await waitToastGone(h);
      await h.cdp.shot(path.join(SHOTS, '08-sent-with-image.png'));
      return { contentTypes: parts.map((p) => p.type), imgUrlLen: imgPart.image_url.url.length };
    });

    await h.check('TC-INPUT-010 非聊天页（模型页）拖入图片：不出现聊天遮罩、不添加附件、不跳转', async () => {
      await resetComposer(h);
      await h.click('#navModels');
      await sleep(350);
      const stage = await centerOf(h, '#chatPanel');
      const before = await h.cdp.eval('location.href');
      let overlayShown = false;
      await dragFilesTo(h, [h.files.png], stage.x, stage.y, {
        onOverlay: async () => { overlayShown = await h.cdp.eval(overlayVisibleExpr()); }
      });
      assert(!overlayShown, '模型页拖入时不应显示聊天投放遮罩');
      assert.strictEqual((await h.cdp.eval(chipsExpr())).chips.length, 0, '模型页拖入不应产生聊天附件');
      assert.strictEqual(await h.cdp.eval('location.href'), before, '模型页拖入后页面不应跳转');
      await h.click('#navChat');
      await sleep(300);
      return { overlayShown };
    });

    await h.check('TC-INPUT-011 附件区达到 6 个上限后继续粘贴图片：拦截并提示上限', async () => {
      await resetComposer(h);
      // 用拖拽快速塞入 6 张不同名的图片副本，再粘贴第 7 张
      const extra = [];
      for (let i = 1; i <= 6; i++) {
        const p = path.join(h.dataDir, `批量-${i}.png`);
        fs.copyFileSync(h.files.png, p);
        extra.push(p);
      }
      await dragFilesTo(h, extra, composer.x, composer.y);
      await waitChips(h, 6, 8000);
      setClipboardImage(h.files.png);
      await h.cdp.eval(`(() => { const i = document.getElementById('input'); i.focus(); return true; })()`);
      await pressCtrlV(h);
      const toastText = await waitToast(h, '最多添加 6 个附件');
      assert((await h.cdp.eval(chipsExpr())).chips.length === 6, '超过上限后附件数应保持 6');
      await clearChips(h);
      return { toast: toastText };
    });

    await h.check('TC-INPUT-012 右键菜单「复制 / 剪切 / 全选」真实执行并回写剪贴板', async () => {
      await resetComposer(h);
      await waitToastGone(h);
      await h.setInput('#input', 'ABCDEF');

      await openCtxViaEvent(h, 1, 4);
      await h.click('#inputCtxMenu .ctx-item[data-cmd="copy"]');
      await waitClipboardText('BCD');
      assert.strictEqual(await h.cdp.eval('document.getElementById("input").value'), 'ABCDEF', '复制不应改动输入内容');
      const selAfterCopy = await h.cdp.eval(`(() => { const i = document.getElementById('input'); return [i.selectionStart, i.selectionEnd]; })()`);
      assert.deepStrictEqual(selAfterCopy, [1, 4], '复制后应保留原选区');

      await openCtxViaEvent(h, 1, 4);
      await h.click('#inputCtxMenu .ctx-item[data-cmd="cut"]');
      await h.cdp.waitFor(`document.getElementById('input').value === 'AEF'`, { timeout: 3000, interval: 80, label: '剪切后输入框只剩 AEF' });
      await waitClipboardText('BCD');

      await openCtxViaEvent(h, 1, 1);
      await h.click('#inputCtxMenu .ctx-item[data-cmd="paste"]');
      await h.cdp.waitFor(`document.getElementById('input').value === 'ABCDEF'`, { timeout: 3000, interval: 80, label: '右键粘贴恢复 ABCDEF' });

      await h.setInput('#input', '全选我');
      await openCtxViaEvent(h, 0, 0);
      await h.click('#inputCtxMenu .ctx-item[data-cmd="select-all"]');
      const sel = await h.cdp.eval(`(() => { const i = document.getElementById('input'); return { active: document.activeElement && document.activeElement.id, s: i.selectionStart, e: i.selectionEnd, v: i.value }; })()`);
      assert.strictEqual(sel.active, 'input', '全选后焦点应在输入框');
      assert.strictEqual(sel.s, 0, '全选起点应为 0');
      assert.strictEqual(sel.e, 3, '全选终点应为文本长度');
      await h.setInput('#input', '');
      return { copy: 'BCD', cutThenPaste: 'ABCDEF', selectAll: [sel.s, sel.e] };
    });
  } catch (e) {
    h.results.push({ name: 'HARNESS', status: 'failed', durationMs: 0, detail: (e && e.stack) || String(e) });
    console.error('HARNESS FAIL:', e);
  } finally {
    h.finishedAt = new Date().toISOString();
    await h.closeWindow();
    if (server) await new Promise((r) => server.close(r));
    await h.cleanup();
  }

  const summary = {
    suite: 'v4.1.0-input-experience',
    startedAt: h.startedAt,
    finishedAt: h.finishedAt,
    total: h.results.length,
    passed: h.results.filter((r) => r.status === 'passed').length,
    failed: h.results.filter((r) => r.status === 'failed').length,
    exceptions: h.anyExceptions,
    consoleErrors: h.anyConsoleErrors,
    results: h.results
  };
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(summary, null, 2), 'utf8');
  console.log(`\n[v4.1.0 input E2E] ${summary.passed}/${summary.total} passed, ${summary.failed} failed, exceptions=${summary.exceptions.length}, consoleErrors=${summary.consoleErrors.length}`);
  console.log(`report: ${OUT_FILE}`);
  process.exit(summary.failed || summary.exceptions.length || summary.consoleErrors.length ? 1 : 0);
}

run();