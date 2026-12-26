'use strict';
/**
 * v3.6.2 TC-CHAT-004 截断续写 隔离 E2E
 *   C1 首轮回复以 finish_reason=length 结束 → 气泡下方出现「已达单次回复长度上限…」提示条 + 「继续生成」按钮，消息标记截断
 *   C2 点「继续生成」→ 续写请求携带「原文 assistant + 续写指令」→ 同一气泡拼接为「第一段内容，第二段内容。」、无重复前缀、提示条消失
 *   C3 续写后继续正常对话 → 下一轮请求只带最终合并文本（不含续写指令这条合成消息），回复正常
 * 隔离：临时 userData + 随机端口 Mock 服务 + 假 GGUF，不触碰真实 settings.json / 9931 / 真实模型目录。
 * 输出：qa-results/v3.6.2/tc-chat-004/results.json + shots/*.png + run.log（外部重定向）
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const QAROOT = path.resolve(ROOT, '..', 'qa-results', 'v3.6.2', 'tc-chat-004');
const SHOTS = path.join(QAROOT, 'shots');
const ELECTRON_BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const QWEN4_TEMPLATE = `{%- set reasoning_effort = reasoning_effort | default(none) -%}
{%- if reasoning_effort is none -%}{%- set reasoning_effort = 'high' -%}{%- endif -%}
{{ reasoning_effort }}`;

const CONTINUE_PROMPT = '请紧接着上文继续写，直接续写，不要重复任何前文内容，也不要复述提示。';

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
function writeFakeGguf(fp, { name, arch, template }) {
  const sizePad = Buffer.alloc(2 * 1024 * 1024, 0);
  const header = Buffer.alloc(24);
  header.write('GGUF', 0, 'ascii');
  header.writeUInt32LE(3, 4);
  header.writeBigUInt64LE(0n, 8);
  header.writeBigUInt64LE(3n, 16);
  const kvs = [kvString('general.architecture', arch), kvString('general.name', name), kvString('tokenizer.chat_template', template)];
  fs.writeFileSync(fp, Buffer.concat([header, ...kvs, sizePad]));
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
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'GET' && u.pathname === '/health') return sendJson(200, { status: 'ok' });
    if (req.method === 'GET' && u.pathname === '/v1/models') {
      return sendJson(200, {
        object: 'list',
        data: [{ id: 'ConvModel', object: 'model', created: 1700000000, owned_by: 'mock', status: { value: 'loaded' }, architecture: { input_modalities: ['text', 'image'] }, meta: { n_ctx: 16384 } }]
      });
    }
    if (req.method === 'GET' && (u.pathname === '/props' || u.pathname === '/v1/props')) {
      return sendJson(200, { default_generation_settings: { n_ctx: 16384 } });
    }
    if (req.method === 'POST' && (u.pathname === '/models/load' || u.pathname === '/v1/models/load' || u.pathname === '/models/unload' || u.pathname === '/v1/models/unload')) {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => sendJson(200, { success: true }));
      return;
    }
    if (req.method === 'POST' && u.pathname === '/v1/chat/completions') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw); } catch {}
        if (req.headers['x-launcher-warmup'] === '1' || body.max_tokens === 1) {
          state.warmRequests.push({ at: Date.now(), body });
          return sendJson(200, { id: 'chatcmpl-warmup', object: 'chat.completion', model: body.model || 'ConvModel', choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'length' }], timings: { prompt_n: 220, predicted_n: 1, predicted_per_second: 0 } });
        }
        const idx = state.requests.length;
        state.requests.push({ at: Date.now(), body });
        const lastUser = [...(body.messages || [])].reverse().find((m) => m && m.role === 'user');
        const lastText = lastUser ? (typeof lastUser.content === 'string' ? lastUser.content : JSON.stringify(lastUser.content)) : '';
        let text;
        let fin;
        if (/请紧接着上文继续写/.test(lastText)) {
          text = '第二段内容。';
          fin = 'stop';
        } else if (idx === 0) {
          text = '第一段内容，';
          fin = 'length';
        } else {
          text = '后续回复。';
          fin = 'stop';
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        const chunks = [];
        for (let i = 0; i < text.length; i += 2) chunks.push({ delta: { content: text.slice(i, i + 2) } });
        chunks.push({ delta: {}, timings: { predicted_per_second: 24.6, prompt_per_second: 55, predicted_n: 40, prompt_n: 120 } });
        chunks.push({ delta: {}, finishReason: fin });
        let ci = 0;
        const tick = () => {
          if (res.writableEnded || res.destroyed) return;
          if (ci >= chunks.length) { res.write('data: [DONE]\n\n'); res.end(); return; }
          const c = chunks[ci++];
          const payload = { id: 'chatcmpl-chat004', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model || 'ConvModel', choices: [{ index: 0, delta: c.delta || {}, finish_reason: c.finishReason || null }] };
          if (c.timings) payload.timings = c.timings;
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
          setTimeout(tick, 4).unref();
        };
        setTimeout(tick, 15).unref();
      });
      return;
    }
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
    await sleep(250);
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(r.data, 'base64'));
    return filePath;
  }
  close() { try { this.ws.close(); } catch {} }
}

class Harness {
  constructor() {
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v362-chat004-'));
    this.userData = path.join(this.base, 'userData');
    this.modelsDir = path.join(this.base, 'models');
    fs.mkdirSync(this.userData, { recursive: true });
    fs.mkdirSync(this.modelsDir, { recursive: true });
    writeFakeGguf(path.join(this.modelsDir, 'ConvModel.gguf'), { name: 'ConvModel', arch: 'qwen4', template: QWEN4_TEMPLATE });
    this.mockState = { requests: [], warmRequests: [] };
    this.cdp = null;
    this.proc = null;
    this.results = [];
    this.obs = {};
    this.llamaPort = 0;
    this.startedAt = '';
    this.finishedAt = '';
  }
  async check(name, fn) {
    const t0 = Date.now();
    try {
      const detail = await fn();
      this.results.push({ name, status: 'passed', durationMs: Date.now() - t0, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
      console.log(`  ok  ${name}${detail ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`);
    } catch (e) {
      let diag = '';
      try {
        diag = await this.cdp.eval(`JSON.stringify({streaming:!!document.querySelector('.msg-assistant.is-streaming'),msgs:document.querySelectorAll('.msg-assistant').length,lastText:(document.querySelectorAll('.msg-assistant .msg-content')[document.querySelectorAll('.msg-assistant .msg-content').length-1]?.innerText||'').slice(0,80),toast:(document.getElementById('toast')?.textContent||'').trim(),err:(document.querySelector('.msg-assistant .msg-error')?.textContent||'').trim()})`);
        const n = this.results.filter((r) => r.status === 'failed').length + 1;
        await this.cdp.shot(path.join(SHOTS, `fail-${n}.png`));
      } catch (e2) { diag = 'diag-error:' + (e2 && e2.message); }
      this.results.push({ name, status: 'failed', durationMs: Date.now() - t0, detail: (e.message || String(e)) + ' | diag=' + diag });
      console.error(`  FAIL ${name}\n       ${e.message || e}\n       diag=${diag}`);
    }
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
  await h.cdp.eval(`(() => { const m = document.getElementById('modelMenu'); if (m && m.hidden) document.getElementById('btnModelPicker').click(); return true; })()`);
  await h.cdp.waitFor(`!document.getElementById('modelMenu').hidden && !!document.querySelector('.m-item[data-model=${JSON.stringify(id)}]')`, { timeout: 6000, label: `模型菜单出现 ${id}` });
  await h.click(`.m-item[data-model=${JSON.stringify(id)}]`);
  await sleep(200);
}

function lastAssistantExpr() {
  return `(() => {
    const all = document.querySelectorAll('.msg-assistant');
    const m = all[all.length - 1];
    if (!m) return null;
    const bar = m.querySelector('.msg-truncated-bar');
    const btn = bar ? bar.querySelector('[data-continue]') : null;
    return {
      count: all.length,
      idx: m.dataset.idx || '',
      text: (m.querySelector('.msg-content')?.innerText || '').trim(),
      perf: (m.querySelector('.msg-perf')?.textContent || '').trim(),
      wait: (m.querySelector('.msg-stream-wait')?.innerText || '').trim(),
      stopped: !!m.querySelector('.msg-stopped'),
      error: (m.querySelector('.msg-error')?.textContent || '').trim(),
      streaming: m.classList.contains('is-streaming'),
      truncatedBar: bar ? (bar.textContent || '').trim() : '',
      hasContinueBtn: !!btn,
      continueBtnText: btn ? btn.textContent.trim() : '',
      hasActions: !!m.querySelector('.msg-actions')
    };
  })()`;
}

function lastConvExpr() {
  return `(() => {
    try {
      const list = JSON.parse(localStorage.getItem('llamaLauncher.conversations.v2') || '[]');
      if (!list.length) return null;
      const c = list.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
      return {
        id: c.id,
        msgCount: (c.messages || []).length,
        messages: (c.messages || []).map((m) => ({ role: m.role, content: m.content || '', finishReason: m.finishReason || '', truncated: !!m.truncated, stopped: !!m.stopped, error: m.error || '' }))
      };
    } catch (e) { return { err: String(e && e.message) }; }
  })()`;
}

async function waitNode(fn, timeout = 8000, interval = 50, label = '') {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (await fn()) return true;
    await sleep(interval);
  }
  throw new Error(`等待超时 (${timeout}ms): ${label}`);
}

async function run() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const h = new Harness();
  h.startedAt = new Date().toISOString();
  let server = null;
  try {
    await h.launch();
    server = await startMockServer(h.llamaPort, h.mockState);
    await h.cdp.eval('window.launcher.start()');
    await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '接管 Mock 服务 running' });
    await sleep(500);
    await h.click('#navChat');
    await sleep(250);

    // ============================================================
    // C1 首轮：finish_reason=length → 截断提示条 + 继续生成按钮
    // ============================================================
    await h.check('C1 首轮回复 finish_reason=length：气泡出现截断提示条与「继续生成」按钮，消息标记 truncated', async () => {
      await pickModel(h, 'ConvModel');
      await pressEsc(h);
      await h.setInput('#input', '请写一篇长文');
      await h.click('#btnSend');
      await h.cdp.waitFor(`!document.querySelector('.msg-assistant.is-streaming') && !!document.querySelector('.msg-assistant .msg-truncated-bar')`, { timeout: 12000, interval: 80, label: '截断提示条出现' });
      await sleep(300);
      const m = await h.cdp.eval(lastAssistantExpr());
      const conv = await h.cdp.eval(lastConvExpr());
      const req0 = h.mockState.requests[0];
      const am = conv.messages.find((x) => x.role === 'assistant');
      h.obs.c1 = { ui: m, conv, reqCount: h.mockState.requests.length, warmCount: h.mockState.warmRequests.length, maxTokensSent: req0 && req0.body.max_tokens };
      await h.cdp.shot(path.join(SHOTS, '01-truncated-bar.png'));
      assert.equal(h.mockState.requests.length, 1, '应只发出 1 次对话请求');
      assert(m && m.text === '第一段内容，', `首轮气泡正文应为「第一段内容，」: ${JSON.stringify(m && m.text)}`);
      assert(m.truncatedBar.includes('已达单次回复长度上限'), `应出现截断提示条: ${JSON.stringify(m.truncatedBar)}`);
      assert(m.hasContinueBtn && m.continueBtnText === '继续生成', `提示条应带「继续生成」按钮: ${JSON.stringify(m)}`);
      assert(am && am.finishReason === 'length' && am.truncated === true, `会话记录应标记 finishReason=length、truncated=true: ${JSON.stringify(am)}`);
      assert(!m.error && !m.stopped, `不应报错或被停止: ${JSON.stringify(m)}`);
      return `正文「${m.text}」；提示条「${m.truncatedBar.replace('继续生成', '').trim()}」+ 按钮「${m.continueBtnText}」；会话记录 finishReason=${am.finishReason} truncated=${am.truncated}`;
    });

    // ============================================================
    // C2 点「继续生成」：同一气泡拼接、无重复前缀、提示条消失
    // ============================================================
    await h.check('C2 点击「继续生成」：续写请求携带原文 assistant + 续写指令 → 同一气泡拼接为「第一段内容，第二段内容。」、无重复前缀、提示条消失', async () => {
      const before = h.mockState.requests.length;
      const beforeWarm = h.mockState.warmRequests.length;
      await h.click('.msg-truncated-bar [data-continue="1"]');
      await waitNode(() => h.mockState.requests.length > before, 6000, 40, '续写请求发出（Mock 侧）');
      await h.cdp.waitFor(`!document.querySelector('.msg-assistant.is-streaming') && !!document.querySelector('.msg-assistant .msg-actions') && !document.querySelector('.msg-assistant .msg-truncated-bar')`, { timeout: 12000, interval: 80, label: '续写完成且提示条消失' });
      await sleep(350);
      const req = h.mockState.requests[h.mockState.requests.length - 1];
      const msgs = (req && req.body && req.body.messages) || [];
      const m = await h.cdp.eval(lastAssistantExpr());
      const conv = await h.cdp.eval(lastConvExpr());
      const am = conv.messages.find((x) => x.role === 'assistant');
      const assistantInReq = msgs.find((x) => x.role === 'assistant');
      const lastReqMsg = msgs[msgs.length - 1] || {};
      const occurrences = (m.text.match(/第一段内容，/g) || []).length;
      h.obs.c2 = {
        reqMessages: msgs.map((x) => ({ role: x.role, content: String(x.content).slice(0, 60), len: String(x.content).length })),
        assistantInReq: assistantInReq ? String(assistantInReq.content) : null,
        lastReqMsg: { role: lastReqMsg.role, content: String(lastReqMsg.content).slice(0, 60) },
        ui: m, convAssistant: am, warmDelta: h.mockState.warmRequests.length - beforeWarm
      };
      await h.cdp.shot(path.join(SHOTS, '02-continued.png'));
      assert.equal(h.mockState.requests.length, before + 1, '应只发出 1 次续写请求');
      assert(assistantInReq && assistantInReq.content === '第一段内容，', `续写请求应携带原文 assistant 内容: ${JSON.stringify(assistantInReq && assistantInReq.content)}`);
      assert(lastReqMsg.role === 'user' && String(lastReqMsg.content).includes('请紧接着上文继续写'), `续写请求末尾应为续写指令 user 消息: ${JSON.stringify(lastReqMsg)}`);
      assert.equal(m.text, '第一段内容，第二段内容。', `同一气泡应拼接为完整文本: ${JSON.stringify(m.text)}`);
      assert.equal(occurrences, 1, `不应出现重复前缀「第一段内容，」: ${JSON.stringify(m.text)}`);
      assert(!m.truncatedBar && !m.hasContinueBtn, `续写正常结束后提示条应消失: ${JSON.stringify(m.truncatedBar)}`);
      assert.equal(m.count, 1, `应复用同一个助手气泡，不新增气泡: count=${m.count}`);
      assert.equal(conv.msgCount, 2, `会话记录应仍为 1 问 1 答: ${JSON.stringify(conv.messages)}`);
      assert(am && am.content === '第一段内容，第二段内容。' && am.finishReason === 'stop' && am.truncated === false, `会话记录应为合并后的完整文本且 truncated=false: ${JSON.stringify(am)}`);
      assert(!m.error && !m.stopped, `续写不应报错: ${JSON.stringify(m)}`);
      return `续写请求 messages=[${msgs.map((x) => x.role).join(',')}]；assistant 原文带入=${assistantInReq && assistantInReq.content === '第一段内容，'}；末尾 user=续写指令；拼接结果「${m.text}」；前缀出现 ${occurrences} 次；提示条已消失；气泡数=${m.count}`;
    });

    // ============================================================
    // C3 续写后再问一轮：请求只带最终合并文本，不含续写指令这条合成消息
    // ============================================================
    await h.check('C3 续写后继续正常对话：下一轮请求携带最终合并文本（不含续写指令合成消息），回复正常', async () => {
      const before = h.mockState.requests.length;
      await h.setInput('#input', '再问一句');
      await h.click('#btnSend');
      await waitNode(() => h.mockState.requests.length > before, 6000, 40, '第三轮请求发出（Mock 侧）');
      await h.cdp.waitFor(`(() => { const all = document.querySelectorAll('.msg-assistant'); const last = all[all.length - 1]; return all.length === 2 && last && !last.classList.contains('is-streaming') && !!last.querySelector('.msg-actions'); })()`, { timeout: 12000, interval: 80, label: '第三轮回复完成' });
      await sleep(350);
      const req = h.mockState.requests[h.mockState.requests.length - 1];
      const msgs = (req && req.body && req.body.messages) || [];
      const m = await h.cdp.eval(lastAssistantExpr());
      const conv = await h.cdp.eval(lastConvExpr());
      h.obs.c3 = { reqMessages: msgs.map((x) => ({ role: x.role, content: String(x.content).slice(0, 60) })), ui: m, msgCount: conv.msgCount };
      await h.cdp.shot(path.join(SHOTS, '03-followup.png'));
      const convo = msgs.filter((x) => x.role !== 'system'); // 默认 system 提示由应用注入，不参与计数
      assert.equal(convo.length, 3, `第三轮请求除 system 外应只含 3 条消息（user/assistant/user）: ${JSON.stringify(msgs.map((x) => x.role))}`);
      assert(convo[0].role === 'user' && String(convo[0].content).includes('请写一篇长文'), '第一条应为原始提问');
      assert(convo[1].role === 'assistant' && convo[1].content === '第一段内容，第二段内容。', `第二条应为合并后的助手正文: ${JSON.stringify(convo[1])}`);
      assert(convo[2].role === 'user' && String(convo[2].content).includes('再问一句'), '第三条应为新的提问');
      assert(!msgs.some((x) => String(x.content).includes('请紧接着上文继续写')), '后续请求不应再携带续写指令合成消息');
      assert(m.text === '后续回复。' && !m.error && m.count === 2, `第三轮应正常回复: ${JSON.stringify(m)}`);
      return `第三轮请求角色=[${msgs.map((x) => x.role).join(',')}]；对话消息（去 system）=[${convo.map((x) => x.role).join(',')}]；assistant=「${convo[1].content}」；无续写指令残留；新回复「${m.text}」`;
    });

    await h.check('C4 无页面异常与未捕获错误', async () => {
      assert.equal(h.cdp.exceptions.length, 0, `页面异常: ${h.cdp.exceptions.join(' | ')}`);
      assert.equal(h.cdp.consoleErrors.length, 0, `控制台错误: ${h.cdp.consoleErrors.join(' | ')}`);
      return 'exceptions=0, consoleErrors=0';
    });

    const passed = h.results.filter((r) => r.status === 'passed').length;
    const failed = h.results.filter((r) => r.status === 'failed').length;
    h.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(QAROOT, 'results.json'), JSON.stringify({
      suite: 'test-e2e-v362-chat-continue.js',
      startedAt: h.startedAt,
      finishedAt: h.finishedAt,
      node: process.version,
      llamaPort: h.llamaPort,
      passed,
      failed,
      results: h.results,
      observations: h.obs
    }, null, 2));
    console.log(`\nv3.6.2 TC-CHAT-004 截断续写 E2E: ${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
  } catch (e) {
    console.error('v3.6.2 TC-CHAT-004 E2E 运行失败:', e);
    try {
      fs.writeFileSync(path.join(QAROOT, 'results.json'), JSON.stringify({ suite: 'test-e2e-v362-chat-continue.js', startedAt: h.startedAt, finishedAt: new Date().toISOString(), fatal: String(e && e.stack || e), results: h.results, observations: h.obs }, null, 2));
    } catch {}
    process.exitCode = 1;
  } finally {
    if (server) {
      try { server.close(); } catch {}
      try { if (server.closeAllConnections) server.closeAllConnections(); } catch {}
    }
    await h.cleanup();
    setTimeout(() => process.exit(process.exitCode || 0), 500).unref();
  }
}

run().catch((e) => { console.error('v3.6.2 TC-CHAT-004 E2E 运行失败:', e); process.exitCode = 1; });