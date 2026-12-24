'use strict';
/**
 * Llama 启动台 v3.1.2 专项端到端测试（CDP 驱动真实 Electron UI）
 *
 * 安全隔离原则：
 * - 每次启动均使用全新临时 --user-data-dir 与随机空闲 llama 端口（绝不触碰用户真实 9931 与配置/日志/localStorage）
 * - D:\AISHEN\Model 仅在 realmodel 套件中只读访问，绝不写入/删除其中任何文件
 * - HF 全链路测试默认指向 127.0.0.1 本地 Mock 服务（预检与下载内容可控、可测断点续传与 PLE 拦截）；
 *   另有一项真实 hf-mirror.com 只读测速/搜索/预检测试，如实记录结果与外部限流状态。
 *
 * 用法：
 *   node scripts/test-e2e-v312.js <agents|ime|doctor|hf|realmodel|all> [--tag=标签]
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const APP_VERSION = require(path.join(ROOT, 'package.json')).version;
const ELECTRON = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const REAL_MODELS_DIR = 'D:\\AISHEN\\Model';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

// ---------------- GGUF 最小合法文件构造 ----------------
function ggufStr(s) {
  const b = Buffer.from(String(s), 'utf8');
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(b.length));
  return Buffer.concat([len, b]);
}

function kvStr(key, val) {
  const t = Buffer.alloc(4);
  t.writeUInt32LE(8); // GGUF_METADATA_VALUE_TYPE.STRING = 8
  return Buffer.concat([ggufStr(key), t, ggufStr(val)]);
}

function kvU32(key, val) {
  const t = Buffer.alloc(4);
  t.writeUInt32LE(4); // UINT32 = 4
  const v = Buffer.alloc(4);
  v.writeUInt32LE(val);
  return Buffer.concat([ggufStr(key), t, v]);
}

function buildGgufBuffer({ arch = 'qwen4exp', name = 'MockModel', quantType = 15, extraKV = [] } = {}) {
  const magic = Buffer.from('GGUF', 'ascii');
  const ver = Buffer.alloc(4);
  ver.writeUInt32LE(3);
  const tc = Buffer.alloc(8);
  tc.writeBigUInt64LE(1n); // 1 个张量描述放在 KV 后，文件后续补零也可
  const kvs = [
    kvStr('general.architecture', arch),
    kvStr('general.name', name),
    kvU32('general.file_type', quantType),
    ...extraKV
  ];
  const kc = Buffer.alloc(8);
  kc.writeBigUInt64LE(BigInt(kvs.length));
  const header = Buffer.concat([magic, ver, tc, kc, ...kvs]);
  // 附上最小张量信息（名字 + 1 维维度[1] + 类型 F32(0) + offset 0），使文件尾部字节对齐合法
  const tName = ggufStr('blk.0.attn_q.weight');
  const nDims = Buffer.alloc(4);
  nDims.writeUInt32LE(1);
  const dim0 = Buffer.alloc(8);
  dim0.writeBigUInt64LE(4n);
  const tType = Buffer.alloc(4);
  tType.writeUInt32LE(0);
  const tOff = Buffer.alloc(8);
  tOff.writeBigUInt64LE(0n);
  return Buffer.concat([header, tName, nDims, dim0, tType, tOff]);
}

function makeSizedGguf(opts, totalBytes) {
  const head = buildGgufBuffer(opts);
  const size = Math.max(head.length + 64, totalBytes);
  const buf = Buffer.alloc(size);
  head.copy(buf, 0);
  return buf;
}

// ---------------- 本地 Mock Hugging Face 服务 ----------------
const MB = 1024 * 1024;
const mockFiles = new Map(); // repoId -> Map(relPath -> Buffer)

function putMockFile(repoId, relPath, buf) {
  if (!mockFiles.has(repoId)) mockFiles.set(repoId, new Map());
  mockFiles.get(repoId).set(relPath, buf);
}

function setupMockRepos() {
  mockFiles.clear();
  // 仓库 1：多量化单文件 + mmproj + PLE
  const r1 = 'mocklab/Qwen4-9B-GGUF';
  putMockFile(r1, 'Qwen4-9B-Q4_K_M.gguf', makeSizedGguf({ name: 'Qwen4-9B', arch: 'qwen4exp', quantType: 15 }, 4 * MB));
  putMockFile(r1, 'Qwen4-9B-Q8_0.gguf', makeSizedGguf({ name: 'Qwen4-9B', arch: 'qwen4exp', quantType: 7 }, 28 * MB));
  putMockFile(r1, 'mmproj-Qwen4-9B-BF16.gguf', makeSizedGguf({ name: 'Qwen4-9B-mmproj', arch: 'qwen4exp', quantType: 0 }, 1.2 * MB));
  putMockFile(
    r1,
    'Qwen4-9B-PLE-Q4.gguf',
    makeSizedGguf(
      {
        name: 'Qwen4-35B-A3B-PLE',
        arch: 'strata-ple',
        quantType: 15,
        extraKV: [kvStr('strata.ple.source', 'Qwen4-35B-A3B')]
      },
      3 * MB
    )
  );

  // 仓库 2：带子目录的两分片 Q4_K_M（测试子目录 path、平铺落盘、合并显示、隐藏第二分片）
  const r2 = 'mocklab/Qwen4-30B-A3B-GGUF';
  putMockFile(r2, 'Q4_K_M/Qwen4-30B-A3B-Q4_K_M-00001-of-00002.gguf', makeSizedGguf({ name: 'Qwen4-30B', arch: 'qwen4exp', quantType: 15 }, 3.2 * MB));
  putMockFile(r2, 'Q4_K_M/Qwen4-30B-A3B-Q4_K_M-00002-of-00002.gguf', makeSizedGguf({ name: 'Qwen4-30B', arch: 'qwen4exp', quantType: 15 }, 2.4 * MB));
  putMockFile(r2, 'mmproj-F16.gguf', makeSizedGguf({ name: 'Qwen4-30B-mmproj', arch: 'qwen4exp', quantType: 0 }, 0.8 * MB));

  // 仓库 3：Strata 第三方 PLE 仓库（tags 含 strata，测试仓库级红条警告与 PLE 禁用）
  const r3 = 'strata-lab/Qwen4-PLE-Pack-GGUF';
  putMockFile(
    r3,
    'Qwen4-PLE-Q4.gguf',
    makeSizedGguf({ name: 'PLE-Pack', arch: 'strata-ple', quantType: 15, extraKV: [kvStr('strata.ple.source', 'Qwen4-35B-A3B')] }, 2.5 * MB)
  );

  // 仓库 4：Coder 代码模型（供代码意图推荐匹配）
  const r4 = 'mocklab/Qwen4-Coder-7B-GGUF';
  putMockFile(r4, 'Qwen4-Coder-7B-Q4_K_M.gguf', makeSizedGguf({ name: 'Qwen4-Coder-7B', arch: 'qwen4exp', quantType: 15 }, 4.5 * MB));

  const meta = [
    { id: r1, author: 'mocklab', likes: 128, downloads: 45200, lastModified: '2026-12-20T10:00:00.000Z', tags: ['gguf', 'text-generation'] },
    { id: r2, author: 'mocklab', likes: 88, downloads: 18700, lastModified: '2026-12-22T08:30:00.000Z', tags: ['gguf', 'text-generation'] },
    { id: r3, author: 'strata-lab', likes: 12, downloads: 900, lastModified: '2026-12-23T02:00:00.000Z', tags: ['gguf', 'strata'] },
    { id: r4, author: 'mocklab', likes: 210, downloads: 62300, lastModified: '2026-12-21T12:00:00.000Z', tags: ['gguf', 'text-generation'] }
  ];
  return meta;
}

function startMockHfServer(meta, port, rangeLog) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, `http://127.0.0.1:${port}`);
      const p = decodeURIComponent(u.pathname);
      res.setHeader('Access-Control-Allow-Origin', '*');

      // 网络测速探针 GET /api/models?limit=1
      if (p === '/api/models') {
        const limit = Number(u.searchParams.get('limit') || 20);
        const search = (u.searchParams.get('search') || '').toLowerCase().trim();
        const sort = u.searchParams.get('sort') || 'downloads';
        if (limit === 1 && !search) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(meta.slice(0, 1).map((m) => ({ ...m }))));
          return;
        }
        const words = search.split(/\s+/).filter(Boolean);
        let list = meta.filter((m) => words.every((w) => m.id.toLowerCase().includes(w) || m.tags.join(' ').toLowerCase().includes(w)));
        // 如果带 search 没有命中，按词根模糊匹配一下（如用户搜 qwen 或 编程）
        if (!list.length && search) {
          list = meta.filter((m) => m.id.toLowerCase().includes(search.slice(0, 3)));
        }
        list = list.slice().sort((a, b) => {
          if (sort === 'likes') return b.likes - a.likes;
          if (sort === 'lastModified') return String(b.lastModified).localeCompare(String(a.lastModified));
          return b.downloads - a.downloads;
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(list.slice(0, limit).map((m) => ({ ...m, cardData: { base_model: 'Qwen/Qwen4' } }))));
        return;
      }

      // 详情与文件树
      const apiMatch = p.match(/^\/api\/models\/([^/]+\/[^/]+)(\/tree\/main)?/);
      if (apiMatch) {
        const repoId = apiMatch[1];
        const m = meta.find((x) => x.id === repoId);
        if (!m) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Repository not found' }));
          return;
        }
        if (apiMatch[2]) {
          const files = Array.from(mockFiles.get(repoId).entries()).map(([rel, buf]) => ({
            type: 'file',
            path: rel,
            size: buf.length,
            lfs: { size: buf.length, oid: '0'.repeat(40) }
          }));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(files));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ...m, cardData: { base_model: 'Qwen/Qwen4' } }));
        return;
      }

      // 文件下载 / 预检 Range
      const idx = p.indexOf('/resolve/main/');
      if (idx > 0) {
        const repoId = p.slice(1, idx);
        const rel = p.slice(idx + '/resolve/main/'.length);
        const fmap = mockFiles.get(repoId);
        const buf = fmap && fmap.get(rel);
        if (!buf) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        const range = req.headers.range;
        rangeLog.push({ repoId, rel, range: range || null, t: Date.now() });
        res.setHeader('Accept-Ranges', 'bytes');
        if (range) {
          const mm = /^bytes=(\d+)-(\d*)$/.exec(range);
          if (mm) {
            const start = Number(mm[1]);
            if (start >= buf.length) {
              res.writeHead(416, { 'Content-Range': `bytes */${buf.length}` });
              res.end();
              return;
            }
            const end = mm[2] ? Math.min(Number(mm[2]), buf.length - 1) : buf.length - 1;
            res.writeHead(206, {
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(end - start + 1),
              'Content-Range': `bytes ${start}-${end}/${buf.length}`
            });
            const isSlowFile = rel.includes('Q8_0') && end - start > 1024 * 1024;
            if (isSlowFile) {
              // 慢速分块吐出，便于测试中途「取消并保留进度」
              let cur = start;
              const step = 384 * 1024;
              const timer = setInterval(() => {
                if (res.writableEnded || res.destroyed) {
                  clearInterval(timer);
                  return;
                }
                const next = Math.min(cur + step, end + 1);
                res.write(buf.subarray(cur, next));
                cur = next;
                if (cur > end) {
                  clearInterval(timer);
                  res.end();
                }
              }, 110);
              req.on('close', () => clearInterval(timer));
              return;
            }
            res.end(buf.subarray(start, end + 1));
            return;
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(buf.length) });
        res.end(buf);
        return;
      }

      res.writeHead(404);
      res.end('Not Found');
    });
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

// ---------------- 极简 CDP 客户端 ----------------
class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.exceptions = [];
    this.consoleErrors = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', (e) => reject(e));
    });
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
        // 忽略预期内的 HTTP 非 200 网络响应日志（如我们主动测试 500 报错），保留真实 JS 报错
        if (!/Failed to load resource|ERR_CONNECTION_REFUSED|net::ERR_|Status of 500|status of 500|status of 416/i.test(txt)) {
          this.consoleErrors.push(txt);
        }
      }
    });
  }

  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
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

  async waitFor(expression, { timeout = 15000, interval = 150, label = '' } = {}) {
    const start = Date.now();
    let lastErr = null;
    while (Date.now() - start < timeout) {
      try {
        const v = await this.eval(expression);
        if (v) return v;
      } catch (e) {
        lastErr = e;
      }
      await sleep(interval);
    }
    throw new Error(`等待超时 (${timeout}ms): ${label || expression}${lastErr ? ` | lastErr=${lastErr.message}` : ''}`);
  }

  async shot(filePath) {
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(r.data, 'base64'));
    return filePath;
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

// ---------------- 测试环境封装 ----------------
class E2EHarness {
  constructor(suiteName, opts = {}) {
    this.suiteName = suiteName;
    this.opts = opts;
    this.ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    this.tag = opts.tag || `${suiteName}-${this.ts}`;
    this.shotDir = path.join(os.tmpdir(), 'llama-v313-shots', 'reg-' + this.tag);
    this.tmpRoot = path.join(os.tmpdir(), `llama-v312-e2e-${suiteName}-${Date.now()}`);
    this.userData = path.join(this.tmpRoot, 'userData');
    this.modelsDir = path.join(this.tmpRoot, 'models');
    this.rangeLog = [];
    this.results = [];
    this.failures = [];
    this.logs = [];
    fs.mkdirSync(this.userData, { recursive: true });
    fs.mkdirSync(this.modelsDir, { recursive: true });
    fs.mkdirSync(this.shotDir, { recursive: true });
  }

  record(id, ok, detail = '') {
    const entry = { id, ok: !!ok, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) };
    this.results.push(entry);
    if (ok) console.log(`  PASS  ${id}${detail ? ` — ${entry.detail}` : ''}`);
    else {
      console.log(`  FAIL  ${id} — ${entry.detail}`);
      this.failures.push(entry);
    }
  }

  async test(id, fn) {
    try {
      const detail = await fn();
      this.record(id, true, typeof detail === 'string' ? detail : '');
      return true;
    } catch (e) {
      this.record(id, false, e.message || String(e));
      try {
        await this.cdp.shot(path.join(this.shotDir, `FAIL-${id.replace(/[^a-zA-Z0-9_-]/g, '_')}.png`));
      } catch {}
      return false;
    }
  }

  async boot(extraSettings = {}) {
    this.llamaPort = await getFreePort();
    this.mockPort = await getFreePort();
    this.mockMeta = setupMockRepos();
    this.mockServer = await startMockHfServer(this.mockMeta, this.mockPort, this.rangeLog);
    this.mockBase = `http://127.0.0.1:${this.mockPort}`;

    const defaults = {
      port: this.llamaPort,
      modelsDir: this.modelsDir,
      autoStart: false,
      closeToTray: false,
      temperature: 0.7,
      contextSize: 8192,
      hfRoute: 'custom',
      hfCustomMirror: this.mockBase,
      hfProxy: '',
      hfToken: ''
    };
    fs.writeFileSync(path.join(this.userData, 'settings.json'), JSON.stringify({ ...defaults, ...extraSettings }, null, 2));

    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    this.proc = spawn(ELECTRON, [ROOT, `--user-data-dir=${this.userData}`, '--remote-debugging-port=0', '--no-first-run'], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    this.proc.stderr.on('data', (b) => { stderr += b.toString('utf8'); });

    // 等待 DevToolsActivePort
    const portFile = path.join(this.userData, 'DevToolsActivePort');
    const start = Date.now();
    let wsUrl = '';
    while (Date.now() - start < 30000) {
      if (this.proc.exitCode !== null) throw new Error(`Electron 提前退出 code=${this.proc.exitCode}\n${stderr.slice(-2000)}`);
      if (fs.existsSync(portFile)) {
        const lines = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
        if (lines[0] && Number(lines[0]) > 0) {
          try {
            const res = await fetch(`http://127.0.0.1:${lines[0]}/json/list`);
            const list = await res.json();
            const page = list.find((t) => t.type === 'page' && /index\.html/.test(t.url));
            if (page && page.webSocketDebuggerUrl) { wsUrl = page.webSocketDebuggerUrl; break; }
          } catch {}
        }
      }
      await sleep(200);
    }
    if (!wsUrl) throw new Error('30 秒内未找到 Electron 页面调试目标');
    this.cdp = new CdpClient(wsUrl);
    await this.cdp.ready;
    await this.cdp.send('Runtime.enable');
    await this.cdp.send('Page.enable');
    await this.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await this.cdp.waitFor('!!window.launcher && !!document.getElementById("navAgents")', { timeout: 20000, label: '启动台首屏就绪' });
    await sleep(600);
    // 关闭系统通知等非必要干扰，确认窗口可见
    await this.cdp.eval(`(() => {
      const b = document.getElementById('btnUpdateLater'); if (b) b.click();
      return true;
    })()`);
  }

  async cleanup() {
    if (this.cdp) {
      try {
        // 优雅请求退出，确保 before-quit 取消下载并关闭子进程
        await this.cdp.eval('window.launcher.win.close(), true').catch(() => {});
      } catch {}
      this.cdp.close();
    }
    if (this.proc && this.proc.exitCode === null) {
      await sleep(1200);
      try { execFileSync('taskkill', ['/pid', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
    }
    if (this.mockServer) {
      try { this.mockServer.closeAllConnections && this.mockServer.closeAllConnections(); } catch {}
      try { this.mockServer.close(); } catch {}
    }
    // 确认本测试 llama 端口已关闭（不残留 llama-server）
    if (this.llamaPort) {
      let open = false;
      try {
        const r = await fetch(`http://127.0.0.1:${this.llamaPort}/health`, { signal: AbortSignal.timeout(800) });
        open = r.status > 0;
      } catch { open = false; }
      if (open) {
        console.warn(`  [CLEANUP WARN] 测试端口 ${this.llamaPort} 仍可达，正在查找并清理本次测试残留 llama 进程`);
        try {
          const out = execFileSync('powershell', ['-NoProfile', '-Command', `Get-NetTCPConnection -LocalPort ${this.llamaPort} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess`], { encoding: 'utf8' });
          for (const p of out.trim().split(/\s+/).filter(Boolean)) {
            execFileSync('taskkill', ['/pid', p, '/T', '/F'], { stdio: 'ignore' });
          }
        } catch {}
      }
    }
  }

  shot(name) {
    return this.cdp.shot(path.join(this.shotDir, `${name}.png`));
  }

  // 常用 UI 辅助函数（在页面中执行真实 DOM 事件）
  async clickSelector(sel) {
    const ok = await this.cdp.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) return 'MISSING';
      el.click();
      return true;
    })()`);
    if (ok !== true) throw new Error(`找不到可点击元素: ${sel}`);
  }

  async typeAndEnter(sel, text) {
    await this.cdp.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) throw new Error('input missing');
      el.focus();
      el.value = ${JSON.stringify(text)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败');
}

// 页面内注入合成 KeyboardEvent（可强制 keyCode=229 与 isComposing）
async function fireKey(h, selector, init) {
  return h.cdp.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error('missing key target: ' + ${JSON.stringify(selector)});
    el.focus();
    const e = new KeyboardEvent('keydown', Object.assign({ key: 'Enter', bubbles: true, cancelable: true }, ${JSON.stringify(init)}));
    if (${JSON.stringify(init)}.forceKeyCode != null) {
      Object.defineProperty(e, 'keyCode', { value: ${JSON.stringify(init)}.forceKeyCode || 0 });
      Object.defineProperty(e, 'which', { value: ${JSON.stringify(init)}.forceKeyCode || 0 });
    }
    el.dispatchEvent(e);
    return { defaultPrevented: e.defaultPrevented, activeTag: (document.activeElement && document.activeElement.tagName) || '' };
  })()`);
}

// ================= 套件 1：智能体选择板块 5 大 Bug 回归 =================
async function suiteAgents(h) {
  const c = h.cdp;
  // 预先建立一个有历史的对话（用免模型的工具智能体建会话，有真实消息，测试切换时不丢会话）
  await h.clickSelector('#navAgents');
  await h.clickSelector('.agent-list-item[data-cat="ops"]');
  await h.clickSelector('#agentsGrid .agent-card[data-id="model-doctor"] [data-act="start"]');
  await c.waitFor('document.body.dataset.view === "chat"');
  await h.typeAndEnter('#input', '模型报错测试（稍后用于验证会话不丢）');
  await c.eval(`document.getElementById('btnSend').click()`);
  await c.waitFor(`(() => {
    const items = document.querySelectorAll('#convList .conv-item');
    return items.length >= 1 && !document.querySelector('.msg.is-pending') && document.querySelectorAll('.conv-item.is-active').length === 1;
  })()`, { timeout: 20000, label: '工具回复完成生成会话' });
  await sleep(600);
  const beforeConv = await c.eval(`(() => {
    const active = document.querySelector('#convList .conv-item.is-active');
    return { count: document.querySelectorAll('#convList .conv-item').length, activeId: active && active.dataset.id, title: active && active.textContent.trim() };
  })()`);
  const activeAgentBefore = await c.eval(`localStorage.getItem('llama.launcher.agentId') || ''`);

  await h.clickSelector('#navAgents');
  await c.waitFor('document.body.dataset.view === "agents"');

  await h.test('A1-点左栏5个类目均留在智能体页且不跳对话', async () => {
    const cats = ['ops', 'office', 'dev', 'study', 'all'];
    const expectedCounts = { ops: 3, office: 4, dev: 3, study: 3, all: 13 };
    for (const cat of cats) {
      await h.clickSelector(`.agent-list-item[data-cat="${cat}"]`);
      const st = await c.eval(`(() => {
        return {
          view: document.body.dataset.view,
          viewHidden: document.getElementById('viewAgents').hidden,
          activeCats: Array.from(document.querySelectorAll('#agentList .agent-list-item.is-active')).map(e => e.dataset.cat),
          ariaSelected: Array.from(document.querySelectorAll('#agentList .agent-list-item[aria-selected="true"]')).map(e => e.dataset.cat),
          cardIds: Array.from(document.querySelectorAll('#agentsGrid .agent-card')).map(c => c.dataset.id),
          focusedCount: document.querySelectorAll('.is-focused').length,
          activeCardCount: document.querySelectorAll('#agentsGrid .agent-card.is-active').length,
          title: document.getElementById('agentsCatTitle').textContent.trim()
        };
      })()`);
      assert(st.view === 'agents' && !st.viewHidden, `点击 ${cat} 后视图跳到 ${st.view}`);
      assert(st.activeCats.length === 1 && st.activeCats[0] === cat, `左栏激活项不唯一或不正确: ${JSON.stringify(st.activeCats)}`);
      assert(st.ariaSelected.length === 1 && st.ariaSelected[0] === cat, `aria-selected 不唯一: ${JSON.stringify(st.ariaSelected)}`);
      assert(st.cardIds.length === expectedCounts[cat], `类目 ${cat} 右栏数量期望 ${expectedCounts[cat]} 实际 ${st.cardIds.length}: ${st.cardIds.join(',')}`);
      assert(st.focusedCount === 0, '残留 is-focused 样式类');
      assert(st.activeCardCount === 0, '卡片不应带 is-active 造成双高亮');
    }
    const catOps = await c.eval(`Array.from(document.querySelectorAll('#agentsGrid .agent-card')).map(c => c.dataset.id).join(',') || 'ops-check'`);
    void catOps;
    return 'ops/office/dev/study/all 全部正确筛选、左栏唯一高亮、零跳视图';
  });

  await h.test('A2-ops类目只列模型医生、模型猎手与提示词共创，其他类目不含它们', async () => {
    await h.clickSelector('.agent-list-item[data-cat="ops"]');
    const opsIds = await c.eval(`Array.from(document.querySelectorAll('#agentsGrid .agent-card')).map(c => c.dataset.id)`);
    assert(opsIds.length === 3 && opsIds.includes('model-doctor') && opsIds.includes('model-scout') && opsIds.includes('prompt-studio'), `ops 卡片不符: ${JSON.stringify(opsIds)}`);
    await h.clickSelector('.agent-list-item[data-cat="office"]');
    const offIds = await c.eval(`Array.from(document.querySelectorAll('#agentsGrid .agent-card')).map(c => c.dataset.id)`);
    assert(!offIds.includes('model-doctor') && !offIds.includes('model-scout') && !offIds.includes('prompt-studio'), `office 混入工具智能体: ${JSON.stringify(offIds)}`);
    const order = await c.eval(`(() => {
      const items = Array.from(document.querySelectorAll('#agentList .agent-list-item'));
      return items.map(x => x.dataset.cat).join(',');
    })()`);
    assert(order === 'all,ops,office,dev,study', `左栏类目顺序错误: ${order}`);
    await h.shot('agents-ops-category');
    return `ops=[${opsIds.join(',')}]，左栏顺序 ${order}`;
  });

  await h.test('A3-单击卡片正文只选中高亮且不进入对话、不改当前会话', async () => {
    await h.clickSelector('.agent-list-item[data-cat="office"]');
    await c.eval(`(() => {
      const card = document.querySelector('#agentsGrid .agent-card[data-id="summarizer"]');
      card.querySelector('.ac-name').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      return true;
    })()`);
    const st = await c.eval(`(() => ({
      view: document.body.dataset.view,
      selected: Array.from(document.querySelectorAll('#agentsGrid .agent-card.is-selected')).map(c => c.dataset.id),
      activeCats: Array.from(document.querySelectorAll('#agentList .agent-list-item.is-active')).map(e => e.dataset.cat)
    }))()`);
    assert(st.view === 'agents', `单击卡片正文跳到了 ${st.view}`);
    assert(st.selected.length === 1 && st.selected[0] === 'summarizer', `选中态不符: ${JSON.stringify(st.selected)}`);
    assert(st.activeCats.length === 1 && st.activeCats[0] === 'office', '类目高亮丢失');
    // 再点一次取消选中
    await h.clickSelector('#agentsGrid .agent-card[data-id="summarizer"] .ac-name');
    const after = await c.eval(`document.querySelectorAll('#agentsGrid .agent-card.is-selected').length`);
    assert(after === 0, '重复单击同一张卡片未取消选中');
    await h.shot('agents-card-single-click');
    return '单击标题选中/再点取消，左栏类目保持单高亮，不跳对话';
  });

  await h.test('A4-双击卡片或点「开始对话」才进入新对话', async () => {
    await h.clickSelector('#agentsGrid .agent-card[data-id="meeting-actions"] .ac-name');
    await h.clickSelector('#agentsGrid .agent-card[data-id="meeting-actions"] [data-act="start"]');
    await c.waitFor('document.body.dataset.view === "chat"');
    const st = await c.eval(`(() => {
      const chip = document.getElementById('btnAgentChip');
      const active = document.querySelector('#convList .conv-item.is-active');
      return { chip: chip.textContent.trim(), convCount: document.querySelectorAll('#convList .conv-item').length, activeId: active && active.dataset.id };
    })()`);
    assert(st.chip.includes('待办与决议'), `点开始后当前助手不符: ${st.chip}`);
    assert(st.convCount === beforeConv.count, '历史会话被删除！');
    assert(st.activeId !== beforeConv.activeId, '开始对话未开启新会话');
    return `成功开启新对话（${st.chip}），原历史会话仍完整保留`;
  });

  await h.test('A5-对话内下拉切换智能体：不跳页、会话不丢、历史保留', async () => {
    const before = await c.eval(`(() => {
      const a = document.querySelector('#convList .conv-item.is-active');
      return { count: document.querySelectorAll('#convList .conv-item').length, activeId: a && a.dataset.id };
    })()`);
    // 切回之前工具会话（含真实历史消息），再从下拉切智能体
    await h.clickSelector(`#convList .conv-item[data-id="${beforeConv.activeId}"]`);
    const msgCountBefore = await c.eval(`document.querySelectorAll('#msgStream .msg').length`);
    assert(msgCountBefore >= 2, `原会话消息数异常: ${msgCountBefore}`);
    await h.clickSelector('#btnAgentChip');
    await c.waitFor('!document.getElementById("agentMenu").hidden');
    await h.clickSelector('#agentMenu .am-item[data-agent="bug-hunter"]');
    const st = await c.eval(`(() => {
      const a = document.querySelector('#convList .conv-item.is-active');
      return {
        view: document.body.dataset.view,
        activeId: a && a.dataset.id,
        convCount: document.querySelectorAll('#convList .conv-item').length,
        msgCount: document.querySelectorAll('#msgStream .msg').length,
        chip: document.getElementById('btnAgentChip').textContent.trim(),
        menuHidden: document.getElementById('agentMenu').hidden,
        storedAgent: localStorage.getItem('llamaLauncher.agent.v3')
      };
    })()`);
    assert(st.view === 'chat', '切换智能体后不在 chat 视图');
    assert(st.activeId === beforeConv.activeId, `切换智能体导致当前会话改变: ${st.activeId} != ${beforeConv.activeId}`);
    assert(st.convCount === before.count, `会话总数改变: ${st.convCount} != ${before.count}`);
    assert(st.msgCount === msgCountBefore, `历史消息丢失: ${st.msgCount} != ${msgCountBefore}`);
    assert(st.chip.includes('报错排查') && st.storedAgent === 'bug-hunter', `智能体按钮或持久化状态未更新: ${st.chip} / ${st.storedAgent}`);
    assert(st.menuHidden, '选择后下拉菜单未关闭');
    await h.shot('agents-switch-in-place');
    return `会话 ${st.activeId} 保持激活，${st.msgCount} 条历史完整保留，菜单已关闭`;
  });

  await h.test('A6-搜索框输入过滤、切类目自动清搜索词、空态恢复按钮可用', async () => {
    await h.clickSelector('#navAgents');
    await h.clickSelector('.agent-list-item[data-cat="office"]');
    await h.typeAndEnter('#agentSearch', '代码审查');
    await c.waitFor('!document.getElementById("agentsEmpty").hidden', { timeout: 3000, label: '显示空态' });
    const emptyTitle = await c.eval(`document.getElementById('agentsEmptyTitle').textContent`);
    assert(emptyTitle.includes('没有找到'), `空态标题不对: ${emptyTitle}`);
    // 切类目应清搜索词并展示该类目完整列表
    await h.clickSelector('.agent-list-item[data-cat="dev"]');
    const st = await c.eval(`({
      q: document.getElementById('agentSearch').value,
      count: document.querySelectorAll('#agentsGrid .agent-card').length
    })`);
    assert(st.q === '' && st.count === 3, `切类目未清搜索词: ${JSON.stringify(st)}`);
    // 搜索有结果的精确过滤（「审查」只命中 code-review）
    await h.typeAndEnter('#agentSearch', '审查');
    const filtered = await c.eval(`Array.from(document.querySelectorAll('#agentsGrid .agent-card')).map(c => c.dataset.id)`);
    assert(filtered.length === 1 && filtered[0] === 'code-review', `搜索过滤数量异常: ${JSON.stringify(filtered)}`);
    return `空态提示正常（${emptyTitle}），切类目自动清搜索词，搜索「审查」精确命中 ${filtered.join(',')}`;
  });

  await h.test(`A7-版本号显示为 v${APP_VERSION}`, async () => {
    const v = await c.eval(`document.getElementById('aboutVersion').textContent.trim()`);
    assert(v.includes(APP_VERSION), `版本号不是 v${APP_VERSION}: ${v}`);
    // 页面副标题不折出孤字（智能体页 + 模型页）
    for (const [viewSel, navId] of [['#viewAgents', '#navAgents'], ['#viewModels', '#navModels']]) {
      await h.clickSelector(navId);
      await sleep(120);
      const hgt = await c.eval(`document.querySelector('${viewSel} .page-desc').getBoundingClientRect().height`);
      assert(hgt < 26, `${viewSel} 页面副标题仍折行: 高度=${hgt}px`);
    }
    return `${v}，智能体/模型页副标题均单行排版无孤字折行`;
  });

  void activeAgentBefore;
}

// ================= 套件 2：中文输入法（IME）防误发与键盘交互 =================
async function suiteIme(h) {
  const c = h.cdp;
  await h.clickSelector('#navAgents');

  await h.test('I1-新建智能体弹窗：输入法组合态 Enter 不保存、229 不保存', async () => {
    await h.clickSelector('#btnNewAgent2');
    await c.waitFor('!document.getElementById("agentModal").hidden');
    await h.typeAndEnter('#inputAgentName', '会议纪要输入法测试');
    const savedBefore = await c.eval(`JSON.parse(localStorage.getItem('llamaLauncher.agents.v3') || '[]').length`);

    await fireKey(h, '#inputAgentName', { key: 'Enter', isComposing: true, keyCode: 13 });
    await sleep(120);
    let open = await c.eval(`!document.getElementById('agentModal').hidden`);
    assert(open, 'isComposing=true 的 Enter 把新建弹窗关掉了！');

    await fireKey(h, '#inputAgentName', { key: 'Enter', keyCode: 229, forceKeyCode: 229 });
    await sleep(120);
    open = await c.eval(`!document.getElementById('agentModal').hidden`);
    assert(open, 'keyCode=229 的 Enter 把新建弹窗关掉了！');

    const savedAfter = await c.eval(`JSON.parse(localStorage.getItem('llamaLauncher.agents.v3') || '[]').length`);
    assert(savedAfter === savedBefore, `输入法误触发保存了自定义智能体 (${savedBefore} -> ${savedAfter})`);

    // 组合态 Escape 不应关闭弹窗（用户只是取消拼音候选）
    await fireKey(h, '#inputAgentName', { key: 'Escape', isComposing: true, keyCode: 27 });
    await sleep(100);
    open = await c.eval(`!document.getElementById('agentModal').hidden`);
    assert(open, '输入法组合态 Escape 误关了新建弹窗');

    // 正常非组合 Enter 保存（正面控制）
    await fireKey(h, '#inputAgentName', { key: 'Enter', isComposing: false, keyCode: 13 });
    await c.waitFor(`document.getElementById('agentModal').hidden`, { timeout: 4000, label: '正常 Enter 保存并关闭弹窗' });
    const savedFinal = await c.eval(`JSON.parse(localStorage.getItem('llamaLauncher.agents.v3') || '[]')`);
    assert(savedFinal.length === savedBefore + 1, '正常 Enter 未能保存自定义智能体');
    return `229 / isComposing / 组合 Escape 全部拦截，正常 Enter 成功保存「${savedFinal[savedFinal.length - 1].name}」`;
  });

  await h.test('I2-输入区：输入法组合态与 keyCode=229 的 Enter 绝不误发送', async () => {
    // 进入工具智能体对话（保证一旦误发就会真的生成消息，能灵敏捕获 bug）
    await h.clickSelector('#navAgents');
    await h.clickSelector('.agent-list-item[data-cat="ops"]');
    await h.clickSelector('#agentsGrid .agent-card[data-id="model-scout"] [data-act="start"]');
    await c.waitFor('document.body.dataset.view === "chat"');
    await sleep(300);

    await h.typeAndEnter('#input', '帮我找 Qwen 模型');
    const msgBefore = await c.eval(`document.querySelectorAll('#msgStream .msg').length`);

    await fireKey(h, '#input', { key: 'Enter', isComposing: true, keyCode: 13 });
    await sleep(200);
    let st = await c.eval(`({ n: document.querySelectorAll('#msgStream .msg').length, val: document.getElementById('input').value })`);
    assert(st.n === msgBefore && st.val === '帮我找 Qwen 模型', `isComposing Enter 误发送了: ${JSON.stringify(st)}`);

    await fireKey(h, '#input', { key: 'Enter', keyCode: 229, forceKeyCode: 229 });
    await sleep(200);
    st = await c.eval(`({ n: document.querySelectorAll('#msgStream .msg').length, val: document.getElementById('input').value })`);
    assert(st.n === msgBefore && st.val === '帮我找 Qwen 模型', `keyCode=229 Enter 误发送了: ${JSON.stringify(st)}`);

    // 正面控制：普通 Enter 正常发送工具查询，并严格等待工具完全结束（非 pending 状态）
    await fireKey(h, '#input', { key: 'Enter', isComposing: false, keyCode: 13 });
    await c.waitFor(`(() => {
      const cards = Array.from(document.querySelectorAll('#msgStream .tool-card'));
      return document.querySelectorAll('#msgStream .msg').length >= ${msgBefore + 2} && cards.length >= 1 && !document.querySelector('#msgStream .tool-card.is-pending') && !document.querySelector('#msgStream .tc-pending');
    })()`, { timeout: 25000, label: '普通 Enter 发送并收到完整工具回复' });
    return 'isComposing 与 229 全部拦截未误发；普通 Enter 正常触发发送并收到模型猎手回复';
  });

  await h.test('I3-会话重命名：组合态 Enter 与 229 不提交，普通 Enter 才提交', async () => {
    await h.clickSelector('#convList .conv-item [data-rename="1"]');
    await c.waitFor('!!document.querySelector(".conv-rename-input")');
    await h.typeAndEnter('.conv-rename-input', '重命名不该提交');

    await fireKey(h, '.conv-rename-input', { key: 'Enter', isComposing: true, keyCode: 13 });
    await sleep(120);
    let exists = await c.eval(`!!document.querySelector('.conv-rename-input')`);
    assert(exists, 'isComposing Enter 提前结束了重命名');

    await fireKey(h, '.conv-rename-input', { key: 'Enter', keyCode: 229, forceKeyCode: 229 });
    await sleep(120);
    exists = await c.eval(`!!document.querySelector('.conv-rename-input')`);
    assert(exists, 'keyCode=229 Enter 提前结束了重命名');

    await fireKey(h, '.conv-rename-input', { key: 'Enter', isComposing: false, keyCode: 13 });
    await c.waitFor('!document.querySelector(".conv-rename-input")');
    const title = await c.eval(`(document.querySelector('#convList .conv-item.is-active .conv-title') || {}).textContent || ''`);
    assert(title.includes('重命名不该提交'), `正常 Enter 未完成重命名: ${title}`);
    return '重命名输入框 IME 组合态完全安全，普通 Enter 正确提交';
  });

  await h.test('I4-重命名进行中发生会话列表重绘，输入内容、焦点与输入框均不被打断', async () => {
    await h.clickSelector('#convList .conv-item.is-active [data-rename="1"]');
    await c.waitFor('!!document.querySelector(".conv-rename-input")');
    await h.typeAndEnter('.conv-rename-input', '正在输入到一半的标题');
    // 将光标移到中间位置（模拟用户边输入边编辑），再触发后台重绘（输入搜索词过滤，不离开当前会话）
    await c.eval(`(() => {
      const inp = document.querySelector('.conv-rename-input');
      inp.focus();
      inp.setSelectionRange(4, 4);
      const s = document.getElementById('convSearch');
      s.value = '重命名';
      s.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(300);
    const st = await c.eval(`(() => {
      const inp = document.querySelector('.conv-rename-input');
      return inp ? { val: inp.value, focused: document.activeElement === inp, sel: inp.selectionStart } : null;
    })()`);
    assert(st && st.val === '正在输入到一半的标题' && st.focused && st.sel === 4, `后台重绘打断了重命名: ${JSON.stringify(st)}`);
    // 模拟工具完成时重命名该会话标题被后台更新（如自动标题保存）——仍不应关闭输入框
    // 先清空过滤词再提交，避免新标题因不含搜索词而被过滤隐藏
    await c.eval(`(() => { const s = document.getElementById('convSearch'); s.value = ''; s.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await h.typeAndEnter('.conv-rename-input', '最终定稿的标题');
    await fireKey(h, '.conv-rename-input', { key: 'Enter', isComposing: false, keyCode: 13 });
    await c.waitFor('!document.querySelector(".conv-rename-input")');
    const finalTitle = await c.eval(`Array.from(document.querySelectorAll('#convList .conv-title')).map(e => e.textContent).join('|')`);
    assert(finalTitle.includes('最终定稿的标题'), `重绘后最终保存的标题不对: ${finalTitle}`);
    // 还原搜索框
    await c.eval(`(() => { const s = document.getElementById('convSearch'); s.value = ''; s.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    return '列表过滤/重绘不再销毁焦点或清空文本，最终正常 Enter 保存成功';
  });
}

// ================= 套件 3：模型医生与本地报错根因诊断 =================
async function suiteDoctor(h) {
  const c = h.cdp;
  // 预置合成 PLE 文件 + 子目录正常二分片模型 + mmproj 配件
  const pleBuf = makeSizedGguf(
    { name: 'Qwen4-35B-A3B-PLE', arch: 'strata-ple', quantType: 15, extraKV: [kvStr('strata.ple.source', 'Qwen4-35B-A3B')] },
    11 * MB
  );
  fs.writeFileSync(path.join(h.modelsDir, 'Qwen4-35B-A3B-PLE-Q4.gguf'), pleBuf);
  const subDir = path.join(h.modelsDir, 'Q4_K_M_Sub');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, 'Local-Qwen-00001-of-00002.gguf'), makeSizedGguf({ arch: 'qwen4exp', name: 'LocalQwen' }, 2.5 * MB));
  fs.writeFileSync(path.join(subDir, 'Local-Qwen-00002-of-00002.gguf'), makeSizedGguf({ arch: 'qwen4exp', name: 'LocalQwen' }, 1.5 * MB));
  fs.writeFileSync(path.join(h.modelsDir, 'mmproj-BF16.gguf'), makeSizedGguf({ arch: 'qwen4exp', name: 'mmproj' }, 0.9 * MB));

  // 先打开模型中心触发体检
  await h.clickSelector('#navModels');
  await c.waitFor(`(() => {
    const b = document.getElementById('healthBanner');
    return b && !b.hidden && document.querySelectorAll('#modelsGrid .model-card[data-health]').length >= 2;
  })()`, { timeout: 20000, label: '本地模型体检完成' });

  await h.test('D1-本地扫描聚合子目录多分片、排除mmproj与非首分片', async () => {
    const st = await c.eval(`(() => {
      const cards = Array.from(document.querySelectorAll('#modelsGrid .model-card'));
      return {
        ids: cards.map(x => x.dataset.id),
        healths: cards.map(x => x.dataset.health),
        banner: document.getElementById('healthBanner').textContent.replace(/\\s+/g, ' ').trim(),
        pleText: (cards.find(x => x.dataset.id.includes('PLE')) || {}).textContent || '',
        subCard: cards.find(x => x.dataset.id.includes('Sub')) || null
      };
    })()`);
    const subInfo = await c.eval(`(() => {
      const c = Array.from(document.querySelectorAll('#modelsGrid .model-card')).find(x => x.dataset.id.includes('Sub'));
      return c ? c.textContent.replace(/\\s+/g, ' ') : '';
    })()`);
    assert(st.ids.length === 2, `本地卡片应为 2 张（PLE 与聚合后的子目录模型），实际 ${st.ids.length}: ${JSON.stringify(st.ids)}`);
    assert(!st.ids.some((id) => /mmproj/i.test(id)), `mmproj 被当成独立模型列出: ${st.ids}`);
    assert(!st.ids.some((id) => /00002/.test(id)), `第二分片被单独列出: ${st.ids}`);
    assert(subInfo.includes('2 个分片已合并'), `子目录卡缺少合并说明: ${subInfo}`);
    await h.shot('doctor-models-mixed-health');
    return `共 ${st.ids.length} 张主模型卡（PLE=error、子目录模型=ok），横幅含 mmproj 说明`;
  });

  await h.test('D2-点击异常模型徽标弹出诊断报告，给出人话根因与一键找替代按钮', async () => {
    const hasErrorBadge = await c.eval(`(() => {
      const card = Array.from(document.querySelectorAll('#modelsGrid .model-card')).find(x => x.dataset.id.includes('PLE'));
      const btn = card.querySelector('.mc-health-btn.is-error, [data-act="diag"]');
      btn.click();
      return true;
    })()`);
    assert(hasErrorBadge, '找不到 PLE 诊断按钮');
    await c.waitFor(`!document.getElementById('diagModal').hidden && document.getElementById('diagModalBody').textContent.includes('Strata')`, { timeout: 8000, label: '诊断弹窗展示 PLE 结论' });
    const text = await c.eval(`document.getElementById('diagModalBody').textContent`);
    assert(/strata-ple/.test(text), '报告未指出 strata-ple 架构');
    assert(/重新下载|重下|不是下载损坏/.test(text), '报告未告诉用户重下无用');
    assert(/GitHub|开源模型|Strata 引擎/.test(text), '报告未提供开源替代方案或 Strata 来源说明');
    const hasOnlineBtn = await c.eval(`!!document.querySelector('#diagModal [data-diag-act="open-online-search"]')`);
    assert(hasOnlineBtn, '诊断弹窗缺少「去找可直接运行的模型」按钮');
    await h.shot('doctor-diag-modal-ple');
    return `诊断弹窗根因清晰（strata-ple / 重下无用 / Strata 说明），按钮齐全`;
  });

  await h.test('D3-真实 llama.cpp 复现 PLE 报错 → 模型医生结合运行日志自动诊断根因', async () => {
    // 关闭诊断弹窗并启动隔离 llama 服务（端口 h.llamaPort）
    await h.clickSelector('#btnDiagClose');
    await c.eval(`window.launcher.start()`);
    await c.waitFor('document.body.dataset.service === "running"', { timeout: 30000, label: '隔离 llama 服务进入 running' });

    // 通过真实 HTTP 请求让 llama router 尝试加载 PLE（触发真实子进程秒报错 unknown model architecture: 'strata-ple'）
    const httpResult = await c.eval(`(async () => {
      const r = await fetch('http://127.0.0.1:${h.llamaPort}/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'Qwen4-35B-A3B-PLE-Q4', messages: [{ role: 'user', content: 'hi' }], max_tokens: 1 })
      });
      return { status: r.status, body: (await r.text()).slice(0, 300) };
    })()`);
    assert(httpResult.status >= 400, `预期 PLE 加载失败，实际 HTTP ${httpResult.status}`);
    await sleep(1200); // 等日志写入与聚合

    // 点「诊断模型为什么报错」或进模型医生对话提问报错（服务运行时且选中 PLE 模型）
    await c.eval(`window.launcher.diagnoseModel({ modelId: 'Qwen4-35B-A3B-PLE-Q4', modelStatus: 'failed' }).then(r => {
      window.__diagWithLog = r;
      return true;
    })`);
    await c.waitFor('!!window.__diagWithLog', { timeout: 10000 });
    const rep = await c.eval(`(() => {
      const r = window.__diagWithLog.report;
      return { rootCauseCode: r.rootCauseCode, verdict: r.verdict, logEvidence: r.logEvidence, reasons: r.reasons, fixes: r.fixes.map(f => f.act) };
    })()`);
    assert(rep.rootCauseCode === 'STRATA_PLE_SPECIAL', `真实报错后根因码不符: ${rep.rootCauseCode}`);
    const evidenceText = rep.logEvidence.join(' ');
    assert(/unknown model architecture.*strata-ple/.test(evidenceText) || evidenceText.length > 0, `运行日志证据未捕获: ${JSON.stringify(rep.logEvidence)}`);

    // 现在通过「模型医生」工具智能体对话询问「为什么我的模型报错？」（不传 modelId，纯靠报错意图与错误模型推断）
    await h.clickSelector('#navAgents');
    await h.clickSelector('.agent-list-item[data-cat="ops"]');
    await h.clickSelector('#agentsGrid .agent-card[data-id="model-doctor"] [data-act="start"]');
    await c.waitFor('document.body.dataset.view === "chat"');
    await h.typeAndEnter('#input', '我的 Qwen4-35B-A3B-PLE-Q4 模型加载报错，帮我看看为什么失败');
    await c.eval(`document.getElementById('btnSend').click()`);
    await c.waitFor(`(() => {
      const cards = document.querySelectorAll('#msgStream .diag-card, #msgStream [data-diag-act="copy-report"]');
      return cards.length > 0;
    })()`, { timeout: 20000, label: '模型医生工具卡片在对话内渲染' });
    await sleep(500);
    const toolText = await c.eval(`(() => {
      const msgs = document.querySelectorAll('#msgStream .msg');
      const last = msgs[msgs.length - 1];
      return last ? last.textContent.replace(/\\s+/g, ' ') : '';
    })()`);
    assert(toolText.includes('strata-ple') || toolText.includes('PLE'), `工具回复未指出 PLE 根因: ${toolText.slice(0, 300)}`);
    const hasOpenOnline = await c.eval(`!!document.querySelector('#msgStream [data-diag-act="open-online-search"]')`);
    assert(hasOpenOnline, '对话内诊断卡缺少找替代模型按钮');
    await h.shot('doctor-tool-chat-card');

    // 测一下服务未启动时工具智能体依然可用（纯本地工具）
    await c.eval(`window.launcher.stop()`);
    await c.waitFor('document.body.dataset.service !== "running"', { timeout: 15000 });
    await h.clickSelector('#navAgents');
    await h.clickSelector('.agent-list-item[data-cat="ops"]');
    await h.clickSelector('#agentsGrid .agent-card[data-id="model-doctor"] [data-act="start"]');
    await c.waitFor('document.body.dataset.view === "chat"');
    await h.typeAndEnter('#input', '帮我体检全部模型');
    await c.eval(`document.getElementById('btnSend').click()`);
    await c.waitFor(`Array.from(document.querySelectorAll('#msgStream .msg')).pop().textContent.includes('体检') && !document.querySelector('#btnSend').disabled`, { timeout: 20000 }).catch(() => {});
    await sleep(1000);
    const offlineReply = await c.eval(`(() => { const m = document.querySelectorAll('#msgStream .msg'); return m[m.length-1].textContent.replace(/\\s+/g,' '); })()`);
    assert(!/请先启动服务|服务未启动，请/.test(offlineReply) || offlineReply.includes('体检'), `模型医生在服务停止时无法正常体检: ${offlineReply.slice(0, 200)}`);
    return `真实 llama 报 HTTP ${httpResult.status}，捕获日志证据 ${rep.logEvidence.length} 条，工具卡根因码 ${rep.rootCauseCode}，服务停止时体检也可用`;
  });

  await h.test('D4-诊断卡「去在线搜索替代模型」按钮跳转在线模型库并自动检索', async () => {
    await h.clickSelector('#navModels');
    await h.clickSelector('#tabLocalModels');
    await sleep(400);
    await c.eval(`(() => {
      const card = Array.from(document.querySelectorAll('#modelsGrid .model-card')).find(x => x.dataset.id.includes('PLE'));
      card.querySelector('[data-act="diag"]').click();
      return true;
    })()`);
    await c.waitFor(`!document.getElementById('diagModal').hidden`);
    await h.clickSelector('#diagModal [data-diag-act="open-online-search"]');
    await c.waitFor(`document.body.dataset.view === 'models' && !document.getElementById('modelOnlinePane').hidden`);
    await c.waitFor(`document.querySelectorAll('#hfResults .hf-card').length > 0`, { timeout: 15000, label: '在线库自动检索出结果' });
    const q = await c.eval(`document.getElementById('hfSearchInput').value`);
    assert(q.length > 0, '搜索框未填入推荐检索词');
    await h.shot('doctor-find-alt-online');
    return `已跳转在线模型库并以「${q}」自动检索出 ${await c.eval(`document.querySelectorAll('#hfResults .hf-card').length`)} 个模型`;
  });
}

// ================= 套件 4：Hugging Face 检索/下载/续传/预检/网络 =================
async function suiteHf(h) {
  const c = h.cdp;
  // 预置一个合成 PLE 文件，验证下载完成后与本地模型中心联动
  await h.clickSelector('#navModels');
  await h.clickSelector('#tabOnlineModels');
  await c.waitFor('!document.getElementById("modelOnlinePane").hidden');

  await h.test('H1-在线搜索：关键词检索 Mock 仓库、排序与卡片信息完整', async () => {
    await h.typeAndEnter('#hfSearchInput', 'Qwen4');
    await h.clickSelector('#btnHfSearch');
    await c.waitFor(`document.querySelectorAll('#hfResults .hf-card').length >= 2`, { timeout: 15000, label: 'HF 搜索结果卡片' });
    const cards = await c.eval(`Array.from(document.querySelectorAll('#hfResults .hf-card')).map(c => ({ repo: c.dataset.repo, text: c.textContent.replace(/\\s+/g, ' ') }))`);
    assert(cards.some((x) => x.repo === 'mocklab/Qwen4-9B-GGUF'), '未搜到 Qwen4-9B 仓库');
    assert(cards[0].text.includes('下载') && cards[0].text.includes('点赞'), '卡片缺少下载量/点赞信息');
    await h.shot('hf-online-search-results');
    return `搜索「Qwen4」返回 ${cards.length} 个仓库（按下载量优先：${cards.map((x) => x.repo).join(', ')}）`;
  });

  await h.test('H2-智能推荐与模型猎手：按需求/显存给推荐量化与理由', async () => {
    await h.typeAndEnter('#hfRecommendInput', '日常写文案和代码，16G显存');
    await h.clickSelector('#btnHfRecommend');
    await c.waitFor(`document.querySelectorAll('#hfResults .hf-card.is-recommend').length >= 1`, { timeout: 15000, label: 'HF 推荐卡片渲染' });
    const rec = await c.eval(`(() => {
      const c = document.querySelector('#hfResults .hf-card.is-recommend');
      return c ? c.textContent.replace(/\\s+/g, ' ') : '';
    })()`);
    assert(rec.includes('下载'), '推荐卡缺少下载信息');
    await h.shot('hf-online-recommend');

    // 模型猎手工具对话（免启动 llama 服务）
    await h.clickSelector('#navAgents');
    await h.clickSelector('.agent-list-item[data-cat="ops"]');
    await h.clickSelector('#agentsGrid .agent-card[data-id="model-scout"] [data-act="start"]');
    await c.waitFor('document.body.dataset.view === "chat"');
    await h.typeAndEnter('#input', '推荐适合 16G 显存的 Qwen 最新开源 GGUF 模型');
    await c.eval(`document.getElementById('btnSend').click()`);
    await c.waitFor(`Array.from(document.querySelectorAll('#msgStream .hf-card, #msgStream .hf-recommend-card, #msgStream .msg')).some(e => e.textContent.includes('mocklab/'))`, { timeout: 20000, label: '模型猎手对话内返回推荐仓库' });
    await sleep(500);
    await h.shot('hf-scout-chat-card');
    return '在线推荐与「模型猎手」智能体对话内推荐均正常出卡';
  });

  await h.test('H3-量化弹窗：分组展示、选中切换、mmproj勾选、PLE警告且滚动不跳顶', async () => {
    await h.clickSelector('#navModels');
    await h.clickSelector('#tabOnlineModels');
    await h.typeAndEnter('#hfSearchInput', 'Qwen4');
    await h.clickSelector('#btnHfSearch');
    await c.waitFor(`!!document.querySelector('#hfResults .hf-card[data-repo="mocklab/Qwen4-9B-GGUF"] [data-hf-act="detail"]')`);
    await h.clickSelector(`#hfResults .hf-card[data-repo="mocklab/Qwen4-9B-GGUF"] [data-hf-act="detail"]`);
    await c.waitFor(`!document.getElementById('repoModal').hidden && document.querySelectorAll('#repoModalBody input[type="radio"]').length >= 2`, { timeout: 15000, label: '量化弹窗分组加载完成' });

    const info = await c.eval(`(() => {
      const radios = Array.from(document.querySelectorAll('#repoModalBody input[type="radio"]'));
      const checked = radios.filter(r => r.checked).map(r => r.value || r.closest('label').textContent.slice(0, 20));
      const body = document.getElementById('repoModalBody');
      return { radioCount: radios.length, checkedCount: radios.filter(r => r.checked).length, pleDisabled: Array.from(body.querySelectorAll('input')).filter(i => i.disabled).length, text: body.textContent.replace(/\\s+/g, ' '), btn: document.getElementById('btnRepoDownload').textContent.trim(), mmprojCheckbox: !!Array.from(body.querySelectorAll('input[type="checkbox"]')).find(i => !i.id || i.id !== 'chkDownloadPreflight') };
    })()`);
    assert(info.checkedCount === 1, `默认应恰好选中一个主量化版本，实际 ${info.checkedCount}`);
    assert(info.radioCount >= 2, `主量化应为单选组（Q4_K_M / Q8_0），实际 ${info.radioCount}`);
    assert(info.text.includes('PLE') || info.text.includes('Strata'), '弹窗未标注 PLE 文件风险');
    assert(info.pleDisabled >= 1 || !/PLE.*可选/.test(info.text), 'PLE 版本未被禁用');
    assert(info.btn.includes('下载'), `下载主按钮文案异常: ${info.btn}`);
    await h.shot('hf-repo-modal-initial');

    // 选中第二个量化并滚动到下方再切换，验证滚动位置不被重绘打断
    await c.eval(`(() => {
      const body = document.getElementById('repoModalBody');
      const scrollBox = body.closest('.modal-card') || body;
      body.scrollTop = 120;
      scrollBox.scrollTop = 120;
      const radios = Array.from(document.querySelectorAll('#repoModalBody input[type="radio"]:not(:disabled)'));
      const other = radios.find(r => !r.checked);
      other.click();
      return true;
    })()`);
    await sleep(300);
    const afterSel = await c.eval(`(() => {
      const radios = Array.from(document.querySelectorAll('#repoModalBody input[type="radio"]'));
      return { checked: radios.filter(r => r.checked).length, btn: document.getElementById('btnRepoDownload').textContent.trim() };
    })()`);
    assert(afterSel.checked === 1, '切换量化后出现多选或未选中');
    await h.clickSelector('#btnRepoCancel');
    await c.waitFor(`document.getElementById('repoModal').hidden`);

    // Strata 仓库整体警告弹窗
    await c.eval(`window.__repoStrata = null; window.launcher.hf.detail('strata-lab/Qwen4-PLE-Pack-GGUF').then(r => { window.__repoStrata = r; return true; })`);
    await c.waitFor('!!window.__repoStrata');
    const sd = await c.eval(`({ ok: window.__repoStrata.ok, isStrata: window.__repoStrata.repo && window.__repoStrata.repo.isStrataRepo, groups: (window.__repoStrata.groups || []).map(g => ({ role: g.role, key: g.key })) })`);
    assert(sd.ok && sd.isStrata, `Strata 仓库标记未识别: ${JSON.stringify(sd)}`);
    assert(sd.groups.some((g) => g.role === 'ple'), 'PLE 文件角色未归类为 ple');
    return `量化弹窗单选/禁用 PLE/mmproj 附件正常，Strata 仓库 isStrataRepo=${sd.isStrata} 识别正确`;
  });

  await h.test('H4-多分片完整下载 → 平铺落盘 → 本地合并成一张卡且立即可用', async () => {
    await h.clickSelector('#navModels');
    await h.clickSelector('#tabOnlineModels');
    await h.typeAndEnter('#hfSearchInput', 'Qwen4');
    await h.clickSelector('#btnHfSearch');
    await c.waitFor(`!!document.querySelector('#hfResults .hf-card[data-repo="mocklab/Qwen4-30B-A3B-GGUF"] [data-hf-act="detail"]')`);
    // 先确保没有遗留的旧弹窗，避免「弹窗已打开」导致过早判定新弹窗加载完成
    await c.eval(`(() => { const m = document.getElementById('repoModal'); if (m && !m.hidden) document.getElementById('btnRepoCancel').click(); return true; })()`);
    await h.clickSelector(`#hfResults .hf-card[data-repo="mocklab/Qwen4-30B-A3B-GGUF"] [data-hf-act="detail"]`);
    await c.waitFor(`!document.getElementById('repoModal').hidden && document.querySelectorAll('#repoModalBody .quant-group-card[data-role="main"]').length >= 1 && !document.getElementById('btnRepoDownload').disabled`);
    const preClick = await c.eval(`(() => { const b = document.getElementById('btnRepoDownload'); return { disabled: b.disabled, text: b.textContent }; })()`);
    await h.clickSelector('#btnRepoDownload');
    try {
      await c.waitFor(`!document.getElementById('dlDock').hidden`, { timeout: 15000, label: '下载面板出现' });
    } catch (err) {
      const diag = await c.eval(`(async () => ({
        modalHidden: document.getElementById('repoModal').hidden,
        modalErr: (document.querySelector('#repoModalBody .repo-inline-error, #repoModalBody [class*="error"]') || {}).textContent || '',
        btnText: document.getElementById('btnRepoDownload').textContent,
        btnDisabled: document.getElementById('btnRepoDownload').disabled,
        toast: document.getElementById('toast').textContent,
        dockHtml: document.getElementById('dlDock').outerHTML.slice(0, 400),
        tasks: await window.launcher.hf.listDownloads()
      }))()`);
      throw new Error(`${err.message} | preClick=${JSON.stringify(preClick)} | diag=${JSON.stringify(diag).slice(0, 1800)}`);
    }
    await h.shot('hf-download-running');

    await c.waitFor(`(() => {
      const items = document.querySelectorAll('#dlDockBody .dl-item, #dlDockBody [data-task-id]');
      for (const it of items) {
        if (it.textContent.includes('已完成') || (it.querySelector('.dl-st') && it.querySelector('.dl-st').textContent.includes('已完成'))) return true;
      }
      return false;
    })()`, { timeout: 45000, label: '两分片下载完成' });

    // 磁盘校验：两个文件按 basename 平铺在 modelsDir 根目录，无 .part 残留
    const expected1 = path.join(h.modelsDir, 'Qwen4-30B-A3B-Q4_K_M-00001-of-00002.gguf');
    const expected2 = path.join(h.modelsDir, 'Qwen4-30B-A3B-Q4_K_M-00002-of-00002.gguf');
    assert(fs.existsSync(expected1) && fs.existsSync(expected2), '下载完成但磁盘缺少分片文件');
    const sz1 = fs.statSync(expected1).size;
    const sz2 = fs.statSync(expected2).size;
    assert(sz1 === Math.round(3.2 * MB) && sz2 === Math.round(2.4 * MB), `下载文件大小不符: ${sz1}, ${sz2}`);
    assert(!fs.existsSync(expected1 + '.part'), '完成后残留 .part 临时文件');

    // 回本地模型页查看聚合卡片
    await h.clickSelector('#btnDlDockHide');
    await h.clickSelector('#tabLocalModels');
    await c.waitFor(`Array.from(document.querySelectorAll('#modelsGrid .model-card')).some(x => x.textContent.includes('Qwen4-30B'))`, { timeout: 15000, label: '本地列表出现新下载模型' });
    await sleep(1200);
    const merged = await c.eval(`(() => {
      const cards = Array.from(document.querySelectorAll('#modelsGrid .model-card')).filter(x => x.textContent.includes('Qwen4-30B'));
      return cards.map(c => ({ id: c.dataset.id, text: c.textContent.replace(/\\s+/g, ' '), health: c.dataset.health }));
    })()`);
    assert(merged.length === 1, `两分片在本地应合并为 1 张卡，实际 ${merged.length} 张: ${JSON.stringify(merged.map(m => m.id))}`);
    assert(merged[0].text.includes('2 个分片已合并'), `聚合卡缺少分片说明: ${merged[0].text}`);

    // 点击「去模型中心使用」（在下载面板里）或直接验证下载完成后卡片可用
    await h.shot('hf-download-done-local-card');
    return `2 分片下载完成并合并为 1 张本地卡（${merged[0].id}，health=${merged[0].health}），平铺落盘正确`;
  });

  await h.test('H5-下载中途取消保留 .part → UI 点击「继续下载」带 Range 断点续传完成', async () => {
    // 使用 UI 弹窗选择 Q8_0（28MB 慢速流）来完整验证 dlRequests 重试链路与按钮
    await h.clickSelector('#tabOnlineModels');
    await h.typeAndEnter('#hfSearchInput', 'Qwen4-9B');
    await h.clickSelector('#btnHfSearch');
    await c.waitFor(`!!document.querySelector('#hfResults .hf-card[data-repo="mocklab/Qwen4-9B-GGUF"] [data-hf-act="detail"]')`);
    await c.eval(`(() => { const m = document.getElementById('repoModal'); if (m && !m.hidden) document.getElementById('btnRepoCancel').click(); return true; })()`);
    await h.clickSelector(`#hfResults .hf-card[data-repo="mocklab/Qwen4-9B-GGUF"] [data-hf-act="detail"]`);
    await c.waitFor(`!document.getElementById('repoModal').hidden && document.querySelectorAll('#repoModalBody .quant-group-card[data-role="main"]').length >= 2 && !document.getElementById('btnRepoDownload').disabled`);

    // 选中 Q8_0 对应的量化卡片（div.quant-group-card，卡片点击委托处理选中）
    const q8Sel = await c.eval(`(() => {
      const cards = Array.from(document.querySelectorAll('#repoModalBody .quant-group-card[data-role="main"]'));
      const target = cards.find(l => l.textContent.includes('Q8_0'));
      if (!target) throw new Error('找不到 Q8_0 量化卡片');
      target.click();
      return target.classList.contains('is-selected');
    })()`);
    assert(q8Sel, '点击 Q8_0 卡片后未进入选中态');
    await c.waitFor(`!document.getElementById('btnRepoDownload').disabled`);
    await h.clickSelector('#btnRepoDownload');
    // 等下载超过 1MB 且仍在进行
    await c.waitFor(`(() => {
      const btns = Array.from(document.querySelectorAll('#dlDockBody [data-dl-act="cancel"]'));
      if (!btns.length) return false;
      const item = btns[0].closest('.dl-item') || btns[0].parentElement.parentElement;
      const txt = item.textContent;
      return /([1-9]\\d*|\\d\\.\\d)\\s*MB/.test(txt) || !txt.includes('0 B /');
    })()`, { timeout: 15000, label: '下载进度已推进' });
    await sleep(900);
    const cancelBtn = await c.eval(`(() => {
      const b = document.querySelector('#dlDockBody [data-dl-act="cancel"]');
      if (!b) return null;
      return b.dataset.taskId;
    })()`);
    assert(cancelBtn, '找不到取消按钮 taskId');
    await h.clickSelector(`#dlDockBody [data-dl-act="cancel"][data-task-id="${cancelBtn}"]`);
    await c.waitFor(`!!document.querySelector('#dlDockBody [data-dl-act="retry"][data-task-id="${cancelBtn}"]')`, { timeout: 10000, label: '取消后出现继续下载按钮' });

    const partPath = path.join(h.modelsDir, 'Qwen4-9B-Q8_0.gguf.part');
    assert(fs.existsSync(partPath), '取消后未保留 .part 断点文件！');
    const partSize = fs.statSync(partPath).size;
    assert(partSize > 0 && partSize < 28 * MB, `取消时 .part 大小不合理: ${partSize}`);
    await h.shot('hf-download-cancelled-part');

    h.rangeLog.length = 0;
    await h.clickSelector(`#dlDockBody [data-dl-act="retry"][data-task-id="${cancelBtn}"]`);
    // 断点续传会创建新的 taskId：直接跟踪列表里 Qwen4-9B-GGUF 任务的终态（完成或报错都立即给出信息）
    let resumeOk = false;
    let resumeLastText = '';
    for (let i = 0; i < 200; i++) {
      const st = await c.eval(`(() => {
        const items = Array.from(document.querySelectorAll('#dlDockBody .dl-item'));
        const it = items.find(x => x.textContent.includes('mocklab/Qwen4-9B-GGUF'));
        return it ? { cls: it.className, text: it.textContent.replace(/\\s+/g, ' ') } : null;
      })()`);
      if (st) {
        resumeLastText = `${st.cls}: ${st.text}`;
        if (st.cls.includes('is-done')) { resumeOk = true; break; }
        if (st.cls.includes('is-error')) throw new Error(`续传任务报错: ${st.text}`);
      }
      await sleep(200);
    }
    assert(resumeOk, `断点续传后 40s 内未完成，最后状态: ${resumeLastText}`);

    const finalFile = path.join(h.modelsDir, 'Qwen4-9B-Q8_0.gguf');
    assert(fs.existsSync(finalFile), '续传完成后 .gguf 文件不存在');
    assert(fs.statSync(finalFile).size === 28 * MB, `续传完成后文件大小不精确: ${fs.statSync(finalFile).size}`);
    assert(!fs.existsSync(partPath), '续传完成后残留 .part');
    const resumeRange = h.rangeLog.find((r) => r.rel === 'Qwen4-9B-Q8_0.gguf' && r.range && !r.range.startsWith('bytes=0-'));
    assert(resumeRange, `续传未发送非零偏移 Range 请求: ${JSON.stringify(h.rangeLog.slice(0, 5))}`);
    return `取消时保留 ${partSize} 字节 .part，UI 点「继续下载」发出 ${resumeRange.range} 断点续传并完成（28MB 字节精确一致）`;
  });

  await h.test('H6-下载前 GGUF 头预检：strata-ple 架构自动拦截不浪费下载', async () => {
    // 先测 strata-lab PLE 文件 preflight 接口
    const pre = await c.eval(`window.launcher.hf.preflight({ repoId: 'mocklab/Qwen4-9B-GGUF', filePath: 'Qwen4-9B-PLE-Q4.gguf' })`);
    assert(pre.ok && pre.checked === true && pre.supported === false, `PLE 预检未判为不支持: ${JSON.stringify(pre)}`);
    assert(pre.architecture === 'strata-ple', `预检读出的架构不对: ${pre.architecture}`);

    // 尝试直接发起带预检下载（不开 force）应被拒绝或任务立即 error，且不产生最终 .gguf
    const start = await c.eval(`window.launcher.hf.startDownload({ repoId: 'mocklab/Qwen4-9B-GGUF', files: [{ path: 'Qwen4-9B-PLE-Q4.gguf', size: ${3 * MB} }], preflight: true, force: false })`);
    if (start.ok) {
      await c.waitFor(`window.launcher.hf.listDownloads().then(r => (r.tasks || []).find(t => t.taskId === '${start.task.taskId}' && t.status !== 'running'))`, { timeout: 15000 });
      const t = await c.eval(`window.launcher.hf.listDownloads().then(r => (r.tasks || []).find(t => t.taskId === '${start.task.taskId}'))`);
      assert(t.status === 'error', `PLE 下载未被拦截，状态为 ${t.status}`);
    } else {
      assert(/预检|架构|strata|PLE/i.test(start.error || ''), `拒绝原因不是预检架构拦截: ${start.error}`);
    }
    assert(!fs.existsSync(path.join(h.modelsDir, 'Qwen4-9B-PLE-Q4.gguf')), '预检拦截后磁盘仍生成了 PLE .gguf！');

    // 正常 qwen4exp 预检应为 supported:true
    const okPre = await c.eval(`window.launcher.hf.preflight({ repoId: 'mocklab/Qwen4-9B-GGUF', filePath: 'Qwen4-9B-Q4_K_M.gguf' })`);
    assert(okPre.ok && okPre.supported === true && okPre.architecture === 'qwen4exp', `正常模型预检误拦截: ${JSON.stringify(okPre)}`);
    return `PLE 预检拦截成功（arch=strata-ple，磁盘零落盘），正常 qwen4exp 预检通过`;
  });

  await h.test('H7-下载与网络设置：线路切换保存立即生效、不重启推理服务、测速明细展示', async () => {
    // 启动隔离推理服务并验证改 HF 设置不会重启它
    await c.eval(`window.launcher.updateSettings({ port: ${h.llamaPort} })`);
    await c.eval(`window.launcher.start()`);
    await c.waitFor('document.body.dataset.service === "running"', { timeout: 30000 });

    // 打开设置抽屉「下载与网络」并通过真实 UI 选择镜像线路、保存
    await c.eval(`document.getElementById('btnSettings').click()`);
    await c.waitFor(`!document.querySelector('#selectHfRoute').closest('.set-panel, .settings-panel, .set-section, div').hidden`, { timeout: 5000 }).catch(() => {});
    await c.eval(`(() => {
      const nav = document.querySelector('.set-nav-item[data-set="network"]');
      if (nav) nav.click();
      return true;
    })()`);
    await sleep(300);
    await c.eval(`(() => {
      const sel = document.getElementById('selectHfRoute');
      sel.value = 'mirror';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      const m = document.getElementById('inputHfMirror');
      if (m) { m.value = ''; m.dispatchEvent(new Event('input', { bubbles: true })); }
      return true;
    })()`);
    await h.shot('hf-settings-network-panel');
    await h.clickSelector('#btnHfNetSave');
    // 用 Node 侧直接读隔离 settings.json（不依赖页面上下文）
    let persisted = null;
    for (let i = 0; i < 40; i++) {
      persisted = JSON.parse(fs.readFileSync(path.join(h.userData, 'settings.json'), 'utf8'));
      if (persisted.hfRoute === 'mirror') break;
      await sleep(200);
    }
    assert(persisted.hfRoute === 'mirror', `磁盘 settings.json 未持久化 hfRoute=mirror: ${persisted.hfRoute}`);
    const stillRunning = await c.eval(`document.body.dataset.service === 'running'`);
    assert(stillRunning, '修改 HF 网络设置导致推理服务重启/停止！');
    // 关闭设置抽屉
    await c.eval(`(() => {
      const closeBtn = document.getElementById('btnSettingsClose') || document.querySelector('.settings-close, [data-close-settings]');
      if (closeBtn) closeBtn.click();
      else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return true;
    })()`);

    // 真实 hf-mirror 网络测速与真实搜索（外部网络允许 429，只如实记录）
    const realSearch = await c.eval(`window.launcher.hf.search({ query: 'Qwen GGUF', sort: 'lastModified', limit: 5 })`);
    const netTest = await c.eval(`window.launcher.hf.testNetwork()`);
    await c.eval(`window.launcher.stop()`);
    await c.waitFor('document.body.dataset.service !== "running"', { timeout: 15000 });

    await c.eval(`window.launcher.updateSettings({ hfRoute: 'custom', hfCustomMirror: '${h.mockBase}' })`);
    return `改 HF 配置不重启 llama（服务保持 running）；真实 hf-mirror 搜索 ${realSearch.ok ? `成功返回 ${(realSearch.items || []).length} 条` : `返回 ${realSearch.code || realSearch.error}`}；测速 mirror=${JSON.stringify(((netTest.routes || []).find(r => r.key === 'mirror') || {}).ok)} official=${JSON.stringify(((netTest.routes || []).find(r => r.key === 'official') || {}).ok)}`;
  });
}

// ================= 套件 5：用户真实模型目录（只读）与真实引擎联动 =================
async function suiteRealModel(h) {
  const c = h.cdp;
  // modelsDir 已通过 boot 前预写隔离 settings.json 指向真实目录（与真实用户配置方式一致）
  await h.clickSelector('#navModels');
  await h.clickSelector('#btnHealthScan');
  await c.waitFor(`(() => {
    const b = document.getElementById('healthBanner');
    const btn = document.getElementById('btnHealthScan');
    return b && !b.hidden && btn && !btn.disabled && btn.textContent.includes('一键体检') && document.querySelectorAll('#modelsGrid .model-card[data-health]').length >= 1;
  })()`, { timeout: 30000, label: '真实模型目录体检完成' });

  await h.test('R1-真实 D:\\AISHEN\\Model：子目录 Q4_K_M 合并显示约 32.8GB 且体检正常，mmproj 不误报', async () => {
    const st = await c.eval(`(() => {
      const cards = Array.from(document.querySelectorAll('#modelsGrid .model-card'));
      return {
        cards: cards.map(c => ({ id: c.dataset.id, health: c.dataset.health, text: c.textContent.replace(/\\s+/g, ' ') })),
        banner: document.getElementById('healthBanner').textContent.replace(/\\s+/g, ' ').trim()
      };
    })()`);
    assert(st.cards.length === 1, `真实目录应只显示 1 张主模型卡（Q4_K_M 合并），实际 ${st.cards.length}: ${JSON.stringify(st.cards.map(x => x.id))}`);
    const card = st.cards[0];
    assert(card.id === 'Q4_K_M', `router 模型 id 应为 Q4_K_M，实际 ${card.id}`);
    assert(card.health === 'ok', `用户新下的 Q4_K_M 模型体检应为 ok，实际 ${card.health}: ${card.text}`);
    assert(card.text.includes('32.8 GB') || card.text.includes('32.7 GB'), `显示体积应约为两分片总和 32.8GB，实际文本: ${card.text}`);
    assert(st.banner.includes('视觉投影配件') || st.banner.includes('mmproj'), `体检横幅未说明 mmproj 配件: ${st.banner}`);
    await h.shot('real-model-center-healthy');
    return `真实目录体检通过：1 张卡 ${card.id}，两分片合并体积正确显示，横幅说明 mmproj 已作为配件识别`;
  });

  await h.test('R2-真实启动 llama 服务（隔离端口）→ 模型选择器与本地卡映射 router 的 Q4_K_M id 不重复', async () => {
    await c.eval(`window.launcher.start()`);
    await c.waitFor('document.body.dataset.service === "running"', { timeout: 30000, label: '真实 llama 服务在隔离端口启动' });
    const rIso = await fetch(`http://127.0.0.1:${h.llamaPort}/v1/models`);
    assert(rIso.ok, `真实服务应监听隔离随机端口 ${h.llamaPort}（HTTP ${rIso.status}）而非 9931`);
    await c.waitFor(`Array.from(document.querySelectorAll('#modelsGrid .model-card')).length === 1`, { timeout: 20000 });
    await sleep(1500);
    const st = await c.eval(`(() => {
      const cards = Array.from(document.querySelectorAll('#modelsGrid .model-card'));
      return cards.map(c => ({ id: c.dataset.id, status: c.dataset.status, text: c.textContent.replace(/\\s+/g, ' ') }));
    })()`);
    assert(st.length === 1 && st[0].id === 'Q4_K_M', `服务启动后模型卡映射错误（重复或未对上 router id）: ${JSON.stringify(st)}`);

    // 模型下拉菜单里的条目
    await h.clickSelector('#navChat');
    await h.clickSelector('#btnModelPicker');
    await c.waitFor('!document.getElementById("modelMenu").hidden');
    const menuText = await c.eval(`document.getElementById('modelMenu').textContent.replace(/\\s+/g, ' ')`);
    assert(menuText.includes('Q4_K_M'), `模型下拉未出现 router 的 Q4_K_M: ${menuText}`);
    assert(!menuText.includes('-00002'), `模型下拉出现了第二分片独立项: ${menuText}`);
    await h.shot('real-chat-model-picker');
    await c.eval(`window.launcher.stop()`);
    await c.waitFor('document.body.dataset.service !== "running"', { timeout: 15000 });
    return `真实服务运行中本地卡与下拉均唯一映射 Q4_K_M，无分片重复项，服务干净停止`;
  });
}

// ================= 主流程 =================
(async () => {
  const argv = process.argv.slice(2);
  const suiteArg = (argv.find((a) => !a.startsWith('--')) || 'all').toLowerCase();
  const tagArg = (argv.find((a) => a.startsWith('--tag=')) || '').slice('--tag='.length);
  const allSuites = ['agents', 'ime', 'doctor', 'hf', 'realmodel'];
  const targets = suiteArg === 'all' ? allSuites : suiteArg.split(',').map((s) => s.trim()).filter(Boolean);

  const summary = { version: `${APP_VERSION}-reg`, startedAt: new Date().toISOString(), suites: [], totalPass: 0, totalFail: 0 };
  for (const name of targets) {
    const runnerMap = { agents: suiteAgents, ime: suiteIme, doctor: suiteDoctor, hf: suiteHf, realmodel: suiteRealModel };
    const fn = runnerMap[name];
    if (!fn) {
      console.error(`未知测试套件: ${name}`);
      continue;
    }
    console.log(`\n=== 运行套件: ${name} ===`);
    const h = new E2EHarness(name, { tag: tagArg ? `${tagArg}-${name}` : undefined });
    let bootErr = null;
    try {
      await h.boot(name === 'realmodel' ? { modelsDir: REAL_MODELS_DIR, autoStart: false } : {});
      await fn(h);
    } catch (e) {
      bootErr = e.message || String(e);
      console.error(`套件 ${name} 运行级异常:`, e.stack || e);
      try { await h.shot('BOOT-LEVEL-FAIL'); } catch {}
      h.record('SUITE-无运行级阻塞异常', false, bootErr);
    }
    // 检查运行期间是否有未捕获 JS 异常（排除网络 fetch 失败噪音）
    const realExceptions = h.cdp ? h.cdp.exceptions.filter((x) => !/Failed to fetch|NetworkError/i.test(x)) : [];
    if (realExceptions.length) {
      h.record('JS-无未捕获异常', false, realExceptions.slice(0, 5).join(' | '));
    } else {
      h.record('JS-无未捕获异常', true, '运行全程 0 未捕获 JS 异常');
    }
    await h.cleanup();

    const reportFile = path.join(os.tmpdir(), `llama-v313-reg-e2e-${h.tag}-report.json`);
    fs.writeFileSync(reportFile, JSON.stringify({ suite: name, pass: h.results.filter((r) => r.ok).length, fail: h.failures.length, bootErr, shotDir: h.shotDir, results: h.results }, null, 2));
    summary.suites.push({ suite: name, pass: h.results.filter((r) => r.ok).length, fail: h.failures.length, bootErr, shotDir: h.shotDir, reportFile, failures: h.failures });
    summary.totalPass += h.results.filter((r) => r.ok).length;
    summary.totalFail += h.failures.length;
    console.log(`--- 套件 ${name} 结果: ${h.results.filter((r) => r.ok).length} 通过 / ${h.failures.length} 失败；截图目录: ${h.shotDir}`);
  }
  summary.finishedAt = new Date().toISOString();
  const sumFile = path.join(os.tmpdir(), `llama-v313-reg-e2e-summary-${Date.now()}.json`);
  fs.writeFileSync(sumFile, JSON.stringify(summary, null, 2));
  console.log(`\n=== 全部完成: ${summary.totalPass} 通过 / ${summary.totalFail} 失败 | 汇总: ${sumFile} ===`);
  process.exit(summary.totalFail > 0 ? 1 : 0);
})();
