'use strict';
/**
 * v3.8 升级后多轮长回答 tok/s 回归（b13605 vs b13721，真实 Q4_K_M 模型，隔离引擎副本/USERDATA）
 *
 * 隔离：临时 userData + 临时引擎目录（b13605 从 vendor 复制；b13721 从已校验 zip 解压到临时目录）；
 * 只读使用真实模型目录 D:/AISHEN/Model/Q4_K_M；不写入真实 settings.json，不修改 vendor/llama。
 *
 * 流程：每个引擎依次通过真实 Electron 应用启动服务（ctxSize=16384、mmap+mlock、单槽），
 *      加载 Q4_K_M 后连续 4 轮长回答（max_tokens=640），记录首字延迟、predicted_n、
 *      predicted_per_second、prompt_n、回复长度；比对两版本稳态（第 2–4 轮）平均 tok/s，
 *      目标：b13721 稳态 ≥ 20 tok/s 且相对 b13605 无明显回退（跌幅 ≤ 15% 记为通过，否则记录诊断）。
 *
 * 运行：node scripts/test-real-v38-tokps-regression.js
 * 产出：qa-results/v3.8/tokps-regression/results.json + shots/*.png
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const REPO = path.resolve(ROOT, '..');
const OUT = path.join(REPO, 'qa-results', 'v3.8', 'tokps-regression');
const SHOTS = path.join(OUT, 'shots');
const ELECTRON_BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const VENDOR = path.join(ROOT, 'vendor', 'llama');
const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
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
      maxTokens: 640,
      ctxSize: 16384,
      parallelSlots: 1,
      flashAttn: 'on',
      kvCacheType: 'f16',
      loadMode: 'mmap+mlock',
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


const PROMPTS = [
  '请写一篇约 500 字的科普短文，主题是：为什么分布式系统需要幂等设计。要求结构清晰、包含至少两个实际例子。',
  '请用约 500 字详细解释：在日常工作中如何系统地排查一次网络变慢问题？请给出分层步骤和判断依据。',
  '请构思一个约 500 字的短篇科幻故事开头：一名工程师在深夜维护本地 AI 服务时，发现日志里出现了来自未来的时间戳。',
  '请写一份约 500 字的项目复盘：团队将本地大模型引擎从 b13605 升级到新版后，如何验证推理性能没有回退。包含指标、方法、风险。'
];

async function runChatLong(port, prompt, maxTokens = 640, maxWallMs = 300000) {
  const body = {
    model: MODEL_ID,
    messages: [{ role: 'user', content: prompt }],
    stream: true,
    temperature: 0.7,
    top_p: 0.95,
    top_k: 20,
    repeat_penalty: 1.05,
    max_tokens: maxTokens,
    // 与应用 thinkingLevel=off 时的真实请求一致：只出正文，不生成思考 token
    chat_template_kwargs: { enable_thinking: false }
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
    return { ok: false, error: `对话请求失败: ${e.message || e}`, wallMs: Date.now() - t0 };
  } finally {
    clearTimeout(timer);
  }
  const wallMs = Date.now() - t0;
  const tps = timings && typeof timings.predicted_per_second === 'number' ? Math.round(timings.predicted_per_second * 10) / 10 : 0;
  return {
    ok: true,
    wallMs,
    firstChunkMs,
    firstContentMs,
    finishReason,
    contentChars: content.trim().length,
    reasoningChars: reasoning.length,
    contentPreview: content.trim().slice(0, 70),
    timings: timings
      ? {
          prompt_n: timings.prompt_n,
          prompt_per_second: timings.prompt_per_second && Math.round(timings.prompt_per_second * 10) / 10,
          predicted_n: timings.predicted_n,
          predicted_per_second: tps
        }
      : null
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

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v38-tokps-'));
  const vendorBefore = dirFingerprint(VENDOR);
  const realSettingsPath = path.join(process.env.APPDATA || '', 'Llama 启动台', 'settings.json');
  let realBefore = { exists: false };
  try {
    realBefore = fs.existsSync(realSettingsPath)
      ? { size: fs.statSync(realSettingsPath).size, mtimeMs: Math.round(fs.statSync(realSettingsPath).mtimeMs), sha256: sha256(fs.readFileSync(realSettingsPath)) }
      : { exists: false };
  } catch {}

  const zip13721 = path.join(REPO, 'qa-results', 'v3.7', 'real-engine-upgrade', 'cache', 'llama-b13721-bin-win-vulkan-x64.zip');
  const observations = {
    modelId: MODEL_ID,
    modelsDir: MODELS_DIR,
    configuredCtxSize: 16384,
    loadMode: 'mmap+mlock',
    parallelSlots: 1,
    maxTokensPerRound: 640,
    zip13721: { path: zip13721, exists: fs.existsSync(zip13721), bytes: fs.existsSync(zip13721) ? fs.statSync(zip13721).size : 0, sha256: fs.existsSync(zip13721) ? sha256(fs.readFileSync(zip13721)) : '' },
    baseline: null,
    after: null,
    comparison: null
  };
  let exceptionsAll = [];

  const waitPortClosed = async (port, ms = 12000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms && (await portOpen(port))) await sleep(300);
    return !(await portOpen(port));
  };

  async function measureEngine(label, tag, engineDir) {
    const runBase = path.join(base, label);
    fs.mkdirSync(runBase, { recursive: true });
    const h = new Harness({ base: runBase, engineDir });
    const out = { tag, engineDirProbe: probeExe(path.join(engineDir, 'llama.exe')), load: null, rounds: [], steadyAvg: 0, allAvg: 0, exceptions: [], port: 0 };
    try {
      await h.launch();
      out.port = h.llamaPort;
      console.log(`[tokps] ${label} 引擎=${out.engineDirProbe.tag}，启动服务 port=${h.llamaPort}…`);
      await h.openEngineTab();
      const s0 = await h.snap();
      assert(s0.currentTag === tag, `${label} 当前引擎应为 ${tag}: ${s0.currentTag}`);
      await h.shot(`${label}-01-engine-${tag}.png`);
      await h.cdp.eval('window.launcher.start()');
      await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 30000, label: `${label} 服务 running` });
      const health = await getHealth(h.llamaPort);
      assert(health.ok, `${label} /health 失败: ${JSON.stringify(health)}`);
      await h.shot(`${label}-02-service-running.png`);

      console.log(`[tokps] ${label} 加载模型 ${MODEL_ID}（真实模型，可能需要 1–3 分钟）…`);
      const load = await loadModel(h.llamaPort, MODEL_ID, 300000);
      out.load = load;
      assert(load.ok, `${label} 模型加载失败: ${load.error}`);
      console.log(`[tokps] ${label} 模型已加载 ${(load.loadMs / 1000).toFixed(1)}s，等待 3s 稳定后开始 ${PROMPTS.length} 轮长回答…`);
      await sleep(3000);
      await h.shot(`${label}-03-model-loaded.png`);

      for (let i = 0; i < PROMPTS.length; i++) {
        const r = await runChatLong(h.llamaPort, PROMPTS[i], observations.maxTokensPerRound);
        const rec = { round: i + 1, prompt: PROMPTS[i], ok: r.ok, error: r.error, wallMs: r.wallMs, firstChunkMs: r.firstChunkMs, firstContentMs: r.firstContentMs, contentChars: r.contentChars, reasoningChars: r.reasoningChars, contentPreview: r.contentPreview, finishReason: r.finishReason, timings: r.timings };
        out.rounds.push(rec);
        console.log(`[tokps] ${label} 第 ${i + 1}/${PROMPTS.length} 轮: ok=${r.ok} ${r.timings ? `${r.timings.predicted_per_second} tok/s` : ''} predicted_n=${r.timings && r.timings.predicted_n} 首字=${r.firstContentMs}ms 字数=${r.contentChars} wall=${(r.wallMs / 1000).toFixed(1)}s${r.error ? ' err=' + r.error : ''}`);
        assert(r.ok, `${label} 第 ${i + 1} 轮对话失败: ${r.error || r.wallMs}`);
        assert(r.timings && r.timings.predicted_n > 0 && r.timings.predicted_per_second > 0, `${label} 第 ${i + 1} 轮缺少 timings: ${JSON.stringify(r.timings)}`);
        assert(r.contentChars > 0, `${label} 第 ${i + 1} 轮回复为空（reasoningChars=${r.reasoningChars}）`);
      }
      const tpsList = out.rounds.map((r) => r.timings.predicted_per_second);
      const steady = tpsList.slice(1);
      out.steadyAvg = Math.round((steady.reduce((a, b) => a + b, 0) / steady.length) * 10) / 10;
      out.allAvg = Math.round((tpsList.reduce((a, b) => a + b, 0) / tpsList.length) * 10) / 10;
      out.minSteady = Math.min(...steady);
      out.maxSteady = Math.max(...steady);
      await h.shot(`${label}-04-rounds-done.png`);
    } finally {
      try {
        if (h.cdp && h.proc && h.proc.exitCode === null) {
          out.exceptions = h.cdp.exceptions.slice();
          await h.cdp.eval('window.launcher.stop()').catch(() => {});
          await h.cdp.waitFor('document.body.dataset.service === "stopped"', { timeout: 12000 }).catch(() => {});
          await sleep(500);
        }
      } catch {}
      const port = h.llamaPort;
      await h.closeWindow().catch(() => {});
      await waitPortClosed(port, 10000);
      await sleep(2500);
    }
    return out;
  }

  try {
    await check('T1 b13605 基线：加载 Q4_K_M，连续 4 轮长回答，记录 tok/s/首字/上下文 token', async () => {
      const engineDir = path.join(base, 'engine13605');
      fs.cpSync(VENDOR, engineDir, { recursive: true });
      const m = await measureEngine('b13605', 'b13605', engineDir);
      observations.baseline = m;
      exceptionsAll = exceptionsAll.concat(m.exceptions || []);
      assert(m.steadyAvg >= 20, `b13605 稳态 tok/s=${m.steadyAvg} < 20`);
      return `加载 ${(m.load.loadMs / 1000).toFixed(1)}s；各轮 tok/s=${m.rounds.map((r) => r.timings.predicted_per_second).join('/')}；稳态均值=${m.steadyAvg}；最低=${m.minSteady}；首字=${m.rounds.map((r) => r.firstContentMs || r.firstChunkMs || '-').join('/')}ms；predicted_n=${m.rounds.map((r) => r.timings.predicted_n).join('/')}`;
    });

    await check('T2 b13721 升级版：加载 Q4_K_M，连续 4 轮长回答，稳态 tok/s ≥ 20 且相对 b13605 跌幅 ≤ 15%', async () => {
      assert(observations.zip13721.exists, `缺少 b13721 zip: ${zip13721}`);
      const engineDir = path.join(base, 'engine13721');
      fs.mkdirSync(engineDir, { recursive: true });
      execFileSync(TAR, ['-xf', zip13721, '-C', engineDir], { windowsHide: true, timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'] });
      assert(fs.existsSync(path.join(engineDir, 'llama.exe')) && fs.existsSync(path.join(engineDir, 'llama-server.exe')), 'b13721 解压缺少引擎文件');
      const m = await measureEngine('b13721', 'b13721', engineDir);
      observations.after = m;
      exceptionsAll = exceptionsAll.concat(m.exceptions || []);
      const b = observations.baseline;
      const deltaPct = b && b.steadyAvg ? Math.round(((m.steadyAvg - b.steadyAvg) / b.steadyAvg) * 1000) / 10 : null;
      observations.comparison = {
        baselineSteadyAvg: b ? b.steadyAvg : null,
        afterSteadyAvg: m.steadyAvg,
        deltaPct,
        baselineRounds: b ? b.rounds.map((r) => r.timings.predicted_per_second) : [],
        afterRounds: m.rounds.map((r) => r.timings.predicted_per_second),
        targetPass: m.steadyAvg >= 20,
        regressionPass: deltaPct === null ? false : deltaPct >= -15
      };
      assert(m.steadyAvg >= 20, `b13721 稳态 tok/s=${m.steadyAvg} < 20（各轮 ${m.rounds.map((r) => r.timings.predicted_per_second).join('/')}）`);
      assert(deltaPct === null || deltaPct >= -15, `b13721 稳态 ${m.steadyAvg} 相比 b13605 ${b.steadyAvg} 回退 ${deltaPct}% 超过 15%`);
      return `加载 ${(m.load.loadMs / 1000).toFixed(1)}s；各轮 tok/s=${m.rounds.map((r) => r.timings.predicted_per_second).join('/')}；稳态均值=${m.steadyAvg}；最低=${m.minSteady}；相对 b13605 ${deltaPct >= 0 ? '+' : ''}${deltaPct}%；首字=${m.rounds.map((r) => r.firstContentMs || r.firstChunkMs || '-').join('/')}ms`;
    });

    await check('T3 隔离校验：vendor 引擎未改动、真实用户 settings 未改动、渲染进程无异常', async () => {
      const vendorAfter = dirFingerprint(VENDOR);
      assert(JSON.stringify(vendorBefore) === JSON.stringify(vendorAfter), `vendor/llama 被改动: ${JSON.stringify(vendorBefore)} → ${JSON.stringify(vendorAfter)}`);
      let realAfter = { exists: false };
      try {
        realAfter = fs.existsSync(realSettingsPath)
          ? { size: fs.statSync(realSettingsPath).size, mtimeMs: Math.round(fs.statSync(realSettingsPath).mtimeMs), sha256: sha256(fs.readFileSync(realSettingsPath)) }
          : { exists: false };
      } catch {}
      assert(JSON.stringify(realBefore) === JSON.stringify(realAfter), '真实用户 settings.json 被改动');
      assert(exceptionsAll.length === 0, `渲染进程异常: ${exceptionsAll.slice(0, 3).join(' | ')}`);
      return `vendor 未变；真实配置未变；exceptions=0`;
    });
  } catch (e) {
    console.error('[tokps] 致命错误:', e && e.stack ? e.stack : e);
    results.push({ name: 'FATAL', status: 'failed', detail: e && e.stack ? e.stack : String(e) });
  } finally {
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {}
  }

  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.filter((r) => r.status === 'failed').length;
  const out = { suite: 'v3.8-real-tokps-regression', platform: process.platform, node: process.version, startedAt: new Date().toISOString(), passed, failed, total: results.length, observations, results };
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(out, null, 2));
  console.log(`\n[tokps] ${passed}/${results.length} passed, ${failed} failed → ${path.join(OUT, 'results.json')}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('[tokps] fatal:', e && e.stack ? e.stack : e);
  process.exit(1);
});
