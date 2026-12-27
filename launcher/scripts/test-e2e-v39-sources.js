'use strict';
/**
 * v3.9.0 多自定义加速源 + 测速优选 Electron UI E2E
 * 隔离：临时 userData + 临时引擎目录；GitHub API / 下载 / 加速源 / 测速探测均由本机随机端口 Mock HTTP 提供。
 *
 * 覆盖：
 *  W1 旧单源配置迁移：settings.json 只有 engineCustomSource → 启动后 UI 回填，保存后写入 engineCustomSources 数组
 *  W2 最多 3 个自定义源保存与摘要：3 个输入框写入磁盘，引擎分区摘要显示 ×3
 *  W3 校验：主进程拒绝 4 个加速源、拒绝第 2 个非法源且磁盘不变
 *  W4 测速并优选：官方 + 3 个自定义源显示延迟/速度；自动按速度重排输入框并保存顺序
 *  W5 测速全失败不阻塞保存：结果提示设置不受影响，随后保存设置仍成功
 *  W6 多源回退升级：第 1 源 404 → 自动切到第 2 源下载并升级成功，不请求官方 CDN
 *  W7 控制台无异常
 *
 * 运行：node scripts/test-e2e-v39-sources.js
 * 产出：qa-results/v3.9/e2e-sources/results.json + shots/*.png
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
const OUT = path.join(REPO, 'qa-results', 'v3.9', 'e2e-sources');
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

async function startMock(goodBuf) {
  const state = { apiHits: 0, officialHits: 0, m1Hits: 0, m2Hits: 0, speedFast: 0, speedSlow: 0, speedFail: 0, speedFailAll: false, m1Urls: [], m2Urls: [] };
  let baseUrl = '';
  const digest = sha256(goodBuf);
  const speedBuf = crypto.randomBytes(512 * 1024);
  const sockets = new Set();
  const timers = new Set();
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
    const endMatch = /bytes=\d+-(\d+)/.exec(range);
    const end = endMatch ? Math.min(goodBuf.length, Number(endMatch[1]) + 1) : goodBuf.length;
    const headers = { 'Content-Type': 'application/zip', 'Content-Length': end - start };
    if (start > 0 || endMatch) headers['Content-Range'] = `bytes ${start}-${end - 1}/${goodBuf.length}`;
    res.writeHead(start > 0 || endMatch ? 206 : 200, headers);
    res.end(goodBuf.subarray(start, end));
  }
  function serveSpeedFast(req, res) {
    const range = String(req.headers.range || '');
    const endMatch = /bytes=\d+-(\d+)/.exec(range);
    const end = endMatch ? Math.min(speedBuf.length, Number(endMatch[1]) + 1) : speedBuf.length;
    const headers = { 'Content-Type': 'application/zip', 'Content-Length': end };
    if (endMatch) headers['Content-Range'] = `bytes 0-${end - 1}/${speedBuf.length}`;
    res.writeHead(endMatch ? 206 : 200, headers);
    res.end(speedBuf.subarray(0, end));
  }
  function serveSpeedSlow(req, res) {
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': speedBuf.length });
    let pos = 0;
    const timer = setInterval(() => {
      if (res.destroyed || res.writableEnded) {
        clearInterval(timer);
        timers.delete(timer);
        return;
      }
      const next = Math.min(speedBuf.length, pos + 32 * 1024);
      try {
        res.write(speedBuf.subarray(pos, next));
      } catch {
        clearInterval(timer);
        timers.delete(timer);
        return;
      }
      pos = next;
      if (pos >= speedBuf.length) {
        clearInterval(timer);
        timers.delete(timer);
        res.end();
      }
    }, 110);
    timers.add(timer);
    res.on('close', () => {
      clearInterval(timer);
      timers.delete(timer);
    });
  }
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, baseUrl);
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (u.pathname === '/__control/speedFailAll') {
      state.speedFailAll = u.searchParams.get('on') === '1';
      return sendJson(200, { ok: true, speedFailAll: state.speedFailAll });
    }
    if (u.pathname === '/repos/ggml-org/llama.cpp/releases') {
      state.apiHits += 1;
      return sendJson(200, [
        {
          tag_name: 'b13719',
          prerelease: true,
          published_at: '2026-12-27T10:00:00Z',
          html_url: 'https://github.com/ggml-org/llama.cpp/releases/tag/b13719',
          body: '## What\'s Changed\n- mock build 13719: multi source e2e',
          assets: [
            {
              name: 'llama-b13719-bin-win-vulkan-x64.zip',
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
      state.officialHits += 1;
      return serveZip(req, res);
    }
    if (u.pathname === '/mirror1') {
      state.m1Hits += 1;
      state.m1Urls.push(u.searchParams.get('url') || '');
      return sendJson(404, { message: 'mirror1 unavailable' });
    }
    if (u.pathname === '/mirror2') {
      state.m2Hits += 1;
      state.m2Urls.push(u.searchParams.get('url') || '');
      return serveZip(req, res);
    }
    if (u.pathname === '/speed/fast') {
      state.speedFast += 1;
      if (state.speedFailAll) return sendJson(404, { message: 'speed probe forced fail' });
      return serveSpeedFast(req, res);
    }
    if (u.pathname === '/speed/slow') {
      state.speedSlow += 1;
      if (state.speedFailAll) return sendJson(500, { message: 'speed slow forced fail' });
      return serveSpeedSlow(req, res);
    }
    if (u.pathname === '/speed/fail') {
      state.speedFail += 1;
      return sendJson(500, { message: 'speed fail' });
    }
    if (u.pathname === '/hf') return sendJson(503, { message: 'mock hf disabled' });
    return sendJson(404, { message: 'mock route not found' });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  server.keepAliveTimeout = 120000;
  server.headersTimeout = 125000;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    state,
    close: async () => {
      for (const t of timers) clearInterval(t);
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
  constructor({ base, userData, engineDir, mockBase, legacyCustom }) {
    this.base = base;
    this.userData = userData;
    this.engineDir = engineDir;
    this.mockBase = mockBase;
    this.legacyCustom = legacyCustom;
    this.modelsDir = path.join(base, 'models');
    this.llamaPort = 0;
    this.cdp = null;
    this.proc = null;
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
      hfCustomMirror: 'http://127.0.0.1:9',
      // v3.8 旧配置：只有单源字段，没有 engineCustomSources
      engineDownloadSource: 'custom',
      engineCustomSource: this.legacyCustom
    };
    fs.writeFileSync(path.join(this.userData, 'settings.json'), JSON.stringify(settings, null, 2));
  }
  async launch() {
    this.llamaPort = await getFreePort();
    fs.mkdirSync(this.userData, { recursive: true });
    this.writeSettings();
    const portFile = path.join(this.userData, 'DevToolsActivePort');
    try {
      if (fs.existsSync(portFile)) fs.unlinkSync(portFile);
    } catch {}
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    env.LLAMA_LAUNCHER_ENGINE_DIR = this.engineDir;
    env.LLAMA_LAUNCHER_GH_API = this.mockBase;
    env.LLAMA_LAUNCHER_SPEED_TEST_URL = `${this.mockBase}/speed/fast`;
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
  async waitDisk(pred, label, timeout = 10000) {
    const start = Date.now();
    let disk = null;
    while (Date.now() - start < timeout) {
      disk = this.readSettings();
      try {
        if (disk && pred(disk)) return disk;
      } catch {}
      await sleep(100);
    }
    throw new Error(`等待磁盘设置超时：${label}；当前=${JSON.stringify(disk)}`);
  }
  async readInputs() {
    return this.cdp.eval(`['inputEngineCustomSource','inputEngineCustomSource2','inputEngineCustomSource3'].map((id) => (document.getElementById(id) || {}).value || '')`);
  }
  async shot(name) {
    return this.cdp.shot(path.join(SHOTS, name));
  }
}

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v39-e2e-'));
  const userData = path.join(base, 'userData');
  const engineDir = path.join(base, 'engine');
  fs.cpSync(VENDOR, engineDir, { recursive: true });

  const zipSrc = path.join(base, 'zip-src');
  compileFakeEngine(zipSrc, 13719);
  fs.writeFileSync(path.join(zipSrc, 'payload-multi-source.dll'), crypto.randomBytes(1536 * 1024));
  const zipPath = path.join(base, 'llama-b13719-bin-win-vulkan-x64.zip');
  execFileSync(TAR, ['-a', '-cf', zipPath, '-C', zipSrc, '.'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const goodBuf = fs.readFileSync(zipPath);

  const mock = await startMock(goodBuf);
  const legacyCustom = `${mock.baseUrl}/mirror1?url={url}`;
  const mirror1 = `${mock.baseUrl}/mirror1?url={url}`;
  const mirror2 = `${mock.baseUrl}/mirror2?url={url}`;
  const speedSlow = `${mock.baseUrl}/speed/slow?url={url}`;
  const speedFail = `${mock.baseUrl}/speed/fail?url={url}`;
  const speedFast = `${mock.baseUrl}/speed/fast?url={url}`;
  const h = new Harness({ base, userData, engineDir, mockBase: mock.baseUrl, legacyCustom });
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

  try {
    await h.launch();
    console.log(`[e2e] mock=${mock.baseUrl}, zip=${(goodBuf.length / 1024 / 1024).toFixed(2)}MB, temp=${base}`);

    await test('W1 旧单源配置迁移：仅含 engineCustomSource 的 v3.8 设置启动后回填主输入框，保存后写入 engineCustomSources 数组', async () => {
      await h.openSection('network');
      const inputs = await h.readInputs();
      assert(inputs[0] === legacyCustom, '旧单源应回填到主输入框: ' + JSON.stringify(inputs));
      assert(inputs[1] === '' && inputs[2] === '', '备用输入框应为空: ' + JSON.stringify(inputs));
      const labels = await h.cdp.eval(`['inputEngineCustomSource','inputEngineCustomSource2','inputEngineCustomSource3'].map((id) => (document.querySelector('label[for="'+id+'"]') || {}).textContent || '')`);
      assert(labels[0].includes('主') && labels[1].includes('备用加速源 1') && labels[2].includes('备用加速源 2'), '字段标签异常: ' + JSON.stringify(labels));
      await h.shot('01-legacy-migrated.png');
      await h.click('#btnHfNetSave');
      const disk = await h.waitDisk((d) => Array.isArray(d.engineCustomSources) && d.engineCustomSources.length === 1, '迁移保存');
      assert(disk.engineCustomSources[0] === legacyCustom && disk.engineCustomSource === legacyCustom, '迁移后新旧字段不一致: ' + JSON.stringify({ a: disk.engineCustomSource, b: disk.engineCustomSources }));
      return `legacy → [${disk.engineCustomSources.length}]`;
    });

    await test('W2 保存最多 3 个自定义源：三输入框写入磁盘数组，引擎分区摘要显示 ×3', async () => {
      await h.setValue('#selectEngineSource', 'custom');
      await h.setValue('#inputEngineCustomSource', mirror1);
      await h.setValue('#inputEngineCustomSource2', mirror2);
      await h.setValue('#inputEngineCustomSource3', `${mock.baseUrl}/mirror3?url={url}`);
      await h.click('#btnHfNetSave');
      const disk = await h.waitDisk((d) => Array.isArray(d.engineCustomSources) && d.engineCustomSources.length === 3 && d.engineCustomSources[1] === mirror2, '三源保存');
      assert(disk.engineCustomSource === mirror1, 'engineCustomSource 应同步首项: ' + disk.engineCustomSource);
      await h.shot('02-three-sources-saved.png');
      await h.openSection('engine');
      await h.cdp.waitFor(`((document.getElementById('engineNetSummary') || {}).textContent || '').includes('自定义加速源 ×3')`, { timeout: 8000, label: '引擎分区摘要显示 ×3' });
      const summary = await h.cdp.eval(`((document.getElementById('engineNetSummary') || {}).textContent || '').trim()`);
      const title = await h.cdp.eval(`((document.getElementById('engineNetSummary') || {}).title || '').trim()`);
      assert(title.includes('mirror1') && title.includes('mirror2'), '摘要 title 应列出加速源顺序: ' + title);
      await h.shot('03-engine-summary-three.png');
      return summary;
    });

    await test('W3 校验：主进程拒绝 4 个自定义源与第 2 个非法源，失败消息明确且磁盘保持不变', async () => {
      const before = JSON.stringify(h.readSettings().engineCustomSources);
      const r4 = await h.cdp.eval(`window.launcher.updateSettings({ engineCustomSources: ['https://a.example.com','https://b.example.com','https://c.example.com','https://d.example.com'] })`);
      assert(r4 && r4.ok === false && /最多填写 3 个/.test(r4.message || ''), '4 个源应被拒绝: ' + JSON.stringify(r4));
      const rBad = await h.cdp.eval(`window.launcher.updateSettings({ engineCustomSources: ['https://a.example.com','http://example.com/mirror/{url}'] })`);
      assert(rBad && rBad.ok === false && /第 2 个自定义加速源无效/.test(rBad.message || ''), '第 2 个非法源应指出序号: ' + JSON.stringify(rBad));
      await sleep(200);
      assert(JSON.stringify(h.readSettings().engineCustomSources) === before, '校验失败不应改动磁盘设置');
      return `${r4.message} | ${rBad.message}`;
    });

    await test('W4 测速并优选：显示官方/各加速源延迟与速度，自动按速度重排输入框并保存顺序', async () => {
      await h.openSection('network');
      await h.setValue('#selectEngineSource', 'custom');
      await h.setValue('#inputEngineCustomSource', speedSlow);
      await h.setValue('#inputEngineCustomSource2', speedFail);
      await h.setValue('#inputEngineCustomSource3', speedFast);
      await h.click('#btnEngineSourceTest');
      await h.cdp.waitFor(`(() => { const b = document.getElementById('engineSourceTestResult'); const rows = b ? b.querySelectorAll('.net-result-row').length : 0; const t = (b && b.textContent) || ''; return b && !b.hidden && rows === 4 && t.includes('推荐'); })()`, { timeout: 25000, label: '测速结果展示' });
      const snap = await h.cdp.eval(`(() => {
        const b = document.getElementById('engineSourceTestResult');
        return {
          text: (b.textContent || '').trim(),
          rows: [...b.querySelectorAll('.net-result-row')].map((r) => ({ cls: r.className, text: r.textContent.trim() })),
          inputs: ['inputEngineCustomSource','inputEngineCustomSource2','inputEngineCustomSource3'].map((id) => document.getElementById(id).value)
        };
      })()`);
      assert(snap.rows.filter((r) => /is-ok/.test(r.cls)).length >= 2, '应有至少 2 个成功源: ' + JSON.stringify(snap.rows));
      assert(snap.rows.some((r) => /延迟 \d+ ms/.test(r.text) && /(KB\/s|MB\/s|B\/s)/.test(r.text)), '结果应展示延迟与速度: ' + JSON.stringify(snap.rows));
      assert(snap.rows.some((r) => /is-fail/.test(r.cls) && /HTTP 500/.test(r.text)), '失败源应显示 HTTP 500: ' + JSON.stringify(snap.rows));
      assert(JSON.stringify(snap.inputs) === JSON.stringify([speedFast, speedSlow, speedFail]), '应按测速结果重排输入框: ' + JSON.stringify(snap.inputs));
      const disk = await h.waitDisk((d) => Array.isArray(d.engineCustomSources) && d.engineCustomSources[0] === speedFast && d.engineCustomSources[1] === speedSlow && d.engineCustomSources[2] === speedFail, '优选顺序保存');
      assert(disk.engineCustomSource === speedFast, 'engineCustomSource 应同步新首项');
      await h.shot('04-speed-test-optimized.png');
      return `rows=${snap.rows.length}, order=[fast,slow,fail]`;
    });

    await test('W5 测速全部失败不阻塞保存：提示设置不受影响，随后保存设置仍成功', async () => {
      await fetch(`${mock.baseUrl}/__control/speedFailAll?on=1`);
      const before = JSON.stringify(h.readSettings().engineCustomSources);
      await h.click('#btnEngineSourceTest');
      await h.cdp.waitFor(`(() => { const b = document.getElementById('engineSourceTestResult'); return b && !b.hidden && ((b.textContent || '').includes('所有下载源测速均未成功') || (b.textContent || '').includes('测速失败')); })()`, { timeout: 25000, label: '全失败测速提示' });
      const text = await h.cdp.eval(`((document.getElementById('engineSourceTestResult') || {}).textContent || '').trim()`);
      assert(text.includes('已保存设置不受影响') || text.includes('已保存设置不受影响'), '应提示不影响已保存设置: ' + text);
      await sleep(250);
      assert(JSON.stringify(h.readSettings().engineCustomSources) === before, '测速全失败不应改动已保存顺序');
      await h.shot('05-speed-test-all-failed.png');
      await fetch(`${mock.baseUrl}/__control/speedFailAll?on=0`);
      // 修改主源为合法 mirror1 并保存，验证测速失败后保存链路仍正常
      await h.setValue('#inputEngineCustomSource', mirror1);
      await h.setValue('#inputEngineCustomSource2', mirror2);
      await h.setValue('#inputEngineCustomSource3', '');
      await h.click('#btnHfNetSave');
      const disk = await h.waitDisk((d) => Array.isArray(d.engineCustomSources) && d.engineCustomSources.length === 2 && d.engineCustomSources[0] === mirror1, '测速失败后保存');
      assert(disk.engineDownloadSource === 'custom', '下载源模式应保持 custom');
      return text.split('\n')[0].slice(0, 80);
    });

    await test('W6 多源回退升级：第 1 源 404 自动切到第 2 源成功，不请求官方 CDN，引擎升级到 b13719', async () => {
      await h.openSection('engine');
      await h.click('#btnEngineCheck');
      await h.cdp.waitFor(`(() => { const c = document.getElementById('engineUpdateCard'); const t = (document.getElementById('engineLatestTag') || {}).textContent || ''; return c && !c.hidden && t.includes('b13719'); })()`, { timeout: 15000, label: '发现新引擎 b13719' });
      await h.click('#btnEngineUpgrade');
      await h.cdp.waitFor(`(() => { const r = document.getElementById('engineResult'); return r && !r.hidden && ((r.textContent || '').includes('引擎已更新到')); })()`, { timeout: 30000, label: '升级完成结果横幅' });
      await h.cdp.waitFor(`((document.getElementById('engineCurrentTag') || {}).textContent || '').trim() === 'b13719'`, { timeout: 10000, label: '当前引擎显示 b13719' });
      await sleep(250);
      await h.shot('06-multi-source-upgrade-done.png');
      assert(fs.existsSync(path.join(engineDir, 'payload-multi-source.dll')), '新引擎 payload 应已安装');
      assert(mock.state.m1Hits >= 1, '第 1 源应被请求至少一次: ' + mock.state.m1Hits);
      assert(mock.state.m2Hits >= 1, '第 2 源应被请求并完成下载: ' + mock.state.m2Hits);
      assert(mock.state.officialHits === 0, '第 2 源成功后不应请求官方 CDN: officialHits=' + mock.state.officialHits);
      assert(mock.state.m2Urls[0] && mock.state.m2Urls[0].endsWith('/dl/good.zip'), '第 2 源应收到官方原始 URL: ' + mock.state.m2Urls[0]);
      return `m1=${mock.state.m1Hits}(404) → m2=${mock.state.m2Hits}(ok) · official=${mock.state.officialHits}`;
    });

    const ex = h.cdp ? h.cdp.exceptions.slice() : [];
    const ce = h.cdp ? h.cdp.consoleErrors.slice() : [];
    if (ex.length || ce.length) {
      results.push({ name: 'W7 控制台无异常', status: 'failed', durationMs: 0, detail: JSON.stringify({ ex, ce }) });
      console.error('  FAIL W7 控制台异常: ' + JSON.stringify({ ex, ce }));
    } else {
      results.push({ name: 'W7 控制台无异常', status: 'passed', durationMs: 0, detail: '无未捕获异常 / 无非预期 console.error' });
      console.log('  ok  W7 控制台无异常');
    }
  } finally {
    await h.close();
    await mock.close();
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {}
  }

  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.length - passed;
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ suite: 'v3.9-e2e-sources', at: new Date().toISOString(), passed, failed, results }, null, 2), 'utf8');
  console.log(`\n[e2e] ${passed}/${results.length} passed, ${failed} failed → ${path.join(OUT, 'results.json')}`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});