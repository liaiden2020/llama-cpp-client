'use strict';
/**
 * v3.4 智能体（技能）体验专项 E2E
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
const QAROOT = path.resolve(ROOT, '..', 'qa-results', 'v3.4', 'e2e');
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
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v34-e2e-'));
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
    await h.click('#navChat');
    await sleep(300);
    await pickModel(h, 'MockQwen4');
    await pressEsc(h);
    await h.click('#btnNewChat');
    await sleep(300);

    let customAgent = null;

    await h.check('C1 技能菜单：13 项可读，工具项带「工具」徽标，名称文本不被污染', async () => {
      await openSkillMenu(h);
      const info = await h.cdp.eval(`(() => {
        const menu = document.getElementById('agentMenu');
        const items = Array.from(menu.querySelectorAll('.am-item')).map((el) => ({
          id: el.dataset.agent,
          name: (el.querySelector('.am-name')?.textContent || '').trim(),
          desc: (el.querySelector('.am-desc')?.textContent || '').trim(),
          badge: (el.querySelector('.am-badge')?.textContent || '').trim(),
          cur: !!el.querySelector('.am-cur'),
          aria: el.getAttribute('aria-label') || ''
        }));
        return {
          count: items.length,
          items,
          toolCount: items.filter((x) => x.badge === '工具').length,
          manage: (menu.querySelector('[data-manage-agents]')?.textContent || '').trim(),
          menu: (() => { const r = menu.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), scrollH: menu.scrollHeight }; })()
        };
      })()`);
      await h.cdp.shot(path.join(SHOTS, '01-skills-menu-1440.png'));
      assert(info.count >= 13, `技能数量应 >= 13，实际 ${info.count}`);
      for (const it of info.items) {
        assert(it.name.length > 0 && it.desc.length > 0, `技能项缺少名称或简介: ${JSON.stringify(it)}`);
      }
      const tools = info.items.filter((x) => ['model-doctor', 'model-scout', 'prompt-studio'].includes(x.id));
      assert.equal(tools.length, 3, '应包含 3 个工具型技能');
      for (const t of tools) {
        assert.equal(t.badge, '工具', `工具技能「${t.name}」应带「工具」徽标，实际「${t.badge || '无'}」`);
        assert(t.aria.includes('内置工具') && t.aria.includes('无需对话模型'), `工具技能 aria-label 应说明无需模型: ${t.aria}`);
      }
      assert(info.toolCount === 3, `工具徽标数量应为 3，实际 ${info.toolCount}`);
      return `items=${info.count}, tools=${info.toolCount}, menu=${info.menu.w}x${info.menu.h} (scrollH=${info.menu.scrollH})`;
    });

    await h.check('C2 切到提示词工坊：模型入口隐藏、hint 自解释、无溢出、无障碍标签说明免模型', async () => {
      await openSkillMenu(h);
      await h.click('.am-item[data-agent="prompt-studio"]');
      await h.cdp.waitFor(`document.getElementById('agentChipName').textContent.trim() === '提示词工坊'`, { timeout: 3000, label: '切换到提示词工坊' });
      await sleep(260);
      const st = await h.cdp.eval(`(() => {
        const chip = document.getElementById('btnAgentChip');
        const ctx = document.getElementById('ctxMeter');
        const btn = document.getElementById('btnModelPicker');
        return {
          chipName: document.getElementById('agentChipName').textContent.trim(),
          chipTitle: chip.title,
          chipAria: chip.getAttribute('aria-label') || '',
          modelHidden: btn.hidden,
          modelRectW: Math.round(btn.getBoundingClientRect().width),
          hint: document.getElementById('composerHint').textContent.trim(),
          ctxText: document.getElementById('ctxText').textContent.trim(),
          ctxTitle: ctx.title || '',
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          welcome: document.getElementById('emptyTitle').textContent.trim(),
          suggestions: Array.from(document.querySelectorAll('#suggestGrid .suggest-card')).map((x) => x.textContent.trim())
        };
      })()`);
      await h.cdp.shot(path.join(SHOTS, '02-tool-mode-dock.png'));
      assert.equal(st.chipName, '提示词工坊');
      assert(st.modelHidden && st.modelRectW === 0, '工具模式应隐藏模型按钮');
      assert(st.hint.includes('无需服务在线'), `提示词工坊 hint 应说明无需服务在线，实际：${st.hint}`);
      assert(st.chipTitle.includes('内置工具') && st.chipTitle.includes('无需对话模型'), `技能 chip title 应说明内置工具无需模型，实际：${st.chipTitle}`);
      assert(st.chipAria.includes('内置工具') && st.chipAria.includes('无需对话模型'), `技能 chip aria-label 应说明内置工具无需模型，实际：${st.chipAria}`);
      assert(st.ctxTitle.includes('内置工具不调用对话模型'), `上下文条 tooltip 应说明不占用上下文，实际：${st.ctxTitle.slice(0, 80)}`);
      assert(st.overflowX <= 1, `工具模式不应横向溢出: ${st.overflowX}`);
      return `hint=「${st.hint}」, ctx=「${st.ctxText}」, welcome=「${st.welcome}」`;
    });

    await h.check('C3 工具模式加图片：就近显示禁用原因，移除后恢复可发送', async () => {
      await attachViaPicker(h);
      const blocked = await h.cdp.eval(`(() => {
        const vh = document.getElementById('visionHint');
        const btn = document.getElementById('btnSend');
        return {
          hintHidden: vh.hidden,
          hintText: (vh.textContent || '').trim(),
          sendDisabled: btn.disabled,
          composerHint: document.getElementById('composerHint').textContent.trim(),
          toast: document.getElementById('toast').textContent || '',
          attachCount: document.querySelectorAll('#attachRow .attach-chip').length
        };
      })()`);
      await h.cdp.shot(path.join(SHOTS, '03-tool-image-blocked.png'));
      // 先移除附件，避免失败时阻断后续用例
      await h.click('.attach-x[data-remove="0"]');
      await h.cdp.waitFor(`document.getElementById('attachRow').hidden`, { timeout: 3000, label: '附件已移除' });
      const after = await h.cdp.eval(`(() => {
        document.getElementById('input').focus();
        return { hintHidden: document.getElementById('visionHint').hidden, sendDisabled: document.getElementById('btnSend').disabled };
      })()`);
      await h.setInput('#input', '我想生成一个雨夜霓虹下的古风侠客画面');
      await sleep(120);
      const enabledAfterRemove = await h.cdp.eval(`!document.getElementById('btnSend').disabled`);
      assert(blocked.attachCount === 1, '附件应已添加');
      assert(!blocked.hintHidden, '工具模式带图片时 #visionHint 必须可见，不能只禁用按钮不解释');
      assert(blocked.hintText.includes('内置工具') && blocked.hintText.includes('图片'), `提示应说明内置工具不支持图片，实际：${blocked.hintText}`);
      assert(blocked.hintText.includes('移除') || blocked.hintText.includes('切换'), `提示应给出恢复办法，实际：${blocked.hintText}`);
      assert(blocked.sendDisabled, '工具模式带图片时发送按钮应禁用');
      assert(blocked.toast.includes('内置工具') && blocked.toast.includes('不支持图片'), `添加附件 toast 也应提示工具不支持图片，实际：${blocked.toast}`);
      assert(after.hintHidden, '移除图片后提示条应隐藏');
      assert(enabledAfterRemove, '移除图片并输入文本后应可发送');
      return `blocked hint=「${blocked.hintText}」, sendDisabled=${blocked.sendDisabled} → 移除后可发送`;
    });

    await h.check('C4 提示词工坊：3 问问卷→修改选项+备注→生成→返回修改保留选择', async () => {
      const before = await h.cdp.eval('window.__reqBodies.length');
      await h.click('#btnSend');
      await h.cdp.waitFor(`!!document.querySelector('.ps-card.ps-questions') && document.querySelectorAll('.ps-q-group').length === 3 && !document.querySelector('.msg-assistant.is-streaming')`, { timeout: 10000, label: '问卷卡片出现' });
      await sleep(350);
      const first = await h.cdp.eval(`(() => {
        const card = document.querySelector('.ps-card.ps-questions');
        const groups = Array.from(card.querySelectorAll('.ps-q-group')).map((g) => ({
          key: g.dataset.qkey,
          title: (g.querySelector('.ps-q-title')?.textContent || '').trim(),
          active: (g.querySelector('.ps-chip.is-active')?.textContent || '').trim(),
          activeVal: g.querySelector('.ps-chip.is-active')?.dataset.val || '',
          options: g.querySelectorAll('.ps-chip').length
        }));
        return {
          groups,
          idea: (card.querySelector('.ps-idea-text')?.textContent || '').trim(),
          reqCount: window.__reqBodies.length
        };
      })()`);
      await h.cdp.shot(path.join(SHOTS, '04-ps-questions.png'));
      assert.equal(first.groups.length, 3, '应显示 3 个关键问题');
      assert(first.groups.every((g) => g.options >= 2 && g.activeVal), '每个问题应有默认预选');
      assert(first.idea.includes('雨夜霓虹下的古风侠客'), `想法应回显，实际：${first.idea}`);
      assert.equal(first.reqCount, before, '工具问卷不应调用对话模型');

      // 修改第一题选项并填写备注
      const pick = await h.cdp.eval(`(() => {
        const g = document.querySelector('.ps-q-group');
        const chips = Array.from(g.querySelectorAll('.ps-chip'));
        const target = chips.find((c) => !c.classList.contains('is-active')) || chips[1];
        target.click();
        return { qkey: g.dataset.qkey, val: target.dataset.val, label: target.textContent.trim() };
      })()`);
      await h.setInput('.ps-note-input', '人物不要正脸，要有电影海报质感');
      await sleep(150);
      await h.click('.ps-card.ps-questions [data-ps-act="compose"]');
      await h.cdp.waitFor(`!!document.querySelector('.ps-card.ps-result')`, { timeout: 5000, label: '生成专业提示词结果' });
      await sleep(250);
      const result = await h.cdp.eval(`(() => {
        const card = document.querySelector('.ps-card.ps-result');
        return {
          title: (card.querySelector('.ps-result-title')?.textContent || '').trim(),
          body: (card.querySelector('.ps-prompt-body')?.textContent || '').trim(),
          en: (card.querySelector('.ps-prompt-en')?.textContent || '').trim(),
          neg: (card.querySelector('.ps-prompt-neg')?.textContent || '').trim(),
          buttons: Array.from(card.querySelectorAll('[data-ps-act]')).map((b) => b.dataset.psAct + ':' + b.textContent.trim())
        };
      })()`);
      await h.cdp.shot(path.join(SHOTS, '05-ps-result.png'));
      assert(result.body.length >= 30, `提示词正文过短: ${result.body.length}`);
      assert(result.buttons.some((b) => b.startsWith('copy-prompt:')), '应有复制提示词按钮');
      assert(result.buttons.some((b) => b.startsWith('fill-draft:')), '应有填入输入框按钮');
      assert(result.buttons.some((b) => b.startsWith('run-prompt:')), '应有让模型直接生成按钮');
      assert(result.buttons.some((b) => b.startsWith('save-agent:')), '应有存为专属智能体按钮');

      // 返回修改选项：选择与备注保留
      await h.click('.ps-card.ps-result [data-ps-act="back"]');
      await h.cdp.waitFor(`!!document.querySelector('.ps-card.ps-questions')`, { timeout: 4000, label: '返回问卷' });
      await sleep(220);
      const backState = await h.cdp.eval(`(() => {
        const g = document.querySelector('.ps-q-group');
        return {
          activeVal: g.querySelector('.ps-chip.is-active')?.dataset.val || '',
          note: document.querySelector('.ps-note-input')?.value || ''
        };
      })()`);
      assert.equal(backState.activeVal, pick.val, `返回修改后第一题选择应保留(${pick.label})`);
      assert.equal(backState.note, '人物不要正脸，要有电影海报质感', '返回修改后备注应保留');
      // 再次生成，准备后续 run-prompt / save-agent
      await h.click('.ps-card.ps-questions [data-ps-act="compose"]');
      await h.cdp.waitFor(`!!document.querySelector('.ps-card.ps-result')`, { timeout: 5000, label: '再次生成结果' });
      await sleep(200);
      return `title=「${result.title}」, body=${result.body.length}字, 返回保留 ${pick.label} + 备注`;
    });

    await h.check('C5 结果卡：填入输入框等于正文草稿，不误发模型', async () => {
      const beforeReq = await h.cdp.eval('window.__reqBodies.length');
      const text = await h.cdp.eval(`document.querySelector('.ps-prompt-body').textContent.trim()`);
      await h.click('.ps-card.ps-result [data-ps-act="fill-draft"]');
      await sleep(200);
      const st = await h.cdp.eval(`(() => ({ value: document.getElementById('input').value, reqCount: window.__reqBodies.length, toast: document.getElementById('toast').textContent || '' }))()`);
      await h.setInput('#input', '');
      assert.equal(st.value, text, '填入输入框内容应等于提示词正文');
      assert.equal(st.reqCount, beforeReq, '填入草稿不应触发模型请求');
      return `已填入 ${st.value.length} 字，未误发请求`;
    });

    await h.check('C6 结果卡「让模型润色画面描述」：请求完成并切回通用助手，后续追问不再误触发问卷', async () => {
      const beforeReq = await h.cdp.eval('window.__reqBodies.length');
      const beforePs = await h.cdp.eval(`document.querySelectorAll('.ps-card.ps-questions').length`);
      await h.click('.ps-card.ps-result [data-ps-act="run-prompt"]');
      await h.cdp.waitFor(`window.__reqBodies.length > ${beforeReq} && !document.querySelector('.msg-assistant.is-streaming')`, { timeout: 20000, interval: 120, label: '润色请求完成' });
      await sleep(400);
      const st = await h.cdp.eval(`(() => {
        const conv = (() => { try { return JSON.parse(localStorage.getItem('llamaLauncher.conversations.v2') || '[]').sort((a,b)=>(b.updatedAt||0)-(a.updatedAt||0))[0]; } catch { return null; } })();
        return {
          chipName: document.getElementById('agentChipName').textContent.trim(),
          modelHidden: document.getElementById('btnModelPicker').hidden,
          convAgent: conv ? conv.agentId : '',
          n: window.__reqBodies.length,
          last: window.__reqBodies[window.__reqBodies.length - 1],
          psCards: document.querySelectorAll('.ps-card.ps-questions').length,
          assistantRows: document.querySelectorAll('#messages .msg-assistant').length,
          lastAssistant: (() => { const rows = document.querySelectorAll('#messages .msg-assistant'); const r = rows[rows.length - 1]; return r ? (r.querySelector('.msg-content')?.textContent || '').trim().slice(0, 80) : ''; })()
        };
      })()`);
      await h.cdp.shot(path.join(SHOTS, '06-after-run-prompt.png'));
      const promptSent = st.last && Array.isArray(st.last.messages) && st.last.messages.some((m) => m.role === 'user' && String(m.content || '').length > 20);
      assert(promptSent, '应把生成的专业提示词作为用户消息发给模型');
      assert.equal(st.chipName, '通用助手', `让模型直接生成后应切回通用助手继续对话，实际当前技能：${st.chipName}`);
      assert.equal(st.modelHidden, false, '切回通用助手后模型按钮应恢复可见');
      assert.equal(st.convAgent, 'general', `当前会话 agentId 应为 general，实际 ${st.convAgent}`);
      assert(st.lastAssistant.length > 0, '应显示模型生成的正文');

      // 后续追问走普通对话，不新增问卷
      await h.setInput('#input', '再短一点，保留霓虹感');
      await sleep(120);
      const afterReq = await sendModelAndWait(h, 20000);
      const follow = await h.cdp.eval(`(() => ({
        chipName: document.getElementById('agentChipName').textContent.trim(),
        psCards: document.querySelectorAll('.ps-card.ps-questions').length,
        lastAssistant: (() => { const rows = document.querySelectorAll('#messages .msg-assistant'); const r = rows[rows.length - 1]; return r ? (r.querySelector('.msg-content')?.textContent || '').trim().slice(0, 80) : ''; })()
      }))()`);
      assert(afterReq && afterReq.messages && afterReq.messages.some((m) => m.role === 'user' && String(m.content || '').includes('再短一点')), '追问应作为普通用户消息发给模型');
      assert.equal(follow.chipName, '通用助手', '追问后仍保持通用助手');
      assert.equal(follow.psCards, beforePs, `追问不应新增问卷卡片（before=${beforePs}, after=${follow.psCards}）`);
      return `切回通用助手，首轮回复「${st.lastAssistant.slice(0, 28)}…」，追问正常（问卷数保持 ${follow.psCards}）`;
    });

    await h.check('C7 存为专属智能体：toast 新文案、菜单立即出现、切换发送携带提示词与温度 0.7', async () => {
      const beforeCount = await h.cdp.eval(`JSON.parse(localStorage.getItem('llamaLauncher.agents.v3') || '[]').length`);
      await h.click('.ps-card.ps-result [data-ps-act="save-agent"]');
      await sleep(280);
      const created = await h.cdp.eval(`(() => {
        const list = JSON.parse(localStorage.getItem('llamaLauncher.agents.v3') || '[]');
        return { count: list.length, last: list[list.length - 1] || null, toast: document.getElementById('toast').textContent || '' };
      })()`);
      customAgent = created.last;
      assert(customAgent && created.count === beforeCount + 1, '应新增一个自定义智能体');
      assert(customAgent.name.endsWith('助手') && customAgent.name.length <= 12, `自动命名应为简短的领域助手名，实际「${customAgent.name}」`);
      assert(created.toast.includes('输入框下方') && created.toast.includes('技能'), `保存 toast 应指向输入框下方「技能」，实际：${created.toast}`);
      assert(!created.toast.includes('左上角'), `保存 toast 不应再提左上角，实际：${created.toast}`);

      await openSkillMenu(h);
      const inMenu = await h.cdp.eval(`!!document.querySelector('.am-item[data-agent=${JSON.stringify(customAgent.id)}]')`);
      await h.click(`.am-item[data-agent=${JSON.stringify(customAgent.id)}]`);
      await h.cdp.waitFor(`document.getElementById('agentChipName').textContent.trim() === ${JSON.stringify(customAgent.name)}`, { timeout: 3000, label: '切换到自定义智能体' });
      await sleep(250);
      assert(inMenu, '新保存的智能体应立即出现在技能菜单');
      assert.equal(await h.cdp.eval(`document.getElementById('btnModelPicker').hidden`), false, '自定义对话智能体应显示模型入口');

      await h.setInput('#input', '帮我写一句周报开头');
      const req = await sendModelAndWait(h, 20000);
      const sys = (req.messages || []).find((m) => m.role === 'system');
      assert(sys && String(sys.content || '').includes(customAgent.prompt.slice(0, 24)), '请求 system prompt 应包含自定义智能体提示词');
      assert.equal(Number(req.temperature), 0.7, `请求温度应为 0.7，实际 ${req.temperature}`);
      await h.cdp.shot(path.join(SHOTS, '07-custom-agent-chat.png'));
      return `「${customAgent.name}」已创建并切换发言，system=${String(sys.content || '').length}字, temp=${req.temperature}`;
    });

    await h.check('C8 切回通用助手再切回自定义：历史保留、技能菜单当前态正确', async () => {
      await chooseSkill(h, 'general');
      const g = await h.cdp.eval(`(() => ({ name: document.getElementById('agentChipName').textContent.trim(), rows: document.querySelectorAll('#messages .msg').length }))()`);
      assert.equal(g.name, '通用助手');
      assert(g.rows >= 3, '切换技能不应清空历史消息');
      await chooseSkill(h, customAgent.id);
      const back = await h.cdp.eval(`(() => ({ name: document.getElementById('agentChipName').textContent.trim(), modelHidden: document.getElementById('btnModelPicker').hidden }))()`);
      assert.equal(back.name, customAgent.name);
      assert.equal(back.modelHidden, false);
      return `通用助手 ↔ ${customAgent.name} 切换正常，历史 ${g.rows} 条保留`;
    });

    await h.check('C9 模型医生：内置工具模式执行全库体检，不调用对话模型', async () => {
      await chooseSkill(h, 'model-doctor');
      const st = await h.cdp.eval(`(() => ({ name: document.getElementById('agentChipName').textContent.trim(), modelHidden: document.getElementById('btnModelPicker').hidden, hint: document.getElementById('composerHint').textContent.trim(), placeholder: document.getElementById('input').placeholder }))()`);
      assert.equal(st.name, '模型医生');
      assert(st.modelHidden, '模型医生为工具技能，应隐藏模型入口');
      assert(st.hint.includes('内置工具直接执行') && st.hint.includes('不需要对话模型在线'), `工具 hint 不完整: ${st.hint}`);
      const beforeReq = await h.cdp.eval('window.__reqBodies.length');
      await h.setInput('#input', '帮我体检整个模型目录');
      await h.click('#btnSend');
      await h.cdp.waitFor(`!!document.querySelector('.tool-response .scan-list, .tool-response .tc-error-text') && !document.querySelector('.msg-assistant.is-streaming')`, { timeout: 40000, interval: 150, label: '体检结果出现' });
      await sleep(400);
      const res = await h.cdp.eval(`(() => {
        const cards = document.querySelectorAll('.tool-response');
        const last = cards[cards.length - 1];
        return {
          reqCount: window.__reqBodies.length,
          rows: last ? Array.from(last.querySelectorAll('.scan-row')).map((r) => r.className + '|' + (r.querySelector('.scan-name')?.textContent || '')) : [],
          err: last ? (last.querySelector('.tc-error-text')?.textContent || '').trim() : '',
          summary: last ? (last.querySelector('.tc-summary')?.textContent || '').trim() : ''
        };
      })()`);
      await h.cdp.shot(path.join(SHOTS, '08-model-doctor-scan.png'));
      assert.equal(res.reqCount, beforeReq, '模型医生不应调用 /v1/chat/completions');
      assert(!res.err, `体检不应报错: ${res.err}`);
      assert(res.rows.length >= 1, '应展示体检结果行');
      return `体检结果 ${res.rows.length} 行；summary=「${res.summary.slice(0, 42)}…」`;
    });

    await h.check('C9b 模型猎手：网络不可用时给出人话错误卡与重试/网络设置入口，不卡死在执行中', async () => {
      await chooseSkill(h, 'model-scout');
      const st = await h.cdp.eval(`(() => ({ name: document.getElementById('agentChipName').textContent.trim(), modelHidden: document.getElementById('btnModelPicker').hidden, hint: document.getElementById('composerHint').textContent.trim() }))()`);
      assert.equal(st.name, '模型猎手');
      assert(st.modelHidden, '模型猎手为工具技能，应隐藏模型入口');
      const beforeReq = await h.cdp.eval('window.__reqBodies.length');
      await h.setInput('#input', '推荐适合我 16G 显卡的最新开源模型');
      await sleep(80);
      await h.click('#btnSend');
      await h.cdp.waitFor(`(() => { const cards = document.querySelectorAll('.tool-response'); const last = cards[cards.length - 1]; return !!(last && (last.querySelector('.tc-error-text') || last.querySelector('.tc-hf-list'))) && !document.querySelector('.msg-assistant.is-streaming'); })()`, { timeout: 20000, interval: 150, label: '模型猎手结果卡出现' });
      await sleep(300);
      const res = await h.cdp.eval(`(() => {
        const cards = document.querySelectorAll('.tool-response');
        const last = cards[cards.length - 1];
        return {
          reqCount: window.__reqBodies.length,
          err: last ? (last.querySelector('.tc-error-text')?.textContent || '').trim() : '',
          hasList: !!(last && last.querySelector('.tc-hf-list')),
          actions: last ? Array.from(last.querySelectorAll('[data-diag-act="retry-tool-msg"], [data-hf-act="open-net-settings"]')).map((b) => b.textContent.trim()) : [],
          pending: !!(last && last.querySelector('.is-pending'))
        };
      })()`);
      await h.cdp.shot(path.join(SHOTS, '08b-model-scout-offline.png'));
      assert.equal(res.reqCount, beforeReq, '模型猎手不应调用 /v1/chat/completions');
      assert(!res.pending, '不应停留在执行中');
      assert(res.hasList || res.err.length > 0, '应出现推荐列表或人话错误卡');
      if (!res.hasList) {
        assert(res.err.includes('搜索 Hugging Face 失败') || res.err.includes('失败'), `错误卡应说明失败原因: ${res.err}`);
        assert(res.actions.some((t) => t.includes('重新检测')), `错误卡应有重新检测按钮: ${JSON.stringify(res.actions)}`);
        assert(res.actions.some((t) => t.includes('网络')), `错误卡应有网络设置按钮: ${JSON.stringify(res.actions)}`);
      }
      return res.hasList ? '网络可用时正常出推荐列表' : `离线兜底：err=「${res.err.slice(0, 42)}…」, 按钮=${res.actions.join('/')}`;
    });

await h.check('C10 键盘与窄屏：Esc 还焦点；1024/820 技能菜单完整在视口内且无横向溢出', async () => {
      await openSkillMenu(h);
      await pressEsc(h);
      const esc = await h.cdp.eval(`(() => ({ hidden: document.getElementById('agentMenu').hidden, active: document.activeElement && document.activeElement.id, expanded: document.getElementById('btnAgentChip').getAttribute('aria-expanded') }))()`);
      assert(esc.hidden, 'Esc 应关闭技能菜单');
      assert.equal(esc.active, 'btnAgentChip', `Esc 后焦点应回到技能按钮，实际 ${esc.active}`);
      assert.equal(esc.expanded, 'false', 'aria-expanded 应复位');

      const out = [];
      for (const [vw, vh, file] of [[1024, 768, '09-skills-1024.png'], [820, 720, '10-skills-820.png']]) {
        await h.cdp.send('Emulation.setDeviceMetricsOverride', { width: vw, height: vh, deviceScaleFactor: 1, mobile: false });
        await sleep(320);
        await openSkillMenu(h);
        const m = await h.cdp.eval(`(() => {
          const menu = document.getElementById('agentMenu');
          const r = menu.getBoundingClientRect();
          const chip = document.getElementById('btnAgentChip').getBoundingClientRect();
          return {
            menu: { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) },
            chip: { top: Math.round(chip.top), bottom: Math.round(chip.bottom), left: Math.round(chip.left) },
            innerW: window.innerWidth, innerH: window.innerHeight,
            overflowX: document.documentElement.scrollWidth - window.innerWidth,
            menuX: menu.scrollWidth - menu.clientWidth,
            menuY: menu.scrollHeight - menu.clientHeight
          };
        })()`);
        await h.cdp.shot(path.join(SHOTS, file));
        assert(m.overflowX <= 1, `${vw}: 页面横向溢出 ${m.overflowX}`);
        assert(m.menuX <= 1, `${vw}: 技能菜单内部横向溢出 ${m.menuX}`);
        assert(m.menu.left >= 0 && m.menu.right <= m.innerW && m.menu.top >= 0 && m.menu.bottom <= m.innerH, `${vw}: 菜单应完整在视口内 ${JSON.stringify(m.menu)} vs ${vw}x${vh}`);
        out.push(`${vw}: menu ${m.menu.w}x${m.menu.h} @(${m.menu.left},${m.menu.top})`);
        await pressEsc(h);
      }
      await h.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      await sleep(250);
      return `Esc 焦点恢复=btnAgentChip；${out.join('；')}`;
    });

    await h.check('C11 过时文案扫描：源码不再出现「左上角」入口指引', async () => {
      const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'app.js'), 'utf8');
      const htmlSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'index.html'), 'utf8');
      const hits = [];
      for (const [name, src] of [['app.js', appSrc], ['index.html', htmlSrc]]) {
        const lines = src.split(/\r?\n/);
        lines.forEach((line, i) => {
          if (line.includes('左上角') && !/^\s*(\/\/|\*)/.test(line)) hits.push(`${name}:${i + 1}: ${line.trim().slice(0, 90)}`);
        });
      }
      assert.equal(hits.length, 0, `仍有旧入口文案：\n${hits.join('\n')}`);
      return 'app.js / index.html 均无「左上角」入口指引';
    });

    await h.check('C12 删除自定义智能体：二次确认、会话回退通用助手、消息区无旧名残留', async () => {
      assert(customAgent, '前置 C7 未成功创建自定义智能体，无法验证删除');
      // 回到以该自定义智能体发言的会话，确保删除时测试的是「当前绑定被删除」的回退路径
      await chooseSkill(h, customAgent.id);
      await h.setInput('#input', '再用一句话总结这次测试');
      await sleep(120);
      await sendModelAndWait(h, 20000);
      await h.click('#navAgents');
      await sleep(300);
      await h.setInput('#agentSearch', customAgent.name);
      await h.cdp.waitFor(`document.querySelectorAll('.agent-card').length === 1`, { timeout: 4000, label: '搜索到自定义智能体卡片' });
      const sel = `.agent-card[data-id="${customAgent.id}"] [data-act="delete"]`;
      await h.click(sel);
      await sleep(180);
      const confirmLabel = await h.cdp.eval(`document.querySelector(${JSON.stringify(sel)})?.textContent.trim()`);
      assert.equal(confirmLabel, '再点一次确认', '第一次点击删除应变为二次确认，不直接删除');
      await h.click(sel);
      await h.cdp.waitFor(`!document.querySelector('.agent-card[data-id=${JSON.stringify(customAgent.id)}]')`, { timeout: 4000, label: '自定义智能体已删除' });
      await sleep(250);
      const cb = await h.cdp.eval(`JSON.parse(localStorage.getItem('llamaLauncher.agents.v3') || '[]').length`);
      assert.equal(cb, 0, '删除后自定义智能体列表应为空');
      // 清空搜索，切回聊天
      await h.setInput('#agentSearch', '');
      await h.click('#navChat');
      await sleep(350);
      const st = await h.cdp.eval(`(() => {
        const names = Array.from(document.querySelectorAll('#messages .msg-assistant .m-name')).map((x) => x.textContent.trim());
        return {
          chip: document.getElementById('agentChipName').textContent.trim(),
          msgNames: names,
          convAgent: (() => { try { return JSON.parse(localStorage.getItem('llamaLauncher.conversations.v2') || '[]').sort((a,b)=>(b.updatedAt||0)-(a.updatedAt||0))[0]?.agentId || ''; } catch { return ''; } })()
        };
      })()`);
      await h.cdp.shot(path.join(SHOTS, '11-after-delete-agent.png'));
      assert.equal(st.chip, '通用助手', `删除后当前技能应回退通用助手，实际 ${st.chip}`);
      assert.equal(st.convAgent, 'general', `删除后会话 agentId 应回退 general，实际 ${st.convAgent}`);
      const stale = st.msgNames.filter((n) => n === customAgent.name);
      assert.equal(stale.length, 0, `删除后消息区不应残留旧智能体名称: ${JSON.stringify(st.msgNames)}`);
      return `二次确认生效；删除后技能=${st.chip}，消息署名=${Array.from(new Set(st.msgNames)).join('/') || '无'}`;
    });

    await h.check('C13 运行期无未捕获异常 / console.error', async () => {
      assert.equal(h.cdp.exceptions.length, 0, `页面异常: ${h.cdp.exceptions.join(' | ')}`);
      assert.equal(h.cdp.consoleErrors.length, 0, `console.error: ${h.cdp.consoleErrors.join(' | ')}`);
      return 'exceptions=0, consoleErrors=0（已过滤预期网络错误）';
    });
  } finally {
    if (h) await h.cleanup();
    if (server) try { server.close(); } catch {}
  }
  const passed = h.results.filter((r) => r.status === 'passed').length;
  const failed = h.results.filter((r) => r.status === 'failed').length;
  const out = { suite: 'v3.4 agents UX E2E', at: new Date().toISOString(), passed, failed, results: h.results };
  fs.mkdirSync(QAROOT, { recursive: true });
  fs.writeFileSync(path.join(QAROOT, 'e2e-result.json'), JSON.stringify(out, null, 2));
  console.log(`\nv3.4 agents E2E: ${passed} passed / ${failed} failed`);
  if (failed) process.exitCode = 1;
}

run().catch((e) => { console.error(e); process.exitCode = 1; });
