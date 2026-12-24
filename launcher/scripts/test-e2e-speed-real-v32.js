'use strict';
/**
 * v3.2 T1-2 真实 Qwen4 验收（隔离 19931 路由 + 临时 userData；不碰 9931 / 真实 settings.json）
 * 真实入口：llama.exe serve --port 19931 --models-dir D:\AISHEN\Model ... → Electron 启动台。
 * 覆盖：短问题 + 思考题；请求带 timings_per_token:true；流式期间思考/正文滚动速度；
 * 结束后正文速度必须等于最终 timings.predicted_per_second 四舍五入，并检查与 timings 的偏差。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const REPO = path.resolve(ROOT, '..');
const QAROOT = path.resolve(REPO, 'qa-results', 'v3.2', 't1-2');
const SHOTS = path.join(QAROOT, 'real-shots');
const OUT_FILE = path.join(QAROOT, 'e2e-real-result.json');
const LOG_FILE = path.join(QAROOT, 'e2e-real-router.log');
const ELECTRON_BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const LLAMA_EXE = path.join(REPO, 'llama.exe');
const MODEL_DIR = 'D:\\AISHEN\\Model';
const PORT = 19931;
const MODEL_ID = 'Q4_K_M';
const QUESTION_OFF = '请用约 120 字解释为什么天空是蓝色的。';
const QUESTION_THINK = '请用 3 句话说明为什么 KV cache 能加速自回归推理。';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function httpJson(port, method, urlPath, body, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({
      host: '127.0.0.1', port, path: urlPath, method,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(raw || '{}'), raw }); }
        catch { resolve({ status: res.statusCode, json: null, raw }); }
      });
    });
    req.setTimeout(timeoutMs, () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function round1(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : NaN;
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
      for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('CDP WebSocket 已断开: ' + why)); }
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
        if (!/Failed to load resource|ERR_CONNECTION_REFUSED|net::ERR_/.test(txt)) this.consoleErrors.push(txt);
      }
    });
  }
  send(method, params = {}, timeoutMs = 25000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      if (this.closed || this.ws.readyState !== 1) { reject(new Error(`CDP 连接不可用 (${this.ws.readyState})`)); return; }
      const timer = setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP 命令超时 (${timeoutMs}ms): ${method}`)); }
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
  async waitFor(expression, { timeout = 15000, interval = 150, label = '' } = {}) {
    const start = Date.now();
    let lastErr = null;
    while (Date.now() - start < timeout) {
      try { const v = await this.eval(expression); if (v) return v; }
      catch (e) { if (/CDP WebSocket 已断开|CDP 连接不可用/.test(e.message || '')) throw e; lastErr = e; }
      await sleep(interval);
    }
    throw new Error(`等待超时 (${timeout}ms): ${label || expression}${lastErr ? ` | lastErr=${lastErr.message}` : ''}`);
  }
  async shot(fp) {
    await sleep(180);
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, Buffer.from(r.data, 'base64'));
    return fp;
  }
  close() { try { this.ws.close(); } catch {} }
}

class RealHarness {
  constructor() {
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-t12-real-'));
    this.userData = path.join(this.base, 'userData');
    fs.mkdirSync(this.userData, { recursive: true });
    this.router = null;
    this.routerLog = '';
    this.cdp = null;
    this.proc = null;
    this.steps = [];
    this.routerAt = null;
    this.routerInfo = null;
  }
  async startRouter() {
    this.router = spawn(LLAMA_EXE, [
      'serve', '--host', '127.0.0.1', '--port', String(PORT), '--models-dir', MODEL_DIR,
      '-c', '16384', '-np', '1', '-fa', 'on', '--no-reasoning-preserve'
    ], { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
    this.routerAt = Date.now();
    this.router.stdout.on('data', (b) => { this.routerLog += b.toString('utf8'); if (this.routerLog.length > 2e6) this.routerLog = this.routerLog.slice(-1e6); });
    this.router.stderr.on('data', (b) => { this.routerLog += b.toString('utf8'); if (this.routerLog.length > 2e6) this.routerLog = this.routerLog.slice(-1e6); });
    const start = Date.now();
    while (Date.now() - start < 45000) {
      if (this.router.exitCode !== null) throw new Error(`llama router 提前退出 code=${this.router.exitCode}\n${this.routerLog.slice(-1500)}`);
      try {
        const h = await httpJson(PORT, 'GET', '/health', null, 2000);
        if (h.status === 200) {
          const m = await httpJson(PORT, 'GET', '/v1/models', null, 4000);
          if (m.status === 200) {
            this.routerInfo = {
              healthMs: Date.now() - start,
              cmd: `llama.exe serve --host 127.0.0.1 --port ${PORT} --models-dir ${MODEL_DIR} -c 16384 -np 1 -fa on --no-reasoning-preserve`
            };
            return { ...this.routerInfo, models: m.json };
          }
        }
      } catch {}
      await sleep(350);
    }
    throw new Error(`45 秒内 llama router 未就绪\n${this.routerLog.slice(-1500)}`);
  }
  writeSettings() {
    const settings = {
      port: PORT,
      modelsDir: MODEL_DIR,
      autoStart: false,
      closeToTray: false,
      temperature: 0,
      topP: 0.95,
      topK: 20,
      repeatPenalty: 1.05,
      maxTokens: 4096,
      ctxSize: 16384,
      parallelSlots: 1,
      flashAttn: 'on',
      kvCacheType: 'f16',
      threads: -1,
      thinkingLevel: 'auto',
      systemPrompt: '',
      hfRoute: 'custom',
      hfCustomMirror: 'http://127.0.0.1:9'
    };
    fs.writeFileSync(path.join(this.userData, 'settings.json'), JSON.stringify(settings, null, 2));
  }
  async launch() {
    this.writeSettings();
    const portFile = path.join(this.userData, 'DevToolsActivePort');
    try { if (fs.existsSync(portFile)) fs.unlinkSync(portFile); } catch {}
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    this.proc = spawn(ELECTRON_BIN, [ROOT, `--user-data-dir=${this.userData}`, '--remote-debugging-port=0', '--no-first-run', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'], {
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
      await sleep(250);
    }
    if (!wsUrl) throw new Error(`35 秒内未找到 Electron 调试目标\n${stderr.slice(-1200)}`);
    this.cdp = new CdpClient(wsUrl);
    await this.cdp.ready;
    await this.cdp.send('Runtime.enable');
    await this.cdp.send('Page.enable');
    await this.cdp.send('Page.bringToFront').catch(() => {});
    await this.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    await this.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await this.cdp.waitFor('!!window.launcher && !!document.getElementById("navAgents")', { timeout: 20000, label: '启动台首屏就绪' });
    await sleep(700);
    await this.cdp.eval(`(() => { const b = document.getElementById('btnUpdateLater'); if (b) b.click(); return true; })()`);
    await this.cdp.eval(`(() => {
      window.__reqBodies = [];
      window.__streamMeta = [];
      if (!window.__origFetchForSpeedReal) {
        window.__origFetchForSpeedReal = window.fetch.bind(window);
        window.fetch = async function(input, init) {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          const b = init && typeof init.body === 'string' ? init.body : null;
          let bodyObj = null;
          if (/\\/v1\\/chat\\/completions/.test(url) && b && !(init && init.headers && (init.headers['X-Launcher-Warmup'] === '1' || init.headers['x-launcher-warmup'] === '1'))) {
            try { bodyObj = JSON.parse(b); window.__reqBodies.push(bodyObj); } catch {}
          }
          const res = await window.__origFetchForSpeedReal(input, init);
          if (bodyObj && res && res.ok && res.body) {
            const meta = { idx: window.__reqBodies.length, done: false, timings: null, usage: null, reasoningChunks: 0, contentChunks: 0, timingsChunks: 0 };
            window.__streamMeta.push(meta);
            try {
              res.clone().text().then((txt) => {
                for (const line of txt.split(/\\r?\\n/)) {
                  if (!line.startsWith('data:')) continue;
                  const p = line.slice(5).trim();
                  if (!p || p === '[DONE]') continue;
                  try {
                    const j = JSON.parse(p);
                    if (j.error) continue;
                    const ch = j.choices && j.choices[0];
                    if (ch && ch.delta) {
                      if (ch.delta.reasoning_content || ch.delta.reasoning) meta.reasoningChunks += 1;
                      if (typeof ch.delta.content === 'string') meta.contentChunks += 1;
                    }
                    if (j.timings) { meta.timingsChunks += 1; meta.timings = j.timings; }
                    if (j.usage) meta.usage = j.usage;
                  } catch {}
                }
                meta.done = true;
              }).catch((e) => { meta.error = String(e); meta.done = true; });
            } catch (e) { meta.error = String(e); meta.done = true; }
          }
          return res;
        };
      }
      return true;
    })()`);
  }
  async closeWindow() {
    if (this.cdp) { try { await this.cdp.eval('window.launcher.win.close(), true'); } catch {} this.cdp.close(); this.cdp = null; }
    if (this.proc && this.proc.exitCode === null) {
      await sleep(900);
      try { execFileSync('taskkill', ['/pid', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      await sleep(400);
    }
  }
  async killRouter() {
    if (this.router && this.router.exitCode === null) {
      try { execFileSync('taskkill', ['/PID', String(this.router.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      await sleep(1000);
    }
  }
  async cleanup() {
    await this.closeWindow();
    await this.killRouter();
    try { fs.rmSync(this.base, { recursive: true, force: true }); } catch {}
  }
  async click(sel) {
    const r = await this.cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return 'MISSING'; el.click(); return 'OK'; })()`);
    assert(r === 'OK', `点击失败，找不到元素 ${sel}`);
  }
  async setInput(sel, value) {
    await this.cdp.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) throw new Error('missing input');
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
  }
  async activeLevel() {
    return this.cdp.eval(`(() => { const a = document.querySelector('.thinking-opt.is-active'); return a ? a.dataset.level : ''; })()`);
  }
  async switchLevel(lv) {
    const r = await this.cdp.eval(`(() => {
      const btn = document.querySelector('.thinking-opt[data-level=${JSON.stringify(lv)}]');
      if (!btn) return { ok: false, why: 'missing' };
      if (btn.disabled) return { ok: false, why: 'disabled:' + (btn.title || '') };
      btn.click();
      return { ok: true };
    })()`);
    assert(r.ok, `无法切换档位 ${lv}: ${r.why}`);
    await sleep(150);
    assert.equal(await this.activeLevel(), lv, `切换后激活态应为 ${lv}`);
  }
  async latestConv() {
    return this.cdp.eval(`(() => {
      try {
        const list = JSON.parse(localStorage.getItem('llamaLauncher.conversations.v2') || '[]');
        return list.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0] || null;
      } catch { return null; }
    })()`);
  }
  async tokenize(text) {
    if (!text) return 0;
    const r = await httpJson(PORT, 'POST', '/tokenize', { model: MODEL_ID, content: text }, 15000);
    if (r.status !== 200) return null;
    return Array.isArray(r.json.tokens) ? r.json.tokens.length : null;
  }
  async uiSnapshot() {
    return this.cdp.eval(`(() => {
      const rows = Array.from(document.querySelectorAll('#messages .msg-assistant'));
      const last = rows[rows.length - 1];
      if (!last) return null;
      const r = last.querySelector('.reasoning');
      return {
        streaming: last.classList.contains('is-streaming'),
        hasReasoning: !!r,
        reasoningStats: r ? ((r.querySelector('.reasoning-stats')?.textContent) || '') : '',
        reasoningBodyLen: r ? ((r.querySelector('.reasoning-body')?.textContent) || '').length : 0,
        perf: (last.querySelector('.msg-perf')?.textContent || '').trim(),
        contentLen: (last.querySelector('.msg-content')?.textContent || '').length,
        stopped: (last.querySelector('.msg-stopped')?.textContent || '').trim(),
        error: (last.querySelector('.msg-error')?.textContent || '').trim(),
        actions: !!last.querySelector('.msg-actions'),
        stopBtn: document.getElementById('btnSend').classList.contains('is-stop'),
        reqCount: window.__reqBodies.length,
        metaCount: window.__streamMeta.length
      };
    })()`);
  }
  async runCase({ name, level, question, timeout, onLive }) {
    await this.click('#btnNewChat');
    await sleep(280);
    await this.switchLevel(level);
    const reqBefore = await this.cdp.eval('window.__reqBodies.length');
    const metaBefore = await this.cdp.eval('window.__streamMeta.length');
    await this.setInput('#input', question);
    await this.cdp.waitFor(`!document.getElementById('btnSend').disabled`, { timeout: 5000, label: '发送按钮可用' });
    await this.cdp.eval(`(() => {
      if (window.__t12Timer) clearInterval(window.__t12Timer);
      window.__t12Samples = [];
      window.__t12LastSig = '';
      window.__t12T0 = Date.now();
      const tick = () => {
        const rows = Array.from(document.querySelectorAll('#messages .msg-assistant'));
        const last = rows[rows.length - 1];
        if (!last) return;
        const r = last.querySelector('.reasoning');
        const item = {
          atMs: Date.now() - window.__t12T0,
          streaming: last.classList.contains('is-streaming'),
          hasReasoning: !!r,
          reasoningStats: r ? ((r.querySelector('.reasoning-stats')?.textContent) || '') : '',
          reasoningBodyLen: r ? ((r.querySelector('.reasoning-body')?.textContent) || '').length : 0,
          perf: (last.querySelector('.msg-perf')?.textContent || '').trim(),
          contentLen: (last.querySelector('.msg-content')?.textContent || '').length
        };
        const sig = [item.streaming, item.hasReasoning, item.reasoningStats, item.reasoningBodyLen, item.perf, item.contentLen].join('|');
        if (sig === window.__t12LastSig) return;
        window.__t12LastSig = sig;
        if (window.__t12Samples.length < 3000) window.__t12Samples.push(item);
      };
      window.__t12Timer = setInterval(tick, 100);
      tick();
      return true;
    })()`);
    await sleep(30);
    const t0 = Date.now();
    await this.click('#btnSend');
    const allSnaps = [];
    const liveSamples = [];
    let lastSig = '';
    let finished = false;
    while (Date.now() - t0 < timeout) {
      const snap = await this.uiSnapshot();
      if (snap) {
        snap.atMs = Date.now() - t0;
        allSnaps.push(snap);
        const sig = [snap.streaming, snap.reasoningStats, snap.perf, snap.contentLen, snap.error].join('|');
        if (snap.streaming && sig !== lastSig) {
          lastSig = sig;
          liveSamples.push({ atMs: snap.atMs, reasoningStats: snap.reasoningStats, perf: snap.perf, contentLen: snap.contentLen, reasoningBodyLen: snap.reasoningBodyLen });
          if (onLive) await onLive(snap);
        }
        if (!snap.streaming && snap.reqCount > reqBefore && (snap.actions || snap.error) && !snap.stopBtn) { finished = true; break; }
      }
      await sleep(110);
    }
    if (!finished) throw new Error(`${name} 等待完成超时 ${timeout}ms`);
    await sleep(450);
    const pageSamples = await this.cdp.eval(`(() => { if (window.__t12Timer) clearInterval(window.__t12Timer); window.__t12Timer = null; return window.__t12Samples || []; })()`);
    await this.cdp.waitFor(`window.__streamMeta.length > ${metaBefore} && window.__streamMeta[window.__streamMeta.length - 1].done`, { timeout: 4000, interval: 100, label: 'SSE 抓取完成' });
    const meta = await this.cdp.eval(`window.__streamMeta[window.__streamMeta.length - 1]`);
    const reqBody = await this.cdp.eval(`window.__reqBodies[window.__reqBodies.length - 1]`);
    const endSnap = await this.uiSnapshot();
    const conv = await this.latestConv();
    const lastMsg = (conv.messages || []).filter((m) => m.role === 'assistant').pop();
    const result = {
      name, level, question, elapsedMs: Date.now() - t0,
      requestFields: {
        reasoning_effort: reqBody.reasoning_effort,
        chat_template_kwargs: reqBody.chat_template_kwargs,
        timings_per_token: reqBody.timings_per_token,
        hasReasoningBudget: Object.prototype.hasOwnProperty.call(reqBody, 'reasoning_budget')
      },
      streamMeta: meta,
      endSnap,
      liveSamples: pageSamples,
      liveSampleCount: pageSamples.length,
      nodeLiveSampleCount: liveSamples.length,
      msg: lastMsg ? {
        thinkingLevel: lastMsg.thinkingLevel,
        reasoningTokens: lastMsg.reasoningTokens,
        contentTokens: lastMsg.contentTokens,
        reasoningTps: lastMsg.reasoningTps,
        contentTps: lastMsg.contentTps,
        tps: lastMsg.tps,
        reasoningApprox: lastMsg.reasoningApprox,
        contentApprox: lastMsg.contentApprox,
        thinkingFirstMs: lastMsg.thinkingFirstMs,
        ttftMs: lastMsg.ttftMs,
        totalMs: lastMsg.totalMs,
        usage: lastMsg.usage || null,
        reasoningChars: (lastMsg.reasoning || '').length,
        contentChars: (lastMsg.content || '').length
      } : null
    };
    if (lastMsg && lastMsg.reasoning) result.reasoningExactTokens = await this.tokenize(lastMsg.reasoning);
    this.steps.push(result);
    return result;
  }
}

function parseSpeed(text, label) {
  const m = new RegExp(`${label} (≈?)([\\d.]+) tok/s`).exec(text || '');
  return m ? { approx: m[1] === '≈', value: Number(m[2]) } : null;
}

async function run() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const h = new RealHarness();
  let fatal = null;
  const startedAt = new Date().toISOString();
  try {
    const routerInfo = await h.startRouter();
    console.log(`llama router 就绪: health ${routerInfo.healthMs}ms, pid=${h.router.pid}, models=${JSON.stringify((routerInfo.models.data || []).map((x) => x.id))}`);
    await h.launch();
    await h.cdp.eval('window.launcher.start()');
    await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 20000, label: '接管 19931 外部服务 running' });
    await sleep(600);
    const info0 = await h.cdp.eval('window.launcher.info()');
    assert.equal(info0.state.external, true, '应接管外部 19931 服务而非自行 spawn');
    await h.click('#btnModelPicker');
    await h.cdp.waitFor(`!document.getElementById('modelMenu').hidden`, { timeout: 5000 });
    const picked = await h.cdp.eval(`(() => { const btns = Array.from(document.querySelectorAll('#modelMenu button')); const t = btns.find(b => b.textContent.includes('Q4_K_M')) || btns.find(b => b.classList.contains('m-item')); if (!t) return { ok: false, text: document.getElementById('modelMenu').textContent.slice(0,200) }; t.click(); return { ok: true, model: t.dataset.model || t.textContent.trim() }; })()`);
    assert(picked.ok, `模型菜单选择失败：${picked.text}`);
    await sleep(600);
    console.log(`已选择模型：${picked.model}，visibility=${await h.cdp.eval('document.visibilityState')}，focus=${await h.cdp.eval('document.hasFocus()')}`);

    // 用例 1：短问题 + 不思考（同时完成模型冷加载）
    let offShotLive = false;
    const off = await h.runCase({
      name: '短问题 / 不思考（含模型冷加载）',
      level: 'off',
      question: QUESTION_OFF,
      timeout: 220000,
      onLive: async (snap) => {
        if (!offShotLive && snap.contentLen >= 20 && snap.perf.includes('正文')) {
          offShotLive = true;
          await h.cdp.shot(path.join(SHOTS, 'real-off-live.png'));
        }
      }
    });
    assert.equal(off.requestFields.chat_template_kwargs && off.requestFields.chat_template_kwargs.enable_thinking, false, 'off 应发 enable_thinking=false');
    assert.equal(off.requestFields.timings_per_token, true, '应请求 timings_per_token:true');
    assert.equal(off.requestFields.hasReasoningBudget, false, '不得发 reasoning_budget');
    assert(off.streamMeta && off.streamMeta.timings && off.streamMeta.timings.predicted_per_second > 0, '应捕获最终 timings');
    const offFinal = round1(off.streamMeta.timings.predicted_per_second);
    assert.equal(off.endSnap.hasReasoning, false, 'off 不应出现思考块');
    assert(off.msg && off.msg.contentChars > 30, '应返回正文');
    assert.equal(off.msg.contentTps, offFinal, `msg.contentTps 应等于 timings 四舍五入 ${offFinal}，实际 ${off.msg.contentTps}`);
    assert.equal(off.msg.tps, offFinal, `msg.tps 应等于 ${offFinal}`);
    assert.equal(off.msg.reasoningTps || null, null, 'off 不应有 reasoningTps');
    assert.equal(off.msg.reasoningTokens || 0, 0, 'off 不应有 reasoningTokens');
    assert.equal(off.msg.contentApprox, false, '服务端 per-token timings 在线，正文不应标 approx');
    const offDisplay = parseSpeed(off.endSnap.perf, '正文');
    assert(offDisplay && offDisplay.value === offFinal && !offDisplay.approx, `最终 meta 正文速度应精确等于 ${offFinal}: ${off.endSnap.perf}`);
    assert(off.endSnap.perf.includes(`正文 ${offFinal.toFixed(1)} tok/s`), `最终 meta 应显示一位小数 ${offFinal.toFixed(1)}: ${off.endSnap.perf}`);
    assert(off.endSnap.perf.includes('首字') && off.endSnap.perf.includes('（含模型冷加载）') && off.endSnap.perf.includes('用时') && !off.endSnap.perf.includes('思考'), `off 最终 meta 不符: ${off.endSnap.perf}`);
    const offLiveBody = off.liveSamples.filter((s) => s.streaming).map((s) => parseSpeed(s.perf, '正文')).filter(Boolean);
    const offDistinct = new Set(offLiveBody.map((x) => x.value));
    assert(offDistinct.size >= 2, `流式正文速度应有滚动更新，实际 ${JSON.stringify([...offDistinct])}`);
    assert(offLiveBody.every((x) => !x.approx), '服务端模式不应带 ≈');
    const offNearEnd = offLiveBody.length ? offLiveBody[offLiveBody.length - 1] : null;
    const offDevPct = offNearEnd ? Math.abs(offNearEnd.value - offFinal) / offFinal * 100 : null;
    assert(offDevPct != null && offDevPct <= 15, `短问题流式正文速度与最终 timings 偏差 ${offDevPct == null ? '无样本' : offDevPct.toFixed(1) + '%'} 超过 15%`);
    console.log(`  ok  off 短问题：${off.elapsedMs}ms（含冷加载），页内采样 ${off.liveSampleCount} 条（流式中 ${off.liveSamples.filter(x => x.streaming).length}），正文速度 ${offDistinct.size} 种；最终 ${offFinal} tok/s（timings=${off.streamMeta.timings.predicted_per_second}，偏差 ${offDevPct == null ? '-' : offDevPct.toFixed(1) + '%'}）；meta「${off.endSnap.perf}」`);
    await h.cdp.shot(path.join(SHOTS, 'real-off-done.png'));

    // 用例 2：思考题 + 中档（Qwen4 → reasoning_effort=high）
    let thinkShotLive = false;
    let contentShotLive = false;
    const think = await h.runCase({
      name: '思考题 / 中档（Qwen4 → high）',
      level: 'medium',
      question: QUESTION_THINK,
      timeout: 220000,
      onLive: async (snap) => {
        if (!thinkShotLive && snap.reasoningStats.includes('思考中') && snap.reasoningBodyLen >= 30) {
          thinkShotLive = true;
          await h.cdp.shot(path.join(SHOTS, 'real-think-reasoning-live.png'));
        }
        if (!contentShotLive && snap.reasoningStats.includes('思考完成') && snap.perf.includes('正文') && snap.contentLen >= 10) {
          contentShotLive = true;
          await h.cdp.shot(path.join(SHOTS, 'real-think-content-live.png'));
        }
      }
    });
    assert.equal(think.requestFields.reasoning_effort, 'high', '中档应映射 Qwen4 high');
    assert(!think.requestFields.chat_template_kwargs, '中档不得发 chat_template_kwargs');
    assert.equal(think.requestFields.timings_per_token, true, '应请求 timings_per_token:true');
    assert.equal(think.requestFields.hasReasoningBudget, false, '不得发 reasoning_budget');
    assert(think.streamMeta && think.streamMeta.timings && think.streamMeta.timings.predicted_per_second > 0, '应捕获最终 timings');
    const thinkFinal = round1(think.streamMeta.timings.predicted_per_second);
    assert(think.endSnap.hasReasoning, '思考题应显示思考块');
    assert(think.endSnap.reasoningStats.includes('思考完成'), `思考结束标题应为思考完成: ${think.endSnap.reasoningStats}`);
    assert(!think.endSnap.reasoningStats.includes('思考中'), `结束后不应残留 思考中: ${think.endSnap.reasoningStats}`);
    assert(think.msg && think.msg.reasoningChars > 20 && think.msg.contentChars > 20, '应返回思考与正文');
    assert(think.msg.reasoningTokens > 0, 'reasoningTokens 应大于 0');
    assert(think.msg.reasoningTps > 0, 'reasoningTps 应大于 0');
    assert.equal(think.msg.contentTps, thinkFinal, `msg.contentTps 应等于 timings 四舍五入 ${thinkFinal}，实际 ${think.msg.contentTps}`);
    assert.equal(think.msg.tps, thinkFinal, `msg.tps 应等于 ${thinkFinal}`);
    assert.equal(think.msg.reasoningApprox, false, '服务端 timings 模式 reasoningApprox=false');
    assert.equal(think.msg.contentApprox, false);
    assert(think.msg.thinkingFirstMs > 0 && think.msg.ttftMs > think.msg.thinkingFirstMs, `首字(${think.msg.ttftMs}) 应晚于 思考首字(${think.msg.thinkingFirstMs})`);
    const thinkDisplay = parseSpeed(think.endSnap.perf, '正文');
    assert(thinkDisplay && thinkDisplay.value === thinkFinal && !thinkDisplay.approx, `最终正文速度应等于 ${thinkFinal}: ${think.endSnap.perf}`);
    assert(think.endSnap.perf.includes(`思考 ${Number(think.msg.reasoningTps).toFixed(1)} tok/s`), `最终 meta 应显示思考速度 ${think.msg.reasoningTps}: ${think.endSnap.perf}`);
    assert(think.endSnap.perf.includes('首字') && think.endSnap.perf.includes('思考首字') && think.endSnap.perf.includes('用时'), `最终 meta 字段不全: ${think.endSnap.perf}`);
    assert(!think.endSnap.perf.includes('（含模型冷加载）'), `已热机且思考首字 6.6s<15s，不应误标含模型冷加载: ${think.endSnap.perf}`);
    const thinkLiveReason = think.liveSamples.filter((s) => s.streaming && s.reasoningStats.includes('思考中'));
    const thinkReasonSpeeds = thinkLiveReason.map((s) => parseSpeed(s.reasoningStats, '思考')).filter(Boolean);
    // 思考中状态无前缀「思考 」，单独解析「· X tok/s」
    const thinkReasonVals = thinkLiveReason.map((s) => { const m = /· (≈?)([\d.]+) tok\/s/.exec(s.reasoningStats); return m ? Number(m[2]) : null; }).filter((x) => x != null);
    assert(thinkLiveReason.length >= 2, `思考中应有 ≥2 条滚动快照，实际 ${thinkLiveReason.length}`);
    assert(new Set(thinkLiveReason.map((s) => s.reasoningStats)).size >= 2, '思考中速度/已思考 token 应滚动更新');
    const thinkContentSnaps = think.liveSamples.filter((s) => s.streaming && s.reasoningStats.includes('思考完成') && s.perf.includes('正文'));
    assert(thinkContentSnaps.length >= 1, '正文阶段应捕获到流式快照');
    const contentLiveVals = thinkContentSnaps.map((s) => parseSpeed(s.perf, '正文')).filter(Boolean);
    assert(contentLiveVals.every((x) => !x.approx), '服务端模式正文速度不应带 ≈');
    const contentDistinct = new Set(contentLiveVals.map((x) => x.value));
    const contentNearEnd = contentLiveVals.length ? contentLiveVals[contentLiveVals.length - 1] : null;
    const contentLiveDevPct = contentNearEnd ? Math.abs(contentNearEnd.value - thinkFinal) / thinkFinal * 100 : null;
    assert(contentLiveDevPct != null && contentLiveDevPct <= 15, `思考题正文流式速度偏差 ${contentLiveDevPct == null ? '无样本' : contentLiveDevPct.toFixed(1) + '%'} 超过 15%`);
    const reasonDevPct = Math.abs(think.msg.reasoningTps - thinkFinal) / thinkFinal * 100;
    assert(reasonDevPct <= 15, `思考速度 ${think.msg.reasoningTps} 与最终 timings ${thinkFinal} 偏差 ${reasonDevPct.toFixed(1)}% 超过 15%`);
    console.log(`  ok  medium 思考题：${think.elapsedMs}ms，流式 ${think.liveSampleCount} 条快照（思考中 ${thinkLiveReason.length} 条 / 正文 ${thinkContentSnaps.length} 条 / 正文速度 ${contentDistinct.size} 种）`);
    console.log(`      思考 ${think.msg.reasoningTokens} tok（精确 ${think.reasoningExactTokens}）/${think.msg.reasoningTps} tok/s（vs final ${thinkFinal}，偏差 ${reasonDevPct.toFixed(1)}%），正文 ${think.msg.contentTokens} tok / ${think.msg.contentTps} tok/s（末次流式 ${contentNearEnd.value}，偏差 ${contentLiveDevPct.toFixed(1)}%）；meta「${think.endSnap.perf}」`);
    await h.cdp.shot(path.join(SHOTS, 'real-think-done.png'));

    // 全程检查
    assert(h.router.exitCode === null, '验证期间 router 不应退出/重启');
    assert.equal(await h.cdp.eval('window.__reqBodies.length'), 2, '应恰好 2 次真实对话请求');
    assert.equal(h.cdp.exceptions.length, 0, `未捕获异常：${h.cdp.exceptions.join(' | ')}`);
    assert.equal(h.cdp.consoleErrors.length, 0, `意外 console.error：${h.cdp.consoleErrors.join(' | ')}`);
  } catch (e) {
    fatal = (e && e.stack) || String(e);
    console.error(`REAL 验收异常：${fatal}`);
    try { if (h.cdp) await h.cdp.shot(path.join(SHOTS, 'real-FAIL.png')); } catch {}
  } finally {
    const routerPid = h.router ? h.router.pid : null;
    await h.cleanup();
    let portClosed = false;
    try {
      const r = await httpJson(PORT, 'GET', '/health', null, 1200);
      portClosed = false;
    } catch { portClosed = true; }
    fs.mkdirSync(QAROOT, { recursive: true });
    const out = {
      suite: 'v3.2 T1-2 真实 Qwen4 验收',
      startedAt,
      finishedAt: new Date().toISOString(),
      status: fatal ? 'failed' : 'passed',
      fatal,
      environment: {
        routerCommand: h.routerInfo && h.routerInfo.cmd,
        routerPid,
        routerKilled: !h.router || h.router.exitCode !== null,
        portClosed,
        port: PORT,
        modelId: MODEL_ID,
        modelDir: MODEL_DIR,
        isolatedUserData: true,
        touchedRealSettings: false
      },
      steps: h.steps,
      routerLogTail: h.routerLog.slice(-4000)
    };
    fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2));
    fs.writeFileSync(LOG_FILE, h.routerLog || '');
    console.log(`\nv3.2 T1-2 真实 Qwen4 验收: ${fatal ? 'FAILED' : 'PASSED'}, steps=${h.steps.length}, routerPid=${routerPid}, routerKilled=${out.environment.routerKilled}, portClosed=${portClosed}`);
    process.exitCode = fatal ? 1 : 0;
  }
}

run().catch((e) => { console.error(e); process.exitCode = 1; });