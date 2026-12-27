'use strict';
/**
 * v3.9 自动回滚真机故障注入扩展（隔离 Electron 应用 + 临时引擎副本 + 本地 Mock GitHub）
 *
 * 三类坏引擎场景（真实本机 Electron 升级链路，非模块 Mock）：
 *  F1 缺 DLL（b13722）：llama.exe --version 正常，但引擎目录缺少 ggml-vulkan.dll，启动服务时加载失败退出
 *      → 自动回滚到 b13605，旧引擎重新启动并通过 /health 健康检查
 *  F2 版本输出异常（b13723 无法识别版本输出 / b13724 --version 非零退出且无输出）
 *      → 在替换前被 v3.9 版本格式校验安全拦截（BAD_PACKAGE），旧引擎与服务零改动且健康
 *  F3 端口被占（b13725）：升级停旧服务瞬间由真实本机占用器抢占端口，新引擎 TcpListener 真实绑定失败退出
 *      → 占用器释放端口后自动回滚到 b13605，旧引擎重新绑定端口并恢复 /health 200
 *  F4 退出清理：端口释放、vendor 与真实 settings 未改动、无渲染异常
 *
 * 运行：node scripts/test-real-v39-autorollback-fault.js
 * 产出：qa-results/v3.9/real-autorollback-fault/results.json + shots/*.png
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
const OUT = path.join(REPO, 'qa-results', 'v3.9', 'real-autorollback-fault');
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

// ---------------------------------------------------------------------------
// 端口占用器子进程：等待旧服务释放端口后抢占绑定，看到新引擎写出的 flag 后立即释放
// ---------------------------------------------------------------------------
if (process.argv[2] === '--port-occupier-child') {
  const port = Number(process.argv[3]);
  const flagFile = process.argv[4];
  const readyFile = process.argv[5];
  const releasedFile = process.argv[6];
  const logFile = process.argv[7];
  const log = (obj) => {
    try {
      fs.appendFileSync(logFile, JSON.stringify(Object.assign({ at: Date.now() }, obj)) + '\n', 'utf8');
    } catch {}
  };
  const connectOk = () =>
    new Promise((resolve) => {
      const s = net.connect({ host: '127.0.0.1', port });
      let done = false;
      const fin = (v) => {
        if (done) return;
        done = true;
        try {
          s.destroy();
        } catch {}
        resolve(v);
      };
      s.setTimeout(150);
      s.once('connect', () => fin(true));
      s.once('timeout', () => fin(false));
      s.once('error', () => fin(false));
    });
  (async () => {
    log({ ev: 'start', port });
    const t0 = Date.now();
    while (await connectOk()) {
      if (Date.now() - t0 > 60000) {
        log({ ev: 'waitPortFreeTimeout' });
        process.exit(2);
      }
      await sleep(25);
    }
    log({ ev: 'portFree', afterMs: Date.now() - t0 });
    let srv = null;
    const sockets = new Set();
    for (let i = 0; i < 240 && !srv; i++) {
      try {
        await new Promise((resolve, reject) => {
          const s = net.createServer((sock) => {
            sockets.add(sock);
            sock.on('error', () => {});
            sock.on('close', () => sockets.delete(sock));
            sock.on('data', () => {});
          });
          s.once('error', reject);
          s.listen(port, '127.0.0.1', () => {
            srv = s;
            resolve();
          });
        });
      } catch {
        await sleep(25);
      }
    }
    if (!srv) {
      log({ ev: 'bindFailed' });
      process.exit(3);
    }
    fs.writeFileSync(readyFile, String(port), 'utf8');
    log({ ev: 'bound' });
    const tWait = Date.now();
    while (!fs.existsSync(flagFile)) {
      if (Date.now() - tWait > 45000) {
        log({ ev: 'flagTimeout' });
        process.exit(4);
      }
      await sleep(25);
    }
    log({ ev: 'flagSeen' });
    for (const s of sockets) {
      try {
        s.destroy();
      } catch {}
    }
    await new Promise((res) => srv.close(() => res()));
    fs.writeFileSync(releasedFile, 'released', 'utf8');
    log({ ev: 'released' });
    process.exit(0);
  })();
  return;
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

function compileBadEngine(srcDir, buildNo, mode, flagFile) {
  fs.mkdirSync(srcDir, { recursive: true });
  const cs = path.join(srcDir, 'BadLlama.cs');
  let versionBlock = '';
  let body = '';
  if (mode === 'missingDll') {
    versionBlock = `Console.WriteLine("version: 1.2.0-dev (build ${buildNo}, commit missdll)"); return 0;`;
    body = `string dll = System.IO.Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "ggml-vulkan.dll");
    if (!System.IO.File.Exists(dll)) {
      Console.Error.WriteLine("error: failed to load backend library ggml-vulkan.dll: The specified module could not be found.");
      return 1;
    }
    Console.Error.WriteLine("fake missing-dll engine: ggml-vulkan.dll unexpectedly present");
    return 2;`;
  } else if (mode === 'badVersion') {
    versionBlock = `Console.WriteLine("version: weird-output-not-a-version"); return 0;`;
    body = 'Console.Error.WriteLine("fake bad-version engine should never start"); return 1;';
  } else if (mode === 'emptyVersion') {
    versionBlock = 'return 1;';
    body = 'Console.Error.WriteLine("fake empty-version engine should never start"); return 1;';
  } else if (mode === 'portBusy') {
    versionBlock = `Console.WriteLine("version: 1.2.0-dev (build ${buildNo}, commit portbusy)"); return 0;`;
    const lit = String(flagFile || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    body = `int port = 0;
    for (int i = 0; i < args.Length - 1; i++) {
      if (args[i] == "--port") { int.TryParse(args[i + 1], out port); }
    }
    try {
      System.Net.Sockets.TcpListener l = new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback, port);
      l.Start();
      l.Stop();
      Console.Error.WriteLine("fake port engine: unexpectedly bound port " + port);
      return 2;
    } catch (Exception ex) {
      try { System.IO.File.WriteAllText("${lit}", "address in use: " + ex.Message); } catch {}
      Console.Error.WriteLine("error: failed to bind server socket on port " + port + ": address already in use (" + ex.Message + ")");
      System.Threading.Thread.Sleep(1200);
      return 1;
    }`;
  } else {
    versionBlock = `Console.WriteLine("version: 1.2.0-dev (build ${buildNo}, commit badc0de)"); return 0;`;
    body = 'Console.Error.WriteLine("fake bad engine: startup failure"); return 1;';
  }
  fs.writeFileSync(
    cs,
    `using System;
class BadLlama {
  static int Main(string[] args) {
    string a = string.Join(" ", args);
    if (a.Contains("--version")) { ${versionBlock} }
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
  const MODES = {
    missingDll: { tag: 'b13722', route: 'missingDll', body: 'missing runtime DLL' },
    badVersion: { tag: 'b13723', route: 'badVersion', body: 'unrecognized version output' },
    emptyVersion: { tag: 'b13724', route: 'emptyVersion', body: 'empty version output / non-zero exit' },
    portBusy: { tag: 'b13725', route: 'portBusy', body: 'port occupied at server startup' }
  };
  const state = { mode: 'missingDll', apiHits: 0, dlHits: { missingDll: 0, badVersion: 0, emptyVersion: 0, portBusy: 0 }, requests: [] };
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
      const cfg = MODES[state.mode] || MODES.missingDll;
      const buf = fixtures[cfg.route];
      return sendJson(200, [
        {
          tag_name: cfg.tag,
          prerelease: true,
          published_at: '2026-12-27T08:00:00Z',
          html_url: `https://github.com/ggml-org/llama.cpp/releases/tag/${cfg.tag}`,
          body: `## Fault injection\n- v3.9 ${cfg.body} mock engine`,
          assets: [
            {
              name: `llama-${cfg.tag}-bin-win-vulkan-x64.zip`,
              size: buf.length,
              digest: `sha256:${sha256(buf)}`,
              browser_download_url: `${baseUrl}/dl/${cfg.route}.zip`
            }
          ]
        }
      ]);
    }
    if (u.pathname === '/repos/liaiden2020/llama-cpp-client/releases/latest') return sendJson(404, { message: 'Not Found' });
    const m = /^\/dl\/(missingDll|badVersion|emptyVersion|portBusy)\.zip$/.exec(u.pathname);
    if (m) {
      state.dlHits[m[1]] += 1;
      return serveBuf(fixtures[m[1]]);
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
      results.push({ name, status: 'failed', durationMs: Date.now() - t0, detail: e.stack || e.message || String(e) });
      console.error(`  FAIL ${name}\n       ${e.stack || e.message || e}`);
    }
  }

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v39-fault-'));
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

  const portFlagFile = path.join(base, 'port-busy.flag');
  const occupierLogPath = path.join(base, 'occupier.jsonl');
  const occupierReady = path.join(base, 'occupier-ready');
  const occupierReleased = path.join(base, 'occupier-released');
  const fixtureDefs = [
    { mode: 'missingDll', tag: 'b13722', marker: 'bad-missing-dll-marker.dll' },
    { mode: 'badVersion', tag: 'b13723', marker: 'bad-version-marker.dll' },
    { mode: 'emptyVersion', tag: 'b13724', marker: 'bad-empty-version-marker.dll' },
    { mode: 'portBusy', tag: 'b13725', marker: 'bad-port-marker.dll' }
  ];
  const fixtures = {};
  const fixtureInfo = {};
  for (const def of fixtureDefs) {
    const src = path.join(base, `bad-${def.mode}-src`);
    compileBadEngine(src, Number(def.tag.slice(1)), def.mode, portFlagFile);
    fs.writeFileSync(path.join(src, def.marker), `v3.9 fault injection ${def.mode} marker`);
    const zip = path.join(base, `llama-${def.tag}-bin-win-vulkan-x64.zip`);
    execFileSync(TAR, ['-a', '-cf', zip, '-C', src, '.'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    fixtures[def.mode] = fs.readFileSync(zip);
    fixtureInfo[def.mode] = { tag: def.tag, marker: def.marker, bytes: fixtures[def.mode].length, sha256: sha256(fixtures[def.mode]) };
  }

  const mock = await startMock(fixtures);
  const h = new Harness({ base, engineDir, mockBase: mock.baseUrl });
  const observations = {
    baseVersion: probeExe(path.join(VENDOR, 'llama.exe')),
    fixtures: fixtureInfo,
    branches: {}
  };
  console.log(`[fault-v39] mock=${mock.baseUrl}, temp=${base}, fixtures=${JSON.stringify(Object.fromEntries(Object.entries(fixtureInfo).map(([k, v]) => [k, `${v.tag}/${v.bytes}B`])))}`);
  let exceptions = [];
  let consoleErrors = [];
  let occupierProc = null;

  const waitPortClosed = async (port, ms = 12000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms && (await portOpen(port))) await sleep(300);
    return !(await portOpen(port));
  };
  const readAllLogs = async () => {
    return await h.cdp.eval(`window.launcher.info().then((i) => (i.logs || []).map((l) => String(l.line || '')))`);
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
  const verifyRollback = async (branch, tag, markerName, expectLogPattern, extra = {}) => {
    const s = await h.snap();
    assert(s.resultClass.includes('is-warn'), `结果横幅应为 is-warn: cls=${s.resultClass} text=${s.result}`);
    assert(s.result.includes('已自动回滚到 b13605'), `结果横幅应含「已自动回滚到 b13605」: ${s.result}`);
    assert(s.currentTag === 'b13605', `回滚后 currentTag=${s.currentTag}`);
    assert(s.backupCount === '0 / 5', `自动回滚应消耗备份，backupCount=${s.backupCount}`);
    await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 20000, label: '回滚后服务 running' });
    const health = await getHealth(h.llamaPort);
    assert(health.ok, `回滚后 /health 失败: ${JSON.stringify(health)}`);
    assert(await portOpen(h.llamaPort), '回滚后端口未监听');
    const p = probeExe(path.join(engineDir, 'llama.exe'));
    assert(p.ok && p.tag === 'b13605', `回滚后 llama.exe 版本=${JSON.stringify(p)}`);
    assert(!fs.existsSync(path.join(engineDir, markerName)), `坏包标记文件 ${markerName} 应已清除`);
    assert(engineFingerprint().hash === vendorEngineFingerprint().hash, '回滚后引擎文件应按字节恢复为 b13605 原始文件');
    assert(!fs.existsSync(path.join(h.userData, 'engine-backups')) || fs.readdirSync(path.join(h.userData, 'engine-backups')).length === 0, '回滚后不应残留备份');
    const logs = await readAllLogs();
    const joined = logs.join('\n');
    assert(/已自动回滚到 b13605/.test(joined), `日志缺少自动回滚记录: ${joined.slice(-1200)}`);
    if (expectLogPattern) assert(expectLogPattern.test(joined), `日志缺少预期故障关键字 ${expectLogPattern}: ${joined.slice(-1600)}`);
    observations.branches[branch] = Object.assign(
      {
        tag,
        result: s.result,
        resultClass: s.resultClass,
        currentTag: s.currentTag,
        backupCount: s.backupCount,
        health: health.body || 'ok',
        portOpen: true,
        engineRestoredHashMatch: true,
        markerGone: true,
        logTail: logs.filter((x) => /引擎更新|回滚|ggml-vulkan|address already in use|failed to bind|failed to load|意外退出/.test(x)).slice(-12)
      },
      extra
    );
    return s;
  };

  try {
    await h.launch();
    await h.openEngineTab();

    await check('F0 基线：b13605 服务运行中、备份 0/5；Mock 检查发现缺 DLL 故障包 b13722（llama.exe --version 正常）', async () => {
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
      await h.cdp.waitFor(`(() => { const c = document.getElementById('engineUpdateCard'); return !!c && !c.hidden && ((document.getElementById('engineLatestTag') || {}).textContent || '').includes('b13722') && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 15000, label: '发现故障包 b13722' });
      await h.shot('fault-02-found-b13722-missing-dll.png');
      return `服务 running（/health ${health.body || 'ok'}），发现 b13722（缺 ggml-vulkan.dll）`;
    });

    await check('F1 故障注入①缺 DLL（缺 ggml-vulkan.dll，--version 正常但启动服务加载失败退出）：自动回滚恢复 b13605、健康检查通过、坏文件清除、日志含缺失 DLL', async () => {
      await h.click('#btnEngineUpgrade');
      await h.cdp.waitFor(`(() => { const r = document.getElementById('engineResult'); return !!r && !r.hidden && (r.textContent || '').includes('已自动回滚到 b13605') && (document.getElementById('engineCurrentTag').textContent || '').trim() === 'b13605' && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 60000, interval: 250, label: '缺 DLL 自动回滚完成' });
      const s = await verifyRollback('missingDll', 'b13722', 'bad-missing-dll-marker.dll', /ggml-vulkan\.dll|failed to load backend/i);
      await h.shot('fault-03-rolledback-missing-dll.png');
      return `横幅="${s.result}"；当前=${s.currentTag}；备份=${s.backupCount}；/health ok；日志含 ggml-vulkan.dll 加载失败`;
    });

    await check('F2 故障注入②a 版本输出异常（b13723 输出无法识别）：替换前被 v3.9 版本格式校验安全拦截（BAD_PACKAGE），旧引擎与服务零改动且健康', async () => {
      mock.state.mode = 'badVersion';
      await h.click('#btnEngineCheck');
      await h.cdp.waitFor(`(() => { const c = document.getElementById('engineUpdateCard'); return !!c && !c.hidden && ((document.getElementById('engineLatestTag') || {}).textContent || '').includes('b13723') && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 15000, label: '发现故障包 b13723' });
      await h.click('#btnEngineUpgrade');
      await h.cdp.waitFor(`(() => { const r = document.getElementById('engineResult'); return !!r && !r.hidden && (r.textContent || '').includes('llama.exe --version 输出异常') && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 30000, interval: 200, label: '版本输出异常被前置拦截' });
      const s = await h.snap();
      assert(s.resultClass.includes('is-bad'), `前置拦截横幅应为 is-bad: cls=${s.resultClass} text=${s.result}`);
      assert(s.result.includes('升级包内的引擎无法运行') && s.result.includes('无法识别版本'), `拦截横幅=${s.result}`);
      assert(s.currentTag === 'b13605', `拦截后 currentTag=${s.currentTag}`);
      assert(s.backupCount === '0 / 5', `前置拦截不应产生备份，backupCount=${s.backupCount}`);
      assert((await h.cdp.eval('document.body.dataset.service')) === 'running', '旧服务应保持 running');
      const health = await getHealth(h.llamaPort);
      assert(health.ok, `拦截后 /health 失败: ${JSON.stringify(health)}`);
      assert(!fs.existsSync(path.join(engineDir, 'bad-version-marker.dll')), '坏包标记不应被安装');
      assert(engineFingerprint().hash === vendorEngineFingerprint().hash, '前置拦截后引擎文件应零改动');
      const st = await h.cdp.eval('window.launcher.engine.status()');
      assert(st && st.lastResult && st.lastResult.code === 'BAD_PACKAGE', `lastResult.code=${st && st.lastResult && st.lastResult.code}`);
      assert(mock.state.dlHits.badVersion >= 1, '应已下载并校验该升级包');
      const logs = await readAllLogs();
      assert(logs.some((l) => /输出异常/.test(l)), '日志应记录版本输出异常拦截');
      await h.shot('fault-04-rejected-bad-version.png');
      observations.branches.badVersion = {
        tag: 'b13723',
        handling: 'pre-swap-rejected',
        code: st.lastResult.code,
        result: s.result,
        resultClass: s.resultClass,
        currentTag: s.currentTag,
        backupCount: s.backupCount,
        service: 'running',
        health: health.body || 'ok',
        markerGone: true,
        engineUntouched: true
      };
      return `前置拦截：${s.result}；当前=${s.currentTag}；服务仍 running，/health ok，引擎哈希未变`;
    });

    await check('F2b 故障注入②b 版本输出异常（b13724 --version 非零退出且无输出）：前置拦截提示「无输出」，旧引擎与服务不受影响', async () => {
      mock.state.mode = 'emptyVersion';
      await h.click('#btnEngineCheck');
      await h.cdp.waitFor(`(() => { const c = document.getElementById('engineUpdateCard'); return !!c && !c.hidden && ((document.getElementById('engineLatestTag') || {}).textContent || '').includes('b13724') && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 15000, label: '发现故障包 b13724' });
      await h.click('#btnEngineUpgrade');
      await h.cdp.waitFor(`(() => { const r = document.getElementById('engineResult'); return !!r && !r.hidden && (r.textContent || '').includes('llama.exe --version 无输出') && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 30000, interval: 200, label: '空版本输出被前置拦截' });
      const s = await h.snap();
      assert(s.resultClass.includes('is-bad'), `前置拦截横幅应为 is-bad: cls=${s.resultClass} text=${s.result}`);
      assert(s.result.includes('升级包内的引擎无法运行') && s.result.includes('无输出'), `拦截横幅=${s.result}`);
      assert(s.currentTag === 'b13605' && s.backupCount === '0 / 5', `状态异常 currentTag=${s.currentTag} backup=${s.backupCount}`);
      assert((await h.cdp.eval('document.body.dataset.service')) === 'running', '旧服务应保持 running');
      const health = await getHealth(h.llamaPort);
      assert(health.ok, `拦截后 /health 失败: ${JSON.stringify(health)}`);
      assert(!fs.existsSync(path.join(engineDir, 'bad-empty-version-marker.dll')), '坏包标记不应被安装');
      assert(engineFingerprint().hash === vendorEngineFingerprint().hash, '前置拦截后引擎文件应零改动');
      const st = await h.cdp.eval('window.launcher.engine.status()');
      assert(st && st.lastResult && st.lastResult.code === 'BAD_PACKAGE', `lastResult.code=${st && st.lastResult && st.lastResult.code}`);
      assert(mock.state.dlHits.emptyVersion >= 1, '应已下载并校验该升级包');
      await h.shot('fault-05-rejected-empty-version.png');
      observations.branches.emptyVersion = {
        tag: 'b13724',
        handling: 'pre-swap-rejected',
        code: st.lastResult.code,
        result: s.result,
        resultClass: s.resultClass,
        currentTag: s.currentTag,
        backupCount: s.backupCount,
        service: 'running',
        health: health.body || 'ok'
      };
      return `前置拦截：${s.result}；当前=${s.currentTag}；服务仍 running，/health ok`;
    });

    await check('F3 故障注入③端口被占（真实本机占用器抢占端口，新引擎 TcpListener 绑定失败退出）：占用器释放端口后自动回滚恢复 b13605 并重新通过健康检查', async () => {
      mock.state.mode = 'portBusy';
      await h.click('#btnEngineCheck');
      await h.cdp.waitFor(`(() => { const c = document.getElementById('engineUpdateCard'); return !!c && !c.hidden && ((document.getElementById('engineLatestTag') || {}).textContent || '').includes('b13725') && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 15000, label: '发现故障包 b13725' });
      await h.shot('fault-06-found-b13725-port-busy.png');
      for (const f of [portFlagFile, occupierReady, occupierReleased, occupierLogPath]) {
        try {
          if (fs.existsSync(f)) fs.unlinkSync(f);
        } catch {}
      }
      occupierProc = spawn(process.execPath, [__filename, '--port-occupier-child', String(h.llamaPort), portFlagFile, occupierReady, occupierReleased, occupierLogPath], {
        stdio: 'ignore',
        windowsHide: true
      });
      const t0 = Date.now();
      await h.click('#btnEngineUpgrade');
      await h.cdp.waitFor(`(() => { const r = document.getElementById('engineResult'); return !!r && !r.hidden && (r.textContent || '').includes('已自动回滚到 b13605') && (document.getElementById('engineCurrentTag').textContent || '').trim() === 'b13605' && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 90000, interval: 300, label: '端口被占自动回滚完成' });
      const occEvents = (() => {
        try {
          return fs
            .readFileSync(occupierLogPath, 'utf8')
            .trim()
            .split(/\r?\n/)
            .filter(Boolean)
            .map((l) => JSON.parse(l));
        } catch {
          return [];
        }
      })();
      const s = await verifyRollback('portBusy', 'b13725', 'bad-port-marker.dll', /address already in use|failed to bind server socket/i, {
        wallMs: Date.now() - t0,
        occupierEvents: occEvents,
        flagWritten: fs.existsSync(portFlagFile),
        occupierReleased: fs.existsSync(occupierReleased)
      });
      assert(fs.existsSync(portFlagFile), '新引擎应写出端口占用失败 flag');
      assert(fs.existsSync(occupierReady), '占用器应成功抢占端口');
      assert(fs.existsSync(occupierReleased), '占用器应已释放端口');
      assert(occEvents.some((e) => e.ev === 'bound') && occEvents.some((e) => e.ev === 'released'), '占用器事件缺少 bound/released: ' + JSON.stringify(occEvents));
      await h.shot('fault-07-rolledback-port-busy.png');
      return `横幅="${s.result}"；耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s；占用器 bound→released；当前=${s.currentTag}；/health ok`;
    });

    await check('F4 回滚后正常可用与隔离校验：按钮可用、停止服务后端口释放、vendor 与真实 settings 未改动、无渲染/控制台异常', async () => {
      await h.openEngineTab();
      const s = await h.snap();
      assert(!s.checkDisabled, '回滚后检查按钮应可用');
      assert(!s.upgradeDisabled, '回滚后升级按钮应可用');
      await h.cdp.eval('window.launcher.stop()');
      await h.cdp.waitFor('document.body.dataset.service === "stopped"', { timeout: 15000, label: '服务停止' });
      const closed = await waitPortClosed(h.llamaPort, 10000);
      assert(closed, `停止服务后端口 ${h.llamaPort} 仍被占用`);
      exceptions = h.cdp ? h.cdp.exceptions.slice() : [];
      consoleErrors = h.cdp ? h.cdp.consoleErrors.slice() : [];
      assert(exceptions.length === 0, `渲染进程异常: ${exceptions.slice(0, 3).join(' | ')}`);
      assert(consoleErrors.length === 0, `控制台错误: ${consoleErrors.slice(0, 3).join(' | ')}`);
      await h.shot('fault-08-final-after-rollback.png');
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
      return `停止服务后端口已释放；vendor 未变；真实配置未变；exceptions=0；consoleErrors=0`;
    });
  } catch (e) {
    console.error('[fault-v39] 致命错误:', e && e.stack ? e.stack : e);
    results.push({ name: 'FATAL', status: 'failed', detail: e && e.stack ? e.stack : String(e) });
    try {
      if (h.cdp) exceptions = h.cdp.exceptions.slice();
    } catch {}
  } finally {
    try {
      if (occupierProc && occupierProc.exitCode === null) {
        try {
          occupierProc.kill();
        } catch {}
      }
    } catch {}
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
  const out = { suite: 'v3.9-real-autorollback-fault', platform: process.platform, node: process.version, startedAt: new Date().toISOString(), passed, failed, total: results.length, observations, results };
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(out, null, 2));
  console.log(`\n[fault-v39] ${passed}/${results.length} passed, ${failed} failed → ${path.join(OUT, 'results.json')}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('[fault-v39] fatal:', e && e.stack ? e.stack : e);
  process.exit(1);
});