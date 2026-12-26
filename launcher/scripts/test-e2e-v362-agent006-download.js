'use strict';
/**
 * v3.6.2 TC-AGENT-006 模型猎手在线链路：推荐列表 / 下载预检 / 断点续传 隔离 E2E
 *
 * 在线模拟：本机 127.0.0.1:<port> 起一个 Mock Hugging Face 服务，settings 里 hfRoute='custom'
 * + hfCustomMirror 指向它（hf-service routeBases() 优先走自定义线路），不访问外网、不改真实配置。
 *
 * 覆盖：
 *  A 模型猎手推荐：返回 ≥3 条推荐列表卡片、不卡在执行中、不调用对话接口
 *  B 从推荐卡「下载 Q4_K_M」→ 版本选择弹窗 → 开始下载：进入下载中任务、下载坞显示进度
 *  C 下载中途「取消并保留进度」：任务置为已取消、模型目录保留 .part 断点文件（0 < part < 全量）
 *  D 点「继续下载（断点续传）」：请求 Range 从已下载字节开始（206），直至下载完成、校验通过、文件入库、.part 清理
 *  E 空间预检：对一个体积超过磁盘剩余空间的仓库发起下载 → 被拦下并 toast 中文原因，不创建下载任务、不发起下载请求
 *  F 全程无未捕获异常 / console.error
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const QAROOT = path.resolve(ROOT, '..', 'qa-results', 'v3.6.2', 'tc-agent-006');
const SHOTS = path.join(QAROOT, 'shots');
const ELECTRON_BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DL_SIZE = 6 * 1024 * 1024; // 6 MB
const DL_FILE = 'Mock-Scout-4B-Q4_K_M.gguf';
const DL_REPO = 'unsloth/Mock-Scout-4B-GGUF';
const BIG_REPO = 'MockOrg/BigModel-GGUF';
const BIG_FILE = 'BigModel-70B-Q4_K_M.gguf';
const CHUNK = 32 * 1024;
const CHUNK_DELAY = 35;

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
function kvU32(key, value) {
  const type = Buffer.alloc(4);
  type.writeUInt32LE(4);
  const v = Buffer.alloc(4);
  v.writeUInt32LE(value >>> 0);
  return Buffer.concat([strField(key), type, v]);
}
function buildGgufBuffer({ size, arch, name, fileType }) {
  const kvs = [kvString('general.architecture', arch), kvString('general.name', name), kvU32('general.file_type', fileType)];
  const header = Buffer.alloc(24);
  header.write('GGUF', 0, 'ascii');
  header.writeUInt32LE(3, 4);
  header.writeBigUInt64LE(0n, 8);
  header.writeBigUInt64LE(BigInt(kvs.length), 16);
  const body = Buffer.concat([...kvs]);
  const out = Buffer.alloc(size, 0);
  Buffer.concat([header, body]).copy(out, 0);
  return out;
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

function makeRepos() {
  const now = Date.now();
  const day = 86400000;
  const mk = (id, downloads, likes, daysAgo, tags) => ({
    id,
    author: id.split('/')[0],
    likes,
    downloads,
    lastModified: new Date(now - daysAgo * day).toISOString(),
    createdAt: new Date(now - (daysAgo + 90) * day).toISOString(),
    gated: false,
    tags: ['gguf', ...tags],
    pipeline_tag: 'text-generation'
  });
  return [
    mk(DL_REPO, 2400000, 9000, 2, ['qwen3', 'text-generation']),
    mk('Qwen/Mock-A-8B-GGUF', 900000, 3000, 9, ['qwen3', 'text-generation']),
    mk('bartowski/Mock-B-7B-GGUF', 520000, 2100, 15, ['qwen3', 'text-generation']),
    mk('ggml-org/Mock-C-3B-GGUF', 310000, 1300, 55, ['llama', 'text-generation']),
    mk('TheBloke/Mock-D-13B-GGUF', 150000, 900, 400, ['llama', 'text-generation']),
    mk('someone/Mock-E-1B-GGUF', 22000, 120, 200, ['qwen3', 'text-generation'])
  ];
}

function startMockHf(port, state, modelsDir) {
  const repos = makeRepos();
  const repoMap = new Map(repos.map((r) => [r.id, r]));
  const bigDl = buildGgufBuffer({ size: 1024 * 1024, arch: 'qwen3', name: 'BigModel-70B', fileType: 15 });
  const dlBuf = buildGgufBuffer({ size: DL_SIZE, arch: 'qwen3', name: 'Mock-Scout-4B', fileType: 15 });
  state.dlBuf = dlBuf;

  const trees = {
    [DL_REPO]: [{ path: DL_FILE, type: 'file', size: DL_SIZE, lfs: { size: DL_SIZE } }],
    'Qwen/Mock-A-8B-GGUF': [{ path: 'Mock-A-8B-Q4_K_M.gguf', type: 'file', size: 4 * 1024 * 1024, lfs: { size: 4 * 1024 * 1024 } }],
    'bartowski/Mock-B-7B-GGUF': [{ path: 'Mock-B-7B-Q4_K_M.gguf', type: 'file', size: 5 * 1024 * 1024, lfs: { size: 4 * 1024 * 1024 + 1048576 } }],
    'ggml-org/Mock-C-3B-GGUF': [{ path: 'Mock-C-3B-Q4_K_M.gguf', type: 'file', size: 2 * 1024 * 1024, lfs: { size: 2 * 1024 * 1024 } }],
    'TheBloke/Mock-D-13B-GGUF': [{ path: 'Mock-D-13B-Q4_K_M.gguf', type: 'file', size: 8 * 1024 * 1024, lfs: { size: 8 * 1024 * 1024 } }],
    'someone/Mock-E-1B-GGUF': [{ path: 'Mock-E-1B-Q4_K_M.gguf', type: 'file', size: 1024 * 1024, lfs: { size: 1024 * 1024 } }]
  };
  repoMap.set(BIG_REPO, {
    id: BIG_REPO, author: 'MockOrg', likes: 120, downloads: 5000,
    lastModified: new Date(Date.now() - 5 * 86400000).toISOString(), gated: false, tags: ['gguf', 'qwen3'], pipeline_tag: 'text-generation'
  });

  function bigTree() {
    let free = 0;
    try {
      const st = fs.statfsSync(modelsDir);
      free = Number(st.bavail) * Number(st.bsize);
    } catch { free = 0; }
    const size = free > 0 ? free + 2 * 1024 * 1024 * 1024 : 600 * 1024 * 1024 * 1024;
    state.big = { freeBytes: free, declaredSize: size };
    return [{ path: BIG_FILE, type: 'file', size, lfs: { size } }];
  }

  function serveBuffer(req, res, buf, meta) {
    const total = buf.length;
    const range = req.headers.range || '';
    let start = 0;
    let end = total - 1;
    let partial = false;
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (m) {
      partial = true;
      if (m[1] !== '') {
        start = Number(m[1]);
        end = m[2] !== '' ? Math.min(Number(m[2]), total - 1) : total - 1;
      } else if (m[2] !== '') {
        start = Math.max(0, total - Number(m[2]));
      }
      if (start >= total) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        res.end();
        return;
      }
    }
    const len = end - start + 1;
    const rec = {
      repo: meta.repo, file: meta.file, range, start, end, partial,
      preflight: partial && start === 0 && end === 65535, at: Date.now(), sentBytes: 0, closed: false
    };
    state.resolveRequests.push(rec);
    const headers = { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Content-Length': String(len) };
    if (partial) headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
    res.writeHead(partial ? 206 : 200, headers);
    if (len <= 131072) {
      rec.sentBytes = len;
      res.end(buf.subarray(start, end + 1));
      return;
    }
    let pos = start;
    res.on('close', () => { rec.closed = true; });
    const tick = () => {
      if (res.destroyed || res.writableEnded) return;
      if (pos > end) { res.end(); return; }
      const next = Math.min(end + 1, pos + CHUNK);
      rec.sentBytes = next - start;
      res.write(buf.subarray(pos, next));
      pos = next;
      setTimeout(tick, CHUNK_DELAY);
    };
    tick();
  }

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, `http://127.0.0.1:${port}`);
    const p = u.pathname;
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    if (p === '/api/models') {
      state.apiCalls.push({ path: p, search: u.search, at: Date.now() });
      return sendJson(200, repos);
    }
    let m = /^\/api\/models\/([^/]+\/[^/]+)\/tree\/main$/.exec(p);
    if (m) {
      const repoId = m[1];
      state.apiCalls.push({ path: p, repoId, at: Date.now() });
      if (repoId === BIG_REPO) return sendJson(200, bigTree());
      if (trees[repoId]) return sendJson(200, trees[repoId]);
      return sendJson(404, { error: 'Repository not found' });
    }
    m = /^\/api\/models\/([^/]+\/[^/]+)$/.exec(p);
    if (m) {
      const repoId = m[1];
      state.apiCalls.push({ path: p, repoId, at: Date.now() });
      const r = repoMap.get(repoId);
      if (!r) return sendJson(404, { error: 'Repository not found' });
      return sendJson(200, r);
    }
    m = /^\/([^/]+\/[^/]+)\/resolve\/main\/(.+)$/.exec(p);
    if (m) {
      const repoId = m[1];
      const file = decodeURIComponent(m[2]);
      if (repoId === DL_REPO && file === DL_FILE) return serveBuffer(req, res, dlBuf, { repo: repoId, file });
      if (repoId === BIG_REPO && file === BIG_FILE) return serveBuffer(req, res, bigDl, { repo: repoId, file });
      state.resolveRequests.push({ repo: repoId, file, range: req.headers.range || '', unknown: true, at: Date.now() });
      return sendJson(404, { error: 'Entry not found' });
    }
    sendJson(404, { error: 'mock route not found: ' + p });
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
        if (!/Failed to load resource|net::ERR_|status of 400|status of 404|status of 500|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN/i.test(txt)) this.consoleErrors.push(txt);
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
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v362-agent006-'));
    this.userData = path.join(this.base, 'userData');
    this.modelsDir = path.join(this.base, 'models');
    fs.mkdirSync(this.userData, { recursive: true });
    fs.mkdirSync(this.modelsDir, { recursive: true });
    // 放一个与下载目标无关的既有本地模型，避免默认空目录特判（不参与断言）
    fs.writeFileSync(path.join(this.modelsDir, 'LocalSeed.gguf'), buildGgufBuffer({ size: 2 * 1024 * 1024, arch: 'llama', name: 'LocalSeed', fileType: 15 }));
    this.mockHf = { apiCalls: [], resolveRequests: [], big: null };
    this.cdp = null;
    this.proc = null;
    this.results = [];
    this.obs = {};
    this.llamaPort = 0;
    this.hfPort = 0;
    this.hfServer = null;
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
        diag = await this.cdp.eval(`JSON.stringify({toast:(document.getElementById('toast')?.textContent||'').trim(),toastShow:document.getElementById('toast')?.classList.contains('is-show'),dlItems:document.querySelectorAll('.dl-item').length,dlTexts:Array.from(document.querySelectorAll('.dl-item')).map(x=>x.innerText.replace(/\\s+/g,' ').slice(0,120)),cardErr:(document.querySelector('.tool-response:last-of-type .tc-error-text')?.textContent||'').slice(0,120),modalHidden:document.getElementById('repoModal')?.hidden})`);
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
      hfCustomMirror: `http://127.0.0.1:${this.hfPort}`,
      hfProxy: '',
      hfToken: ''
    };
    fs.writeFileSync(path.join(this.userData, 'settings.json'), JSON.stringify(settings, null, 2));
    return settings;
  }
  async launch() {
    this.llamaPort = await getFreePort();
    this.hfPort = await getFreePort();
    this.settings = this.writeSettings();
    this.hfServer = await startMockHf(this.hfPort, this.mockHf, this.modelsDir);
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
    await this.cdp.waitFor('!!window.launcher && !!document.getElementById("navAgents")', { timeout: 20000, label: '启动台首屏就绪' });
    await sleep(600);
    await this.cdp.eval(`(() => { const b = document.getElementById('btnUpdateLater'); if (b) b.click(); return true; })()`);
  }
  async closeWindow() {
    if (this.cdp) {
      try { await this.cdp.eval('window.launcher.win.close(), true'); } catch {}
      this.cdp.close();
      this.cdp = null;
    }
    if (this.proc && this.proc.exitCode === null) {
      await sleep(900);
      try { execFileSync('taskkill', ['/pid', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      await sleep(350);
    }
  }
  async cleanup() {
    await this.closeWindow();
    if (this.hfServer) {
      try { this.hfServer.close(); } catch {}
      try { if (this.hfServer.closeAllConnections) this.hfServer.closeAllConnections(); } catch {}
    }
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

async function waitNode(fn, timeout = 10000, interval = 80, label = '') {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (fn()) return true;
    await sleep(interval);
  }
  throw new Error('等待超时(Node 侧条件): ' + (label || String(fn).slice(0, 140)));
}

async function chooseSkill(h, id) {
  const open = await h.cdp.eval(`!document.getElementById('agentMenu').hidden`);
  if (!open) {
    await h.click('#btnAgentChip');
    await h.cdp.waitFor(`!document.getElementById('agentMenu').hidden`, { timeout: 4000, label: '技能菜单打开' });
  }
  await sleep(180);
  await h.click(`.am-item[data-agent=${JSON.stringify(id)}]`);
  await h.cdp.waitFor(`document.getElementById('agentChipName').textContent.trim() !== ''`, { timeout: 3000, label: '技能切换完成' });
  await sleep(260);
}

function toastExpr() {
  return `(() => { const t = document.getElementById('toast'); return { text: (t?.textContent || '').trim(), show: !!(t && t.classList.contains('is-show')) }; })()`;
}
async function waitToast(h, regexSource, timeout = 8000) {
  return h.cdp.waitFor(`(() => { const t = document.getElementById('toast'); const s = (t && t.textContent) || ''; return (t && t.classList.contains('is-show') && new RegExp(${JSON.stringify(regexSource)}).test(s)) ? s : ''; })()`, { timeout, interval: 60, label: 'toast /' + regexSource + '/' });
}
async function listTasks(h) {
  const r = await h.cdp.eval(`window.launcher.hf.listDownloads()`);
  return (r && r.tasks) || [];
}
function dockExpr() {
  return `(() => Array.from(document.querySelectorAll('#dlDock .dl-item')).map((it) => ({ cls: it.className, status: (it.querySelector('.dl-item-status')?.textContent || '').trim(), meta: (it.querySelector('.dl-item-meta')?.textContent || '').trim(), actions: Array.from(it.querySelectorAll('[data-dl-act]')).map((b) => ({ act: b.dataset.dlAct, text: b.textContent.trim(), primary: b.classList.contains('is-primary') })) })))()`;
}

async function run() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const h = new Harness();
  h.startedAt = new Date().toISOString();
  try {
    await h.launch();
    const partPath = path.join(h.modelsDir, `${DL_FILE}.part`);
    const destPath = path.join(h.modelsDir, DL_FILE);

    // ============================================================
    // A 模型猎手推荐列表
    // ============================================================
    await h.check('A 模型猎手（自定义在线线路）：返回 ≥3 条推荐列表、不卡在执行中、不调用对话接口', async () => {
      await chooseSkill(h, 'model-scout');
      const st = await h.cdp.eval(`(() => ({ name: document.getElementById('agentChipName').textContent.trim(), modelHidden: document.getElementById('btnModelPicker').hidden }))()`);
      assert.equal(st.name, '模型猎手', `应切到模型猎手，实际 ${st.name}`);
      await h.setInput('#input', '推荐适合我 16G 显卡的最新开源模型');
      await sleep(100);
      const t0 = Date.now();
      await h.click('#btnSend');
      await h.cdp.waitFor(`(() => { const cards = document.querySelectorAll('.tool-response'); const last = cards[cards.length - 1]; return !!(last && (last.querySelector('.tc-hf-list .hf-card') || last.querySelector('.tc-error-text'))); })()`, { timeout: 30000, interval: 150, label: '推荐结果卡出现' });
      const elapsedMs = Date.now() - t0;
      await sleep(400);
      const res = await h.cdp.eval(`(() => {
        const cards = document.querySelectorAll('.tool-response');
        const last = cards[cards.length - 1];
        return {
          err: (last.querySelector('.tc-error-text')?.textContent || '').trim(),
          summary: (last.querySelector('.tc-summary')?.textContent || '').trim(),
          items: Array.from(last.querySelectorAll('.tc-hf-list .hf-card')).map((c) => ({ repo: c.dataset.repo || '', name: (c.querySelector('.hf-card-name')?.textContent || '').trim(), rec: c.classList.contains('is-recommend'), topPick: (c.querySelector('.hf-toppick')?.textContent || '').replace(/\\s+/g, ' ').trim(), btns: Array.from(c.querySelectorAll('[data-hf-act]')).map((b) => ({ act: b.dataset.hfAct, quant: b.dataset.quant || '', text: b.textContent.trim() })) })),
          pending: !!last.querySelector('.is-pending'),
          stream: !!document.querySelector('.msg-assistant.is-streaming'),
          inputUsable: !document.getElementById('input').disabled
        };
      })()`);
      h.obs.recommend = { elapsedMs, ...res };
      await h.cdp.shot(path.join(SHOTS, '01-scout-recommend.png'));
      assert(!res.err, `不应出现错误卡：${res.err}`);
      assert(res.items.length >= 3, `推荐列表应 ≥3 条，实际 ${res.items.length}`);
      assert(!res.pending && !res.stream, '不应停留在执行中/流式状态');
      assert(res.inputUsable, '结果出现后输入框应可用');
      assert(/为你找到 \d+ 个/.test(res.summary), `摘要应说明找到的模型数：${res.summary}`);
      const target = res.items.find((x) => x.repo === DL_REPO);
      assert(target, `推荐列表应包含目标仓库 ${DL_REPO}`);
      assert(target.btns.some((b) => b.act === 'detail' && b.quant === 'Q4_K_M' && /下载 Q4_K_M/.test(b.text)), `目标卡片应有「下载 Q4_K_M」按钮：${JSON.stringify(target.btns)}`);
      assert(res.items.slice(0, 4).every((x) => x.topPick), `前 4 名应有推荐量化信息：${JSON.stringify(res.items.map((x) => x.topPick))}`);
      return `用时 ${elapsedMs}ms；列表 ${res.items.length} 条；摘要「${res.summary.slice(0, 46)}…」；首位=${res.items[0].repo}（推荐量化：${res.items[0].topPick}）`;
    });

    // ============================================================
    // B 从推荐卡进入版本选择弹窗 → 开始下载
    // ============================================================
    await h.check('B 点推荐卡「下载 Q4_K_M」→ 弹窗预选该规格 → 开始下载：任务进入下载中并显示进度', async () => {
      const btnSel = `.tc-hf-list .hf-card[data-repo="${DL_REPO}"] [data-hf-act="detail"][data-quant="Q4_K_M"]`;
      await h.click(btnSel);
      await h.cdp.waitFor(`(() => { const m = document.getElementById('repoModal'); const b = document.getElementById('btnRepoDownload'); return !!(m && !m.hidden && !b.disabled && document.querySelector('#repoModalBody .quant-group-card.is-selected')); })()`, { timeout: 10000, interval: 100, label: '版本选择弹窗就绪' });
      const modal = await h.cdp.eval(`(() => {
        const sel = document.querySelector('#repoModalBody .quant-group-card.is-selected');
        return {
          title: document.getElementById('repoModalTitle').textContent.trim(),
          selected: (sel?.querySelector('.qg-label')?.textContent || '').trim(),
          sub: (sel?.querySelector('.qg-sub')?.textContent || '').trim(),
          preflight: document.getElementById('chkDownloadPreflight').checked,
          btn: document.getElementById('btnRepoDownload').textContent.trim(),
          rows: Array.from(document.querySelectorAll('#repoModalBody .quant-group-card.is-main .qg-label')).map((x) => x.textContent.trim())
        };
      })()`);
      h.obs.modal = modal;
      await h.cdp.shot(path.join(SHOTS, '02-repo-modal-preselect.png'));
      assert(modal.title.includes(DL_REPO), `弹窗标题应含仓库名：${modal.title}`);
      assert.equal(modal.selected, 'Q4_K_M', `应预选 Q4_K_M：${modal.selected}`);
      assert(modal.preflight === true, '下载前预检应默认勾选');
      assert(/6\.00 MB|6 MB/.test(modal.sub), `弹窗应显示文件体积约 6 MB：${modal.sub}`);

      const before = h.mockHf.resolveRequests.length;
      await h.click('#btnRepoDownload');
      const toast = await waitToast(h, '已开始下载');
      await h.cdp.waitFor(`document.getElementById('repoModal').hidden === true`, { timeout: 4000, interval: 80, label: '弹窗关闭' });
      // 下载中任务出现且进度前进
      let task = null;
      const start = Date.now();
      while (Date.now() - start < 12000) {
        const tasks = await listTasks(h);
        task = tasks.find((t) => t.repoId === DL_REPO && t.status === 'running');
        if (task && task.loadedBytes >= 1200000) break;
        await sleep(120);
      }
      const dock = await h.cdp.eval(dockExpr());
      h.obs.b = { toast, task, dock };
      await h.cdp.shot(path.join(SHOTS, '03-downloading.png'));
      assert(task, '应存在 running 的下载任务');
      assert(task.loadedBytes >= 1200000 && task.loadedBytes < DL_SIZE, `下载中进度应在推进且未完成：${task.loadedBytes}/${DL_SIZE}`);
      assert.equal(task.totalBytes, DL_SIZE, `任务总字节应为 ${DL_SIZE}`);
      const item = dock.find((d) => d.cls.includes('is-running'));
      assert(item, `下载坞应有下载中条目：${JSON.stringify(dock)}`);
      assert.equal(item.status, '下载中');
      assert(item.actions.some((a) => a.act === 'cancel' && a.text.includes('取消并保留进度')), `下载中条目应有「取消并保留进度」：${JSON.stringify(item.actions)}`);
      const preflightReq = h.mockHf.resolveRequests.slice(before).find((r) => r.preflight);
      assert(preflightReq, '开始下载前应发起预检请求（Range: bytes=0-65535）');
      return `toast「${toast}」；弹窗预选 ${modal.selected}（${modal.sub}）；任务 loaded=${task.loadedBytes}/${task.totalBytes}；预检请求 range=${preflightReq.range}；坞条目「${item.status}：${item.meta.slice(0, 50)}」`;
    });

    // ============================================================
    // C 中途取消
    // ============================================================
    await h.check('C 下载中途「取消并保留进度」：任务置为已取消、保留 .part 断点文件（0 < part < 全量）', async () => {
      await h.click('#dlDock .dl-item.is-running [data-dl-act="cancel"]');
      const toast = await waitToast(h, '已取消下载');
      await h.cdp.waitFor(`!!document.querySelector('#dlDock .dl-item.is-cancelled')`, { timeout: 10000, interval: 100, label: '已取消条目出现' });
      await sleep(400);
      const dock = await h.cdp.eval(dockExpr());
      const tasks = await listTasks(h);
      const task = tasks.find((t) => t.repoId === DL_REPO);
      const partExists = fs.existsSync(partPath);
      const partSize = partExists ? fs.statSync(partPath).size : -1;
      const dlReq = h.mockHf.resolveRequests.filter((r) => r.repo === DL_REPO && !r.preflight);
      const firstReq = dlReq[0];
      h.obs.c = { toast, task, dock, partExists, partSize, firstReq, allReq: dlReq };
      await h.cdp.shot(path.join(SHOTS, '04-cancelled-with-part.png'));
      assert(task && task.status === 'cancelled', `任务应为 cancelled：${JSON.stringify(task && task.status)}`);
      assert(String(task.message).includes('.part'), `取消文案应说明保留 .part：${task.message}`);
      const item = dock.find((d) => d.cls.includes('is-cancelled'));
      assert(item, `下载坞应有已取消条目：${JSON.stringify(dock)}`);
      assert.equal(item.status, '已取消');
      assert(item.actions.some((a) => a.act === 'retry' && a.text.includes('继续下载（断点续传）')), `已取消条目应有「继续下载（断点续传）」：${JSON.stringify(item.actions)}`);
      assert(partExists, `.part 断点文件应存在：${partPath}`);
      assert(partSize > 0 && partSize < DL_SIZE, `.part 大小应在 (0, ${DL_SIZE}) 区间，实际 ${partSize}`);
      assert(!fs.existsSync(destPath), '取消后不应产生完整成品文件');
      assert(firstReq && firstReq.start === 0 && /^bytes=0-$/.test(firstReq.range), `首次下载请求应从头开始（Range: bytes=0-）：${JSON.stringify(firstReq && { range: firstReq.range, start: firstReq.start })}`);
      return `toast「${toast}」；任务 cancelled，message「${task.message.slice(0, 34)}…」；坞条目「${item.status} / ${item.meta.slice(0, 30)}」；.part=${partSize} B（全量 ${DL_SIZE} B）；首请求 Range=${firstReq.range}`;
    });

    // ============================================================
    // D 断点续传直至完成
    // ============================================================
    await h.check('D 点「继续下载（断点续传）」：Range 从已下载字节开始（206 续传）直至完成、校验通过入库、.part 清理', async () => {
      const partSize = fs.statSync(partPath).size;
      const beforeReqs = h.mockHf.resolveRequests.length;
      await h.click('#dlDock .dl-item.is-cancelled [data-dl-act="retry"]');
      // 等待续传请求（排除预检）
      let resumeReq = null;
      const start = Date.now();
      while (Date.now() - start < 15000) {
        const list = h.mockHf.resolveRequests.slice(beforeReqs).filter((r) => r.repo === DL_REPO && !r.preflight);
        if (list.length) { resumeReq = list[0]; break; }
        await sleep(80);
      }
      assert(resumeReq, '继续下载应发起新的下载请求');
      assert.equal(resumeReq.range, `bytes=${partSize}-`, `续传请求 Range 应从已下载字节 ${partSize} 开始：${resumeReq.range}`);
      assert.equal(resumeReq.start, partSize, `续传起始偏移应等于 .part 大小：${resumeReq.start}`);
      assert.equal(resumeReq.partial, true, '续传应走 206 Partial Content');
      await h.cdp.waitFor(`!!document.querySelector('#dlDock .dl-item.is-done')`, { timeout: 30000, interval: 150, label: '下载完成条目出现' });
      const toast = await waitToast(h, '模型下载完成', 6000).catch(() => '');
      await sleep(400);
      const dock = await h.cdp.eval(dockExpr());
      const tasks = await listTasks(h);
      const mine = tasks.filter((t) => t.repoId === DL_REPO).sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
      const task = mine.find((t) => t.status === 'done') || mine[mine.length - 1];
      const exists = fs.existsSync(destPath);
      const finalSize = exists ? fs.statSync(destPath).size : -1;
      const magic = exists ? fs.readFileSync(destPath).subarray(0, 4).toString('ascii') : '';
      const partLeft = fs.existsSync(partPath);
      h.obs.d = { partSize, resumeReq: { range: resumeReq.range, start: resumeReq.start, end: resumeReq.end, partial: resumeReq.partial }, toast, task, tasksForRepo: mine.map((t) => ({ status: t.status, startedAt: t.startedAt, loadedBytes: t.loadedBytes })), dock, finalSize, magic, partLeft };
      await h.cdp.shot(path.join(SHOTS, '05-resumed-done.png'));
      assert(task && task.status === 'done', `任务应为 done：${JSON.stringify(task && { status: task.status, message: task.message, error: task.error })}`);
      assert(task.message.includes('已下载并校验通过') && task.message.includes('已放入模型目录'), `完成文案不符：${task.message}`);
      assert.equal(task.totalBytes, DL_SIZE);
      assert.equal(task.loadedBytes, DL_SIZE);
      const item = dock.find((d) => d.cls.includes('is-done'));
      assert(item && item.status === '已完成', `下载坞应有已完成条目：${JSON.stringify(dock)}`);
      assert(item.actions.some((a) => a.act === 'goto-model' && a.text.includes('去模型中心使用')), `已完成条目应有「去模型中心使用」：${JSON.stringify(item.actions)}`);
      assert(exists, `成品文件应写入模型目录：${destPath}`);
      assert.equal(finalSize, DL_SIZE, `成品大小应为 ${DL_SIZE}，实际 ${finalSize}`);
      assert.equal(magic, 'GGUF', `成品应通过文件头校验（GGUF）：${magic}`);
      assert(!partLeft, '.part 断点文件应在完成后清理/改名');
      assert(toast && toast.includes('模型下载完成'), `应弹出完成提示：${toast}`);
      return `断点 ${partSize} B → 续传 Range=${resumeReq.range}（206，${resumeReq.start}-${resumeReq.end}）→ done；成品 ${finalSize} B、magic=${magic}、.part 残留=${partLeft}；坞「${item.status} / ${item.meta}」`;
    });

    // ============================================================
    // E 空间预检拦截
    // ============================================================
    await h.check('E 空间预检：对体积超过磁盘剩余空间的仓库发起下载 → 拦截并 toast 中文原因、不创建任务、不发起下载请求', async () => {
      const beforeReqs = h.mockHf.resolveRequests.length;
      await h.setInput('#input', `${BIG_REPO} 详情`);
      await sleep(100);
      await h.click('#btnSend');
      await h.cdp.waitFor(`(() => { const cards = document.querySelectorAll('.tool-response'); const last = cards[cards.length - 1]; return !!(last && (last.querySelector('.tc-repo-quants [data-hf-act="quick-dl"]') || last.querySelector('.tc-error-text'))); })()`, { timeout: 20000, interval: 150, label: '仓库详情卡出现' });
      await sleep(300);
      const card = await h.cdp.eval(`(() => { const cards = document.querySelectorAll('.tool-response'); const c = cards[cards.length - 1]; return { err: (c.querySelector('.tc-error-text')?.textContent || '').trim(), rows: Array.from(c.querySelectorAll('.tc-repo-quants .tc-quant-row')).map((r) => ({ text: r.innerText.replace(/\\s+/g, ' ').trim().slice(0, 80), btn: (r.querySelector('[data-hf-act="quick-dl"]')?.textContent || '').trim() })), summary: (c.querySelector('.tc-summary')?.textContent || '').trim() }; })()`);
      h.obs.e = { card, big: h.mockHf.big };
      assert(!card.err, `仓库详情不应出错：${card.err}`);
      assert(card.rows.length >= 1, `详情卡应有量化行：${JSON.stringify(card)}`);
      await h.cdp.shot(path.join(SHOTS, '06-big-repo-card.png'));
      const clickRes = await h.cdp.eval(`(() => { const cards = document.querySelectorAll('.tool-response'); const last = cards[cards.length - 1]; const el = last && last.querySelector('[data-hf-act="quick-dl"]'); if (!el) return 'MISSING'; el.click(); return 'OK'; })()`);
      assert.equal(clickRes, 'OK', '详情卡里应有 quick-dl 下载按钮');
      const toast = await waitToast(h, '磁盘剩余空间不足', 8000);
      await sleep(300);
      const t = await h.cdp.eval(toastExpr());
      const tasks = await listTasks(h);
      const newReqs = h.mockHf.resolveRequests.slice(beforeReqs).filter((r) => r.repo === BIG_REPO);
      h.obs.e.toast = t;
      h.obs.e.tasksForBig = tasks.filter((x) => x.repoId === BIG_REPO).length;
      h.obs.e.bigReqs = newReqs.length;
      await h.cdp.shot(path.join(SHOTS, '07-space-precheck-blocked.png'));
      assert(/^无法下载：模型目录磁盘剩余空间不足：还需约 .+，当前仅剩 .+。请清理磁盘或更换模型目录。$/.test(t.text), `空间不足提示文案不符：${t.text}`);
      assert.equal(tasks.filter((x) => x.repoId === BIG_REPO).length, 0, '不应创建下载任务');
      assert.equal(newReqs.length, 0, '空间预检拦截后不应发起任何文件下载请求');
      const freeGiB = h.mockHf.big && h.mockHf.big.freeBytes ? (h.mockHf.big.freeBytes / 1073741824).toFixed(1) : '?';
      const needGiB = h.mockHf.big && h.mockHf.big.declaredSize ? (h.mockHf.big.declaredSize / 1073741824).toFixed(1) : '?';
      return `声明体积 ${needGiB} GiB（磁盘剩余 ${freeGiB} GiB）→ toast「${t.text}」；任务数=0；下载请求数=0`;
    });

    await h.check('F 全程无未捕获异常 / console.error', async () => {
      assert.equal(h.cdp.exceptions.length, 0, `页面异常: ${h.cdp.exceptions.join(' | ')}`);
      assert.equal(h.cdp.consoleErrors.length, 0, `console.error: ${h.cdp.consoleErrors.join(' | ')}`);
      return 'exceptions=0, consoleErrors=0';
    });

    const passed = h.results.filter((r) => r.status === 'passed').length;
    const failed = h.results.filter((r) => r.status === 'failed').length;
    h.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(QAROOT, 'results.json'), JSON.stringify({
      suite: 'test-e2e-v362-agent006-download.js',
      startedAt: h.startedAt,
      finishedAt: h.finishedAt,
      node: process.version,
      mock: {
        hfBase: `http://127.0.0.1:${h.hfPort}`,
        dlRepo: DL_REPO, dlFile: DL_FILE, dlSize: DL_SIZE, bigRepo: BIG_REPO, bigFile: BIG_FILE,
        apiCalls: h.mockHf.apiCalls.map((c) => ({ path: c.path, repoId: c.repoId || '', search: c.search || '' })),
        resolveRequests: h.mockHf.resolveRequests.map((r) => ({ repo: r.repo, file: r.file, range: r.range, start: r.start, end: r.end, partial: r.partial, preflight: r.preflight, sentBytes: r.sentBytes, closed: r.closed })),
        big: h.mockHf.big
      },
      passed,
      failed,
      results: h.results,
      observations: h.obs
    }, null, 2));
    console.log(`\nv3.6.2 TC-AGENT-006 在线下载/续传/空间预检 E2E: ${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
  } catch (e) {
    console.error('v3.6.2 TC-AGENT-006 E2E 运行失败:', e);
    try {
      fs.writeFileSync(path.join(QAROOT, 'results.json'), JSON.stringify({ suite: 'test-e2e-v362-agent006-download.js', startedAt: h.startedAt, finishedAt: new Date().toISOString(), fatal: String((e && e.stack) || e), results: h.results, observations: h.obs }, null, 2));
    } catch {}
    process.exitCode = 1;
  } finally {
    await h.cleanup();
    setTimeout(() => process.exit(process.exitCode || 0), 500).unref();
  }
}

run().catch((e) => { console.error('v3.6.2 TC-AGENT-006 E2E 运行失败:', e); process.exitCode = 1; });