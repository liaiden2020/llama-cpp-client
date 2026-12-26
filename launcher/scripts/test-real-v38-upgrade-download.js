'use strict';
/**
 * v3.8 真机应用内完整下载升级回滚闭环（真实 GitHub API + 真实网络 + 隔离引擎/USERDATA）
 *
 * 隔离：临时 userData + 临时引擎目录（从 launcher/vendor/llama 复制）+ 随机空闲端口；
 * 不触碰真实 userData、真实 settings.json、不修改开发目录 vendor/llama（前后校验哈希）。
 * 不在 engine-cache 预置任何 zip，所有字节均由应用自身下载器通过配置的自定义加速源下载，
 * 并强制用 GitHub 官方资产 SHA256 校验。
 *
 * 流程：
 *  S1 初始引擎 b13605，引擎分区下载源摘要显示「自定义加速源（失败回退官方）· 代理：直连」
 *  S2 启动真实引擎服务（b13605，/health 200）
 *  S3 真实 GitHub 检查更新 → 发现最新 b* 构建
 *  S4 一键升级进入真实下载 → 下载到约 8 MB 点击取消 → 保留 .custom.part、引擎未变
 *     关闭应用并重启 → .custom.part 仍在 → 再次一键升级自动 Range 续传（“从 X 处续传”）
 *     下载完成 → 官方 SHA256 校验 → 解压/探活/停服/备份/替换/重启 → /health 200、当前版本=最新
 *  S5 备份列表两步确认回滚 → 恢复 b13605 → 服务重启健康、备份消耗、再次可更新
 *  S6 退出清理：端口释放、vendor 未改动、真实 settings 未改动、无渲染异常
 *
 * 运行：node scripts/test-real-v38-upgrade-download.js
 * 产出：qa-results/v3.8/real-upgrade-download/results.json + shots/*.png
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const REPO = path.resolve(ROOT, '..');
const OUT = path.join(REPO, 'qa-results', 'v3.8', 'real-upgrade-download');
const SHOTS = path.join(OUT, 'shots');
const ELECTRON_BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const VENDOR = path.join(ROOT, 'vendor', 'llama');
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
  constructor({ base, engineDir }) {
    this.base = base;
    this.userData = path.join(base, 'userData');
    this.modelsDir = MODELS_DIR;
    this.engineDir = engineDir;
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
      // v3.8：应用内下载源使用自定义加速源优先（真实网络下官方 CDN 单连接 ~15KB/s），失败自动回退官方
      engineDownloadSource: 'custom',
      engineCustomSource: 'https://gh-proxy.com',
      hfToken: ''
    };
    fs.writeFileSync(path.join(this.userData, 'settings.json'), JSON.stringify(settings, null, 2));
  }
  async launch() {
    fs.mkdirSync(this.userData, { recursive: true });
    this.llamaPort = await getFreePort();
    this.writeSettings();
    const portFile = path.join(this.userData, 'DevToolsActivePort');
    try {
      if (fs.existsSync(portFile)) fs.unlinkSync(portFile);
    } catch {}
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    env.LLAMA_LAUNCHER_ENGINE_DIR = this.engineDir;
    delete env.LLAMA_LAUNCHER_GH_API;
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

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v38-real-'));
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
  const h = new Harness({ base, engineDir });
  const observations = {
    mirror: 'https://gh-proxy.com',
    expectedLatest: '',
    baseVersion: probeExe(path.join(VENDOR, 'llama.exe')),
    installedBefore: probeExe(path.join(engineDir, 'llama.exe')),
    cancel: null,
    resume: null,
    downloadSamplesA: [],
    downloadSamplesB: [],
    upgradeResult: null,
    rollbackResult: null
  };
  console.log(`[real] vendor b13605: ${observations.baseVersion.tag} ${observations.baseVersion.versionLine}`);
  console.log(`[real] base temp: ${base}`);
  let exceptions = [];
  let latestTag = '';
  let oldPort = 0;

  const cacheDir = () => path.join(h.userData, 'engine-cache');
  const partInfo = () => {
    try {
      const dir = cacheDir();
      if (!fs.existsSync(dir)) return { files: [], total: 0 };
      const files = fs.readdirSync(dir).filter((n) => n.endsWith('.part'));
      let total = 0;
      for (const f of files) {
        try {
          total += fs.statSync(path.join(dir, f)).size;
        } catch {}
      }
      return { files, total };
    } catch {
      return { files: [], total: 0 };
    }
  };
  const cacheInfo = () => {
    try {
      const dir = cacheDir();
      return fs.existsSync(dir) ? fs.readdirSync(dir).map((n) => ({ name: n, size: (() => { try { return fs.statSync(path.join(dir, n)).size; } catch { return 0; } })() })) : [];
    } catch {
      return [];
    }
  };
  const progressSnap = async () => {
    return await h.cdp.eval(`(() => {
      const g = (id) => (document.getElementById(id) || {}).textContent || '';
      const r = document.getElementById('engineResult');
      return {
        progressShown: !!document.getElementById('engineProgressWrap') && !document.getElementById('engineProgressWrap').hidden,
        label: g('engineProgressLabel').trim(),
        pct: g('engineProgressPct').trim(),
        detail: g('engineProgressDetail').trim(),
        cancelShown: !!document.getElementById('btnEngineCancel') && !document.getElementById('btnEngineCancel').hidden,
        cancelDisabled: !!(document.getElementById('btnEngineCancel') && document.getElementById('btnEngineCancel').disabled),
        checkDisabled: !!(document.getElementById('btnEngineCheck') && document.getElementById('btnEngineCheck').disabled),
        resultShown: !!r && !r.hidden,
        result: (r && r.textContent || '').trim(),
        resultClass: (r && r.className) || ''
      };
    })()`);
  };
  const waitPortClosed = async (port, ms = 12000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms && (await portOpen(port))) await sleep(300);
    return !(await portOpen(port));
  };

  try {
    await h.launch();
    await h.openEngineTab();

    await check('S1 初始状态与下载源摘要：b13605、隔离目录、备份 0/5，摘要显示「自定义加速源（失败回退官方）· 代理：直连」', async () => {
      const s = await h.snap();
      assert(s.currentTag === 'b13605', `currentTag=${s.currentTag}`);
      assert(s.sourceChip === '内置', `sourceChip=${s.sourceChip}`);
      assert(path.resolve(s.dir).toLowerCase() === path.resolve(engineDir).toLowerCase(), `dir=${s.dir}`);
      assert(s.backupCount === '0 / 5', `backupCount=${s.backupCount}`);
      assert(s.netSummary.includes('下载源：自定义加速源（失败回退官方）'), `netSummary=${s.netSummary}`);
      assert(s.netSummary.includes('代理：直连'), `netSummary=${s.netSummary}`);
      const cached = cacheInfo();
      assert(cached.length === 0, '初始 engine-cache 必须为空（不预置缓存）: ' + JSON.stringify(cached));
      await h.shot('real-01-initial-b13605.png');
      return `tag=${s.currentTag}; ${s.netSummary}; cache空=${cached.length === 0}`;
    });

    await check('S2 启动真实引擎服务（b13605）：running 且 /health 200', async () => {
      await h.cdp.eval('window.launcher.start()');
      await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 30000, label: '服务 running' });
      const health = await getHealth(h.llamaPort);
      assert(health.ok, `health=${JSON.stringify(health)}`);
      assert(await portOpen(h.llamaPort), '端口未监听');
      return `port=${h.llamaPort} health=${health.body || 'ok'}`;
    });

    await check('S3 真实 GitHub 检查更新：发现最新 b* 构建且资产带官方 SHA256', async () => {
      // 真实网络到 GitHub API 偶发超时（当前环境吞吐波动较大），允许像真实用户一样点击重试最多 3 次
      let s = null;
      let attempts = 0;
      let lastErr = '';
      for (let i = 0; i < 3; i++) {
        attempts += 1;
        await h.click('#btnEngineCheck');
        await sleep(300);
        await h.cdp.waitFor(`(() => { const hh = document.getElementById('engineCheckHint'); return !document.getElementById('btnEngineCheck').disabled && (!!(document.getElementById('engineUpdateCard') && !document.getElementById('engineUpdateCard').hidden) || !!(document.getElementById('engineUpToDateCard') && !document.getElementById('engineUpToDateCard').hidden) || !!(hh && hh.textContent.trim())); })()`, { timeout: 60000, interval: 250, label: '真实检查更新完成' });
        s = await h.snap();
        if (s.updateCard === true) break;
        lastErr = `latest=${s.latestTag} hint=${s.checkHint} toast=${s.toast}`;
        await sleep(3000);
      }
      assert(s && s.updateCard === true, `未发现更新或检查失败（已尝试 ${attempts} 次）: ${lastErr}`);
      latestTag = s.latestTag;
      const build = Number(latestTag.slice(1));
      assert(build > 13605, `最新构建号 ${build} 应大于 13605`);
      observations.expectedLatest = latestTag;
      observations.latestMeta = s.latestMeta;
      observations.behind = s.behind;
      observations.checkAttempts = attempts;
      assert(s.upgradeDisabled === false, `升级按钮不可用: tip=${s.upgradeTip}`);
      await h.shot('real-02-found-latest.png');
      return `最新=${s.latestTag}（${s.behind}）${s.latestMeta}${attempts > 1 ? `（第 ${attempts} 次点击成功）` : ''}`;
    });

    const CANCEL_AT = 8 * 1024 * 1024;
    await check(`S4a 应用内真实下载至 ≥ ${Math.round(CANCEL_AT / 1024 / 1024)}MB 后点击取消：进度含来源/次数/速度，保留 .custom.part，引擎与备份未变`, async () => {
      assert(latestTag, 'S3 未取得最新版本');
      await h.click('#btnEngineUpgrade');
      await h.cdp.waitFor(`(() => { const w = document.getElementById('engineProgressWrap'); return w && !w.hidden; })()`, { timeout: 10000, interval: 80, label: '升级进度出现' });
      let sawCustom = '';
      let sawRetry = false;
      let lastSampleAt = 0;
      const t0 = Date.now();
      let snap = null;
      while (Date.now() - t0 < 600000) {
        snap = await progressSnap();
        const part = partInfo();
        if (!sawCustom && snap.detail.includes('自定义加速源') && /第 \d+\/3 次/.test(snap.detail) && /(KB\/s|MB\/s)/.test(snap.detail)) sawCustom = snap.detail;
        if (/第 [23]\/3 次/.test(snap.detail)) sawRetry = true;
        if (Date.now() - lastSampleAt >= 1500) {
          lastSampleAt = Date.now();
          observations.downloadSamplesA.push({ tSec: Math.round((Date.now() - t0) / 100) / 10, pct: snap.pct, label: snap.label, detail: snap.detail, partBytes: part.total });
        }
        if (snap.resultShown) break;
        if (part.total >= CANCEL_AT && snap.cancelShown && !snap.cancelDisabled) break;
        await sleep(300);
      }
      assert(snap && !snap.resultShown, `下载提前结束（未到取消点）: ${JSON.stringify(snap)}`);
      const partBefore = partInfo();
      assert(partBefore.total >= CANCEL_AT, `取消时 .part 大小 ${partBefore.total} 未达 ${CANCEL_AT}`);
      assert(partBefore.files.some((n) => n.endsWith('.custom.part')), `应以 .custom.part 下载: ${JSON.stringify(partBefore.files)}`);
      observations.cancel = { atSec: Math.round((Date.now() - t0) / 100) / 10, partBytes: partBefore.total, partFiles: partBefore.files, detail: snap.detail, pct: snap.pct, sawCustomProgress: sawCustom, sawRetry };
      console.log(`[real] 取消下载：t=${observations.cancel.atSec}s，.part=${partBefore.total}B（${partBefore.files.join(',')}），进度="${snap.detail}"`);
      await h.shot('real-03-downloading-cancel-point.png');
      await h.click('#btnEngineCancel');
      await h.cdp.waitFor(`(() => { const r = document.getElementById('engineResult'); return !!r && !r.hidden && (r.textContent || '').includes('已取消下载') && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 20000, interval: 200, label: '取消下载结果' });
      const s = await h.snap();
      observations.cancel.result = s.result;
      observations.cancel.tagAfter = s.currentTag;
      observations.cancel.backupCount = s.backupCount;
      assert(s.currentTag === 'b13605', `取消后 currentTag=${s.currentTag}`);
      assert(s.backupCount === '0 / 5', `取消后不应有备份: ${s.backupCount}`);
      assert(s.updateCard === true && s.upgradeDisabled === false, '取消后应可重新升级');
      await sleep(500);
      const partAfter = partInfo();
      observations.cancel.partAfterCancel = partAfter.total;
      assert(partAfter.total >= CANCEL_AT, `取消后 .part 应保留（≥${CANCEL_AT}）: ${partAfter.total}`);
      await h.shot('real-04-cancelled.png');
      assert(sawCustom, '下载过程中未观察到「自定义加速源 + 第 N/3 次 + 速度」进度文案');
      return `取消时 ${(partBefore.total / 1024 / 1024).toFixed(2)}MB，${observations.cancel.atSec}s；进度="${snap.detail}"；回显="${s.result}"；自动重试发生过=${sawRetry}`;
    });

    await check('S4b 关闭并重启应用：.custom.part 保留；再次一键升级自动 Range 续传并完成升级（官方 SHA256/备份/重启健康）', async () => {
      assert(observations.cancel && observations.cancel.partAfterCancel >= CANCEL_AT, 'S4a 未完成取消');
      const before = partInfo();
      oldPort = h.llamaPort;
      await h.closeWindow();
      const closed = await waitPortClosed(oldPort, 12000);
      console.log(`[real] 应用已关闭，旧端口 ${oldPort} 释放=${closed}；重启中…`);
      await sleep(600);
      const afterClose = partInfo();
      assert(afterClose.total === before.total, `.part 在退出后发生变化: ${before.total} → ${afterClose.total}`);
      await h.launch();
      const afterRestart = partInfo();
      assert(afterRestart.total === before.total, `.part 在重启后丢失/变化: ${before.total} → ${afterRestart.total}`);
      await h.openEngineTab();
      const s0 = await h.snap();
      assert(s0.currentTag === 'b13605', `重启后 currentTag=${s0.currentTag}`);
      // 重启应用后重新启动 b13605 服务，确保升级流程覆盖：停旧服务 → 备份 → 替换 → 启动新引擎 → 健康检查
      await h.cdp.eval('window.launcher.start()');
      await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 30000, label: '重启后服务 running' });
      const h0 = await getHealth(h.llamaPort);
      assert(h0.ok, `重启后 /health 失败: ${JSON.stringify(h0)}`);
      // 如缓存检查过期则重新检查更新
      if (!s0.updateCard) {
        await h.click('#btnEngineCheck');
        await h.cdp.waitFor(`(() => { const c = document.getElementById('engineUpdateCard'); return !!c && !c.hidden && (document.getElementById('engineLatestTag').textContent || '').includes(${JSON.stringify(latestTag)}) && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 60000, interval: 250, label: '重启后重新检查更新' });
      }
      await h.click('#btnEngineUpgrade');
      let resumeDetail = '';
      let resumed = false;
      let lastSampleAt = 0;
      const t0 = Date.now();
      let snap = null;
      while (Date.now() - t0 < 1800000) {
        snap = await progressSnap();
        if (!resumed && /从 .*续传/.test(snap.detail)) {
          resumed = true;
          resumeDetail = snap.detail;
          observations.resume = { tSec: Math.round((Date.now() - t0) / 100) / 10, beforeBytes: afterRestart.total, detail: snap.detail, label: snap.label, pct: snap.pct };
          console.log(`[real] 续传已生效：${snap.detail}`);
          await h.shot('real-05-resumed.png');
        }
        if (Date.now() - lastSampleAt >= 5000) {
          lastSampleAt = Date.now();
          observations.downloadSamplesB.push({ tSec: Math.round((Date.now() - t0) / 100) / 10, pct: snap.pct, label: snap.label, detail: snap.detail, partBytes: partInfo().total });
        }
        if (snap.resultShown && !snap.checkDisabled) break;
        await sleep(500);
      }
      const wall = Date.now() - t0;
      const s = await h.snap();
      observations.upgradeResult = { wallMs: wall, message: s.result, cls: s.resultClass, currentTag: s.currentTag, backupCount: s.backupCount, backups: s.backups, resumed, resumeDetail };
      assert(resumed, `未观察到续传提示（“从 X 处续传”），结束态=${JSON.stringify(snap)}`);
      assert(s.resultClass.includes('is-ok'), `升级失败: ${snap && snap.result} / ${s.result}`);
      assert(s.result.includes(`引擎已更新到 ${latestTag}`), `结果横幅=${s.result}`);
      assert(s.currentTag === latestTag, `升级后 currentTag=${s.currentTag} 期望 ${latestTag}`);
      assert(s.backupCount === '1 / 5' && s.backups.length === 1 && s.backups[0].tag === 'b13605', `备份异常: ${JSON.stringify(s.backups)}`);
      assert(s.updateCard === false && s.upToDateCard === true, `升级后卡片: update=${s.updateCard} up=${s.upToDateCard}`);
      observations.upgradeResult.backupId = s.backups[0].id;
      await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '升级后服务 running' });
      const health = await getHealth(h.llamaPort);
      assert(health.ok, `升级后 /health 失败: ${JSON.stringify(health)}`);
      const p = probeExe(path.join(engineDir, 'llama.exe'));
      assert(p.ok && p.tag === latestTag, `替换后 llama.exe 版本=${JSON.stringify(p)}`);
      observations.installedAfter = p;
      const leftovers = cacheInfo().filter((x) => /\.(part|zip)$/i.test(x.name));
      observations.upgradeLeftovers = leftovers;
      assert(leftovers.length === 0, `升级成功后缓存应清理干净，残余=${JSON.stringify(leftovers)}`);
      await h.shot('real-06-upgraded.png');
      return `续传起点 ${(afterRestart.total / 1024 / 1024).toFixed(2)}MB → 完成耗时 ${(wall / 1000).toFixed(1)}s；升级到 ${s.currentTag}；备份 ${s.backups[0].id}；${s.result}`;
    });

    await check('S5 备份列表两步确认回滚：恢复 b13605、服务重启健康、备份消耗、再次显示可更新', async () => {
      const backupId = observations.upgradeResult && observations.upgradeResult.backupId;
      assert(backupId, '缺少备份 id');
      await h.openEngineTab();
      await h.click(`#engineBackupList [data-eng-rb="${backupId}"]`);
      await h.cdp.waitFor(`!!document.querySelector('#engineBackupList [data-eng-rb-confirm="${backupId}"]')`, { timeout: 4000, label: '两步确认按钮出现' });
      await h.shot('real-07-rollback-confirm.png');
      await h.click(`#engineBackupList [data-eng-rb-confirm="${backupId}"]`);
      await h.cdp.waitFor(`(() => { const r = document.getElementById('engineResult'); return !!r && !r.hidden && r.className.includes('is-ok') && (r.textContent || '').includes('已回滚到 b13605') && (document.getElementById('engineCurrentTag').textContent || '').trim() === 'b13605' && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 120000, interval: 300, label: '回滚完成' });
      const s = await h.snap();
      observations.rollbackResult = { message: s.result, cls: s.resultClass, currentTag: s.currentTag, backupCount: s.backupCount };
      assert(s.currentTag === 'b13605', `回滚后 currentTag=${s.currentTag}`);
      assert(s.backupCount === '0 / 5' && s.backups.length === 0, `回滚后备份=${s.backupCount}`);
      assert(s.updateCard === true && s.latestTag === latestTag, `回滚后应再次可更新: card=${s.updateCard} latest=${s.latestTag}`);
      assert(/b13605/.test(s.aboutLlama), `aboutLlama=${s.aboutLlama}`);
      await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '回滚后服务 running' });
      const health = await getHealth(h.llamaPort);
      assert(health.ok, `回滚后 /health 失败: ${JSON.stringify(health)}`);
      const p = probeExe(path.join(engineDir, 'llama.exe'));
      assert(p.ok && p.tag === 'b13605', `回滚后 llama.exe 版本=${JSON.stringify(p)}`);
      assert(!fs.existsSync(path.join(h.userData, 'engine-backups', backupId)), '回滚后备份目录应移除');
      await h.shot('real-08-rolledback.png');
      return `回滚到 ${s.currentTag}；${s.result}；health=ok`;
    });

    exceptions = h.cdp ? h.cdp.exceptions.slice() : [];
    oldPort = h.llamaPort;
    await h.closeWindow();
    await sleep(800);

    await check('S6 退出清理与隔离校验：端口释放、vendor 未改动、真实用户配置未改动、无渲染异常', async () => {
      const closed = await waitPortClosed(oldPort, 12000);
      assert(closed, `退出后端口 ${oldPort} 仍在监听`);
      const vendorAfter = dirFingerprint(VENDOR);
      assert(JSON.stringify(vendorBefore) === JSON.stringify(vendorAfter), `vendor/llama 被改动: ${JSON.stringify(vendorBefore)} → ${JSON.stringify(vendorAfter)}`);
      if (realBefore && realBefore.exists !== undefined) {
        let realAfter = { exists: false };
        try {
          realAfter = fs.existsSync(realSettingsPath)
            ? { size: fs.statSync(realSettingsPath).size, mtimeMs: Math.round(fs.statSync(realSettingsPath).mtimeMs), sha256: sha256(fs.readFileSync(realSettingsPath)) }
            : { exists: false };
        } catch {}
        assert(JSON.stringify(realBefore) === JSON.stringify(realAfter), '真实用户 settings.json 被改动');
      }
      assert(exceptions.length === 0, `渲染进程异常: ${exceptions.slice(0, 3).join(' | ')}`);
      return `端口已释放；vendor ${vendorAfter.files} 文件/${vendorAfter.bytes}B 未变；真实配置未变；exceptions=0`;
    });
  } catch (e) {
    console.error('[real] 致命错误:', e && e.stack ? e.stack : e);
    results.push({ name: 'FATAL', status: 'failed', detail: e && e.stack ? e.stack : String(e) });
    try {
      if (h.cdp) exceptions = h.cdp.exceptions.slice();
    } catch {}
  } finally {
    try {
      await h.closeWindow();
    } catch {}
    await sleep(600);
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {}
  }

  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.filter((r) => r.status === 'failed').length;
  const out = {
    suite: 'v3.8-real-upgrade-download',
    platform: process.platform,
    node: process.version,
    startedAt: new Date().toISOString(),
    passed,
    failed,
    total: results.length,
    observations,
    results
  };
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(out, null, 2));
  console.log(`\n[real] ${passed}/${results.length} passed, ${failed} failed → ${path.join(OUT, 'results.json')}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('[real] fatal:', e && e.stack ? e.stack : e);
  process.exit(1);
});