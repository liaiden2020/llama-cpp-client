'use strict';
/**
 * v3.8 自动回滚真机故障注入（隔离 Electron 应用 + 临时引擎副本 + 本地 Mock GitHub）
 *
 * 通过 Mock GitHub 发布摘要合法、能通过 --version 探测、但无法正常提供服务的坏引擎包，
 * 验证应用内真实升级链路的自动回滚与恢复：
 *  F1 启动 b13605 服务并检查到故障包 b13719（新引擎启动即退出）→ 升级 → 自动回滚到 b13605
 *  F2 故障包 b13720（新引擎不监听端口，健康检查 30s 超时）→ 升级 → 自动回滚到 b13605
 *  每个分支验证：结果横幅 is-warn 且含「已自动回滚到 b13605」、当前引擎/版本恢复 b13605、
 *  坏包标记文件已清除、备份被消耗、旧引擎服务重新启动且 /health 200、日志含回滚记录
 *  F3 退出清理：端口释放、vendor 与真实 settings 未改动、无渲染异常
 *
 * 运行：node scripts/test-real-v38-autorollback-fault.js
 * 产出：qa-results/v3.8/real-autorollback-fault/results.json + shots/*.png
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
const OUT = path.join(REPO, 'qa-results', 'v3.8', 'real-autorollback-fault');
const SHOTS = path.join(OUT, 'shots');
const ELECTRON_BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const VENDOR = path.join(ROOT, 'vendor', 'llama');
const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
const CSC = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const MODELS_DIR = 'D:/AISHEN/Model';
const MODEL_ID = 'Q4_K_M';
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

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    const done = (v) => {
      try {
        s.destroy();
      } catch {}
      resolve(v);
    };
    s.setTimeout(500);
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false));
    s.once('error', () => done(false));
  });
}

async function getHealth(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2500) });
    return { ok: r.status === 200, status: r.status, body: await r.text().catch(() => '') };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

function dirFingerprint(dir) {
  let files = 0;
  let bytes = 0;
  const h = crypto.createHash('sha256');
  for (const name of fs.readdirSync(dir).sort()) {
    const fp = path.join(dir, name);
    const st = fs.statSync(fp);
    if (!st.isFile()) continue;
    files += 1;
    bytes += st.size;
    h.update(name);
    h.update(String(st.size));
  }
  return { files, bytes, listHash: h.digest('hex') };
}

function probeExe(exe) {
  try {
    const out = execFileSync(exe, ['--version'], { windowsHide: true, timeout: 20000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const line = String(out || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => /version:/i.test(l));
    const bm = /build\s*(\d+)/i.exec(out || '');
    return { ok: true, versionLine: line || String(out).trim().slice(0, 120), tag: bm ? `b${bm[1]}` : '' };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

async function loadModel(port, modelId, timeoutMs = 240000) {
  const t0 = Date.now();
  const post = await fetch(`http://127.0.0.1:${port}/models/load`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: modelId }),
    signal: AbortSignal.timeout(15000)
  }).catch((e) => ({ ok: false, error: String(e.message || e) }));
  if (post && post.ok === false) return { ok: false, error: post.error || 'models/load 请求失败', loadMs: Date.now() - t0 };
  let last = '';
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(3000) });
      if (r.ok) {
        const j = await r.json();
        const m = (j.data || []).find((x) => x.id === modelId);
        const st = m && m.status && m.status.value;
        last = st || 'unknown';
        if (st === 'loaded') return { ok: true, loadMs: Date.now() - t0 };
        if (st === 'failed') return { ok: false, error: JSON.stringify(m.status).slice(0, 400), loadMs: Date.now() - t0 };
      }
    } catch {}
    await sleep(1000);
  }
  return { ok: false, error: `模型加载超时（最后状态 ${last}）`, loadMs: Date.now() - t0 };
}

async function runChat(port, modelId, prompt, maxWallMs = 180000) {
  const body = {
    model: modelId,
    messages: [{ role: 'user', content: prompt }],
    stream: true,
    temperature: 0.7,
    top_p: 0.95,
    top_k: 20,
    repeat_penalty: 1.05,
    max_tokens: 256
  };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), maxWallMs);
  const t0 = Date.now();
  let firstChunkMs = null;
  let firstContentMs = null;
  let content = '';
  let reasoning = '';
  let timings = null;
  let finishReason = null;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ac.signal
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      return { ok: false, status: res.status, error: txt.slice(0, 400), wallMs: Date.now() - t0 };
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder('utf-8');
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (firstChunkMs == null) firstChunkMs = Date.now() - t0;
      buf += dec.decode(value, { stream: true });
      const parts = buf.split(/\r?\n\r?\n/);
      buf = parts.pop() || '';
      for (const part of parts) {
        for (const line of part.split(/\r?\n/)) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          try {
            const j = JSON.parse(data);
            const choice = (j.choices && j.choices[0]) || {};
            const delta = choice.delta || {};
            if (choice.finish_reason) finishReason = choice.finish_reason;
            if (delta.reasoning_content) reasoning += delta.reasoning_content;
            if (delta.content) {
              if (firstContentMs == null) firstContentMs = Date.now() - t0;
              content += delta.content;
            }
            if (j.timings) timings = j.timings;
          } catch {}
        }
      }
    }
  } catch (e) {
    return { ok: false, error: `对话请求失败: ${e.message || e}`, content, reasoning, wallMs: Date.now() - t0 };
  } finally {
    clearTimeout(timer);
  }
  return {
    ok: true,
    wallMs: Date.now() - t0,
    firstChunkMs,
    firstContentMs,
    finishReason,
    content: content.trim(),
    reasoningChars: reasoning.length,
    timings: timings
      ? {
          prompt_n: timings.prompt_n,
          prompt_per_second: timings.prompt_per_second && Math.round(timings.prompt_per_second * 10) / 10,
          predicted_n: timings.predicted_n,
          predicted_per_second: timings.predicted_per_second && Math.round(timings.predicted_per_second * 10) / 10
        }
      : null
  };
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
      throw new Error(`页面执行异常: ${(d.exception && d.exception.description) || d.text}\n表达式: ${expression.slice(0, 220)}`);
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
    await sleep(300);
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

const SNAP_JS = `(() => {
  const g = (id) => document.getElementById(id);
  const txt = (id) => ((g(id) && g(id).textContent) || '').trim();
  return {
    service: document.body.dataset.service || '',
    currentTag: txt('engineCurrentTag'),
    sourceChip: txt('engineSourceChip'),
    meta: txt('engineCurrentMeta'),
    dir: txt('engineDir'),
    latestTag: txt('engineLatestTag'),
    updateCard: !!g('engineUpdateCard') && !g('engineUpdateCard').hidden,
    upToDateCard: !!g('engineUpToDateCard') && !g('engineUpToDateCard').hidden,
    upToDateTitle: txt('engineUpToDateTitle'),
    behind: txt('engineBehindChip'),
    latestMeta: txt('engineLatestMeta'),
    notes: txt('engineNotes'),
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
    cancelShown: !!g('btnEngineCancel') && !g('btnEngineCancel').hidden,
    checkDisabled: !!(g('btnEngineCheck') && g('btnEngineCheck').disabled),
    checkHint: txt('engineCheckHint'),
    checkHintTitle: (g('engineCheckHint') && g('engineCheckHint').title) || '',
    backupCount: txt('engineBackupCount'),
    backups: [...document.querySelectorAll('#engineBackupList .eng-backup-item')].map((x) => ({ id: x.dataset.backupId, tag: ((x.querySelector('.eng-backup-tag') || {}).textContent || '').trim() })),
    aboutEngineUpdate: txt('aboutEngineUpdate'),
    aboutLlama: txt('aboutLlama'),
    netSummary: txt('engineNetSummary'),
    toast: txt('toast')
  };
})()`;

class Harness {
  constructor({ base, engineDir, mockBase }) {
    this.base = base;
    this.userData = path.join(base, 'userData');
    this.modelsDir = path.join(base, 'models');
    this.engineDir = engineDir;
    this.mockBase = mockBase || '';
    this.llamaPort = 0;
    this.cdp = null;
    this.proc = null;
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
      maxTokens: 512,
      ctxSize: 16384,
      parallelSlots: 1,
      flashAttn: 'on',
      kvCacheType: 'f16',
      threads: -1,
      thinkingLevel: 'off',
      systemPrompt: '',
      hfRoute: 'custom',
      hfCustomMirror: 'http://127.0.0.1:9',
      hfProxy: '',
      netProxy: '',
      engineDownloadSource: 'official',
      engineCustomSource: '',
      hfToken: ''
    };
    fs.writeFileSync(path.join(this.userData, 'settings.json'), JSON.stringify(settings, null, 2));
  }
  async launch() {
    fs.mkdirSync(this.userData, { recursive: true });
    fs.mkdirSync(this.modelsDir, { recursive: true });
    this.llamaPort = await getFreePort();
    this.writeSettings();
    const portFile = path.join(this.userData, 'DevToolsActivePort');
    try {
      if (fs.existsSync(portFile)) fs.unlinkSync(portFile);
    } catch {}
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    env.LLAMA_LAUNCHER_ENGINE_DIR = this.engineDir;
    if (this.mockBase) env.LLAMA_LAUNCHER_GH_API = this.mockBase;
    else delete env.LLAMA_LAUNCHER_GH_API;
    delete env.LLAMA_PICK_ZIP;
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
    // 关掉可能已存在的真实服务自动连接：本测试端口为随机空闲端口，不会连接 9931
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
      await sleep(1200);
      try {
        execFileSync('taskkill', ['/pid', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore' });
      } catch {}
      await sleep(500);
    }
  }
  async openEngineTab() {
    await this.cdp.eval(`(() => { if (document.body.dataset.drawer !== 'open') document.getElementById('btnSettings').click(); return true; })()`);
    await this.cdp.waitFor(`document.body.dataset.drawer === 'open'`, { timeout: 8000, label: '设置抽屉打开' });
    await this.cdp.eval(`document.querySelector('.set-nav-item[data-set="engine"]').click(), true`);
    await this.cdp.waitFor(`document.querySelector('.set-nav-item.is-active') && document.querySelector('.set-nav-item.is-active').dataset.set === 'engine' && !document.querySelector('.set-section[data-set="engine"]').hidden`, { timeout: 6000, label: '引擎更新分区显示' });
    await this.cdp.waitFor(`((document.getElementById('engineCurrentTag') || {}).textContent || '').trim() !== '—'`, { timeout: 12000, label: '当前引擎信息加载' });
    await sleep(300);
  }
  async click(sel) {
    const r = await this.cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return 'MISSING'; if (el.disabled) return 'DISABLED'; el.click(); return 'OK'; })()`);
    assert(r === 'OK', `点击失败 ${sel}: ${r}`);
  }
  async snap() {
    return await this.cdp.eval(SNAP_JS);
  }
  async shot(name) {
    return await this.cdp.shot(path.join(SHOTS, name));
  }
}

function compileBadEngine(srcDir, buildNo, mode) {
  fs.mkdirSync(srcDir, { recursive: true });
  const cs = path.join(srcDir, 'BadLlama.cs');
  const body =
    mode === 'hang'
      ? 'System.Threading.Thread.Sleep(600000); return 0;'
      : 'Console.Error.WriteLine("fake bad engine: startup failure"); return 1;';
  fs.writeFileSync(
    cs,
    `using System;
class BadLlama {
  static int Main(string[] args) {
    string a = string.Join(" ", args);
    if (a.Contains("--version")) {
      Console.WriteLine("version: 1.2.0-dev (build ${buildNo}, commit badc0de)");
      return 0;
    }
    ${body}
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

async function startMock(fixtures) {
  const state = { mode: 'startup', apiHits: 0, dlHits: { startup: 0, hang: 0 }, requests: [] };
  let baseUrl = '';
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, baseUrl || 'http://127.0.0.1');
    state.requests.push(u.pathname);
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    const serveBuf = (buf) => {
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': buf.length });
      res.end(buf);
    };
    if (u.pathname === '/repos/ggml-org/llama.cpp/releases') {
      state.apiHits += 1;
      const isHang = state.mode === 'hang';
      const buf = isHang ? fixtures.hang : fixtures.startup;
      const tag = isHang ? 'b13720' : 'b13719';
      return sendJson(200, [
        {
          tag_name: tag,
          prerelease: true,
          published_at: '2026-12-26T08:00:00Z',
          html_url: `https://github.com/ggml-org/llama.cpp/releases/tag/${tag}`,
          body: `## Fault injection\n- ${isHang ? 'health timeout' : 'startup crash'} mock engine`,
          assets: [
            {
              name: `llama-${tag}-bin-win-vulkan-x64.zip`,
              size: buf.length,
              digest: `sha256:${sha256(buf)}`,
              browser_download_url: `${baseUrl}/dl/${isHang ? 'hang' : 'startup'}.zip`
            }
          ]
        }
      ]);
    }
    if (u.pathname === '/repos/liaiden2020/llama-cpp-client/releases/latest') return sendJson(404, { message: 'Not Found' });
    if (u.pathname === '/dl/startup.zip') {
      state.dlHits.startup += 1;
      return serveBuf(fixtures.startup);
    }
    if (u.pathname === '/dl/hang.zip') {
      state.dlHits.hang += 1;
      return serveBuf(fixtures.hang);
    }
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

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v38-fault-'));
  const engineDir = path.join(base, 'engine');
  fs.cpSync(VENDOR, engineDir, { recursive: true });
  const vendorBefore = dirFingerprint(VENDOR);
  const realSettingsPath = path.join(process.env.APPDATA || '', 'Llama 启动台', 'settings.json');
  let realBefore = { exists: false };
  try {
    realBefore = fs.existsSync(realSettingsPath)
      ? { size: fs.statSync(realSettingsPath).size, mtimeMs: Math.round(fs.statSync(realSettingsPath).mtimeMs), sha256: sha256(fs.readFileSync(realSettingsPath)) }
      : { exists: false };
  } catch {}

  // 构造两个坏引擎包（通过 --version 探测，但服务启动失败/健康检查超时）
  const startupSrc = path.join(base, 'bad-startup-src');
  compileBadEngine(startupSrc, 13719, 'crash');
  fs.writeFileSync(path.join(startupSrc, 'bad-startup-marker.dll'), 'fault injection startup marker');
  const startupZip = path.join(base, 'llama-b13719-bin-win-vulkan-x64.zip');
  execFileSync(TAR, ['-a', '-cf', startupZip, '-C', startupSrc, '.'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const startupBuf = fs.readFileSync(startupZip);

  const hangSrc = path.join(base, 'bad-hang-src');
  compileBadEngine(hangSrc, 13720, 'hang');
  fs.writeFileSync(path.join(hangSrc, 'bad-hang-marker.dll'), 'fault injection hang marker');
  const hangZip = path.join(base, 'llama-b13720-bin-win-vulkan-x64.zip');
  execFileSync(TAR, ['-a', '-cf', hangZip, '-C', hangSrc, '.'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const hangBuf = fs.readFileSync(hangZip);

  const mock = await startMock({ startup: startupBuf, hang: hangBuf });
  const h = new Harness({ base, engineDir, mockBase: mock.baseUrl });
  const observations = {
    baseVersion: probeExe(path.join(VENDOR, 'llama.exe')),
    fixtures: {
      startup: { tag: 'b13719', bytes: startupBuf.length, sha256: sha256(startupBuf) },
      hang: { tag: 'b13720', bytes: hangBuf.length, sha256: sha256(hangBuf) }
    },
    branches: {}
  };
  console.log(`[fault] mock=${mock.baseUrl}, startupZip=${startupBuf.length}B, hangZip=${hangBuf.length}B, temp=${base}`);
  let exceptions = [];

  const waitPortClosed = async (port, ms = 12000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms && (await portOpen(port))) await sleep(300);
    return !(await portOpen(port));
  };
  const readEngineLogs = async () => {
    return await h.cdp.eval(`window.launcher.info().then((i) => (i.logs || []).map((l) => String(l.line || '')).filter((x) => /引擎更新|回滚|新引擎|健康检查/.test(x)))`);
  };
  const engineFingerprint = () => {
    const names = fs.readdirSync(engineDir).filter((n) => /\.(exe|dll)$/i.test(n) || n === 'LICENSE-LLVM-OpenMP').sort();
    const hh = crypto.createHash('sha256');
    for (const n of names) {
      const buf = fs.readFileSync(path.join(engineDir, n));
      hh.update(n);
      hh.update(String(buf.length));
      hh.update(buf);
    }
    return { files: names.length, hash: hh.digest('hex') };
  };
  const vendorEngineFingerprint = () => {
    const names = fs.readdirSync(VENDOR).filter((n) => /\.(exe|dll)$/i.test(n) || n === 'LICENSE-LLVM-OpenMP').sort();
    const hh = crypto.createHash('sha256');
    for (const n of names) {
      const buf = fs.readFileSync(path.join(VENDOR, n));
      hh.update(n);
      hh.update(String(buf.length));
      hh.update(buf);
    }
    return { files: names.length, hash: hh.digest('hex') };
  };
  const verifyRollback = async (branch, tag, markerName, expectLogPattern) => {
    const s = await h.snap();
    assert(s.resultClass.includes('is-warn'), `结果横幅应为 is-warn: cls=${s.resultClass} text=${s.result}`);
    assert(s.result.includes('已自动回滚到 b13605'), `结果横幅应含「已自动回滚到 b13605」: ${s.result}`);
    assert(s.currentTag === 'b13605', `回滚后 currentTag=${s.currentTag}`);
    assert(s.backupCount === '0 / 5', `自动回滚应消耗备份，backupCount=${s.backupCount}`);
    await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '回滚后服务 running' });
    const health = await getHealth(h.llamaPort);
    assert(health.ok, `回滚后 /health 失败: ${JSON.stringify(health)}`);
    assert(await portOpen(h.llamaPort), '回滚后端口未监听');
    const p = probeExe(path.join(engineDir, 'llama.exe'));
    assert(p.ok && p.tag === 'b13605', `回滚后 llama.exe 版本=${JSON.stringify(p)}`);
    assert(!fs.existsSync(path.join(engineDir, markerName)), `坏包标记文件 ${markerName} 应已清除`);
    assert(engineFingerprint().hash === vendorEngineFingerprint().hash, '回滚后引擎文件应按字节恢复为 b13605 原始文件');
    assert(!fs.existsSync(path.join(h.userData, 'engine-backups')) || fs.readdirSync(path.join(h.userData, 'engine-backups')).length === 0, '回滚后不应残留备份');
    const logs = await readEngineLogs();
    const joined = logs.join('\n');
    assert(/已自动回滚到 b13605/.test(joined), `日志缺少自动回滚记录: ${joined.slice(-800)}`);
    if (expectLogPattern) assert(expectLogPattern.test(joined), `日志缺少预期故障关键字 ${expectLogPattern}: ${joined.slice(-800)}`);
    observations.branches[branch] = {
      result: s.result,
      resultClass: s.resultClass,
      currentTag: s.currentTag,
      backupCount: s.backupCount,
      health: health.body || 'ok',
      portOpen: true,
      engineRestoredHashMatch: true,
      markerGone: true,
      logTail: logs.slice(-8)
    };
    return s;
  };

  try {
    await h.launch();
    await h.openEngineTab();

    await check('F1a 准备：b13605 服务运行中、引擎卡 b13605、备份 0/5，Mock 检查发现启动即退出的故障包 b13719', async () => {
      await h.cdp.eval('window.launcher.start()');
      await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 30000, label: 'b13605 服务 running' });
      const health = await getHealth(h.llamaPort);
      assert(health.ok, `初始 /health 失败: ${JSON.stringify(health)}`);
      await h.openEngineTab();
      const s0 = await h.snap();
      assert(s0.currentTag === 'b13605', `初始 currentTag=${s0.currentTag}`);
      assert(s0.backupCount === '0 / 5', `初始 backupCount=${s0.backupCount}`);
      await h.shot('fault-01-baseline-b13605.png');
      await h.click('#btnEngineCheck');
      await h.cdp.waitFor(`(() => { const c = document.getElementById('engineUpdateCard'); return !!c && !c.hidden && ((document.getElementById('engineLatestTag') || {}).textContent || '').includes('b13719') && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 15000, label: '发现故障包 b13719' });
      await h.shot('fault-02-found-b13719-startup-crash.png');
      return `服务 running（/health ${health.body || 'ok'}），发现 b13719（启动即退出）`;
    });

    await check('F1b 故障注入①新引擎启动即退出：自动回滚恢复 b13605、服务健康、坏文件清除、备份消耗、UI/日志正确', async () => {
      await h.click('#btnEngineUpgrade');
      await h.cdp.waitFor(`(() => { const r = document.getElementById('engineResult'); return !!r && !r.hidden && (r.textContent || '').includes('已自动回滚到 b13605') && (document.getElementById('engineCurrentTag').textContent || '').trim() === 'b13605' && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 60000, interval: 250, label: '启动失败自动回滚完成' });
      const s = await verifyRollback('startupCrash', 'b13719', 'bad-startup-marker.dll', /新引擎|启动|意外退出/);
      await h.shot('fault-03-rolledback-startup-crash.png');
      return `横幅="${s.result}"；当前=${s.currentTag}；备份=${s.backupCount}；/health ok`;
    });

    await check('F2 故障注入②新引擎不监听端口（健康检查 30s 超时）：自动回滚恢复 b13605、服务健康、坏文件清除、备份消耗、UI/日志正确', async () => {
      mock.state.mode = 'hang';
      await h.click('#btnEngineCheck');
      await h.cdp.waitFor(`(() => { const c = document.getElementById('engineUpdateCard'); return !!c && !c.hidden && ((document.getElementById('engineLatestTag') || {}).textContent || '').includes('b13720') && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 15000, label: '发现故障包 b13720' });
      await h.shot('fault-04-found-b13720-health-timeout.png');
      const t0 = Date.now();
      await h.click('#btnEngineUpgrade');
      await h.cdp.waitFor(`(() => { const r = document.getElementById('engineResult'); return !!r && !r.hidden && (r.textContent || '').includes('已自动回滚到 b13605') && (document.getElementById('engineCurrentTag').textContent || '').trim() === 'b13605' && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 90000, interval: 300, label: '健康检查超时自动回滚完成' });
      const s = await verifyRollback('healthTimeout', 'b13720', 'bad-hang-marker.dll', /健康检查|超时/);
      observations.branches.healthTimeout.wallMs = Date.now() - t0;
      await h.shot('fault-05-rolledback-health-timeout.png');
      return `横幅="${s.result}"；耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s；当前=${s.currentTag}；备份=${s.backupCount}；/health ok`;
    });

    await check('F3 回滚后正常可用：再次检查/升级按钮可用、服务可正常停止并释放端口，退出后隔离校验通过', async () => {
      await h.openEngineTab();
      const s = await h.snap();
      assert(!s.checkDisabled, '回滚后检查按钮应可用');
      assert(!s.upgradeDisabled, '回滚后升级按钮应可用');
      await h.cdp.eval('window.launcher.stop()');
      await h.cdp.waitFor('document.body.dataset.service === "stopped"', { timeout: 15000, label: '服务停止' });
      const closed = await waitPortClosed(h.llamaPort, 10000);
      assert(closed, `停止服务后端口 ${h.llamaPort} 仍被占用`);
      exceptions = h.cdp ? h.cdp.exceptions.slice() : [];
      assert(exceptions.length === 0, `渲染进程异常: ${exceptions.slice(0, 3).join(' | ')}`);
      await h.closeWindow();
      await sleep(500);
      const vendorAfter = dirFingerprint(VENDOR);
      assert(JSON.stringify(vendorBefore) === JSON.stringify(vendorAfter), `vendor/llama 被改动: ${JSON.stringify(vendorBefore)} → ${JSON.stringify(vendorAfter)}`);
      let realAfter = { exists: false };
      try {
        realAfter = fs.existsSync(realSettingsPath)
          ? { size: fs.statSync(realSettingsPath).size, mtimeMs: Math.round(fs.statSync(realSettingsPath).mtimeMs), sha256: sha256(fs.readFileSync(realSettingsPath)) }
          : { exists: false };
      } catch {}
      assert(JSON.stringify(realBefore) === JSON.stringify(realAfter), '真实用户 settings.json 被改动');
      return `停止服务后端口已释放；vendor 未变；真实配置未变；exceptions=0`;
    });
  } catch (e) {
    console.error('[fault] 致命错误:', e && e.stack ? e.stack : e);
    results.push({ name: 'FATAL', status: 'failed', detail: e && e.stack ? e.stack : String(e) });
    try {
      if (h.cdp) exceptions = h.cdp.exceptions.slice();
    } catch {}
  } finally {
    try {
      await h.closeWindow();
    } catch {}
    try {
      await mock.close();
    } catch {}
    await sleep(400);
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {}
  }

  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.filter((r) => r.status === 'failed').length;
  const out = { suite: 'v3.8-real-autorollback-fault', platform: process.platform, node: process.version, startedAt: new Date().toISOString(), passed, failed, total: results.length, observations, results };
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(out, null, 2));
  console.log(`\n[fault] ${passed}/${results.length} passed, ${failed} failed → ${path.join(OUT, 'results.json')}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('[fault] fatal:', e && e.stack ? e.stack : e);
  process.exit(1);
});