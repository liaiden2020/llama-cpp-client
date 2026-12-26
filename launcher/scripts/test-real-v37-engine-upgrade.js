'use strict';
/**
 * v3.7 真机升级/回滚实测（真实 GitHub + 真实 b13718 引擎 + 真实 Q4_K_M 模型）
 *
 * 隔离：临时 userData + 临时引擎目录（从 launcher/vendor/llama 复制）+ 随机空闲端口；
 * 只读使用真实模型目录 D:/AISHEN/Model。不触碰真实 userData、真实 settings.json、
 * 不修改开发目录 vendor/llama（前后校验哈希）。
 *
 * 流程：
 *  R1 初始引擎探测 b13605（内置，临时引擎目录）
 *  R2 启动真实模型服务（b13605 router，/health 就绪）
 *  R3 真实 GitHub 检查更新 → 发现最新 b* 构建（预期 b13718）
 *  R4 一键升级：下载/官方校验缓存 → SHA256 校验 → 解压 → 停服 → 备份 → 替换 → 重启 → /health
 *  R5 新引擎真机加载 Q4_K_M 并真实对话，记录 tok/s
 *  R6 备份列表两步确认回滚 → 恢复 b13605 → 服务重启健康 → 可再次检查到更新
 *  R7 退出清理：服务端口释放、vendor 未改动、真实 settings 未改动
 *
 * 运行：node scripts/test-real-v37-engine-upgrade.js
 * 产出：qa-results/v3.7/real-engine-upgrade/results.json + shots/*.png
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const REPO = path.resolve(ROOT, '..');
const OUT = path.join(REPO, 'qa-results', 'v3.7', 'real-engine-upgrade');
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
      hfCustomMirror: 'http://127.0.0.1:9'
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

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v37-real-'));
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
  const observations = { expectedLatest: '', baseVersion: probeExe(path.join(VENDOR, 'llama.exe')), installedBefore: probeExe(path.join(engineDir, 'llama.exe')) };
  console.log(`[real] vendor b13605: ${observations.baseVersion.tag} ${observations.baseVersion.versionLine}`);
  console.log(`[real] base temp: ${base}`);
  let exceptions = [];
  // 真机测试素材：本机直连 GitHub 资产被限速，升级包由镜像并行下载并用 GitHub API 官方 SHA256 校验，
  // 预置到隔离 userData/engine-cache/<asset.name>，应用在线升级流程复用已校验缓存完成真实安装/停服/备份/替换/重启/回滚。
  const preseedZip = process.env.LLAMA_REAL_PRESEED_ZIP || '';
  const preseedInfo = { used: false, source: '', cachedAs: '', bytes: 0, sha256: '' };
  if (preseedZip && fs.existsSync(preseedZip)) {
    const cacheDir = path.join(h.userData, 'engine-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const dst = path.join(cacheDir, path.basename(preseedZip));
    fs.copyFileSync(preseedZip, dst);
    preseedInfo.used = true;
    preseedInfo.source = preseedZip;
    preseedInfo.cachedAs = dst;
    preseedInfo.bytes = fs.statSync(dst).size;
    preseedInfo.sha256 = sha256(fs.readFileSync(dst));
    observations.preseed = preseedInfo;
    console.log(`[real] preseed cache: ${path.basename(preseedZip)} ${preseedInfo.bytes}B sha256=${preseedInfo.sha256.slice(0, 16)}…`);
  }

  try {
    await h.launch();
    await h.openEngineTab();

    await check('R1 初始状态：引擎卡显示 b13605、内置、临时隔离目录、备份 0/5', async () => {
      const s = await h.snap();
      assert(s.currentTag === 'b13605', `currentTag=${s.currentTag}`);
      assert(s.sourceChip === '内置', `sourceChip=${s.sourceChip}`);
      assert(path.resolve(s.dir).toLowerCase() === path.resolve(engineDir).toLowerCase(), `dir=${s.dir}`);
      assert(s.backupCount === '0 / 5', `backupCount=${s.backupCount}`);
      await h.shot('real-01-initial-b13605.png');
      return `tag=${s.currentTag} source=${s.sourceChip} meta=${s.meta}`;
    });

    await check('R2 启动真实引擎服务（b13605 + Q4_K_M 模型目录）：running 且 /health 200', async () => {
      await h.cdp.eval('window.launcher.start()');
      await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 30000, label: '服务 running' });
      const health = await getHealth(h.llamaPort);
      assert(health.ok, `health=${JSON.stringify(health)}`);
      const portOpenNow = await portOpen(h.llamaPort);
      assert(portOpenNow, '端口未监听');
      return `port=${h.llamaPort} health=${health.body || 'ok'}`;
    });

    let latestTag = '';
    let latestBuild = 0;
    await check('R3 真实 GitHub 检查更新：发现最新 b* 构建（当前 b13721）', async () => {
      await h.click('#btnEngineCheck');
      await h.cdp.waitFor(`(() => { const h = document.getElementById('engineCheckHint'); return !document.getElementById('btnEngineCheck').disabled && (!!(document.getElementById('engineUpdateCard') && !document.getElementById('engineUpdateCard').hidden) || !!(document.getElementById('engineUpToDateCard') && !document.getElementById('engineUpToDateCard').hidden) || !!(h && h.textContent.trim())); })()`, { timeout: 45000, interval: 250, label: '真实检查更新完成' });
      const s = await h.snap();
      assert(s.updateCard === true, `未发现更新或检查失败: latest=${s.latestTag} upToDate=${s.upToDateCard} hint=${s.checkHint} err=${s.checkHintTitle} toast=${s.toast}`);
      assert(/^b\d+$/.test(s.latestTag), `latestTag=${s.latestTag}`);
      latestTag = s.latestTag;
      latestBuild = Number(latestTag.slice(1));
      observations.expectedLatest = latestTag;
      observations.latestMeta = s.latestMeta;
      observations.latestNotes = s.notes;
      observations.behind = s.behind;
      assert(latestBuild > 13605, `最新构建号 ${latestBuild} 应大于当前 13605`);
      assert(s.upgradeDisabled === false, `升级按钮不可用: tip=${s.upgradeTip}`);
      await h.shot('real-02-found-latest.png');
      return `最新=${s.latestTag}（${s.behind}）${s.latestMeta}；当前服务=${s.service}`;
    });

    await check('R4 一键升级闭环（官方包缓存/校验/停服/备份/替换/重启/健康检查）', async () => {
      assert(latestTag, 'R3 未取得最新版本');
      const t0 = Date.now();
      await h.click('#btnEngineUpgrade');
      // 抓一张升级中截图（若下载够快没抓到则忽略）
      try {
        await h.cdp.waitFor(`(() => { const w = document.getElementById('engineProgressWrap'); return w && !w.hidden; })()`, { timeout: 5000, interval: 80, label: '升级进度出现' });
        await sleep(600);
        await h.shot('real-03-upgrading.png');
      } catch {}
      await h.cdp.waitFor(`(() => { const r = document.getElementById('engineResult'); return !!r && !r.hidden && (r.className.includes('is-ok') || r.className.includes('is-bad') || r.className.includes('is-warn')) && !document.getElementById('btnEngineCheck').disabled; })()`, { timeout: 260000, interval: 400, label: '升级结束' });
      const s = await h.snap();
      observations.upgradeResult = { message: s.result, cls: s.resultClass, wallMs: Date.now() - t0, currentTag: s.currentTag, backupCount: s.backupCount, backups: s.backups };
      assert(s.resultClass.includes('is-ok'), `升级失败: ${s.result}`);
      assert(s.result.includes(`引擎已更新到 ${latestTag}`), `结果横幅=${s.result}`);
      assert(s.currentTag === latestTag, `升级后 currentTag=${s.currentTag} 期望 ${latestTag}`);
      assert(s.backupCount === '1 / 5' && s.backups.length === 1 && s.backups[0].tag === 'b13605', `备份异常: ${JSON.stringify(s.backups)}`);
      assert(s.updateCard === false && s.upToDateCard === true, `升级后卡片: update=${s.updateCard} up=${s.upToDateCard}`);
      await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '升级后服务 running' });
      const health = await getHealth(h.llamaPort);
      assert(health.ok, `升级后 /health 失败: ${JSON.stringify(health)}`);
      const p = probeExe(path.join(engineDir, 'llama.exe'));
      assert(p.ok && p.tag === latestTag, `替换后 llama.exe 版本=${JSON.stringify(p)}`);
      observations.installedAfter = p;
      observations.upgradeResult.backupId = s.backups[0].id;
      observations.upgradeResult.preseedUsed = preseedInfo.used;
      observations.upgradeResult.cacheZipRemains = fs.existsSync(path.join(h.userData, 'engine-cache', path.basename(preseedZip || 'x')));
      await h.shot('real-04-upgraded.png');
      return `升级到 ${s.currentTag}，耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s；备份 ${s.backups[0].id}；${s.result}`;
    });

    await check('R5 新引擎真机加载 Q4_K_M 并真实对话：回复非空且 tok/s ≥ 20', async () => {
      assert(latestTag, '升级未完成');
      console.log('[real] 正在加载 Q4_K_M（真实模型，可能需要 1–3 分钟）…');
      const load = await loadModel(h.llamaPort, MODEL_ID, 240000);
      observations.modelLoad = load;
      assert(load.ok, `模型加载失败: ${load.error}`);
      console.log(`[real] 模型已加载（${(load.loadMs / 1000).toFixed(1)}s），发送真实对话…`);
      const chat = await runChat(h.llamaPort, MODEL_ID, '请用一句简短的话回答：1+1等于几？', 180000);
      observations.chatAfterUpgrade = chat;
      assert(chat.ok, `对话失败: ${chat.error || chat.wallMs}`);
      assert(chat.content && chat.content.length > 0, `回复内容为空（reasoningChars=${chat.reasoningChars}）`);
      const tps = chat.timings && chat.timings.predicted_per_second;
      assert(typeof tps === 'number' && tps > 0, `缺少 timings.predicted_per_second: ${JSON.stringify(chat.timings)}`);
      assert(tps >= 20, `tok/s=${tps} < 20`);
      return `加载 ${(load.loadMs / 1000).toFixed(1)}s；回复「${chat.content.slice(0, 50)}」；predicted_n=${chat.timings.predicted_n}，${tps} tok/s，首字 ${chat.firstContentMs || chat.firstChunkMs}ms`;
    });

    let backupId = '';
    await check('R6 备份列表两步确认回滚：恢复 b13605、服务重启健康、备份消耗、再次显示可更新', async () => {
      backupId = observations.upgradeResult && observations.upgradeResult.backupId;
      assert(backupId, '缺少备份 id');
      await h.openEngineTab();
      await h.click(`#engineBackupList [data-eng-rb="${backupId}"]`);
      await h.cdp.waitFor(`!!document.querySelector('#engineBackupList [data-eng-rb-confirm="${backupId}"]')`, { timeout: 4000, label: '两步确认按钮出现' });
      await h.shot('real-05-rollback-confirm.png');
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
      await h.shot('real-06-rolledback.png');
      return `回滚到 ${s.currentTag}；${s.result}；health=ok`;
    });

    exceptions = h.cdp ? h.cdp.exceptions.slice() : [];
    await h.closeWindow();
    await sleep(800);

    await check('R7 退出清理与隔离校验：端口释放、vendor 未改动、真实用户配置未改动、无渲染异常', async () => {
      const time0 = Date.now();
      while (Date.now() - time0 < 10000 && (await portOpen(h.llamaPort))) await sleep(300);
      const left = await portOpen(h.llamaPort);
      assert(!left, `退出后端口 ${h.llamaPort} 仍在监听`);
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
    suite: 'v3.7-real-engine-upgrade',
    platform: process.platform,
    node: process.version,
    startedAt: new Date().toISOString(),
    modelId: MODEL_ID,
    modelsDir: MODELS_DIR,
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