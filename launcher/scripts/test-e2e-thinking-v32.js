'use strict';
/**
 * v3.2 T1-1 隔离 E2E（Mock OpenAI 兼容服务 + 临时 userData + 随机端口）
 * 不触碰用户 9931 服务与真实 %APPDATA%\Llama 启动台\settings.json。
 *
 * 覆盖：
 * - 旧配置（thinkingMode=off + reasoningBudget）直接加载迁移，不落旧键；
 * - GGUF tokenizer.chat_template → thinkingProfile → 底栏四档+跟随启用状态；
 * - 同一会话/同一服务不重启连续切换 off/low/medium/high/auto，请求体字段严格符合契约；
 * - 刷新/重启窗口后会话档位保留；新会话回到全局默认；长按/更多菜单设为全局默认与恢复继承；
 * - 智能体弹窗与运行参数抽屉统一档位，无数字预算输入；
 * - 400 思考字段错误降级重试恰好一次 + 消息元信息「已降级」；
 * - 不支持模板（plain）按钮置灰。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const QAROOT = path.resolve(ROOT, '..', 'qa-results', 'v3.2', 't1-1');
const SHOTS = path.join(QAROOT, 'mock-shots');
const ELECTRON_BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const QWEN4_TEMPLATE = `{%- set reasoning_effort = reasoning_effort | default(none) -%}
{%- if reasoning_effort is not none and reasoning_effort not in ('xhigh', 'high', 'low', 'off') -%}
{{- raise_exception('Unexpected reasoning effort ' ~ reasoning_effort) -}}
{%- endif -%}
{%- if enable_thinking is defined and not enable_thinking -%}
{%- set reasoning_effort = none -%}
{%- endif -%}
{%- if reasoning_effort is none -%}
{%- set reasoning_effort = 'high' -%}
{%- endif -%}
{{ reasoning_effort }}`;
const PLAIN_TEMPLATE = `{%- for m in messages -%}{{ m.content }}{%- endfor -%}`;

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
  const kvs = [
    kvString('general.architecture', arch),
    kvString('general.name', name),
    kvString('tokenizer.chat_template', template)
  ];
  const header = Buffer.alloc(24);
  header.write('GGUF', 0, 'ascii');
  header.writeUInt32LE(3, 4);
  header.writeBigUInt64LE(0n, 8);
  header.writeBigUInt64LE(BigInt(kvs.length), 16);
  fs.writeFileSync(fp, Buffer.concat([header, ...kvs]));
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
    if (req.method === 'GET' && u.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (req.method === 'GET' && u.pathname === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'MockQwen4', object: 'model', created: 1700000000, owned_by: 'mock' },
          { id: 'PlainModel', object: 'model', created: 1700000000, owned_by: 'mock' }
        ]
      }));
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/props' || u.pathname === '/v1/props')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        default_generation_settings: { n_ctx: 16384 },
        chat_template_caps: { reasoning_effort_levels: ['high', 'high', 'low', 'off'], reasoning_effort_rejected: ['minimal', 'medium', 'max'] }
      }));
      return;
    }
    if (req.method === 'POST' && u.pathname === '/v1/chat/completions') {
    if (req.headers && req.headers['x-launcher-warmup'] === '1') { req.resume(); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'length' }] })); return; }
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', async () => {
        let body = {};
        try { body = JSON.parse(raw); } catch {}
        const rec = { at: Date.now(), body };
        state.requests.push(rec);
        if (typeof state.hook === 'function') {
          try {
            const handled = await state.hook(body, state.requests.length, res);
            if (handled) return;
          } catch (e) {
            if (!res.writableEnded) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: { message: e.message } }));
            }
            return;
          }
        }
        const disabled = body.chat_template_kwargs && body.chat_template_kwargs.enable_thinking === false;
        const reasoningText = disabled ? '' : 'mock-thinking-steps';
        const contentText = `Mock 答案：${(body.messages || []).length} 条上下文`;
        const chunks = [];
        for (const r of reasoningText) chunks.push({ delta: { reasoning_content: r } });
        for (let i = 0; i < contentText.length; i += 5) chunks.push({ delta: { content: contentText.slice(i, i + 5) } });
        chunks.push({ delta: {}, timings: { predicted_per_second: 25.5, prompt_per_second: 60, predicted_n: 64 } });
        chunks.push({ delta: {}, finishReason: 'stop' });
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        });
        let idx = 0;
        const sendNext = () => {
          if (res.writableEnded || res.destroyed) return;
          if (idx >= chunks.length) {
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
          const c = chunks[idx++];
          const payload = {
            id: 'chatcmpl-mock-' + state.requests.length,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: body.model || 'MockQwen4',
            choices: [{ index: 0, delta: c.delta || {}, finish_reason: c.finishReason || null }]
          };
          if (c.timings) payload.timings = c.timings;
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
          setTimeout(sendNext, 6);
        };
        setTimeout(sendNext, 20);
      });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'mock route not found: ' + u.pathname } }));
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
  close() { try { this.ws.close(); } catch {} }
}

class Harness {
  constructor() {
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-t11-e2e-'));
    this.userData = path.join(this.base, 'userData');
    this.modelsDir = path.join(this.base, 'models');
    fs.mkdirSync(this.userData, { recursive: true });
    fs.mkdirSync(this.modelsDir, { recursive: true });
    writeFakeGguf(path.join(this.modelsDir, 'MockQwen4.gguf'), { name: 'MockQwen4', arch: 'qwen4', template: QWEN4_TEMPLATE });
    writeFakeGguf(path.join(this.modelsDir, 'PlainModel.gguf'), { name: 'PlainModel', arch: 'llama', template: PLAIN_TEMPLATE });
    this.mockState = { requests: [], hook: null };
    this.cdp = null;
    this.proc = null;
    this.results = [];
    this.llamaPort = 0;
  }
  async check(name, fn) {
    const t0 = Date.now();
    try {
      const detail = await fn();
      this.results.push({ name, status: 'passed', durationMs: Date.now() - t0, detail: detail || '' });
      console.log(`  ok  ${name}${detail ? ' — ' + detail : ''}`);
    } catch (e) {
      this.results.push({ name, status: 'failed', durationMs: Date.now() - t0, detail: e.message || String(e) });
      console.error(`  FAIL ${name}\n       ${e.stack || e.message}`);
    }
  }
  writeLegacySettings() {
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
      thinkingMode: 'off',
      reasoningBudget: 512,
      systemPrompt: '',
      hfRoute: 'custom',
      hfCustomMirror: 'http://127.0.0.1:9'
    };
    fs.writeFileSync(path.join(this.userData, 'settings.json'), JSON.stringify(settings, null, 2));
  }
  async launch({ preserveSettings = false } = {}) {
    if (!this.llamaPort) this.llamaPort = await getFreePort();
    if (!preserveSettings) this.writeLegacySettings();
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
    await this.cdp.waitFor('!!window.launcher && !!document.getElementById("navAgents")', { timeout: 20000, label: '启动台首屏就绪' });
    await sleep(600);
    await this.cdp.eval(`(() => { const b = document.getElementById('btnUpdateLater'); if (b) b.click(); return true; })()`);
    await this.instrumentFetch();
  }
  async instrumentFetch() {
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
    if (this.cdp) {
      try { await this.cdp.eval('window.launcher.win.close(), true'); } catch {}
      this.cdp.close();
      this.cdp = null;
    }
    if (this.proc && this.proc.exitCode === null) {
      await sleep(1000);
      try { execFileSync('taskkill', ['/pid', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      await sleep(400);
    }
  }
  async cleanup() {
    await this.closeWindow();
    try { fs.rmSync(this.base, { recursive: true, force: true }); } catch {}
  }
  async click(sel) {
    const r = await this.cdp.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) return 'MISSING';
      el.click();
      return 'OK';
    })()`);
    assert(r === 'OK', `点击失败，找不到元素 ${sel}`);
  }
  async setInput(sel, value) {
    await this.cdp.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) throw new Error('missing input ${sel}');
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
  }
  async selectModel(id) {
    await this.cdp.eval(`(() => { document.body.click(); const b = document.getElementById('btnModelPicker'); if (b) b.click(); return true; })()`);
    await this.cdp.waitFor(`!document.getElementById('modelMenu').hidden && !!document.querySelector('.m-item[data-model=${JSON.stringify(id)}]')`, { timeout: 6000, label: `模型菜单出现 ${id}` });
    await this.click(`.m-item[data-model=${JSON.stringify(id)}]`);
    await sleep(300);
  }
  async switchLevel(lv) {
    const r = await this.cdp.eval(`(() => {
      const btn = document.querySelector('.thinking-opt[data-level=${JSON.stringify(lv)}]');
      if (!btn) return { ok: false, why: 'missing' };
      if (btn.disabled) return { ok: false, why: 'disabled:' + (btn.title || '') };
      btn.click();
      return { ok: true, active: Array.from(document.querySelectorAll('.thinking-opt.is-active')).map(x => x.dataset.level) };
    })()`);
    assert(r.ok, `无法切换档位 ${lv}: ${r.why}`);
    await sleep(150);
  }
  async activeLevel() {
    return this.cdp.eval(`(() => { const a = document.querySelector('.thinking-opt.is-active'); return a ? a.dataset.level : ''; })()`);
  }
  async send(text, timeout = 30000) {
    const before = await this.cdp.eval('window.__reqBodies.length');
    await this.setInput('#input', text);
    await this.cdp.waitFor(`!document.getElementById('btnSend').disabled`, { timeout: 4000, label: '发送按钮可用' });
    await this.click('#btnSend');
    try {
      await this.cdp.waitFor(`window.__reqBodies.length > ${before} && !document.querySelector('.msg-assistant.is-streaming') && (() => { const rows = document.querySelectorAll('#messages .msg-assistant'); const last = rows[rows.length - 1]; return !!(last && last.querySelector('.msg-actions')); })()`, { timeout, interval: 120, label: '回复完成' });
    } catch (e) {
      const diag = await this.cdp.eval(`(() => ({
        reqBodies: window.__reqBodies.length,
        service: document.body.dataset.service,
        btnDisabled: document.getElementById('btnSend').disabled,
        inputVal: (document.getElementById('input').value || '').slice(0, 30),
        streamingRows: document.querySelectorAll('.msg-assistant.is-streaming').length,
        assistantRows: document.querySelectorAll('.msg-assistant').length,
        messagesText: (document.getElementById('messages')?.innerText || '').slice(-400)
      }))()`);
      throw new Error(`${e.message} | diag=${JSON.stringify(diag)} | mockRequests=${this.mockState.requests.length} | mockLast=${JSON.stringify(this.mockState.requests.slice(-1))}`);
    }
    await sleep(200);
    const lastReq = await this.cdp.eval('window.__reqBodies[window.__reqBodies.length - 1]');
    const info = await this.cdp.eval(`(() => {
      const rows = Array.from(document.querySelectorAll('#messages .msg-assistant'));
      const last = rows[rows.length - 1];
      if (!last) return null;
      const think = last.querySelector('.msg-think');
      return {
        assistantCount: rows.length,
        hasReasoning: !!last.querySelector('.reasoning'),
        reasoningLen: (last.querySelector('.reasoning-body')?.textContent || '').length,
        thinkText: think ? think.textContent : '',
        thinkClass: think ? think.className : '',
        thinkTitle: think ? think.title : '',
        content: (last.querySelector('.msg-content')?.textContent || '').slice(0, 80)
      };
    })()`);
    return { req: lastReq, ui: info };
  }
  async latestConv() {
    return this.cdp.eval(`(() => {
      try {
        const list = JSON.parse(localStorage.getItem('llamaLauncher.conversations.v2') || '[]');
        if (!list.length) return null;
        return list.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
      } catch { return null; }
    })()`);
  }
  async readDiskSettings() {
    try { return JSON.parse(fs.readFileSync(path.join(this.userData, 'settings.json'), 'utf8')); } catch { return null; }
  }
}

async function run() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const h = new Harness();
  let server = null;
  try {
    await h.launch();
    server = await startMockServer(h.llamaPort, h.mockState);
    await h.cdp.eval('window.launcher.start()');
    await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '接管 Mock 服务 running' });
    await sleep(500);

    await h.check('旧配置迁移 + 模型模板能力画像加载', async () => {
      const info = await h.cdp.eval('window.launcher.info()');
      assert(info && info.settings, 'info.settings 缺失');
      assert.equal(info.settings.thinkingLevel, 'off', '旧 thinkingMode=off 应迁移为 thinkingLevel=off');
      assert(!('thinkingMode' in info.settings), 'settings 不应保留 thinkingMode');
      assert(!('reasoningBudget' in info.settings), 'settings 不应保留 reasoningBudget');
      await h.selectModel('MockQwen4');
      await h.cdp.waitFor(`!!document.querySelector('.thinking-opt[data-level="auto"]')`, { timeout: 4000 });
      const dom = await h.cdp.eval(`(() => {
        const seg = document.getElementById('thinkingSeg');
        const opts = Array.from(seg.querySelectorAll('.thinking-opt'));
        return {
          kind: document.getElementById('thinkingSwitch').dataset.kind,
          labels: opts.map(b => b.textContent.trim()),
          levels: opts.map(b => b.dataset.level),
          disabled: opts.map(b => b.disabled),
          active: Array.from(seg.querySelectorAll('.thinking-opt.is-active')).map(b => b.dataset.level),
          segVisible: !!(seg.offsetWidth || seg.offsetHeight),
          title: document.getElementById('thinkingSwitch').title
        };
      })()`);
      assert.equal(dom.kind, 'effort', 'Qwen4 模板应识别为 effort 画像');
      assert.deepEqual(dom.levels, ['auto', 'off', 'low', 'medium', 'high']);
      assert.deepEqual(dom.labels, ['跟随', '不思考', '低', '中', '高']);
      assert.deepEqual(dom.disabled, [false, false, false, false, false], 'Qwen4 五档都应可用');
      assert.equal(dom.active.join(','), 'off', '旧配置全局 off 应让新会话底栏直接显示不思考');
      assert(dom.segVisible, '底栏思考开关不可见');
      assert(dom.title.includes('medium') || dom.title.includes('high'), '底栏提示应包含模型映射说明');
      await h.cdp.shot(path.join(SHOTS, '01-composer-thinking-qwen4.png'));
      return `thinkingProfile=${dom.kind}, labels=${dom.labels.join('/')}, 旧配置新会话 active=${dom.active[0]}, note=${dom.title.slice(0, 60)}`;
    });

    await h.check('同一会话不重启服务连续切换 5 档：请求体契约 + 返回正常', async () => {
      const startedAt = await h.cdp.eval('window.launcher.info().then(i => i.startedAt || i.state?.startedAt || 0)');
      const steps = [];
      const expected = [
        ['low', { reasoning_effort: 'low' }, '思考 低'],
        ['medium', { reasoning_effort: 'high' }, '思考 中'],
        ['high', { reasoning_effort: 'xhigh' }, '思考 高'],
        ['auto', {}, '思考 模板默认']
      ];
      // 1) 旧全局 off：新会话未覆盖直接发，应走 enable_thinking=false
      const rOff = await h.send('思考测试 0：不思考');
      assert.deepEqual(rOff.req.chat_template_kwargs, { enable_thinking: false }, 'off 只发 chat_template_kwargs.enable_thinking=false');
      assert(!('reasoning_effort' in rOff.req), 'off 不得发 reasoning_effort');
      assert(!('reasoning_budget' in rOff.req), '任何档位不得发 reasoning_budget');
      assert.equal(rOff.ui.hasReasoning, false, 'off 不应显示思考过程');
      assert(rOff.ui.thinkText.includes('不思考'), `off 元信息应标不思考，实际 ${rOff.ui.thinkText}`);
      steps.push({ level: 'off(inherited)', fields: { chat_template_kwargs: rOff.req.chat_template_kwargs }, think: rOff.ui.thinkText, reasoningLen: rOff.ui.reasoningLen });

      for (const [lv, fields, metaText] of expected) {
        await h.switchLevel(lv);
        assert.equal(await h.activeLevel(), lv, `点击 ${lv} 后激活态应为 ${lv}`);
        const r = await h.send(`思考测试：${lv}`);
        assert(!('reasoning_budget' in r.req), `${lv} 不得发送 reasoning_budget`);
        assert(!(r.req.chat_template_kwargs && r.req.reasoning_effort), `${lv} 禁止混发字段`);
        for (const k of Object.keys(fields)) assert.equal(r.req[k], fields[k], `${lv} 应发送 ${k}=${fields[k]}，实际 ${JSON.stringify(r.req)}`);
        if (lv === 'auto') {
          assert(!('reasoning_effort' in r.req), 'auto 不得发 reasoning_effort');
          assert(!('chat_template_kwargs' in r.req), 'auto 不得发 chat_template_kwargs');
          assert.equal(r.ui.hasReasoning, true, 'auto 模板默认应返回并渲染思考过程');
        } else if (lv === 'off') {
          assert.deepEqual(r.req.chat_template_kwargs, { enable_thinking: false });
          assert(!('reasoning_effort' in r.req));
        } else {
          assert(!('chat_template_kwargs' in r.req), `${lv} 不应发 chat_template_kwargs`);
          assert.equal(r.ui.hasReasoning, true, `${lv} 应返回并渲染思考过程`);
        }
        assert(r.ui.thinkText.includes(metaText), `${lv} 元信息期望含「${metaText}」，实际「${r.ui.thinkText}」`);
        assert(!r.ui.thinkClass.includes('is-degraded'), `${lv} 不应被标记降级`);
        steps.push({ level: lv, fields: lv === 'auto' ? {} : lv === 'off' ? { chat_template_kwargs: r.req.chat_template_kwargs } : { reasoning_effort: r.req.reasoning_effort }, think: r.ui.thinkText, reasoningLen: r.ui.reasoningLen, model: r.req.model });
      }
      const conv = await h.latestConv();
      assert(conv && conv.thinkingLevel === 'auto', `会话应保存最后选择的 thinkingLevel=auto，实际 ${JSON.stringify(conv && conv.thinkingLevel)}`);
      const startedAfter = await h.cdp.eval('window.launcher.info().then(i => i.startedAt || i.state?.startedAt || 0)');
      assert.equal(startedAfter, startedAt, '切换档位不应重启服务');
      await h.cdp.shot(path.join(SHOTS, '02-conversation-after-five-levels.png'));
      return steps.map((s) => `${s.level}:${JSON.stringify(s.fields)}→${s.think}(${s.reasoningLen}思考字)`).join(' | ');
    });

    await h.check('重启窗口后会话档位保留（high）', async () => {
      // 于当前会话显式选择 high
      await h.switchLevel('high');
      await h.send('持久化测试：高');
      let conv = await h.latestConv();
      assert.equal(conv.thinkingLevel, 'high', '切换 high 后应即时写入 conv.thinkingLevel');
      await h.closeWindow();
      await h.launch({ preserveSettings: true });
      await h.cdp.eval('window.launcher.start()');
      await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '重启后接管 Mock 服务' });
      await sleep(600);
      // 重启后默认停在空白新会话（应显示全局 off）；点回原会话验证档位随会话恢复
      assert.equal(await h.activeLevel(), 'off', '重开窗口后的空白新会话应回到全局默认 off');
      await h.cdp.waitFor(`!!document.querySelector('.conv-item[data-id=${JSON.stringify(conv.id)}]')`, { timeout: 5000, label: '侧栏恢复历史会话' });
      await h.click(`.conv-item[data-id=${JSON.stringify(conv.id)}]`);
      await h.cdp.waitFor(`!!document.querySelector('#messages .msg-assistant')`, { timeout: 5000, label: '历史会话消息渲染' });
      await sleep(350);
      const act = await h.activeLevel();
      assert.equal(act, 'high', `重开会话后底栏应保持 high，实际 ${act}`);
      assert.equal(await h.cdp.eval(`(document.getElementById('btnModelPicker').textContent || '').includes('MockQwen4')`), true, '会话模型应恢复 MockQwen4');
      conv = await h.latestConv();
      assert.equal(conv.thinkingLevel, 'high', '重启后 localStorage 会话 thinkingLevel 应仍为 high');
      assert((conv.messages || []).length >= 2, '重启后会话消息应保留');
      await h.cdp.shot(path.join(SHOTS, '03-reload-persisted-high.png'));
      return `重开 Electron 后 active=high，消息数=${conv.messages.length}`;
    });

    await h.check('更多菜单设为全局默认 high；新会话回到全局默认且 settings.json 干净', async () => {
      // 当前会话显式 high；打开更多菜单设为全局 high
      await h.click('#btnThinkingMore');
      await h.cdp.waitFor(`!document.getElementById('thinkingMenu').hidden`, { timeout: 3000, label: '思考菜单打开' });
      const menuInfo = await h.cdp.eval(`document.getElementById('thinkingMenu').textContent`);
      assert(menuInfo.includes('设为全局默认'), `菜单缺少设为全局默认：${menuInfo}`);
      assert(menuInfo.includes('medium') || menuInfo.includes('xhigh'), '菜单应展示当前模型模板映射说明');
      await h.cdp.shot(path.join(SHOTS, '04-thinking-menu.png'));
      const setBtn = await h.cdp.eval(`(() => { const b = document.querySelector('#thinkingMenu [data-act="set-global"]'); if (!b) return 'MISSING'; b.click(); return 'OK'; })()`);
      assert.equal(setBtn, 'OK', '找不到设为全局默认');
      await sleep(700);
      const disk = await h.readDiskSettings();
      assert(disk, 'settings.json 不存在');
      assert.equal(disk.thinkingLevel, 'high', `settings.json thinkingLevel 应为 high，实际 ${disk.thinkingLevel}`);
      assert(!('thinkingMode' in disk), 'settings.json 不应写回 thinkingMode 旧键');
      assert(!('reasoningBudget' in disk), 'settings.json 不应写回 reasoningBudget 旧键');
      // 当前会话仍是显式 high；新会话应按全局 high 激活（无 conv override）
      await h.click('#btnNewChat');
      await h.cdp.waitFor(`!document.querySelector('.msg-assistant')`, { timeout: 4000, label: '进入新会话' });
      await sleep(250);
      const act = await h.activeLevel();
      assert.equal(act, 'high', `新会话应回到全局默认 high，实际 ${act}`);
      const r = await h.send('新会话继承全局 high');
      assert.equal(r.req.reasoning_effort, 'xhigh', `新会话继承全局 high → xhigh，实际 ${JSON.stringify(r.req)}`);
      const conv = await h.latestConv();
      assert(!Object.prototype.hasOwnProperty.call(conv, 'thinkingLevel'), `新会话未手动选档时不应写死 thinkingLevel：${JSON.stringify(conv.thinkingLevel)}`);
      return `settings.json={thinkingLevel:${disk.thinkingLevel}, hasOldKeys:false}；新会话 active=high → 请求 reasoning_effort=xhigh`;
    });

    await h.check('会话显式覆盖 + 菜单恢复跟随全局默认', async () => {
      await h.switchLevel('low');
      let conv = await h.latestConv();
      assert.equal(conv.thinkingLevel, 'low');
      const r = await h.send('显式覆盖 low');
      assert.equal(r.req.reasoning_effort, 'low');
      await h.click('#btnThinkingMore');
      await h.cdp.waitFor(`!document.getElementById('thinkingMenu').hidden`);
      const resetInfo = await h.cdp.eval(`(() => { const b = document.querySelector('#thinkingMenu [data-act="follow-global"]'); if (!b) return { ok: false }; const t = b.textContent; b.click(); return { ok: true, t }; })()`);
      assert(resetInfo.ok, '显式覆盖时菜单应出现「恢复跟随全局默认」');
      await sleep(250);
      assert.equal(await h.activeLevel(), 'high', '清除覆盖后应回到全局 high');
      conv = await h.latestConv();
      assert(!Object.prototype.hasOwnProperty.call(conv, 'thinkingLevel'), '恢复后应删除 conv.thinkingLevel 覆盖');
      const r2 = await h.send('恢复继承后按全局 high');
      assert.equal(r2.req.reasoning_effort, 'xhigh');
      return `显式 low→请求 low；恢复继承→active high→请求 xhigh；按钮「${resetInfo.t}」`;
    });

    await h.check('长按底栏按钮弹出菜单（桌面 mousedown 550ms）', async () => {
      const btnRef = await h.cdp.eval(`(() => { window.__lpBtn = document.querySelector('.thinking-opt[data-level="medium"]'); return !!window.__lpBtn; })()`);
      assert(btnRef, '找不到中档按钮');
      await h.cdp.eval(`(() => {
        const btn = window.__lpBtn;
        const rect = btn.getBoundingClientRect();
        btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2, button: 0, pointerType: 'mouse', pointerId: 1 }));
        return true;
      })()`);
      await sleep(700);
      const open = await h.cdp.eval(`!document.getElementById('thinkingMenu').hidden`);
      // 模拟真实浏览器长按后松手再触发 click：应被抑制且不切换档位
      await h.cdp.eval(`(() => {
        const btn = window.__lpBtn;
        btn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', pointerId: 1 }));
        btn.click();
        return true;
      })()`);
      await sleep(150);
      assert(open, '长按 550ms 应打开思考菜单');
      assert((await h.activeLevel()) === 'high', '长按不应误切换当前档位');
      const menuText = await h.cdp.eval(`document.getElementById('thinkingMenu').textContent`);
      assert(menuText.includes('中') || menuText.includes('medium'), '长按菜单应针对中档展示设为全局默认');
      await h.cdp.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), true`);
      await sleep(150);
      assert(await h.cdp.eval(`document.getElementById('thinkingMenu').hidden`), 'Esc 应关闭菜单');
      return 'pointerdown 550ms 打开菜单、未误切档位、Esc 关闭';
    });

    await h.check('运行参数抽屉与智能体弹窗统一档位、无数字预算输入', async () => {
      await h.click('#btnRunParams');
      await h.cdp.waitFor(`!document.getElementById('runParamsDrawer').hidden`, { timeout: 5000, label: '运行参数抽屉打开' });
      await sleep(500);
      const rp = await h.cdp.eval(`(() => {
        const sel = document.getElementById('rpThinkingLevel');
        return {
          hasSel: !!sel,
          value: sel ? sel.value : '',
          options: sel ? Array.from(sel.options).map(o => o.value) : [],
          hasBudget: !!document.getElementById('rpReasoningBudget'),
          hasOldMode: !!document.getElementById('rpThinkingMode'),
          budgetNote: (document.getElementById('rpBudgetNote')?.textContent || ''),
          hint: (document.getElementById('rpThinkingHint')?.textContent || '')
        };
      })()`);
      assert(rp.hasSel, '运行参数应保留 rpThinkingLevel');
      assert.deepEqual(rp.options, ['auto', 'off', 'low', 'medium', 'high']);
      assert.equal(rp.value, 'high', 'rpThinkingLevel 应回显全局默认 high');
      assert(!rp.hasBudget && !rp.hasOldMode, '数字预算与旧 thinkingMode 输入应已移除');
      assert(rp.budgetNote.includes('reasoning_budget') && rp.budgetNote.includes('不再提供'), '应说明数字预算已收口');
      assert(rp.hint.includes('无需重启'), '提示应含无需重启');
      await h.cdp.shot(path.join(SHOTS, '05-run-params-thinking.png'));
      await h.click('#btnRpClose');
      await h.cdp.waitFor(`document.getElementById('runParamsDrawer').hidden`, { timeout: 4000 });
      // 校验抽屉保存 thinkingLevel 不触发重启：把全局默认改为 medium 并保存，服务 startedAt 不变
      const startedBefore = await h.cdp.eval('window.launcher.info().then(i => i.startedAt || i.state?.startedAt || 0)');
      await h.click('#btnRunParams');
      await h.cdp.waitFor(`!document.getElementById('runParamsDrawer').hidden`);
      await sleep(300);
      await h.setInput('#rpThinkingLevel', 'medium');
      await h.setInput('#rpMaxTokens', '2048');
      await h.click('#btnRpSave');
      await h.cdp.waitFor(`document.getElementById('runParamsDrawer').hidden`, { timeout: 6000, label: '保存运行参数关闭抽屉' });
      await sleep(500);
      const startedAfter = await h.cdp.eval('window.launcher.info().then(i => i.startedAt || i.state?.startedAt || 0)');
      const infoAfter = await h.cdp.eval('window.launcher.info()');
      assert.equal(infoAfter.settings.thinkingLevel, 'medium', '抽屉保存全局默认应为 medium');
      assert.equal(infoAfter.settings.maxTokens, 2048, '抽屉保存 maxTokens 应为 2048');
      assert.equal(startedAfter, startedBefore, '仅改 thinkingLevel/maxTokens 不应重启模型服务');
      const disk = await h.readDiskSettings();
      assert.equal(disk.thinkingLevel, 'medium');
      assert.equal(disk.maxTokens, 2048);
      // maxTokens 联动提示：中档 + maxTokens<4096 → 底栏气泡/悬浮提示，仅提示不偷改设置
      const warn = await h.cdp.eval(`(() => {
        const w = document.getElementById('thinkingWarn');
        const sw = document.getElementById('thinkingSwitch');
        const med = document.querySelector('.thinking-opt[data-level="medium"]');
        const high = document.querySelector('.thinking-opt[data-level="high"]');
        const low = document.querySelector('.thinking-opt[data-level="low"]');
        return {
          active: (document.querySelector('.thinking-opt.is-active') || {}).dataset?.level || '',
          hidden: w ? w.hidden : null,
          text: w ? w.textContent.trim() : '',
          title: w ? w.title : '',
          switchTitle: sw ? sw.title : '',
          medTitle: med ? med.title : '', highTitle: high ? high.title : '', lowTitle: low ? low.title : ''
        };
      })()`);
      assert.equal(warn.active, 'medium', '当前未覆盖会话应随全局变为 medium');
      assert.equal(warn.hidden, false, '中档且 maxTokens<4096 时底栏应显示提示气泡');
      assert(warn.text.includes('思考可能占满输出上限'), `气泡文案不符：${warn.text}`);
      assert(warn.title.includes('maxTokens=2048') && warn.title.includes('仅提示'), `气泡 title 应说明原因与仅提示：${warn.title}`);
      assert(warn.switchTitle.includes('思考可能占满输出上限'), '底栏开关 hover title 应含提示');
      assert(warn.medTitle.includes('思考可能占满输出上限') && warn.highTitle.includes('思考可能占满输出上限'), '中/高档选项 hover 应含提示');
      assert(!warn.lowTitle.includes('思考可能占满输出上限'), '低档选项不应出现输出上限提示');
      await h.click('#btnThinkingMore');
      await h.cdp.waitFor(`!document.getElementById('thinkingMenu').hidden`);
      const menuWarn = await h.cdp.eval(`document.getElementById('thinkingMenu').textContent`);
      assert(menuWarn.includes('思考可能占满输出上限'), `菜单气泡也应给出提示：${menuWarn}`);
      await h.cdp.shot(path.join(SHOTS, '05b-max-tokens-warning.png'));
      await h.cdp.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), true`);
      await sleep(150);
      assert.equal((await h.readDiskSettings()).maxTokens, 2048, '提示只展示，不应偷改 maxTokens 设置');
      // 调回 maxTokens=4096 与 global high：提示消失，供后续断言
      await h.click('#btnRunParams');
      await h.cdp.waitFor(`!document.getElementById('runParamsDrawer').hidden`);
      await sleep(250);
      await h.setInput('#rpThinkingLevel', 'high');
      await h.setInput('#rpMaxTokens', '4096');
      await h.click('#btnRpSave');
      await h.cdp.waitFor(`document.getElementById('runParamsDrawer').hidden`, { timeout: 6000 });
      await sleep(450);
      const warnGone = await h.cdp.eval(`({ active: (document.querySelector('.thinking-opt.is-active') || {}).dataset?.level || '', hidden: document.getElementById('thinkingWarn').hidden, switchTitle: document.getElementById('thinkingSwitch').title })`);
      assert.equal(warnGone.active, 'high');
      assert.equal(warnGone.hidden, true, 'maxTokens=4096 时提示应消失');
      assert(!warnGone.switchTitle.includes('思考可能占满输出上限'), 'maxTokens=4096 时 hover title 不应再含提示');
      // 智能体弹窗
      await h.click('#navAgents');
      await h.cdp.waitFor(`document.body.dataset.view === 'agents'`);
      await h.click('#btnNewAgent');
      await h.cdp.waitFor(`!document.getElementById('agentModal').hidden`, { timeout: 4000, label: '智能体弹窗打开' });
      await sleep(200);
      const ag = await h.cdp.eval(`(() => {
        const sel = document.getElementById('inputAgentThinking');
        const label = sel ? sel.closest('label') : null;
        return { options: sel ? Array.from(sel.options).map(o => ({ v: o.value, t: o.textContent.trim() })) : [], label: label ? label.textContent.trim() : '', value: sel ? sel.value : '' };
      })()`);
      assert(ag.options.length === 5, `智能体弹窗应有 5 个档位选项，实际 ${JSON.stringify(ag.options)}`);
      assert.deepEqual(ag.options.map((o) => o.v), ['', 'off', 'low', 'medium', 'high']);
      assert(ag.options[0].t.includes('跟随全局'), '首项应为跟随全局');
      assert(ag.label.includes('思考强度偏好'), '字段标签应为思考强度偏好');
      await h.cdp.shot(path.join(SHOTS, '06-agent-modal-thinking.png'));
      await h.click('#btnAgentCancel');
      await sleep(250);
      return `rpThinkingLevel options=${rp.options.join('/')} 回显 high；保存 medium+maxTokens2048 生效且 startedAt 不变；中档下底栏气泡/title/菜单均提示「思考可能占满输出上限」且未偷改设置，调到 4096 后提示消失；智能体弹窗 5 选项 ${ag.options.map(o=>o.v||'全局').join('/')}`;
    });

    await h.check('模板不支持细分档（plain → none）：低/中/高/不思考置灰', async () => {
      await h.click('#navChat');
      await h.cdp.waitFor(`document.body.dataset.view === 'chat'`);
      await h.selectModel('PlainModel');
      await h.cdp.waitFor(`document.getElementById('thinkingSwitch').dataset.kind === 'none'`, { timeout: 5000, label: '切换到 PlainModel 画像 none' });
      const dom = await h.cdp.eval(`(() => {
        const opts = Array.from(document.querySelectorAll('#thinkingSeg .thinking-opt'));
        return { labels: opts.map(b => b.textContent.trim()), disabled: opts.map(b => b.disabled), title: document.getElementById('thinkingSwitch').title };
      })()`);
      assert.deepEqual(dom.disabled, [false, true, true, true, true], `none 模板应仅跟随可用，实际 ${JSON.stringify(dom.disabled)}`);
      assert(dom.title.includes('未声明思考') || dom.title.includes('按模板默认'), `提示应说明模板无思考字段：${dom.title}`);
      await h.cdp.shot(path.join(SHOTS, '07-plain-template-disabled.png'));
      await h.selectModel('MockQwen4');
      await h.cdp.waitFor(`document.getElementById('thinkingSwitch').dataset.kind === 'effort'`);
      return `none 模板 disabled=${dom.disabled.join('/')}（仅跟随可用）`;
    });

    await h.check('400 思考字段被拒：自动降级重试恰好一次 + 元信息标已降级', async () => {
      await h.click('#btnNewChat');
      await sleep(250);
      await h.switchLevel('low');
      const before = await h.cdp.eval('window.__reqBodies.length');
      h.mockState.hook = async (body, reqIndex, res) => {
        if ('reasoning_effort' in body || 'chat_template_kwargs' in body) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Unexpected reasoning effort in chat template' } }));
          return true;
        }
        return false;
      };
      await h.setInput('#input', '测试 400 降级重试');
      await h.cdp.waitFor(`!document.getElementById('btnSend').disabled`);
      await h.click('#btnSend');
      await h.cdp.waitFor(`!document.querySelector('.msg-assistant.is-streaming') && window.__reqBodies.length >= ${before + 2}`, { timeout: 15000, label: '400 降级重试完成' });
      await sleep(300);
      h.mockState.hook = null;
      const reqs = await h.cdp.eval(`window.__reqBodies.slice(${before})`);
      assert.equal(reqs.length, 2, `应恰好请求 2 次（首次 400 + 重试 1 次），实际 ${reqs.length}`);
      assert.equal(reqs[0].reasoning_effort, 'low', '首次应按所选低档发送 reasoning_effort=low');
      assert(!('reasoning_effort' in reqs[1]) && !('chat_template_kwargs' in reqs[1]), '重试必须删除 reasoning_effort 与 chat_template_kwargs');
      const ui = await h.cdp.eval(`(() => {
        const rows = Array.from(document.querySelectorAll('#messages .msg-assistant'));
        const last = rows[rows.length - 1];
        const t = last.querySelector('.msg-think');
        return { text: t ? t.textContent : '', cls: t ? t.className : '', title: t ? t.title : '', hasReasoning: !!last.querySelector('.reasoning'), err: (last.querySelector('.msg-error')?.textContent || '') };
      })()`);
      assert(ui.cls.includes('is-degraded'), `元信息应带 is-degraded 类，实际 ${ui.cls}`);
      assert(ui.text.includes('已降级'), `元信息应显示已降级，实际 ${ui.text}`);
      assert(ui.title.includes('降级原因'), `元信息 title 应写降级原因：${ui.title}`);
      assert(!ui.err, `降级后不应显示错误：${ui.err}`);
      const conv = await h.latestConv();
      const lastMsg = (conv.messages || []).filter((m) => m.role === 'assistant').pop();
      assert(lastMsg && lastMsg.thinkingDegraded === true, '消息对象应记录 thinkingDegraded=true');
      assert.equal(lastMsg.thinkingLevel, 'auto', '降级后本轮记录 thinkingLevel=auto');
      await h.cdp.shot(path.join(SHOTS, '08-degraded-meta.png'));
      return `请求 2 次：${JSON.stringify(reqs.map(r => ({ reasoning_effort: r.reasoning_effort, chat_template_kwargs: r.chat_template_kwargs })))}；元信息「${ui.text}」class=${ui.cls}`;
    });

    await h.check('运行期无未捕获异常 / 意外 console.error', async () => {
      assert(h.cdp.exceptions.length === 0, `未捕获异常：${h.cdp.exceptions.join(' | ')}`);
      const errs = h.cdp.consoleErrors.filter((x) => !/status of 400|Failed to load resource/i.test(x));
      assert(errs.length === 0, `意外 console.error：${errs.join(' | ')}`);
      return 'exceptions=0, unexpected consoleErrors=0';
    });
  } finally {
    try { if (server) { server.closeAllConnections && server.closeAllConnections(); await new Promise((r) => server.close(() => r())); } } catch {}
    await h.cleanup();
    fs.mkdirSync(QAROOT, { recursive: true });
    const passed = h.results.filter((x) => x.status === 'passed').length;
    const failed = h.results.length - passed;
    const out = { suite: 'v3.2 T1-1 mock E2E', at: new Date().toISOString(), passed, failed, results: h.results };
    fs.writeFileSync(path.join(QAROOT, 'e2e-mock-result.json'), JSON.stringify(out, null, 2));
    console.log(`\nv3.2 T1-1 mock E2E: ${passed} passed / ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
  }
}

run().catch((e) => { console.error(e); process.exitCode = 1; });
