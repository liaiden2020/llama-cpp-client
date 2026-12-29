'use strict';
/**
 * v3.6.2 TC-CHAT-005 图片附件校验边界 隔离 E2E
 *   A 非法魔数伪装图片 fake.png（内容 "hello"）→ 拒绝并 toast 中文原因、不进待发列表
 *   B 超限大图 big-11mb.png（11,534,336 字节 > 10MB）→ 拒绝并 toast 中文原因、不进待发列表
 *   C 合法 BMP + GIF → 均可加入待发列表（缩略图/名称/大小），发送后请求 content 数组含 text + 2×image_url(data URL)
 *   D 视觉能力未知模型（/v1/models 无 architecture 字段）→ 观察行为：不拦截，允许添加
 *   E 混合选择 ok.bmp + fake.png → 合法项加入、非法项被拒（观察：被拒原因不单独提示）
 * 每次「选择文件」需要独立进程：用 LLAMA_PICK_FILES 注入本次要“选中”的路径，每个会话独立 userData / 随机端口。
 * 输出：qa-results/v3.6.2/tc-chat-005/results.json + shots/*.png
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const QAROOT = path.resolve(ROOT, '..', 'qa-results', 'v3.6.2', 'tc-chat-005');
const SHOTS = path.join(QAROOT, 'shots');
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

// 1x1 透明 GIF（GIF89a）
const GIF_1PX = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
// 1x1 24 位 BMP（'BM' 头 + 54 字节头 + 4 字节像素）
function makeBmp1px() {
  const buf = Buffer.alloc(58);
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(58, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(1, 18);
  buf.writeInt32LE(1, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(4, 34);
  buf[54] = 0x00; buf[55] = 0xff; buf[56] = 0x00;
  return buf;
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
          { id: 'VisModel', object: 'model', created: 1700000000, owned_by: 'mock', status: { value: 'loaded' }, architecture: { input_modalities: ['text', 'image'] }, meta: { n_ctx: 16384 } },
          { id: 'UnknownModel', object: 'model', created: 1700000000, owned_by: 'mock', status: { value: 'loaded' }, meta: { n_ctx: 16384 } }
        ]
      });
    }
    if (req.method === 'GET' && (u.pathname === '/props' || u.pathname === '/v1/props')) return sendJson(200, { default_generation_settings: { n_ctx: 16384 } });
    if (req.method === 'POST' && (u.pathname === '/models/load' || u.pathname === '/v1/models/load' || u.pathname === '/models/unload' || u.pathname === '/v1/models/unload')) {
      let raw = '';
      req.on('data', (c) => { raw += c; });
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
        const text = '收到图片。';
        const chunks = [];
        for (let i = 0; i < text.length; i += 2) chunks.push({ delta: { content: text.slice(i, i + 2) } });
        chunks.push({ delta: {}, timings: { predicted_per_second: 24.6, prompt_per_second: 55, predicted_n: 12, prompt_n: 320 } });
        chunks.push({ delta: {}, finishReason: 'stop' });
        let ci = 0;
        const tick = () => {
          if (res.writableEnded || res.destroyed) return;
          if (ci >= chunks.length) { res.write('data: [DONE]\n\n'); res.end(); return; }
          const c = chunks[ci++];
          const payload = { id: 'chatcmpl-chat005', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model || 'VisModel', choices: [{ index: 0, delta: c.delta || {}, finish_reason: c.finishReason || null }] };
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
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v362-chat005-'));
    this.modelsDir = path.join(this.base, 'models');
    this.dataDir = path.join(this.base, 'data');
    fs.mkdirSync(this.modelsDir, { recursive: true });
    fs.mkdirSync(this.dataDir, { recursive: true });
    writeFakeGguf(path.join(this.modelsDir, 'VisModel.gguf'), { name: 'VisModel', arch: 'qwen4', template: QWEN4_TEMPLATE });
    writeFakeGguf(path.join(this.modelsDir, 'UnknownModel.gguf'), { name: 'UnknownModel', arch: 'qwen4', template: QWEN4_TEMPLATE });
    // 测试数据
    this.files = {
      fakePng: path.join(this.dataDir, 'fake.png'),
      bigPng: path.join(this.dataDir, 'big-11mb.png'),
      okBmp: path.join(this.dataDir, 'ok.bmp'),
      okGif: path.join(this.dataDir, 'ok.gif')
    };
    fs.writeFileSync(this.files.fakePng, Buffer.from('hello', 'utf8'));
    const big = Buffer.alloc(11534336, 0);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(big, 0);
    fs.writeFileSync(this.files.bigPng, big);
    fs.writeFileSync(this.files.okBmp, makeBmp1px());
    fs.writeFileSync(this.files.okGif, GIF_1PX);
    this.mockState = { requests: [], warmRequests: [] };
    this.cdp = null;
    this.proc = null;
    this.results = [];
    this.obs = {};
    this.anyExceptions = [];
    this.anyConsoleErrors = [];
    this.llamaPort = 0;
    this.userData = '';
    this.startedAt = '';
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
        diag = await this.cdp.eval(`JSON.stringify({toast:(document.getElementById('toast')?.textContent||'').trim(),toastShow:document.getElementById('toast')?.classList.contains('is-show'),chips:document.querySelectorAll('#attachRow .attach-chip').length,attachHidden:document.getElementById('attachRow')?.hidden,msgs:document.querySelectorAll('.msg-assistant').length,streaming:!!document.querySelector('.msg-assistant.is-streaming')})`);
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
  async launchSession(name, pickFiles) {
    this.llamaPort = await getFreePort();
    this.userData = path.join(this.base, 'userData-' + name);
    fs.mkdirSync(this.userData, { recursive: true });
    this.writeSettings();
    this.mockState = { requests: [], warmRequests: [] };
    const portFile = path.join(this.userData, 'DevToolsActivePort');
    try { if (fs.existsSync(portFile)) fs.unlinkSync(portFile); } catch {}
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    env.LLAMA_PICK_FILES = JSON.stringify(pickFiles);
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

async function waitNode(fn, timeout = 10000, interval = 80) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (fn()) return true;
    await sleep(interval);
  }
  throw new Error('等待超时(Node 侧条件): ' + String(fn).slice(0, 140));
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

/** 启动 Mock 服务并在聊天页选好模型 */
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

function chipsExpr() {
  return `(() => ({ rowHidden: !!document.getElementById('attachRow')?.hidden, chips: Array.from(document.querySelectorAll('#attachRow .attach-chip')).map((c) => ({ cls: c.className, name: (c.querySelector('.attach-name')?.textContent || ''), size: (c.querySelector('.attach-size')?.textContent || ''), thumb: (c.querySelector('img.attach-thumb')?.getAttribute('src') || '').slice(0, 34), hasRemove: !!c.querySelector('.attach-x') })) }))()`;
}

function summarizeBody(body) {
  const msgs = (body && body.messages) || [];
  const last = msgs[msgs.length - 1] || {};
  const content = last.content;
  if (Array.isArray(content)) {
    return content.map((p) => (p.type === 'text' ? { type: 'text', text: String(p.text || '').slice(0, 40) } : { type: p.type, urlPrefix: String((p.image_url && p.image_url.url) || '').slice(0, 32), urlLen: String((p.image_url && p.image_url.url) || '').length }));
  }
  return [{ type: 'string', text: String(content || '').slice(0, 80) }];
}

async function run() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const h = new Harness();
  h.startedAt = new Date().toISOString();
  let server = null;
  try {
    const F = h.files;

    // ============================================================
    // A 非法魔数伪装图片
    // ============================================================
    await h.launchSession('a', [F.fakePng]);
    server = await startMockServer(h.llamaPort, h.mockState);
    await boot(h, server, 'VisModel');
    await h.check('A 非法魔数伪装图片 fake.png（内容文本 hello）→ 拒绝并 toast 中文原因、不进入待发列表', async () => {
      await h.click('#btnAttach');
      const toast = await waitToast(h, '未添加');
      await sleep(150);
      const t = await h.cdp.eval(toastExpr());
      const chips = await h.cdp.eval(chipsExpr());
      h.obs.a = { toast: t, chips };
      await h.cdp.shot(path.join(SHOTS, '01-fake-png-rejected.png'));
      assert(/没有可添加的图片、视频或文本文件；另有 1 个未添加：fake\.png：图片格式无效或不受支持/.test(t.text), '假图片拒绝原因应明确，实际: ' + t.text);
      assert(t.show, 'toast 应处于显示态');
      assert.equal(chips.chips.length, 0, `待发列表应为空: ${JSON.stringify(chips.chips)}`);
      assert.equal(chips.rowHidden, true, '附件栏应保持隐藏');
      return `toast「${t.text}」；待发列表 ${chips.chips.length} 项（附件栏 hidden=${chips.rowHidden}）`;
    });
    server.close(); server = null; await h.closeWindow();

    // ============================================================
    // B 超限大图
    // ============================================================
    await h.launchSession('b', [F.bigPng]);
    server = await startMockServer(h.llamaPort, h.mockState);
    await boot(h, server, 'VisModel');
    await h.check('B 超限大图 big-11mb.png（11,534,336 字节）→ 拒绝并 toast「图片超过 10 MB 上限」、不进入待发列表', async () => {
      await h.click('#btnAttach');
      const toast = await waitToast(h, '未添加');
      await sleep(150);
      const t = await h.cdp.eval(toastExpr());
      const chips = await h.cdp.eval(chipsExpr());
      h.obs.b = { toast: t, chips, fileSize: fs.statSync(F.bigPng).size };
      await h.cdp.shot(path.join(SHOTS, '02-big-11mb-rejected.png'));
      assert(/没有可添加的图片、视频或文本文件；另有 1 个未添加：big-11mb\.png：图片超过 10 MB 上限/.test(t.text), '超限大图拒绝原因应明确，实际: ' + t.text);
      assert(t.show, 'toast 应处于显示态');
      assert.equal(chips.chips.length, 0, `待发列表应为空: ${JSON.stringify(chips.chips)}`);
      assert.equal(chips.rowHidden, true, '附件栏应保持隐藏');
      return `文件 ${fs.statSync(F.bigPng).size} 字节；toast「${t.text}」；待发列表 ${chips.chips.length} 项`;
    });
    server.close(); server = null; await h.closeWindow();

    // ============================================================
    // C 合法 BMP + GIF：可添加并随消息发送
    // ============================================================
    await h.launchSession('c', [F.okBmp, F.okGif]);
    server = await startMockServer(h.llamaPort, h.mockState);
    await boot(h, server, 'VisModel');
    await h.check('C 合法 BMP + GIF：均可加入待发列表（图片徽标/缩略图），发送后请求 content 含 text + 2×image_url(data URL)', async () => {
      await h.click('#btnAttach');
      const toast = await waitToast(h, '已添加 2 个附件');
      await sleep(250);
      const t = await h.cdp.eval(toastExpr());
      const chips = await h.cdp.eval(chipsExpr());
      h.obs.c = { toast: t, chips };
      await h.cdp.shot(path.join(SHOTS, '03-bmp-gif-attached.png'));
      assert.equal(t.text, '已添加 2 个附件（图片 2 张），发送时会随消息一起提交');
      assert.equal(chips.chips.length, 2, `应有 2 个附件 Chip: ${JSON.stringify(chips.chips)}`);
      assert.equal(chips.rowHidden, false, '附件栏应显示');
      assert.equal(chips.chips[0].name, 'ok.bmp');
      assert.equal(chips.chips[1].name, 'ok.gif');
      assert(chips.chips[0].cls.includes('is-image') && chips.chips[1].cls.includes('is-image'), `应为图片类型 Chip: ${JSON.stringify(chips.chips.map((x) => x.cls))}`);
      assert(chips.chips[0].thumb.startsWith('data:image/bmp;base64,'), `BMP 缩略图 data URL 应以 data:image/bmp;base64, 开头: ${chips.chips[0].thumb}`);
      assert(chips.chips[1].thumb.startsWith('data:image/gif;base64,'), `GIF 缩略图 data URL 应以 data:image/gif;base64, 开头: ${chips.chips[1].thumb}`);

      await h.setInput('#input', '请看这两张图');
      await h.click('#btnSend');
      await waitNode(() => h.mockState.requests.length >= 1, 10000);
      await h.cdp.waitFor(`!document.querySelector('.msg-assistant.is-streaming') && !!document.querySelector('.msg-assistant .msg-actions')`, { timeout: 12000, interval: 80, label: '回复完成' });
      await sleep(350);
      const req = h.mockState.requests[0];
      const summary = summarizeBody(req.body);
      const ui = await h.cdp.eval(`(() => { const u = document.querySelector('.msg-user'); return { userImgs: document.querySelectorAll('.msg-user .msg-images .msg-image-item img').length, userText: (u?.querySelector('.msg-bubble')?.innerText || '').trim().slice(0, 30), chipsAfterSend: document.querySelectorAll('#attachRow .attach-chip').length, attachHiddenAfterSend: !!document.getElementById('attachRow')?.hidden, replyText: (document.querySelector('.msg-assistant .msg-content')?.innerText || '').trim() }; })()`);
      const lastContent = ((req.body.messages || [])[ (req.body.messages || []).length - 1 ] || {}).content;
      h.obs.c.send = { requestSummary: summary, ui, msgRoles: (req.body.messages || []).map((m) => m.role) };
      await h.cdp.shot(path.join(SHOTS, '04-bmp-gif-sent.png'));
      assert.equal(h.mockState.requests.length, 1, '应只发出 1 次对话请求');
      assert(Array.isArray(lastContent), `带图消息的 content 应为数组: ${JSON.stringify(summary)}`);
      assert.equal(lastContent.length, 3, `应为 text + 2 张图片共 3 个 part: ${JSON.stringify(summary)}`);
      assert(lastContent[0].type === 'text' && lastContent[0].text === '请看这两张图', `第一个 part 应为提问文本: ${JSON.stringify(lastContent[0])}`);
      assert(lastContent[1].type === 'image_url' && lastContent[1].image_url.url.startsWith('data:image/bmp;base64,'), `第二个 part 应为 BMP data URL: ${JSON.stringify(summary[1])}`);
      assert(lastContent[2].type === 'image_url' && lastContent[2].image_url.url.startsWith('data:image/gif;base64,'), `第三个 part 应为 GIF data URL: ${JSON.stringify(summary[2])}`);
      assert.equal(ui.userImgs, 2, `用户气泡应显示 2 张图片: ${JSON.stringify(ui)}`);
      assert.equal(ui.chipsAfterSend, 0, `发送后待发列表应清空: ${JSON.stringify(ui)}`);
      assert.equal(ui.attachHiddenAfterSend, true, '发送后附件栏应隐藏');
      assert(ui.replyText.includes('收到图片。'), `应收到回复: ${JSON.stringify(ui.replyText)}`);
      return `Chips=[ok.bmp(图片), ok.gif(图片)] → 发送；请求 content parts=${summary.map((x) => x.type).join('+')}；data URL 前缀=${summary.slice(1).map((x) => x.urlPrefix).join(' , ')}；用户气泡显示 ${ui.userImgs} 张图；发送后待发列表 ${ui.chipsAfterSend} 项；回复「${ui.replyText}」`;
    });
    server.close(); server = null; await h.closeWindow();

    // ============================================================
    // D 视觉能力未知模型（无 architecture 字段）
    // ============================================================
    await h.launchSession('d', [F.okGif]);
    server = await startMockServer(h.llamaPort, h.mockState);
    await boot(h, server, 'UnknownModel');
    await h.check('D 视觉能力未知模型（/v1/models 无 architecture 字段）：不拦截，允许添加图片（观察项）', async () => {
      const menuInfo = await h.cdp.eval(`(() => { const b = document.getElementById('btnModelPicker'); return { title: b?.title || '', text: (b?.innerText || '').trim().slice(0, 40) }; })()`);
      await h.click('#btnAttach');
      const toast = await waitToast(h, '已添加 1 个附件');
      await sleep(200);
      const t = await h.cdp.eval(toastExpr());
      const chips = await h.cdp.eval(chipsExpr());
      h.obs.d = { menuInfo, toast: t, chips };
      await h.cdp.shot(path.join(SHOTS, '05-unknown-vision-attached.png'));
      assert.equal(t.text, '已添加 1 个附件（图片 1 张），发送时会随消息一起提交');
      assert.equal(chips.chips.length, 1, `视觉未知模型应允许添加图片: ${JSON.stringify(chips.chips)}`);
      return `模型选择器标题「${menuInfo.title}」；toast「${t.text}」；待发列表 ${chips.chips.length} 项（未拦截）`;
    });
    server.close(); server = null; await h.closeWindow();

    // ============================================================
    // E 混合选择：ok.bmp + fake.png
    // ============================================================
    await h.launchSession('e', [F.okBmp, F.fakePng]);
    server = await startMockServer(h.llamaPort, h.mockState);
    await boot(h, server, 'VisModel');
    await h.check('E 混合选择 ok.bmp + fake.png：合法项被加入、非法项被拒并在 toast 中提示被拒文件与原因（v3.6.3 修复观察项②）', async () => {
      await h.click('#btnAttach');
      const toast = await waitToast(h, '已添加 1 个附件');
      await sleep(200);
      const t = await h.cdp.eval(toastExpr());
      const chips = await h.cdp.eval(chipsExpr());
      h.obs.e = { toast: t, chips, rejectedReasonShown: /格式无效|不受支持|fake\.png/.test(t.text) };
      await h.cdp.shot(path.join(SHOTS, '06-mixed-pick.png'));
      assert.equal(chips.chips.length, 1, `只应加入合法项: ${JSON.stringify(chips.chips)}`);
      assert.equal(chips.chips[0].name, 'ok.bmp');
      assert.equal(t.text, '已添加 1 个附件（图片 1 张），发送时会随消息一起提交；另有 1 个未添加：fake.png：图片格式无效或不受支持（仅支持 PNG / JPG / WebP / GIF / BMP）');
      assert.equal(t.show, true, 'toast 应处于显示态');
      assert(/fake\.png/.test(t.text) && /图片格式无效或不受支持/.test(t.text), `toast 应提示被拒文件与原因: ${t.text}`);
      return `待发列表=[${chips.chips.map((x) => x.name).join(',')}]；toast「${t.text}」；被拒原因是否提示=${/格式无效|不受支持|fake\.png/.test(t.text)}`;
    });
    server.close(); server = null; await h.closeWindow();

    await h.check('Z 各会话无页面异常与未捕获错误', async () => {
      assert.equal(h.anyExceptions.length, 0, `页面异常: ${h.anyExceptions.join(' | ')}`);
      assert.equal(h.anyConsoleErrors.length, 0, `控制台错误: ${h.anyConsoleErrors.join(' | ')}`);
      return 'exceptions=0, consoleErrors=0';
    });

    const passed = h.results.filter((r) => r.status === 'passed').length;
    const failed = h.results.filter((r) => r.status === 'failed').length;
    h.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(QAROOT, 'results.json'), JSON.stringify({
      suite: 'test-e2e-v362-chat-image-boundary.js',
      startedAt: h.startedAt,
      finishedAt: h.finishedAt,
      node: process.version,
      passed,
      failed,
      results: h.results,
      observations: h.obs
    }, null, 2));
    console.log(`\nv3.6.2 TC-CHAT-005 图片校验边界 E2E: ${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
  } catch (e) {
    console.error('v3.6.2 TC-CHAT-005 E2E 运行失败:', e);
    try {
      fs.writeFileSync(path.join(QAROOT, 'results.json'), JSON.stringify({ suite: 'test-e2e-v362-chat-image-boundary.js', startedAt: h.startedAt, finishedAt: new Date().toISOString(), fatal: String(e && e.stack || e), results: h.results, observations: h.obs }, null, 2));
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

run().catch((e) => { console.error('v3.6.2 TC-CHAT-005 E2E 运行失败:', e); process.exitCode = 1; });