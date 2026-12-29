/* v4.4-v4.6 E2E 复用测试脚手架（由 v4.3 E2E 脚手架抽取，路径指向 v4.4.0 features） */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const zlib = require('zlib');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const QAROOT = path.resolve(ROOT, '..', 'qa-results', 'v4.4.0', 'features');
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

/** v4.7.0 P0-②：内存中的迷你 GGUF（合法魔数 + 架构 kv，可被 preflight / verifyAndFinalize 识别） */
function makeFakeGgufBuffer({ name, arch, template, size = 8192 }) {
  const header = Buffer.alloc(24);
  header.write('GGUF', 0, 'ascii');
  header.writeUInt32LE(3, 4);
  header.writeBigUInt64LE(0n, 8);
  header.writeBigUInt64LE(3n, 16);
  const kvs = [kvString('general.architecture', arch), kvString('general.name', name), kvString('tokenizer.chat_template', template)];
  const head = Buffer.concat([header, ...kvs]);
  if (head.length > size) throw new Error('makeFakeGgufBuffer: size 太小');
  return Buffer.concat([head, Buffer.alloc(size - head.length, 0)]);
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
  // v4.7.0 P0-②：可下载的迷你 GGUF 文件库（供 /resolve/main/ 字节响应；不改动既有仓库/列表行为）
  const mockFiles = {
    'MockLab/Mini-GGUF/Mini-Q4_K_M.gguf': makeFakeGgufBuffer({ name: 'Mini-Q4', arch: 'llama', template: QWEN4_TEMPLATE, size: 8192 })
  };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, `http://127.0.0.1:${port}`);
    hits.push(u.pathname + (u.search || ''));
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    const p = decodeURIComponent(u.pathname);
    // v4.7.0 P0-②：文件字节响应（支持 Range / 206，供 hf-service 预检与断点续传下载）
    const resolveMatch = /^\/([^/]+\/[^/]+)\/resolve\/main\/(.+)$/.exec(p);
    if (req.method === 'GET' && resolveMatch) {
      const key = `${resolveMatch[1]}/${resolveMatch[2]}`;
      const buf = mockFiles[key];
      if (!buf) return sendJson(404, { error: 'file not found' });
      let start = 0;
      let end = buf.length - 1;
      let code = 200;
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
        if (m) {
          if (m[1] === '' && m[2] !== '') {
            start = Math.max(0, buf.length - parseInt(m[2], 10));
          } else {
            if (m[1] !== '') start = parseInt(m[1], 10);
            if (m[2] !== '') end = Math.min(parseInt(m[2], 10), buf.length - 1);
          }
          if (start > end || start >= buf.length) {
            res.writeHead(416, { 'Content-Range': `bytes */${buf.length}` });
            return res.end();
          }
          code = 206;
        }
      }
      const slice = buf.subarray(start, end + 1);
      const headers = {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(slice.length),
        'Accept-Ranges': 'bytes',
        'Content-Disposition': `attachment; filename="${path.basename(key).replace(/"/g, '')}"`
      };
      if (code === 206) headers['Content-Range'] = `bytes ${start}-${end}/${buf.length}`;
      res.writeHead(code, headers);
      return res.end(slice);
    }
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
            : repo === 'MockLab/Mini-GGUF'
              ? [{ type: 'file', path: 'Mini-Q4_K_M.gguf', size: 8192 }]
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
      if (repo === 'MockLab/Qwen4-Visual-GGUF' || repo === 'MockLab/Text-Model-GGUF' || repo === 'MockLab/Mini-GGUF') {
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
    // 可选：LLAMA_E2E_EXE 指向已打包可执行文件时做安装版冒烟；默认用开发版 Electron
    const packagedExe = process.env.LLAMA_E2E_EXE || '';
    const launchArgs = packagedExe
      ? [`--user-data-dir=${this.userData}`, '--remote-debugging-port=0', '--no-first-run', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding']
      : [ROOT, `--user-data-dir=${this.userData}`, '--remote-debugging-port=0', '--no-first-run', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'];
    this.proc = spawn(packagedExe || ELECTRON_BIN, launchArgs, {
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
module.exports = {
  ROOT, QAROOT, OUT_FILE, SHOTS, ELECTRON_BIN, sleep,
  getFreePort, startMockServer, startMockHfServer, writeFakeGguf, makeFakeGgufBuffer, makeSamplePng,
  Harness, runPowerShell, setClipboardText, setClipboardFiles, pressKey, pressEsc,
  rightClickAt, centerOf, dispatchDrag, dragFilesTo, waitToast, waitToastGone,
  chipsExpr, waitChips, clearChips, resetComposer, pickModel, switchAgentViaMenu,
  assistantCount, waitForNode, waitChatIdle, sendChat, waitConvCount, getActiveConv,
  rectOf, openInputMenu, syntheticDrag, lastUserParts, partsInfo
};
