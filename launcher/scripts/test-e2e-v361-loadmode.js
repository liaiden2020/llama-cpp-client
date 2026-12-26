'use strict';
/**
 * v3.6.1 专项回归：模型载入方式 loadMode（-lm）
 * Session A：隔离 userData + Mock 接管
 *   - 旧 settings（无 loadMode 键）启动 → 运行时默认 mmap+mlock，且未保存前不改写 settings.json
 *   - 运行参数抽屉：仅 3 个选项 mmap+mlock / auto / mmap，默认选中 mmap+mlock，说明写明 none/mlock 不提供
 *   - 切 auto / mmap / mmap+mlock 保存：serverChanged=1、toast 文案、落盘、服务回 running
 *   - IPC 非法值（none / mlock / 大写 NONE / 空串 / 数字 / 混合）全部被拒、中文错误、settings.json 逐字节不变
 * Session B：隔离 userData + 真实 llama.exe 子进程（2MB 假 GGUF）
 *   - 默认（无 loadMode 键）→ 子进程命令行含 `-lm mmap+mlock` 且仅一次
 *   - 切 auto → 真实重启，新命令行不再传 -lm
 *   - 切 mmap → 新命令行含 `-lm mmap`
 *   - 切回 mmap+mlock → 新命令行含 `-lm mmap+mlock`
 * 不触碰真实 userData / 真实 settings / 9931 服务。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const LAUNCHER = 'D:\\AISHEN\\llama-b13605-bin-win-vulkan-x64\\launcher';
const ROUND = 'D:\\AISHEN\\llama-b13605-bin-win-vulkan-x64\\qa-results\\v3.6.3\\regression-20261226';
const QAROOT = path.join(ROUND, 'e2e-loadmode');
const SHOTS = path.join(QAROOT, 'shots');
const ELECTRON_BIN = path.join(LAUNCHER, 'node_modules', 'electron', 'dist', 'electron.exe');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  if (sizeBytes && sizeBytes > 2 * 1024 * 1024) fs.truncateSync(fp, sizeBytes);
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
        id, object: 'model', created: 1700000000, owned_by: 'mock',
        status: { value: st }, architecture: { input_modalities: ['text', 'image'] }, meta: { n_ctx: 16384 }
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
  constructor({ tag, models }) {
    this.tag = tag;
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v361-lm-'));
    this.userData = path.join(this.base, 'userData');
    this.modelsDir = path.join(this.base, 'models');
    fs.mkdirSync(this.userData, { recursive: true });
    fs.mkdirSync(this.modelsDir, { recursive: true });
    for (const name of models) {
      writeFakeGguf(path.join(this.modelsDir, `${name}.gguf`), { name, arch: 'qwen4', template: QWEN4_TEMPLATE, sizeBytes: 0 });
    }
    this.mockState = { models: Object.fromEntries(models.map((n) => [n, 'loaded'])), requests: [], completionRequests: [], loadRequests: [] };
    this.cdp = null;
    this.proc = null;
    this.llamaPort = 0;
  }
  writeSettings() {
    // 模拟 v3.6.0 的老 settings：故意不含 loadMode 键，用于验证默认值注入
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
      hfCustomMirror: 'http://127.0.0.1:9'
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
    this.proc = spawn(ELECTRON_BIN, [LAUNCHER, `--user-data-dir=${this.userData}`, '--remote-debugging-port=0', '--no-first-run'], {
      cwd: LAUNCHER, env, stdio: ['ignore', 'pipe', 'pipe']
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

const DRAWER_SNAP = `(() => {
  const g = (id) => { const el = document.getElementById(id); return el ? String(el.value) : null; };
  const sel = document.getElementById('rpLoadMode');
  const field = sel && sel.closest ? sel.closest('.rp-field') : null;
  const tip = field ? field.querySelector('.rp-tip') : null;
  const btn = document.getElementById('btnRpSave');
  const toast = document.getElementById('toast');
  return {
    open: !document.getElementById('runParamsDrawer').hidden,
    loadMode: g('rpLoadMode'),
    loadModeOptions: sel ? Array.from(sel.options).map((o) => o.value) : [],
    loadModeTexts: sel ? Array.from(sel.options).map((o) => o.textContent.trim()) : [],
    loadModeTip: tip ? tip.textContent.trim() : '',
    saveLabel: btn ? btn.textContent : '',
    serverChanged: btn && btn.dataset ? btn.dataset.serverChanged : null,
    toast: toast ? (toast.textContent || '') : '',
    toastShow: toast ? toast.classList.contains('is-show') : false
  };
})()`;
const drawerSnap = (h) => h.cdp.eval(DRAWER_SNAP);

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
    console.log(`  ok  ${name}${detail ? ' — ' + (typeof detail === 'string' ? detail.slice(0, 320) : JSON.stringify(detail).slice(0, 320)) : ''}`);
  } catch (e) {
    OUT.results.push({ name, status: 'failed', durationMs: Date.now() - t0, detail: e.message || String(e) });
    OUT.failures.push({ name, error: e.message || String(e) });
    console.error(`  FAIL ${name}\n       ${e.message || e}`);
  }
}

const LM_TOAST = {
  'mmap+mlock': '模型载入方式已设为：锁定内存（mmap+mlock）',
  auto: '模型载入方式已设为：自动（auto）',
  mmap: '模型载入方式已设为：仅内存映射（mmap）'
};

async function pickLoadModeAndSave(h, val) {
  await openDrawer(h);
  await h.setInput('#rpLoadMode', val);
  await sleep(150);
  const draft = await drawerSnap(h);
  await h.click('#btnRpSave');
  await h.cdp.waitFor('document.getElementById("runParamsDrawer").hidden', { timeout: 5000, label: `loadMode=${val} 保存后抽屉关闭` });
  await sleep(200);
  const t = await h.cdp.eval(`({ text: document.getElementById('toast').textContent || '', show: document.getElementById('toast').classList.contains('is-show') })`);
  return { draft, toast: t };
}

// ============================== Session A ==============================
async function sessionA() {
  console.log('\n=== Session A：隔离 userData + Mock 接管（默认值 / 选项 / 保存 / 非法 IPC） ===');
  const h = new Harness({ tag: 'A', models: ['MockQwen4'] });
  let server = null;
  const obs = (OUT.observations.A = {});
  try {
    await h.launch();
    server = await startMockServer(h.llamaPort, h.mockState);
    await h.cdp.eval('window.launcher.start()');
    await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '接管 Mock 服务 running' });
    await sleep(500);
    await h.click('#navChat');
    await sleep(200);

    await check('LM-A1 旧 settings（无 loadMode 键）启动：运行时默认 mmap+mlock，且未保存前不改写 settings.json', async () => {
      const info = await h.cdp.eval('window.launcher.info()');
      const rawBefore = JSON.parse(h.readSettingsFile());
      assert.strictEqual(rawBefore.loadMode, undefined, `启动后不应改写 settings.json: loadMode=${JSON.stringify(rawBefore.loadMode)}`);
      assert.strictEqual(info.settings.loadMode, 'mmap+mlock', `运行时默认应为 mmap+mlock，实际 ${info.settings.loadMode}`);
      obs.defaultLoadMode = { fileLoadMode: rawBefore.loadMode, runtimeLoadMode: info.settings.loadMode };
      return `settings.json 无 loadMode 键 → info.settings.loadMode=${info.settings.loadMode}`;
    });

    await check('LM-A2 运行参数抽屉：仅 3 个选项（mmap+mlock/auto/mmap）、默认选中 mmap+mlock、说明写明 none/mlock 不提供', async () => {
      await openDrawer(h);
      const d = await drawerSnap(h);
      await h.cdp.shot(path.join(SHOTS, '01-loadmode-default.png'));
      obs.drawerDefault = { loadMode: d.loadMode, options: d.loadModeOptions, texts: d.loadModeTexts, tip: d.loadModeTip };
      assert(d.open, '运行参数抽屉应打开');
      assert.deepStrictEqual(d.loadModeOptions, ['mmap+mlock', 'auto', 'mmap'], `选项应恰为 3 个: ${JSON.stringify(d.loadModeOptions)}`);
      assert(!d.loadModeOptions.includes('none') && !d.loadModeOptions.includes('mlock'), '不应出现 none/mlock 选项');
      assert.strictEqual(d.loadMode, 'mmap+mlock', `默认应选中 mmap+mlock: ${d.loadMode}`);
      for (const k of ['锁定内存（mmap+mlock）', 'none / mlock', '不提供', '24.7–25.9 tok/s']) {
        assert(d.loadModeTip.includes(k), `载入方式说明缺「${k}」: ${d.loadModeTip}`);
      }
      await closeDrawer(h);
      return `options=${d.loadModeOptions.join(' / ')}；选中=${d.loadMode}；tip=${d.loadModeTip.length} 字`;
    });

    await check('LM-A3 切 auto 保存：serverChanged=1（保存并重启服务）→ toast「自动（auto）」→ settings.loadMode=auto → 服务回 running', async () => {
      const { draft, toast } = await pickLoadModeAndSave(h, 'auto');
      obs.autoSaved = { draft, toast: toast.text };
      assert.strictEqual(draft.loadMode, 'auto', '草稿应回显 auto');
      assert.strictEqual(draft.serverChanged, '1', 'loadMode 属服务端参数，改动应标记 serverChanged=1');
      assert(draft.saveLabel.includes('保存并重启服务'), `按钮应为「保存并重启服务」: ${draft.saveLabel}`);
      assert(toast.text.includes(LM_TOAST.auto), `toast 应含「${LM_TOAST.auto}」: ${toast.text}`);
      const saved = JSON.parse(h.readSettingsFile());
      assert.strictEqual(saved.loadMode, 'auto', `settings.loadMode 应为 auto: ${saved.loadMode}`);
      await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 40000, label: 'auto 保存后服务回到 running' });
      await h.cdp.shot(path.join(SHOTS, '02-loadmode-auto-saved.png'));
      return `toast=${toast.text.slice(0, 130)}…；settings.loadMode=auto`;
    });

    await check('LM-A4 切 mmap 保存：serverChanged=1 → toast「仅内存映射（mmap）」→ settings.loadMode=mmap → 服务回 running', async () => {
      const { draft, toast } = await pickLoadModeAndSave(h, 'mmap');
      obs.mmapSaved = { draft, toast: toast.text };
      assert.strictEqual(draft.loadMode, 'mmap');
      assert.strictEqual(draft.serverChanged, '1');
      assert(toast.text.includes(LM_TOAST.mmap), `toast 应含「${LM_TOAST.mmap}」: ${toast.text}`);
      const saved = JSON.parse(h.readSettingsFile());
      assert.strictEqual(saved.loadMode, 'mmap', `settings.loadMode 应为 mmap: ${saved.loadMode}`);
      await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 40000, label: 'mmap 保存后服务回到 running' });
      await h.cdp.shot(path.join(SHOTS, '03-loadmode-mmap-saved.png'));
      return `toast=${toast.text.slice(0, 130)}…；settings.loadMode=mmap`;
    });

    await check('LM-A5 IPC 非法 loadMode（none / mlock / 大写 NONE / 空串 / 数字 / 混合）全部被拒：ok=false、中文错误、settings.json 逐字节不变', async () => {
      const expect = '模型载入方式仅支持 auto、mmap+mlock（锁定内存）或 mmap';
      const samples = [
        { id: 'none', patch: { loadMode: 'none' } },
        { id: 'mlock', patch: { loadMode: 'mlock' } },
        { id: 'NONE(大写)', patch: { loadMode: 'NONE' } },
        { id: '空串', patch: { loadMode: '' } },
        { id: 'null', patch: { loadMode: null } },
        { id: '数字1', patch: { loadMode: 1 } },
        { id: '混合 temperature=1.2 + loadMode=none', patch: { temperature: 1.2, loadMode: 'none' } }
      ];
      const rows = [];
      for (const sp of samples) {
        const before = h.readSettingsFile();
        const res = await h.cdp.eval(`window.launcher.updateSettings(${JSON.stringify(sp.patch)})`);
        const after = h.readSettingsFile();
        assert(res && res.ok === false, `${sp.id}: 应返回 ok=false，实际 ${JSON.stringify(res && res.ok)}`);
        assert(typeof res.message === 'string' && /[\u4e00-\u9fa5]/.test(res.message), `${sp.id}: 应返回中文错误，实际 ${res && res.message}`);
        assert(res.message.includes(expect), `${sp.id}: 错误应含「${expect}」，实际「${res.message}」`);
        assert.strictEqual(after, before, `${sp.id}: settings.json 必须逐字节不变`);
        rows.push({ sample: sp.id, ok: res.ok, message: res.message });
      }
      const saved = JSON.parse(h.readSettingsFile());
      assert.strictEqual(saved.loadMode, 'mmap', '非法 IPC 后 loadMode 应保持 mmap');
      const info = await h.cdp.eval('window.launcher.info()');
      assert.strictEqual(info.settings.temperature, 0.7, '混合被拒后 temperature 不应被部分写入');
      obs.ipcReject = rows;
      return `${rows.length} 个非法样本全部被拒：${rows.map((r) => r.sample).join('、')}`;
    });

    await check('LM-A6 切回 mmap+mlock 保存：toast「锁定内存（mmap+mlock）」→ settings.loadMode=mmap+mlock → 服务回 running', async () => {
      const { draft, toast } = await pickLoadModeAndSave(h, 'mmap+mlock');
      obs.backToDefault = { draft, toast: toast.text };
      assert.strictEqual(draft.loadMode, 'mmap+mlock');
      assert(toast.text.includes(LM_TOAST['mmap+mlock']), `toast 应含「${LM_TOAST['mmap+mlock']}」: ${toast.text}`);
      const saved = JSON.parse(h.readSettingsFile());
      assert.strictEqual(saved.loadMode, 'mmap+mlock', `settings.loadMode 应回到 mmap+mlock: ${saved.loadMode}`);
      await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 40000, label: '恢复 mmap+mlock 后服务 running' });
      await h.cdp.shot(path.join(SHOTS, '04-loadmode-back-default.png'));
      return `toast=${toast.text.slice(0, 130)}…；settings.loadMode=mmap+mlock`;
    });

    await check('LM-A7 Session A 无页面异常与未捕获控制台错误', async () => {
      obs.consoleErrors = h.cdp.consoleErrors.slice();
      assert.equal(h.cdp.exceptions.length, 0, `页面异常: ${h.cdp.exceptions.join(' | ')}`);
      assert.equal(h.cdp.consoleErrors.length, 0, `console.error: ${h.cdp.consoleErrors.join(' | ')}`);
      return `exceptions=0, consoleErrors=0`;
    });
  } finally {
    if (server) { try { server.close(); if (server.closeAllConnections) server.closeAllConnections(); } catch {} }
    await h.cleanup();
  }
}

// ============================== Session B ==============================
async function waitRestart(h, pidBefore, label) {
  let pidAfter = 0;
  let st = '';
  for (let i = 0; i < 150; i++) {
    await sleep(300);
    const info = await h.cdp.eval('window.launcher.info()');
    st = info.state && info.state.status;
    if (st === 'error') throw new Error(`${label} 重启后服务异常: ${JSON.stringify(info.state)}`);
    if (info.state.pid && info.state.pid !== pidBefore && st === 'running') { pidAfter = info.state.pid; break; }
  }
  assert(pidAfter && pidAfter !== pidBefore, `${label} 应真实重启子进程：旧 ${pidBefore}，当前 pid=${pidAfter} status=${st}`);
  await sleep(900);
  return pidAfter;
}

async function sessionB() {
  console.log('\n=== Session B：真实 llama.exe 子进程（-lm 命令行透传） ===');
  const h = new Harness({ tag: 'B', models: ['MockQwen4'] });
  const obs = (OUT.observations.B = {});
  try {
    await h.launch();
    await h.cdp.eval('window.launcher.start()');
    await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 30000, label: '真实 llama 子进程 running' });
    await sleep(800);
    await h.click('#navChat');
    await sleep(200);

    await check('LM-B1 默认（settings 无 loadMode 键）启动：真实子进程命令行含 -lm mmap+mlock 且仅一次', async () => {
      const info = await h.cdp.eval('window.launcher.info()');
      const pid = info.state.pid;
      const cmd = getProcessCommandLine(pid);
      obs.cmdDefault = cmd;
      assert(/llama\.exe/i.test(cmd), `应拉起 llama.exe: ${cmd}`);
      const m = cmd.match(/-lm\s+\S+/g) || [];
      assert.strictEqual(m.length, 1, `-lm 应出现且仅出现一次: ${cmd}`);
      assert(/^-lm\s+mmap\+mlock$/.test(m[0]), `命令行应含「-lm mmap+mlock」: ${cmd}`);
      assert(!/undefined|NaN/.test(cmd), `命令行不应含 undefined/NaN: ${cmd}`);
      return `PID=${pid}；${m[0]}`;
    });

    await check('LM-B2 抽屉切 auto 保存 → 真实重启，新命令行不再传 -lm（走 llama 默认）', async () => {
      const pidBefore = (await h.cdp.eval('window.launcher.info()')).state.pid;
      const { toast } = await pickLoadModeAndSave(h, 'auto');
      assert(toast.text.includes(LM_TOAST.auto), `toast 应含「${LM_TOAST.auto}」: ${toast.text}`);
      const pidAfter = await waitRestart(h, pidBefore, 'auto');
      const cmd = getProcessCommandLine(pidAfter);
      obs.cmdAuto = cmd;
      assert(!/-lm\s/.test(cmd), `auto 命令行不应含 -lm: ${cmd}`);
      assert.strictEqual(JSON.parse(h.readSettingsFile()).loadMode, 'auto');
      await h.cdp.shot(path.join(SHOTS, '05-loadmode-auto-restarted.png'));
      return `PID ${pidBefore}→${pidAfter}；命令行无 -lm`;
    });

    await check('LM-B3 抽屉切 mmap 保存 → 真实重启，新命令行含 -lm mmap', async () => {
      const pidBefore = (await h.cdp.eval('window.launcher.info()')).state.pid;
      const { toast } = await pickLoadModeAndSave(h, 'mmap');
      assert(toast.text.includes(LM_TOAST.mmap), `toast 应含「${LM_TOAST.mmap}」: ${toast.text}`);
      const pidAfter = await waitRestart(h, pidBefore, 'mmap');
      const cmd = getProcessCommandLine(pidAfter);
      obs.cmdMmap = cmd;
      const m = cmd.match(/-lm\s+\S+/g) || [];
      assert.strictEqual(m.length, 1, `-lm 应出现且仅出现一次: ${cmd}`);
      assert(/^-lm\s+mmap$/.test(m[0]), `命令行应含「-lm mmap」: ${cmd}`);
      assert.strictEqual(JSON.parse(h.readSettingsFile()).loadMode, 'mmap');
      await h.cdp.shot(path.join(SHOTS, '06-loadmode-mmap-restarted.png'));
      return `PID ${pidBefore}→${pidAfter}；${m[0]}`;
    });

    await check('LM-B4 抽屉切回 mmap+mlock 保存 → 真实重启，新命令行含 -lm mmap+mlock', async () => {
      const pidBefore = (await h.cdp.eval('window.launcher.info()')).state.pid;
      const { toast } = await pickLoadModeAndSave(h, 'mmap+mlock');
      assert(toast.text.includes(LM_TOAST['mmap+mlock']), `toast 应含「${LM_TOAST['mmap+mlock']}」: ${toast.text}`);
      const pidAfter = await waitRestart(h, pidBefore, 'mmap+mlock');
      const cmd = getProcessCommandLine(pidAfter);
      obs.cmdBackDefault = cmd;
      const m = cmd.match(/-lm\s+\S+/g) || [];
      assert.strictEqual(m.length, 1, `-lm 应出现且仅出现一次: ${cmd}`);
      assert(/^-lm\s+mmap\+mlock$/.test(m[0]), `命令行应含「-lm mmap+mlock」: ${cmd}`);
      assert.strictEqual(JSON.parse(h.readSettingsFile()).loadMode, 'mmap+mlock');
      await h.cdp.shot(path.join(SHOTS, '07-loadmode-mmapmlock-restarted.png'));
      return `PID ${pidBefore}→${pidAfter}；${m[0]}`;
    });

    await check('LM-B5 Session B 无页面异常；服务持续 running', async () => {
      const info = await h.cdp.eval('window.launcher.info()');
      assert.strictEqual(info.state.status, 'running', `服务应 running: ${info.state.status}`);
      assert.equal(h.cdp.exceptions.length, 0, `页面异常: ${h.cdp.exceptions.join(' | ')}`);
      obs.consoleErrors = h.cdp.consoleErrors.slice();
      return `state=running pid=${info.state.pid}；exceptions=0；consoleErrors=${h.cdp.consoleErrors.length}`;
    });
  } finally {
    if (h.cdp) { try { await h.cdp.eval('window.launcher.stop()'); } catch {} await sleep(500); }
    await h.cleanup();
  }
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
    suite: 'v3.6.1 loadMode 专项 E2E',
    passed,
    failed,
    fatal,
    results: OUT.results,
    observations: OUT.observations,
    failures: OUT.failures
  };
  fs.mkdirSync(QAROOT, { recursive: true });
  fs.writeFileSync(path.join(QAROOT, 'results.json'), JSON.stringify(payload, null, 2), 'utf8');
  console.log(`\nv3.6.1 loadMode E2E: ${passed} passed / ${failed} failed → ${path.join(QAROOT, 'results.json')}`);
  process.exitCode = failed || fatal ? 1 : 0;
  setTimeout(() => process.exit(process.exitCode || 0), 400).unref();
}

run().catch((e) => { console.error(e && e.stack || e); process.exit(1); });