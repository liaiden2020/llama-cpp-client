'use strict';
/**
 * v3.2 T1-1 真实 Qwen4 验收（隔离 19931 路由 + 临时 userData；不碰 9931 / 真实 settings.json）
 * 真实入口：llama.exe serve --port 19931 --models-dir D:\AISHEN\Model ... → Electron 启动台 → 底栏四档+跟随。
 * 同一模型常驻（不重启服务），依次 auto/low/medium/high/off 发送同一道鸡兔同笼题，记录请求体、回复、
 * reasoning 精确 token 数（/tokenize）、元信息与耗时；运行前无游戏等重型进程占用内存。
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
const POC_MODE = process.env.T11_POC_QUESTION === '1';
const QAROOT = path.resolve(REPO, 'qa-results', 'v3.2', 't1-1');
const SHOTS = path.join(QAROOT, POC_MODE ? 'real-poc-shots' : 'real-shots');
const OUT_FILE = path.join(QAROOT, POC_MODE ? 'e2e-real-poc-result.json' : 'e2e-real-result.json');
const LOG_FILE = path.join(QAROOT, POC_MODE ? 'e2e-real-poc-router.log' : 'e2e-real-router.log');
const ELECTRON_BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const LLAMA_EXE = path.join(REPO, 'llama.exe');
const MODEL_DIR = 'D:\\AISHEN\\Model';
const PORT = 19931;
const MODEL_ID = 'Q4_K_M';
// 默认短题验证 UI 全链路；T11_POC_QUESTION=1 用 T0-1 固定题复核真实模型下的档位 token 差异（low/medium/high）
const QUESTION = POC_MODE
  ? '请解决下面的问题，先完整推理，再在最后用一行写出答案：某班有 45 名学生，每人至少参加数学、物理、化学三个兴趣小组中的一个。已知参加数学的有 25 人，参加物理的有 20 人，参加化学的有 18 人；同时参加数学和物理的有 8 人，同时参加物理和化学的有 6 人；同时参加数学和化学的有 7 人；三个小组都参加的有 3 人。问：只参加一个小组的有多少人？'
  : '一个笼子里有鸡和兔共 10 只，脚共 28 只。鸡和兔各有多少只？请先完整推理，再在最后一行写出答案。';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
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
    await sleep(260);
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, Buffer.from(r.data, 'base64'));
    return fp;
  }
  close() { try { this.ws.close(); } catch {} }
}

class RealHarness {
  constructor() {
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-t11-real-'));
    this.userData = path.join(this.base, 'userData');
    fs.mkdirSync(this.userData, { recursive: true });
    this.router = null;
    this.routerLog = '';
    this.cdp = null;
    this.proc = null;
    this.results = [];
    this.steps = [];
    this.routerAt = null;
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
          if (m.status === 200) return { healthMs: Date.now() - start, models: m.json, cmd: `llama.exe serve --host 127.0.0.1 --port ${PORT} --models-dir ${MODEL_DIR} -c 16384 -np 1 -fa on --no-reasoning-preserve` };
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
      await sleep(250);
    }
    if (!wsUrl) throw new Error(`35 秒内未找到 Electron 调试目标\n${stderr.slice(-1200)}`);
    this.cdp = new CdpClient(wsUrl);
    await this.cdp.ready;
    await this.cdp.send('Runtime.enable');
    await this.cdp.send('Page.enable');
    await this.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await this.cdp.waitFor('!!window.launcher && !!document.getElementById("navAgents")', { timeout: 20000, label: '启动台首屏就绪' });
    await sleep(700);
    await this.cdp.eval(`(() => { const b = document.getElementById('btnUpdateLater'); if (b) b.click(); return true; })()`);
    await this.cdp.eval(`(() => {
      window.__reqBodies = [];
      if (!window.__origFetchForThinking) {
        window.__origFetchForThinking = window.fetch.bind(window);
        window.fetch = function(input, init) {
          try {
            const url = typeof input === 'string' ? input : (input && input.url) || '';
            const b = init && typeof init.body === 'string' ? init.body : null;
            if (/\\/v1\\/chat\\/completions/.test(url) && b && !(init && init.headers && (init.headers['X-Launcher-Warmup'] === '1' || init.headers['x-launcher-warmup'] === '1'))) window.__reqBodies.push(JSON.parse(b));
          } catch {}
          return window.__origFetchForThinking(input, init);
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
      await sleep(800);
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
  async tokenCount(text) {
    if (!text) return 0;
    const r = await httpJson(PORT, 'POST', '/tokenize', { model: MODEL_ID, content: text }, 15000);
    assert.equal(r.status, 200, `tokenize 失败 status=${r.status} ${r.raw.slice(0, 200)}`);
    return Array.isArray(r.json.tokens) ? r.json.tokens.length : 0;
  }
  async record(level, expected, sendTimeout) {
    await this.click('#btnNewChat');
    await sleep(280);
    // 新会话全局默认 auto，先点击目标档位（含 auto 也显式点，走草稿覆盖→写入 conv.thinkingLevel 路径）
    await this.switchLevel(level);
    const before = await this.cdp.eval('window.__reqBodies.length');
    await this.setInput('#input', QUESTION);
    await this.cdp.waitFor(`!document.getElementById('btnSend').disabled`, { timeout: 5000, label: '发送按钮可用' });
    const t0 = Date.now();
    await this.click('#btnSend');
    try {
      await this.cdp.waitFor(`window.__reqBodies.length > ${before} && !document.querySelector('.msg-assistant.is-streaming') && (() => { const rows = document.querySelectorAll('#messages .msg-assistant'); const last = rows[rows.length - 1]; return !!(last && (last.querySelector('.msg-actions') || last.querySelector('.msg-error'))); })()`, { timeout: sendTimeout, interval: 250, label: `${level} 回复完成` });
    } catch (e) {
      const diag = await this.cdp.eval(`(() => ({
        reqs: window.__reqBodies.length, service: document.body.dataset.service,
        streaming: document.querySelectorAll('.msg-assistant.is-streaming').length,
        text: (document.getElementById('messages')?.innerText || '').slice(-600)
      }))()`);
      throw new Error(`${e.message} | diag=${JSON.stringify(diag)} | routerAlive=${this.router.exitCode === null}`);
    }
    const elapsedMs = Date.now() - t0;
    await sleep(350);
    const lastReq = await this.cdp.eval('window.__reqBodies[window.__reqBodies.length - 1]');
    const ui = await this.cdp.eval(`(() => {
      const rows = Array.from(document.querySelectorAll('#messages .msg-assistant'));
      const last = rows[rows.length - 1];
      if (!last) return null;
      const think = last.querySelector('.msg-think');
      const reasoning = last.querySelector('.reasoning');
      return {
        hasReasoning: !!reasoning,
        reasoningText: reasoning ? (reasoning.querySelector('.reasoning-body')?.textContent || '') : '',
        thinkText: think ? think.textContent : '',
        thinkClass: think ? think.className : '',
        contentText: (last.querySelector('.msg-content')?.textContent || '').trim(),
        perfText: (last.querySelector('.msg-perf')?.textContent || '').trim(),
        errText: (last.querySelector('.msg-error')?.textContent || '').trim(),
        trunc: !!last.querySelector('[data-continue]')
      };
    })()`);
    const conv = await this.latestConv();
    const lastMsg = conv ? (conv.messages || []).filter((m) => m.role === 'assistant').pop() : null;
    const reasoningFull = (lastMsg && lastMsg.reasoning) || ui.reasoningText || '';
    const reasoningTokens = await this.tokenCount(reasoningFull);
    // 请求体契约（T0-1 实证：off→enable_thinking:false；low→reasoning_effort:low；medium→high；high→xhigh；auto 不发）
    assert(!('reasoning_budget' in lastReq), `${level} 不得发送 reasoning_budget`);
    assert(!(lastReq.chat_template_kwargs && lastReq.reasoning_effort), `${level} 不得混发字段`);
    if (level === 'auto') {
      assert(!('reasoning_effort' in lastReq) && !('chat_template_kwargs' in lastReq), `auto 不应发思考字段，实际 ${JSON.stringify({ re: lastReq.reasoning_effort, ctk: lastReq.chat_template_kwargs })}`);
    } else if (level === 'off') {
      assert.deepEqual(lastReq.chat_template_kwargs, { enable_thinking: false }, 'off 只发 chat_template_kwargs.enable_thinking=false');
      assert(!('reasoning_effort' in lastReq));
    } else {
      assert.equal(lastReq.reasoning_effort, expected, `${level} 应映射为顶层 reasoning_effort=${expected}`);
      assert(!('chat_template_kwargs' in lastReq), `${level} 不应发 chat_template_kwargs`);
    }
    assert(!ui.errText, `${level} 不应报错：${ui.errText}`);
    assert(ui.contentText.length >= 4, `${level} 正文过短：${ui.contentText}`);
    assert(!ui.trunc, `${level} 达到 max_tokens 截断，无法评估完整思考`);
    assert(!ui.thinkClass.includes('is-degraded'), `${level} 不应降级：${ui.thinkText}`);
    if (level === 'off') {
      assert.equal(ui.hasReasoning, false, 'off 不应出现思考折叠块');
      assert.equal(reasoningFull.length, 0, 'off 不应返回 reasoning_content');
      assert(ui.thinkText.includes('不思考'), `off 元信息应为不思考，实际 ${ui.thinkText}`);
    } else {
      assert(ui.hasReasoning && reasoningFull.length > 10, `${level} 应返回思考内容（len=${reasoningFull.length}）`);
      assert(ui.thinkText.includes(level === 'auto' ? '模板默认' : (level === 'low' ? '思考 低' : level === 'medium' ? '思考 中' : '思考 高')), `${level} 元信息不符：${ui.thinkText}`);
    }
    assert(conv && conv.thinkingLevel === level, `会话应保存 thinkingLevel=${level}，实际 ${conv && conv.thinkingLevel}`);
    await this.cdp.shot(path.join(SHOTS, `real-${level}.png`));
    const rec = {
      level,
      expectedFields: level === 'auto' ? {} : level === 'off' ? { chat_template_kwargs: lastReq.chat_template_kwargs } : { reasoning_effort: lastReq.reasoning_effort },
      requestFields: {
        reasoning_effort: lastReq.reasoning_effort,
        chat_template_kwargs: lastReq.chat_template_kwargs,
        hasReasoningBudget: 'reasoning_budget' in lastReq,
        model: lastReq.model,
        max_tokens: lastReq.max_tokens,
        temperature: lastReq.temperature,
        messagesCount: (lastReq.messages || []).length
      },
      elapsedMs,
      reasoningChars: reasoningFull.length,
      reasoningTokens,
      hasReasoning: ui.hasReasoning,
      metaText: ui.thinkText,
      metaClass: ui.thinkClass,
      perfText: ui.perfText,
      content: ui.contentText.slice(0, 300),
      convId: conv.id,
      convThinkingLevel: conv.thinkingLevel
    };
    this.steps.push(rec);
    return rec;
  }
}

async function run() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const h = new RealHarness();
  let routerInfo = null;
  let fatal = null;
  const startedAt = new Date().toISOString();
  try {
    routerInfo = await h.startRouter();
    console.log(`llama router 就绪: health ${routerInfo.healthMs}ms, pid=${h.router.pid}, models=${JSON.stringify((routerInfo.models.data || []).map(x => x.id))}`);
    await h.launch();
    await h.cdp.eval('window.launcher.start()');
    await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 20000, label: '接管 19931 外部服务 running' });
    await sleep(600);
    const info0 = await h.cdp.eval('window.launcher.info()');
    console.log(`启动台已接管 19931：external=${info0.state.external}, pid=${info0.state.pid}, settings.thinkingLevel=${info0.settings.thinkingLevel}, localGroups=${(info0.localGroups || []).length}`);
    assert.equal(info0.state.external, true, '应接管外部 19931 服务而非自行 spawn');
    // 选模型
    await h.click('#btnModelPicker');
    await h.cdp.waitFor(`!document.getElementById('modelMenu').hidden`, { timeout: 5000 });
    const picked = await h.cdp.eval(`(() => { const btns = Array.from(document.querySelectorAll('#modelMenu button')); const t = btns.find(b => b.textContent.includes('Q4_K_M')) || btns.find(b => b.classList.contains('m-item')); if (!t) return { ok: false, text: document.getElementById('modelMenu').textContent.slice(0,200) }; t.click(); return { ok: true, model: t.dataset.model || t.textContent.trim() }; })()`);
    assert(picked.ok, `模型菜单选择失败：${picked.text}`);
    await sleep(600);
    console.log(`已选择模型：${picked.model}`);
    // 模板画像检查
    const profileDom = await h.cdp.eval(`(() => {
      const seg = document.getElementById('thinkingSeg');
      const opts = Array.from(seg.querySelectorAll('.thinking-opt'));
      return {
        kind: document.getElementById('thinkingSwitch').dataset.kind,
        labels: opts.map(b => b.textContent.trim()),
        levels: opts.map(b => b.dataset.level),
        disabled: opts.map(b => b.disabled),
        title: document.getElementById('thinkingSwitch').title
      };
    })()`);
    console.log(`模板画像 DOM：kind=${profileDom.kind}, disabled=${profileDom.disabled.join('/')}, note=${profileDom.title}`);
    assert.equal(profileDom.kind, 'effort', '真实 Qwen4 GGUF 应识别为 effort');
    assert.deepEqual(profileDom.levels, ['auto', 'off', 'low', 'medium', 'high']);
    assert.deepEqual(profileDom.disabled, [false, false, false, false, false], 'Qwen4 五档都应可用');
    assert(profileDom.title.includes('medium') && profileDom.title.includes('xhigh'), `真实模板画像提示应含 medium/xhigh 映射：${profileDom.title}`);
    await h.cdp.shot(path.join(SHOTS, 'real-profile-before-start.png'));

    const order = POC_MODE
      ? [
          ['low', 'low', 330000],
          ['medium', 'high', 240000],
          ['high', 'xhigh', 240000]
        ]
      : [
          ['auto', null, 330000],
          ['low', 'low', 180000],
          ['medium', 'high', 180000],
          ['high', 'xhigh', 180000],
          ['off', null, 180000]
        ];
    for (const [lv, expected, timeout] of order) {
      const aliveBefore = h.router.exitCode === null;
      const pidBefore = h.router.pid;
      const r = await h.record(lv, expected, timeout);
      const aliveAfter = h.router.exitCode === null;
      assert(aliveBefore && aliveAfter && h.router.pid === pidBefore, '验证期间 router 进程不应退出/重启');
      console.log(`  ok  ${lv}: 请求=${JSON.stringify(r.requestFields)} → 思考 ${r.reasoningTokens} tok / 正文 ${r.content.length} 字 / ${ (r.elapsedMs/1000).toFixed(1) }s / meta「${r.metaText}」`);
    }
    const infoEnd = await h.cdp.eval('window.launcher.info()');
    assert.equal(infoEnd.state.external, true, '结束时仍为接管外部服务');
    assert.equal(await h.cdp.eval('window.__reqBodies.length'), order.length, `应恰好 ${order.length} 次真实对话请求`);
    assert.equal(h.cdp.exceptions.length, 0, `未捕获异常：${h.cdp.exceptions.join(' | ')}`);
    const offStep = h.steps.find((s) => s.level === 'off');
    if (offStep) assert.equal(offStep.reasoningTokens, 0, 'off 的思考 token 应为 0');
    const effortSteps = h.steps.filter((s) => ['low', 'medium', 'high', 'auto'].includes(s.level));
    for (const s of effortSteps) assert(s.reasoningTokens > 0, `${s.level} 思考 token 应大于 0`);
  } catch (e) {
    fatal = (e && e.stack) || String(e);
    console.error(`REAL 验收异常：${fatal}`);
    try { if (h.cdp) await h.cdp.shot(path.join(SHOTS, 'real-FAIL.png')); } catch {}
  } finally {
    await h.cleanup();
    fs.mkdirSync(QAROOT, { recursive: true });
    const out = {
      suite: 'v3.2 T1-1 真实 Qwen4 验收',
      startedAt,
      finishedAt: new Date().toISOString(),
      status: fatal ? 'failed' : 'passed',
      fatal,
      environment: {
        routerCommand: routerInfo && routerInfo.cmd,
        routerPid: h.router ? h.router.pid : null,
        routerKilled: !h.router || h.router.exitCode !== null,
        port: PORT,
        modelId: MODEL_ID,
        modelDir: MODEL_DIR,
        question: QUESTION,
        isolatedUserData: true,
        touchedRealSettings: false
      },
      steps: h.steps,
      routerLogTail: h.routerLog.slice(-4000)
    };
    fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2));
    fs.writeFileSync(LOG_FILE, h.routerLog || '');
    console.log(`\nv3.2 T1-1 真实 Qwen4 验收: ${fatal ? 'FAILED' : 'PASSED'}, steps=${h.steps.length}, routerKilled=${out.environment.routerKilled}`);
    process.exitCode = fatal ? 1 : 0;
  }
}

run().catch((e) => { console.error(e); process.exitCode = 1; });