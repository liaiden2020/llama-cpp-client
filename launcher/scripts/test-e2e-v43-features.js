'use strict';
/**
 * v4.3.0 功能修复与优化 E2E（隔离）
 * 覆盖：对话/停止/重新生成/附件边界、视觉模型边界、会话切换、全局搜索、
 * 右键菜单键盘可用性、侧边栏收起/展开、弹窗快捷键隔离、智能体 CRUD、
 * 技能库导入/搜索/移除、模型本地/在线/详情、设置校验、响应式与异常边界。
 *
 * 隔离：临时 userData / modelsDir / 随机端口 / Mock llama + Mock HF；不触碰真实 %APPDATA%\Llama 启动台。
 * 用法：node scripts/test-e2e-v43-features.js [--out=results.json] [--shots=shots]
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
const QAROOT = path.resolve(ROOT, '..', 'qa-results', 'v4.3.0', 'features');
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

// --- PNG 生成 ---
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
  ihdr[8] = 8;
  ihdr[9] = 2;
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
    const dx = u - 0.72;
    const dy = v - 0.32;
    if (dx * dx + dy * dy < 0.018) return [245, 248, 243];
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
          { id: 'VisModel', object: 'model', created: 1700000000, owned_by: 'mock', status: { value: 'loaded' }, architecture: { input_modalities: ['text', 'image'] }, meta: { n_ctx: 16384 } },
          { id: 'TextModel', object: 'model', created: 1700000001, owned_by: 'mock', status: { value: 'loaded' }, architecture: { input_modalities: ['text'] }, meta: { n_ctx: 16384 } }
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
        const msgs = Array.isArray(body.messages) ? body.messages : [];
        const last = msgs[msgs.length - 1] || {};
        const contentText = typeof last.content === 'string' ? last.content : JSON.stringify(last.content || '');
        let reply = '收到，这是测试回复。';
        if (contentText.includes('拖拽进来的文本附件')) reply = '已收到文本附件。';
        else if (contentText.includes('会话甲')) reply = '已收到会话甲。';
        else if (contentText.includes('会话乙')) reply = '已收到会话乙。';
        else if (contentText.includes('重新生成测试')) reply = '重新生成测试回复。';
        const slow = !!state.slow || contentText.includes('慢速长文');
        const text = slow ? '这是一段用于测试停止生成的长回复。'.repeat(40) : reply;
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        const chunks = [];
        for (let i = 0; i < text.length; i += 2) chunks.push({ delta: { content: text.slice(i, i + 2) } });
        chunks.push({ delta: {}, timings: { predicted_per_second: 24.6, prompt_per_second: 55, predicted_n: text.length, prompt_n: 320 } });
        chunks.push({ delta: {}, finishReason: 'stop' });
        let ci = 0;
        let closed = false;
        res.on('close', () => { closed = true; });
        const tick = () => {
          if (closed || res.writableEnded || res.destroyed) return;
          if (ci >= chunks.length) { res.write('data: [DONE]\n\n'); res.end(); return; }
          const c = chunks[ci++];
          const payload = { id: 'chatcmpl-full', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model || 'VisModel', choices: [{ index: 0, delta: c.delta || {}, finish_reason: c.finishReason || null }] };
          if (c.timings) payload.timings = c.timings;
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
          setTimeout(tick, slow ? 55 : 2);
        };
        setTimeout(tick, slow ? 15 : 12);
      });
      return;
    }
    sendJson(404, { error: { message: 'mock route not found: ' + u.pathname } });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

function hfRepoCard(id, extra = {}) {
  return {
    id,
    author: id.split('/')[0],
    name: id.split('/')[1],
    likes: 2345,
    downloads: 98765,
    lastModified: '2026-12-20T08:00:00.000Z',
    createdAt: '2026-12-01T08:00:00.000Z',
    gated: false,
    tags: ['gguf', 'image-text-to-text', 'qwen4'],
    baseModel: 'Qwen/Qwen4',
    cardData: { architecture: 'qwen4' },
    ...extra
  };
}

function startMockHfServer(port, hits) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, `http://127.0.0.1:${port}`);
    hits.push(u.pathname + (u.search || ''));
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    const p = decodeURIComponent(u.pathname);
    if (req.method === 'GET' && p === '/api/models') {
      const q = (u.searchParams.get('search') || '').toLowerCase();
      const items = [
        hfRepoCard('MockLab/Qwen4-Visual-GGUF'),
        hfRepoCard('MockLab/Text-Model-GGUF', { downloads: 1234, likes: 55, tags: ['gguf', 'text-generation'], cardData: { architecture: 'llama' } })
      ];
      return sendJson(200, q ? items.filter((x) => x.id.toLowerCase().includes(q)) : items);
    }
    const treeMatch = /^\/api\/models\/([^/]+\/[^/]+)\/tree\/main$/.exec(p);
    if (req.method === 'GET' && treeMatch) {
      const repo = treeMatch[1];
      const delay = repo === 'SlowLab/SlowRepo-GGUF' ? 2800 : 0;
      const files = repo === 'SlowLab/SlowRepo-GGUF'
        ? [{ type: 'file', path: 'SlowRepo-Q4_K_M.gguf', size: 3141592653 }]
        : repo === 'MockLab/Qwen4-Visual-GGUF'
          ? [{ type: 'file', path: 'Qwen4-Visual-Q4_K_M.gguf', size: 4200000000 }, { type: 'file', path: 'mmproj-Qwen4-Visual-F16.gguf', size: 800000000 }]
          : repo === 'MockLab/Text-Model-GGUF'
            ? [{ type: 'file', path: 'Text-Model-Q4_K_M.gguf', size: 2100000000 }]
            : null;
      if (!files) return sendJson(404, { error: 'not found' });
      return setTimeout(() => sendJson(200, files), delay);
    }
    const detailMatch = /^\/api\/models\/([^/]+\/[^/]+)$/.exec(p);
    if (req.method === 'GET' && detailMatch) {
      const repo = detailMatch[1];
      if (repo === 'SlowLab/SlowRepo-GGUF') {
        return setTimeout(() => sendJson(200, { id: repo, author: 'SlowLab', likes: 9, downloads: 10, lastModified: '2026-12-21T08:00:00.000Z', tags: ['gguf', 'llama'], cardData: { architecture: 'llama' } }), 2800);
      }
      if (repo === 'MockLab/Qwen4-Visual-GGUF' || repo === 'MockLab/Text-Model-GGUF') {
        return sendJson(200, { id: repo, author: repo.split('/')[0], likes: 2345, downloads: 98765, lastModified: '2026-12-20T08:00:00.000Z', tags: repo.includes('Qwen') ? ['gguf', 'qwen4', 'image-text-to-text'] : ['gguf', 'llama'], cardData: { architecture: repo.includes('Qwen') ? 'qwen4' : 'llama' } });
      }
      return sendJson(404, { error: 'not found' });
    }
    return sendJson(404, { error: 'not found' });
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
        if (!/Failed to load resource|ERR_CONNECTION_REFUSED|net::ERR_|status of 400|status of 404|status of 500|Failed to fetch/i.test(txt)) this.consoleErrors.push(txt);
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
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v43-features-'));
    this.modelsDir = path.join(this.base, 'models');
    this.dataDir = path.join(this.base, 'data');
    fs.mkdirSync(this.modelsDir, { recursive: true });
    fs.mkdirSync(this.dataDir, { recursive: true });
    writeFakeGguf(path.join(this.modelsDir, 'VisModel.gguf'), { name: 'VisModel', arch: 'qwen4', template: QWEN4_TEMPLATE });
    writeFakeGguf(path.join(this.modelsDir, 'TextModel.gguf'), { name: 'TextModel', arch: 'llama', template: QWEN4_TEMPLATE });
    this.files = {
      png: path.join(this.dataDir, '白瓷样张.png'),
      txt: path.join(this.dataDir, '备注.txt'),
      pdf: path.join(this.dataDir, '伪装文档.pdf')
    };
    fs.writeFileSync(this.files.png, makeSamplePng());
    fs.writeFileSync(this.files.txt, '拖拽进来的文本附件\n第二行内容\n', 'utf8');
    fs.writeFileSync(this.files.pdf, Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n' + 'A'.repeat(200), 'ascii'));
    this.mockState = { requests: [], warmRequests: [], slow: false };
    this.hfHits = [];
    this.hfPort = 0;
    this.cdp = null;
    this.proc = null;
    this.results = [];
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
      console.log(`  ok  ${name}${detail ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 300) : ''}`);
    } catch (e) {
      let diag = '';
      try {
        diag = await this.cdp.eval(`JSON.stringify({view:document.body.dataset.view,toast:(document.getElementById('toast')?.textContent||'').trim(),toastShow:document.getElementById('toast')?.classList.contains('is-show'),chips:document.querySelectorAll('#attachRow .attach-chip').length,activeConv:document.querySelector('.conv-item.is-active')?.textContent?.trim()||'',modal:{agent:!document.getElementById('agentModal')?.hidden,skill:!document.getElementById('skillModal')?.hidden,repo:!document.getElementById('repoModal')?.hidden},palette:!document.getElementById('searchPalette')?.hidden,url:location.href})`);
        const n = this.results.filter((r) => r.status === 'failed').length + 1;
        await this.cdp.shot(path.join(SHOTS, `fail-${String(n).padStart(2, '0')}.png`));
      } catch (e2) { diag = 'diag-error:' + (e2 && e2.message); }
      const errMsg = (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n       ') : (e.message || String(e))) + ' | diag=' + diag;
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
      hfCustomMirror: `http://127.0.0.1:${this.hfPort}`,
      hfProxy: '',
      netProxy: ''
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
    await sleep(700);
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
    const r = await this.cdp.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) return 'MISSING';
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return 'OK';
    })()`);
    assert(r === 'OK', `找不到输入框 ${sel}`);
  }
}

// ---------------- 系统剪贴板 / 输入辅助 ----------------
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
async function pressKey(h, key, code, vk, { modifiers = 0, text } = {}) {
  const base = { modifiers, key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
  if (text) base.text = text;
  await h.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
  await sleep(35);
  await h.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base, text: undefined });
  await sleep(110);
}
const pressEsc = (h) => pressKey(h, 'Escape', 'Escape', 27);
const pressEnter = (h) => pressKey(h, 'Enter', 'Enter', 13, { text: '\r' });
const pressArrowDown = (h) => pressKey(h, 'ArrowDown', 'ArrowDown', 40);
const pressArrowUp = (h) => pressKey(h, 'ArrowUp', 'ArrowUp', 38);
const pressCtrl = (h, ch) => {
  const map = { k: ['k', 'KeyK', 75], n: ['n', 'KeyN', 78], b: ['b', 'KeyB', 66], ',': [',', 'Comma', 188] };
  const [key, code, vk] = map[ch];
  return pressKey(h, key, code, vk, { modifiers: 2 });
};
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
  const r = await h.cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const b = el.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2, w: b.width, h: b.height, left: b.left, top: b.top, right: b.right, bottom: b.bottom }; })()`);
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
  await sleep(100);
  await dispatchDrag(h, 'dragOver', x, y, data);
  await sleep(180);
  if (onOverlay) await onOverlay();
  await dispatchDrag(h, 'drop', x, y, data);
  await sleep(480);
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
function chipsExpr() {
  return `(() => ({ rowHidden: !!document.getElementById('attachRow')?.hidden, chips: Array.from(document.querySelectorAll('#attachRow .attach-chip')).map((c) => ({ cls: c.className, name: (c.querySelector('.attach-name')?.textContent || ''), size: (c.querySelector('.attach-size')?.textContent || ''), thumb: (c.querySelector('img.attach-thumb')?.getAttribute('src') || '').slice(0, 34) })) }))()`;
}
async function waitChips(h, count, timeout = 6000) {
  await h.cdp.waitFor(`document.querySelectorAll('#attachRow .attach-chip').length === ${count}`, { timeout, interval: 80, label: `附件 chip = ${count}` });
  return h.cdp.eval(chipsExpr());
}
async function clearChips(h) {
  await h.cdp.eval(`(() => { for (let i = 0; i < 12; i++) { const x = document.querySelector('#attachRow .attach-x'); if (!x) break; x.click(); } return true; })()`);
  await sleep(120);
}
async function resetComposer(h) {
  await clearChips(h);
  await h.setInput('#input', '');
  try { await h.cdp.eval(`(() => { const m = document.getElementById('inputCtxMenu'); if (m) m.hidden = true; return true; })()`); } catch {}
  await sleep(60);
}
async function pickModel(h, id) {
  await h.cdp.eval(`(() => { const m = document.getElementById('modelMenu'); if (m && m.hidden) document.getElementById('btnModelPicker').click(); return true; })()`);
  await h.cdp.waitFor(`!document.getElementById('modelMenu').hidden && !!document.querySelector('.m-item[data-model=${JSON.stringify(id)}]')`, { timeout: 6000, label: `模型菜单出现 ${id}` });
  await h.click(`.m-item[data-model=${JSON.stringify(id)}]`);
  await sleep(200);
  await pressEsc(h);
}
async function switchAgentViaMenu(h, id) {
  const cur = await h.cdp.eval(`(() => { const b = document.getElementById('btnAgentChip'); const nameEl = b && b.querySelector('.b-agent-name'); return (nameEl && nameEl.textContent || b && b.textContent || '').trim(); })()`);
  await h.click('#btnAgentChip');
  await h.cdp.waitFor(`!document.getElementById('agentMenu').hidden && !!document.querySelector('.am-item[data-agent=${JSON.stringify(id)}]')`, { timeout: 4000, label: `智能体菜单出现 ${id}` });
  await h.click(`.am-item[data-agent=${JSON.stringify(id)}]`);
  await sleep(260);
  return cur;
}
async function assistantCount(h) {
  return h.cdp.eval(`document.querySelectorAll('#msgStream .msg-assistant').length`);
}
async function waitForNode(predicate, timeout = 6000, label = '条件成立') {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await predicate()) return;
    await sleep(90);
  }
  throw new Error(`等待超时 (${timeout}ms): ${label}`);
}
async function isChatIdle(h, prevAssistantCount = 0) {
  return h.cdp.eval(`(() => {
    const btn = document.getElementById('btnSend');
    return document.querySelectorAll('#msgStream .msg-assistant').length > ${prevAssistantCount}
      && !document.querySelector('#msgStream .msg-assistant.is-streaming')
      && !document.querySelector('.tool-card.is-pending')
      && (!btn || !btn.classList.contains('is-stop'));
  })()`);
}
async function waitChatIdle(h, prevAssistantCount = 0, timeout = 15000) {
  const started = Date.now();
  let stableSince = 0;
  while (Date.now() - started < timeout) {
    const idle = await isChatIdle(h, prevAssistantCount);
    if (idle) {
      if (!stableSince) stableSince = Date.now();
      // 连续空闲 360ms 再放行，避免助手节点已插入但流式状态尚未建立的竞态窗口。
      if (Date.now() - stableSince >= 360) return;
    } else {
      stableSince = 0;
    }
    await sleep(90);
  }
  throw new Error(`等待对话空闲超时（${timeout}ms，prevAssistantCount=${prevAssistantCount}）`);
}
async function sendChat(h, text, { wait = true } = {}) {
  await resetComposer(h);
  const prev = await assistantCount(h);
  await h.setInput('#input', text);
  await h.click('#btnSend');
  if (wait) await waitChatIdle(h, prev);
  return prev;
}
async function waitConvCount(h, n, timeout = 5000) {
  await h.cdp.waitFor(`document.querySelectorAll('#convList .conv-item').length >= ${n}`, { timeout, interval: 100, label: `会话数 >= ${n}` });
  await sleep(160);
}
async function getActiveConv(h) {
  return h.cdp.eval(`(() => { const el = document.querySelector('#convList .conv-item.is-active'); return el ? { id: el.dataset.id, title: (el.querySelector('.conv-title')?.textContent || '').trim() } : null; })()`);
}
async function openPaletteWith(h, query) {
  await h.click('#globalSearchBtn');
  await h.cdp.waitFor(`!document.getElementById('searchPalette').hidden && document.activeElement && document.activeElement.id === 'searchPaletteInput'`, { timeout: 3000, label: '全局搜索面板打开并聚焦输入框' });
  await h.setInput('#searchPaletteInput', query);
  await sleep(180);
}
async function closeAnyOverlay(h) {
  for (let i = 0; i < 4; i++) {
    const st = await h.cdp.eval(`(() => ({ palette: !document.getElementById('searchPalette')?.hidden, run: !document.getElementById('runParamsDrawer')?.hidden, repo: !document.getElementById('repoModal')?.hidden, diag: !document.getElementById('diagModal')?.hidden, agent: !document.getElementById('agentModal')?.hidden, skill: !document.getElementById('skillModal')?.hidden }))()`);
    if (!st.palette && !st.run && !st.repo && !st.diag && !st.agent && !st.skill) return;
    await pressEsc(h);
    await sleep(120);
  }
}

function setClipboardFiles(paths) {
  const adds = paths.map((p) => `$c.Add('${p.replace(/'/g, "''")}')`).join('; ');
  runPowerShell(`Add-Type -AssemblyName System.Windows.Forms; $c=New-Object System.Collections.Specialized.StringCollection; ${adds}; [System.Windows.Forms.Clipboard]::SetFileDropList($c); Start-Sleep -Milliseconds 140`);
}

async function rectOf(h, sel) {
  return h.cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height, right: r.right, bottom: r.bottom }; })()`);
}
async function openInputMenu(h) {
  const r = await centerOf(h, '#input');
  await rightClickAt(h, r.x, r.y);
  await h.cdp.waitFor(`(() => { const m = document.getElementById('inputCtxMenu'); return !!(m && !m.hidden && m.getBoundingClientRect().width > 0); })()`, { timeout: 3000, label: '输入框右键菜单出现' });
}
async function syntheticPaste(h, text) {
  return h.cdp.eval(`(() => {
    const input = document.getElementById('input');
    input.focus();
    const dt = new DataTransfer();
    if (${JSON.stringify(text || '')}) dt.setData('text/plain', ${JSON.stringify(text || '')});
    let ev;
    try { ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }); }
    catch (e) { ev = new Event('paste', { bubbles: true, cancelable: true }); Object.defineProperty(ev, 'clipboardData', { value: dt }); }
    input.dispatchEvent(ev);
    return true;
  })()`);
}
async function syntheticDrag(h, selector, offsetX, offsetY, steps) {
  return h.cdp.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const sx = r.left + ${offsetX}, sy = r.top + ${offsetY};
    const pid = 17;
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: pid, button: 0, buttons: 1, clientX: sx, clientY: sy }));
    for (const [dx, dy] of ${JSON.stringify(steps.map((s) => [s[0], s[1]]))}) {
      window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: pid, button: 0, buttons: 1, clientX: sx + dx, clientY: sy + dy }));
    }
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: pid, button: 0, buttons: 0, clientX: sx + 0, clientY: sy + 0 }));
    return true;
  })()`);
}
async function keyOn(h, selector, key, opts = {}) {
  return h.cdp.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: ${JSON.stringify(key)}, shiftKey: ${!!opts.shift} }));
    return true;
  })()`);
}
async function dblOn(h, selector) {
  return h.cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })); return true; })()`);
}
function lastUserParts(req) {
  const msgs = Array.isArray(req && req.body && req.body.messages) ? req.body.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i] && msgs[i].role === 'user') return msgs[i].content;
  }
  return null;
}
function partsInfo(content) {
  if (!Array.isArray(content)) return { text: String(content || ''), images: 0, imagePrefixes: [] };
  const texts = content.filter((p) => p && p.type === 'text').map((p) => p.text || '').join('\n');
  const imgs = content.filter((p) => p && p.type === 'image_url');
  return { text: texts, images: imgs.length, imagePrefixes: imgs.map((p) => String((p.image_url && p.image_url.url) || '').slice(0, 30)) };
}

async function run() {
  const h = new Harness();
  fs.mkdirSync(SHOTS, { recursive: true });
  let server = null;
  let hfServer = null;
  console.log(`[v4.3.0 features E2E] base=${h.base}`);
  const SOURCE_MP4 = path.resolve(ROOT, '..', 'qa-results', 'v4.3.0', 'fixtures', 'sample.mp4');
  try {
    if (!fs.existsSync(SOURCE_MP4)) throw new Error(`缺少视频夹具 ${SOURCE_MP4}`);
    h.files.video = path.join(h.dataDir, '镜头测试.mp4');
    fs.copyFileSync(SOURCE_MP4, h.files.video);
    h.hfPort = await getFreePort();
    hfServer = await startMockHfServer(h.hfPort, h.hfHits);
    await h.launchSession('main');
    server = await startMockServer(h.llamaPort, h.mockState);
    await h.cdp.eval('window.launcher.start()');
    await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '接管 Mock 服务 running' });
    await sleep(500);
    await h.click('#navChat');
    await sleep(220);
    await pickModel(h, 'VisModel');
    await waitToastGone(h);

    // ================= 左侧栏 =================
    await h.check('TC-V43-001 顶栏左上角收起开关常驻：一键收起 / 展开，聊天区自适应变宽', async () => {
      const before = await h.cdp.eval(`(() => { const first = document.querySelector('.b-top').firstElementChild; const b = document.getElementById('btnSidebarExpand'); const r = b.getBoundingClientRect(); const main = document.querySelector('.b-chatmain').getBoundingClientRect(); return { firstId: first && first.id, label: b.getAttribute('aria-label'), title: b.title, visible: r.width > 0 && r.height > 0, left: r.left, sidebar: document.getElementById('sidebar').getBoundingClientRect().width, main: main.width }; })()`);
      assert.strictEqual(before.firstId, 'btnSidebarExpand', '顶栏最左侧应为侧栏开关');
      assert.strictEqual(before.label, '收起侧栏');
      assert(before.visible && before.left < 60, `开关应可见且位于左上角: ${JSON.stringify(before)}`);
      assert(before.sidebar > 200, `初始侧栏应展开: ${before.sidebar}`);
      await h.click('#btnSidebarExpand');
      await sleep(320);
      const collapsed = await h.cdp.eval(`(() => ({ data: document.body.dataset.sidebar, label: document.getElementById('btnSidebarExpand').getAttribute('aria-label'), sidebarW: document.getElementById('sidebar').getBoundingClientRect().width, mainW: document.querySelector('.b-chatmain').getBoundingClientRect().width, inert: document.getElementById('sidebar').hasAttribute('inert') }))()`);
      assert.strictEqual(collapsed.data, 'collapsed');
      assert.strictEqual(collapsed.label, '展开侧栏');
      assert(collapsed.sidebarW < 1, `收起后侧栏宽度应为 0，实际 ${collapsed.sidebarW}`);
      assert(collapsed.mainW > before.main + before.sidebar * 0.7, `收起后聊天区应自适应变宽: ${before.main} -> ${collapsed.mainW}`);
      assert(collapsed.inert, '收起后侧栏应不可聚焦');
      await h.click('#btnSidebarExpand');
      await sleep(320);
      const reopened = await h.cdp.eval(`(() => ({ data: document.body.dataset.sidebar, label: document.getElementById('btnSidebarExpand').getAttribute('aria-label'), sidebarW: document.getElementById('sidebar').getBoundingClientRect().width, mainW: document.querySelector('.b-chatmain').getBoundingClientRect().width }))()`);
      assert.strictEqual(reopened.data, 'open');
      assert.strictEqual(reopened.label, '收起侧栏');
      assert(reopened.sidebarW > 200 && Math.abs(reopened.mainW - before.main) <= 2, `重新展开应恢复宽度: ${JSON.stringify(reopened)}`);
      // 再次收起时不应把右栏/顶栏弄丢
      await h.cdp.shot(path.join(SHOTS, '01-chat-default.png'));
      return { before, collapsed, reopened };
    });

    await h.check('TC-V43-002 左侧栏竖线拖拽拉宽/拉窄、聊天区联动、键盘与双击复位、切页保持与持久化', async () => {
      const r0 = await rectOf(h, '#sidebar');
      const main0 = await rectOf(h, '.b-chatmain');
      const res0 = await rectOf(h, '#sidebarResizer');
      assert(r0.w >= 200 && r0.w <= 420, `初始侧栏宽异常: ${r0.w}`);
      assert(res0.w >= 5 && res0.w <= 10, `竖线拖拽热区应存在: ${JSON.stringify(res0)}`);
      // 拖宽 +74
      {
        const done = await h.cdp.eval(`(() => {
          const hd = document.getElementById('sidebarResizer');
          const r = hd.getBoundingClientRect();
          const sx = r.left + r.width / 2, sy = r.top + 120;
          hd.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 21, button: 0, buttons: 1, clientX: sx, clientY: sy }));
          const resizing = document.querySelector('.b-body').classList.contains('is-col-resizing');
          window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 21, buttons: 1, clientX: sx + 74, clientY: sy }));
          const mid = { w: document.getElementById('sidebar').getBoundingClientRect().width, main: document.querySelector('.b-chatmain').getBoundingClientRect().width };
          window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 21, clientX: sx + 74, clientY: sy }));
          return { resizing, mid, resizingAfter: document.querySelector('.b-body').classList.contains('is-col-resizing'), stored: localStorage.getItem('llamaLauncher.sidebarWidth.v1') };
        })()`);
        assert(done.resizing, '拖拽中应显示拖拽态 class');
        assert(Math.abs(done.mid.w - (r0.w + 74)) <= 3, `拖宽后侧栏应 +74px: ${r0.w} -> ${done.mid.w}`);
        assert(Math.abs(done.mid.main - (main0.w - 74)) <= 4, `拖宽后聊天区应 -74px: ${main0.w} -> ${done.mid.main}`);
        assert.strictEqual(done.resizingAfter, false, '松开后应移除拖拽态');
        assert(Math.abs(Number(done.stored) - done.mid.w) <= 2, `应持久化宽度 ${done.mid.w}，实际 ${done.stored}`);
        r0.wider = done.mid.w;
      }
      // 拖窄 -34
      const wider = (await rectOf(h, '#sidebar')).w;
      const mainWider = (await rectOf(h, '.b-chatmain')).w;
      await h.cdp.eval(`(() => {
        const hd = document.getElementById('sidebarResizer'); const r = hd.getBoundingClientRect(); const sx = r.left + 3, sy = r.top + 160;
        hd.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 22, button: 0, buttons: 1, clientX: sx, clientY: sy }));
        window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 22, buttons: 1, clientX: sx - 34, clientY: sy }));
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 22, clientX: sx - 34, clientY: sy }));
        return true;
      })()`);
      const narrower = (await rectOf(h, '#sidebar')).w;
      const mainNarrower = (await rectOf(h, '.b-chatmain')).w;
      assert(Math.abs(narrower - (wider - 34)) <= 3, `拖窄后应 -34px: ${wider} -> ${narrower}`);
      assert(Math.abs(mainNarrower - (mainWider + 34)) <= 4, `聊天区应同步 +34px: ${mainWider} -> ${mainNarrower}`);
      // 键盘 ← 16 / Shift+→ 40 / Home 复位
      await keyOn(h, '#sidebarResizer', 'ArrowLeft');
      const afterLeft = (await rectOf(h, '#sidebar')).w;
      assert(Math.abs(afterLeft - (narrower - 16)) <= 3, `← 应 -16px: ${narrower} -> ${afterLeft}`);
      await keyOn(h, '#sidebarResizer', 'ArrowRight', { shift: true });
      const afterShiftRight = (await rectOf(h, '#sidebar')).w;
      assert(Math.abs(afterShiftRight - (afterLeft + 40)) <= 3, `Shift+→ 应 +40px: ${afterLeft} -> ${afterShiftRight}`);
      await keyOn(h, '#sidebarResizer', 'Home');
      await sleep(120);
      const afterHome = (await rectOf(h, '#sidebar')).w;
      assert(Math.abs(afterHome - r0.w) <= 2, `Home 应复位默认宽度: ${afterHome} vs ${r0.w}`);
      // 切页保持 + 双击复位
      await h.cdp.eval(`(() => { const hd = document.getElementById('sidebarResizer'); const r = hd.getBoundingClientRect(); const sx = r.left + 3, sy = r.top + 160; hd.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 23, button: 0, buttons: 1, clientX: sx, clientY: sy })); window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 23, buttons: 1, clientX: sx + 100, clientY: sy })); window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 23, clientX: sx + 100, clientY: sy })); return true; })()`);
      const customW = (await rectOf(h, '#sidebar')).w;
      await h.click('#navModels');
      await sleep(260);
      const modelViewW = (await rectOf(h, '#sidebar')).w;
      assert(Math.abs(modelViewW - customW) <= 2, `切换模型页后侧栏宽度应保持: ${customW} -> ${modelViewW}`);
      await h.click('#navChat');
      await sleep(220);
      await dblOn(h, '#sidebarResizer');
      await sleep(160);
      const resetW = (await rectOf(h, '#sidebar')).w;
      assert(Math.abs(resetW - r0.w) <= 2, `双击竖线应复位默认宽度: ${resetW} vs ${r0.w}`);
      const storedGone = await h.cdp.eval(`localStorage.getItem('llamaLauncher.sidebarWidth.v1')`);
      assert(!storedGone, '双击复位后应清除宽度持久化');
      await h.cdp.shot(path.join(SHOTS, '02-sidebar-reset.png'));
      return { base: r0.w, wider, narrower, afterLeft, afterShiftRight, resetW };
    });

    // ================= 右侧会话工具栏 =================
    await h.check('TC-V43-003 右上四功能迁入右侧栏：归属正确、卡片齐全，收起/展开聊天区自适应', async () => {
      const st = await h.cdp.eval(`(() => {
        const dock = document.getElementById('chatRightDock');
        const acts = ['btnRunParams', 'btnExportChat', 'btnClearChat', 'btnWebui'];
        const inside = acts.every((id) => { const b = document.getElementById(id); const r = b && b.getBoundingClientRect(); return !!(b && dock.contains(b) && r && r.width > 0 && r.height > 0); });
        const r = dock.getBoundingClientRect();
        const main = document.querySelector('.b-chatmain').getBoundingClientRect();
        return { inside, dockW: r.width, mainW: main.width, headActs: Array.from(document.querySelectorAll('.b-chathead-acts > *')).filter((x) => !x.hidden).map((x) => x.id), expandHidden: document.getElementById('btnRightDockExpand').hidden, cards: dock.querySelectorAll('.b-rdock-act').length, collapseVisible: document.getElementById('btnRightDockCollapse').getBoundingClientRect().width > 0, isEmpty: document.querySelector('.b-chatmain').classList.contains('is-empty') };
      })()`);
      assert(st.inside, '四个功能按钮应在右侧栏内并可见');
      assert(Math.abs(st.dockW - 272) <= 4, `右侧栏默认宽应约 272，实际 ${st.dockW}`);
      assert.strictEqual(st.cards, 4, '右侧栏应有 4 个工具按钮');
      assert.strictEqual(st.expandHidden, true, '展开态不应显示「工具栏」展开按钮');
      assert.deepStrictEqual(st.headActs, [], '聊天头部原有四个按钮应已迁移，不再挤占头部');
      const collapsed = await h.cdp.eval(`(() => { document.getElementById('btnRightDockCollapse').click(); return true; })()`);
      await sleep(260);
      const c = await h.cdp.eval(`(() => ({ cls: document.getElementById('viewChat').classList.contains('is-rdock-collapsed'), dockW: document.getElementById('chatRightDock').getBoundingClientRect().width, mainW: document.querySelector('.b-chatmain').getBoundingClientRect().width, expandHidden: document.getElementById('btnRightDockExpand').hidden, expandVisible: document.getElementById('btnRightDockExpand').getBoundingClientRect().width > 0, stored: localStorage.getItem('llamaLauncher.chatRightDockCollapsed.v1'), inert: document.getElementById('chatRightDock').inert }))()`);
      assert(c.cls && c.dockW < 1, `收起后右侧栏宽度应为 0: ${JSON.stringify(c)}`);
      assert(c.mainW > st.mainW + 240, `收起后聊天区应变宽: ${st.mainW} -> ${c.mainW}`);
      assert(!c.expandHidden && c.expandVisible, '收起后聊天头部应出现「工具栏」展开按钮');
      assert.strictEqual(c.stored, '1');
      assert.strictEqual(c.inert, true);
      await h.cdp.shot(path.join(SHOTS, '03-rdock-collapsed.png'));
      await h.click('#btnRightDockExpand');
      await sleep(260);
      const e = await h.cdp.eval(`(() => ({ cls: document.getElementById('viewChat').classList.contains('is-rdock-collapsed'), dockW: document.getElementById('chatRightDock').getBoundingClientRect().width, mainW: document.querySelector('.b-chatmain').getBoundingClientRect().width, expandHidden: document.getElementById('btnRightDockExpand').hidden, stored: localStorage.getItem('llamaLauncher.chatRightDockCollapsed.v1') }))()`);
      assert(!e.cls && Math.abs(e.dockW - st.dockW) <= 3, `展开后右侧栏应恢复: ${JSON.stringify(e)}`);
      assert(Math.abs(e.mainW - st.mainW) <= 3, '展开后聊天区应还原');
      assert(e.expandHidden, '展开后头部按钮应隐藏');
      assert.strictEqual(e.stored, '0');
      return { st, collapsed: c, expanded: e };
    });

    await h.check('TC-V43-004 右侧栏拖拽拉伸/收窄、键盘、复位、持久化，且运行参数可从栏内打开', async () => {
      const d0 = await rectOf(h, '#chatRightDock');
      const m0 = await rectOf(h, '.b-chatmain');
      const hd = await rectOf(h, '#rdockResizer');
      assert(hd.w >= 5, `右侧栏左缘拖拽热区应存在: ${JSON.stringify(hd)}`);
      // 左移 82 → 变宽
      const widen = await h.cdp.eval(`(() => {
        const hd = document.getElementById('rdockResizer'); const r = hd.getBoundingClientRect(); const sx = r.left + r.width / 2, sy = r.top + 150;
        hd.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 31, button: 0, buttons: 1, clientX: sx, clientY: sy }));
        const resizing = document.getElementById('viewChat').classList.contains('is-rdock-resizing');
        window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 31, buttons: 1, clientX: sx - 82, clientY: sy }));
        const mid = { dock: document.getElementById('chatRightDock').getBoundingClientRect().width };
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 31, clientX: sx - 82, clientY: sy }));
        return { resizing, mid, after: document.getElementById('viewChat').classList.contains('is-rdock-resizing'), stored: localStorage.getItem('llamaLauncher.chatRightDockWidth.v1') };
      })()`);
      const d1 = await rectOf(h, '#chatRightDock');
      const m1 = await rectOf(h, '.b-chatmain');
      assert(widen.resizing && !widen.after, '拖拽应切换右侧栏拖拽态');
      assert(Math.abs(d1.w - (d0.w + 82)) <= 3, `左拖 82 应让右栏变宽 ~82: ${d0.w} -> ${d1.w}`);
      assert(Math.abs(m1.w - (m0.w - 82)) <= 4, `右栏变宽时聊天区应变窄: ${m0.w} -> ${m1.w}`);
      assert(Math.abs(Number(widen.stored) - d1.w) <= 2, `应持久化右栏宽度 ${d1.w}，实际 ${widen.stored}`);
      // 右移 30 → 变窄
      await h.cdp.eval(`(() => { const hd = document.getElementById('rdockResizer'); const r = hd.getBoundingClientRect(); const sx = r.left + 3, sy = r.top + 190; hd.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 32, button: 0, buttons: 1, clientX: sx, clientY: sy })); window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 32, buttons: 1, clientX: sx + 30, clientY: sy })); window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 32, clientX: sx + 30, clientY: sy })); return true; })()`);
      const d2 = await rectOf(h, '#chatRightDock');
      const m2 = await rectOf(h, '.b-chatmain');
      assert(Math.abs(d2.w - (d1.w - 30)) <= 3, `右拖 30 应让右栏变窄 ~30: ${d1.w} -> ${d2.w}`);
      assert(Math.abs(m2.w - (m1.w + 30)) <= 4, `右栏变窄时聊天区应变宽: ${m1.w} -> ${m2.w}`);
      // 键盘 ArrowLeft 变宽 16
      await keyOn(h, '#rdockResizer', 'ArrowLeft');
      const d3 = await rectOf(h, '#chatRightDock');
      assert(Math.abs(d3.w - (d2.w + 16)) <= 3, `← 应使右栏 +16px: ${d2.w} -> ${d3.w}`);
      await h.cdp.shot(path.join(SHOTS, '04-rdock-wide.png'));
      // 双击复位
      await dblOn(h, '#rdockResizer');
      await sleep(160);
      const dReset = await rectOf(h, '#chatRightDock');
      assert(Math.abs(dReset.w - d0.w) <= 2, `双击复位右栏默认宽度: ${dReset.w} vs ${d0.w}`);
      // 运行参数可从右栏打开
      await h.click('#btnRunParams');
      await h.cdp.waitFor(`(() => { const d = document.getElementById('runParamsDrawer'); return !!(d && !d.hidden && d.classList.contains('is-open')); })()`, { timeout: 3000, label: '运行参数抽屉打开' });
      await pressEsc(h);
      await sleep(180);
      const closed = await h.cdp.eval(`document.getElementById('runParamsDrawer').hidden || !document.getElementById('runParamsDrawer').classList.contains('is-open')`);
      assert(closed, 'Esc 应关闭运行参数抽屉');
      await waitToastGone(h);
      return { d0: d0.w, wider: d1.w, narrower: d2.w, arrow: d3.w, reset: dReset.w };
    });

    // ================= 技能菜单 =================
    await h.check('TC-V43-005 技能菜单分类默认收起、可展开/收起、搜索自动展开并命中关键词，状态持久化', async () => {
      await h.click('#btnAgentChip');
      await h.cdp.waitFor(`!document.getElementById('agentMenu').hidden && !!document.querySelector('.am-group')`, { timeout: 3000, label: '技能菜单打开' });
      await sleep(160);
      const initial = await h.cdp.eval(`(() => { const groups = Array.from(document.querySelectorAll('#agentMenu .am-group')); const visibleItems = Array.from(document.querySelectorAll('#agentMenu .am-item')).filter((el) => el.getBoundingClientRect().width > 0).length; const search = document.querySelector('#agentMenu .am-search-input'); return { groups: groups.length, collapsed: groups.filter((g) => g.classList.contains('is-collapsed')).length, openBodies: groups.filter((g) => { const b = g.querySelector('.am-group-body'); return b && !b.hidden; }).length, visibleItems, search: !!search, selected: document.querySelector('.am-item.is-current, .am-item[aria-current="true"]')?.dataset.agent || '', stored: localStorage.getItem('llamaLauncher.agentMenuExpanded.v1') }; })()`);
      assert(initial.groups >= 6, `分类组数量不足: ${initial.groups}`);
      assert.strictEqual(initial.collapsed, initial.groups, '打开时所有分类默认收起');
      assert.strictEqual(initial.openBodies, 0, '默认不应有任何展开的分类体');
      assert.strictEqual(initial.visibleItems, 0, '默认收起时不应显示技能条目');
      assert(initial.search, '菜单应有搜索输入框');
      await h.cdp.shot(path.join(SHOTS, '05-skill-menu-collapsed.png'));
      // 展开「dev」分类
      const toggleKey = await h.cdp.eval(`(() => { const t = Array.from(document.querySelectorAll('#agentMenu .am-group-toggle')).find((x) => x.dataset.toggleGroup !== 'common') ; return t ? t.dataset.toggleGroup : ''; })()`);
      assert(toggleKey, '应至少有一个可折叠技能分类');
      await h.click(`#agentMenu .am-group-toggle[data-toggle-group="${toggleKey}"]`);
      await sleep(160);
      const opened = await h.cdp.eval(`(() => { const g = document.querySelector('#agentMenu .am-group[data-group="${toggleKey}"]'); const t = g.querySelector('.am-group-toggle'); const b = g.querySelector('.am-group-body'); return { expanded: t.getAttribute('aria-expanded'), hidden: b.hidden, visibleItems: Array.from(b.querySelectorAll('.am-item')).filter((el) => el.getBoundingClientRect().width > 0).length, stored: localStorage.getItem('llamaLauncher.agentMenuExpanded.v1') }; })()`);
      assert.strictEqual(opened.expanded, 'true');
      assert.strictEqual(opened.hidden, false);
      assert(opened.visibleItems > 0, '展开后该分类内技能应可见');
      assert((opened.stored || '').includes(toggleKey), '展开状态应持久化');
      await h.cdp.shot(path.join(SHOTS, '06-skill-menu-expanded.png'));
      // 再点收起
      await h.click(`#agentMenu .am-group-toggle[data-toggle-group="${toggleKey}"]`);
      await sleep(120);
      const reCollapsed = await h.cdp.eval(`(() => { const g = document.querySelector('#agentMenu .am-group[data-group="${toggleKey}"]'); return { expanded: g.querySelector('.am-group-toggle').getAttribute('aria-expanded'), hidden: g.querySelector('.am-group-body').hidden, stored: localStorage.getItem('llamaLauncher.agentMenuExpanded.v1') }; })()`);
      assert.strictEqual(reCollapsed.expanded, 'false');
      assert.strictEqual(reCollapsed.hidden, true);
      assert(!(reCollapsed.stored || '').includes(toggleKey), '收起后持久化状态应同步移除');
      // 搜索「周报」应自动展开并命中内部沟通写作
      await h.setInput('#agentMenu .am-search-input', '周报');
      await sleep(180);
      const searched = await h.cdp.eval(`(() => { const items = Array.from(document.querySelectorAll('#agentMenu .am-item')).filter((el) => el.getBoundingClientRect().width > 0); return { visible: items.length, names: items.map((x) => (x.querySelector('.am-name')?.textContent || '')), hit: !!document.querySelector('#agentMenu .am-item[data-agent="sk_internal-comms"]') && document.querySelector('#agentMenu .am-item[data-agent="sk_internal-comms"]').getBoundingClientRect().width > 0, bodiesHidden: Array.from(document.querySelectorAll('#agentMenu .am-group-body')).filter((b) => b.hidden).length, empty: !!document.querySelector('#agentMenu .am-empty') }; })()`);
      assert(searched.hit, `搜索「周报」应显示「内部沟通写作」: ${JSON.stringify(searched)}`);
      assert(searched.bodiesHidden === 0, '搜索结果分组应自动展开');
      assert(!searched.empty, '不应显示无结果提示');
      await h.cdp.shot(path.join(SHOTS, '07-skill-menu-search.png'));
      // 搜索没有任何匹配时提示空态
      await h.setInput('#agentMenu .am-search-input', 'zzzz-no-skill-xyz');
      await sleep(160);
      const empty = await h.cdp.eval(`(() => ({ empty: !!document.querySelector('#agentMenu .am-empty'), visibleItems: Array.from(document.querySelectorAll('#agentMenu .am-item')).filter((el) => el.getBoundingClientRect().width > 0).length }))()`);
      assert(empty.empty && empty.visibleItems === 0, '无匹配时应显示空态且不显示条目');
      await pressEsc(h);
      await sleep(160);
      assert(await h.cdp.eval(`document.getElementById('agentMenu').hidden`), 'Esc 应关闭技能菜单');
      return { initial, toggleKey, opened, reCollapsed, searched, empty };
    });

    await h.check('TC-V43-006 聊天关键词自动加载全局技能（周报→内部沟通写作），请求带入技能系统提示词', async () => {
      const chipBefore = await h.cdp.eval(`(document.querySelector('#btnAgentChip .b-agent-name')?.textContent || document.getElementById('btnAgentChip').textContent || '').trim()`);
      assert(/通用助手/.test(chipBefore), `起始应为通用助手，实际 ${chipBefore}`);
      const prevReq = h.mockState.requests.length;
      const prevAsst = await assistantCount(h);
      await resetComposer(h);
      await h.setInput('#input', '帮我写个周报，总结这周的项目进展');
      await h.click('#btnSend');
      await waitForNode(async () => h.mockState.requests.length > prevReq, 6000, '关键词触发并发送请求');
      const req = h.mockState.requests[h.mockState.requests.length - 1];
      const sys = (req.body.messages || []).find((m) => m.role === 'system');
      const chipAfter = await h.cdp.eval(`(document.querySelector('#btnAgentChip .b-agent-name')?.textContent || document.getElementById('btnAgentChip').textContent || '').trim()`);
      assert(/内部沟通写作/.test(chipAfter), `发送后当前技能应自动切换为「内部沟通写作」，实际 ${chipAfter}`);
      assert(sys && typeof sys.content === 'string' && sys.content.length > 40, `请求应带入技能系统提示词，实际: ${sys ? sys.content.slice(0, 40) : '无'}`);
      assert(/周报|内部沟通|进展/.test(sys.content), `系统提示词应属于内部沟通写作技能: ${sys.content.slice(0, 80)}`);
      await waitChatIdle(h, prevAsst);
      const toastTxt = await h.cdp.eval(`(document.getElementById('toast')?.textContent || '')`);
      await waitToastGone(h);
      return { chipBefore, chipAfter, sysLen: sys.content.length, toastTxt };
    });

    await h.check('TC-V43-007 显式 /技能名 从通用助手切换技能，普通句不误触发', async () => {
      // 先从通用助手开始
      await switchAgentViaMenu(h, 'general');
      await sleep(200);
      let chip = await h.cdp.eval(`(document.querySelector('#btnAgentChip .b-agent-name')?.textContent || document.getElementById('btnAgentChip').textContent || '').trim()`);
      assert(/通用助手/.test(chip), `应已切回通用助手，实际 ${chip}`);
      const prevReq = h.mockState.requests.length;
      const prevAsst = await assistantCount(h);
      await resetComposer(h);
      await h.setInput('#input', '/剧本结构 帮我看看这个故事的三幕安排');
      await h.click('#btnSend');
      await waitForNode(async () => h.mockState.requests.length > prevReq, 6000, '显式技能指令发出请求');
      const req = h.mockState.requests[h.mockState.requests.length - 1];
      const sys = (req.body.messages || []).find((m) => m.role === 'system');
      chip = await h.cdp.eval(`(document.querySelector('#btnAgentChip .b-agent-name')?.textContent || document.getElementById('btnAgentChip').textContent || '').trim()`);
      assert(/剧本结构诊断/.test(chip), `/剧本结构 应加载「剧本结构诊断」，实际 ${chip}`);
      assert(sys && sys.content.length > 40, '显式技能请求也应带系统提示词');
      await waitChatIdle(h, prevAsst);
      // 普通句不误触发：切回通用助手后发送普通闲聊
      await switchAgentViaMenu(h, 'general');
      await sleep(200);
      const prevReq2 = h.mockState.requests.length;
      const prevAsst2 = await assistantCount(h);
      await resetComposer(h);
      await h.setInput('#input', '今天天气不错，随便聊聊吧');
      await h.click('#btnSend');
      await waitForNode(async () => h.mockState.requests.length > prevReq2, 6000, '普通句发出请求');
      const req2 = h.mockState.requests[h.mockState.requests.length - 1];
      const sys2 = (req2.body.messages || []).find((m) => m.role === 'system');
      const chip2 = await h.cdp.eval(`(document.querySelector('#btnAgentChip .b-agent-name')?.textContent || document.getElementById('btnAgentChip').textContent || '').trim()`);
      assert(/通用助手/.test(chip2), `普通句不应自动切换技能，实际 ${chip2}`);
      assert(!sys2 || !/剧本|周报|内部沟通|三幕/.test(sys2.content || ''), `普通句不应注入技能系统提示词: ${sys2 && sys2.content.slice(0, 80)}`);
      await waitChatIdle(h, prevAsst2);
      await waitToastGone(h);
      return { explicitChip: chip, plainChip: chip2 };
    });

    await h.check('TC-V43-008 已手动选择技能时普通关键词不覆盖（非通用助手保护）', async () => {
      // 在菜单中搜索并点击「中文写作润色」
      await h.click('#btnAgentChip');
      await h.cdp.waitFor(`!document.getElementById('agentMenu').hidden`, { timeout: 3000, label: '技能菜单打开' });
      await h.setInput('#agentMenu .am-search-input', '去AI味');
      await sleep(180);
      const itemVisible = await h.cdp.eval(`(() => { const el = document.querySelector('#agentMenu .am-item[data-agent="sk_humanizer-zh"]'); return !!(el && el.getBoundingClientRect().width > 0); })()`);
      assert(itemVisible, '搜索「去AI味」应找到并显示中文写作润色技能');
      await h.click('#agentMenu .am-item[data-agent="sk_humanizer-zh"]');
      await sleep(260);
      let chip = await h.cdp.eval(`(document.querySelector('#btnAgentChip .b-agent-name')?.textContent || document.getElementById('btnAgentChip').textContent || '').trim()`);
      assert(/中文写作润色/.test(chip), `点击搜索项后应加载中文写作润色，实际 ${chip}`);
      const prevReq = h.mockState.requests.length;
      const prevAsst = await assistantCount(h);
      await resetComposer(h);
      await h.setInput('#input', '帮我写个周报，顺便去AI味');
      await h.click('#btnSend');
      await waitForNode(async () => h.mockState.requests.length > prevReq, 6000, '非通用助手发送');
      chip = await h.cdp.eval(`(document.querySelector('#btnAgentChip .b-agent-name')?.textContent || document.getElementById('btnAgentChip').textContent || '').trim()`);
      assert(/中文写作润色/.test(chip), `已手动选择技能时不应被普通关键词覆盖，实际 ${chip}`);
      await waitChatIdle(h, prevAsst);
      await switchAgentViaMenu(h, 'general');
      await waitToastGone(h);
      return { chip };
    });

    // ================= 右键粘贴图片 =================
    await h.check('TC-V43-009 资源管理器复制图片文件 → 右键菜单出现「粘贴图片」→ 直接作为图片附件发送并进入视觉请求', async () => {
      await resetComposer(h);
      await waitToastGone(h);
      setClipboardFiles([h.files.png]);
      await openInputMenu(h);
      const menu = await h.cdp.eval(`(() => { const m = document.getElementById('inputCtxMenu'); const get = (cmd) => { const b = m.querySelector('[data-cmd="' + cmd + '"]'); return b ? { text: b.textContent.trim(), disabled: b.disabled } : null; }; return { pasteImage: get('paste-image'), pasteVideo: get('paste-video'), paste: get('paste'), items: Array.from(m.querySelectorAll('.ctx-item')).map((b) => b.dataset.cmd + ':' + b.textContent.trim() + (b.disabled ? ':disabled' : '')) }; })()`);
      assert(menu.pasteImage && !menu.pasteImage.disabled, `文件剪贴板图片应显示可用「粘贴图片」: ${JSON.stringify(menu)}`);
      assert(!menu.pasteVideo, '图片剪贴板不应出现粘贴视频');
      await h.cdp.shot(path.join(SHOTS, '08-ctx-menu-paste-image.png'));
      await h.click('#inputCtxMenu [data-cmd="paste-image"]');
      const chips = await waitChips(h, 1, 6000);
      assert(/is-image/.test(chips.chips[0].cls) && /白瓷样张\.png/.test(chips.chips[0].name), `应添加图片附件: ${JSON.stringify(chips)}`);
      await h.cdp.waitFor(`(() => { const img = document.querySelector('#attachRow .attach-chip img.attach-thumb'); return !!(img && /^data:image\\/png/.test(img.src) && img.naturalWidth > 0); })()`, { timeout: 4000, label: '附件缩略图加载' });
      const sendState = await h.cdp.eval(`({ disabled: document.getElementById('btnSend').disabled, thumb: (document.querySelector('#attachRow .attach-thumb')?.getAttribute('src') || '').slice(0, 30) })`);
      assert.strictEqual(sendState.disabled, false, '仅粘贴图片无文字时应可直接发送');
      await h.cdp.shot(path.join(SHOTS, '09-image-attached-from-files.png'));
      const prevReq = h.mockState.requests.length;
      const prevAsst = await assistantCount(h);
      await h.click('#btnSend');
      await waitForNode(async () => h.mockState.requests.length > prevReq, 8000, '粘贴图片消息发出');
      const req = h.mockState.requests[h.mockState.requests.length - 1];
      const info = partsInfo(lastUserParts(req));
      assert.strictEqual(info.images, 1, `请求应带 1 张图片: ${JSON.stringify(info)}`);
      assert(/^data:image\/png/.test(info.imagePrefixes[0]), `图片应为 png dataURL: ${info.imagePrefixes[0]}`);
      assert(/请查看以上图片/.test(info.text), `仅粘贴图片不输入文字时应补默认提问: ${info.text.slice(0, 120)}`);
      await waitChatIdle(h, prevAsst);
      const msgImg = await h.cdp.eval(`(() => { const um = Array.from(document.querySelectorAll('#msgStream .msg-user')).pop(); const img = um ? um.querySelector('.msg-image-item img') : null; return { exists: !!img, loaded: !!(img && img.naturalWidth > 0) }; })()`);
      assert(msgImg.exists && msgImg.loaded, `消息中图片应正常渲染: ${JSON.stringify(msgImg)}`);
      await waitToastGone(h);
      return { menu: menu.items, chips: chips.chips, info: { images: info.images, textLen: info.text.length } };
    });

    await h.check('TC-V43-010 位图剪贴板（截图）右键粘贴图片不回归', async () => {
      await resetComposer(h);
      setClipboardImage(h.files.png);
      await openInputMenu(h);
      const has = await h.cdp.eval(`(() => { const b = document.querySelector('#inputCtxMenu [data-cmd="paste-image"]'); return !!(b && !b.disabled); })()`);
      assert(has, '位图剪贴板应显示可用「粘贴图片」');
      await h.click('#inputCtxMenu [data-cmd="paste-image"]');
      const chips = await waitChips(h, 1, 5000);
      assert(/is-image/.test(chips.chips[0].cls), `应添加位图图片附件: ${JSON.stringify(chips)}`);
      await clearChips(h);
      await waitToastGone(h);
      return chips.chips;
    });

    // ================= 视频 =================
    await h.check('TC-V43-011 视频识别核心：资源管理器复制视频 → 右键「粘贴视频」→ 抽 6 帧 → 发送 6 张 image_url 并渲染关键帧卡片', async () => {
      await resetComposer(h);
      setClipboardFiles([h.files.video]);
      await openInputMenu(h);
      const menu = await h.cdp.eval(`(() => { const m = document.getElementById('inputCtxMenu'); const b = m.querySelector('[data-cmd="paste-video"]'); return { pasteVideo: b ? { text: b.textContent.trim(), disabled: b.disabled } : null, items: Array.from(m.querySelectorAll('.ctx-item')).map((x) => x.dataset.cmd + ':' + x.textContent.trim()) }; })()`);
      assert(menu.pasteVideo && !menu.pasteVideo.disabled, `视频剪贴板应显示可用「粘贴视频」: ${JSON.stringify(menu)}`);
      await h.cdp.shot(path.join(SHOTS, '10-ctx-menu-paste-video.png'));
      const t0 = Date.now();
      await h.click('#inputCtxMenu [data-cmd="paste-video"]');
      await h.cdp.waitFor(`(() => { const c = document.querySelector('#attachRow .attach-chip.is-video'); return !!(c && c.getBoundingClientRect().width > 0); })()`, { timeout: 25000, interval: 150, label: '视频附件抽帧完成并出现 chip' });
      const extractMs = Date.now() - t0;
      await h.cdp.waitFor(`(() => { const img = document.querySelector('#attachRow .attach-chip.is-video .attach-video-thumb img'); return !!(img && /^data:image\\/jpeg/.test(img.src) && img.naturalWidth > 0); })()`, { timeout: 5000, label: '视频首帧缩略图加载' });
      const chip = await h.cdp.eval(`(() => { const c = document.querySelector('#attachRow .attach-chip.is-video'); const img = c.querySelector('.attach-video-thumb img'); return { name: c.querySelector('.attach-name')?.textContent || '', size: c.querySelector('.attach-size')?.textContent || '', thumbPrefix: (img?.src || '').slice(0, 24), thumbW: img?.naturalWidth || 0, thumbH: img?.naturalHeight || 0, sendDisabled: document.getElementById('btnSend').disabled, visionHint: document.getElementById('visionHint').hidden }; })()`);
      assert(/镜头测试\.mp4/.test(chip.name), `附件名应为视频名: ${JSON.stringify(chip)}`);
      assert(/6 帧/.test(chip.size), `视频附件应显示 6 帧: ${chip.size}`);
      assert(/^data:image\/jpeg/.test(chip.thumbPrefix) && chip.thumbW > 0, `首帧缩略图应为可用 JPEG: ${JSON.stringify(chip)}`);
      assert.strictEqual(chip.sendDisabled, false, '仅视频附件无文字时应可直接发送');
      await h.cdp.shot(path.join(SHOTS, '11-video-attached.png'));
      const prevReq = h.mockState.requests.length;
      const prevAsst = await assistantCount(h);
      await h.setInput('#input', '请分析这段视频的画面内容和镜头变化');
      await h.click('#btnSend');
      await waitForNode(async () => h.mockState.requests.length > prevReq, 10000, '视频消息请求已发出');
      const req = h.mockState.requests[h.mockState.requests.length - 1];
      const info = partsInfo(lastUserParts(req));
      assert.strictEqual(info.images, 6, `视频消息应带 6 张关键帧 image_url，实际 ${info.images}`);
      assert(info.imagePrefixes.every((u) => /^data:image\/jpeg/.test(u)), `所有帧应为 JPEG dataURL: ${info.imagePrefixes}`);
      assert(/镜头测试\.mp4/.test(info.text), `视频上下文应含文件名: ${info.text.slice(0, 160)}`);
      assert(/共 6 帧/.test(info.text) && /3\.0 秒/.test(info.text), `视频上下文应含 6 帧与 3.0 秒时长: ${info.text.slice(0, 160)}`);
      assert(/第 1 帧|第 6 帧/.test(info.text), '视频上下文应含关键帧时间点');
      assert(/请分析这段视频的画面内容和镜头变化/.test(info.text), '用户问题应保留');
      await waitChatIdle(h, prevAsst);
      const card = await h.cdp.eval(`(() => { const u = Array.from(document.querySelectorAll('#msgStream .msg-user')).pop(); const card = u ? u.querySelector('.msg-video-card') : null; const frames = card ? card.querySelectorAll('.msg-video-frame') : []; const imgs = card ? Array.from(card.querySelectorAll('.msg-video-frame img')) : []; return { exists: !!card, frames: frames.length, loaded: imgs.filter((i) => i.naturalWidth > 0).length, head: card?.querySelector('.msg-video-meta small')?.textContent || '', open: card?.classList.contains('is-open') || false }; })()`);
      assert(card.exists && card.frames === 6, `消息中应渲染 6 帧视频卡片: ${JSON.stringify(card)}`);
      await h.cdp.waitFor(`(() => { const u = Array.from(document.querySelectorAll('#msgStream .msg-user')).pop(); return u ? Array.from(u.querySelectorAll('.msg-video-frame img')).filter((i) => i.naturalWidth > 0).length === 6 : false; })()`, { timeout: 6000, label: '消息视频 6 帧全部加载' });
      assert(card.open === false, '视频卡片默认应折叠关键帧');
      await h.cdp.eval(`(() => { const u = Array.from(document.querySelectorAll('#msgStream .msg-user')).pop(); const b = u && u.querySelector('.msg-video-head'); if (b) b.click(); return !!b; })()`);
      await sleep(220);
      const opened = await h.cdp.eval(`(() => { const u2 = Array.from(document.querySelectorAll('#msgStream .msg-user')).pop(); const card = u2.querySelector('.msg-video-card'); const grid = card.querySelector('.msg-video-frames'); const r = grid.getBoundingClientRect(); return { open: card.classList.contains('is-open'), gridW: r.width, gridH: r.height, expanded: card.querySelector('.msg-video-head').getAttribute('aria-expanded') }; })()`);
      assert(opened.open && opened.gridH > 20 && opened.expanded === 'true', `点击卡片头应展开关键帧: ${JSON.stringify(opened)}`);
      await h.cdp.shot(path.join(SHOTS, '12-video-sent-expanded.png'));
      const saved = await h.cdp.eval(`(() => { const conv = JSON.parse(localStorage.getItem('llamaLauncher.conversations.v2') || '[]')[0]; const u = [...(conv?.messages || [])].reverse().find((m) => m.role === 'user'); const a = (u?.attachments || [])[0] || {}; return { kind: a.kind, name: a.name, frameIds: (a.frameIds || []).length, frameTimes: (a.frameTimes || []).length, posterId: !!a.posterId, frameCount: a.frameCount, messages: conv?.messages?.length }; })()`);
      assert.strictEqual(saved.kind, 'video', `会话应保存视频附件: ${JSON.stringify(saved)}`);
      assert.strictEqual(saved.frameIds, 6, '会话应保存 6 个帧 imageId 供后续轮次/恢复');
      assert.strictEqual(saved.frameTimes, 6, '会话应保存 6 个帧时间点');
      assert(saved.posterId && saved.frameCount === 6, '会话应保存封面帧与帧数');
      await waitToastGone(h);
      return { extractMs, chip, request: { images: info.images, textPreview: info.text.slice(0, 130) }, card, opened, saved };
    });

    await h.check('TC-V43-012 Ctrl+V 粘贴资源管理器视频文件（无 DataTransfer.files 分支）可抽帧添加', async () => {
      await resetComposer(h);
      setClipboardFiles([h.files.video]);
      await syntheticPaste(h);
      await h.cdp.waitFor(`(() => { const c = document.querySelector('#attachRow .attach-chip.is-video'); return !!(c && c.getBoundingClientRect().width > 0); })()`, { timeout: 25000, interval: 150, label: 'Ctrl+V 视频抽帧完成' });
      const chip = await h.cdp.eval(`(() => { const c = document.querySelector('#attachRow .attach-chip.is-video'); return { name: c.querySelector('.attach-name')?.textContent || '', size: c.querySelector('.attach-size')?.textContent || '' }; })()`);
      assert(/镜头测试\.mp4/.test(chip.name) && /6 帧/.test(chip.size), `Ctrl+V 应粘贴视频并抽 6 帧: ${JSON.stringify(chip)}`);
      await clearChips(h);
      await waitToastGone(h);
      return chip;
    });

    await h.check('TC-V43-013 Ctrl+V 粘贴资源管理器图片文件（无 DataTransfer.files 分支）可添加图片', async () => {
      await resetComposer(h);
      setClipboardFiles([h.files.png]);
      await syntheticPaste(h);
      const chips = await waitChips(h, 1, 6000);
      assert(/is-image/.test(chips.chips[0].cls) && /白瓷样张\.png/.test(chips.chips[0].name), `Ctrl+V 应粘贴图片文件: ${JSON.stringify(chips)}`);
      await clearChips(h);
      await waitToastGone(h);
      return chips.chips;
    });

    await h.check('TC-V43-014 拖拽视频文件进入聊天（内联 File，无本地路径）→ 自动导入并抽 6 帧', async () => {
      await resetComposer(h);
      const b64 = fs.readFileSync(h.files.video).toString('base64');
      await h.cdp.eval(`(() => {
        const bin = atob(${JSON.stringify(b64)});
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const file = new File([bytes], '拖入镜头.mp4', { type: 'video/mp4' });
        const dt = new DataTransfer();
        dt.items.add(file);
        for (const type of ['dragenter', 'dragover', 'drop']) {
          document.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
        }
        return true;
      })()`);
      await h.cdp.waitFor(`(() => { const c = document.querySelector('#attachRow .attach-chip.is-video'); return !!(c && c.getBoundingClientRect().width > 0); })()`, { timeout: 25000, interval: 150, label: '拖拽视频抽帧完成' });
      const chip = await h.cdp.eval(`(() => { const c = document.querySelector('#attachRow .attach-chip.is-video'); return { name: c.querySelector('.attach-name')?.textContent || '', size: c.querySelector('.attach-size')?.textContent || '', thumb: (c.querySelector('.attach-video-thumb img')?.src || '').slice(0, 22) }; })()`);
      assert(/拖入镜头\.mp4/.test(chip.name) && /6 帧/.test(chip.size), `拖拽视频应抽 6 帧: ${JSON.stringify(chip)}`);
      assert(/^data:image\/jpeg/.test(chip.thumb), `拖拽视频首帧应可显示: ${chip.thumb}`);
      await clearChips(h);
      await waitToastGone(h);
      return chip;
    });

    await h.check('TC-V43-015 纯文本模型边界：视频附件触发视觉提示并禁用发送，切回视觉模型恢复', async () => {
      await pickModel(h, 'TextModel');
      await resetComposer(h);
      setClipboardFiles([h.files.video]);
      await openInputMenu(h);
      await h.click('#inputCtxMenu [data-cmd="paste-video"]');
      await h.cdp.waitFor(`(() => { const c = document.querySelector('#attachRow .attach-chip.is-video'); return !!(c && c.getBoundingClientRect().width > 0); })()`, { timeout: 25000, interval: 150, label: '纯文本模型下视频抽帧' });
      const blocked = await h.cdp.eval(`(() => ({ hintHidden: document.getElementById('visionHint').hidden, hint: document.getElementById('visionHint').textContent.trim(), disabled: document.getElementById('btnSend').disabled, toast: document.getElementById('toast')?.textContent || '' }))()`);
      assert.strictEqual(blocked.hintHidden, false, '纯文本模型带视频时应显示 visionHint');
      assert(/未启用视觉输入|不支持/.test(blocked.hint), `visionHint 文案异常: ${blocked.hint}`);
      assert.strictEqual(blocked.disabled, true, '纯文本模型带视频时发送按钮应禁用');
      await pickModel(h, 'VisModel');
      const recovered = await h.cdp.eval(`(() => ({ hintHidden: document.getElementById('visionHint').hidden, disabled: document.getElementById('btnSend').disabled }))()`);
      assert.strictEqual(recovered.hintHidden, true, '切回视觉模型后 visionHint 应隐藏');
      assert.strictEqual(recovered.disabled, false, '切回视觉模型后发送按钮应恢复可用');
      await clearChips(h);
      await waitToastGone(h);
      return { blocked, recovered };
    });

    // ================= 新对话空态 & 窄屏 =================
    await h.check('TC-V43-016 新对话空态右侧栏与工具卡片保持可见、可收起；窄屏 1180×720 无横向溢出', async () => {
      await h.click('#btnNewChat');
      await sleep(280);
      const empty = await h.cdp.eval(`(() => { const tools = document.getElementById('rdockTools'); const dock = document.getElementById('chatRightDock'); const head = dock.querySelector('.b-rdock-head'); const card = dock.querySelector('.b-rdock-act'); const e = document.getElementById('emptyState'); const er = e ? e.getBoundingClientRect() : null; return { emptyVisible: !!(er && er.width > 0 && er.height > 0), streamNodes: document.querySelectorAll('#msgStream > *').length, toolsHidden: tools.hidden, toolsW: tools.getBoundingClientRect().width, toolsH: tools.getBoundingClientRect().height, dockW: dock.getBoundingClientRect().width, headH: head.getBoundingClientRect().height, actH: card.getBoundingClientRect().height, peekEmptyHidden: document.getElementById('peekEmpty').hidden }; })()`);
      assert(empty.emptyVisible && empty.streamNodes === 0, `点击新对话后应进入空态: ${JSON.stringify(empty)}`);
      assert(empty.toolsW > 150 && empty.toolsH > 60, `空态下右侧工具卡应可见: ${JSON.stringify(empty)}`);
      assert(empty.dockW > 220 && empty.headH > 20 && empty.actH > 20, `空态下右侧栏头部与按钮应可见: ${JSON.stringify(empty)}`);
      await h.cdp.shot(path.join(SHOTS, '13-newchat-empty-rdock.png'));
      await h.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1180, height: 720, deviceScaleFactor: 1, mobile: false });
      await sleep(320);
      const narrow = await h.cdp.eval(`(() => { const sb = document.getElementById('sidebar').getBoundingClientRect(); const dock = document.getElementById('chatRightDock').getBoundingClientRect(); const main = document.querySelector('.b-chatmain').getBoundingClientRect(); const top = document.getElementById('topbar'); const nav = document.querySelector('.b-topnav').getBoundingClientRect(); const btn = document.getElementById('btnSidebarExpand').getBoundingClientRect(); return { innerW: window.innerWidth, scrollW: document.documentElement.scrollWidth, sbW: sb.width, dockW: dock.width, dockRight: dock.right, mainW: main.width, topH: top.getBoundingClientRect().height, navW: nav.width, navRight: nav.right, btnVisible: btn.width > 0, topOverflow: top.scrollWidth > top.clientWidth + 1 }; })()`);
      assert(narrow.scrollW <= narrow.innerW + 1, `窄屏不应出现横向溢出: ${JSON.stringify(narrow)}`);
      assert(narrow.dockW >= 200 && narrow.dockRight <= narrow.innerW + 1, `窄屏右栏应自适应可见: ${JSON.stringify(narrow)}`);
      assert(narrow.mainW >= 360, `窄屏聊天区不应被挤没: ${narrow.mainW}`);
      assert(narrow.navRight <= narrow.innerW && narrow.btnVisible, `窄屏顶栏开关与导航应可用: ${JSON.stringify(narrow)}`);
      await h.cdp.shot(path.join(SHOTS, '14-narrow-1180-chat.png'));
      await h.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      await sleep(260);
      return { empty, narrow };
    });

    await h.check('TC-V43-017 刷新后视频历史会话可恢复：6 帧卡片与图片仍可加载', async () => {
      // 选中含视频的会话（按标题/末条附件找）
      const convId = await h.cdp.eval(`(() => { const list = JSON.parse(localStorage.getItem('llamaLauncher.conversations.v2') || '[]'); const c = list.find((x) => (x.messages || []).some((m) => Array.isArray(m.attachments) && m.attachments.some((a) => a.kind === 'video'))); return c ? c.id : ''; })()`);
      assert(convId, '应存在含视频附件的会话');
      await h.cdp.send('Page.reload');
      await sleep(500);
      await h.cdp.waitFor('!!window.launcher && !!document.getElementById("navChat") && !!document.getElementById("convList")', { timeout: 20000, label: '刷新后首屏就绪' });
      await sleep(900);
      await h.cdp.eval(`(() => { const b = document.getElementById('btnUpdateLater'); if (b) b.click(); return true; })()`);
      await h.cdp.eval(`(() => { const el = document.querySelector('#convList .conv-item[data-id="${convId}"]'); if (el) el.click(); return !!el; })()`);
      await h.cdp.waitFor(`!!document.querySelector('#msgStream .msg-video-card')`, { timeout: 6000, label: '恢复后的视频卡片出现' });
      await h.cdp.waitFor(`Array.from(document.querySelectorAll('#msgStream .msg-video-card img')).filter((i) => i.naturalWidth > 0).length >= 6`, { timeout: 8000, interval: 150, label: '恢复后的视频帧图片可加载' });
      const st = await h.cdp.eval(`(() => { const card = document.querySelector('#msgStream .msg-video-card'); const frames = card.querySelectorAll('.msg-video-frame').length; const imgs = Array.from(card.querySelectorAll('img')); return { frames, loaded: imgs.filter((i) => i.naturalWidth > 0).length, head: card.querySelector('.msg-video-meta small')?.textContent || '', title: document.getElementById('chatHeadTitle')?.textContent || '' }; })()`);
      assert.strictEqual(st.frames, 6, `刷新后应恢复 6 帧: ${JSON.stringify(st)}`);
      assert(st.loaded >= 6, `刷新后至少 6 张图片（含封面）应可加载: ${JSON.stringify(st)}`);
      await h.cdp.shot(path.join(SHOTS, '15-video-history-restored.png'));
      return st;
    });

    const passed = h.results.filter((r) => r.status === 'passed').length;
    const failed = h.results.filter((r) => r.status === 'failed').length;
    const summary = { suite: 'v4.3.0-features', startedAt: h.startedAt, finishedAt: new Date().toISOString(), passed, failed, total: h.results.length, exceptions: h.cdp ? h.cdp.exceptions : [], consoleErrors: h.cdp ? h.cdp.consoleErrors : [], results: h.results };
    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    fs.writeFileSync(OUT_FILE, JSON.stringify(summary, null, 2));
    console.log(`\n[v4.3.0 features E2E] passed=${passed} failed=${failed} total=${h.results.length} → ${OUT_FILE}`);
    await h.closeWindow();
    if (failed) process.exitCode = 1;
  } catch (e) {
    console.error('致命错误:', e && e.stack ? e.stack : e);
    const summary = { suite: 'v4.3.0-features', startedAt: h.startedAt, finishedAt: new Date().toISOString(), fatal: String((e && e.message) || e), results: h.results };
    try { fs.writeFileSync(OUT_FILE, JSON.stringify(summary, null, 2)); } catch {}
    await h.closeWindow();
    process.exitCode = 1;
  } finally {
    if (server) try { server.close(); } catch {}
    if (hfServer) try { hfServer.close(); } catch {}
    await h.cleanup();
  }
}

run();