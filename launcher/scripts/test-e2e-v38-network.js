'use strict';
/**
 * v3.8 网络与下载设置 + 自定义加速源升级 Electron UI E2E
 * 隔离：临时 userData + 复制的临时引擎目录；GitHub API / 官方下载 / 加速源均由本机 Mock HTTP 提供。
 *
 * 覆盖：
 *  V1 默认状态：网络区标题「网络与下载」、引擎下载源默认官方直连、自定义地址为空
 *  V2 校验失败：选择自定义但填远程 http 加速源 → 保存失败提示，磁盘设置不变
 *  V3 代理统一：填写 HTTP 代理保存 → settings.json 中 hfProxy 与 netProxy 同步；清空后同步为空
 *  V4 自定义加速源保存与持久化：选择 custom + 合法地址 → 磁盘持久化，引擎分区摘要同步显示
 *  V5 引擎分区「下载源与代理设置」入口跳转到网络分区
 *  V6 检查更新 → 一键升级：自定义加速源优先下载（不请求官方 CDN），进度区展示来源/第 N/3 次/速度，引擎替换成功
 *
 * 运行：node scripts/test-e2e-v38-network.js
 * 产出：qa-results/v3.8/e2e-network/results.json + shots/*.png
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
const OUT = path.join(REPO, 'qa-results', 'v3.8', 'e2e-network');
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
    await sleep(200);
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
    Console.Error.WriteLine("mock engine: only --version is supported");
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
  const state = { apiHits: 0, officialHits: 0, mirrorHits: 0, mirrorUrls: [], requests: [] };
  let baseUrl = '';
  const digest = sha256(goodBuf);
  const sockets = new Set();
  function serveZip(req, res, slow) {
    const range = String(req.headers.range || '');
    let start = 0;
    const m = /bytes=(\d+)-/.exec(range);
    if (m) start = Number(m[1]);
    if (start >= goodBuf.length) {
      res.writeHead(416);
      res.end();
      return;
    }
    const headers = { 'Content-Type': 'application/zip', 'Content-Length': goodBuf.length - start };
    if (start > 0) headers['Content-Range'] = `bytes ${start}-${goodBuf.length - 1}/${goodBuf.length}`;
    res.writeHead(start > 0 ? 206 : 200, headers);
    if (!slow) {
      res.end(goodBuf.subarray(start));
      return;
    }
    let pos = start;
    const timer = setInterval(() => {
      if (res.destroyed || res.writableEnded) {
        clearInterval(timer);
        return;
      }
      const next = Math.min(pos + 64 * 1024, goodBuf.length);
      try {
        res.write(goodBuf.subarray(pos, next));
      } catch {
        clearInterval(timer);
        return;
      }
      pos = next;
      if (pos >= goodBuf.length) {
        clearInterval(timer);
        res.end();
      }
    }, 50);
    res.on('close', () => clearInterval(timer));
  }
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, baseUrl);
    state.requests.push(u.pathname + u.search);
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (u.pathname === '/repos/ggml-org/llama.cpp/releases') {
      state.apiHits += 1;
      return sendJson(200, [
        {
          tag_name: 'b13718',
          prerelease: true,
          published_at: '2026-12-25T10:00:00Z',
          html_url: 'https://github.com/ggml-org/llama.cpp/releases/tag/b13718',
          body: '## What\'s Changed\n- mock build 13718: faster Vulkan',
          assets: [
            {
              name: 'llama-b13718-bin-win-vulkan-x64.zip',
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
      return serveZip(req, res, false);
    }
    if (u.pathname === '/mirror') {
      state.mirrorHits += 1;
      state.mirrorUrls.push(u.searchParams.get('url') || '');
      return serveZip(req, res, true);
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
  constructor({ base, userData, engineDir, mockBase }) {
    this.base = base;
    this.userData = userData;
    this.engineDir = engineDir;
    this.mockBase = mockBase;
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
      hfCustomMirror: 'http://127.0.0.1:9'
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
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v38-e2e-'));
  const userData = path.join(base, 'userData');
  const engineDir = path.join(base, 'engine');
  fs.cpSync(VENDOR, engineDir, { recursive: true });

  // 构造假引擎升级包（csc 编译 + 不可压缩 2MB 随机 payload，放慢本地下载以观察进度 UI）
  const zipSrc = path.join(base, 'zip-src');
  compileFakeEngine(zipSrc, 13718);
  fs.writeFileSync(path.join(zipSrc, 'payload-e2e.dll'), crypto.randomBytes(2 * 1024 * 1024));
  const zipPath = path.join(base, 'llama-b13718-bin-win-vulkan-x64.zip');
  execFileSync(TAR, ['-a', '-cf', zipPath, '-C', zipSrc, '.'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const goodBuf = fs.readFileSync(zipPath);

  const mock = await startMock(goodBuf);
  const h = new Harness({ base, userData, engineDir, mockBase: mock.baseUrl });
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

    await test('V1 默认状态：网络区标题「网络与下载」、下载源默认官方直连、自定义加速源为空、代理为空', async () => {
      await h.openSection('network');
      const snap = await h.cdp.eval(`(() => {
        const sec = document.querySelector('.set-section[data-set="network"]');
        return {
          title: ((sec.querySelector('.set-title') || {}).textContent || '').trim(),
          source: (document.getElementById('selectEngineSource') || {}).value,
          custom: (document.getElementById('inputEngineCustomSource') || {}).value,
          proxy: (document.getElementById('inputHfProxy') || {}).value,
          options: [...document.querySelectorAll('#selectEngineSource option')].map((o) => o.value + ':' + o.textContent.trim()),
          proxyLabel: ((document.querySelector('label[for="inputHfProxy"]') || {}).textContent || '').trim()
        };
      })()`);
      assert(snap.title === '网络与下载', '分区标题应为「网络与下载」: ' + snap.title);
      assert(snap.source === 'official', '默认下载源应为 official: ' + snap.source);
      assert(snap.custom === '', '自定义源默认应为空');
      assert(snap.proxy === '', '代理默认应为空');
      assert(snap.options.some((x) => x.startsWith('custom:')), '应包含自定义加速源选项');
      assert(snap.proxyLabel.includes('模型下载与引擎更新共用'), '代理标签应说明共用: ' + snap.proxyLabel);
      await h.shot('01-network-default.png');
      return `title=${snap.title}, source=${snap.source}`;
    });

    await test('V2 校验失败：选择自定义但填远程 http 加速源 → 保存失败提示且磁盘设置不变', async () => {
      await h.setValue('#selectEngineSource', 'custom');
      await h.setValue('#inputEngineCustomSource', 'http://example.com/mirror/{url}');
      await h.click('#btnHfNetSave');
      await h.cdp.waitFor(`((document.getElementById('hfNetResult') || {}).textContent || '').includes('保存失败')`, { timeout: 6000, label: '保存失败提示' });
      await sleep(250);
      const disk = h.readSettings();
      assert(disk.engineDownloadSource !== 'custom', '非法自定义源不应写入磁盘: ' + disk.engineDownloadSource);
      const errText = await h.cdp.eval(`((document.getElementById('hfNetResult') || {}).textContent || '')`);
      assert(/保存失败/.test(errText), errText);
      await h.shot('02-network-invalid.png');
      return errText.slice(0, 60);
    });

    await test('V3 代理统一：保存代理后 settings.json 中 hfProxy 与 netProxy 同步；清空后两者同步为空', async () => {
      await h.setValue('#selectEngineSource', 'official');
      await h.setValue('#inputEngineCustomSource', '');
      await h.setValue('#inputHfProxy', 'http://127.0.0.1:7890');
      await h.click('#btnHfNetSave');
      let disk = null;
      for (let i = 0; i < 50; i++) {
        disk = h.readSettings();
        if (disk && disk.netProxy === 'http://127.0.0.1:7890') break;
        await sleep(120);
      }
      assert(disk.netProxy === 'http://127.0.0.1:7890' && disk.hfProxy === 'http://127.0.0.1:7890', `代理未双键同步: netProxy=${disk.netProxy} hfProxy=${disk.hfProxy}`);
      await h.setValue('#inputHfProxy', '');
      await h.click('#btnHfNetSave');
      for (let i = 0; i < 50; i++) {
        disk = h.readSettings();
        if (disk && disk.netProxy === '' && disk.hfProxy === '') break;
        await sleep(120);
      }
      assert(disk.netProxy === '' && disk.hfProxy === '', `清空代理未同步: netProxy=${JSON.stringify(disk.netProxy)} hfProxy=${JSON.stringify(disk.hfProxy)}`);
      return 'hfProxy/netProxy 双向同步';
    });

    await test('V4 自定义加速源保存与持久化：磁盘写入 custom + 地址，引擎分区摘要同步显示', async () => {
      const custom = `${mock.baseUrl}/mirror?url={url}`;
      await h.setValue('#selectEngineSource', 'custom');
      await h.setValue('#inputEngineCustomSource', custom);
      await h.click('#btnHfNetSave');
      let disk = null;
      for (let i = 0; i < 50; i++) {
        disk = h.readSettings();
        if (disk && disk.engineDownloadSource === 'custom' && disk.engineCustomSource === custom) break;
        await sleep(120);
      }
      assert(disk.engineDownloadSource === 'custom', 'engineDownloadSource 未持久化: ' + JSON.stringify(disk));
      assert(disk.engineCustomSource === custom, 'engineCustomSource 未持久化: ' + disk.engineCustomSource);
      await h.shot('03-network-saved.png');
      await h.openSection('engine');
      await h.cdp.waitFor(`((document.getElementById('engineNetSummary') || {}).textContent || '').includes('自定义加速源（失败回退官方）')`, { timeout: 8000, label: '引擎分区下载源摘要同步' });
      const summary = await h.cdp.eval(`((document.getElementById('engineNetSummary') || {}).textContent || '').trim()`);
      assert(summary.includes('代理：直连'), '摘要代理状态应为直连: ' + summary);
      await h.shot('04-engine-summary.png');
      return summary;
    });

    await test('V5 引擎分区「下载源与代理设置」入口：点击跳转到网络分区且导航高亮', async () => {
      await h.click('#btnEngineGoNet');
      await h.cdp.waitFor(`!document.querySelector('.set-section[data-set="network"]').hidden`, { timeout: 5000, label: '跳转到网络分区' });
      const act = await h.cdp.eval(`((document.querySelector('.set-nav-item.is-active') || {}).dataset || {}).set || ''`);
      assert(act === 'network', '导航应高亮 network: ' + act);
      return '已跳转 network';
    });

    await test('V6 自定义加速源优先升级：进度区显示来源/第 N/3 次/速度，未请求官方 CDN，引擎更新到 b13718', async () => {
      await h.openSection('engine');
      await h.click('#btnEngineCheck');
      await h.cdp.waitFor(`(() => { const c = document.getElementById('engineUpdateCard'); const t = (document.getElementById('engineLatestTag') || {}).textContent || ''; return c && !c.hidden && t.includes('b13718'); })()`, { timeout: 15000, label: '发现新引擎 b13718' });
      await h.click('#btnEngineUpgrade');
      let sawProgress = null;
      const start = Date.now();
      while (Date.now() - start < 30000) {
        const p = await h.cdp.eval(`(() => {
          const detail = ((document.getElementById('engineProgressDetail') || {}).textContent || '').trim();
          const wrap = document.getElementById('engineProgressWrap');
          const res = document.getElementById('engineResult');
          return {
            detail,
            shown: !!(wrap && !wrap.hidden),
            pct: ((document.getElementById('engineProgressPct') || {}).textContent || '').trim(),
            resultShown: !!(res && !res.hidden),
            result: ((res || {}).textContent || '').trim()
          };
        })()`);
        if (!sawProgress && p.shown && p.detail.includes('自定义加速源') && /第 1\/3 次/.test(p.detail) && /(KB\/s|MB\/s)/.test(p.detail)) {
          sawProgress = p;
          await h.shot('05-upgrade-progress.png');
        }
        if (p.resultShown) break;
        await sleep(70);
      }
      assert(sawProgress, '未在进度区观察到「自定义加速源 + 第 1/3 次 + 速度」组合');
      await h.cdp.waitFor(`(() => { const r = document.getElementById('engineResult'); return r && !r.hidden && ((r.textContent || '').includes('引擎已更新到')); })()`, { timeout: 20000, label: '升级完成结果横幅' });
      await h.cdp.waitFor(`((document.getElementById('engineCurrentTag') || {}).textContent || '').trim() === 'b13718'`, { timeout: 10000, label: '当前引擎显示 b13718' });
      await sleep(250);
      await h.shot('06-upgrade-done.png');
      assert(fs.existsSync(path.join(engineDir, 'payload-e2e.dll')), '新引擎 payload-e2e.dll 应已安装');
      assert(mock.state.mirrorHits >= 1, '应至少一次请求自定义加速源');
      assert(mock.state.officialHits === 0, '自定义加速源成功后不应请求官方下载：officialHits=' + mock.state.officialHits);
      assert(mock.state.mirrorUrls[0].endsWith('/dl/good.zip'), '加速源收到的原始地址异常: ' + mock.state.mirrorUrls[0]);
      return `progress="${sawProgress.detail}" · pct=${sawProgress.pct} · mirror=${mock.state.mirrorHits} official=${mock.state.officialHits}`;
    });

    const ex = h.cdp ? h.cdp.exceptions.slice() : [];
    const ce = h.cdp ? h.cdp.consoleErrors.slice() : [];
    if (ex.length || ce.length) {
      results.push({ name: 'V7 控制台无异常', status: 'failed', durationMs: 0, detail: JSON.stringify({ ex, ce }) });
      console.error('  FAIL V7 控制台异常: ' + JSON.stringify({ ex, ce }));
    } else {
      results.push({ name: 'V7 控制台无异常', status: 'passed', durationMs: 0, detail: '无未捕获异常 / 无非预期 console.error' });
      console.log('  ok  V7 控制台无异常');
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
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ suite: 'v3.8-e2e-network', at: new Date().toISOString(), passed, failed, results }, null, 2), 'utf8');
  console.log(`\n[e2e] ${passed}/${results.length} passed, ${failed} failed → ${path.join(OUT, 'results.json')}`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});