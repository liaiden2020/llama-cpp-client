'use strict';
/**
 * v3.7 引擎更新中心 Electron UI E2E（Mock GitHub + 隔离 userData + 隔离引擎目录）
 *
 * 覆盖：
 *  E1  首次打开：当前引擎状态卡（b13605/内置/文件数/目录/备份 0/5/无红点）
 *  E2  检查更新：发现 b13718（落后 113）、更新说明清洗、导航红点、升级按钮
 *  E3  生成中禁用升级/导入
 *  E4  慢速下载 → 取消下载：进度/取消按钮/结果横幅/保留 .part/引擎未变
 *  E5  SHA256 不匹配：拒绝安装、丢弃损坏文件、引擎与备份未变
 *  E6  一键升级成功（Mock 假引擎 b13718）：结果横幅/当前版本/备份/已是最新/红点消失/关于行
 *  E7  备份列表两步确认回滚：确认→回滚到 b13605→备份消耗→发现更新与红点恢复
 *  E8  手动导入坏包：拒绝且不改引擎
 *  E9  手动导入好包：升级成功并生成备份
 *  E10 客户端更新：发现新版本 v9.9.9 → 红点；切到同版本 → 已是最新、红点消失
 *  E11 关于页入口：版本号 v3.7.0、引擎行、点击「前往引擎更新中心」跳转
 *  E12 重启后持久化：引擎版本/备份/上次检查/客户端更新状态保留
 *  E13 自定义引擎：显示「自定义」且升级/导入被禁用并提示
 *
 * 运行：node scripts/test-e2e-v37-engine-center.js
 * 产出：qa-results/v3.7/e2e-engine-center/results.json + shots/*.png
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
const OUT = path.join(REPO, 'qa-results', 'v3.7', 'e2e-engine-center');
const SHOTS = path.join(OUT, 'shots');
const ELECTRON_BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const VENDOR = path.join(ROOT, 'vendor', 'llama');
const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
const CSC = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const APP_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const normPath = (p) => String(p || '').replace(/[\\/]+$/, '').toLowerCase();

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
    await sleep(280);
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

function makeZip(srcDir, zipPath) {
  try {
    fs.rmSync(zipPath, { force: true });
  } catch {}
  execFileSync(TAR, ['-a', '-cf', zipPath, '-C', srcDir, '.'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  return fs.readFileSync(zipPath);
}

const SNAP_JS = `(() => {
  const g = (id) => document.getElementById(id);
  const txt = (id) => ((g(id) && g(id).textContent) || '').trim();
  return {
    currentTag: txt('engineCurrentTag'),
    sourceChip: txt('engineSourceChip'),
    meta: txt('engineCurrentMeta'),
    dir: txt('engineDir'),
    customTipShown: !!g('engineCustomTip') && !g('engineCustomTip').hidden,
    customTip: txt('engineCustomTip'),
    latestTag: txt('engineLatestTag'),
    updateCard: !!g('engineUpdateCard') && !g('engineUpdateCard').hidden,
    upToDateCard: !!g('engineUpToDateCard') && !g('engineUpToDateCard').hidden,
    upToDateTitle: txt('engineUpToDateTitle'),
    behind: txt('engineBehindChip'),
    notes: txt('engineNotes'),
    notesShown: !!g('engineNotesWrap') && !g('engineNotesWrap').hidden,
    latestMeta: txt('engineLatestMeta'),
    progressShown: !!g('engineProgressWrap') && !g('engineProgressWrap').hidden,
    progressLabel: txt('engineProgressLabel'),
    progressPct: txt('engineProgressPct'),
    progressDetail: txt('engineProgressDetail'),
    result: txt('engineResult'),
    resultClass: (g('engineResult') && g('engineResult').className) || '',
    resultShown: !!g('engineResult') && !g('engineResult').hidden,
    upgradeDisabled: !!(g('btnEngineUpgrade') && g('btnEngineUpgrade').disabled),
    upgradeText: txt('btnEngineUpgrade'),
    upgradeTip: txt('engineUpgradeTip'),
    importDisabled: !!(g('btnEngineImportZip') && g('btnEngineImportZip').disabled),
    importName: txt('engineImportName'),
    cancelShown: !!g('btnEngineCancel') && !g('btnEngineCancel').hidden,
    cancelDisabled: !!(g('btnEngineCancel') && g('btnEngineCancel').disabled),
    checkDisabled: !!(g('btnEngineCheck') && g('btnEngineCheck').disabled),
    checkText: txt('btnEngineCheck'),
    checkHint: txt('engineCheckHint'),
    backupCount: txt('engineBackupCount'),
    backups: [...document.querySelectorAll('#engineBackupList .eng-backup-item')].map((x) => ({
      id: x.dataset.backupId,
      tag: ((x.querySelector('.eng-backup-tag') || {}).textContent || '').trim(),
      text: (x.textContent || '').replace(/\\s+/g, ' ').trim()
    })),
    appStatus: txt('appUpdateStatus'),
    appTip: txt('appUpdateTip'),
    appOpenShown: !!g('btnAppUpdateOpen') && !g('btnAppUpdateOpen').hidden,
    appOpenUrl: (g('btnAppUpdateOpen') && g('btnAppUpdateOpen').dataset.url) || '',
    navDot: !!g('engineNavDot') && !g('engineNavDot').hidden,
    lastCheck: txt('engineLastCheck'),
    aboutEngineUpdate: txt('aboutEngineUpdate'),
    aboutLlama: txt('aboutLlama'),
    aboutVersion: txt('aboutVersion'),
    aboutVersion2: txt('aboutVersion2'),
    activeSection: ((document.querySelector('.set-nav-item.is-active') || {}).dataset || {}).set || '',
    sectionShown: !document.querySelector('.set-section[data-set="engine"]').hidden,
    toast: txt('toast')
  };
})()`;

class Harness {
  constructor({ base, userData, engineDir, mockBase, customExe = '', pickZip = '' }) {
    this.base = base;
    this.userData = userData;
    this.engineDir = engineDir;
    this.mockBase = mockBase;
    this.customExe = customExe;
    this.pickZip = pickZip;
    this.modelsDir = path.join(base, 'models');
    this.llamaPort = 0;
    this.cdp = null;
    this.proc = null;
  }
  writeSettings() {
    const settings = {
      port: this.llamaPort,
      modelsDir: this.modelsDir,
      llamaExe: this.customExe || '',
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
    if (this.pickZip) env.LLAMA_PICK_ZIP = this.pickZip;
    else delete env.LLAMA_PICK_ZIP;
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
  async closeWindow() {
    if (this.cdp) {
      try {
        await this.cdp.eval('window.launcher.win.close(), true');
      } catch {}
      this.cdp.close();
      this.cdp = null;
    }
    if (this.proc && this.proc.exitCode === null) {
      await sleep(900);
      try {
        execFileSync('taskkill', ['/pid', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore' });
      } catch {}
      await sleep(400);
    }
  }
  async openEngineTab() {
    await this.cdp.eval(`(() => { if (document.body.dataset.drawer !== 'open') document.getElementById('btnSettings').click(); return true; })()`);
    await this.cdp.waitFor(`document.body.dataset.drawer === 'open'`, { timeout: 8000, label: '设置抽屉打开' });
    await this.cdp.eval(`document.querySelector('.set-nav-item[data-set="engine"]').click(), true`);
    await this.cdp.waitFor(`document.querySelector('.set-nav-item.is-active') && document.querySelector('.set-nav-item.is-active').dataset.set === 'engine' && !document.querySelector('.set-section[data-set="engine"]').hidden`, { timeout: 6000, label: '引擎更新分区显示' });
    await this.cdp.waitFor(`((document.getElementById('engineCurrentTag') || {}).textContent || '').trim() !== '—'`, { timeout: 10000, label: '当前引擎信息加载' });
    await sleep(250);
  }
  async click(sel) {
    const r = await this.cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return 'MISSING'; if (el.disabled) return 'DISABLED'; el.click(); return 'OK'; })()`);
    assert(r === 'OK', `点击失败 ${sel}: ${r}`);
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
  async pressEsc() {
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await sleep(220);
  }
  async snap() {
    return await this.cdp.eval(SNAP_JS);
  }
  async shot(name) {
    return await this.cdp.shot(path.join(SHOTS, name));
  }
}

async function startMock(fixtures) {
  const state = {
    mode: 'normal',
    appMode: 'normal',
    requests: []
  };
  let baseUrl = '';
  const good = fixtures.goodZipBuf;
  const slow = fixtures.slowBuf;
  const corrupt = fixtures.corruptBuf;
  const goodDigest = sha256(good);
  const slowDigest = sha256(slow);

  function releaseJson() {
    return [
      {
        tag_name: 'v1.2.0',
        name: 'v1.2.0',
        prerelease: false,
        draft: false,
        published_at: '2026-12-20T08:00:00Z',
        html_url: 'https://github.com/ggml-org/llama.cpp/releases/tag/v1.2.0',
        body: 'stable release without windows vulkan asset',
        assets: [{ name: 'llama-v1.2.0-bin-ubuntu-x64.zip', size: 123, digest: '', browser_download_url: `${baseUrl}/dl/none.zip` }]
      },
      {
        tag_name: 'b13718',
        name: 'b13718',
        prerelease: true,
        draft: false,
        published_at: '2026-12-25T10:00:00Z',
        html_url: 'https://github.com/ggml-org/llama.cpp/releases/tag/b13718',
        body: "## What's Changed\n- mock build 13718: faster Vulkan\n- **fix** something\n<!-- internal comment -->",
        assets: [
          {
            name: 'llama-b13718-bin-win-vulkan-x64.zip',
            size: state.mode === 'slow' ? slow.length : state.mode === 'corrupt' ? corrupt.length : good.length,
            digest: `sha256:${state.mode === 'slow' ? slowDigest : goodDigest}`,
            browser_download_url: `${baseUrl}${state.mode === 'slow' ? '/dl/slow.zip' : state.mode === 'corrupt' ? '/dl/corrupt.zip' : '/dl/good.zip'}`
          },
          { name: 'llama-b13718-bin-win-cpu-x64.zip', size: 100, digest: '', browser_download_url: `${baseUrl}/dl/cpu.zip` }
        ]
      }
    ];
  }

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, baseUrl || 'http://127.0.0.1');
    state.requests.push(`${req.method} ${u.pathname}`);
    if (u.pathname === '/repos/ggml-org/llama.cpp/releases') {
      if (state.mode === 'rate') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(releaseJson()));
      return;
    }
    if (u.pathname === '/repos/liaiden2020/llama-cpp-client/releases/latest') {
      if (state.appMode === 'missing') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Not Found' }));
        return;
      }
      const ver = state.appMode === 'same' ? APP_VERSION : '9.9.9';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          tag_name: `v${ver}`,
          html_url: `https://github.com/liaiden2020/llama-cpp-client/releases/tag/v${ver}`,
          published_at: '2026-12-25T12:00:00Z',
          body: '## 更新内容\n- mock 客户端更新说明',
          assets: [{ name: `LlamaLauncher-Setup-${ver}.exe`, size: 123456, browser_download_url: `https://example.com/LlamaLauncher-Setup-${ver}.exe` }]
        })
      );
      return;
    }
    if (u.pathname === '/dl/good.zip' || u.pathname === '/dl/corrupt.zip') {
      const buf = u.pathname === '/dl/good.zip' ? good : corrupt;
      const range = req.headers.range || '';
      const m = /^bytes=(\d+)-/.exec(range);
      if (m) {
        const start = Number(m[1]);
        if (start >= buf.length) {
          res.writeHead(416, { 'Content-Range': `bytes */${buf.length}` });
          res.end();
          return;
        }
        res.writeHead(206, {
          'Content-Type': 'application/zip',
          'Content-Length': buf.length - start,
          'Content-Range': `bytes ${start}-${buf.length - 1}/${buf.length}`,
          'Accept-Ranges': 'bytes'
        });
        res.end(buf.slice(start));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': buf.length, 'Accept-Ranges': 'bytes' });
      res.end(buf);
      return;
    }
    if (u.pathname === '/dl/slow.zip') {
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': slow.length });
      let off = 0;
      const step = 64 * 1024;
      const timer = setInterval(() => {
        if (res.destroyed) {
          clearInterval(timer);
          return;
        }
        const end = Math.min(slow.length, off + step);
        res.write(slow.slice(off, end));
        off = end;
        if (off >= slow.length) {
          clearInterval(timer);
          res.end();
        }
      }, 45);
      req.on('close', () => clearInterval(timer));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  return { server, state, baseUrl, goodDigest, slowDigest };
}

function startMockLlama(port, state) {
  const sendSse = (res, chunk) => {
    if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  };
  const json = (res, code, obj) => {
    if (!res.writableEnded && !res.destroyed) {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify(obj));
    }
  };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
      res.end();
      return;
    }
    if (req.method === 'GET' && u.pathname === '/health') return json(res, 200, { status: 'ok' });
    if (req.method === 'GET' && (u.pathname === '/v1/models' || u.pathname === '/models')) {
      return json(res, 200, {
        object: 'list',
        data: [
          {
            id: 'mock-alpha',
            object: 'model',
            owned_by: 'llama.cpp',
            status: { value: 'loaded', args: ['--port', String(port), '--host', '127.0.0.1'] }
          }
        ]
      });
    }
    if (req.method === 'GET' && u.pathname === '/props') {
      return json(res, 200, { default_generation_settings: { n_ctx: 8192 }, total_slots: 1, chat_template: '', modalities: { vision: false } });
    }
    if (req.method === 'POST' && (u.pathname === '/models/load' || u.pathname === '/models/unload')) {
      req.resume();
      return json(res, 200, { success: true });
    }
    if (req.method === 'POST' && u.pathname === '/v1/chat/completions') {
      let raw = '';
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', () => {
        if (req.headers['x-launcher-warmup'] === '1') {
          return json(res, 200, { choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }] });
        }
        state.chatRequests.push(raw);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'Access-Control-Allow-Origin': '*'
        });
        let closed = false;
        res.on('close', () => {
          closed = true;
        });
        const send = (content) => sendSse(res, { id: 'mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content }, finish_reason: null }] });
        send('慢速开始。');
        let i = 0;
        const timer = setInterval(() => {
          if (closed) {
            clearInterval(timer);
            return;
          }
          i += 1;
          if (i >= 45) {
            clearInterval(timer);
            sendSse(res, { id: 'mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
            if (!res.writableEnded) {
              res.write('data: [DONE]\n\n');
              res.end();
            }
            return;
          }
          send(`慢速块${i}。`);
        }, 320);
      });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `mock llama: unknown route ${req.method} ${u.pathname}` } }));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function main() {
  fs.rmSync(SHOTS, { recursive: true, force: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  const results = [];
  async function check(name, fn) {
    const t0 = Date.now();
    try {
      const detail = await fn();
      results.push({ name, status: 'passed', durationMs: Date.now() - t0, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
      console.log(`  ok  ${name}${detail ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`);
    } catch (e) {
      results.push({ name, status: 'failed', durationMs: Date.now() - t0, detail: e.message || String(e) });
      console.error(`  FAIL ${name}\n       ${e.message || e}`);
    }
  }

  // ---------- fixtures ----------
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v37-e2e-'));
  const fixtures = path.join(base, 'fixtures');
  fs.mkdirSync(fixtures, { recursive: true });
  console.log('[e2e] compile fake engine + build zips…');
  const newSrc = path.join(fixtures, 'new-engine-src');
  compileFakeEngine(newSrc, 13718);
  const oldEngineDir = path.join(fixtures, 'old-engine-b13605');
  compileFakeEngine(oldEngineDir, 13605);
  const goodZipPath = path.join(fixtures, 'llama-b13718-bin-win-vulkan-x64.zip');
  const goodZipBuf = makeZip(newSrc, goodZipPath);
  const badSrc = path.join(fixtures, 'bad-src');
  fs.mkdirSync(badSrc, { recursive: true });
  fs.writeFileSync(path.join(badSrc, 'readme.txt'), 'not an engine package\n', 'utf8');
  const badZipPath = path.join(fixtures, 'bad.zip');
  makeZip(badSrc, badZipPath);
  const slowBuf = Buffer.alloc(6 * 1024 * 1024, 0x41);
  const corruptBuf = Buffer.from('PK\u0003\u0004 this is definitely not a valid zip archive payload '.repeat(8), 'utf8');
  console.log(`[e2e] fixtures: good=${goodZipBuf.length}B bad=${fs.statSync(badZipPath).size}B slow=${slowBuf.length}B corrupt=${corruptBuf.length}B`);

  // 隔离引擎目录（v4.8.0 P3 修正：内置 vendor 已升级为 b13800，改为复制编译出的 b13605 假引擎，保持本套件 b13605→b13718 的升级/回滚断言有效）
  const engineDir = path.join(base, 'engine');
  fs.mkdirSync(engineDir, { recursive: true });
  for (const f of ['llama.exe', 'llama-server.exe']) fs.copyFileSync(path.join(oldEngineDir, f), path.join(engineDir, f));
  const oldExeSha = sha256(fs.readFileSync(path.join(engineDir, 'llama.exe')));
  const newExeSha = sha256(fs.readFileSync(path.join(newSrc, 'llama.exe')));

  const mock = await startMock({ goodZipBuf, slowBuf, corruptBuf });
  console.log(`[e2e] mock GitHub: ${mock.baseUrl}`);

  const baseUserData = path.join(base, 'userData-main');
  fs.mkdirSync(baseUserData, { recursive: true });
  const modelsDir = path.join(base, 'models');
  fs.mkdirSync(modelsDir, { recursive: true });

  let h1 = null;
  let h2 = null;
  let h3 = null;
  let llamaMock = null;
  const h1Exceptions = [];
  const h2Exceptions = [];
  const h3Exceptions = [];
  const realSettingsPath = path.join(process.env.APPDATA || '', 'Llama 启动台', 'settings.json');
  let realBefore = null;
  try {
    realBefore = fs.existsSync(realSettingsPath)
      ? { size: fs.statSync(realSettingsPath).size, mtimeMs: Math.round(fs.statSync(realSettingsPath).mtimeMs), sha256: sha256(fs.readFileSync(realSettingsPath)) }
      : { exists: false };
  } catch {}

  try {
    h1 = new Harness({ base, userData: baseUserData, engineDir, mockBase: mock.baseUrl });
    await h1.launch();
    await h1.openEngineTab();

    await check('E1 首次打开引擎更新中心：当前引擎卡显示 b13605/内置/目录/备份 0/5/无红点', async () => {
      const s = await h1.snap();
      assert(s.currentTag === 'b13605', `当前 tag=${s.currentTag}`);
      assert(s.sourceChip === '内置', `来源 chip=${s.sourceChip}`);
      assert(/build 13605/.test(s.meta) && /个文件/.test(s.meta), `meta=${s.meta}`);
      assert(normPath(s.dir) === normPath(engineDir), `dir=${s.dir} 期望 ${engineDir}`);
      assert(s.backupCount === '0 / 5', `backupCount=${s.backupCount}`);
      assert(s.updateCard === false && s.upToDateCard === false, '未检查前不应显示更新/最新卡');
      assert(s.navDot === false, '初始不应显示红点');
      assert(s.lastCheck === '上次检查：尚未检查', `lastCheck=${s.lastCheck}`);
      await h1.shot('01-engine-idle.png');
      return `tag=${s.currentTag} source=${s.sourceChip} meta=${s.meta.split('·').slice(0, 2).join('·').trim()}`;
    });

    await check('E2 点击检查更新（Mock 最新 b13718）：发现新版本卡/落后 113/更新说明清洗/红点', async () => {
      mock.state.mode = 'normal';
      await h1.click('#btnEngineCheck');
      await h1.cdp.waitFor(`(() => { const c = document.getElementById('engineUpdateCard'); return !!c && !c.hidden && (document.getElementById('engineLatestTag').textContent || '').trim() === 'b13718' && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 15000, label: '发现新版本卡出现' });
      const s = await h1.snap();
      assert(s.updateCard === true && s.upToDateCard === false, '应显示更新卡且不显示已是最新卡');
      assert(s.behind === '落后 113 个构建', `behind=${s.behind}`);
      assert(s.notesShown === true && /mock build 13718: faster Vulkan/.test(s.notes), `notes=${s.notes}`);
      assert(!/#/.test(s.notes) && !/<!--/.test(s.notes), `更新说明未清洗: ${s.notes}`);
      assert(/SHA256/.test(s.latestMeta) && /(KB|MB|B)/.test(s.latestMeta), `latestMeta=${s.latestMeta}`);
      assert(s.upgradeDisabled === false, '服务停止且未生成时升级按钮应可用');
      assert(s.upgradeText === '一键升级到 b13718', `upgradeText=${s.upgradeText}`);
      assert(s.navDot === true, '发现新版本后导航应显示红点');
      await h1.shot('02-engine-update-found.png');
      return `behind=${s.behind} notes=${s.notes.slice(0, 36)}… dot=${s.navDot}`;
    });

    await check('E4 慢速下载→点击取消：进度与取消按钮可见、结果「已取消下载」、保留 .part、引擎未变', async () => {
      mock.state.mode = 'slow';
      await h1.click('#btnEngineCheck');
      await h1.cdp.waitFor(`(() => { const m = document.getElementById('engineLatestMeta').textContent || ''; return m.includes(${JSON.stringify(mock.slowDigest.slice(0, 12))}) && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 15000, label: '慢速资产检查完成' });
      await h1.click('#btnEngineUpgrade');
      await h1.cdp.waitFor(`(() => { const w = document.getElementById('engineProgressWrap'); return w && !w.hidden && (document.getElementById('engineProgressLabel').textContent || '').includes('下载引擎包') && !document.getElementById('btnEngineCancel').hidden && !document.getElementById('btnEngineCancel').disabled; })()`, { timeout: 15000, label: '进入下载并可取消' });
      await sleep(500);
      const mid = await h1.snap();
      assert(mid.cancelShown === true && mid.cancelDisabled === false, `下载阶段取消按钮不可用: ${JSON.stringify({ shown: mid.cancelShown, disabled: mid.cancelDisabled, label: mid.progressLabel })}`);
      assert(mid.upgradeDisabled === true && mid.checkDisabled === true, '升级中检查/升级按钮应禁用');
      await h1.shot('03-engine-downloading.png');
      await h1.click('#btnEngineCancel');
      await h1.cdp.waitFor(`(() => { const r = document.getElementById('engineResult'); return !!r && !r.hidden && (r.textContent || '').includes('已取消下载') && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 15000, label: '取消下载结果' });
      const s = await h1.snap();
      assert(s.currentTag === 'b13605', `取消后当前 tag=${s.currentTag}`);
      assert(s.backupCount === '0 / 5', `取消后不应有备份: ${s.backupCount}`);
      assert(s.cancelShown === false, '取消完成后取消按钮应隐藏');
      assert(s.updateCard === true && s.upgradeDisabled === false, '取消后可重新升级');
      const cacheDir = path.join(baseUserData, 'engine-cache');
      const parts = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).filter((n) => n.endsWith('.part')) : [];
      const partSize = parts.length ? fs.statSync(path.join(cacheDir, parts[0])).size : 0;
      assert(parts.length === 1 && partSize > 0, `应保留 .part 续传文件，parts=${JSON.stringify(parts)} size=${partSize}`);
      await h1.shot('04-engine-cancelled.png');
      return `下载中=${mid.progressPct} ${mid.progressLabel}；取消结果="${s.result}"；保留 ${parts[0]} (${partSize}B)`;
    });

    await check('E5 SHA256 不匹配：拒绝安装、丢弃损坏文件、结果横幅 is-bad、引擎/备份/版本未变', async () => {
      mock.state.mode = 'corrupt';
      await h1.click('#btnEngineCheck');
      await h1.cdp.waitFor(`(() => { return !document.getElementById('btnEngineCheck').disabled && document.getElementById('engineCheckHint').textContent.trim() === ''; })()`, { timeout: 15000, label: '检查完成（corrupt）' });
      await h1.click('#btnEngineUpgrade');
      await h1.cdp.waitFor(`(() => { const r = document.getElementById('engineResult'); return !!r && !r.hidden && (r.textContent || '').includes('SHA256 校验失败') && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 20000, label: 'SHA256 失败横幅' });
      const s = await h1.snap();
      assert(/is-bad/.test(s.resultClass), `resultClass=${s.resultClass}`);
      assert(s.currentTag === 'b13605', `当前 tag=${s.currentTag}`);
      assert(s.backupCount === '0 / 5' && s.backups.length === 0, `不应产生备份: ${s.backupCount}`);
      assert(s.updateCard === true, '仍应显示可更新');
      const cacheDir = path.join(baseUserData, 'engine-cache');
      const left = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).filter((n) => /\.(part|zip)$/i.test(n)) : [];
      assert(left.length === 0, `损坏下载应被丢弃，残余=${JSON.stringify(left)}`);
      const curSha = sha256(fs.readFileSync(path.join(engineDir, 'llama.exe')));
      assert(curSha === oldExeSha, `引擎文件应保持原样 sha=${curSha.slice(0, 12)} 期望 ${oldExeSha.slice(0, 12)}`);
      await h1.shot('05-engine-digest-failed.png');
      return `result="${s.result}"；badge=${s.resultClass}；缓存残留=${left.length}`;
    });

    let backupId = '';
    await check('E6 一键升级成功（Mock b13718）：is-ok 横幅、当前 b13718、备份 1/5、已是最新、红点消失、关于行同步', async () => {
      mock.state.mode = 'normal';
      await h1.click('#btnEngineCheck');
      await h1.cdp.waitFor(`(() => { const m = document.getElementById('engineLatestMeta').textContent || ''; return m.includes(${JSON.stringify(mock.goodDigest.slice(0, 12))}) && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 15000, label: '检查完成（normal）' });
      await h1.click('#btnEngineUpgrade');
      await h1.cdp.waitFor(`(() => { const r = document.getElementById('engineResult'); return !!r && !r.hidden && r.className.includes('is-ok') && (r.textContent || '').includes('引擎已更新到 b13718') && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 30000, label: '升级成功横幅' });
      await h1.cdp.waitFor(`(() => (document.getElementById('engineCurrentTag').textContent || '').trim() === 'b13718')()`, { timeout: 8000, label: '当前引擎卡刷新为 b13718' });
      const s = await h1.snap();
      assert(s.updateCard === false && s.upToDateCard === true, `升级后卡片状态异常 update=${s.updateCard} uptodate=${s.upToDateCard}`);
      assert(/b13718/.test(s.upToDateTitle), `upToDateTitle=${s.upToDateTitle}`);
      assert(s.backupCount === '1 / 5' && s.backups.length === 1 && s.backups[0].tag === 'b13605', `backups=${JSON.stringify(s.backups)}`);
      assert(s.navDot === false, '升级到最新后红点应消失');
      assert(/b13718/.test(s.aboutLlama), `aboutLlama=${s.aboutLlama}`);
      assert(s.aboutEngineUpdate === '已是最新（b13718）', `aboutEngineUpdate=${s.aboutEngineUpdate}`);
      assert(s.result.includes('引擎已更新到 b13718'), `result=${s.result}`);
      assert(s.resultClass.includes('is-ok'), `resultClass=${s.resultClass}`);
      backupId = s.backups[0].id;
      assert(sha256(fs.readFileSync(path.join(engineDir, 'llama.exe'))) === newExeSha, '引擎目录应替换为 Mock 假引擎');
      assert(fs.existsSync(path.join(engineDir, 'llama-server.exe')), '新引擎应包含 llama-server.exe');
      const backupDir = path.join(baseUserData, 'engine-backups', backupId);
      assert(fs.existsSync(path.join(backupDir, 'llama.exe')) && sha256(fs.readFileSync(path.join(backupDir, 'llama.exe'))) === oldExeSha, `备份目录应保存旧引擎: ${backupDir}`);
      await h1.shot('06-engine-upgraded.png');
      return `tag=${s.currentTag} backup=${backupId} result="${s.result}" about="${s.aboutEngineUpdate}"`;
    });

    await check('E7 备份列表两步确认回滚：确认后回到 b13605、备份消耗为 0、发现更新与红点恢复', async () => {
      assert(backupId, '缺少升级产生的备份');
      const rbSel = `#engineBackupList [data-eng-rb="${backupId}"]`;
      await h1.click(rbSel);
      await h1.cdp.waitFor(`!!document.querySelector('#engineBackupList [data-eng-rb-confirm="${backupId}"]')`, { timeout: 4000, label: '两步确认按钮出现' });
      const pending = await h1.snap();
      assert(pending.backups.length === 1 && pending.backups[0].text.includes('确认回滚') && pending.backups[0].text.includes('取消'), `确认态异常: ${JSON.stringify(pending.backups)}`);
      await h1.shot('07-engine-rollback-confirm.png');
      await h1.click(`#engineBackupList [data-eng-rb-confirm="${backupId}"]`);
      await h1.cdp.waitFor(`(() => { const r = document.getElementById('engineResult'); return !!r && !r.hidden && r.className.includes('is-ok') && (r.textContent || '').includes('已回滚到 b13605') && (document.getElementById('engineCurrentTag').textContent || '').trim() === 'b13605' && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 25000, label: '回滚成功' });
      const s = await h1.snap();
      assert(s.backupCount === '0 / 5' && s.backups.length === 0, `回滚后备份应消耗: ${s.backupCount}`);
      assert(s.updateCard === true && s.latestTag === 'b13718' && s.behind === '落后 113 个构建', `回滚后应显示可更新: ${JSON.stringify({ u: s.updateCard, l: s.latestTag, b: s.behind })}`);
      assert(s.navDot === true, '回滚后红点应重新出现');
      assert(/b13605/.test(s.aboutLlama), `aboutLlama=${s.aboutLlama}`);
      assert(sha256(fs.readFileSync(path.join(engineDir, 'llama.exe'))) === oldExeSha, '引擎目录应恢复 b13605');
      assert(!fs.existsSync(path.join(baseUserData, 'engine-backups', backupId)), '回滚后备份目录应移除');
      await h1.shot('08-engine-rolledback.png');
      return `tag=${s.currentTag} backups=${s.backupCount} result="${s.result}"`;
    });

    // E8：通过 UI「选择 zip 文件…」走完整导入流程（LLAMA_PICK_ZIP 注入坏包路径）
    h1Exceptions.push(...(h1.cdp ? h1.cdp.exceptions : []));
    await h1.closeWindow();
    h1 = null;
    h1 = new Harness({ base, userData: baseUserData, engineDir, mockBase: mock.baseUrl, pickZip: badZipPath });
    await h1.launch();
    await h1.openEngineTab();

    await check('E8 手动导入坏包（UI 选择 zip）：拒绝且不产生备份/不改引擎', async () => {
      const s0 = await h1.snap();
      assert(s0.currentTag === 'b13605' && s0.backupCount === '0 / 5', `重启后前置状态异常: tag=${s0.currentTag} backups=${s0.backupCount}`);
      await h1.click('#btnEngineImportZip');
      await h1.cdp.waitFor(`(() => { const r = document.getElementById('engineResult'); return !!r && !r.hidden && r.className.includes('is-bad') && !document.getElementById('btnEngineImportZip').disabled; })()`, { timeout: 20000, label: '坏包导入被拒绝' });
      const s = await h1.snap();
      assert(/不是 llama\.cpp 引擎包|未找到 .*llama\.exe/.test(s.result), `错误文案=${s.result}`);
      assert(s.currentTag === 'b13605' && s.backupCount === '0 / 5', `引擎/备份不应变化: tag=${s.currentTag} backup=${s.backupCount}`);
      assert(s.importName === 'bad.zip', `importName=${s.importName}`);
      assert(s.updateCard === true, '坏包导入后仍应显示可更新');
      await h1.shot('09-engine-import-bad.png');
      return `拒绝文案="${s.result}" importName=${s.importName}`;
    });

    h1Exceptions.push(...(h1.cdp ? h1.cdp.exceptions : []));
    await h1.closeWindow();
    h1 = null;
    h1 = new Harness({ base, userData: baseUserData, engineDir, mockBase: mock.baseUrl, pickZip: goodZipPath });
    await h1.launch();
    await h1.openEngineTab();

    await check('E9 手动导入好包（UI 选择 zip→Mock b13718）：升级成功、备份 1/5、已是最新、红点消失', async () => {
      await h1.click('#btnEngineImportZip');
      await h1.cdp.waitFor(`(() => { const r = document.getElementById('engineResult'); return !!r && !r.hidden && !document.getElementById('btnEngineImportZip').disabled && (r.className.includes('is-ok') || r.className.includes('is-bad')); })()`, { timeout: 60000, label: '好包导入结束横幅（成功/失败）' });
      const sEarly = await h1.snap();
      assert(sEarly.resultClass.includes('is-ok') && sEarly.result.includes('引擎已更新到 b13718'), `好包导入未成功: class=${sEarly.resultClass} result="${sEarly.result}" progress="${sEarly.progressLabel} ${sEarly.progressDetail}"`);
      await h1.cdp.waitFor(`(() => (document.getElementById('engineCurrentTag').textContent || '').trim() === 'b13718')()`, { timeout: 8000, label: '导入后引擎卡刷新' });
      const s = await h1.snap();
      assert(s.currentTag === 'b13718', `tag=${s.currentTag}`);
      assert(s.updateCard === false && s.upToDateCard === true, '导入后应显示已是最新');
      assert(s.backupCount === '1 / 5' && s.backups.length === 1 && s.backups[0].tag === 'b13605', `backups=${JSON.stringify(s.backups)}`);
      assert(s.navDot === false, '导入到最新后红点应消失');
      assert(s.importName === 'llama-b13718-bin-win-vulkan-x64.zip', `importName=${s.importName}`);
      assert(/is-ok/.test(s.resultClass) && s.result.includes('引擎已更新到 b13718'), `result=${s.result} class=${s.resultClass}`);
      await h1.shot('10-engine-imported.png');
      return `tag=${s.currentTag} backup=${s.backups[0].id} importName=${s.importName}`;
    });

    await check('E10 客户端更新：发现新版本 v9.9.9→红点/发布页；同版本→已是最新、红点消失', async () => {
      mock.state.appMode = 'normal';
      await h1.click('#btnAppUpdateCheck');
      await h1.cdp.waitFor(`(() => { const st = document.getElementById('appUpdateStatus').textContent || ''; return st.includes('发现新版本 v9.9.9') && !document.getElementById('btnAppUpdateCheck').disabled; })()`, { timeout: 12000, label: '客户端发现新版本' });
      const s1 = await h1.snap();
      assert(s1.appOpenShown === true && /github\.com\/liaiden2020\/llama-cpp-client\/releases/.test(s1.appOpenUrl), `open url=${s1.appOpenUrl}`);
      assert(s1.navDot === true, '客户端有新版本时导航应显示红点');
      assert(s1.aboutEngineUpdate === '已是最新（b13718）', `关于行不应被客户端更新干扰: ${s1.aboutEngineUpdate}`);
      await h1.shot('11-app-update-found.png');
      mock.state.appMode = 'same';
      await h1.click('#btnAppUpdateCheck');
      await h1.cdp.waitFor(`(() => { const st = document.getElementById('appUpdateStatus').textContent || ''; return st.includes('已是最新（v${APP_VERSION}）') && !document.getElementById('btnAppUpdateCheck').disabled; })()`, { timeout: 12000, label: '客户端已是最新' });
      const s2 = await h1.snap();
      assert(s2.navDot === false, '客户端与引擎均最新后红点应消失');
      assert(s2.appOpenShown === true && s2.appTip.includes('检查于'), `已是最新时仍可查看发布页: shown=${s2.appOpenShown} tip=${s2.appTip}`);
      return `发现 v9.9.9 红点=on → 同版本"${s2.appStatus}" 红点=off`;
    });

    await check('E11 关于页入口：版本 v3.7.0、引擎行同步、点击「前往引擎更新中心」跳转', async () => {
      await h1.click('.set-nav-item[data-set="about"]');
      await h1.cdp.waitFor(`document.querySelector('.set-nav-item.is-active') && document.querySelector('.set-nav-item.is-active').dataset.set === 'about' && !document.querySelector('.set-section[data-set="about"]').hidden`, { timeout: 5000, label: '关于分区显示' });
      await sleep(250);
      const s = await h1.snap();
      assert(s.aboutVersion === `v${APP_VERSION}` && s.aboutVersion2 === `v${APP_VERSION}`, `版本号不一致: ${s.aboutVersion} / ${s.aboutVersion2}`);
      assert(/b13718/.test(s.aboutLlama), `aboutLlama=${s.aboutLlama}`);
      assert(s.aboutEngineUpdate === '已是最新（b13718）', `aboutEngineUpdate=${s.aboutEngineUpdate}`);
      await h1.shot('12-about.png');
      await h1.click('#btnAboutEngineUpdate');
      await h1.cdp.waitFor(`document.querySelector('.set-nav-item.is-active') && document.querySelector('.set-nav-item.is-active').dataset.set === 'engine' && !document.querySelector('.set-section[data-set="engine"]').hidden`, { timeout: 5000, label: '从关于跳回引擎更新' });
      const s2 = await h1.snap();
      assert(s2.currentTag === 'b13718' && s2.sectionShown === true, `跳转后状态: tag=${s2.currentTag}`);
      return `aboutVersion=${s.aboutVersion} aboutLlama="${s.aboutLlama}" 跳转后 active=${s2.activeSection}`;
    });

    h1Exceptions.push(...(h1.cdp ? h1.cdp.exceptions : []));
    await h1.closeWindow();
    h1 = null;

    await check('E12 重启后持久化：引擎 b13718、备份 1/5、上次检查与客户端已最新保留、无残留结果横幅', async () => {
      h1 = new Harness({ base, userData: baseUserData, engineDir, mockBase: mock.baseUrl });
      await h1.launch();
      await h1.openEngineTab();
      const s = await h1.snap();
      assert(s.currentTag === 'b13718', `重启后 tag=${s.currentTag}`);
      assert(s.backupCount === '1 / 5' && s.backups.length === 1 && s.backups[0].tag === 'b13605', `重启后备份=${JSON.stringify(s.backups)}`);
      assert(s.updateCard === false && s.upToDateCard === true, `重启后卡片: update=${s.updateCard} uptodate=${s.upToDateCard}`);
      assert(/b13718/.test(s.lastCheck), `上次检查未保留: ${s.lastCheck}`);
      assert(s.navDot === false, '重启后无新版本红点应保持隐藏');
      assert(s.appStatus === `已是最新（v${APP_VERSION}）`, `客户端更新状态未保留: ${s.appStatus}`);
      assert(s.resultShown === false, '重启后不应残留上次结果横幅');
      await h1.shot('13-engine-restarted.png');
      return `tag=${s.currentTag} backups=${s.backupCount} lastCheck="${s.lastCheck}" app="${s.appStatus}"`;
    });

    h1Exceptions.push(...(h1.cdp ? h1.cdp.exceptions : []));
    await h1.closeWindow();
    h1 = null;

    // H2：自定义 llama.exe
    const userData2 = path.join(base, 'userData-custom');
    fs.mkdirSync(userData2, { recursive: true });
    h2 = new Harness({ base, userData: userData2, engineDir, mockBase: mock.baseUrl, customExe: path.join(oldEngineDir, 'llama.exe') });
    await h2.launch();
    await h2.openEngineTab();

    await check('E13 自定义引擎：显示「自定义」提示，升级/导入禁用；检查后仍禁用', async () => {
      const s0 = await h2.snap();
      assert(s0.sourceChip === '自定义', `sourceChip=${s0.sourceChip}`);
      assert(s0.customTipShown === true && /自定义 llama\.exe/.test(s0.customTip), `customTip=${s0.customTip}`);
      assert(s0.upgradeDisabled === true && s0.importDisabled === true, '自定义引擎应禁用升级与导入');
      assert(/自定义 llama\.exe/.test(s0.upgradeTip), `tip=${s0.upgradeTip}`);
      mock.state.mode = 'normal';
      await h2.click('#btnEngineCheck');
      await h2.cdp.waitFor(`(() => { const c = document.getElementById('engineUpdateCard'); return !!c && !c.hidden && (document.getElementById('engineLatestTag').textContent || '').trim() === 'b13718' && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 15000, label: '自定义引擎仍可检查更新' });
      const s = await h2.snap();
      assert(s.upgradeDisabled === true && s.importDisabled === true, '发现更新后自定义引擎仍应禁用升级/导入');
      assert(/自定义 llama\.exe/.test(s.upgradeTip), `tip=${s.upgradeTip}`);
      assert(s.navDot === true, '有可用新版本时应显示红点');
      await h2.shot('14-engine-custom-blocked.png');
      return `source=${s.sourceChip} tip="${s.upgradeTip}" updateCard=${s.updateCard}`;
    });

    h2Exceptions.push(...(h2.cdp ? h2.cdp.exceptions : []));
    await h2.closeWindow();
    h2 = null;

    // H3：外部 Mock llama 服务运行中 → 生成回复期间禁止升级/导入
    const userData3 = path.join(base, 'userData-external');
    fs.mkdirSync(userData3, { recursive: true });
    h3 = new Harness({ base, userData: userData3, engineDir: oldEngineDir, mockBase: mock.baseUrl });
    await h3.launch();
    const llamaState = { chatRequests: [] };
    llamaMock = await startMockLlama(h3.llamaPort, llamaState);
    await h3.cdp.eval('window.launcher.start()');
    await h3.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '接管 Mock 外部服务 running' });
    await sleep(800);
    await h3.openEngineTab();

    await check('E14 外部服务运行中/生成回复中：升级与导入禁用，生成中提示优先', async () => {
      mock.state.mode = 'normal';
      await h3.click('#btnEngineCheck');
      await h3.cdp.waitFor(`(() => { const c = document.getElementById('engineUpdateCard'); return !!c && !c.hidden && (document.getElementById('engineLatestTag').textContent || '').trim() === 'b13718' && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 15000, label: '外部服务下检查更新完成' });
      const s1 = await h3.snap();
      assert(s1.upgradeDisabled === true && s1.importDisabled === true, `外部服务应禁用升级/导入: up=${s1.upgradeDisabled} imp=${s1.importDisabled}`);
      assert(/外部 llama 服务/.test(s1.upgradeTip), `外部服务提示=${s1.upgradeTip}`);
      await h3.shot('15-engine-external-blocked.png');
      await h3.pressEsc();
      await sleep(350);
      await h3.click('#navChat');
      await sleep(300);
      const pickerShown = await h3.cdp.eval(`!document.getElementById('btnModelPicker').hidden`);
      if (pickerShown) {
        await h3.cdp.eval(`(() => { const m = document.getElementById('modelMenu'); if (m && m.hidden) document.getElementById('btnModelPicker').click(); return true; })()`);
        try {
          await h3.cdp.waitFor(`!!document.querySelector('.m-item[data-model="mock-alpha"]')`, { timeout: 6000, label: '模型菜单出现 mock-alpha' });
          await h3.click('.m-item[data-model="mock-alpha"]');
        } catch {}
        await h3.pressEsc();
      }
      await h3.click('#btnNewChat');
      await sleep(300);
      await h3.setInput('#input', '慢速测试：生成中禁止升级引擎');
      await sleep(250);
      await h3.click('#btnSend');
      await h3.cdp.waitFor(`!!document.querySelector('.msg-assistant.is-streaming')`, { timeout: 15000, label: '进入生成中状态' });
      await h3.openEngineTab();
      const s2 = await h3.snap();
      assert(s2.upgradeDisabled === true && s2.importDisabled === true, `生成中应禁用升级/导入: up=${s2.upgradeDisabled} imp=${s2.importDisabled}`);
      assert(/正在生成回复/.test(s2.upgradeTip), `生成中提示=${s2.upgradeTip}`);
      assert(s2.updateCard === true, '生成中更新卡仍应展示');
      await h3.shot('16-engine-generating-blocked.png');
      return `外部服务提示="${s1.upgradeTip}"；生成中提示="${s2.upgradeTip}"`;
    });

    h3Exceptions.push(...(h3.cdp ? h3.cdp.exceptions : []));
    try {
      await h3.pressEsc();
      await sleep(200);
      const btn = await h3.cdp.eval(`(() => { const b = document.getElementById('btnSend'); return b ? { aria: b.getAttribute('aria-label') || '', title: b.title || '' } : null; })()`);
      if (btn && /停止/.test(btn.aria + btn.title)) await h3.click('#btnSend');
    } catch {}
    await h3.closeWindow();
    h3 = null;

    await check('E15 渲染进程无未捕获异常 & 真实用户配置未被读写', async () => {
      assert(h1Exceptions.length === 0, `主会话异常: ${h1Exceptions.slice(0, 3).join(' | ')}`);
      assert(h2Exceptions.length === 0, `自定义会话异常: ${h2Exceptions.slice(0, 3).join(' | ')}`);
      assert(h3Exceptions.length === 0, `外部服务会话异常: ${h3Exceptions.slice(0, 3).join(' | ')}`);
      if (realBefore) {
        let realAfter = { exists: false };
        try {
          realAfter = fs.existsSync(realSettingsPath)
            ? { size: fs.statSync(realSettingsPath).size, mtimeMs: Math.round(fs.statSync(realSettingsPath).mtimeMs), sha256: sha256(fs.readFileSync(realSettingsPath)) }
            : { exists: false };
        } catch {}
        assert(JSON.stringify(realBefore) === JSON.stringify(realAfter), '真实用户 settings.json 被改动');
      }
      return `exceptions=0；真实配置保持不变`;
    });
  } catch (e) {
    console.error('[e2e] 致命错误:', e && e.stack ? e.stack : e);
    results.push({ name: 'FATAL', status: 'failed', detail: e && e.stack ? e.stack : String(e) });
    try {
      if (h1 && h1.cdp) h1Exceptions.push(...h1.cdp.exceptions);
      if (h2 && h2.cdp) h2Exceptions.push(...h2.cdp.exceptions);
    } catch {}
  } finally {
    try {
      if (h1) await h1.closeWindow();
    } catch {}
    try {
      if (h2) await h2.closeWindow();
    } catch {}
    try {
      if (h3) await h3.closeWindow();
    } catch {}
    try {
      if (llamaMock) {
        llamaMock.closeAllConnections && llamaMock.closeAllConnections();
        llamaMock.close();
      }
    } catch {}
    try {
      mock.server.close();
      for (const c of mock.server.connections || []) c.destroy && c.destroy();
    } catch {}
    await sleep(500);
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {}
  }

  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.filter((r) => r.status === 'failed').length;
  const out = {
    suite: 'v3.7-e2e-engine-center',
    appVersion: APP_VERSION,
    platform: process.platform,
    startedAt: new Date().toISOString(),
    passed,
    failed,
    total: results.length,
    mockRequests: mock.state.requests,
    results
  };
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(out, null, 2));
  console.log(`\n[e2e] ${passed}/${results.length} passed, ${failed} failed → ${path.join(OUT, 'results.json')}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('[e2e] fatal:', e && e.stack ? e.stack : e);
  process.exit(1);
});