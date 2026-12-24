'use strict';
/**
 * v3.5 智能体（技能）体验专项 E2E
 * 隔离：临时 userData + 随机端口 Mock OpenAI 服务，不触碰真实 settings / 9931 服务。
 * 覆盖：技能菜单可读性与工具标识 / 工具模式布局与无障碍标签 / 工具模式图片禁用原因 /
 * 提示词工坊 3 问问卷→结果→返回修改→填入输入框→让模型直接生成→连续追问 /
 * 存为专属智能体→菜单出现→切换发送→system prompt 与温度 / 删除后回退 /
 * 模型医生体检 / Esc 焦点恢复 / 1024·820 菜单不溢出 / 旧文案扫描。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const QAROOT = path.resolve(ROOT, '..', 'qa-results', 'v3.5', 'e2e');
const SHOTS = path.join(QAROOT, 'shots');
const POC_PNG = path.resolve(ROOT, '..', 'qa-results', 'v3.3', 'poc', 'poc-shapes.png');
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
          { id: 'MockQwen4', object: 'model', created: 1700000000, owned_by: 'mock', status: { value: 'loaded' }, architecture: { input_modalities: ['text', 'image'] }, meta: { n_ctx: 16384 } },
          { id: 'PlainModel', object: 'model', created: 1700000000, owned_by: 'mock', status: { value: 'unloaded' }, architecture: { input_modalities: ['text'] }, meta: { n_ctx: 16384 } }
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
        state.requests.push({ at: Date.now(), body });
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
        const lastUser = [...(body.messages || [])].reverse().find((m) => m && m.role === 'user');
        const lastText = lastUser ? (typeof lastUser.content === 'string' ? lastUser.content : JSON.stringify(lastUser.content)) : '';
        const contentText = `Mock 回答：已收到 ${(body.messages || []).length} 条上下文，${lastText.slice(0, 16)}`;
        const chunks = [];
        for (let i = 0; i < contentText.length; i += 6) chunks.push({ delta: { content: contentText.slice(i, i + 6) } });
        chunks.push({ delta: {}, timings: { predicted_per_second: 25.5, prompt_per_second: 60, predicted_n: 48 } });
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
          setTimeout(sendNext, 5);
        };
        setTimeout(sendNext, 15);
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
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v35-e2e-'));
    this.userData = path.join(this.base, 'userData');
    this.modelsDir = path.join(this.base, 'models');
    fs.mkdirSync(this.userData, { recursive: true });
    fs.mkdirSync(this.modelsDir, { recursive: true });
    writeFakeGguf(path.join(this.modelsDir, 'MockQwen4.gguf'), { name: 'MockQwen4', arch: 'qwen4', template: QWEN4_TEMPLATE });
    writeFakeGguf(path.join(this.modelsDir, 'PlainModel.gguf'), { name: 'PlainModel', arch: 'llama', template: PLAIN_TEMPLATE });
    this.pickFiles = [POC_PNG];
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
      console.error(`  FAIL ${name}\n       ${e.message || e}`);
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
      thinkingLevel: 'medium',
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
    env.LLAMA_PICK_FILES = JSON.stringify(this.pickFiles);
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
      if (!window.__origFetchForV34) {
        window.__origFetchForV34 = window.fetch.bind(window);
        window.fetch = function(input, init) {
          try {
            const url = typeof input === 'string' ? input : (input && input.url) || '';
            const b = init && typeof init.body === 'string' ? init.body : null;
            if (/\\/v1\\/chat\\/completions/.test(url) && b && !(init && init.headers && (init.headers['X-Launcher-Warmup'] === '1' || init.headers['x-launcher-warmup'] === '1'))) window.__reqBodies.push(JSON.parse(b));
          } catch {}
          return window.__origFetchForV34(input, init);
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
      await sleep(900);
      try { execFileSync('taskkill', ['/pid', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      await sleep(350);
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
}

async function pressEsc(h) {
  await h.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await h.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await sleep(180);
}

async function pickModel(h, id) {
  const hidden = await h.cdp.eval(`!document.getElementById('btnModelPicker').hidden`);
  assert(hidden, '模型按钮应可见，才能选模型');
  await h.cdp.eval(`(() => { const m = document.getElementById('modelMenu'); if (m && m.hidden) document.getElementById('btnModelPicker').click(); return true; })()`);
  await h.cdp.waitFor(`!document.getElementById('modelMenu').hidden && !!document.querySelector('.m-item[data-model=${JSON.stringify(id)}]')`, { timeout: 6000, label: `模型菜单出现 ${id}` });
  await h.click(`.m-item[data-model=${JSON.stringify(id)}]`);
  await sleep(220);
}

async function openSkillMenu(h) {
  const open = await h.cdp.eval(`!document.getElementById('agentMenu').hidden`);
  if (!open) {
    await h.click('#btnAgentChip');
    await h.cdp.waitFor(`!document.getElementById('agentMenu').hidden`, { timeout: 4000, label: '技能菜单打开' });
  }
  await sleep(180);
}

async function chooseSkill(h, id) {
  await openSkillMenu(h);
  await h.click(`.am-item[data-agent=${JSON.stringify(id)}]`);
  await h.cdp.waitFor(`document.getElementById('agentChipName').textContent.trim() !== ''`, { timeout: 3000, label: '技能切换完成' });
  await sleep(260);
}

async function attachViaPicker(h) {
  await h.click('#btnAttach');
  await h.cdp.waitFor(`!document.getElementById('attachRow').hidden && document.querySelectorAll('#attachRow .attach-chip').length > 0`, { timeout: 8000, label: '附件预览出现' });
  await sleep(220);
}

async function sendModelAndWait(h, timeout = 20000) {
  const before = await h.cdp.eval('window.__reqBodies.length');
  await h.click('#btnSend');
  await h.cdp.waitFor(`window.__reqBodies.length > ${before} && !document.querySelector('.msg-assistant.is-streaming')`, { timeout, interval: 120, label: '请求发出且回复结束' });
  await sleep(350);
  return h.cdp.eval('window.__reqBodies[window.__reqBodies.length - 1]');
}


function lastUserText(body) {
  const m = [...(body.messages || [])].reverse().find((x) => x && x.role === 'user');
  if (!m) return '';
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.content)) return m.content.map((p) => (p && p.text) || '').join('\n');
  return '';
}

function sseStart(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive'
  });
}
function sseChunk(res, body, delta, finishReason = null, extra = {}) {
  const payload = {
    id: 'chatcmpl-v35',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: body.model || 'MockQwen4',
    choices: [{ index: 0, delta: delta || {}, finish_reason: finishReason }]
  };
  Object.assign(payload, extra);
  if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(payload)}\n\n`);
}
function sseDone(res) {
  if (!res.writableEnded && !res.destroyed) {
    res.write('data: [DONE]\n\n');
    res.end();
  }
}
function sseText(res, body, text) {
  sseStart(res);
  const step = 6;
  for (let i = 0; i < text.length; i += step) sseChunk(res, body, { content: text.slice(i, i + step) });
  sseChunk(res, body, {}, 'stop', { timings: { predicted_per_second: 25.5, prompt_per_second: 60, predicted_n: 48 } });
  sseDone(res);
}

function installMockHook(h) {
  h.mockState.aborted = 0;
  h.mockState.hook = (body, idx, res) => {
    const text = lastUserText(body);
    const off = !!(body.chat_template_kwargs && body.chat_template_kwargs.enable_thinking === false);

    if (text.includes('测试思考上限')) {
      if (off) {
        sseText(res, body, '已自动关闭思考并回答：你好，我是本地助手。');
        return true;
      }
      sseStart(res);
      const think = '我需要先认真分析用户的问题，然后给出清晰、准确、简洁的回答。';
      for (let i = 0; i < think.length; i += 8) sseChunk(res, body, { reasoning_content: think.slice(i, i + 8) });
      sseChunk(res, body, {}, 'length', { timings: { predicted_per_second: 25, prompt_per_second: 60, predicted_n: 2048 } });
      sseDone(res);
      return true;
    }

    if (text.includes('测试斜杠退化')) {
      if (off) {
        sseText(res, body, '斜杠退化已恢复：这是正常回答。');
        return true;
      }
      sseStart(res);
      let n = 0;
      let finished = false;
      const timer = setInterval(() => {
        if (res.destroyed || res.writableEnded) {
          clearInterval(timer);
          return;
        }
        sseChunk(res, body, { reasoning_content: '/'.repeat(20) + '\n' });
        n += 1;
        if (n >= 30) {
          clearInterval(timer);
          finished = true;
          sseChunk(res, body, {}, 'length');
          sseDone(res);
        }
      }, 20);
      res.on('close', () => {
        clearInterval(timer);
        if (!finished) h.mockState.aborted += 1;
      });
      return true;
    }

    if (text.includes('测试停止生成')) {
      sseStart(res);
      let n = 0;
      let finished = false;
      const timer = setInterval(() => {
        if (res.destroyed || res.writableEnded) {
          clearInterval(timer);
          return;
        }
        sseChunk(res, body, { reasoning_content: `正在认真思考第 ${++n} 步，用户想要验证手动停止生成是否立即生效。` });
      }, 60);
      res.on('close', () => {
        clearInterval(timer);
        if (!finished) h.mockState.aborted += 1;
      });
      return true;
    }

    return false;
  };
}

async function startSkillHttpServer() {
  const port = await getFreePort();
  const content = `---\nname: imported-visual-skill\ndescription: 测试导入的视觉排版技能\nlicense: MIT\n---\n# Imported Visual Skill\n\n你是导入的视觉排版助手。回答时先给出版式建议，再给出配色说明，最后检查可读性。\n`;
  let hits = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/skills/SKILL.md') {
      hits += 1;
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
      res.end(content);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${port}/skills/SKILL.md`, getHits: () => hits };
}

async function sendChat(h, text, timeout = 20000) {
  const before = await h.cdp.eval('window.__reqBodies.length');
  await h.setInput('#input', text);
  await sleep(120);
  await h.click('#btnSend');
  await h.cdp.waitFor(`window.__reqBodies.length > ${before} && !document.querySelector('.msg-assistant.is-streaming')`, { timeout, interval: 100, label: `发送并完成：${text}` });
  await sleep(320);
  return { before, after: await h.cdp.eval('window.__reqBodies.length'), reqs: await h.cdp.eval(`window.__reqBodies.slice(${before})`) };
}

function lastAssistantExpr() {
  return `(() => {
    const rows = document.querySelectorAll('.msg-assistant');
    const row = rows[rows.length - 1];
    if (!row) return null;
    return {
      text: row.innerText,
      content: (row.querySelector('.msg-content')?.innerText || '').trim(),
      think: (row.querySelector('.msg-think')?.textContent || '').trim(),
      thinkTitle: (row.querySelector('.msg-think')?.title || '').trim(),
      reasoning: (row.querySelector('.reasoning-body')?.innerText || '').trim(),
      recovery: (row.querySelector('.msg-recovery-note')?.textContent || '').trim(),
      stopped: (row.querySelector('.msg-stopped')?.textContent || '').trim(),
      error: (row.querySelector('.msg-error')?.textContent || '').trim(),
      truncated: !!row.querySelector('.msg-truncated-bar'),
      streaming: row.classList.contains('is-streaming')
    };
  })()`;
}

async function run() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const h = new Harness();
  let server = null;
  let skillSrv = null;
  try {
    await h.launch();
    server = await startMockServer(h.llamaPort, h.mockState);
    installMockHook(h);
    await h.cdp.eval('window.launcher.start()');
    await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '接管 Mock 服务 running' });
    await sleep(500);
    await h.click('#navChat');
    await sleep(300);
    await pickModel(h, 'MockQwen4');
    await pressEsc(h);
    await h.click('#btnNewChat');
    await sleep(350);

    await h.check('R1 思考耗尽输出上限（finish_reason=length 且无正文）自动关闭思考重试一次并展示恢复提示', async () => {
      const r = await sendChat(h, '你好，测试思考上限');
      assert.equal(r.after - r.before, 2, `应自动重试一次共 2 个请求，实际 ${r.after - r.before}`);
      const first = r.reqs[0];
      const second = r.reqs[1];
      assert(first.reasoning_effort || first.chat_template_kwargs, `首轮请求应带思考档位字段: ${JSON.stringify({ e: first.reasoning_effort, k: first.chat_template_kwargs })}`);
      assert.equal(second.reasoning_effort, undefined, '重试请求不应再带 reasoning_effort');
      assert(second.chat_template_kwargs && second.chat_template_kwargs.enable_thinking === false, '重试请求应带 enable_thinking=false');
      const m = await h.cdp.eval(lastAssistantExpr());
      assert(m.content.includes('已自动关闭思考并回答'), `最终应显示重试后的正文，实际: ${m.content}`);
      assert(m.recovery.includes('耗尽') || m.recovery.includes('输出上限'), `应显示思考预算恢复提示，实际: ${m.recovery}`);
      assert(m.think.includes('已自动关闭'), `思考 chip 应显示已自动关闭，实际: ${m.think}`);
      assert(!m.truncated, '恢复成功后不应再显示截断条');
      assert(!m.error, `不应显示错误: ${m.error}`);
      await h.cdp.shot(path.join(SHOTS, '01-recover-thinking-budget.png'));
    });

    await h.check('R2 思考斜杠退化流式早停 + 断连 + 自动关闭思考重试', async () => {
      h.mockState.aborted = 0;
      const r = await sendChat(h, '测试斜杠退化');
      assert.equal(r.after - r.before, 2, `应自动重试一次共 2 个请求，实际 ${r.after - r.before}`);
      const second = r.reqs[1];
      assert(second.chat_template_kwargs && second.chat_template_kwargs.enable_thinking === false, '重试请求应带 enable_thinking=false');
      assert(h.mockState.aborted >= 1, `服务端应感知首轮连接被取消（aborted=${h.mockState.aborted}）`);
      const m = await h.cdp.eval(lastAssistantExpr());
      assert(m.content.includes('斜杠退化已恢复'), `应显示重试后的正文，实际: ${m.content}`);
      assert(m.recovery.includes('异常重复'), `应显示退化恢复提示，实际: ${m.recovery}`);
      assert(!m.reasoning.includes('////'), '重试后不应残留斜杠思考');
      assert(!m.error, `不应显示错误: ${m.error}`);
      await h.cdp.shot(path.join(SHOTS, '02-recover-degenerate-slash.png'));
    });

    await h.check('R3 正常对话不触发自动重试，无恢复提示', async () => {
      const r = await sendChat(h, '正常问候一下');
      assert.equal(r.after - r.before, 1, `正常对话应只有 1 个请求，实际 ${r.after - r.before}`);
      const m = await h.cdp.eval(lastAssistantExpr());
      assert(m.content.includes('Mock 回答'), `应显示正常正文，实际: ${m.content}`);
      assert.equal(m.recovery, '', '正常对话不应显示恢复提示');
      assert(!m.stopped && !m.error, '正常对话不应有停止或错误状态');
    });

    await h.check('R4 手动停止生成：立即标记已停止、断开服务端且不触发自动重试，随后可继续发消息', async () => {
      h.mockState.aborted = 0;
      const before = await h.cdp.eval('window.__reqBodies.length');
      await h.setInput('#input', '测试停止生成');
      await sleep(120);
      await h.click('#btnSend');
      await h.cdp.waitFor(`window.__reqBodies.length > ${before} && !!document.querySelector('.msg-assistant.is-streaming .reasoning-body')`, { timeout: 8000, label: '进入流式思考' });
      await sleep(180);
      const isStop = await h.cdp.eval(`document.getElementById('btnSend').classList.contains('is-stop')`);
      assert(isStop, '生成中发送按钮应切换为停止态');
      await h.click('#btnSend');
      await h.cdp.waitFor(`!document.querySelector('.msg-assistant.is-streaming')`, { timeout: 8000, label: '停止后结束流式' });
      await sleep(450);
      const m = await h.cdp.eval(lastAssistantExpr());
      assert(m.stopped.includes('已停止生成'), `停止后应显示「已停止生成」，实际: ${m.stopped} | row=${m.text.slice(0, 120)}`);
      assert(!m.error, `手动停止不应显示错误: ${m.error}`);
      const after = await h.cdp.eval('window.__reqBodies.length');
      assert.equal(after - before, 1, `手动停止后不应自动重试，实际请求数 ${after - before}`);
      assert(h.mockState.aborted >= 1, `停止后服务端应感知连接关闭（aborted=${h.mockState.aborted}）`);
      await h.cdp.shot(path.join(SHOTS, '03-manual-stop.png'));
      // 停止后继续发一条，确认会话未被卡死、无后台任务干扰
      const r2 = await sendChat(h, '停止后再来一条', 10000);
      assert.equal(r2.after - r2.before, 1, '停止后新消息应正常发出');
      const m2 = await h.cdp.eval(lastAssistantExpr());
      assert(m2.content.includes('Mock 回答'), `停止后新消息应正常回答，实际: ${m2.content}`);
      assert(!m2.recovery && !m2.error, '停止后新消息不应带恢复提示或错误');
    });

    await h.check('S1 聊天技能菜单分组：通用助手置顶 + 6 个分类分组共 43 项 + 30 个技能徽标 + 技能库入口', async () => {
      await h.click('#btnNewChat');
      await sleep(300);
      await openSkillMenu(h);
      const info = await h.cdp.eval(`(() => {
        const menu = document.getElementById('agentMenu');
        const groups = Array.from(menu.querySelectorAll('.am-group')).map((g) => ({
          key: g.dataset.group || 'common',
          title: (g.querySelector('.am-group-title')?.innerText || '').replace(/\\s+/g, ' ').trim(),
          count: g.querySelectorAll('.am-item').length
        }));
        const items = Array.from(menu.querySelectorAll('.am-item')).map((el) => ({
          id: el.dataset.agent,
          name: (el.querySelector('.am-name')?.textContent || '').trim(),
          badge: (el.querySelector('.am-badge')?.textContent || '').trim()
        }));
        return {
          groups,
          items,
          total: items.length,
          skillBadges: items.filter((x) => x.badge === '技能').length,
          manage: (menu.querySelector('[data-manage-agents]')?.textContent || '').trim(),
          library: (menu.querySelector('[data-open-skills]')?.textContent || '').trim(),
          rect: (() => { const r = menu.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, h: innerHeight, w: innerWidth, width: r.width }; })()
        };
      })()`);
      await h.cdp.shot(path.join(SHOTS, '04-skill-menu-grouped-1440.png'));
      const gkeys = info.groups.map((g) => g.key);
      assert.deepEqual(gkeys, ['common', 'office', 'dev', 'visual', 'study', 'ops'], `分组顺序不符: ${JSON.stringify(info.groups)}`);
      assert.equal(info.groups[0].count, 1, '常用组应只有通用助手');
      assert.deepEqual(info.groups.map((g) => g.count), [1, 10, 14, 4, 10, 4], `各分类数量不符: ${JSON.stringify(info.groups)}`);
      assert.equal(info.total, 43, `聊天技能菜单应含 13 内置 + 30 技能 = 43 项，实际 ${info.total}`);
      assert.equal(info.skillBadges, 30, `应有 30 个「技能」徽标，实际 ${info.skillBadges}`);
      assert(info.library.includes('已安装 30 个聊天技能'), `技能库入口应显示已安装 30 个，实际: ${info.library}`);
      assert.equal(info.manage, '管理全部智能体（新建 / 编辑 / 删除）…', '智能体管理入口文案应保留');
      assert(info.rect.bottom <= info.rect.h + 1 && info.rect.top >= 0, `菜单应完整位于视口内: ${JSON.stringify(info.rect)}`);
      assert(info.items.some((x) => x.name.includes('Word') && x.badge === '技能'), '应能找到 Word 文档技能');
    });

    await h.check('S2 选择已安装技能：dock 切换 + 请求注入技能 system prompt', async () => {
      await openSkillMenu(h);
      const found = await h.cdp.eval(`(() => { const el = document.querySelector('.am-item[data-agent="sk_docx"]'); if (!el) return false; el.click(); return true; })()`);
      assert(found, '菜单应包含 sk_docx');
      await sleep(250);
      const chip = await h.cdp.eval(`document.getElementById('agentChipName').textContent.trim()`);
      assert.equal(chip, 'Word 文档专家', `技能 chip 应显示 Word 文档专家，实际 ${chip}`);
      const r = await sendChat(h, '帮我列一个项目周报大纲');
      const sys = r.reqs[0].messages.find((m) => m.role === 'system');
      assert(sys && /Word|文档|docx/i.test(sys.content), '请求应注入该技能的 system prompt');
      const m = await h.cdp.eval(lastAssistantExpr());
      assert(m.content.includes('Mock 回答'), '选择技能后应正常生成回答');
      // 切回通用助手
      await openSkillMenu(h);
      await h.click('.am-item[data-agent="general"]');
      await sleep(200);
      assert.equal(await h.cdp.eval(`document.getElementById('agentChipName').textContent.trim()`), '通用助手');
    });

    await h.check('S3 技能库弹窗：统计/分类计数/查看指令/来源与可读性', async () => {
      await openSkillMenu(h);
      await h.click('[data-open-skills]');
      await h.cdp.waitFor(`!document.getElementById('skillModal').hidden`, { timeout: 4000, label: '技能库弹窗打开' });
      await sleep(250);
      const info = await h.cdp.eval(`(() => {
        const modal = document.getElementById('skillModal');
        const cats = Array.from(modal.querySelectorAll('.skill-cat')).map((b) => ({ key: b.dataset.skillCat, text: b.innerText.replace(/\\s+/g, ' ').trim() }));
        const cards = modal.querySelectorAll('.skill-card').length;
        const summary = document.getElementById('skillSummary').textContent.trim();
        const r = modal.querySelector('.skill-modal-dialog').getBoundingClientRect();
        return { cats, cards, summary, rect: { top: r.top, left: r.left, right: r.right, bottom: r.bottom, vw: innerWidth, vh: innerHeight } };
      })()`);
      assert(info.summary.includes('已安装 30 个聊天技能'), `摘要应显示 30 个: ${info.summary}`);
      assert.equal(info.cards, 30, `全部页应显示 30 张技能卡，实际 ${info.cards}`);
      const expectCats = [['all', '30'], ['office', '6'], ['dev', '11'], ['visual', '4'], ['study', '8'], ['ops', '1']];
      for (const [k, n] of expectCats) {
        const c = info.cats.find((x) => x.key === k);
        assert(c && c.text.includes(n), `分类 ${k} 计数应含 ${n}，实际: ${JSON.stringify(info.cats)}`);
      }
      assert(info.rect.left >= -1 && info.rect.right <= info.rect.vw + 1 && info.rect.top >= -1 && info.rect.bottom <= info.rect.vh + 1, `弹窗应在视口内: ${JSON.stringify(info.rect)}`);
      // 切到「视觉设计」分类并查看第一条指令
      await h.click('.skill-cat[data-skill-cat="visual"]');
      await sleep(200);
      const visual = await h.cdp.eval(`(() => ({
        cards: document.querySelectorAll('#skillList .skill-card').length,
        names: Array.from(document.querySelectorAll('#skillList .skill-card-name')).map((x) => x.textContent.trim())
      }))()`);
      assert.equal(visual.cards, 4, `视觉设计分类应有 4 项，实际 ${visual.cards}`);
      const firstId = await h.cdp.eval(`document.querySelector('#skillList .skill-card').dataset.skillId`);
      await h.click(`[data-skill-preview="${firstId}"]`);
      await sleep(200);
      const pv = await h.cdp.eval(`(() => ({
        open: !!document.querySelector('.skill-prompt-preview'),
        body: (document.querySelector('.skill-prompt-body')?.textContent || '').length,
        foot: (document.querySelector('.skill-prompt-foot')?.textContent || '')
      }))()`);
      assert(pv.open && pv.body > 100, `查看指令应展开完整提示词，实际 ${JSON.stringify(pv)}`);
      assert(pv.foot.includes('原始来源：https://github.com/'), `应显示可核查的 GitHub 来源: ${pv.foot}`);
      await h.cdp.shot(path.join(SHOTS, '05-skill-library-visual-preview.png'));
      // 回到全部分类
      await h.click('.skill-cat[data-skill-cat="all"]');
      await sleep(180);
    });

    await h.check('S4 从 URL 导入 SKILL.md：安装成功、归入所选分类、出现在聊天菜单并可移除回退', async () => {
      skillSrv = await startSkillHttpServer();
      await h.cdp.eval(`(() => { const d = document.getElementById('skillImportBox'); d.open = true; return true; })()`);
      await sleep(150);
      await h.setInput('#skillImportUrl', skillSrv.url);
      await h.setInput('#skillImportCategory', 'visual');
      await h.click('#btnSkillImport');
      await h.cdp.waitFor(`document.getElementById('skillImportMsg').textContent.includes('已安装')`, { timeout: 10000, interval: 150, label: '导入成功提示' });
      await sleep(300);
      assert.equal(skillSrv.getHits(), 1, '应通过主进程 HTTP 拉取一次 SKILL.md');
      const stored = await h.cdp.eval('window.launcher.skills.list()');
      assert.equal(stored.bundledCount, 30, '内置技能数仍为 30');
      assert.equal(stored.importedCount, 1, `导入后 importedCount 应为 1，实际 ${stored.importedCount}`);
      const imp = stored.skills.find((s) => s.imported);
      assert(imp && imp.name.includes('imported-visual-skill') && imp.category === 'visual', `导入技能分类/名称不符: ${JSON.stringify(imp)}`);
      const ui = await h.cdp.eval(`(() => {
        const cards = Array.from(document.querySelectorAll('#skillList .skill-card'));
        const card = cards.find((c) => c.dataset.skillId === ${JSON.stringify(imp.id)});
        return {
          cats: Array.from(document.querySelectorAll('#skillCats .skill-cat')).map((b) => b.innerText.replace(/\\s+/g, ' ').trim()),
          cardFound: !!card,
          cardBadge: card ? card.querySelector('.skill-card-badge')?.textContent.trim() : '',
          cardCat: card ? card.querySelector('.skill-card-cat')?.textContent.trim() : '',
          summary: document.getElementById('skillSummary').textContent.trim()
        };
      })()`);
      assert(ui.cardFound, '弹窗应出现新导入技能卡片');
      assert.equal(ui.cardBadge, '导入');
      assert.equal(ui.cardCat, '视觉设计');
      assert(ui.summary.includes('你导入的 1 个'), '摘要应反映导入数量');
      assert(ui.cats.some((t) => t.includes('视觉设计') && t.includes('5')), `视觉设计分类计数应变为 5: ${JSON.stringify(ui.cats)}`);
      await h.cdp.shot(path.join(SHOTS, '06-skill-imported-modal.png'));
      // 关闭弹窗 → 聊天菜单出现导入项且可选中发送
      await h.click('#btnSkillModalDone');
      await sleep(220);
      await openSkillMenu(h);
      const menuInfo = await h.cdp.eval(`(() => {
        const el = document.querySelector('.am-item[data-agent=${JSON.stringify(imp.id)}]');
        return {
          exists: !!el,
          name: el?.querySelector('.am-name')?.textContent.trim() || '',
          badge: el?.querySelector('.am-badge')?.textContent.trim() || '',
          lib: (document.querySelector('[data-open-skills]')?.textContent || '').trim()
        };
      })()`);
      assert(menuInfo.exists, '聊天技能菜单应出现导入的技能');
      assert.equal(menuInfo.badge, '导入');
      assert(menuInfo.lib.includes('已安装 31 个'), `技能库入口应更新为 31 个，实际: ${menuInfo.lib}`);
      await h.cdp.shot(path.join(SHOTS, '07-skill-menu-imported.png'));
      await h.click(`.am-item[data-agent=${JSON.stringify(imp.id)}]`);
      await sleep(250);
      assert.equal(await h.cdp.eval(`document.getElementById('agentChipName').textContent.trim()`), 'imported-visual-skill');
      const r = await sendChat(h, '帮我排版一页海报');
      const sys = r.reqs[0].messages.find((m) => m.role === 'system');
      assert(sys && sys.content.includes('导入的视觉排版助手'), '选中导入技能后应注入其提示词');
      // 打开技能库并二次点击移除
      await openSkillMenu(h);
      await h.click('[data-open-skills]');
      await h.cdp.waitFor(`!document.getElementById('skillModal').hidden`, { timeout: 4000, label: '技能库弹窗打开' });
      await sleep(180);
      await h.click('.skill-cat[data-skill-cat="visual"]');
      await sleep(180);
      await h.click(`[data-skill-remove="${imp.id}"]`);
      await sleep(180);
      const confirmText = await h.cdp.eval(`document.querySelector('[data-skill-remove="${imp.id}"]')?.textContent.trim()`);
      assert.equal(confirmText, '再点一次移除', '移除需二次确认');
      await h.click(`[data-skill-remove="${imp.id}"]`);
      await h.cdp.waitFor(`!!document.getElementById('skillImportMsg')`, { timeout: 3000 });
      await sleep(600);
      const stored2 = await h.cdp.eval('window.launcher.skills.list()');
      assert.equal(stored2.importedCount, 0, `移除后 importedCount 应为 0，实际 ${stored2.importedCount}`);
      const after = await h.cdp.eval(`(() => ({
        chip: document.getElementById('agentChipName').textContent.trim(),
        modalCards: document.querySelectorAll('#skillList .skill-card').length,
        modalOpen: !document.getElementById('skillModal').hidden
      }))()`);
      assert.equal(after.chip, '通用助手', '移除当前技能后应回退通用助手');
      assert.equal(after.modalCards, 4, '移除后视觉设计分类应回到 4 项');
      await h.click('#btnSkillModalDone');
      await sleep(200);
    });

    await h.check('S5 窄屏（900x760）下技能菜单与技能库弹窗不溢出视口', async () => {
      await h.cdp.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 760, deviceScaleFactor: 1, mobile: false });
      await sleep(350);
      await openSkillMenu(h);
      const menuRect = await h.cdp.eval(`(() => { const m = document.getElementById('agentMenu'); const r = m.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, height: r.height, vh: innerHeight, scrollH: m.scrollHeight }; })()`);
      assert(menuRect.top >= 0 && menuRect.bottom <= menuRect.vh + 1, `窄屏技能菜单应位于视口内: ${JSON.stringify(menuRect)}`);
      await h.cdp.shot(path.join(SHOTS, '08-skill-menu-900.png'));
      await h.click('[data-open-skills]');
      await h.cdp.waitFor(`!document.getElementById('skillModal').hidden`, { timeout: 4000, label: '窄屏弹窗打开' });
      await sleep(220);
      const modalRect = await h.cdp.eval(`(() => { const r = document.querySelector('.skill-modal-dialog').getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, vw: innerWidth, vh: innerHeight }; })()`);
      assert(modalRect.left >= -1 && modalRect.right <= modalRect.vw + 1 && modalRect.top >= -1 && modalRect.bottom <= modalRect.vh + 1, `窄屏弹窗应位于视口内: ${JSON.stringify(modalRect)}`);
      await h.cdp.shot(path.join(SHOTS, '09-skill-library-900.png'));
      await pressEsc(h);
      await sleep(200);
      assert(await h.cdp.eval(`document.getElementById('skillModal').hidden`), 'Esc 应关闭技能库弹窗');
      await h.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      await sleep(250);
    });

    await h.check('S6 无页面异常与未捕获错误', async () => {
      assert.equal(h.cdp.exceptions.length, 0, `页面异常: ${h.cdp.exceptions.join(' | ')}`);
      assert.equal(h.cdp.consoleErrors.length, 0, `控制台错误: ${h.cdp.consoleErrors.join(' | ')}`);
    });

    const passed = h.results.filter((r) => r.status === 'passed').length;
    const failed = h.results.filter((r) => r.status === 'failed').length;
    fs.writeFileSync(path.join(QAROOT, 'results.json'), JSON.stringify({ at: new Date().toISOString(), passed, failed, results: h.results }, null, 2));
    console.log(`\nv3.5 E2E: ${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
  } finally {
    if (skillSrv) { try { skillSrv.server.close(); } catch {} }
    if (server) { try { server.close(); } catch {} }
    await h.cleanup();
  }
}

run().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
