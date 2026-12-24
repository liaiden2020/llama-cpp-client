'use strict';
/**
 * v3.5-real 智能体（技能）体验专项 E2E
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
const QAROOT = path.resolve(ROOT, '..', 'qa-results', 'v3.5', 'e2e-real');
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
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v35-real-e2e-'));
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
      modelsDir: 'D:/AISHEN/Model',
      autoStart: false,
      closeToTray: false,
      temperature: 0.7,
      topP: 0.95,
      topK: 20,
      repeatPenalty: 1.05,
      maxTokens: 2048,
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
    this.llamaPort = 19931;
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




async function run() {
  fs.mkdirSync(QAROOT, { recursive: true });
  const h = new Harness();
  let ok = false;
  let detail = {};
  try {
    await h.launch();
    await h.cdp.eval('window.launcher.start()');
    await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 20000, label: '接入真实隔离 router 19931' });
    await sleep(600);
    await h.click('#navChat');
    await sleep(400);
    await pickModel(h, 'Q4_K_M');
    await pressEsc(h);
    await h.click('#btnNewChat');
    await sleep(350);
    const st = await h.cdp.eval('window.launcher.getState ? window.launcher.getState() : null').catch(() => null);
    const t0 = Date.now();
    await h.setInput('#input', '你好，请用三句话介绍你自己。');
    await sleep(150);
    await h.click('#btnSend');
    try {
      await h.cdp.waitFor(`!!document.querySelector('.msg-assistant') && !document.querySelector('.msg-assistant.is-streaming')`, { timeout: 240000, interval: 500, label: '真实模型回答完成' });
    } catch (e) {
      await h.cdp.shot(path.join(QAROOT, 'real-timeout.png'));
      detail.timeoutDom = await h.cdp.eval(`(() => ({ text: (document.querySelector('.msg-assistant')?.innerText || '').slice(0, 800), streaming: !!document.querySelector('.msg-assistant.is-streaming') }))()`);
      throw e;
    }
    const ms = Date.now() - t0;
    await sleep(500);
    detail = await h.cdp.eval(`(() => {
      const rows = document.querySelectorAll('.msg-assistant');
      const row = rows[rows.length - 1];
      const meta = row.querySelector('.msg-meta')?.innerText || '';
      return {
        text: (row.querySelector('.msg-content')?.innerText || '').trim(),
        think: (row.querySelector('.msg-think')?.textContent || '').trim(),
        thinkTitle: (row.querySelector('.msg-think')?.title || '').trim(),
        recovery: (row.querySelector('.msg-recovery-note')?.textContent || '').trim(),
        error: (row.querySelector('.msg-error')?.textContent || '').trim(),
        truncated: !!row.querySelector('.msg-truncated-bar'),
        meta,
        fullText: row.innerText.slice(0, 1500)
      };
    })()`);
    detail.ms = ms;
    await h.cdp.shot(path.join(QAROOT, '01-real-model-hello.png'));
    assert(detail.text && detail.text.length >= 6, `真实模型最终应有正文，实际: ${JSON.stringify(detail)}`);
    assert(!detail.error, `真实模型不应报错: ${detail.error}`);
    ok = true;
    console.log(JSON.stringify({ ok, ms, detail }, null, 2));
  } catch (e) {
    console.error('REAL E2E FAILED:', e && e.stack || e);
    console.error('DOM:', JSON.stringify(detail, null, 2));
    process.exitCode = 1;
  } finally {
    fs.writeFileSync(path.join(QAROOT, 'real-result.json'), JSON.stringify({ at: new Date().toISOString(), ok, detail }, null, 2));
    await h.cleanup();
  }
}

run().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
