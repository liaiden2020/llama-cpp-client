'use strict';
/**
 * v3.6.3 P0 真机验证：mmap+mlock 内存不足回退真实复现 + 应用提示链路（日志 warn + toast 弹一次）
 *
 * 原理：用 memhold.exe 锁住 16GB 物理内存（VirtualLock），再让真实 llama.exe（router 模式，-lm mmap+mlock）
 * 加载真实 35B 模型 Q4_K_M；llama.cpp（src/llama-mmap.cpp raw_lock）在 VirtualLock 失败后调大工作集也失败，
 * 打印「warning: SetProcessWorkingSetSize failed: 系统资源不足…」（或「warning: failed to VirtualLock …」），
 * 随后 grow_to 置 failed_already → 自动退回普通 mmap，模型继续加载并可正常回答。
 * 检测到原始警告后立即释放 memhold 内存，让加载尽快完成。
 *
 * 隔离：临时 userData（自带 settings.json）+ 随机空闲端口 + 只读扫描真实模型目录 D:/AISHEN/Model；
 * 不触碰真实 userData / 真实端口 9931 / 真实 settings.json。
 * 运行：node scripts/test-e2e-v363-mlock-fallback.js
 * 输出：qa-results/v3.6.3/mlock-fallback/app/results.json + shots/*.png
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const REPO = path.resolve(ROOT, '..');
const QAROOT = path.resolve(REPO, 'qa-results', 'v3.6.3', 'mlock-fallback', 'app');
const SHOTS = path.join(QAROOT, 'shots');
const TOOLS = path.resolve(QAROOT, '..', 'tools');
const MEMHOLD = path.join(TOOLS, 'memhold.exe');
const MEMHOLD_CS = path.join(ROOT, 'scripts', 'tools', 'memhold.cs');
const CSC = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const ELECTRON_BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const MODELS_DIR = 'D:/AISHEN/Model';
const MODEL_ID = 'Q4_K_M';
const LOCK_MB = 16384;
const EXPECTED_HINT = '⚠ 内存不足：模型未能全部锁定在物理内存（mmap+mlock 已自动回退为普通 mmap，服务不会中断），生成速度可能下降。建议关闭占用内存的大程序后重启服务，或在「运行参数 → 模型载入方式」临时改用「仅内存映射（mmap）」以消除该警告。';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmtGB = (b) => +(b / 1073741824).toFixed(1);

function ensureMemhold() {
  if (fs.existsSync(MEMHOLD)) return;
  fs.mkdirSync(TOOLS, { recursive: true });
  execFileSync(CSC, ['/nologo', '/optimize+', '/unsafe', '/target:exe', `/out:${MEMHOLD}`, MEMHOLD_CS], { stdio: 'inherit' });
  if (!fs.existsSync(MEMHOLD)) throw new Error('memhold.exe 编译失败');
}

function listLlamaPids() {
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq llama.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
    const pids = [];
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^"llama\.exe","(\d+)"/i);
      if (m) pids.push(Number(m[1]));
    }
    return pids;
  } catch {
    return [];
  }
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
        if (!/Failed to load resource|ERR_CONNECTION_REFUSED|net::ERR_|status of 400|status of 404|status of 500/i.test(txt)) this.consoleErrors.push(txt);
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
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(r.data, 'base64'));
    return filePath;
  }
  close() { try { this.ws.close(); } catch {} }
}

class Harness {
  constructor() {
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v363-mlfallback-'));
    this.userData = path.join(this.base, 'userData');
    fs.mkdirSync(this.userData, { recursive: true });
    this.cdp = null;
    this.proc = null;
    this.llamaPort = 0;
  }
  writeSettings() {
    const settings = {
      port: this.llamaPort,
      modelsDir: MODELS_DIR,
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
      loadMode: 'mmap+mlock',
      threads: -1,
      thinkingLevel: 'off',
      systemPrompt: '',
      hfRoute: 'custom',
      hfCustomMirror: 'http://127.0.0.1:9'
    };
    fs.writeFileSync(path.join(this.userData, 'settings.json'), JSON.stringify(settings, null, 2));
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
    await this.cdp.waitFor('!!window.launcher && !!document.getElementById("navChat")', { timeout: 20000, label: '启动台首屏就绪' });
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
      await sleep(900);
      try { execFileSync('taskkill', ['/pid', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      await sleep(400);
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
      if (!el) throw new Error('missing input ${sel}');
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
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

async function modelsStatus(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(5000) });
    const j = await r.json();
    const m = (j.data || []).find((x) => x && x.id === MODEL_ID);
    if (!m) return 'missing';
    const st = m.status && typeof m.status === 'object' ? m.status : {};
    return st.value || 'unloaded';
  } catch (e) {
    return 'err:' + (e && e.message || e);
  }
}

async function run() {
  fs.mkdirSync(SHOTS, { recursive: true });
  ensureMemhold();
  const preLlama = listLlamaPids();
  const h = new Harness();
  const out = {
    at: new Date().toISOString(),
    title: 'v3.6.3 P0：mmap+mlock 内存不足回退真实复现 + 应用日志/气泡提示验证（真机 Q4_K_M 模型）',
    env: { electron: '', llamaPort: 0, modelsDir: MODELS_DIR, modelId: MODEL_ID, lockMb: LOCK_MB, totalMemGB: fmtGB(os.totalmem()), node: process.version, preexistingLlamaPids: preLlama },
    checks: [],
    timeline: {},
    rawWarn: null,
    hintLog: null,
    toast: null,
    lockEvt: null,
    reply: null,
    router: {},
    exceptions: [],
    consoleErrors: []
  };
  const check = async (name, fn) => {
    try {
      const detail = await fn();
      out.checks.push({ name, status: 'passed', detail: detail || '' });
      console.log(`  ok  ${name}${detail ? ' — ' + detail : ''}`);
    } catch (e) {
      out.checks.push({ name, status: 'failed', detail: (e && e.message) || String(e) });
      console.error(`  FAIL ${name}\n       ${(e && e.message) || e}`);
    }
  };
  let mem = null;
  let memOut = '';
  let memReleased = false;
  const releaseMem = () => {
    if (memReleased || !mem) return;
    memReleased = true;
    try { mem.stdin.write('release\n'); } catch {}
    out.timeline.releaseAt = new Date().toISOString();
    out.timeline.releaseRelMs = Date.now() - T0;
  };

  let T0 = Date.now();
  try {
    await h.launch();
    out.env.llamaPort = h.llamaPort;
    await h.cdp.eval('window.launcher.start()');
    await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 45000, label: '真实 llama 服务 running' });
    await sleep(600);

    // ---------- M1 启动参数与初始状态 ----------
    await check('M1 真实服务启动参数含 -lm mmap+mlock；router /health 正常、模型初始为 unloaded', async () => {
      const logLines = await h.cdp.eval(`Array.from(document.querySelectorAll('#logView .log-line')).map((el) => ({ cls: el.className, text: el.querySelector('.log-text')?.textContent || '' }))`);
      const cmd = logLines.find((l) => /\$\s+".*llama\.exe"/.test(l.text) && l.text.includes('serve'));
      assert(cmd, `未在日志中找到 llama 启动命令: ${JSON.stringify(logLines.slice(0, 4))}`);
      assert(cmd.text.includes('serve') && cmd.text.includes('-lm mmap+mlock'), `启动命令应含 serve 与 -lm mmap+mlock: ${cmd.text}`);
      const hl = await fetch(`http://127.0.0.1:${h.llamaPort}/health`, { signal: AbortSignal.timeout(4000) }).then((r) => r.json());
      assert(hl && hl.status === 'ok', `router /health 异常: ${JSON.stringify(hl)}`);
      const st = await modelsStatus(h.llamaPort);
      out.router.initialStatus = st;
      assert.equal(st, 'unloaded', `初始模型状态应为 unloaded，实际 ${st}`);
      out.cmdLine = cmd.text;
      return `cmd 含「-lm mmap+mlock」；health ok；初始状态=${st}`;
    });

    // ---------- 准备：memhold 锁住 16GB 物理内存 ----------
    await check('M2 制造可锁定内存不足：memhold.exe 锁定 16384MB 物理内存成功，空闲内存显著下降', async () => {
      const freeBefore = os.freemem();
      mem = spawn(MEMHOLD, [String(LOCK_MB), '480'], { cwd: QAROOT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      mem.stdout.on('data', (b) => { memOut += b.toString('utf8'); });
      mem.stderr.on('data', (b) => { memOut += b.toString('utf8'); });
      const t = Date.now();
      while (Date.now() - t < 120000 && !/MEMHOLD (locked|alloc|getws|setws)=/.test(memOut)) await sleep(200);
      assert(/MEMHOLD locked=True/.test(memOut), `memhold 未能锁定内存: ${memOut.trim()}`);
      const freeAfter = os.freemem();
      out.memhold = { lockMb: LOCK_MB, output: memOut.trim(), freeBeforeGB: fmtGB(freeBefore), freeAfterGB: fmtGB(freeAfter), lockedAt: new Date().toISOString() };
      assert(freeAfter < freeBefore - 8 * 1073741824, `空闲物理内存应下降 >8GB：${fmtGB(freeBefore)}GB → ${fmtGB(freeAfter)}GB`);
      return `锁定 ${LOCK_MB}MB 成功（${memOut.trim().split(/\r?\n/)[0]}）；Node 观测空闲内存 ${fmtGB(freeBefore)}GB → ${fmtGB(freeAfter)}GB`;
    });

    // ---------- 装页面观测器：日志 + toast + lock-fallback 事件 ----------
    await h.cdp.eval(`(() => {
      if (window.__v363) return true;
      const st = { toastLog: [], lockEvt: [] };
      window.__v363 = st;
      const toastEl = document.getElementById('toast');
      if (toastEl) {
        st.observer = new MutationObserver(() => {
          const text = (toastEl.textContent || '').trim();
          if (!text) return;
          const show = toastEl.classList.contains('is-show');
          if (!show) return;
          const last = st.toastLog[st.toastLog.length - 1];
          if (last && last.text === text && last.cls === toastEl.className) return;
          st.toastLog.push({ at: Date.now(), text, cls: toastEl.className });
        });
        st.observer.observe(toastEl, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['class'] });
      }
      if (window.launcher && typeof window.launcher.onLockFallback === 'function') {
        window.launcher.onLockFallback((evt) => st.lockEvt.push({ at: Date.now(), text: (evt && evt.text) || '' }));
      }
      st.snap = () => {
        const rows = Array.from(document.querySelectorAll('#logView .log-line'));
        const texts = rows.map((el) => ({ cls: el.className, text: el.querySelector('.log-text')?.textContent || '' }));
        const rawRe = /warning: (failed to VirtualLock|SetProcessWorkingSetSize failed|GetProcessWorkingSetSize failed)/i;
        const hintMark = '内存不足：模型未能全部锁定在物理内存';
        const rawIdx = texts.findIndex((x) => rawRe.test(x.text));
        const hintIdx = texts.findIndex((x) => x.text.includes(hintMark));
        const hintCount = texts.filter((x) => x.text.includes(hintMark)).length;
        const rawCount = texts.filter((x) => rawRe.test(x.text)).length;
        const asst = document.querySelectorAll('.msg-assistant');
        const m = asst[asst.length - 1];
        let a = null;
        if (m) {
          a = {
            hint: (m.querySelector('.stream-wait-hint')?.textContent || '').trim(),
            detail: (m.querySelector('.stream-load-hint')?.textContent || '').trim(),
            text: (m.querySelector('.msg-content')?.innerText || '').trim(),
            perf: (m.querySelector('.msg-perf')?.textContent || '').trim(),
            meta: (m.querySelector('.msg-meta')?.innerText || '').trim(),
            error: (m.querySelector('.msg-error')?.textContent || '').trim(),
            stopped: !!m.querySelector('.msg-stopped'),
            streaming: m.classList.contains('is-streaming'),
            count: asst.length
          };
        }
        return { rawRe: String(rawRe), rawIdx, raw: rawIdx >= 0 ? texts[rawIdx] : null, rawCount, hintIdx, hint: hintIdx >= 0 ? texts[hintIdx] : null, hintCount, logLen: texts.length, assistant: a, toastLog: st.toastLog.slice(), lockEvt: st.lockEvt.slice(), svc: document.body.dataset.service || '' };
      };
      return true;
    })()`);

    // ---------- 打开聊天并发送（触发 /models/load → mlock 失败回退） ----------
    await h.click('#navChat');
    await sleep(400);
    await pickModel(h, MODEL_ID);
    await pressEsc(h);
    await h.click('#btnNewChat');
    await sleep(300);
    await h.cdp.eval(`(() => { const t = document.getElementById('toast'); if (t) { t.classList.remove('is-show', 'is-error'); t.textContent = ''; } return true; })()`);
    const prompt = '内存不足回退测试：请只回答两个字：收到';
    await h.setInput('#input', prompt);
    await sleep(150);
    T0 = Date.now();
    out.timeline.sendAt = new Date(T0).toISOString();
    await h.click('#btnSend');

    // ---------- 主循环：等待原始警告 / toast / 回复终态 ----------
    const DEADLINE = Date.now() + 480000;
    let shotToast = false;
    let firstWarnAt = 0;
    let firstLoadStage = null;
    let lastSnap = null;
    while (Date.now() < DEADLINE) {
      if (h.proc.exitCode !== null) throw new Error(`Electron 提前退出 code=${h.proc.exitCode}`);
      let s;
      try { s = await h.cdp.eval('window.__v363.snap()'); } catch (e) { await sleep(250); continue; }
      lastSnap = s;
      const rel = Date.now() - T0;
      if (!firstLoadStage && s.assistant && /正在加载模型/.test(s.assistant.hint || '')) {
        firstLoadStage = { relMs: rel, hint: s.assistant.hint, detail: s.assistant.detail };
        out.timeline.loadStageAtMs = rel;
      }
      if (s.rawIdx >= 0 && !out.rawWarn) {
        out.rawWarn = { idx: s.rawIdx, cls: s.raw.cls, text: s.raw.text, relMsFromSend: rel, at: new Date().toISOString() };
        firstWarnAt = Date.now();
        out.timeline.firstWarnRelMs = rel;
        await h.cdp.shot(path.join(SHOTS, '01-raw-warning-during-load.png')).catch(() => {});
        releaseMem();
      }
      const hintToast = s.toastLog.find((x) => x.text.includes('内存不足：模型未能全部锁定在物理内存'));
      if (hintToast && !out.toast) {
        out.toast = { ...hintToast, relMsFromSend: rel };
        out.timeline.toastAtMs = rel;
        if (!shotToast) {
          shotToast = true;
          await sleep(120);
          await h.cdp.shot(path.join(SHOTS, '02-mlock-fallback-toast.png')).catch(() => {});
        }
      }
      if (!out.hintLog && s.hintIdx >= 0) {
        out.hintLog = { idx: s.hintIdx, cls: s.hint.cls, text: s.hint.text, relMsFromSend: rel };
        out.timeline.hintLogAtMs = rel;
      }
      if (!out.lockEvt && s.lockEvt.length) {
        out.lockEvt = s.lockEvt[0];
        out.timeline.lockEvtAtMs = rel;
      }
      const a = s.assistant;
      const finished = a && !a.streaming && a.count >= 1 && (a.error || a.stopped || a.text.length > 0);
      if (finished) {
        out.reply = { text: a.text, perf: a.perf, meta: a.meta, error: a.error, stopped: a.stopped, relMsFromSend: rel };
        break;
      }
      await sleep(200);
    }
    out.timeline.totalMs = Date.now() - T0;
    out.lastSnap = lastSnap ? { rawIdx: lastSnap.rawIdx, rawCount: lastSnap.rawCount, hintIdx: lastSnap.hintIdx, hintCount: lastSnap.hintCount, logLen: lastSnap.logLen, toastLog: lastSnap.toastLog, lockEvt: lastSnap.lockEvt, assistant: lastSnap.assistant } : null;
    releaseMem();
    // 等 memhold 退出
    if (mem && mem.exitCode === null) {
      await sleep(800);
      if (mem.exitCode === null) { try { mem.kill(); } catch {} }
    }
    await sleep(600);
    const finalStatus = await modelsStatus(h.llamaPort);
    out.router.finalStatus = finalStatus;
    // 截一张回退后对话回复图 + 日志面板图
    await h.cdp.shot(path.join(SHOTS, '03-fallback-chat-reply.png')).catch(() => {});
    await h.cdp.eval(`(() => { const b = document.getElementById('btnOpenLogs'); if (b) b.click(); return true; })()`);
    await sleep(700);
    const logPanelVisible = await h.cdp.eval(`(() => { const v = document.getElementById('logView'); if (!v) return false; const r = v.getBoundingClientRect(); return !!(r.width && r.height && v.offsetParent !== null); })()`);
    out.logPanelVisible = logPanelVisible;
    await h.cdp.shot(path.join(SHOTS, '04-mlock-fallback-logs-panel.png')).catch(() => {});
    await pressEsc(h);

    // ---------- M3 原始警告（llama 侧真实输出） ----------
    await check('M3 内存不足时真实 llama 日志出现 mlock 失败警告（SetProcessWorkingSetSize failed / failed to VirtualLock 之一），发生在模型加载阶段', async () => {
      assert(out.rawWarn, '未捕获到 llama mlock 失败原始警告行');
      assert(/warning: (failed to VirtualLock|SetProcessWorkingSetSize failed|GetProcessWorkingSetSize failed)/i.test(out.rawWarn.text), `原始警告文本不符: ${out.rawWarn.text}`);
      assert(firstLoadStage, '未观测到加载阶段（正在加载模型…）');
      assert(out.rawWarn.relMsFromSend < 300000, `警告出现时间 ${out.rawWarn.relMsFromSend}ms 应在加载阶段内`);
      assert(out.rawWarn.relMsFromSend >= firstLoadStage.relMs, '原始警告应出现在加载阶段开始之后');
      return `原始警告（发送后 ${(out.rawWarn.relMsFromSend / 1000).toFixed(1)}s，日志行 class=${out.rawWarn.cls}）：「${out.rawWarn.text}」；同屏仅出现 ${out.lastSnap && out.lastSnap.rawCount} 行原始锁失败警告`;
    });

    // ---------- M4 应用补发中文警告日志 ----------
    await check('M4 主进程识别原始警告后补发 1 条中文 warn 日志（紧邻排在原始警告之前，全服务进程仅 1 次）', async () => {
      assert(out.hintLog, '未在日志中看到中文回退提示行');
      assert(/level-warn/.test(out.hintLog.cls), `中文提示应为 warn 级别: ${out.hintLog.cls}`);
      assert.equal(out.hintLog.text, EXPECTED_HINT, `中文提示文案不符:\n实际: ${out.hintLog.text}\n期望: ${EXPECTED_HINT}`);
      // 设计如此：main.js onLlamaLine 先 pushLog(中文提示,'warn') 再 pushLog(原始告警行)，中文提示紧邻排在原始警告之前
      assert(out.rawWarn && out.hintLog.idx === out.rawWarn.idx - 1, `中文提示应紧邻排在原始警告之前: rawIdx=${out.rawWarn && out.rawWarn.idx} hintIdx=${out.hintLog.idx}`);
      const count = out.lastSnap ? out.lastSnap.hintCount : -1;
      assert.equal(count, 1, `本轮服务进程内中文回退提示日志应恰好 1 条，实际 ${count}`);
      return `日志行[${out.hintLog.idx}] class=${out.hintLog.cls.trim()} 紧邻原始警告[${out.rawWarn.idx}]之前；文案与 LOCK_FALLBACK_HINT 完全一致；条数=1`;
    });

    // ---------- M5 界面 toast + lock-fallback 事件（只弹一次） ----------
    await check('M5 渲染层只弹 1 次错误样式 toast（文案=中文警告）且仅收到 1 次 llama:lock-fallback 事件', async () => {
      assert(out.toast, '未捕获到回退 toast');
      assert.equal(out.toast.text, EXPECTED_HINT, `toast 文案不符: ${out.toast.text}`);
      assert(/is-error/.test(out.toast.cls) && /is-show/.test(out.toast.cls), `toast 应为错误样式且可见: ${out.toast.cls}`);
      const uniq = new Set((out.lastSnap ? out.lastSnap.toastLog : []).filter((x) => x.text.includes('内存不足：模型未能全部锁定在物理内存')).map((x) => x.text));
      assert.equal(uniq.size, 1, `回退 toast 应只弹一次，实际出现 ${uniq.size} 种文本`);
      const evts = out.lastSnap ? out.lastSnap.lockEvt : [];
      assert.equal(evts.length, 1, `llama:lock-fallback 应只触发 1 次，实际 ${evts.length} 次`);
      assert.equal(evts[0].text, EXPECTED_HINT, 'IPC 事件文案应与提示一致');
      assert(out.timeline.toastAtMs >= out.timeline.hintLogAtMs - 1500, 'toast 应紧随日志/事件出现');
      return `toast=「${out.toast.text.slice(0, 30)}…」class="${out.toast.cls.trim()}" 出现于发送后 ${(out.toast.relMsFromSend / 1000).toFixed(1)}s；IPC 事件 1 次；截图 02-mlock-fallback-toast.png`;
    });

    // ---------- M6 回退后服务不中断：模型加载成功并可正常回答 ----------
    await check('M6 回退普通 mmap 后不中断：模型最终 loaded、对话气泡正常回复（无错误/无停止），/health 正常，回复后日志面板可查看', async () => {
      assert.equal(finalStatus, 'loaded', `模型最终状态应为 loaded，实际 ${finalStatus}`);
      assert(out.reply, '未等到对话回复终态');
      assert(!out.reply.error, `回复不应有错误: ${out.reply.error}`);
      assert(!out.reply.stopped, '回复不应为已停止');
      assert(out.reply.text && out.reply.text.length >= 1, `回复正文不应为空: ${JSON.stringify(out.reply)}`);
      const hl = await fetch(`http://127.0.0.1:${h.llamaPort}/health`, { signal: AbortSignal.timeout(4000) }).then((r) => r.json());
      assert(hl && hl.status === 'ok', `/health 应保持 ok: ${JSON.stringify(hl)}`);
      const svc = await h.cdp.eval('document.body.dataset.service');
      assert.equal(svc, 'running', `应用服务状态应保持 running，实际 ${svc}`);
      assert(out.logPanelVisible, '日志面板应可在界面打开查看（#logView 不可见）');
      return `最终状态=loaded；回复「${out.reply.text.replace(/\s+/g, ' ').slice(0, 40)}」；perf=「${out.reply.perf}」；/health ok；service=running；日志面板可见=${out.logPanelVisible}`;
    });

    // ---------- M7 设置不被改动 + 无残留 ----------
    await check('M7 回退不修改用户设置：settings.json 的 loadMode 仍为 mmap+mlock；页面无异常、控制台无错误', async () => {
      const disk = JSON.parse(fs.readFileSync(path.join(h.userData, 'settings.json'), 'utf8'));
      assert.equal(disk.loadMode, 'mmap+mlock', `loadMode 不应被改动: ${disk.loadMode}`);
      assert.equal(h.cdp.exceptions.length, 0, `页面异常: ${h.cdp.exceptions.join(' | ')}`);
      assert.equal(h.cdp.consoleErrors.length, 0, `控制台错误: ${h.cdp.consoleErrors.join(' | ')}`);
      out.exceptions = h.cdp.exceptions;
      out.consoleErrors = h.cdp.consoleErrors;
      return `loadMode=${disk.loadMode}（未被自动改写）；exceptions=0 consoleErrors=0`;
    });

    const passed = out.checks.filter((c) => c.status === 'passed').length;
    const failed = out.checks.filter((c) => c.status === 'failed').length;
    out.passed = passed;
    out.failed = failed;
    out.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(QAROOT, 'results.json'), JSON.stringify(out, null, 2));
    console.log(`\nv3.6.3 mlock-fallback E2E: ${passed} passed, ${failed} failed → ${path.join(QAROOT, 'results.json')}`);
    if (failed) process.exitCode = 1;
  } catch (e) {
    console.error('v3.6.3 mlock-fallback E2E 运行失败:', e);
    out.fatal = String(e && e.stack || e);
    try { fs.writeFileSync(path.join(QAROOT, 'results.json'), JSON.stringify(out, null, 2)); } catch {}
    process.exitCode = 1;
  } finally {
    releaseMem();
    if (mem && mem.exitCode === null) { await sleep(400); try { mem.kill(); } catch {} }
    await sleep(500);
    await h.cleanup();
    // 安全清理：先给 llama 子进程（退出时需释放 ~18GB 工作集）最多 6 秒自然退出时间，再只清理本次测试期间新出现的 llama.exe
    let now = listLlamaPids().filter((p) => !preLlama.includes(p));
    const waitStart = Date.now();
    while (now.length && Date.now() - waitStart < 6000) {
      await sleep(300);
      now = listLlamaPids().filter((p) => !preLlama.includes(p));
    }
    const exitedNaturallyMs = Date.now() - waitStart;
    const leaked = now.slice();
    for (const p of leaked) { try { execFileSync('taskkill', ['/pid', String(p), '/T', '/F'], { stdio: 'ignore' }); } catch {} }
    await sleep(400);
    const afterKill = listLlamaPids().filter((p) => !preLlama.includes(p));
    out.cleanup = { preexistingLlamaPids: preLlama, exitedNaturallyMs, leakedKilled: leaked, llamaPidsAfterKill: afterKill };
    if (!out.fatal) {
      const ok = afterKill.length === 0;
      out.checks.push({
        name: 'M8 收尾：退出后本测试启动的 llama 子进程全部结束（无残留占用内存/端口）',
        status: ok ? 'passed' : 'failed',
        detail: ok ? (leaked.length ? `清理了残留 PID [${leaked.join(',')}]，最终无残留` : '退出即随主进程结束，无需额外清理，无残留') : `仍有残留 llama PID [${afterKill.join(',')}]`
      });
      if (!ok) process.exitCode = 1;
      out.passed = out.checks.filter((c) => c.status === 'passed').length;
      out.failed = out.checks.filter((c) => c.status === 'failed').length;
    }
    try { fs.writeFileSync(path.join(QAROOT, 'results.json'), JSON.stringify(out, null, 2)); } catch {}
    setTimeout(() => process.exit(process.exitCode || 0), 500).unref();
  }
}

run();