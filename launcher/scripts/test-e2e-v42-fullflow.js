'use strict';
/**
 * v4.2.0 全流程系统测试（隔离 E2E）
 * 覆盖：对话/停止/重新生成/附件边界、视觉模型边界、会话切换、全局搜索、
 * 右键菜单键盘可用性、侧边栏收起/展开、弹窗快捷键隔离、智能体 CRUD、
 * 技能库导入/搜索/移除、模型本地/在线/详情、设置校验、响应式与异常边界。
 *
 * 隔离：临时 userData / modelsDir / 随机端口 / Mock llama + Mock HF；不触碰真实 %APPDATA%\Llama 启动台。
 * 用法：node scripts/test-e2e-v42-fullflow.js [--out=results.json] [--shots=shots]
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
const QAROOT = path.resolve(ROOT, '..', 'qa-results', 'v4.2.0', 'fullflow');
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
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v42-fullflow-'));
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

async function run() {
  const h = new Harness();
  fs.mkdirSync(SHOTS, { recursive: true });
  let server = null;
  let hfServer = null;
  console.log(`[v4.3.0 fullflow E2E] base=${h.base}`);
  const convs = {};
  try {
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

    const view = await h.cdp.eval('document.body.dataset.view');
    const chatPeek = await centerOf(h, '#chatPanel');

    // ================= 基础 =================
    await h.check('TC-FLOW-001 启动首屏与版本/模型/智能体数量', async () => {
      const st = await h.cdp.eval(`(async () => { const info = await window.launcher.info(); return { view: document.body.dataset.view, version: info.appVersion, agents: document.querySelectorAll('#agentList .agent-list-item').length, navAgentCount: document.getElementById('navAgentCount')?.textContent, modelName: document.getElementById('modelName')?.textContent, localGroups: info.models?.length || 0 }; })()`);
      assert.strictEqual(view, 'chat');
      assert.strictEqual(st.view, 'chat');
      assert.strictEqual(st.version, '4.8.0', '本轮应为 4.8.0');
      assert.strictEqual(String(st.navAgentCount), '13', '内置智能体应为 13 个');
      assert(/VisModel/.test(st.modelName || ''), `初始模型应选中 VisModel，实际 ${st.modelName}`);
      await h.cdp.shot(path.join(SHOTS, '01-chat-boot.png'));
      return st;
    });

    // ================= 文本附件独立发送（疑似缺陷） =================
    await h.check('TC-FLOW-002 仅拖入文本附件（不输入文字）即可发送，并带上下文请求', async () => {
      await resetComposer(h);
      await waitToastGone(h);
      await dragFilesTo(h, [h.files.txt], chatPeek.x, chatPeek.y);
      await waitChips(h, 1);
      const disabled = await h.cdp.eval(`document.getElementById('btnSend').disabled`);
      assert.strictEqual(disabled, false, '只拖入文本附件且未输入文字时发送按钮应可用');
      const prevReq = h.mockState.requests.length;
      const prevAsst = await assistantCount(h);
      await h.click('#btnSend');
      await waitForNode(async () => h.mockState.requests.length > prevReq, 6000, '发出文本附件消息');
      assert(h.mockState.requests.length > prevReq, '未向 Mock 服务发出请求');
      const req = h.mockState.requests[h.mockState.requests.length - 1];
      assert(JSON.stringify(req.body).includes('拖拽进来的文本附件'), '请求上下文应包含附件文本内容');
      await waitChatIdle(h, prevAsst);
      const resp = await h.cdp.eval(`document.querySelector('#msgStream .msg-assistant:last-of-type .msg-content')?.textContent || ''`);
      assert(/已收到文本附件/.test(resp), `模型回复异常: ${resp}`);
      convs.first = await getActiveConv(h);
      assert(convs.first, '发送后应创建并选中会话');
      assert(/备注|附件/.test(convs.first.title), `仅附件发送的会话标题应可识别附件名，实际 ${convs.first.title}`);
      await waitToastGone(h);
      await h.cdp.shot(path.join(SHOTS, '02-text-attachment-sent.png'));
      return { title: convs.first.title, requestLen: JSON.stringify(req.body).length };
    });

    await h.check('TC-FLOW-003 正常发送消息、回复渲染、会话保存与标题生成', async () => {
      const prevConvCount = await h.cdp.eval(`document.querySelectorAll('#convList .conv-item').length`);
      await sendChat(h, '你好，全流程测试');
      if (prevConvCount === 0) {
        await waitConvCount(h, 1);
        convs.first = await getActiveConv(h);
      } else {
        convs.latest = await getActiveConv(h);
      }
      const st = await h.cdp.eval(`(() => { const conv = document.querySelector('#convList .conv-item.is-active'); const saved = JSON.parse(localStorage.getItem('llamaLauncher.conversations.v2') || '[]'); const content = document.querySelector('#msgStream .msg-assistant:last-of-type .msg-content')?.textContent || ''; return { title: conv?.querySelector('.conv-title')?.textContent || '', activeId: conv?.dataset.id || '', savedCount: saved.length, content, bubbles: document.querySelectorAll('#msgStream .msg-user .msg-bubble').length }; })()`);
      assert(st.activeId, '发送后应有当前会话');
      assert(st.savedCount >= 1, '会话应写入 localStorage');
      assert(/收到/.test(st.content), `回复未渲染，实际: ${st.content}`);
      assert(st.title && st.title !== '新对话', `标题未生成: ${st.title}`);
      assert(st.bubbles >= 1, '用户气泡应显示');
      await pickModel(h, 'VisModel');
      await waitToastGone(h);
      await h.cdp.shot(path.join(SHOTS, '03-chat-reply.png'));
      return st;
    });

    await h.check('TC-FLOW-004 停止生成：长回复可中断并标记已停止，随后可继续发送', async () => {
      await resetComposer(h);
      const prevAsst = await assistantCount(h);
      await h.setInput('#input', '慢速长文：请讲一个很长的故事');
      await h.click('#btnSend');
      await h.cdp.waitFor(`!!document.querySelector('#msgStream .msg-assistant.is-streaming') && document.getElementById('btnSend').classList.contains('is-stop')`, { timeout: 6000, label: '进入流式生成态' });
      await sleep(180);
      await h.click('#btnSend');
      await h.cdp.waitFor(`!!document.querySelector('#msgStream .msg-stopped') && !document.querySelector('#msgStream .msg-assistant.is-streaming')`, { timeout: 8000, label: '停止生成并显示已停止' });
      const stopped = await h.cdp.eval(`document.querySelector('#msgStream .msg-stopped')?.textContent || ''`);
      assert(/已停止生成/.test(stopped), `停止标记缺失: ${stopped}`);
      assert.strictEqual(await h.cdp.eval(`document.getElementById('btnSend').classList.contains('is-stop')`), false, '停止后按钮不应仍为停止态');
      assert((await assistantCount(h)) === prevAsst + 1, '应新增一条助手消息');
      await waitToastGone(h);
      return { stopped };
    });

    await h.check('TC-FLOW-005 重新生成：点击重新生成会重新请求并替换当前回复', async () => {
      await resetComposer(h);
      const prevAsst = await assistantCount(h);
      const req0 = h.mockState.requests.length;
      await h.setInput('#input', '重新生成测试：请回复一句');
      await h.click('#btnSend');
      await waitForNode(async () => h.mockState.requests.length > req0 && (await assistantCount(h)) > prevAsst, 6000, '首次回复请求已发出');
      await waitChatIdle(h, prevAsst);
      const reqBefore = h.mockState.requests.length;
      const hasRegen = await h.cdp.eval(`!!document.querySelector('#msgStream .msg-assistant:last-of-type [data-regen]')`);
      assert(hasRegen, '最后一条助手消息应出现「重新生成」按钮');
      await h.click('#msgStream .msg-assistant:last-of-type [data-regen]');
      await waitForNode(async () => h.mockState.requests.length > reqBefore && await h.cdp.eval(`!document.querySelector('#msgStream .msg-assistant.is-streaming') && !document.getElementById('btnSend').classList.contains('is-stop')`), 10000, '重新生成请求完成');
      await sleep(400);
      const req = h.mockState.requests[h.mockState.requests.length - 1];
      assert(JSON.stringify(req.body).includes('重新生成测试'), '重新生成请求应复用上一条用户问题');
      await waitToastGone(h);
      return { reqBefore, after: h.mockState.requests.length };
    });

    await h.check('TC-FLOW-006 视觉模型边界：切到纯文本模型后图片附件被拦截，切回视觉模型恢复', async () => {
      await pickModel(h, 'TextModel');
      await resetComposer(h);
      await dragFilesTo(h, [h.files.png], chatPeek.x, chatPeek.y);
      await waitChips(h, 1);
      const blocked = await h.cdp.eval(`(() => ({ hintHidden: document.getElementById('visionHint').hidden, hint: document.getElementById('visionHint').textContent.trim(), disabled: document.getElementById('btnSend').disabled }))()`);
      assert.strictEqual(blocked.hintHidden, false, '纯文本模型带图片时应显示 visionHint');
      assert(/未启用视觉输入|不支持/.test(blocked.hint), `visionHint 文案异常: ${blocked.hint}`);
      assert.strictEqual(blocked.disabled, true, '纯文本模型带图片时发送按钮应禁用');
      await pickModel(h, 'VisModel');
      const recovered = await h.cdp.eval(`(() => ({ hintHidden: document.getElementById('visionHint').hidden, disabled: document.getElementById('btnSend').disabled }))()`);
      assert.strictEqual(recovered.hintHidden, true, '切回视觉模型后 visionHint 应隐藏');
      assert.strictEqual(recovered.disabled, false, '切回视觉模型后发送按钮应恢复可用');
      await clearChips(h);
      await waitToastGone(h);
      return { blocked, recovered };
    });

    // ================= 右键菜单键盘可用性 =================
    await h.check('TC-FLOW-007 右键菜单键盘可用：打开后方向键可聚焦菜单项、Enter 粘贴、Esc 焦点回到输入框', async () => {
      await resetComposer(h);
      setClipboardText('右键键盘粘贴');
      await h.setInput('#input', 'AB');
      await h.cdp.eval(`(() => { const i = document.getElementById('input'); i.focus(); i.setSelectionRange(1, 1); const r = i.getBoundingClientRect(); i.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 24, clientY: r.top + 20, button: 2 })); return true; })()`);
      await h.cdp.waitFor(`(() => { const m = document.getElementById('inputCtxMenu'); return !!(m && !m.hidden && m.getBoundingClientRect().width > 0); })()`, { timeout: 3000, label: '右键菜单出现' });
      await pressArrowDown(h);
      const focusedInfo = await h.cdp.eval(`(() => { const a = document.activeElement; return { inMenu: !!(a && a.closest && a.closest('#inputCtxMenu')), cmd: a && a.dataset ? a.dataset.cmd || '' : '', tag: a && a.tagName, text: a ? (a.textContent || '').trim() : '' }; })()`);
      assert(focusedInfo.inMenu, `右键菜单打开后按方向键应将焦点移入菜单项，实际 ${JSON.stringify(focusedInfo)}`);
      let foundPaste = focusedInfo.cmd === 'paste';
      for (let i = 0; i < 7 && !foundPaste; i++) {
        await pressArrowDown(h);
        const cur = await h.cdp.eval(`(document.activeElement && document.activeElement.dataset && document.activeElement.dataset.cmd) || ''`);
        if (cur === 'paste') foundPaste = true;
      }
      assert(foundPaste, '方向键未聚焦到「粘贴」项');
      await pressEnter(h);
      await h.cdp.waitFor(`document.getElementById('input').value === 'A右键键盘粘贴B'`, { timeout: 3000, interval: 80, label: 'Enter 执行粘贴' });
      const focusedAfter = await h.cdp.eval(`document.activeElement && document.activeElement.id`);
      assert.strictEqual(focusedAfter, 'input', '粘贴后焦点应回到输入框');
      // Esc 关闭并恢复焦点
      await h.cdp.eval(`(() => { const i = document.getElementById('input'); i.focus(); i.setSelectionRange(0, 1); const r = i.getBoundingClientRect(); i.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 24, clientY: r.top + 20, button: 2 })); return true; })()`);
      await h.cdp.waitFor(`!document.getElementById('inputCtxMenu').hidden`, { timeout: 3000, label: '右键菜单再次出现' });
      await pressEsc(h);
      assert(await h.cdp.eval(`document.getElementById('inputCtxMenu').hidden`), 'Esc 应关闭右键菜单');
      assert.strictEqual(await h.cdp.eval(`document.activeElement && document.activeElement.id`), 'input', 'Esc 关闭菜单后焦点应回到输入框');
      await resetComposer(h);
      await waitToastGone(h);
      return { focusedInfo, value: 'A右键键盘粘贴B' };
    });

    // ================= 附件格式边界（疑似缺陷：PDF 被当文本） =================
    await h.check('TC-FLOW-008 伪装成 ASCII 的 PDF（.pdf）应被拒绝，不得当作文本附件', async () => {
      await resetComposer(h);
      const before = await h.cdp.eval('location.href');
      await dragFilesTo(h, [h.files.pdf], chatPeek.x, chatPeek.y);
      await sleep(300);
      const chips = await h.cdp.eval(chipsExpr());
      const toast = await h.cdp.eval(toastExpr());
      assert.strictEqual(chips.chips.length, 0, `PDF 不应进入附件区，实际: ${JSON.stringify(chips.chips)}`);
      assert(/仅支持|不支持|格式/.test(toast.text), `应提示格式不支持，实际 toast: ${toast.text}`);
      assert.strictEqual(await h.cdp.eval('location.href'), before, '拒绝附件后页面 URL 不应变化');
      await waitToastGone(h);
      return { toast: toast.text };
    });

    // ================= 侧边栏展开入口（疑似缺陷） =================
    await h.check('TC-FLOW-009 侧边栏收起后，界面存在可见的「展开侧栏」入口', async () => {
      try {
        await h.click('#btnSettings');
        await sleep(300);
        await h.click('#setNav .set-nav-item[data-set="general"]');
        await sleep(200);
        await h.click('#btnSidebarCollapse');
        await sleep(320);
        const st = await h.cdp.eval(`(() => {
          const collapsed = document.body.dataset.sidebar === 'collapsed';
          const candidates = Array.from(document.querySelectorAll('button,[role="button"],a')).filter((el) => {
            const r = el.getBoundingClientRect();
            const cs = getComputedStyle(el);
            if (r.width < 6 || r.height < 6 || cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) < 0.05) return false;
            if (el.closest('#sidebar')) return false;
            const txt = ((el.title || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.textContent || '')).toLowerCase();
            return /展开.*(侧栏|侧边栏)|侧栏.*展开|expand.*sidebar|sidebar.*expand/.test(txt) || el.id === 'btnSidebarExpand';
          }).map((el) => ({ id: el.id, title: el.title || '', aria: el.getAttribute('aria-label') || '', text: (el.textContent || '').trim().slice(0, 20) }));
          return { collapsed, candidates, toggleHidden: document.getElementById('btnSidebarToggle')?.hidden };
        })()`);
        assert.strictEqual(st.collapsed, true, '点击「收起」后侧边栏应处于收起态');
        assert(st.candidates.length > 0, `侧边栏收起后找不到侧栏之外的可见展开入口（仅有隐藏的 btnSidebarToggle=${st.toggleHidden}）`);
        await h.cdp.shot(path.join(SHOTS, '04-sidebar-collapsed.png'));
        return st;
      } finally {
        const collapsed = await h.cdp.eval(`document.body.dataset.sidebar === 'collapsed'`);
        if (collapsed) {
          await pressCtrl(h, 'b');
          await sleep(300);
        }
      }
    });

    // ================= 会话切换时附件残留（疑似缺陷） =================
    await h.check('TC-FLOW-010 会话切换不携带上一会话未发送附件', async () => {
      await h.click('#navChat');
      await sleep(250);
      await h.click('#btnNewChat');
      await sleep(180);
      await sendChat(h, '会话甲：苹果');
      await h.click('#btnNewChat');
      await sleep(180);
      await sendChat(h, '会话乙：香蕉');
      await waitConvCount(h, 3);
      const before = await h.cdp.eval(`Array.from(document.querySelectorAll('#convList .conv-item')).map((el) => ({ id: el.dataset.id, title: (el.querySelector('.conv-title')?.textContent || '').trim() }))`);
      const itemA = before.find((c) => c.title.includes('会话甲'));
      const itemB = before.find((c) => c.title.includes('会话乙'));
      assert(itemA && itemB, `应存在会话甲、会话乙，实际 ${JSON.stringify(before)}`);
      convs.a = itemA;
      convs.b = itemB;
      await h.click(`#convList .conv-item[data-id="${itemA.id}"]`);
      await sleep(260);
      await resetComposer(h);
      await dragFilesTo(h, [h.files.txt], chatPeek.x, chatPeek.y);
      await waitChips(h, 1);
      await h.click(`#convList .conv-item[data-id="${itemB.id}"]`);
      await sleep(300);
      const chipsAfter = await h.cdp.eval(chipsExpr());
      assert.strictEqual(chipsAfter.chips.length, 0, `切到会话乙后不应残留会话甲附件，实际 ${JSON.stringify(chipsAfter.chips)}`);
      assert.strictEqual((await getActiveConv(h)).id, itemB.id, '应已切到会话乙');
      await resetComposer(h);
      await waitToastGone(h);
      return { from: itemA.title, to: itemB.title };
    });

    // ================= 全局搜索 + 过滤状态 =================
    await h.check('TC-FLOW-011 会话搜索框有筛选时，全局搜索仍能打开被筛掉的会话', async () => {
      try {
        if (await h.cdp.eval('document.body.dataset.view') !== 'chat') {
          await h.click('#navChat');
          await sleep(220);
        }
        await h.setInput('#convSearch', '不存在的筛选词');
        await sleep(220);
        assert.strictEqual(await h.cdp.eval(`document.querySelectorAll('#convList .conv-item').length`), 0, '筛选后会话列表应为空');
        await openPaletteWith(h, '会话甲');
        await h.cdp.waitFor(`Array.from(document.querySelectorAll('#searchPaletteResults .b-sp-item')).some((b) => (b.textContent || '').includes('会话甲'))`, { timeout: 3000, label: '全局搜索出现会话甲' });
        await h.click('#searchPaletteResults .b-sp-item[data-kind="conv"]');
        await sleep(450);
        assert.strictEqual(await h.cdp.eval('document.body.dataset.view'), 'chat');
        const active = await getActiveConv(h);
        assert(active && active.title.includes('会话甲'), `应切换到会话甲，实际 ${JSON.stringify(active)}`);
        assert.strictEqual(await h.cdp.eval(`document.getElementById('convSearch').value`), '', '切换会话后侧栏搜索框应清空');
        await waitToastGone(h);
        return active;
      } finally {
        await h.cdp.eval(`(() => { const i = document.getElementById('convSearch'); if (i) { i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); } return true; })()`).catch(() => {});
        await sleep(160);
      }
    });

    await h.check('TC-FLOW-012 智能体页有搜索/筛选时，全局搜索仍能定位并预览目标智能体', async () => {
      try {
        await h.click('#navAgents');
        await sleep(320);
        await h.setInput('#agentSearch', 'zzzz肯定搜不到');
        await sleep(220);
        assert.strictEqual(await h.cdp.eval(`document.querySelectorAll('#agentsGrid .agent-card').length`), 0, '预置：智能体搜索过滤应为空');
        await openPaletteWith(h, '翻译');
        await h.cdp.waitFor(`Array.from(document.querySelectorAll('#searchPaletteResults .b-sp-item')).some((b) => (b.textContent || '').includes('翻译'))`, { timeout: 3000, label: '全局搜索出现翻译' });
        await h.click('#searchPaletteResults .b-sp-item[data-kind="agent"]');
        await sleep(450);
        const st = await h.cdp.eval(`(() => { const card = document.querySelector('#agentsGrid .agent-card[data-id="translator"]'); const peek = document.getElementById('agentPeek'); return { view: document.body.dataset.view, hasCard: !!card, peekId: peek?.dataset.agentId || '', peekName: (peek?.querySelector('h3')?.textContent || '').trim(), searchVal: document.getElementById('agentSearch')?.value || '' }; })()`);
        assert.strictEqual(st.view, 'agents');
        assert(st.hasCard, `智能体网格应重置筛选并显示 translator 卡片，实际 ${JSON.stringify(st)}`);
        assert.strictEqual(st.peekId, 'translator', '右侧预览应切到 translator');
        await h.cdp.shot(path.join(SHOTS, '05-agents.png'));
        return st;
      } finally {
        await h.cdp.eval(`(() => { const i = document.getElementById('agentSearch'); if (i) { i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); } return true; })()`).catch(() => {});
        await sleep(160);
      }
    });

    await h.check('TC-FLOW-013 模型页有筛选/关键词时，全局搜索仍能定位并显示目标模型卡片', async () => {
      try {
        await h.click('#navModels');
        await sleep(320);
        await h.setInput('#modelFilterInput', 'zzzz肯定搜不到');
        await sleep(220);
        assert.strictEqual(await h.cdp.eval(`document.querySelectorAll('#modelsGrid .model-card').length`), 0, '预置：模型筛选应为空');
        await openPaletteWith(h, 'VisModel');
        await h.cdp.waitFor(`Array.from(document.querySelectorAll('#searchPaletteResults .b-sp-item')).some((b) => (b.textContent || '').includes('VisModel'))`, { timeout: 3000, label: '全局搜索出现 VisModel' });
        await h.click('#searchPaletteResults .b-sp-item[data-kind="model"]');
        await sleep(500);
        const st = await h.cdp.eval(`(() => ({ view: document.body.dataset.view, hasCard: !!document.querySelector('#modelsGrid .model-card[data-id="VisModel"]'), filterVal: document.getElementById('modelFilterInput')?.value || '' }))()`);
        assert.strictEqual(st.view, 'models');
        assert(st.hasCard, `模型网格应重置筛选并显示 VisModel 卡片，实际 ${JSON.stringify(st)}`);
        await h.cdp.shot(path.join(SHOTS, '06-models-local.png'));
        return st;
      } finally {
        await h.cdp.eval(`(() => { const i = document.getElementById('modelFilterInput'); if (i) { i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); } return true; })()`).catch(() => {});
        await sleep(160);
        await h.click('#navChat').catch(() => {});
        await sleep(200);
      }
    });

    // ================= 工具执行中会话操作保护（疑似缺陷） =================
    await h.check('TC-FLOW-014 内置工具执行期间禁止新建/切换会话，避免结果丢失', async () => {
      await h.click('#navChat');
      await sleep(220);
      await h.click(`#convList .conv-item[data-id="${convs.a.id}"]`);
      await sleep(250);
      const before = await getActiveConv(h);
      assert(before && before.id === convs.a.id, '预置：应位于会话甲');
      await switchAgentViaMenu(h, 'model-scout');
      const chipName = await h.cdp.eval(`document.getElementById('btnAgentChip').textContent.trim()`);
      assert(/模型猎手/.test(chipName), `应已切到模型猎手，实际 chip=${chipName}`);
      await resetComposer(h);
      const prevAsst = await assistantCount(h);
      await h.setInput('#input', '帮我看看 SlowLab/SlowRepo-GGUF 详情');
      await h.click('#btnSend');
      await h.cdp.waitFor(`!!document.querySelector('.tool-card.is-pending') || !!document.querySelector('.tool-card .tc-pending')`, { timeout: 5000, label: '进入工具执行中' });
      await h.click('#btnNewChat');
      await sleep(250);
      const activeAfterNew = await getActiveConv(h);
      // 再尝试切到会话乙
      const itemBExists = await h.cdp.eval(`!!document.querySelector('#convList .conv-item[data-id="${convs.b.id}"]')`);
      if (itemBExists) {
        await h.click(`#convList .conv-item[data-id="${convs.b.id}"]`);
        await sleep(250);
      }
      const activeAfterSwitch = await getActiveConv(h);
      const stillPending = await h.cdp.eval(`!!document.querySelector('.tool-card.is-pending')`);
      // 等工具完成（固定等待覆盖 Mock HF 2.8s 延迟，避免切换会话后 DOM 消失造成误判）
      await sleep(3300);
      await h.cdp.waitFor(`!document.querySelector('.tool-card.is-pending')`, { timeout: 8000, label: '工具执行完成' }).catch(() => {});
      await sleep(200);
      assert(activeAfterNew && activeAfterNew.id === convs.a.id, `工具执行中点击新对话不应清空当前会话，实际 ${JSON.stringify(activeAfterNew)}`);
      assert(activeAfterSwitch && activeAfterSwitch.id === convs.a.id, `工具执行中点击其他会话不应切换，实际 ${JSON.stringify(activeAfterSwitch)}`);
      // 清理：切回会话甲（若偏离）、切回通用助手
      const itemAExists = await h.cdp.eval(`!!document.querySelector('#convList .conv-item[data-id="${convs.a.id}"]')`);
      if (itemAExists) { await h.click(`#convList .conv-item[data-id="${convs.a.id}"]`); await sleep(260); }
      await switchAgentViaMenu(h, 'general');
      await resetComposer(h);
      await waitToastGone(h);
      const resultText = await h.cdp.eval(`document.querySelector('#msgStream .tool-response')?.textContent || ''`);
      return { activeAfterNew, activeAfterSwitch, stillPending, resultHasRepo: /SlowRepo/.test(resultText) };
    });

    // ================= 弹窗内全局快捷键隔离（疑似缺陷） =================
    await h.check('TC-FLOW-015 智能体编辑弹窗打开时，Ctrl+K / Ctrl+N 不应穿透到背后打开搜索或新对话', async () => {
      await closeAnyOverlay(h);
      await h.click('#navAgents');
      await sleep(320);
      await h.click('#btnNewAgent2');
      await h.cdp.waitFor(`!document.getElementById('agentModal').hidden`, { timeout: 3000, label: '新建智能体弹窗打开' });
      await sleep(200);
      await pressCtrl(h, 'k');
      await sleep(300);
      const afterK = await h.cdp.eval(`(() => ({ paletteHidden: document.getElementById('searchPalette').hidden, modalHidden: document.getElementById('agentModal').hidden, view: document.body.dataset.view }))()`);
      await pressCtrl(h, 'n');
      await sleep(320);
      const afterN = await h.cdp.eval(`(() => ({ modalHidden: document.getElementById('agentModal').hidden, view: document.body.dataset.view, activeConv: document.querySelector('#convList .conv-item.is-active')?.dataset.id || '' }))()`);
      await closeAnyOverlay(h);
      assert.strictEqual(afterK.paletteHidden, true, `弹窗内按 Ctrl+K 不应打开全局搜索，实际 ${JSON.stringify(afterK)}`);
      assert.strictEqual(afterN.modalHidden, false, 'Ctrl+N 不应关闭弹窗');
      assert.strictEqual(afterN.view, 'agents', `弹窗内按 Ctrl+N 不应切换视图到对话，实际 ${afterN.view}`);
      await h.click('#navChat');
      await sleep(220);
      return { afterK, afterN };
    });

    // ================= 智能体 CRUD =================
    await h.check('TC-FLOW-016 自定义智能体：空名校验、创建、编辑、二次确认删除', async () => {
      await h.click('#navAgents');
      await sleep(320);
      if (await h.cdp.eval(`(() => { const b = document.getElementById('btnAgentsBackAll'); return !!(b && !b.hidden); })()`)) {
        await h.click('#btnAgentsBackAll');
        await sleep(180);
      }
      await h.click('#btnNewAgent2');
      await h.cdp.waitFor(`!document.getElementById('agentModal').hidden`, { timeout: 3000, label: '新建智能体弹窗打开' });
      await h.setInput('#inputAgentName', '');
      await h.click('#btnAgentSave');
      await sleep(180);
      const errVisible = await h.cdp.eval(`(() => { const e = document.getElementById('agentFormError'); return !e.hidden && (e.textContent || '').trim().length > 0; })()`);
      assert(errVisible, '空名称保存应显示表单错误');
      await h.setInput('#inputAgentName', '端到端助手');
      await h.setInput('#inputAgentDesc', '用于全流程测试的自定义智能体');
      await h.setInput('#inputAgentPrompt', '你是端到端测试助手，请用简洁中文回答。');
      await h.click('#btnAgentSave');
      await h.cdp.waitFor(`document.getElementById('agentModal').hidden`, { timeout: 3000, label: '保存后弹窗关闭' });
      await h.cdp.waitFor(`Array.from(document.querySelectorAll('#agentsGrid .agent-card .ac-name')).some((e) => e.textContent.trim() === '端到端助手')`, { timeout: 3000, label: '新智能体卡片出现' });
      // 编辑
      const cardSel = `#agentsGrid .agent-card`;
      const editOk = await h.cdp.eval(`(() => { const card = Array.from(document.querySelectorAll('#agentsGrid .agent-card')).find((c) => c.querySelector('.ac-name')?.textContent.trim() === '端到端助手'); const b = card?.querySelector('[data-act="edit"]'); if (!b) return false; b.click(); return true; })()`);
      assert(editOk, '找不到新建智能体的编辑按钮');
      await h.cdp.waitFor(`!document.getElementById('agentModal').hidden`, { timeout: 3000, label: '编辑弹窗打开' });
      await h.setInput('#inputAgentName', '端到端助手2');
      await h.click('#btnAgentSave');
      await h.cdp.waitFor(`document.getElementById('agentModal').hidden`, { timeout: 3000, label: '编辑保存后弹窗关闭' });
      await h.cdp.waitFor(`Array.from(document.querySelectorAll('#agentsGrid .agent-card .ac-name')).some((e) => e.textContent.trim() === '端到端助手2')`, { timeout: 3000, label: '编辑后卡片更新' });
      // 删除两次确认
      const del1 = await h.cdp.eval(`(() => { const card = Array.from(document.querySelectorAll('#agentsGrid .agent-card')).find((c) => c.querySelector('.ac-name')?.textContent.trim() === '端到端助手2'); const b = card?.querySelector('[data-act="delete"]'); if (!b) return false; b.click(); return true; })()`);
      assert(del1, '找不到新建智能体的删除按钮');
      await sleep(180);
      const confirmText = await h.cdp.eval(`(() => { const card = Array.from(document.querySelectorAll('#agentsGrid .agent-card')).find((c) => c.querySelector('.ac-name')?.textContent.trim() === '端到端助手2'); return card?.querySelector('[data-act="delete"]')?.textContent || ''; })()`);
      assert(/再点一次/.test(confirmText), `第一次删除应进入二次确认，实际 ${confirmText}`);
      await h.cdp.eval(`(() => { const card = Array.from(document.querySelectorAll('#agentsGrid .agent-card')).find((c) => c.querySelector('.ac-name')?.textContent.trim() === '端到端助手2'); card?.querySelector('[data-act="delete"]')?.click(); return true; })()`);
      await sleep(280);
      const still = await h.cdp.eval(`Array.from(document.querySelectorAll('#agentsGrid .agent-card .ac-name')).some((e) => e.textContent.trim() === '端到端助手2')`);
      assert.strictEqual(still, false, '二次确认后自定义智能体应被删除');
      await waitToastGone(h);
      return { errVisible, edited: true, deleted: true };
    });

    // ================= 技能库导入 / 全局搜索技能 / 移除 =================
    await h.check('TC-FLOW-017 技能库导入、预览、全局搜索定位（修后）、移除闭环', async () => {
      await h.click('#btnOpenSkills');
      await h.cdp.waitFor(`!document.getElementById('skillModal').hidden`, { timeout: 3000, label: '技能库弹窗打开' });
      const beforeCount = await h.cdp.eval(`document.querySelectorAll('#skillList .skill-card').length`);
      const importText = `---\nname: 端到端测试技能\ndescription: 用于验证技能库导入与全局搜索定位\n---\n# 端到端测试技能\n\n你是一名端到端测试技能助手，请用「技能已生效」开头回答。\n`;
      await h.setInput('#skillImportText', importText);
      await h.click('#btnSkillImport');
      await h.cdp.waitFor(`Array.from(document.querySelectorAll('#skillList .skill-card .skill-card-name')).some((e) => e.textContent.trim() === '端到端测试技能')`, { timeout: 6000, label: '导入技能出现在技能库' });
      const afterCount = await h.cdp.eval(`document.querySelectorAll('#skillList .skill-card').length`);
      assert.strictEqual(afterCount, beforeCount + 1, '导入后技能卡片数应 +1');
      const skillId = await h.cdp.eval(`(() => { const card = Array.from(document.querySelectorAll('#skillList .skill-card')).find((c) => c.querySelector('.skill-card-name')?.textContent.trim() === '端到端测试技能'); return card ? card.dataset.skillId : ''; })()`);
      assert(skillId, '应取得导入技能 ID');
      await h.click('#btnSkillModalDone');
      await h.cdp.waitFor(`document.getElementById('skillModal').hidden`, { timeout: 3000, label: '技能库弹窗关闭' });
      // 全局搜索该技能：应能打开技能库并预览该技能（修前会跳到智能体页但找不到技能）
      await openPaletteWith(h, '端到端测试技能');
      await h.cdp.waitFor(`Array.from(document.querySelectorAll('#searchPaletteResults .b-sp-item')).some((b) => (b.textContent || '').includes('端到端测试技能'))`, { timeout: 3000, label: '全局搜索出现导入技能' });
      await h.click('#searchPaletteResults .b-sp-item');
      await sleep(420);
      const st = await h.cdp.eval(`(() => { const modal = document.getElementById('skillModal'); const card = document.querySelector(${JSON.stringify(`#skillList .skill-card[data-skill-id="${skillId}"]`)}); const pre = card?.querySelector('.skill-prompt-preview'); return { modalOpen: !modal.hidden, cardFound: !!card, previewShown: !!pre, previewText: pre ? pre.textContent.slice(0, 80) : '', view: document.body.dataset.view }; })()`);
      assert(st.modalOpen, `全局搜索导入技能应打开技能库，实际 ${JSON.stringify(st)}`);
      assert(st.cardFound, '技能库中应显示导入的技能卡片');
      assert(st.previewShown && /技能已生效/.test(st.previewText), `应展开该技能的指令预览，实际 ${JSON.stringify(st)}`);
      await h.cdp.shot(path.join(SHOTS, '07-skill-preview.png'));
      // 移除：二点确认
      await h.cdp.eval(`(() => { const card = document.querySelector(${JSON.stringify(`#skillList .skill-card[data-skill-id="${skillId}"]`)}); card?.querySelector('[data-skill-remove]')?.click(); return true; })()`);
      await sleep(200);
      const rmTxt = await h.cdp.eval(`document.querySelector(${JSON.stringify(`#skillList .skill-card[data-skill-id="${skillId}"]`)})?.querySelector('[data-skill-remove]')?.textContent || ''`);
      assert(/再点一次/.test(rmTxt), `第一次移除应进入确认态，实际 ${rmTxt}`);
      await h.cdp.eval(`(() => { document.querySelector(${JSON.stringify(`#skillList .skill-card[data-skill-id="${skillId}"]`)})?.querySelector('[data-skill-remove]')?.click(); return true; })()`);
      await h.cdp.waitFor(`!document.querySelector(${JSON.stringify(`#skillList .skill-card[data-skill-id="${skillId}"]`)})`, { timeout: 5000, label: '技能卡片移除' });
      await h.click('#btnSkillModalDone');
      await h.cdp.waitFor(`document.getElementById('skillModal').hidden`, { timeout: 3000, label: '技能库弹窗关闭' });
      assert.strictEqual(await h.cdp.eval(`document.getElementById('skillModal').hidden`), true);
      await waitToastGone(h);
      return { beforeCount, afterCount, skillId, searchModal: st.modalOpen };
    });

    // ================= 模型在线库 Mock HF =================
    await h.check('TC-FLOW-018 在线寻模（Mock HF）：推荐结果渲染、选择版本弹窗与关闭', async () => {
      await h.click('#navModels');
      await sleep(320);
      await h.click('#tabOnlineModels');
      await h.cdp.waitFor(`document.querySelectorAll('#viewModels .hf-card').length > 0 || !!document.querySelector('#viewModels .hf-empty-state')`, { timeout: 16000, label: '在线模型结果渲染' });
      const listState = await h.cdp.eval(`(() => ({ cards: document.querySelectorAll('#viewModels .hf-card').length, names: Array.from(document.querySelectorAll('#viewModels .hf-card-name')).map((e) => e.textContent.trim()), empty: !!document.querySelector('#viewModels .hf-empty-state'), status: (document.getElementById('hfStatusLine')?.textContent || '').trim() }))()`);
      assert(listState.cards > 0, `在线模型应至少渲染 1 张卡片，实际 ${JSON.stringify(listState)}`);
      assert(listState.names.some((n) => n.includes('Qwen4')), `应包含 Mock Qwen4 仓库，实际 ${JSON.stringify(listState.names)}`);
      await h.cdp.shot(path.join(SHOTS, '08-models-online.png'));
      const detailOk = await h.cdp.eval(`(() => { const card = Array.from(document.querySelectorAll('#viewModels .hf-card')).find((c) => (c.dataset.repo || '').includes('Qwen4')); const b = card?.querySelector('[data-hf-act="detail"]'); if (!b) return false; b.click(); return true; })()`);
      assert(detailOk, '找不到 Qwen4 卡片的「选择版本」按钮');
      await h.cdp.waitFor(`!document.getElementById('repoModal').hidden`, { timeout: 8000, label: '仓库详情弹窗打开' });
      await sleep(220);
      const repoState = await h.cdp.eval(`(() => ({ title: (document.getElementById('repoModalTitle')?.textContent || '').trim(), body: (document.getElementById('repoModalBody')?.textContent || '').slice(0, 400) }))()`);
      assert(/Qwen4/.test(repoState.title), `仓库弹窗标题异常: ${repoState.title}`);
      assert(/Q4_K_M|mmproj/.test(repoState.body), `仓库弹窗应展示量化/配件文件，实际: ${repoState.body}`);
      await h.cdp.shot(path.join(SHOTS, '09-models-repo-modal.png'));
      await pressEsc(h);
      await h.cdp.waitFor(`document.getElementById('repoModal').hidden`, { timeout: 3000, label: '仓库弹窗关闭' });
      return { cards: listState.cards, names: listState.names };
    });

    await h.check('TC-FLOW-019 本地模型页：筛选/清空、调参抽屉、体检横幅', async () => {
      await h.click('#tabLocalModels');
      await sleep(260);
      const st0 = await h.cdp.eval(`(() => ({ cards: document.querySelectorAll('#modelsGrid .model-card').length, total: document.getElementById('statTotal')?.textContent, loaded: document.getElementById('statLoaded')?.textContent }))()`);
      assert(st0.cards >= 2, `本地应至少 2 个模型，实际 ${JSON.stringify(st0)}`);
      await h.setInput('#modelFilterInput', 'zzzz');
      await sleep(220);
      assert.strictEqual(await h.cdp.eval(`document.querySelectorAll('#modelsGrid .model-card').length`), 0, '无匹配筛选应清空卡片');
      assert.strictEqual(await h.cdp.eval(`!!document.querySelector('#modelsGrid .model-filter-empty')`), true, '应显示无匹配提示');
      await h.setInput('#modelFilterInput', '');
      await sleep(220);
      assert.strictEqual(await h.cdp.eval(`document.querySelectorAll('#modelsGrid .model-card').length`), st0.cards, '清空筛选后卡片应恢复');
      await h.cdp.eval(`document.querySelector('#modelsGrid .model-card[data-id="VisModel"] [data-act="tune"]')?.click()`);
      await h.cdp.waitFor(`!document.getElementById('runParamsDrawer').hidden`, { timeout: 3000, label: '运行参数抽屉打开' });
      const rp = await h.cdp.eval(`(() => ({ ctx: document.getElementById('rpCtx')?.value || '' }))()`);
      assert(rp.ctx !== '', '运行参数抽屉应显示上下文值');
      await pressEsc(h);
      await cdpHideWait(h);
      // 体检
      await h.click('#btnHealthScan');
      await h.cdp.waitFor(`!document.getElementById('healthBanner').hidden`, { timeout: 10000, label: '体检横幅出现' });
      const hb = await h.cdp.eval(`(document.getElementById('healthBanner')?.textContent || '').trim()`);
      assert(/模型/.test(hb), `体检横幅文案异常: ${hb}`);
      await h.cdp.shot(path.join(SHOTS, '10-models-health.png'));
      await h.click('#navChat');
      await sleep(220);
      return { st0, hb: hb.slice(0, 80) };
    });

    // ================= 设置页 =================
    await h.check('TC-FLOW-020 设置页 7 个分区切换与关于版本一致', async () => {
      await h.click('#btnSettings');
      await sleep(300);
      const secs = ['service', 'inference', 'general', 'network', 'logs', 'engine', 'about'];
      const seen = [];
      for (const sec of secs) {
        await h.click(`#setNav .set-nav-item[data-set="${sec}"]`);
        await sleep(180);
        const st = await h.cdp.eval(`(() => ({ sec: document.getElementById('setNav')?.querySelector('.is-active')?.dataset.set || '', h: document.getElementById('drawerBody')?.getBoundingClientRect().height || 0 }))()`);
        assert.strictEqual(st.sec, sec, `设置分区 ${sec} 未激活`);
        assert(st.h > 100, `设置分区 ${sec} 内容区为空`);
        seen.push(sec);
      }
      const about = await h.cdp.eval(`(() => ({ v1: document.getElementById('aboutVersion')?.textContent?.trim() || '', v2: document.getElementById('aboutVersion2')?.textContent?.trim() || '' }))()`);
      assert(/v4\.8\.0/.test(about.v1) && /v4\.8\.0/.test(about.v2), `关于版本不一致: ${JSON.stringify(about)}`);
      await h.click('#setNav .set-nav-item[data-set="network"]');
      await sleep(220);
      await h.cdp.shot(path.join(SHOTS, '11-settings-network.png'));
      await h.click('#setNav .set-nav-item[data-set="about"]');
      await sleep(220);
      await h.cdp.shot(path.join(SHOTS, '11b-settings-about.png'));
      return { seen, about };
    });

    await h.check('TC-FLOW-021 设置校验：非法端口/上下文不保存并给出提示', async () => {
      await h.cdp.eval(`document.getElementById('navModels'); document.getElementById('btnSettings').click()`);
      await sleep(220);
      await h.click('#setNav .set-nav-item[data-set="service"]');
      await sleep(200);
      const origPort = await h.cdp.eval(`document.getElementById('inputPort').value`);
      await h.setInput('#inputPort', 'abc');
      await h.click('#btnPortSave');
      const t1 = await waitToast(h, '端口');
      await sleep(200);
      assert.strictEqual(await h.cdp.eval(`document.getElementById('inputPort').value`), origPort, '非法端口后输入框应恢复原值');
      await waitToastGone(h);
      await h.click('#setNav .set-nav-item[data-set="inference"]');
      await sleep(200);
      const origCtx = await h.cdp.eval(`document.getElementById('inputCtx').value`);
      await h.setInput('#inputCtx', '9999999');
      const t2 = await waitToast(h, '上下文长度');
      assert(/0.*1048576/.test(t2), `上下文非法提示异常: ${t2}`);
      await sleep(200);
      assert.strictEqual(await h.cdp.eval(`document.getElementById('inputCtx').value`), origCtx, '非法上下文后应恢复原值');
      await waitToastGone(h);
      // 非法自定义镜像地址（不保存）
      await h.click('#setNav .set-nav-item[data-set="network"]');
      await sleep(200);
      const origMirror = await h.cdp.eval(`document.getElementById('inputHfMirror').value`);
      await h.setInput('#inputHfMirror', 'ftp://bad-mirror');
      await h.click('#btnHfNetSave');
      const t3 = await waitToast(h, '保存失败|http');
      await sleep(250);
      const savedMirror = await h.cdp.eval(`window.launcher.info().then((r) => r.settings.hfCustomMirror || '')`);
      assert.strictEqual(savedMirror, origMirror, '非法镜像地址不应写入设置');
      await h.setInput('#inputHfMirror', origMirror);
      await waitToastGone(h);
      await h.click('#navChat');
      await sleep(200);
      return { t1, t2, t3 };
    });

    // ================= 响应式 / 溢出 / 截图 =================
    await h.check('TC-FLOW-022 1440×900 与最小窗口 1180×720 全页面无横向溢出且关键按钮可达', async () => {
      const measure = async () => h.cdp.eval(`(() => { const bad = []; const root = document.documentElement; const views = ['chat','agents','models','settings']; const de = root; return { bodyW: document.body.getBoundingClientRect().width, docScrollW: de.scrollWidth, innerW: innerWidth, innerH: innerHeight }; })()`);
      const out = {};
      await h.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1180, height: 720, deviceScaleFactor: 1, mobile: false });
      await sleep(300);
      for (const v of ['chat', 'agents', 'models', 'settings']) {
        if (v === 'settings') await h.click('#btnSettings'); else await h.click(`#nav${v[0].toUpperCase()}${v.slice(1)}`);
        await sleep(320);
        const m = await measure();
        out[v] = m;
        assert(m.docScrollW <= m.innerW + 1, `1180×720 ${v} 页面横向溢出: scrollW=${m.docScrollW} innerW=${m.innerW}`);
        if (v !== 'settings') await h.cdp.shot(path.join(SHOTS, `12-narrow-${v}.png`));
      }
      // 设置页也截图
      await h.cdp.shot(path.join(SHOTS, '12-narrow-settings.png'));
      // 验证顶栏关闭按钮仍在可视区内
      const topbar = await h.cdp.eval(`(() => { const ids = ['navChat','navAgents','navModels','btnSettings','winClose']; return ids.map((id) => { const el = document.getElementById(id); const r = el.getBoundingClientRect(); return { id, left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), visible: r.width > 0 && r.height > 0 && r.right <= innerWidth + 1 && r.left >= -1 }; }); })()`);
      for (const t of topbar) assert(t.visible, `1180×720 顶栏元素不可达: ${JSON.stringify(t)}`);
      await h.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      await sleep(300);
      await h.click('#navChat');
      await sleep(240);
      await h.cdp.shot(path.join(SHOTS, '13-final-chat.png'));
      return { out, topbar };
    });

    await h.check('TC-FLOW-024 内置工具智能体拒绝文本附件并提示切换；全局搜索视图截图', async () => {
      await h.click('#navChat');
      await sleep(220);
      await switchAgentViaMenu(h, 'model-scout');
      await resetComposer(h);
      await waitToastGone(h);
      await dragFilesTo(h, [h.files.txt], chatPeek.x, chatPeek.y);
      const toastText = await waitToast(h, '不支持图片或文本附件');
      const st = await h.cdp.eval(`(() => ({ chips: document.querySelectorAll('#attachRow .attach-chip').length, hintHidden: document.getElementById('visionHint').hidden, agent: (document.getElementById('btnAgentChip')?.textContent || '').trim() }))()`);
      assert.strictEqual(st.chips, 0, '内置工具不应接收文本附件');
      assert(/不支持图片或文本附件/.test(toastText), `内置工具附件提示异常: ${toastText}`);
      await waitToastGone(h);
      await switchAgentViaMenu(h, 'general');
      await sleep(220);
      await openPaletteWith(h, '技能');
      await sleep(220);
      await h.cdp.shot(path.join(SHOTS, '14-global-search-skills.png'));
      await pressEsc(h);
      await sleep(180);
      return { ...st, toastText };
    });

    await h.check('TC-FLOW-023 异常边界：无渲染异常/无未处理 console error', async () => {
      const exc = [...h.anyExceptions, ...h.cdp.exceptions];
      const cerr = [...h.anyConsoleErrors, ...h.cdp.consoleErrors];
      assert.strictEqual(exc.length, 0, `存在运行时异常: ${exc.join(' | ')}`);
      assert.strictEqual(cerr.length, 0, `存在未处理 console error: ${cerr.join(' | ')}`);
      return { exceptions: 0, consoleErrors: 0 };
    });

  } catch (e) {
    h.results.push({ name: 'FATAL', status: 'failed', durationMs: 0, detail: (e && e.stack) || String(e) });
    console.error('FATAL', e);
  } finally {
    try {
      if (h.cdp) {
        h.anyExceptions.push(...h.cdp.exceptions);
        h.anyConsoleErrors.push(...h.cdp.consoleErrors);
      }
    } catch {}
    try { await h.closeWindow(); } catch {}
    try { if (server) server.close(); } catch {}
    try { if (hfServer) hfServer.close(); } catch {}
    h.finishedAt = new Date().toISOString();
    const passed = h.results.filter((r) => r.status === 'passed').length;
    const failed = h.results.filter((r) => r.status === 'failed').length;
    const report = {
      suite: 'v4.3.0 full-flow E2E',
      startedAt: h.startedAt,
      finishedAt: h.finishedAt,
      base: h.base,
      summary: { total: h.results.length, passed, failed, exceptions: h.anyExceptions, consoleErrors: h.anyConsoleErrors },
      results: h.results
    };
    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2));
    console.log(`\n[summary] total=${h.results.length} passed=${passed} failed=${failed} exceptions=${h.anyExceptions.length} consoleErrors=${h.anyConsoleErrors.length}`);
    console.log(`[report] ${OUT_FILE}`);
    try { await h.cleanup(); } catch {}
    process.exitCode = failed ? 1 : 0;
  }
}

async function cdpHideWait(h) {
  await h.cdp.waitFor(`document.getElementById('runParamsDrawer').hidden`, { timeout: 3000, label: '运行参数抽屉关闭' });
  await sleep(200);
}

run();