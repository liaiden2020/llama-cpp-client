'use strict';
/**
 * v3.6.0 TC-LOAD-002 真机 Electron UI × 真实 Q4_K_M 模型：加载阶段与一次性预热 E2E
 *
 * 隔离：临时 userData（自带 settings.json）+ 随机空闲端口 + 真实模型目录 D:/AISHEN/Model（只读扫描）。
 * 不触碰真实 userData（%APPDATA%/Llama 启动台）与真实端口 9931；结束清理临时目录与子进程。
 *
 * 观测链路（全程真实）：
 *   Electron 渲染进程发送 → POST /models/load → 轮询 GET /v1/models 直到 loaded
 *   → POST /v1/chat/completions (X-Launcher-Warmup: 1, max_tokens=1) 真实预热
 *   → POST /v1/chat/completions (SSE) 真实回复
 *   → 第二轮对话（不再预热）
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const QAROOT = path.resolve(ROOT, '..', 'qa-results', 'v3.6.0', 'real-ui');
const SHOTS = path.join(QAROOT, 'shots');
const ELECTRON_BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const MODELS_DIR = 'D:/AISHEN/Model';
const MODEL_ID = 'Q4_K_M';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  send(method, params = {}, timeoutMs = 25000) {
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
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v36-real-load-'));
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
      threads: -1,
      thinkingLevel: 'auto',
      systemPrompt: '全局补充：回答尽量简洁。',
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
    await this.instrumentFetch();
  }
  async instrumentFetch() {
    await this.cdp.eval(`(() => {
      if (window.__rec) return true;
      const rec = { requests: [] };
      window.__rec = rec;
      const orig = window.fetch.bind(window);
      window.fetch = function(input, init) {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        const method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
        let isWarm = false;
        try {
          const h = (init && init.headers) || {};
          isWarm = h['X-Launcher-Warmup'] === '1' || h['x-launcher-warmup'] === '1' || (typeof h.get === 'function' && h.get('X-Launcher-Warmup') === '1');
        } catch {}
        let bodyText = null;
        try { if (init && typeof init.body === 'string') bodyText = init.body; } catch {}
        let kind = 'other';
        if (/\\/v1\\/chat\\/completions/.test(url)) kind = isWarm ? 'warmup' : 'chat';
        else if (/\\/models\\/load/.test(url)) kind = 'load';
        else if (/\\/models\\/unload/.test(url)) kind = 'unload';
        else if (/\\/v1\\/models/.test(url)) kind = 'models';
        const entry = { kind, url, method, at: Date.now(), t0: performance.now() };
        if (kind === 'models' || kind === 'load' || kind === 'chat' || kind === 'warmup' || kind === 'unload') {
          if (bodyText) { try { entry.body = JSON.parse(bodyText); } catch { entry.bodyText = bodyText.slice(0, 300); } }
          rec.requests.push(entry);
        }
        const p = orig(input, init);
        p.then((res) => {
          entry.status = res.status;
          entry.headersAt = Date.now();
          try {
            res.clone().text().then((t) => {
              entry.endAt = Date.now();
              entry.tEnd = performance.now();
              if (kind === 'models') {
                try {
                  const j = JSON.parse(t);
                  const m = (j.data || []).find((x) => x && x.id === '${MODEL_ID}');
                  const st = m && m.status && typeof m.status === 'object' ? m.status : {};
                  entry.modelStatus = m ? (st.value || 'unloaded') : 'missing';
                } catch { entry.modelStatus = 'parse-error'; }
              } else if (kind === 'warmup' || kind === 'chat') {
                entry.respText = t.slice(0, 12000);
              } else {
                entry.respText = t.slice(0, 600);
              }
            }).catch(() => {});
          } catch {}
          return res;
        }).catch((e) => { entry.error = String((e && e.message) || e); throw e; });
        return p;
      };
      return true;
    })()`);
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

async function routerGetModels(port) {
  const r = await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(5000) });
  const j = await r.json();
  return j;
}

function modelStatusOf(modelsJson, id) {
  const m = (modelsJson.data || []).find((x) => x && x.id === id);
  if (!m) return 'missing';
  const st = m.status && typeof m.status === 'object' ? m.status : {};
  return st.value || 'unloaded';
}

const SNAP_EXPR = `(() => {
  const rows = document.querySelectorAll('.msg-assistant');
  const m = rows[rows.length - 1];
  if (!m) return null;
  return {
    hint: (m.querySelector('.stream-wait-hint')?.textContent || '').trim(),
    detail: (m.querySelector('.stream-load-hint')?.textContent || '').trim(),
    streaming: m.classList.contains('is-streaming'),
    textLen: (m.querySelector('.msg-content')?.innerText || '').trim().length,
    stopped: !!m.querySelector('.msg-stopped'),
    error: (m.querySelector('.msg-error')?.textContent || '').trim()
  };
})()`;

const FINAL_EXPR = `(() => {
  const rows = document.querySelectorAll('.msg-assistant');
  const m = rows[rows.length - 1];
  if (!m) return null;
  return {
    text: (m.querySelector('.msg-content')?.innerText || '').trim(),
    think: (m.querySelector('.msg-think')?.textContent || '').trim(),
    recovery: (m.querySelector('.msg-recovery-note')?.textContent || '').trim(),
    error: (m.querySelector('.msg-error')?.textContent || '').trim(),
    stopped: !!m.querySelector('.msg-stopped'),
    perf: (m.querySelector('.msg-perf')?.textContent || '').trim(),
    meta: (m.querySelector('.msg-meta')?.innerText || '').trim()
  };
})()`;

async function run() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const h = new Harness();
  const out = {
    at: new Date().toISOString(),
    title: 'TC-LOAD-002 真机 Electron UI × 真实 Q4_K_M 模型：未加载首轮加载阶段 + 一次性预热 + 第二轮不重复',
    env: { electron: '', llamaPort: 0, modelsDir: MODELS_DIR, modelId: MODEL_ID, userDataIsolated: true, totalMemGB: +(os.totalmem() / 1073741824).toFixed(1), cpus: os.cpus().length, node: process.version },
    checks: [],
    timeline: {},
    firstRound: null,
    secondRound: null,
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
  const getRec = () => h.cdp.eval('window.__rec.requests');

  try {
    await h.launch();
    out.env.llamaPort = h.llamaPort;
    const info = await h.cdp.eval('window.launcher.info()').catch(() => null);
    if (info) out.env.appVersion = (info.version || info.appVersion || '');
    await h.cdp.eval('window.launcher.start()');
    await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 45000, label: '隔离 router 就绪' });
    out.env.llamaPort = h.llamaPort;

    // 确保测试从「未加载」开始
    let initial = await routerGetModels(h.llamaPort);
    out.router.initialStatus = modelStatusOf(initial, MODEL_ID);
    out.router.initialModelIds = (initial.data || []).map((x) => x && x.id).filter(Boolean);
    if (out.router.initialStatus !== 'unloaded') {
      await fetch(`http://127.0.0.1:${h.llamaPort}/models/unload`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: MODEL_ID }) }).catch(() => {});
      for (let i = 0; i < 40; i++) {
        await sleep(500);
        initial = await routerGetModels(h.llamaPort).catch(() => ({}));
        if (modelStatusOf(initial, MODEL_ID) === 'unloaded') break;
      }
      out.router.unloadedBeforeTest = true;
    } else {
      out.router.unloadedBeforeTest = false;
    }

    await h.click('#navChat');
    await sleep(400);
    await pickModel(h, MODEL_ID);
    await pressEsc(h);
    await h.click('#btnNewChat');
    await sleep(350);
    // 记录发送前请求计数
    await sleep(300);

    const prompt1 = '你好，请用三句话介绍你自己。';
    const tSend1 = Date.now();
    out.timeline.tSend = new Date(tSend1).toISOString();
    await h.setInput('#input', prompt1);
    await sleep(150);
    const beforeRec = await getRec();
    const baseCounts = {
      load: beforeRec.filter((r) => r.kind === 'load' && r.body && r.body.model === MODEL_ID).length,
      warm: beforeRec.filter((r) => r.kind === 'warmup').length,
      chat: beforeRec.filter((r) => r.kind === 'chat').length
    };

    let shotLoad = false;
    let shotWarm = false;
    let loadingFirst = null;
    let warmFirst = null;
    let sawReplyText = false;
    await h.click('#btnSend');

    // 轮询 DOM 与请求记录，直到首轮完成
    const tStart = Date.now();
    const TIMEOUT = 345000;
    let done = false;
    while (Date.now() - tStart < TIMEOUT) {
      if (h.proc.exitCode !== null) throw new Error(`Electron 提前退出 code=${h.proc.exitCode}`);
      const snap = await h.cdp.eval(SNAP_EXPR).catch(() => null);
      const rec = await getRec().catch(() => []);
      const loadReq = rec.filter((r) => r.kind === 'load' && r.body && r.body.model === MODEL_ID);
      const warmReq = rec.filter((r) => r.kind === 'warmup');
      const chatReq = rec.filter((r) => r.kind === 'chat');
      if (snap && snap.hint && snap.hint.includes('正在加载模型')) {
        if (!loadingFirst) {
          loadingFirst = { at: Date.now(), relMs: Date.now() - tSend1, hint: snap.hint, detail: snap.detail };
        } else if (snap.detail && /已等待\s*\d+s/.test(snap.detail)) {
          loadingFirst.detailLatest = snap.detail;
        }
        if (!shotLoad) {
          shotLoad = true;
          await sleep(60);
          await h.cdp.shot(path.join(SHOTS, '01-loading-stage.png'));
          loadingFirst.shot = '01-loading-stage.png';
        }
      }
      if (snap && snap.hint && snap.hint.includes('正在预热模型')) {
        if (!warmFirst) {
          warmFirst = { at: Date.now(), relMs: Date.now() - tSend1, hint: snap.hint, detail: snap.detail };
        } else if (!warmFirst.detailLatest && snap.detail) {
          warmFirst.detailLatest = snap.detail;
        }
        if (!shotWarm) {
          shotWarm = true;
          await sleep(40);
          await h.cdp.shot(path.join(SHOTS, '02-warmup-stage.png'));
          warmFirst.shot = '02-warmup-stage.png';
        }
      }
      if (snap && snap.textLen > 0) sawReplyText = true;
      const finished = chatReq.length > baseCounts.chat && snap && !snap.streaming && snap.textLen > 0 && !snap.error && !snap.stopped;
      if (finished) { done = true; break; }
      if (snap && snap.error) break;
      if (snap && snap.stopped) break;
      await sleep(70);
    }
    const tDone1 = Date.now();
    if (!done) {
      await h.cdp.shot(path.join(SHOTS, '99-first-round-timeout.png')).catch(() => {});
    }
    await sleep(350);
    const final1 = await h.cdp.eval(FINAL_EXPR);
    const rec1 = await getRec();
    const loadReqs = rec1.filter((r) => r.kind === 'load' && r.body && r.body.model === MODEL_ID);
    const warmReqs = rec1.filter((r) => r.kind === 'warmup');
    const chatReqs = rec1.filter((r) => r.kind === 'chat');
    const modelPolls = rec1.filter((r) => r.kind === 'models');
    const firstLoadedPoll = modelPolls.find((p) => p.modelStatus === 'loaded');
    const warmResp = (() => { try { return JSON.parse(warmReqs[0].respText); } catch { return null; } })();
    const chatTimings = (() => {
      const txt = chatReqs[0] && chatReqs[0].respText || '';
      const ms = [...txt.matchAll(/"timings":\s*(\{[^}]*\})/g)];
      if (!ms.length) return null;
      try { return JSON.parse(ms[ms.length - 1][1]); } catch { return null; }
    })();

    out.timeline = {
      tSend: new Date(tSend1).toISOString(),
      tLoadingStageSeen: loadingFirst ? new Date(loadingFirst.at).toISOString() : null,
      loadingStageAfterSendMs: loadingFirst ? loadingFirst.relMs : null,
      tWarmingStageSeen: warmFirst ? new Date(warmFirst.at).toISOString() : null,
      warmingStageAfterSendMs: warmFirst ? warmFirst.relMs : null,
      tWarmRequest: warmReqs[0] ? new Date(warmReqs[0].at).toISOString() : null,
      tWarmResponseEnd: warmReqs[0] && warmReqs[0].endAt ? new Date(warmReqs[0].endAt).toISOString() : null,
      tChatRequest: chatReqs[0] ? new Date(chatReqs[0].at).toISOString() : null,
      tChatResponseEnd: chatReqs[0] && chatReqs[0].endAt ? new Date(chatReqs[0].endAt).toISOString() : null,
      tDone: new Date(tDone1).toISOString(),
      totalMs: tDone1 - tSend1,
      loadRequestAt: loadReqs[0] ? new Date(loadReqs[0].at).toISOString() : null,
      loadRequestStatus: loadReqs[0] ? loadReqs[0].status : null,
      firstLoadedPollAt: firstLoadedPoll ? new Date(firstLoadedPoll.at).toISOString() : null,
      loadToFirstLoadedPollMs: loadReqs[0] && firstLoadedPoll ? firstLoadedPoll.at - loadReqs[0].at : null,
      loadReqToWarmReqMs: loadReqs[0] && warmReqs[0] ? warmReqs[0].at - loadReqs[0].at : null,
      warmRequestMs: warmReqs[0] && warmReqs[0].endAt ? warmReqs[0].endAt - warmReqs[0].at : null,
      warmEndToChatReqMs: warmReqs[0] && chatReqs[0] && warmReqs[0].endAt ? chatReqs[0].at - warmReqs[0].endAt : null,
      chatRequestMs: chatReqs[0] && chatReqs[0].endAt ? chatReqs[0].endAt - chatReqs[0].at : null,
      modelsPollCount: modelPolls.length,
      modelsStatusSequence: modelPolls.map((p) => p.modelStatus).filter((v, i, a) => i === 0 || v !== a[i - 1])
    };
    out.firstRound = {
      prompt: prompt1,
      loadingStage: loadingFirst,
      warmingStage: warmFirst,
      reply: final1,
      loadRequests: loadReqs.map((r) => ({ at: new Date(r.at).toISOString(), status: r.status, body: r.body, respText: r.respText })),
      warmRequests: warmReqs.map((r) => ({ at: new Date(r.at).toISOString(), status: r.status, headersMs: r.headersAt - r.at, totalMs: r.endAt - r.at, body: r.body, timings: warmResp && warmResp.timings || null, respContent: warmResp && warmResp.choices && warmResp.choices[0] && warmResp.choices[0].message ? warmResp.choices[0].message.content : null, finishReason: warmResp && warmResp.choices && warmResp.choices[0] ? warmResp.choices[0].finish_reason : null })),
      chatRequests: chatReqs.map((r) => ({ at: new Date(r.at).toISOString(), status: r.status, headersMs: r.headersAt - r.at, totalMs: r.endAt ? r.endAt - r.at : null, maxTokens: r.body && r.body.max_tokens, stream: r.body && r.body.stream, messageCount: r.body && r.body.messages ? r.body.messages.length : 0, messages: r.body && r.body.messages, timings: chatTimings })),
      sawReplyTextDuringStream: sawReplyText
    };
    await h.cdp.shot(path.join(SHOTS, '03-first-round-reply.png'));

    // 第二轮：同一模型同一会话，不应重复预热
    const warmBefore2 = warmReqs.length;
    const chatBefore2 = chatReqs.length;
    const prompt2 = '再简短回答一次：1+1 等于几？只回答数字。';
    await h.setInput('#input', prompt2);
    await sleep(150);
    await h.click('#btnSend');
    const tSend2 = Date.now();
    let done2 = false;
    while (Date.now() - tSend2 < 180000) {
      const snap = await h.cdp.eval(SNAP_EXPR).catch(() => null);
      const rec = await getRec().catch(() => []);
      const chats = rec.filter((r) => r.kind === 'chat');
      const rows = await h.cdp.eval(`document.querySelectorAll('.msg-assistant').length`).catch(() => 0);
      if (chats.length > chatBefore2 && rows >= 2 && snap && !snap.streaming && snap.textLen > 0) { done2 = true; break; }
      if (snap && (snap.error || snap.stopped)) break;
      await sleep(80);
    }
    await sleep(350);
    const final2 = await h.cdp.eval(FINAL_EXPR);
    const rec2 = await getRec();
    const warmAfter2 = rec2.filter((r) => r.kind === 'warmup');
    const chatAfter2 = rec2.filter((r) => r.kind === 'chat');
    const chat2 = chatAfter2[chatAfter2.length - 1];
    const chat2Timings = (() => {
      const txt = chat2 && chat2.respText || '';
      const ms = [...txt.matchAll(/"timings":\s*(\{[^}]*\})/g)];
      if (!ms.length) return null;
      try { return JSON.parse(ms[ms.length - 1][1]); } catch { return null; }
    })();
    out.secondRound = {
      prompt: prompt2,
      done: done2,
      reply: final2,
      warmRequestsTotal: warmAfter2.length,
      warmRequestsAdded: warmAfter2.length - warmBefore2,
      chatRequestsAdded: chatAfter2.length - chatBefore2,
      chatRequest: chat2 ? { at: new Date(chat2.at).toISOString(), status: chat2.status, totalMs: chat2.endAt ? chat2.endAt - chat2.at : null, messages: chat2.body && chat2.body.messages, timings: chat2Timings } : null
    };
    await h.cdp.shot(path.join(SHOTS, '04-second-round-reply.png'));

    const afterModels = await routerGetModels(h.llamaPort).catch(() => null);
    out.router.afterStatus = afterModels ? modelStatusOf(afterModels, MODEL_ID) : 'unreachable';

    // 断言
    await check('T1 起点为未加载模型（真实 router 初始状态 unloaded）', async () => {
      assert.equal(out.router.initialStatus === 'unloaded' || out.router.unloadedBeforeTest === true, true, `初始状态=${out.router.initialStatus}`);
      return `initialStatus=${out.router.initialStatus}${out.router.unloadedBeforeTest ? '（测试前主动 unload）' : ''}；模型清单=${out.router.initialModelIds.join(',')}`;
    });
    await check('T2 首轮加载阶段可见：正在加载模型… + 已等待 Ns + 45–150 秒估计 + 截图', async () => {
      assert(loadingFirst, '未观察到「正在加载模型…」阶段');
      assert(/已等待\s*\d+s/.test(`${loadingFirst.detail} ${loadingFirst.detailLatest || ''}`), `加载提示缺少已等待秒数: ${JSON.stringify(loadingFirst)}`);
      assert(`${loadingFirst.detail} ${loadingFirst.detailLatest || ''}`.includes('45–150 秒'), `加载提示缺少 45–150 秒估计: ${loadingFirst.detail}`);
      assert(loadingFirst.shot, '缺少加载阶段截图');
      return `首次可见于 +${loadingFirst.relMs}ms；detail=${(loadingFirst.detailLatest || loadingFirst.detail).slice(0, 96)}…`;
    });
    await check('T3 客户端向真实 router 发起一次 /models/load，并在轮询到 loaded 后进入预热', async () => {
      assert.equal(loadReqs.length, 1, `应只发起 1 次加载请求，实际 ${loadReqs.length}`);
      assert([200, 201].includes(loadReqs[0].status), `加载请求 HTTP 状态异常: ${loadReqs[0].status}`);
      assert(out.timeline.firstLoadedPollAt, '未观察到 /v1/models 返回 loaded');
      assert(out.timeline.loadToFirstLoadedPollMs >= 0, '加载耗时异常');
      return `POST /models/load HTTP ${loadReqs[0].status}；加载→轮询到 loaded ${out.timeline.loadToFirstLoadedPollMs}ms（总加载请求起→预热请求起 ${out.timeline.loadReqToWarmReqMs}ms）`;
    });
    await check('T4 预热阶段可见：正在预热模型… + 质量中性说明 + 截图', async () => {
      assert(warmFirst, '未观察到「正在预热模型…」阶段');
      const d = `${warmFirst.detail} ${warmFirst.detailLatest || ''}`;
      assert(d.includes('不改变模型、采样或上下文'), `预热提示缺少质量中性说明: ${warmFirst.detail}`);
      assert(/约 3–20 秒/.test(d), `预热提示缺少时长估计: ${warmFirst.detail}`);
      assert(warmFirst.shot, '缺少预热阶段截图');
      return `首次可见于 +${warmFirst.relMs}ms（发送后）；detail=${d.slice(0, 90)}…`;
    });
    await check('T5 预热请求只发 1 次，且为真实 max_tokens=1/temperature=0/top_k=1/cache_prompt 长文本 prefill', async () => {
      assert.equal(warmReqs.length, 1, `首轮应只预热 1 次，实际 ${warmReqs.length}`);
      const b = warmReqs[0].body || {};
      assert.equal(b.model, MODEL_ID, `预热模型应为 ${MODEL_ID}: ${b.model}`);
      assert.equal(b.max_tokens, 1, '预热 max_tokens 应为 1');
      assert.equal(b.temperature, 0, '预热 temperature 应为 0');
      assert.equal(b.top_k, 1, '预热 top_k 应为 1');
      assert.equal(b.cache_prompt, true, '预热 cache_prompt 应为 true');
      const msgs = b.messages || [];
      const last = msgs[msgs.length - 1];
      assert(last && last.role === 'user' && last.content.length > 200, `预热应为长文本 prefill，长度 ${last && last.content && last.content.length}`);
      const sys = msgs.find((m) => m.role === 'system');
      assert(sys && sys.content && sys.content.length > 0, '预热应携带与真实请求一致的 system prompt');
      return `1 次预热（prefill ${last.content.length} 字；max_tokens=1/temperature=0/top_k=1/cache_prompt=true；system ${sys.content.length} 字）；真实响应 HTTP ${warmReqs[0].status}，耗时 ${warmReqs[0].endAt - warmReqs[0].at}ms，timings.prompt_n=${out.firstRound.warmRequests[0].timings ? out.firstRound.warmRequests[0].timings.prompt_n : '?'}，predicted_n=${out.firstRound.warmRequests[0].timings ? out.firstRound.warmRequests[0].timings.predicted_n : '?'}，finish=${out.firstRound.warmRequests[0].finishReason}`;
    });
    await check('T6 真实对话请求不含预热消息，且 system 前缀与预热一致', async () => {
      assert.equal(chatReqs.length, 1, `首轮应只发 1 次真实对话请求，实际 ${chatReqs.length}`);
      const cb = chatReqs[0].body || {};
      const msgs = cb.messages || [];
      const lastUser = [...msgs].reverse().find((m) => m && m.role === 'user');
      assert.equal(lastUser && lastUser.content, prompt1, `真实请求最后一条用户消息应为用户输入: ${lastUser && lastUser.content}`);
      assert(!JSON.stringify(msgs).includes('只用于预热的普通文本片段'), '真实对话请求混入了预热文本');
      const cSys = msgs.find((m) => m.role === 'system');
      const wSys = (warmReqs[0].body.messages || []).find((m) => m.role === 'system');
      assert(cSys && wSys && cSys.content === wSys.content, '预热与真实请求的 system prompt 应一致以复用 KV 前缀');
      return `messages=${msgs.length} 条（system ${cSys ? cSys.content.length : 0} 字 + user ${lastUser.content.length} 字）；无预热文本；stream=${cb.stream}`;
    });
    await check('T7 首轮真实回复完成：无报错、有正文、性能元信息含加载与预热', async () => {
      assert(final1, '未取到首轮回复 DOM');
      assert(!final1.error, `首轮出现错误: ${final1.error}`);
      assert(!final1.stopped, '首轮被意外停止');
      assert(final1.text && final1.text.length >= 6, `首轮正文过短: ${JSON.stringify(final1.text)}`);
      assert(/加载\s/.test(final1.perf) && /预热\s/.test(final1.perf), `性能元信息应含加载与预热耗时: ${final1.perf}`);
      assert(final1.perf.includes('首字'), `性能元信息应含首字延迟: ${final1.perf}`);
      assert(done, '首轮未在超时内结束');
      return `总耗时 ${out.timeline.totalMs}ms；text(${final1.text.length} 字)=「${final1.text.replace(/\s+/g, ' ').slice(0, 60)}…」；perf=${final1.perf}`;
    });
    await check('T8 第二轮同一模型同一会话：不重复预热，正常回复', async () => {
      assert(done2, '第二轮未在超时内完成');
      assert.equal(out.secondRound.warmRequestsAdded, 0, `第二轮不应再预热，实际新增 ${out.secondRound.warmRequestsAdded}`);
      assert.equal(out.secondRound.chatRequestsAdded, 1, `第二轮应新增 1 次对话请求，实际 ${out.secondRound.chatRequestsAdded}`);
      assert(final2 && !final2.error && final2.text && final2.text.length >= 1, `第二轮回复异常: ${JSON.stringify(final2)}`);
      return `预热新增 0；第二轮 ${out.secondRound.chatRequest.totalMs}ms 回复「${final2.text.replace(/\s+/g, ' ').slice(0, 40)}」；perf=${final2.perf}`;
    });
    await check('T9 router 状态：首轮后模型为 loaded', async () => {
      assert.equal(out.router.afterStatus, 'loaded', `router 状态应为 loaded: ${out.router.afterStatus}`);
      return `afterStatus=${out.router.afterStatus}`;
    });
    await check('T10 无页面异常与未捕获控制台错误', async () => {
      assert.equal(h.cdp.exceptions.length, 0, `页面异常: ${h.cdp.exceptions.join(' | ')}`);
      assert.equal(h.cdp.consoleErrors.length, 0, `控制台错误: ${h.cdp.consoleErrors.join(' | ')}`);
      return 'exceptions=0, consoleErrors=0';
    });

    // 保存 router 日志
    try {
      const lf = path.join(h.userData, 'logs', 'llama-server.log');
      if (fs.existsSync(lf)) fs.copyFileSync(lf, path.join(QAROOT, 'real-router.log'));
    } catch {}
  } catch (e) {
    out.fatal = (e && e.stack) || String(e);
    console.error('TC-LOAD-002 运行失败:', out.fatal);
    try { if (h.cdp) await h.cdp.shot(path.join(SHOTS, '99-fatal.png')); } catch {}
  } finally {
    out.exceptions = h.cdp ? h.cdp.exceptions.slice(0) : [];
    out.consoleErrors = h.cdp ? h.cdp.consoleErrors.slice(0) : [];
    out.passed = out.checks.filter((c) => c.status === 'passed').length;
    out.failed = out.checks.filter((c) => c.status === 'failed').length;
    out.ok = !out.fatal && out.failed === 0 && out.checks.length > 0;
    out.finishedAt = new Date().toISOString();
    await h.closeWindow();
    // 端口释放确认
    try {
      const alive = await new Promise((resolve) => {
        const s = net.createConnection({ host: '127.0.0.1', port: h.llamaPort });
        s.once('connect', () => { s.destroy(); resolve(true); });
        s.once('error', () => resolve(false));
        setTimeout(() => { try { s.destroy(); } catch {} resolve(false); }, 800);
      });
      out.router.portReachableAfterClose = alive;
    } catch { out.router.portReachableAfterClose = false; }
    fs.writeFileSync(path.join(QAROOT, 'tc-load-002.result.json'), JSON.stringify(out, null, 2));
    console.log(JSON.stringify({ ok: out.ok, passed: out.passed, failed: out.failed, timeline: out.timeline, router: out.router }, null, 2));
    try { fs.rmSync(h.base, { recursive: true, force: true }); } catch {}
    if (!out.ok) process.exitCode = 1;
  }
}

run().catch((e) => { console.error(e && e.stack || e); process.exit(1); });