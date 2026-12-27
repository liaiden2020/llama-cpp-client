'use strict';
/**
 * v3.9.0 真实本机 HTTP 代理端到端验证（Electron 隔离环境 + 独立代理子进程 + Mock 上游）
 *
 * 真实代理进程：本脚本以 `--proxy-child` 子进程启动标准 HTTP 正向代理（绝对 URL 转发 + CONNECT 隧道），
 * 所有转发请求自动附加 `X-Via-Test-Proxy: 1`；Mock 上游对缺少该请求头的请求一律返回 403，
 * 因此任何成功请求都必然经过代理，而非直连。
 *
 * 覆盖：
 *  R1 模型检索（Hugging Face search）走代理
 *  R2 模型文件下载（GGUF 小文件）走代理并落盘完整
 *  R3 引擎更新检查走代理
 *  R4 引擎包下载与升级走代理（安装新引擎成功）
 *  R5 代理不可用：模型检索 / 模型下载 / 引擎检查 / 引擎测速 均返回中文可操作错误提示，不崩溃
 *  R6 控制台无异常 + 代理日志证据汇总
 *
 * 运行：node scripts/test-e2e-v39-real-proxy.js
 * 产出：qa-results/v3.9/real-proxy/results.json + proxy-log.jsonl + proxy-evidence.json + shots/*.png
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const REPO = path.resolve(ROOT, '..');
const OUT = path.join(REPO, 'qa-results', 'v3.9', 'real-proxy');
const SHOTS = path.join(OUT, 'shots');
const ELECTRON_BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const VENDOR = path.join(ROOT, 'vendor', 'llama');
const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
const CSC = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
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

// ---------------------------------------------------------------------------
// 独立代理子进程模式
// ---------------------------------------------------------------------------
if (process.argv[2] === '--proxy-child') {
  const port = Number(process.argv[3]);
  const logPath = process.argv[4];
  const readyPath = process.argv[5];
  const appendLog = (obj) => {
    try {
      fs.appendFileSync(logPath, JSON.stringify(Object.assign({ at: new Date().toISOString() }, obj)) + '\n', 'utf8');
    } catch {
      /* 忽略 */
    }
  };
  const proxy = http.createServer((req, res) => {
    appendLog({ type: 'http', method: req.method, url: req.url, host: req.headers.host || '' });
    let target;
    try {
      target = new URL(req.url);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('proxy: bad absolute url');
      return;
    }
    if (target.protocol !== 'http:') {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('proxy: only http absolute url is supported in this proxy child');
      return;
    }
    const headers = Object.assign({}, req.headers, { host: target.host, 'x-via-test-proxy': '1' });
    const preq = http.request(
      {
        hostname: target.hostname,
        port: Number(target.port) || 80,
        path: target.pathname + target.search,
        method: req.method,
        headers
      },
      (pres) => {
        res.writeHead(pres.statusCode || 502, pres.headers);
        pres.pipe(res);
      }
    );
    preq.on('error', (e) => {
      try {
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`proxy upstream error: ${e.message}`);
      } catch {
        /* 忽略 */
      }
    });
    req.pipe(preq);
  });
  proxy.on('connect', (req, clientSocket, head) => {
    appendLog({ type: 'connect', target: req.url });
    const idx = String(req.url || '').lastIndexOf(':');
    const host = idx > 0 ? req.url.slice(0, idx) : req.url;
    const portNum = idx > 0 ? Number(req.url.slice(idx + 1)) : 443;
    const serverSocket = net.connect(portNum || 443, host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) serverSocket.write(head);
      serverSocket.pipe(clientSocket);
      clientSocket.pipe(serverSocket);
    });
    serverSocket.on('error', () => {
      try {
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      } catch {}
    });
    clientSocket.on('error', () => {
      try {
        serverSocket.destroy();
      } catch {}
    });
  });
  proxy.listen(port, '127.0.0.1', () => {
    fs.writeFileSync(readyPath, String(port), 'utf8');
  });
  process.on('SIGTERM', () => proxy.close(() => process.exit(0)));
  process.on('SIGINT', () => proxy.close(() => process.exit(0)));
  // 保持子进程存活
  setInterval(() => {}, 60000);
  return;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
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
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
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
        if (!/Failed to load resource|ERR_CONNECTION_REFUSED|net::ERR_|status of 400|status of 403|status of 404|status of 500/i.test(txt)) this.consoleErrors.push(txt);
      }
    });
  }
  send(method, params = {}, timeoutMs = 30000) {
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
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
        timer
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression, timeoutMs = 30000) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`页面执行异常: ${(d.exception && d.exception.description) || d.text}\n表达式: ${expression.slice(0, 240)}`);
    }
    return r.result ? r.result.value : undefined;
  }
  async waitFor(expression, { timeout = 15000, interval = 80, label = '' } = {}) {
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
    await sleep(220);
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(r.data, 'base64'));
    return filePath;
  }
  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

function compileFakeEngine(srcDir, buildNo) {
  fs.mkdirSync(srcDir, { recursive: true });
  const cs = path.join(srcDir, 'FakeLlama.cs');
  fs.writeFileSync(
    cs,
    `using System;
class FakeLlama {
  static int Main(string[] args) {
    string a = string.Join(" ", args);
    if (a.Contains("--version")) {
      Console.WriteLine("version: 1.2.0-dev (build ${buildNo}, commit 0a1b2c3d)");
      return 0;
    }
    return 1;
  }
}
`,
    'utf8'
  );
  const outExe = path.join(srcDir, 'llama.exe');
  execFileSync(CSC, ['/nologo', '/target:exe', `/out:${outExe}`, cs], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  fs.copyFileSync(outExe, path.join(srcDir, 'llama-server.exe'));
  return outExe;
}

async function startMockUpstream(goodBuf) {
  const ggufBuf = Buffer.concat([Buffer.from('GGUF', 'ascii'), Buffer.alloc(4096, 0x33)]);
  const digest = sha256(goodBuf);
  const state = {
    apiHits: 0,
    dlHits: 0,
    searchHits: 0,
    resolveHits: 0,
    directDenied: 0,
    proxyHeaderSeen: 0,
    deniedPaths: []
  };
  const sockets = new Set();
  let baseUrl = '';
  function serveZip(req, res) {
    const range = String(req.headers.range || '');
    let start = 0;
    const m = /bytes=(\d+)-/.exec(range);
    if (m) start = Number(m[1]);
    if (start >= goodBuf.length) {
      res.writeHead(416);
      res.end();
      return;
    }
    const headers = { 'Content-Type': 'application/zip', 'Content-Length': goodBuf.length - start, 'Accept-Ranges': 'bytes' };
    if (start > 0) headers['Content-Range'] = `bytes ${start}-${goodBuf.length - 1}/${goodBuf.length}`;
    res.writeHead(start > 0 ? 206 : 200, headers);
    res.end(goodBuf.subarray(start));
  }
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, baseUrl);
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (u.pathname === '/__control/state') return sendJson(200, state);
    if (req.headers['x-via-test-proxy'] === '1') state.proxyHeaderSeen += 1;
    else {
      state.directDenied += 1;
      state.deniedPaths.push(u.pathname);
      return sendJson(403, { error: 'direct request denied: must go through test proxy' });
    }
    if (u.pathname === '/repos/ggml-org/llama.cpp/releases') {
      state.apiHits += 1;
      return sendJson(200, [
        {
          tag_name: 'b13720',
          prerelease: true,
          published_at: '2026-12-27T10:00:00Z',
          html_url: 'https://github.com/ggml-org/llama.cpp/releases/tag/b13720',
          body: '## What\'s Changed\n- mock build 13720: proxy e2e',
          assets: [
            {
              name: 'llama-b13720-bin-win-vulkan-x64.zip',
              size: goodBuf.length,
              digest: `sha256:${digest}`,
              browser_download_url: `${baseUrl}/dl/good.zip`
            }
          ]
        }
      ]);
    }
    if (u.pathname === '/repos/liaiden2020/llama-cpp-client/releases/latest') return sendJson(404, { message: 'Not Found' });
    if (u.pathname === '/dl/good.zip') {
      state.dlHits += 1;
      return serveZip(req, res);
    }
    if (u.pathname === '/hf-mirror/api/models') {
      state.searchHits += 1;
      return sendJson(200, [
        {
          id: 'MockOrg/MockModel-GGUF',
          author: 'MockOrg',
          tags: ['gguf', 'llama'],
          likes: 12,
          downloads: 345,
          lastModified: '2026-12-27T00:00:00Z',
          createdAt: '2026-12-26T00:00:00Z',
          gated: false,
          cardData: {},
          pipeline_tag: 'text-generation'
        }
      ]);
    }
    if (u.pathname === '/hf-mirror/MockOrg/MockModel-GGUF/resolve/main/mock-model-q4.gguf') {
      state.resolveHits += 1;
      const range = String(req.headers.range || '');
      const m = /bytes=(\d+)-(\d*)/.exec(range);
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Math.min(ggufBuf.length, Number(m[2]) + 1) : ggufBuf.length;
        const body = ggufBuf.subarray(start, end);
        res.writeHead(206, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': body.length,
          'Content-Range': `bytes ${start}-${end - 1}/${ggufBuf.length}`,
          'Accept-Ranges': 'bytes'
        });
        res.end(body);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': ggufBuf.length, 'Accept-Ranges': 'bytes' });
      res.end(ggufBuf);
      return;
    }
    sendJson(404, { message: 'mock upstream route not found' });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    state,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      for (const s of sockets) {
        try {
          s.destroy();
        } catch {}
      }
    }
  };
}

class Harness {
  constructor({ base, userData, engineDir, mockBase, proxyUrl }) {
    this.base = base;
    this.userData = userData;
    this.engineDir = engineDir;
    this.mockBase = mockBase;
    this.proxyUrl = proxyUrl;
    this.modelsDir = path.join(base, 'models');
    this.llamaPort = 0;
    this.cdp = null;
    this.proc = null;
  }
  static async create(opts) {
    const h = new Harness(opts);
    h.llamaPort = await getFreePort();
    return h;
  }
  writeSettings() {
    const settings = {
      port: this.llamaPort,
      modelsDir: this.modelsDir,
      llamaExe: '',
      autoStart: false,
      closeToTray: false,
      ctxSize: 8192,
      parallelSlots: 1,
      flashAttn: 'on',
      kvCacheType: 'f16',
      threads: -1,
      temperature: 0.7,
      topP: 0.95,
      topK: 20,
      repeatPenalty: 1.05,
      maxTokens: 256,
      thinkingLevel: 'off',
      systemPrompt: '',
      hfRoute: 'custom',
      hfCustomMirror: `${this.mockBase}/hf-mirror`,
      hfProxy: this.proxyUrl,
      netProxy: this.proxyUrl,
      engineDownloadSource: 'official',
      engineCustomSource: '',
      engineCustomSources: []
    };
    fs.mkdirSync(this.userData, { recursive: true });
    fs.mkdirSync(this.modelsDir, { recursive: true });
    fs.writeFileSync(path.join(this.userData, 'settings.json'), JSON.stringify(settings, null, 2));
  }
  async launch() {
    this.writeSettings();
    const portFile = path.join(this.userData, 'DevToolsActivePort');
    try {
      if (fs.existsSync(portFile)) fs.unlinkSync(portFile);
    } catch {}
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    env.LLAMA_LAUNCHER_ENGINE_DIR = this.engineDir;
    env.LLAMA_LAUNCHER_GH_API = this.mockBase;
    env.LLAMA_LAUNCHER_SPEED_TEST_URL = `${this.mockBase}/dl/good.zip`;
    this.proc = spawn(ELECTRON_BIN, [ROOT, `--user-data-dir=${this.userData}`, '--remote-debugging-port=0', '--no-first-run'], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    this.proc.stderr.on('data', (b) => {
      stderr += b.toString('utf8');
    });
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
            if (page && page.webSocketDebuggerUrl) {
              wsUrl = page.webSocketDebuggerUrl;
              break;
            }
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
  async close() {
    if (this.cdp) {
      try {
        await this.cdp.eval('window.launcher.win.close(), true');
      } catch {}
      this.cdp.close();
      this.cdp = null;
    }
    if (this.proc && this.proc.exitCode === null) {
      await sleep(800);
      try {
        execFileSync('taskkill', ['/pid', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore' });
      } catch {}
      await sleep(300);
    }
  }
  async openSection(key) {
    await this.cdp.eval(`(() => { if (document.body.dataset.drawer !== 'open') document.getElementById('btnSettings').click(); return true; })()`);
    await this.cdp.waitFor(`document.body.dataset.drawer === 'open'`, { timeout: 8000, label: '设置抽屉打开' });
    await this.cdp.eval(`document.querySelector('.set-nav-item[data-set="${key}"]').click(), true`);
    await this.cdp.waitFor(`!document.querySelector('.set-section[data-set="${key}"]').hidden`, { timeout: 6000, label: key + ' 分区显示' });
    await sleep(200);
  }
  async click(sel) {
    const r = await this.cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return 'MISSING'; if (el.disabled) return 'DISABLED'; el.click(); return 'OK'; })()`);
    assert(r === 'OK', `点击失败 ${sel}: ${r}`);
  }
  async setValue(sel, value) {
    await this.cdp.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) throw new Error('missing ${sel}');
      const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
  }
  readSettings() {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.userData, 'settings.json'), 'utf8'));
    } catch {
      return null;
    }
  }
  async shot(name) {
    return this.cdp.shot(path.join(SHOTS, name));
  }
}

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v39-proxy-'));
  const userData = path.join(base, 'userData');
  const engineDir = path.join(base, 'engine');
  fs.cpSync(VENDOR, engineDir, { recursive: true });

  // 假引擎升级包（csc 编译 + 1.5MB 随机 payload）
  const zipSrc = path.join(base, 'zip-src');
  compileFakeEngine(zipSrc, 13720);
  fs.writeFileSync(path.join(zipSrc, 'payload-proxy-e2e.dll'), crypto.randomBytes(1536 * 1024));
  const zipPath = path.join(base, 'llama-b13720-bin-win-vulkan-x64.zip');
  execFileSync(TAR, ['-a', '-cf', zipPath, '-C', zipSrc, '.'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const goodBuf = fs.readFileSync(zipPath);

  const mock = await startMockUpstream(goodBuf);
  const proxyPort = await getFreePort();
  const proxyLogPath = path.join(base, 'proxy-log.jsonl');
  const proxyReady = path.join(base, 'proxy-ready');
  fs.writeFileSync(proxyLogPath, '', 'utf8');
  const proxyProc = spawn(process.execPath, [__filename, '--proxy-child', String(proxyPort), proxyLogPath, proxyReady], {
    stdio: 'ignore',
    windowsHide: true
  });
  const readyStart = Date.now();
  while (!fs.existsSync(proxyReady)) {
    if (Date.now() - readyStart > 8000) throw new Error('代理子进程未在 8 秒内就绪');
    await sleep(80);
  }
  const proxyUrl = `http://127.0.0.1:${proxyPort}`;
  const h = await Harness.create({ base, userData, engineDir, mockBase: mock.baseUrl, proxyUrl });
  const results = [];
  async function test(name, fn) {
    const t0 = Date.now();
    try {
      const detail = await fn();
      results.push({ name, status: 'passed', durationMs: Date.now() - t0, detail: typeof detail === 'string' ? detail : JSON.stringify(detail || '') });
      console.log(`  ok  ${name}${detail ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`);
    } catch (e) {
      results.push({ name, status: 'failed', durationMs: Date.now() - t0, detail: e.stack || e.message || String(e) });
      console.error(`  FAIL ${name}\n       ${e.stack || e.message || e}`);
    }
  }
  const readProxyLog = () => {
    try {
      return fs
        .readFileSync(proxyLogPath, 'utf8')
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };

  try {
    await h.launch();
    console.log(`[proxy-e2e] proxy=${proxyUrl}, upstream=${mock.baseUrl}, temp=${base}`);

    await test('R1 模型检索走真实代理：search 成功返回 MockOrg/MockModel-GGUF，代理日志记录绝对 URL，上游未拒绝直连', async () => {
      const r = await h.cdp.eval(`window.launcher.hf.search({ query: 'MockModel', sort: 'downloads', limit: 5 })`);
      assert(r && r.ok === true, '模型检索应成功: ' + JSON.stringify(r));
      assert(Array.isArray(r.items) && r.items.some((x) => x.id === 'MockOrg/MockModel-GGUF'), '应返回 Mock GGUF 模型: ' + JSON.stringify(r));
      const log = readProxyLog();
      assert(log.some((e) => e.type === 'http' && /\/hf-mirror\/api\/models\?/.test(e.url || '')), '代理日志缺少模型检索请求: ' + JSON.stringify(log.slice(-5)));
      assert(mock.state.searchHits >= 1, '上游应收到模型检索请求');
      assert(mock.state.directDenied === 0, '不应出现绕过代理的直连请求: ' + JSON.stringify(mock.state.deniedPaths));
      return `items=${r.items.length}, proxyLog=${log.length}, searchHits=${mock.state.searchHits}`;
    });

    await test('R2 模型文件下载走真实代理：小 GGUF 经代理下载并完整落盘（size=4100, 头=GGUF）', async () => {
      const started = await h.cdp.eval(`window.launcher.hf.startDownload({ repoId: 'MockOrg/MockModel-GGUF', files: [{ path: 'mock-model-q4.gguf' }], preflight: false })`);
      assert(started && started.ok === true && started.task && started.task.taskId, '启动下载失败: ' + JSON.stringify(started));
      const taskId = started.task.taskId;
      const start = Date.now();
      let task = null;
      while (Date.now() - start < 15000) {
        const l = await h.cdp.eval(`window.launcher.hf.listDownloads()`);
        task = (l && l.tasks || []).find((t) => t.taskId === taskId) || null;
        if (task && (task.status === 'done' || task.status === 'error' || task.status === 'cancelled')) break;
        await sleep(120);
      }
      assert(task && task.status === 'done', '模型下载任务未完成: ' + JSON.stringify(task));
      const dest = path.join(h.modelsDir, 'mock-model-q4.gguf');
      assert(fs.existsSync(dest), '模型文件未落盘: ' + dest);
      const buf = fs.readFileSync(dest);
      assert(buf.length === 4100 && buf.subarray(0, 4).toString('ascii') === 'GGUF', `模型文件内容异常: size=${buf.length}`);
      const log = readProxyLog();
      assert(log.some((e) => e.type === 'http' && /\/hf-mirror\/MockOrg\/MockModel-GGUF\/resolve\/main\/mock-model-q4\.gguf/.test(e.url || '')), '代理日志缺少模型下载请求');
      assert(mock.state.resolveHits >= 1, '上游应收到模型下载请求');
      assert(mock.state.directDenied === 0, '不应出现绕过代理的直连请求');
      return `task=${task.status}, file=${buf.length}B, resolveHits=${mock.state.resolveHits}`;
    });

    await test('R3 引擎更新检查走真实代理：发现 b13720，代理日志记录 GitHub API 请求', async () => {
      await h.openSection('engine');
      await h.click('#btnEngineCheck');
      await h.cdp.waitFor(`(() => { const c = document.getElementById('engineUpdateCard'); const t = (document.getElementById('engineLatestTag') || {}).textContent || ''; return c && !c.hidden && t.includes('b13720'); })()`, { timeout: 15000, label: '发现新引擎 b13720' });
      const log = readProxyLog();
      assert(log.some((e) => e.type === 'http' && /\/repos\/ggml-org\/llama\.cpp\/releases/.test(e.url || '')), '代理日志缺少引擎更新检查请求');
      assert(mock.state.apiHits >= 1, '上游应收到引擎更新 API 请求');
      assert(mock.state.directDenied === 0, '不应出现绕过代理的直连请求');
      await h.shot('01-engine-check-via-proxy.png');
      return `apiHits=${mock.state.apiHits}, proxyLog=${log.length}`;
    });

    await test('R4 引擎包下载与升级走真实代理：经代理下载 zip、校验并安装到 b13720', async () => {
      await h.click('#btnEngineUpgrade');
      await h.cdp.waitFor(`(() => { const r = document.getElementById('engineResult'); return r && !r.hidden && ((r.textContent || '').includes('引擎已更新到')); })()`, { timeout: 30000, label: '升级完成结果横幅' });
      await h.cdp.waitFor(`((document.getElementById('engineCurrentTag') || {}).textContent || '').trim() === 'b13720'`, { timeout: 10000, label: '当前引擎显示 b13720' });
      await sleep(250);
      await h.shot('02-engine-upgrade-via-proxy.png');
      assert(fs.existsSync(path.join(engineDir, 'payload-proxy-e2e.dll')), '新引擎 payload 应已安装');
      const log = readProxyLog();
      assert(log.some((e) => e.type === 'http' && /\/dl\/good\.zip/.test(e.url || '')), '代理日志缺少引擎包下载请求');
      assert(mock.state.dlHits >= 1, '上游应收到引擎包下载请求');
      assert(mock.state.directDenied === 0, '不应出现绕过代理的直连请求');
      return `dlHits=${mock.state.dlHits}, installed=b13720`;
    });

    await test('R5 代理不可用：模型检索/下载、引擎检查、引擎测速均给出中文可操作错误提示，不崩溃', async () => {
      const deadPort = await getFreePort();
      const deadProxy = `http://127.0.0.1:${deadPort}`;
      await h.openSection('network');
      await h.setValue('#inputHfProxy', deadProxy);
      await h.click('#btnHfNetSave');
      let disk = null;
      const dStart = Date.now();
      while (Date.now() - dStart < 8000) {
        disk = h.readSettings();
        if (disk && disk.netProxy === deadProxy) break;
        await sleep(100);
      }
      assert(disk && disk.netProxy === deadProxy && disk.hfProxy === deadProxy, '代理未写入设置: ' + JSON.stringify(disk && { net: disk.netProxy, hf: disk.hfProxy }));
      await h.cdp.waitFor(`((document.getElementById('hfNetResult') || {}).textContent || '').includes('代理不可用')`, { timeout: 10000, label: '网络检测显示代理不可用' });
      await h.cdp.eval(`(() => { const r = document.getElementById('hfNetResult'); if (r) r.scrollIntoView({ block: 'center' }); return true; })()`);
      await sleep(350);
      await h.shot('03-proxy-unavailable-network-test.png');

      // 使用未缓存过的关键词，避免命中 90 秒内存缓存
      const searchErr = await h.cdp.eval(`window.launcher.hf.search({ query: 'ProxyDownCheck', sort: 'downloads', limit: 5 })`);
      assert(searchErr && searchErr.ok === false, '代理不可用时模型检索应失败: ' + JSON.stringify(searchErr));
      const sMsg = String(searchErr.error || searchErr.message || '');
      assert(/无法通过代理/.test(sMsg) && /请确认代理软件正在运行/.test(sMsg) && /清空代理/.test(sMsg), '模型检索错误缺少中文代理提示: ' + sMsg);

      const checkErr = await h.cdp.eval(`window.launcher.engine.check({ force: true })`);
      assert(checkErr && checkErr.ok === false, '代理不可用时引擎检查应失败: ' + JSON.stringify(checkErr));
      const cMsg = String(checkErr.message || '');
      assert(/无法通过代理/.test(cMsg) && /请确认代理软件正在运行/.test(cMsg) && /清空代理/.test(cMsg), '引擎检查错误缺少中文代理提示: ' + cMsg);

      const speedErr = await h.cdp.eval(`window.launcher.engine.testSources({ customSources: [] })`);
      assert(speedErr && speedErr.ok === true && Array.isArray(speedErr.results), '测速调用本身不应抛错: ' + JSON.stringify(speedErr));
      const off = (speedErr.results || []).find((x) => x.kind === 'official') || {};
      assert(off.ok === false && /无法通过代理|代理/.test(String(off.error || '')), '测速错误缺少代理提示: ' + JSON.stringify(off));

      // 删除 R2 已下载的完整文件，确保本次真的经代理发起下载请求（否则会被“已存在完整文件”直接跳过）
      const cachedModelPath = path.join(h.modelsDir, 'mock-model-q4.gguf');
      if (fs.existsSync(cachedModelPath)) fs.unlinkSync(cachedModelPath);
      const dlStart = await h.cdp.eval(`window.launcher.hf.startDownload({ repoId: 'MockOrg/MockModel-GGUF', files: [{ path: 'mock-model-q4.gguf' }], preflight: false, force: true })`);
      assert(dlStart && dlStart.ok === true && dlStart.task && dlStart.task.taskId, '代理不可用下载任务启动返回异常: ' + JSON.stringify(dlStart));
      const taskId = dlStart.task.taskId;
      let dlTask = null;
      const t0 = Date.now();
      while (Date.now() - t0 < 12000) {
        const l = await h.cdp.eval(`window.launcher.hf.listDownloads()`);
        dlTask = (l && l.tasks || []).find((t) => t.taskId === taskId) || null;
        if (dlTask && (dlTask.status === 'error' || dlTask.status === 'done' || dlTask.status === 'cancelled')) break;
        await sleep(120);
      }
      assert(dlTask && dlTask.status === 'error', '代理不可用模型下载应失败: ' + JSON.stringify(dlTask));
      const dMsg = String(dlTask.error || dlTask.message || '');
      assert(/无法通过代理/.test(dMsg) && /请确认代理软件正在运行/.test(dMsg), '模型下载错误缺少中文代理提示: ' + dMsg);

      return `search="${sMsg.slice(0, 52)}…" | engine="${cMsg.slice(0, 52)}…" | download="${dMsg.slice(0, 52)}…"`;
    });

    const log = readProxyLog();
    const expected = [
      { key: 'modelSearch', re: /\/hf-mirror\/api\/models\?/ },
      { key: 'modelDownload', re: /\/hf-mirror\/MockOrg\/MockModel-GGUF\/resolve\/main\/mock-model-q4\.gguf/ },
      { key: 'engineCheck', re: /\/repos\/ggml-org\/llama\.cpp\/releases/ },
      { key: 'engineDownload', re: /\/dl\/good\.zip/ }
    ];
    const evidence = {
      at: new Date().toISOString(),
      proxyUrl,
      upstreamUrl: mock.baseUrl,
      proxyLogEntries: log.length,
      proxyLogSamples: log,
      upstreamState: mock.state,
      expectedPaths: expected.map((x) => ({ key: x.key, seen: log.some((e) => x.re.test(e.url || '')) }))
    };
    fs.writeFileSync(path.join(OUT, 'proxy-log.jsonl'), log.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    fs.writeFileSync(path.join(OUT, 'proxy-evidence.json'), JSON.stringify(evidence, null, 2), 'utf8');

    const ex = h.cdp ? h.cdp.exceptions.slice() : [];
    const ce = h.cdp ? h.cdp.consoleErrors.slice() : [];
    if (ex.length || ce.length) {
      results.push({ name: 'R6 控制台无异常', status: 'failed', durationMs: 0, detail: JSON.stringify({ ex, ce }) });
      console.error('  FAIL R6 控制台异常: ' + JSON.stringify({ ex, ce }));
    } else {
      results.push({ name: 'R6 控制台无异常', status: 'passed', durationMs: 0, detail: '无未捕获异常 / 无非预期 console.error' });
      console.log('  ok  R6 控制台无异常');
    }
  } finally {
    await h.close();
    try {
      execFileSync('taskkill', ['/pid', String(proxyProc.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {}
    await mock.close();
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {}
  }

  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.length - passed;
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ suite: 'v3.9-e2e-real-proxy', at: new Date().toISOString(), passed, failed, results }, null, 2), 'utf8');
  console.log(`\n[proxy-e2e] ${passed}/${results.length} passed, ${failed} failed → ${path.join(OUT, 'results.json')}`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});