'use strict';
/**
 * v3.6.0 回归第 3 步：运行参数 TC-RP-002 / TC-RP-003 / TC-RP-005 / TC-RP-006（含 TC-RP-001 复核）
 * Session A：隔离 userData + 随机端口 Mock 服务（被客户端接管，external adopted，无真实子进程）
 *   - TC-RP-003 本机性能参考三档模型体积（4.7GB / 24GB / 34GB 稀疏 GGUF，真实 probeHardware）
 *   - TC-RP-002 抽屉混合非法保存、逐项越界 UI 拒绝、主进程 IPC 越界拒绝、合法边界逐项保存
 *   - TC-RP-006 UI：physicalCores=8 下 threads=8 允许保存、threads=9 拦截
 * Session B：隔离 userData + 真实 llama.exe serve 子进程（router 模式，--models-dir 指向 2MB 假 GGUF）
 *   - TC-RP-005 预设「深度思考」「极速秒回」回填；仅采样参数保存 serverChanged=false 不重启；
 *              ctxSize / threads 保存 serverChanged=true 真实重启且新命令行生效
 * 不触碰真实 userData、真实 settings、9931 服务。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const QAROOT = path.resolve(ROOT, '..', 'qa-results', 'v3.6.0', 'e2e-rp');
const SHOTS = path.join(QAROOT, 'shots');
const ELECTRON_BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GiB = 1073741824;

const QWEN4_TEMPLATE = `{%- set reasoning_effort = reasoning_effort | default(none) -%}
{%- if reasoning_effort is none -%}{%- set reasoning_effort = 'high' -%}{%- endif -%}
{{ reasoning_effort }}`;

function strField(s) {
  const b = Buffer.from(String(s), 'utf8');
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(b.length));
  return Buffer.concat([len, b]);
}
function kvString(key, value) {
  const type = Buffer.alloc(4);
  type.writeUInt32LE(8);
  return Buffer.concat([strField(key), type, strField(value)]);
}
function writeFakeGguf(fp, { name, arch, template, sizeBytes }) {
  const sizePad = Buffer.alloc(2 * 1024 * 1024, 0);
  const header = Buffer.alloc(24);
  header.write('GGUF', 0, 'ascii');
  header.writeUInt32LE(3, 4);
  header.writeBigUInt64LE(0n, 8);
  header.writeBigUInt64LE(3n, 16);
  const kvs = [kvString('general.architecture', arch), kvString('general.name', name), kvString('tokenizer.chat_template', template)];
  fs.writeFileSync(fp, Buffer.concat([header, ...kvs, sizePad]));
  if (sizeBytes && sizeBytes > 2 * 1024 * 1024) fs.truncateSync(fp, sizeBytes); // NTFS 稀疏文件：逻辑体积大、几乎不占磁盘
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

function startMockServer(port, state) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, `http://127.0.0.1:${port}`);
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'GET' && u.pathname === '/health') return sendJson(200, { status: 'ok' });
    if (req.method === 'GET' && u.pathname === '/v1/models') {
      const data = Object.entries(state.models).map(([id, st]) => ({
        id,
        object: 'model',
        created: 1700000000,
        owned_by: 'mock',
        status: { value: st },
        architecture: { input_modalities: ['text', 'image'] },
        meta: { n_ctx: 16384 }
      }));
      return sendJson(200, { object: 'list', data });
    }
    if (req.method === 'GET' && (u.pathname === '/props' || u.pathname === '/v1/props')) {
      return sendJson(200, { default_generation_settings: { n_ctx: 16384 } });
    }
    if (req.method === 'POST' && (u.pathname === '/models/load' || u.pathname === '/models/unload')) {
      req.resume();
      return sendJson(200, { success: true });
    }
    if (req.method === 'GET' && u.pathname === '/api/tags') return sendJson(200, { models: [] });
    sendJson(404, { error: { message: 'mock route not found: ' + u.pathname } });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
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
        if (!/Failed to load resource|ERR_CONNECTION_REFUSED|net::ERR_|status of 400|status of 404|status of 500|Failed to fetch/i.test(txt)) this.consoleErrors.push(txt);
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
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
        timer
      });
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
    await sleep(220);
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(r.data, 'base64'));
    return filePath;
  }
  close() { try { this.ws.close(); } catch {} }
}

class Harness {
  constructor({ tag, models, largeModels = {}, extraSettings = {} }) {
    this.tag = tag;
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v36-rp-'));
    this.userData = path.join(this.base, 'userData');
    this.modelsDir = path.join(this.base, 'models');
    fs.mkdirSync(this.userData, { recursive: true });
    fs.mkdirSync(this.modelsDir, { recursive: true });
    for (const name of models) {
      writeFakeGguf(path.join(this.modelsDir, `${name}.gguf`), { name, arch: 'qwen4', template: QWEN4_TEMPLATE, sizeBytes: largeModels[name] || 0 });
    }
    this.extraSettings = extraSettings || {};
    this.mockState = {
      models: Object.fromEntries(models.map((n) => [n, 'loaded'])),
      requests: [],
      completionRequests: [],
      loadRequests: []
    };
    this.cdp = null;
    this.proc = null;
    this.llamaPort = 0;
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
      maxTokens: 256,
      ctxSize: 16384,
      parallelSlots: 1,
      flashAttn: 'on',
      kvCacheType: 'f16',
      threads: -1,
      thinkingLevel: 'off',
      systemPrompt: '',
      hfRoute: 'custom',
      hfCustomMirror: 'http://127.0.0.1:9',
      ...this.extraSettings
    };
    fs.writeFileSync(path.join(this.userData, 'settings.json'), JSON.stringify(settings, null, 2));
  }
  readSettingsFile() {
    return fs.readFileSync(path.join(this.userData, 'settings.json'), 'utf8');
  }
  async launch() {
    this.llamaPort = await getFreePort();
    this.writeSettings();
    const portFile = path.join(this.userData, 'DevToolsActivePort');
    try { if (fs.existsSync(portFile)) fs.unlinkSync(portFile); } catch {}
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    this.proc = spawn(ELECTRON_BIN, [ROOT, `--user-data-dir=${this.userData}`, '--remote-debugging-port=0', '--no-first-run'], {
      cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    this.proc.stderr.on('data', (b) => { stderr += b.toString('utf8'); });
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
            if (page && page.webSocketDebuggerUrl) { wsUrl = page.webSocketDebuggerUrl; break; }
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
    await this.cdp.waitFor('!!window.launcher && !!document.getElementById("navChat")', { timeout: 20000, label: `${this.tag} 首屏就绪` });
    await sleep(500);
    await this.cdp.eval(`(() => { const b = document.getElementById('btnUpdateLater'); if (b) b.click(); return true; })()`);
  }
  async closeWindow() {
    if (this.cdp) {
      try { await this.cdp.eval('window.launcher.win.close(), true'); } catch {}
      this.cdp.close();
      this.cdp = null;
    }
    if (this.proc && this.proc.exitCode === null) {
      await sleep(800);
      try { execFileSync('taskkill', ['/pid', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      await sleep(350);
    }
  }
  async cleanup() {
    await this.closeWindow();
    try { fs.rmSync(this.base, { recursive: true, force: true }); } catch {}
  }
  async click(sel) {
    const r = await this.cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return 'MISSING'; el.click(); return 'OK'; })()`);
    assert(r === 'OK', `点击失败，找不到元素 ${sel}`);
  }
  async setInput(sel, value) {
    await this.cdp.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) throw new Error('missing input ' + ${JSON.stringify(sel)});
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
  }
}

function getProcessCommandLine(pid) {
  try {
    const out = execFileSync('powershell', [
      '-NoProfile', '-Command',
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`
    ], { encoding: 'utf8', timeout: 8000 });
    return String(out || '').trim();
  } catch {
    return '';
  }
}

async function pressEsc(h) {
  await h.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await h.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await sleep(180);
}

async function pickModel(h, id) {
  const visible = await h.cdp.eval(`!document.getElementById('btnModelPicker').hidden`);
  if (!visible) return;
  await h.cdp.eval(`(() => { const m = document.getElementById('modelMenu'); if (m && m.hidden) document.getElementById('btnModelPicker').click(); return true; })()`);
  await h.cdp.waitFor(`!document.getElementById('modelMenu').hidden && !!document.querySelector('.m-item[data-model=${JSON.stringify(id)}]')`, { timeout: 8000, label: `模型菜单出现 ${id}` });
  await h.click(`.m-item[data-model=${JSON.stringify(id)}]`);
  await sleep(250);
}

const RP_SNAP = `(() => {
  const g = (id) => { const el = document.getElementById(id); return el ? String(el.value) : null; };
  const txt = (id) => { const el = document.getElementById(id); return el ? (el.textContent || '') : null; };
  const cls = (id, c) => { const el = document.getElementById(id); return !!(el && el.classList.contains(c)); };
  const perf = document.getElementById('rpPerfNote');
  const toast = document.getElementById('toast');
  return {
    open: !document.getElementById('runParamsDrawer').hidden,
    values: {
      ctx: g('rpCtx'), gpuLayers: g('rpGpuLayers'), parallelSlots: g('rpParallelSlots'), flashAttn: g('rpFlashAttn'),
      kvCacheType: g('rpKvCacheType'), threads: g('rpThreads'), temp: g('rpTemp'), topP: g('rpTopP'), topK: g('rpTopK'),
      repeatPenalty: g('rpRepeatPenalty'), maxTokens: g('rpMaxTokens'), thinkingLevel: g('rpThinkingLevel')
    },
    tempVal: txt('rpTempVal'),
    status: txt('rpStatusMsg'), statusErr: cls('rpStatusMsg', 'is-err'),
    saveLabel: (document.getElementById('btnRpSave') || {}).textContent || '', serverChanged: (document.getElementById('btnRpSave') || {}).dataset ? document.getElementById('btnRpSave').dataset.serverChanged : null,
    tip: txt('rpThreadsTip'), tipWarn: cls('rpThreadsTip', 'is-warn'),
    perfHidden: perf ? !!perf.hidden : null, perfText: perf ? (perf.textContent || '') : null,
    toast: toast ? (toast.textContent || '') : '', toastShow: cls('toast', 'is-show')
  };
})()`;
const snap = (h) => h.cdp.eval(RP_SNAP);

async function openDrawer(h) {
  const already = await h.cdp.eval(`!document.getElementById('runParamsDrawer').hidden`);
  if (!already) {
    await h.click('#btnRunParams');
    await h.cdp.waitFor(`!document.getElementById('runParamsDrawer').hidden`, { timeout: 5000, label: '运行参数抽屉打开' });
  }
  await h.cdp.waitFor(`/物理核心\\s*\\d+\\s*核/.test(document.getElementById('rpThreadsTip').textContent)`, { timeout: 10000, label: '硬件物理核心数探测完成' });
  await sleep(160);
}
async function closeDrawer(h) {
  const open = await h.cdp.eval(`!document.getElementById('runParamsDrawer').hidden`);
  if (!open) return;
  await h.click('#btnRpCancel');
  await h.cdp.waitFor(`document.getElementById('runParamsDrawer').hidden`, { timeout: 3000, label: '运行参数抽屉关闭' });
  await sleep(120);
}

const OUT = { results: [], observations: {}, failures: [] };
async function check(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    OUT.results.push({ name, status: 'passed', durationMs: Date.now() - t0, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
    console.log(`  ok  ${name}${detail ? ' — ' + (typeof detail === 'string' ? detail.slice(0, 300) : JSON.stringify(detail).slice(0, 300)) : ''}`);
  } catch (e) {
    OUT.results.push({ name, status: 'failed', durationMs: Date.now() - t0, detail: e.message || String(e) });
    OUT.failures.push({ name, error: e.message || String(e) });
    console.error(`  FAIL ${name}\n       ${e.message || e}`);
  }
}

// ============================== Session A ==============================
async function sessionA() {
  console.log('\n=== Session A：Mock 接管（TC-RP-003 / TC-RP-002 / TC-RP-006-UI） ===');
  const h = new Harness({
    tag: 'A',
    models: ['MockQwen4', 'RPSmall47', 'RPMid24', 'RPBig34'],
    largeModels: { RPSmall47: Math.round(4.7 * GiB), RPMid24: 24 * GiB, RPBig34: 34 * GiB }
  });
  let server = null;
  const obs = (OUT.observations.A = {});
  try {
    await h.launch();
    server = await startMockServer(h.llamaPort, h.mockState);
    await h.cdp.eval('window.launcher.start()');
    await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '接管 Mock 服务 running' });
    await sleep(500);
    const st0 = await h.cdp.eval('window.launcher.info()');
    obs.startState = { status: st0.state && st0.state.status, external: st0.state && st0.state.external, pid: st0.state && st0.state.pid };
    await h.click('#navChat');
    await sleep(250);
    await pickModel(h, 'MockQwen4');
    await pressEsc(h);
    await openDrawer(h);
    const firstSnap = await snap(h);
    obs.hwTip = firstSnap.tip;
    obs.hwPerf = firstSnap.perfText;
    await closeDrawer(h);

    // ---------- TC-RP-003 ----------
    await check('RP-003a 小模型 4.7GB：本机参考含显存/内存/物理核心，无 45–150 秒冷加载提示', async () => {
      await pickModel(h, 'RPSmall47');
      await pressEsc(h);
      await openDrawer(h);
      await h.cdp.waitFor(`document.getElementById('rpPerfNote').textContent.includes('参考模型体积 4.7GB')`, { timeout: 8000, label: 'rpPerfNote 体积 4.7GB' });
      const s = await snap(h);
      obs.noteSmall = { perfHidden: s.perfHidden, perfText: s.perfText, tip: s.tip };
      assert(!s.perfHidden, 'rpPerfNote 应可见');
      for (const k of ['本机参考', '参考模型体积 4.7GB', '显存 16GB', '内存 31.9GB', 'CPU 物理核心 8 核', '模型加载耗时主要取决于模型体积与硬盘读取速度']) {
        assert(s.perfText.includes(k), `rpPerfNote 应包含「${k}」: ${s.perfText}`);
      }
      assert(!s.perfText.includes('45–150 秒'), `4.7GB 小模型不应出现 45–150 秒提示: ${s.perfText}`);
      assert(!s.perfText.includes('模型体积接近或超过物理内存'), `4.7GB 小模型不应命中大模型分支: ${s.perfText}`);
      await h.cdp.shot(path.join(SHOTS, '01-rp003-note-4.7gb.png'));
      await closeDrawer(h);
      return `4.7GB 文本断言通过：${s.perfText.slice(0, 130)}…`;
    });

    await check('RP-003b 设计样本 24GB：按 0.9×31.9GB≈28.7GB 阈值判定不命中大模型分支（样本与阈值口径核实）', async () => {
      await pickModel(h, 'RPMid24');
      await pressEsc(h);
      await openDrawer(h);
      await h.cdp.waitFor(`document.getElementById('rpPerfNote').textContent.includes('参考模型体积 24.0GB')`, { timeout: 8000, label: 'rpPerfNote 体积 24.0GB' });
      const s = await snap(h);
      obs.noteMid = { perfHidden: s.perfHidden, perfText: s.perfText };
      assert(s.perfText.includes('参考模型体积 24.0GB') && s.perfText.includes('显存 16GB') && s.perfText.includes('内存 31.9GB') && s.perfText.includes('CPU 物理核心 8 核'), `24GB 基础字段缺失: ${s.perfText}`);
      assert(!s.perfText.includes('45–150 秒'), `24GB 未超过 0.9×RAM(28.7GB)，按当前实现不应出现 45–150 秒提示: ${s.perfText}`);
      await h.cdp.shot(path.join(SHOTS, '02-rp003-note-24gb.png'));
      await closeDrawer(h);
      return '24GB 样本仅展示基础本机参考，未出现 45–150 秒提示（符合 size > ram×0.9 阈值）';
    });

    await check('RP-003c 大模型 34GB（>0.9×RAM）：出现 45–150 秒冷加载提示及 mmap/lazy auto/FA on/8 线程/关闭大内存程序建议', async () => {
      await pickModel(h, 'RPBig34');
      await pressEsc(h);
      await openDrawer(h);
      await h.cdp.waitFor(`document.getElementById('rpPerfNote').textContent.includes('参考模型体积 34.0GB')`, { timeout: 8000, label: 'rpPerfNote 体积 34.0GB' });
      const s = await snap(h);
      obs.noteBig = { perfHidden: s.perfHidden, perfText: s.perfText };
      for (const k of ['本机参考', '参考模型体积 34.0GB', '显存 16GB', '内存 31.9GB', 'CPU 物理核心 8 核', '模型体积接近或超过物理内存', '首次加载约 45–150 秒', 'mmap', 'lazy auto', 'Flash Attention on', '8 线程', '关闭游戏或大内存程序']) {
        assert(s.perfText.includes(k), `大模型分支文案缺少「${k}」: ${s.perfText}`);
      }
      await h.cdp.shot(path.join(SHOTS, '03-rp003-note-34gb.png'));
      await closeDrawer(h);
      return `34GB 大模型分支文案断言通过（${s.perfText.length} 字符）`;
    });

    // ---------- TC-RP-002 ----------
    await pickModel(h, 'MockQwen4');
    await pressEsc(h);
    await sleep(180);
    const beforeAll = h.readSettingsFile();

    await check('RP-002a 抽屉同时改 temperature=1.2(合法) + ctxSize=0.5(非法)：整包拒绝、中文错误、settings.json 逐字节不变', async () => {
      await openDrawer(h);
      await h.setInput('#rpTemp', '1.2');
      await h.setInput('#rpCtx', '0.5');
      await sleep(120);
      const pre = await snap(h);
      await h.click('#btnRpSave');
      await h.cdp.waitFor(`document.getElementById('rpStatusMsg').textContent.includes('上下文长度需为 0–1048576 的整数')`, { timeout: 3000, label: 'ctx=0.5 中文错误' });
      await sleep(200);
      const s = await snap(h);
      obs.mixedReject = { status: s.status, statusErr: s.statusErr, drawerOpen: s.open, tempLabel: s.tempVal };
      assert(s.open, '非法保存后抽屉应保持打开');
      assert(s.statusErr, 'rpStatusMsg 应带 is-err 样式');
      assert.equal(h.readSettingsFile(), beforeAll, '混合非法保存后 settings.json 必须逐字节不变');
      const info = await h.cdp.eval('window.launcher.info()');
      assert.equal(info.settings.temperature, 0.7, 'temperature 不应被部分写入');
      assert.equal(info.settings.ctxSize, 16384, 'ctxSize 应保持原值');
      await h.cdp.shot(path.join(SHOTS, '04-rp002-mixed-reject.png'));
      await closeDrawer(h);
      return `rpStatusMsg=${s.status}；drawerOpen=${s.open}；settings 字节一致；temperature 仍 0.7 / ctxSize 仍 16384`;
    });

    await check('RP-002b 抽屉内逐项越界输入：全部中文报错、不调用保存、settings.json 不变', async () => {
      const samples = [
        { id: 'ctxSize=0.5', sel: '#rpCtx', v: '0.5', expect: '上下文长度需为 0–1048576 的整数' },
        { id: 'gpuLayers=10000', sel: '#rpGpuLayers', v: '10000', expect: 'GPU 卸载层数' },
        { id: 'maxTokens=40000', sel: '#rpMaxTokens', v: '40000', expect: '单次最大回复长度需为 0–32768 的整数' },
        { id: 'threads=129', sel: '#rpThreads', v: '129', expect: 'CPU 线程数需为 -1（自动）或 1–128' },
        { id: 'topK=201', sel: '#rpTopK', v: '201', expect: 'Top-K 需为 0–200 的整数' },
        { id: 'parallelSlots=65（控件无 65 选项）', sel: '#rpParallelSlots', v: '65', expect: '并行槽位需为 1–64 或 -1' }
      ];
      const rows = [];
      for (const sp of samples) {
        await openDrawer(h);
        await h.setInput(sp.sel, sp.v);
        const actualVal = await h.cdp.eval(`String(document.querySelector(${JSON.stringify(sp.sel)}).value)`);
        await sleep(100);
        await h.click('#btnRpSave');
        await h.cdp.waitFor(`document.getElementById('rpStatusMsg').textContent.includes(${JSON.stringify(sp.expect)})`, { timeout: 3000, label: `UI 拒绝 ${sp.id}` });
        await sleep(150);
        const s = await snap(h);
        assert(s.open, `${sp.id}: 非法保存后抽屉应保持打开`);
        assert(h.readSettingsFile() === beforeAll, `${sp.id}: settings.json 不应被修改`);
        rows.push({ sample: sp.id, inputValue: sp.v, controlValueAfterSet: actualVal, status: s.status, statusErr: s.statusErr, drawerOpen: s.open, settingsUnchanged: true });
        await closeDrawer(h);
      }
      obs.uiOverRange = rows;
      return rows.map((r) => `${r.sample} → ${r.status}`).join(' | ');
    });

    await check('RP-002c 主进程校验（IPC）：越界与混合非法全部 ok=false + 字段中文错误 + settings.json 逐字节一致', async () => {
      const samples = [
        { id: 'ctxSize=0.5', patch: { ctxSize: 0.5 }, expect: '上下文长度需为 0–1048576 的整数' },
        { id: 'temperature=2.5', patch: { temperature: 2.5 }, expect: '温度需在 0–2 之间' },
        { id: 'topP=0', patch: { topP: 0 }, expect: 'Top P 需在 0.01–1 之间' },
        { id: 'parallelSlots=65', patch: { parallelSlots: 65 }, expect: '并发槽位需为 -1（自动）或 1–64 的整数' },
        { id: 'maxTokens=40000', patch: { maxTokens: 40000 }, expect: '单次最大回复 tokens 需为 0–32768 的整数' },
        { id: 'gpuLayers=10000', patch: { gpuLayers: 10000 }, expect: 'GPU 层数取值无效' },
        { id: 'threads=129', patch: { threads: 129 }, expect: '生成线程数需为 -1（自动）或 1–128 的整数' },
        { id: 'repeatPenalty=2.5', patch: { repeatPenalty: 2.5 }, expect: '重复惩罚需在 0.5–2 之间' },
        { id: 'topK=201', patch: { topK: 201 }, expect: 'Top K 需为 0–200 的整数' },
        { id: '混合 temperature=1.2 + ctxSize=0.5', patch: { temperature: 1.2, ctxSize: 0.5 }, expect: '上下文长度需为 0–1048576 的整数' },
        { id: '混合 temperature=1.2 + topP=0', patch: { temperature: 1.2, topP: 0 }, expect: 'Top P 需在 0.01–1 之间' }
      ];
      const rows = [];
      for (const sp of samples) {
        const before = h.readSettingsFile();
        const res = await h.cdp.eval(`window.launcher.updateSettings(${JSON.stringify(sp.patch)})`);
        const after = h.readSettingsFile();
        assert(res && res.ok === false, `${sp.id}: 应返回 ok=false，实际 ${JSON.stringify(res && res.ok)}`);
        assert(typeof res.message === 'string' && /[\u4e00-\u9fa5]/.test(res.message), `${sp.id}: 应返回中文错误，实际 ${res && res.message}`);
        assert(res.message.includes(sp.expect), `${sp.id}: 错误应含「${sp.expect}」，实际「${res.message}」`);
        assert.equal(after, before, `${sp.id}: settings.json 必须逐字节不变`);
        assert.equal(res.info.settings.temperature, 0.7, `${sp.id}: info.settings.temperature 应保持 0.7`);
        rows.push({ sample: sp.id, ok: res.ok, message: res.message, settingsUnchanged: after === before });
      }
      obs.ipcReject = rows;
      return `${rows.length} 个越界/混合样本全部被拒且错误文案匹配：${rows.map((r) => r.sample).join('、')}`;
    });

    await check('RP-002d 主进程校验（IPC）：8 个字段共 17 个合法边界值逐项保存成功并落盘，随后恢复默认', async () => {
      const defaults = { ctxSize: 16384, parallelSlots: 1, temperature: 0.7, topP: 0.95, topK: 20, repeatPenalty: 1.05, maxTokens: 256, threads: -1 };
      const boundaries = [
        { field: 'ctxSize', value: 0 }, { field: 'ctxSize', value: 1048576 },
        { field: 'parallelSlots', value: 1 }, { field: 'parallelSlots', value: 64 },
        { field: 'temperature', value: 0 }, { field: 'temperature', value: 2 },
        { field: 'topP', value: 0.01 }, { field: 'topP', value: 1 },
        { field: 'topK', value: 0 }, { field: 'topK', value: 200 },
        { field: 'repeatPenalty', value: 0.5 }, { field: 'repeatPenalty', value: 2 },
        { field: 'maxTokens', value: 0 }, { field: 'maxTokens', value: 32768 },
        { field: 'threads', value: -1 }, { field: 'threads', value: 1 }, { field: 'threads', value: 128 }
      ];
      const rows = [];
      for (const b of boundaries) {
        const res = await h.cdp.eval(`window.launcher.updateSettings(${JSON.stringify({ [b.field]: b.value })})`);
        assert(res && res.ok === true, `${b.field}=${b.value} 应被接受，实际 ${JSON.stringify(res && res)}`);
        const saved = JSON.parse(h.readSettingsFile());
        assert.strictEqual(saved[b.field], b.value, `${b.field}=${b.value} 应写入 settings.json，实际 ${saved[b.field]}`);
        rows.push({ field: b.field, value: b.value, ok: res.ok, saved: saved[b.field], message: res.message || '' });
        const restore = await h.cdp.eval(`window.launcher.updateSettings(${JSON.stringify({ [b.field]: defaults[b.field] })})`);
        assert(restore && restore.ok === true, `${b.field} 恢复默认应成功`);
        const saved2 = JSON.parse(h.readSettingsFile());
        assert.strictEqual(saved2[b.field], defaults[b.field], `${b.field} 恢复默认值失败`);
      }
      const restored = JSON.parse(h.readSettingsFile());
      for (const [k, v] of Object.entries(defaults)) assert.strictEqual(restored[k], v, `全部边界测试后 ${k} 应回到默认 ${v}`);
      // saveSettings() 会把 main 的完整设置键集合写回（补全 llamaExe/gpuLayers/batchSize 等，且不持久化 harness 自写的 closeToTray），
      // 故按「main 持久化的初始键逐键等值」比对而非逐字节
      const initial = JSON.parse(beforeAll);
      const nonPersistedKeys = Object.keys(initial).filter((k) => !(k in restored));
      for (const [k, v] of Object.entries(initial)) {
        if (nonPersistedKeys.includes(k)) continue;
        assert.strictEqual(restored[k], v, `全部边界测试并恢复后初始键 ${k} 应与最初快照一致，实际 ${restored[k]} / 期望 ${v}`);
      }
      const normalizedExtraKeys = Object.keys(restored).filter((k) => !(k in initial));
      obs.boundary = { rows, nonPersistedKeys, normalizedExtraKeys, initialKeyCount: Object.keys(initial).length, finalKeyCount: Object.keys(restored).length };
      return `17/17 边界值保存成功并落盘：${rows.map((r) => `${r.field}=${r.value}`).join('、')}`;
    });

    // ---------- TC-RP-006 UI 部分 ----------
    await check('RP-006a UI：physicalCores=8 下 threads=8 无警示且可保存成功（settings.threads=8）', async () => {
      await openDrawer(h);
      let s = await snap(h);
      assert(/CPU 物理核心\s*8\s*核/.test(s.tip) || /物理核心\s*8\s*核/.test(s.tip), `应探测到物理核心 8 核: ${s.tip}`);
      await h.setInput('#rpThreads', '8');
      await sleep(150);
      s = await snap(h);
      assert(!s.tipWarn && !s.tip.includes('⚠'), `threads=8 不应出现警示: ${s.tip}`);
      assert.equal(s.serverChanged, '1', 'threads -1→8 应标记 serverChanged=1');
      await h.click('#btnRpSave');
      await h.cdp.waitFor(`document.getElementById('runParamsDrawer').hidden`, { timeout: 4000, label: 'threads=8 保存后抽屉关闭' });
      await sleep(120);
      const toast = await h.cdp.eval(`({ text: document.getElementById('toast').textContent, show: document.getElementById('toast').classList.contains('is-show') })`);
      const saved = JSON.parse(h.readSettingsFile());
      obs.threads8 = { toast: toast.text, settingsThreads: saved.threads, saveLabel: s.saveLabel };
      assert.strictEqual(saved.threads, 8, `threads=8 应保存成功，实际 ${saved.threads}`);
      assert(toast.text.includes('生成线程数已设为 8'), `toast 应含「生成线程数已设为 8」: ${toast.text}`);
      assert(!toast.text.includes('上下文长度已设为'), `仅 threads 变更时不应列出未变更字段: ${toast.text}`);
      await h.cdp.shot(path.join(SHOTS, '05-rp006-threads8-saved.png'));
      return `threads=8 保存成功；toast=${toast.text}`;
    });

    await check('RP-006b UI：threads=9 实时警示 ⚠ 9 线程超过本机物理核心 8 核，保存被拦截且 settings.threads 仍为 8', async () => {
      await openDrawer(h);
      await h.cdp.waitFor(`document.getElementById('rpThreads').value === '8'`, { timeout: 3000, label: '抽屉回填 threads=8' });
      await h.setInput('#rpThreads', '9');
      await sleep(150);
      let s = await snap(h);
      obs.threads9Tip = { tip: s.tip, tipWarn: s.tipWarn };
      assert(s.tipWarn && s.tip.includes('⚠') && s.tip.includes('9 线程超过本机物理核心 8 核') && s.tip.includes('输出异常/降质'), `threads=9 应出现超核心警示: ${s.tip}`);
      await h.cdp.eval(`(() => { const d = document.querySelector('details.rp-advanced'); if (d) d.open = true; const t = document.getElementById('rpThreadsTip'); if (t) t.scrollIntoView({ block: 'center' }); return true; })()`);
      await sleep(200);
      await h.cdp.shot(path.join(SHOTS, '06-rp006-threads9-warn.png'));
      await h.click('#btnRpSave');
      await h.cdp.waitFor(`document.getElementById('rpStatusMsg').textContent.includes('超过本机物理核心数')`, { timeout: 3000, label: 'threads=9 保存被拦截' });
      await sleep(150);
      s = await snap(h);
      obs.threads9Blocked = { status: s.status, drawerOpen: s.open, settingsThreads: JSON.parse(h.readSettingsFile()).threads };
      assert(s.open, 'threads=9 拦截后抽屉应保持打开');
      assert(s.status.includes('9') && s.status.includes('超过本机物理核心数 8'), `拦截文案应含线程数与核心数: ${s.status}`);
      assert.strictEqual(JSON.parse(h.readSettingsFile()).threads, 8, 'threads=9 被拦截后 settings.threads 应仍为 8');
      await h.cdp.shot(path.join(SHOTS, '07-rp006-threads9-blocked.png'));
      // 改回 -1 保存恢复
      await h.setInput('#rpThreads', '-1');
      await sleep(150);
      const s2 = await snap(h);
      assert(!s2.tipWarn, '改回 -1 后警示应消失');
      await h.click('#btnRpSave');
      await h.cdp.waitFor(`document.getElementById('runParamsDrawer').hidden`, { timeout: 4000, label: 'threads=-1 保存后抽屉关闭' });
      await sleep(200);
      assert.strictEqual(JSON.parse(h.readSettingsFile()).threads, -1, '恢复 -1 应保存成功');
      return `拦截文案=${s.status}；settings.threads 保持 8；改回 -1 保存成功`;
    });

    await check('RP-A-noerror Session A 无页面异常与未捕获控制台错误', async () => {
      assert.equal(h.cdp.exceptions.length, 0, `页面异常: ${h.cdp.exceptions.join(' | ')}`);
      assert.equal(h.cdp.consoleErrors.length, 0, `控制台错误: ${h.cdp.consoleErrors.join(' | ')}`);
      return '0 exception / 0 console error';
    });
    obs.finalSettings = JSON.parse(h.readSettingsFile());
  } finally {
    if (h.cdp) { try { await h.cdp.eval('window.launcher.stop()'); } catch {} await sleep(300); }
    if (server) { try { server.close(); } catch {} }
    await h.cleanup();
  }
}

// ============================== Session B ==============================
async function sessionB() {
  console.log('\n=== Session B：真实 llama.exe 子进程（TC-RP-005） ===');
  const h = new Harness({ tag: 'B', models: ['MockQwen4'] });
  const obs = (OUT.observations.B = {});
  try {
    await h.launch();
    // 不启动 Mock 服务：让真实 llama.exe serve 绑定隔离端口
    await h.cdp.eval('window.launcher.start()');
    await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 30000, label: '真实 llama 子进程 running' });
    await sleep(800);
    const st1 = await h.cdp.eval('window.launcher.info()');
    const pid1 = st1.state.pid;
    obs.initialState = { status: st1.state.status, external: !!st1.state.external, pid: pid1, port: h.llamaPort };
    await check('RP-005-prep 真实 llama.exe 子进程已拉起（非接管、PID 有效、初始命令行无 undefined）', async () => {
      assert(pid1 && pid1 > 0, `应存在真实子进程 PID: ${JSON.stringify(st1.state)}`);
      assert(!st1.state.external, '不应为外部接管状态');
      const cmd = getProcessCommandLine(pid1);
      obs.cmdInitial = cmd;
      assert(/llama\.exe/i.test(cmd), `命令行应含 llama.exe: ${cmd}`);
      assert(!/undefined|NaN/i.test(cmd), `命令行不应含 undefined/NaN: ${cmd}`);
      return `PID=${pid1}；cmd=${cmd.slice(0, 190)}`;
    });

    await h.click('#navChat');
    await sleep(250);
    await openDrawer(h);

    await check('RP-005a 预设「深度思考」回填：ctx32768/maxTokens8192/thinking high + 其余契约字段，提示保存并重启', async () => {
      await h.cdp.eval(`(() => { document.getElementById('btnRpPresetDeep').click(); return true; })()`);
      await sleep(180);
      const s = await snap(h);
      obs.presetDeep = { values: s.values, status: s.status, saveLabel: s.saveLabel, serverChanged: s.serverChanged };
      const exp = { ctx: '32768', parallelSlots: '1', gpuLayers: 'auto', flashAttn: 'on', kvCacheType: 'f16', threads: '-1', temp: '0.7', topP: '0.95', topK: '20', repeatPenalty: '1.05', maxTokens: '8192', thinkingLevel: 'high' };
      for (const [k, v] of Object.entries(exp)) assert.strictEqual(s.values[k], v, `深度思考预设 ${k} 应为 ${v}，实际 ${s.values[k]}`);
      assert(s.status.includes('已填入「深度思考」预设'), `预设状态提示不符: ${s.status}`);
      assert.equal(s.serverChanged, '1', 'ctxSize 16384→32768 应标记 serverChanged=1');
      assert(s.saveLabel.includes('保存并重启服务'), `按钮文案应为「保存并重启服务」: ${s.saveLabel}`);
      await h.cdp.shot(path.join(SHOTS, '08-rp005-preset-deep.png'));
      return `深度思考回填=${JSON.stringify(s.values)}；按钮=${s.saveLabel}；状态=${s.status}`;
    });

    await check('RP-005b 预设「极速秒回」回填：ctx16384/maxTokens2048/thinking off，serverChanged=0（不触发重启）', async () => {
      await h.cdp.eval(`(() => { document.getElementById('btnRpPresetFast').click(); return true; })()`);
      await sleep(180);
      const s = await snap(h);
      obs.presetFast = { values: s.values, status: s.status, saveLabel: s.saveLabel, serverChanged: s.serverChanged };
      const exp = { ctx: '16384', parallelSlots: '1', gpuLayers: 'auto', flashAttn: 'on', kvCacheType: 'f16', threads: '-1', temp: '0.7', topP: '0.95', topK: '20', repeatPenalty: '1.05', maxTokens: '2048', thinkingLevel: 'off' };
      for (const [k, v] of Object.entries(exp)) assert.strictEqual(s.values[k], v, `极速秒回预设 ${k} 应为 ${v}，实际 ${s.values[k]}`);
      assert(s.status.includes('已填入「极速秒回」预设'), `预设状态提示不符: ${s.status}`);
      assert.equal(s.serverChanged, '0', '极速秒回预设 ctx/threads 等未变，应标记 serverChanged=0');
      await h.cdp.shot(path.join(SHOTS, '09-rp005-preset-fast.png'));
      return `极速秒回回填=${JSON.stringify(s.values)}；按钮=${s.saveLabel}；serverChanged=${s.serverChanged}`;
    });

    await check('RP-005c 仅改采样参数（temperature 0.7→0.9，同时保留 maxTokens 2048）保存：serverChanged=0、提示即时生效、不重启 PID 不变', async () => {
      const pidBefore = (await h.cdp.eval('window.launcher.info()')).state.pid;
      await h.setInput('#rpTemp', '0.9');
      await sleep(150);
      let s = await snap(h);
      obs.samplingBeforeSave = { tempVal: s.tempVal, saveLabel: s.saveLabel, serverChanged: s.serverChanged };
      assert.equal(s.tempVal, '0.90', `温度读数应同步 0.90: ${s.tempVal}`);
      assert.equal(s.serverChanged, '0', '仅采样字段变化 serverChanged 应为 0');
      assert(s.saveLabel.includes('保存（即时生效）'), `按钮应显示「保存（即时生效）」: ${s.saveLabel}`);
      await h.click('#btnRpSave');
      await h.cdp.waitFor(`document.getElementById('runParamsDrawer').hidden`, { timeout: 4000, label: '采样保存后抽屉关闭' });
      await sleep(100);
      const toast = await h.cdp.eval(`({ text: document.getElementById('toast').textContent, show: document.getElementById('toast').classList.contains('is-show') })`);
      await h.cdp.shot(path.join(SHOTS, '10-rp005-sampling-saved.png'));
      await sleep(1500);
      const info = await h.cdp.eval('window.launcher.info()');
      const saved = JSON.parse(h.readSettingsFile());
      obs.samplingSaved = { toast: toast.text, toastShow: toast.show, settings: { temperature: saved.temperature, maxTokens: saved.maxTokens, thinkingLevel: saved.thinkingLevel, ctxSize: saved.ctxSize, threads: saved.threads }, pidBefore, pidAfter: info.state.pid, status: info.state.status };
      assert(toast.text.includes('温度已设为 0.90'), `toast 应含「温度已设为 0.90」: ${toast.text}`);
      // v3.6.3（Q-RP-001）：只列实际变更字段：本次 temperature 0.7→0.9 与 maxTokens 256→2048 变化 → 列温度与采样参数，
      // 不列未变的上下文长度 / 线程数 / 思考强度等字段
      assert(toast.text.includes('生成采样参数已更新'), `maxTokens 256→2048 变化应含采样参数更新提示: ${toast.text}`);
      assert(!toast.text.includes('上下文长度已设为') && !toast.text.includes('生成线程数已设为') && !toast.text.includes('思考强度已设为'), `未变更字段不应出现在 toast: ${toast.text}`);
      assert(!toast.text.includes('服务重启中'), `仅采样保存不应提示服务重启: ${toast.text}`);
      assert.strictEqual(saved.temperature, 0.9, 'settings.temperature 应为 0.9');
      assert.strictEqual(saved.maxTokens, 2048, 'settings.maxTokens 应为 2048');
      assert.strictEqual(saved.thinkingLevel, 'off', 'settings.thinkingLevel 应为 off');
      assert.strictEqual(saved.ctxSize, 16384, 'ctxSize 应保持 16384');
      assert.strictEqual(info.state.pid, pidBefore, `仅采样保存不应重启子进程：前 ${pidBefore} 后 ${info.state.pid}`);
      assert.strictEqual(info.state.status, 'running', '服务应持续 running');
      return `toast=${toast.text}；PID 保持 ${pidBefore}；temperature=0.9/maxTokens=2048/thinking=off`;
    });

    await check('RP-005d 改 ctxSize 16384→32768 保存：serverChanged=1、提示保存并重启、真实重启（PID 变化）且新命令行 -c 32768 生效', async () => {
      await openDrawer(h);
      const s0 = await snap(h);
      assert.strictEqual(s0.values.ctx, '16384', `打开抽屉应回填已保存 ctxSize 16384: ${s0.values.ctx}`);
      await h.setInput('#rpCtx', '32768');
      await sleep(150);
      const s = await snap(h);
      obs.ctxBeforeSave = { ctx: s.values.ctx, saveLabel: s.saveLabel, serverChanged: s.serverChanged };
      assert.equal(s.serverChanged, '1', 'ctxSize 变化应标记 serverChanged=1');
      assert(s.saveLabel.includes('保存并重启服务'), `按钮应显示「保存并重启服务」: ${s.saveLabel}`);
      await h.cdp.shot(path.join(SHOTS, '11-rp005-ctx-restart-label.png'));
      const pidBefore = (await h.cdp.eval('window.launcher.info()')).state.pid;
      await h.click('#btnRpSave');
      await h.cdp.waitFor(`document.getElementById('runParamsDrawer').hidden`, { timeout: 4000, label: 'ctxSize 保存后抽屉关闭' });
      const toast = await cdpToast(h);
      await h.cdp.shot(path.join(SHOTS, '12-rp005-ctx-restart-toast.png'));
      let pidAfter = 0;
      let stStatus = '';
      for (let i = 0; i < 120; i++) {
        await sleep(300);
        const info = await h.cdp.eval('window.launcher.info()');
        stStatus = info.state.status;
        if (stStatus === 'error') throw new Error(`ctxSize 重启后服务异常: ${JSON.stringify(info.state)}`);
        if (info.state.pid && info.state.pid !== pidBefore && stStatus === 'running') { pidAfter = info.state.pid; break; }
      }
      assert(pidAfter && pidAfter !== pidBefore, `ctxSize 保存后应真实重启子进程：旧 ${pidBefore} 新 ${pidAfter} 状态 ${stStatus}`);
      await sleep(900);
      const cmd2 = getProcessCommandLine(pidAfter);
      const saved = JSON.parse(h.readSettingsFile());
      obs.ctxRestart = { pidBefore, pidAfter, cmd2, toast: toast.text, settingsCtx: saved.ctxSize };
      assert(toast.text.includes('上下文长度已设为 32768'), `toast 应含「上下文长度已设为 32768」: ${toast.text}`);
      assert(toast.text.includes('服务重启中'), `toast 应含「服务重启中」: ${toast.text}`);
      assert.strictEqual(saved.ctxSize, 32768, 'settings.ctxSize 应为 32768');
      assert(cmd2.includes('-c 32768'), `新子进程命令行应含 -c 32768: ${cmd2}`);
      assert(cmd2.includes('-np 1') && cmd2.includes('-fa on'), `新子进程命令行应保留 -np 1 与 -fa on: ${cmd2}`);
      assert(!/undefined|NaN/i.test(cmd2), `新命令行不应含 undefined/NaN: ${cmd2}`);
      await h.cdp.shot(path.join(SHOTS, '13-rp005-ctx-restarted-running.png'));
      return `PID ${pidBefore}→${pidAfter}；toast=${toast.text}；新命令行含 -c 32768`;
    });

    await check('RP-005e 改 threads -1→4 保存：serverChanged=1、真实重启（PID 变化）且新命令行 -t 4 生效', async () => {
      await openDrawer(h);
      await h.cdp.eval(`(() => { const d = document.querySelector('details.rp-advanced'); if (d) d.open = true; return true; })()`);
      await h.setInput('#rpThreads', '4');
      await sleep(150);
      const s = await snap(h);
      obs.threadsBeforeSave = { threads: s.values.threads, saveLabel: s.saveLabel, serverChanged: s.serverChanged, tipWarn: s.tipWarn };
      assert(!s.tipWarn, 'threads=4 不应出现超核心警示');
      assert.equal(s.serverChanged, '1', 'threads 变化应标记 serverChanged=1');
      assert(s.saveLabel.includes('保存并重启服务'), `按钮应显示「保存并重启服务」: ${s.saveLabel}`);
      const pidBefore = (await h.cdp.eval('window.launcher.info()')).state.pid;
      await h.click('#btnRpSave');
      await h.cdp.waitFor(`document.getElementById('runParamsDrawer').hidden`, { timeout: 4000, label: 'threads 保存后抽屉关闭' });
      const toast = await cdpToast(h);
      let pidAfter = 0;
      let stStatus = '';
      for (let i = 0; i < 120; i++) {
        await sleep(300);
        const info = await h.cdp.eval('window.launcher.info()');
        stStatus = info.state.status;
        if (stStatus === 'error') throw new Error(`threads 重启后服务异常: ${JSON.stringify(info.state)}`);
        if (info.state.pid && info.state.pid !== pidBefore && stStatus === 'running') { pidAfter = info.state.pid; break; }
      }
      assert(pidAfter && pidAfter !== pidBefore, `threads 保存后应真实重启子进程：旧 ${pidBefore} 新 ${pidAfter} 状态 ${stStatus}`);
      await sleep(900);
      const cmd3 = getProcessCommandLine(pidAfter);
      const saved = JSON.parse(h.readSettingsFile());
      obs.threadsRestart = { pidBefore, pidAfter, cmd3, toast: toast.text, settingsThreads: saved.threads };
      assert(toast.text.includes('服务重启中'), `threads 变更 toast 应含「服务重启中」: ${toast.text}`);
      assert(toast.text.includes('生成线程数已设为 4'), `threads 变更 toast 应含「生成线程数已设为 4」: ${toast.text}`);
      assert(!toast.text.includes('上下文长度已设为'), `仅 threads 变更不应列出未变更的上下文长度: ${toast.text}`);
      assert.strictEqual(saved.threads, 4, 'settings.threads 应为 4');
      assert(cmd3.includes('-t 4'), `新子进程命令行应含 -t 4: ${cmd3}`);
      assert(cmd3.includes('-c 32768'), `新子进程命令行应保留 -c 32768: ${cmd3}`);
      await h.cdp.shot(path.join(SHOTS, '14-rp005-threads-restarted.png'));
      return `PID ${pidBefore}→${pidAfter}；toast=${toast.text}；新命令行含 -t 4`;
    });

    await check('RP-005f 重启后页面无未捕获异常；服务端参数与 settings.json 一致', async () => {
      const info = await h.cdp.eval('window.launcher.info()');
      assert.equal(info.state.status, 'running', `重启后服务应 running: ${info.state.status}`);
      assert.strictEqual(info.settings.ctxSize, 32768, 'info.settings.ctxSize 应为 32768');
      assert.strictEqual(info.settings.threads, 4, 'info.settings.threads 应为 4');
      assert.strictEqual(info.settings.temperature, 0.9, 'info.settings.temperature 应为 0.9');
      obs.consoleErrors = h.cdp.consoleErrors.slice();
      assert.equal(h.cdp.exceptions.length, 0, `页面异常: ${h.cdp.exceptions.join(' | ')}`);
      return `state=${info.state.status} pid=${info.state.pid}；consoleErrors=${h.cdp.consoleErrors.length}`;
    });
  } finally {
    if (h.cdp) { try { await h.cdp.eval('window.launcher.stop()'); } catch {} await sleep(500); }
    await h.cleanup();
  }
}

async function cdpToast(h) {
  await sleep(100);
  return h.cdp.eval(`({ text: document.getElementById('toast').textContent, show: document.getElementById('toast').classList.contains('is-show') })`);
}

async function run() {
  fs.rmSync(SHOTS, { recursive: true, force: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  const startedAt = new Date().toISOString();
  let fatal = '';
  try {
    await sessionA();
    await sessionB();
  } catch (e) {
    fatal = (e && e.stack) || String(e);
    console.error('E2E 运行致命错误:', fatal);
  }
  const passed = OUT.results.filter((r) => r.status === 'passed').length;
  const failed = OUT.results.filter((r) => r.status === 'failed').length;
  const payload = {
    at: new Date().toISOString(),
    startedAt,
    finishedAt: new Date().toISOString(),
    node: process.version,
    host: { platform: process.platform, cpus: os.cpus().length, totalmem: os.totalmem() },
    passed,
    failed,
    fatal: fatal || undefined,
    results: OUT.results,
    observations: OUT.observations
  };
  fs.writeFileSync(path.join(QAROOT, 'results.json'), JSON.stringify(payload, null, 2) + '\n');
  console.log(`\nv3.6.0 RP E2E: ${passed} passed, ${failed} failed${fatal ? '，fatal=1' : ''}`);
  if (failed || fatal) process.exitCode = 1;
}

run().catch((e) => { console.error('v3.6.0 RP E2E 运行失败:', e); process.exitCode = 1; });