'use strict';
/**
 * v3.6 学习与创作技能库 + 模型加载/预热体验 E2E
 * 隔离：临时 userData + 随机端口 Mock 服务，不触碰真实 settings / 9931 服务。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const QAROOT = path.resolve(ROOT, '..', 'qa-results', 'v3.6', 'e2e');
const SHOTS = path.join(QAROOT, 'shots');
const ELECTRON_BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const QWEN4_TEMPLATE = `{%- set reasoning_effort = reasoning_effort | default(none) -%}
{%- if reasoning_effort is none -%}{%- set reasoning_effort = 'high' -%}{%- endif -%}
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
  const sizePad = Buffer.alloc(2 * 1024 * 1024, 0); // 让模型看起来 ≥2MB，便于技能/性能提示读取体积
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
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'GET' && u.pathname === '/health') return sendJson(200, { status: 'ok' });
    if (req.method === 'GET' && u.pathname === '/v1/models') {
      const data = Object.entries(state.models).map(([id, st]) => ({
        id,
        object: 'model',
        created: 1700000000,
        owned_by: 'mock',
        status: { value: st },
        architecture: { input_modalities: ['text', 'image'] },
        meta: { n_ctx: 16384 }
      }));
      return sendJson(200, { object: 'list', data });
    }
    if (req.method === 'GET' && (u.pathname === '/props' || u.pathname === '/v1/props')) {
      return sendJson(200, { default_generation_settings: { n_ctx: 16384 } });
    }
    if (req.method === 'POST' && (u.pathname === '/models/load' || u.pathname === '/models/unload')) {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw); } catch {}
        const id = body.model;
        if (!(id in state.models)) return sendJson(404, { error: { message: `model not found: ${id}` } });
        if (u.pathname === '/models/load') {
          state.loadRequests.push({ id, at: Date.now(), body });
          state.models[id] = 'loading';
          const delay = id === 'StopModel' ? state.stopLoadDelayMs : state.loadDelayMs;
          setTimeout(() => { state.models[id] = 'loaded'; state.loadedAt[id] = Date.now(); }, delay);
          return sendJson(200, { success: true });
        }
        state.models[id] = 'unloaded';
        return sendJson(200, { success: true });
      });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/completion') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw); } catch {}
        state.completionRequests.push({ id: body.model, at: Date.now(), body });
        setTimeout(() => {
          if (res.writableEnded || res.destroyed) return;
          sendJson(200, { content: '', tokens_predicted: 1, timings: { prompt_n: 220, predicted_n: 1 } });
        }, state.completionDelayMs);
      });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/v1/chat/completions') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw); } catch {}
        if (req.headers['x-launcher-warmup'] === '1' || body.max_tokens === 1) {
          // v3.6 预热请求：不计入对话请求，只记录到 completionRequests 供断言
          state.completionRequests.push({ id: body.model, at: Date.now(), body });
          setTimeout(() => {
            if (res.writableEnded || res.destroyed) return;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ id: 'chatcmpl-warmup', object: 'chat.completion', model: body.model || 'MockQwen4', choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'length' }], timings: { prompt_n: 220, predicted_n: 1, predicted_per_second: 0 } }));
          }, state.completionDelayMs);
          return;
        }
        state.requests.push({ id: body.model, at: Date.now(), body });
        const lastUser = [...(body.messages || [])].reverse().find((m) => m && m.role === 'user');
        const lastText = lastUser ? (typeof lastUser.content === 'string' ? lastUser.content : JSON.stringify(lastUser.content)) : '';
        const text = `Mock v3.6 回答：${lastText.slice(0, 14)}`;
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        const chunks = [];
        for (let i = 0; i < text.length; i += 6) chunks.push({ delta: { content: text.slice(i, i + 6) } });
        chunks.push({ delta: {}, timings: { predicted_per_second: 24.6, prompt_per_second: 55, predicted_n: 40 } });
        chunks.push({ delta: {}, finishReason: 'stop' });
        let idx = 0;
        const tick = () => {
          if (res.writableEnded || res.destroyed) return;
          if (idx >= chunks.length) { res.write('data: [DONE]\n\n'); res.end(); return; }
          const c = chunks[idx++];
          const payload = { id: 'chatcmpl-v36', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model || 'MockQwen4', choices: [{ index: 0, delta: c.delta || {}, finish_reason: c.finishReason || null }] };
          if (c.timings) payload.timings = c.timings;
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
          setTimeout(tick, 4);
        };
        setTimeout(tick, 15);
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
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v36-e2e-'));
    this.userData = path.join(this.base, 'userData');
    this.modelsDir = path.join(this.base, 'models');
    fs.mkdirSync(this.userData, { recursive: true });
    fs.mkdirSync(this.modelsDir, { recursive: true });
    for (const [name, arch, template] of [['MockQwen4', 'qwen4', QWEN4_TEMPLATE], ['SlowModel', 'qwen4', QWEN4_TEMPLATE], ['StopModel', 'qwen4', QWEN4_TEMPLATE]]) {
      writeFakeGguf(path.join(this.modelsDir, `${name}.gguf`), { name, arch, template });
    }
    this.mockState = {
      requests: [],
      completionRequests: [],
      loadRequests: [],
      models: { MockQwen4: 'loaded', SlowModel: 'unloaded', StopModel: 'unloaded' },
      loadedAt: {},
      completionDelayMs: 700,
      loadDelayMs: 1100,
      stopLoadDelayMs: 5000
    };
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
    await this.cdp.eval(`(() => {
      window.__reqBodies = [];
      if (!window.__origFetchForV36) {
        window.__origFetchForV36 = window.fetch.bind(window);
        window.fetch = function(input, init) {
          try {
            const url = typeof input === 'string' ? input : (input && input.url) || '';
            const b = init && typeof init.body === 'string' ? init.body : null;
            if (/\\/v1\\/chat\\/completions/.test(url) && b && !(init && init.headers && (init.headers['X-Launcher-Warmup'] === '1' || init.headers['x-launcher-warmup'] === '1'))) window.__reqBodies.push(JSON.parse(b));
          } catch {}
          return window.__origFetchForV36(input, init);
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
  const hidden = await h.cdp.eval(`!document.getElementById('btnModelPicker').hidden`);
  if (!hidden) return;
  await h.cdp.eval(`(() => { const m = document.getElementById('modelMenu'); if (m && m.hidden) document.getElementById('btnModelPicker').click(); return true; })()`);
  await h.cdp.waitFor(`!document.getElementById('modelMenu').hidden && !!document.querySelector('.m-item[data-model=${JSON.stringify(id)}]')`, { timeout: 6000, label: `模型菜单出现 ${id}` });
  await h.click(`.m-item[data-model=${JSON.stringify(id)}]`);
  await sleep(200);
}

async function openSkillMenu(h) {
  const open = await h.cdp.eval(`!document.getElementById('agentMenu').hidden`);
  if (!open) {
    await h.click('#btnAgentChip');
    await h.cdp.waitFor(`!document.getElementById('agentMenu').hidden`, { timeout: 4000, label: '技能菜单打开' });
  }
  await sleep(180);
}

async function sendAndWait(h, timeout = 20000) {
  const before = await h.cdp.eval('window.__reqBodies.length');
  await h.click('#btnSend');
  await h.cdp.waitFor(`window.__reqBodies.length > ${before} && !document.querySelector('.msg-assistant.is-streaming')`, { timeout, interval: 100, label: '请求发出且回复结束' });
  await sleep(300);
  return h.cdp.eval('window.__reqBodies[window.__reqBodies.length - 1]');
}

function lastAssistantExpr() {
  return `(() => { const m = document.querySelector('.msg-assistant'); return m ? { text: (m.querySelector('.msg-content')?.innerText || '').trim(), perf: (m.querySelector('.msg-perf')?.textContent || '').trim(), wait: (m.querySelector('.msg-stream-wait')?.innerText || '').trim(), stopped: !!m.querySelector('.msg-stopped'), error: (m.querySelector('.msg-error')?.textContent || '').trim() } : null; })()`;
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
    await sleep(250);
    await pickModel(h, 'MockQwen4');
    await pressEsc(h);
    await h.click('#btnNewChat');
    await sleep(300);

    await h.check('S1 聊天技能菜单出现「学习与创作」8 个技能（学习/创作两类权威来源）', async () => {
      await openSkillMenu(h);
      const info = await h.cdp.eval(`(() => {
        const menu = document.getElementById('agentMenu');
        const g = Array.from(menu.querySelectorAll('.am-group')).find((x) => x.dataset.group === 'study');
        return { groupCount: g ? g.querySelectorAll('.am-item').length : -1, names: g ? Array.from(g.querySelectorAll('.am-name')).map((x) => x.textContent.trim()) : [] };
      })()`);
      assert.equal(info.groupCount, 10, `学习与创作分组应为 2 个内置智能体 + 8 个技能 = 10 项，实际 ${info.groupCount}`);
      for (const n of ['学习教练', '批判性思维与证据评估', '文献综述与论文精读', '文章成稿打磨', '中文写作润色', '商业文案写作', '剧本结构诊断', '剧本对白打磨']) {
        assert(info.names.includes(n), `学习与创作缺少技能：${n}，实际 ${info.names.join('/')}`);
      }
      await h.cdp.eval(`(() => { const el = document.querySelector('.am-item[data-agent="sk_teach"]'); if (el) el.scrollIntoView({ block: 'center' }); return !!el; })()`);
      await sleep(250);
      await h.cdp.shot(path.join(SHOTS, '01-study-skill-menu.png'));
      await h.click('.am-item[data-agent="sk_teach"]');
      await sleep(250);
      assert.equal(await h.cdp.eval(`document.getElementById('agentChipName').textContent.trim()`), '学习教练');
      await h.cdp.eval(`(() => { document.getElementById('input').value = ''; return true; })()`);
      await openSkillMenu(h);
      await h.click('.am-item[data-agent="general"]');
      await sleep(200);
      return `学习与创作 10 项（8 技能）`;
    });

    await h.check('S2 技能库弹窗：学习与创作分类 8 张卡、来源与提示词可核查', async () => {
      await openSkillMenu(h);
      await h.click('[data-open-skills]');
      await h.cdp.waitFor(`!document.getElementById('skillModal').hidden`, { timeout: 4000, label: '技能库弹窗打开' });
      await sleep(220);
      const summary = await h.cdp.eval(`document.getElementById('skillSummary').textContent.trim()`);
      assert(summary.includes('已安装 30 个聊天技能'), `摘要应显示 30 个: ${summary}`);
      await h.click('.skill-cat[data-skill-cat="study"]');
      await sleep(200);
      const info = await h.cdp.eval(`(() => ({
        cards: document.querySelectorAll('#skillList .skill-card').length,
        names: Array.from(document.querySelectorAll('#skillList .skill-card-name')).map((x) => x.textContent.trim()),
        catText: Array.from(document.querySelectorAll('#skillCats .skill-cat')).map((b) => b.innerText.replace(/\\s+/g, ' ').trim())
      }))()`);
      assert.equal(info.cards, 8, `学习与创作分类应有 8 张技能卡，实际 ${info.cards}`);
      assert(info.catText.some((t) => t.includes('学习与创作') && t.includes('8')), `分类计数应含学习与创作 8: ${JSON.stringify(info.catText)}`);
      const firstId = await h.cdp.eval(`document.querySelector('#skillList .skill-card').dataset.skillId`);
      await h.click(`[data-skill-preview="${firstId}"]`);
      await sleep(180);
      const pv = await h.cdp.eval(`(() => ({ body: (document.querySelector('.skill-prompt-body')?.textContent || '').length, foot: document.querySelector('.skill-prompt-foot')?.textContent || '' }))()`);
      assert(pv.body > 100 && pv.foot.includes('原始来源：https://github.com/'), `来源与指令应可查看: ${JSON.stringify(pv)}`);
      await h.cdp.shot(path.join(SHOTS, '02-skill-library-study.png'));
      await h.click('[data-skill-cat="all"]');
      await h.click('#btnSkillModalDone');
      await sleep(200);
      return `study 8 张卡，总 30 个技能`;
    });

    await h.check('P1 运行参数：线程数超过物理核心警示与保存拦截 + 本机性能提示', async () => {
      await h.click('#btnRunParams');
      await h.cdp.waitFor(`!document.getElementById('runParamsDrawer').hidden`, { timeout: 5000, label: '运行参数抽屉打开' });
      await h.cdp.waitFor(`/物理核心\\s*\\d+\\s*核/.test(document.getElementById('rpThreadsTip').textContent)`, { timeout: 8000, label: '硬件物理核心数探测完成' });
      const note = await h.cdp.eval(`(() => ({ hidden: document.getElementById('rpPerfNote').hidden, text: document.getElementById('rpPerfNote').textContent, tip: document.getElementById('rpThreadsTip').textContent }))()`);
      assert(!note.hidden && note.text.includes('本机参考'), `性能提示应展示硬件参考: ${JSON.stringify(note)}`);
      assert(note.text.includes('模型体积') && note.text.includes('显存') && note.text.includes('内存'), `性能提示应包含模型/显存/内存信息: ${note.text}`);
      const cores = Number((note.tip.match(/物理核心\s*(\d+)\s*核/) || [])[1]);
      assert(cores >= 2, `应探测到物理核心数: ${note.tip}`);
      await h.setInput('#rpThreads', String(cores + 4));
      await sleep(150);
      const warn = await h.cdp.eval(`(() => ({ text: document.getElementById('rpThreadsTip').textContent, warn: document.getElementById('rpThreadsTip').classList.contains('is-warn') }))()`);
      assert(warn.warn && warn.text.includes('⚠') && warn.text.includes('超过本机物理核心'), `超核心应警示: ${JSON.stringify(warn)}`);
      await h.cdp.eval(`(() => { const d = document.querySelector('details.rp-advanced'); if (d) d.open = true; const t = document.getElementById('rpThreadsTip'); if (t) t.scrollIntoView({ block: 'center' }); return true; })()`);
      await sleep(200);
      await h.cdp.shot(path.join(SHOTS, '03-run-params-threads-warn.png'));
      await h.click('#btnRpSave');
      await h.cdp.waitFor(`document.getElementById('rpStatusMsg').textContent.includes('超过本机物理核心数')`, { timeout: 3000, label: '超核心保存被拦截' });
      const settings = await h.cdp.eval('window.launcher.info().then((x) => x.settings.threads)');
      assert.equal(settings, -1, '超核心设置不应被保存');
      await h.setInput('#rpThreads', '-1');
      await sleep(120);
      assert(!(await h.cdp.eval(`document.getElementById('rpThreadsTip').classList.contains('is-warn')`)), '恢复 -1 后警示应消失');
      await h.click('#btnRpCancel');
      await sleep(200);
      return `物理核心 ${cores} 核；超核心保存拦截且原设置保持不变`;
    });

    await h.check('P2 已加载模型首轮自动预热：显示预热阶段、只预热一次、不污染对话请求', async () => {
      await h.cdp.eval(`(() => { document.getElementById('btnNewChat').click(); return true; })()`);
      await sleep(250);
      await h.setInput('#input', '你好，请简短回答');
      const beforeChat = h.mockState.requests.length;
      const beforeWarm = h.mockState.completionRequests.length;
      await h.click('#btnSend');
      const stageTitle = await h.cdp.waitFor(`(() => { const t = document.querySelector('.msg-assistant .stream-wait-hint'); return t && t.textContent.includes('正在预热模型') ? t.textContent : ''; })()`, { timeout: 4000, interval: 60, label: '预热阶段可见' });
      const stageDetail = await h.cdp.eval(`document.querySelector('.msg-assistant .stream-load-hint')?.textContent || ''`);
      assert(stageTitle.includes('正在预热模型'), `应显示预热标题: ${stageTitle}`);
      assert(stageDetail.includes('不改变模型、采样或上下文'), `应说明预热质量中性: ${stageDetail}`);
      await h.cdp.shot(path.join(SHOTS, '04-warmup-stage.png'));
      await h.cdp.waitFor(`window.__reqBodies.length > 0 && !document.querySelector('.msg-assistant.is-streaming')`, { timeout: 10000, label: '预热后对话完成' });
      await sleep(300);
      const warmReqs = h.mockState.completionRequests.slice(beforeWarm);
      assert.equal(warmReqs.length, 1, `首次对话应只预热一次，实际 ${warmReqs.length}`);
      const wb = warmReqs[0].body;
      assert.equal(wb.max_tokens, 1, '预热只生成 1 token');
      assert.equal(wb.temperature, 0, '预热 temperature=0');
      assert.equal(wb.top_k, 1, '预热 top_k=1');
      assert.equal(wb.cache_prompt, true, '预热 cache_prompt=true 复用系统提示 KV 前缀');
      const wmsgs = wb.messages || [];
      const wLast = wmsgs[wmsgs.length - 1];
      assert(wLast && wLast.role === 'user' && wLast.content.length > 200, `预热应使用长文本 prefill，长度 ${wLast && wLast.content && wLast.content.length}`);
      assert(wmsgs.some((x) => x.role === 'system' && x.content && x.content.length > 0), '预热应携带与真实请求一致的 system prompt 以命中前缀缓存');
      const chatReqs = h.mockState.requests.slice(beforeChat);
      assert.equal(chatReqs.length, 1, `本轮对话应只发 1 次聊天请求（不含预热），实际 ${chatReqs.length}`);
      assert.equal(chatReqs[0].body.messages.at(-1).content, '你好，请简短回答', '预热请求不能混入对话消息');
      const m = await h.cdp.eval(lastAssistantExpr());
      assert(m.text.includes('Mock v3.6 回答'), `应正常回答: ${m.text}`);
      assert(m.perf.includes('预热') && m.perf.includes('首字'), `性能元信息应含预热耗时与首字: ${m.perf}`);
      assert(!m.error, `不应报错: ${m.error}`);
      // 第二轮同一模型不再预热
      const warmBefore2 = h.mockState.completionRequests.length;
      await h.setInput('#input', '再回答一次');
      await sendAndWait(h);
      assert.equal(h.mockState.completionRequests.length, warmBefore2, '同一模型第二轮不应重复预热');
      await h.cdp.shot(path.join(SHOTS, '06-perf-meta.png'));
      return `预热 1 次（${wLast.content.length} 字长 prefill，max_tokens=1，带系统提示前缀）；第二轮不重复；perf=${m.perf}`;
    });

    await h.check('P3 未加载模型首轮：显式加载阶段可见 + 加载后预热 + 完成回复', async () => {
      await pickModel(h, 'SlowModel');
      await pressEsc(h);
      await h.click('#btnNewChat');
      await sleep(220);
      await h.setInput('#input', '测试慢模型加载');
      const beforeLoad = h.mockState.loadRequests.length;
      const beforeWarm = h.mockState.completionRequests.length;
      const beforeChat = h.mockState.requests.length;
      await h.click('#btnSend');
      const title = await h.cdp.waitFor(`(() => { const t = document.querySelector('.msg-assistant .stream-wait-hint'); return t && t.textContent.includes('正在加载模型') ? t.textContent : ''; })()`, { timeout: 4000, interval: 60, label: '加载阶段可见' });
      const detail = await h.cdp.eval(`document.querySelector('.msg-assistant .stream-load-hint')?.textContent || ''`);
      assert(title.includes('正在加载模型'), `应显示加载标题: ${title}`);
      assert(/已等待 \d+s/.test(detail) && detail.includes('45–150 秒'), `加载提示应含已等待秒数与耗时估计: ${detail}`);
      await h.cdp.shot(path.join(SHOTS, '05-loading-stage.png'));
      await h.cdp.waitFor(`window.__reqBodies.length > ${beforeChat} && !document.querySelector('.msg-assistant.is-streaming')`, { timeout: 12000, label: '加载+预热+回复完成' });
      await sleep(250);
      assert.equal(h.mockState.loadRequests.length, beforeLoad + 1, '应对未加载模型调用一次 /models/load');
      assert.equal(h.mockState.loadRequests.at(-1).id, 'SlowModel', '加载请求模型应为 SlowModel');
      assert.equal(h.mockState.completionRequests.length, beforeWarm + 1, '加载完成后应预热一次');
      const m = await h.cdp.eval(lastAssistantExpr());
      assert(m.text.includes('Mock v3.6 回答'), `应正常回答: ${m.text}`);
      assert(m.perf.includes('加载') && m.perf.includes('预热'), `性能元信息应展示加载与预热耗时: ${m.perf}`);
      assert(!m.wait && !m.error, `结束后等待元素应移除且无错误: ${JSON.stringify(m)}`);
      return `加载提示→预热→回复；perf=${m.perf}`;
    });

    await h.check('P4 加载等待中点击停止：立即停止等待、不发送对话请求、显示已停止', async () => {
      await pickModel(h, 'StopModel');
      await pressEsc(h);
      await h.click('#btnNewChat');
      await sleep(220);
      await h.setInput('#input', '这次会在加载中停止');
      const beforeChat = h.mockState.requests.length;
      await h.click('#btnSend');
      await h.cdp.waitFor(`(() => { const t = document.querySelector('.msg-assistant .stream-wait-hint'); return t && t.textContent.includes('正在加载模型'); })()`, { timeout: 4000, interval: 60, label: 'StopModel 加载阶段出现' });
      await h.click('#btnSend'); // 生成中发送按钮变为停止
      await h.cdp.waitFor(`!document.querySelector('.msg-assistant.is-streaming')`, { timeout: 3000, label: '停止后收尾' });
      await sleep(250);
      const m = await h.cdp.eval(lastAssistantExpr());
      assert(m.stopped, `应显示已停止生成: ${JSON.stringify(m)}`);
      assert.equal(h.mockState.requests.length, beforeChat, '加载阶段停止后不应发送对话请求');
      assert(!m.error, `用户停止不应显示错误: ${m.error}`);
      return '加载等待可被停止按钮中断，未发送对话请求';
    });

    await h.check('P5 无页面异常与未捕获错误', async () => {
      assert.equal(h.cdp.exceptions.length, 0, `页面异常: ${h.cdp.exceptions.join(' | ')}`);
      assert.equal(h.cdp.consoleErrors.length, 0, `控制台错误: ${h.cdp.consoleErrors.join(' | ')}`);
    });

    const passed = h.results.filter((r) => r.status === 'passed').length;
    const failed = h.results.filter((r) => r.status === 'failed').length;
    fs.writeFileSync(path.join(QAROOT, 'results.json'), JSON.stringify({ at: new Date().toISOString(), passed, failed, results: h.results }, null, 2));
    console.log(`\nv3.6 E2E: ${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
  } finally {
    if (server) { try { server.close(); } catch {} }
    await h.cleanup();
  }
}

run().catch((e) => { console.error('v3.6 E2E 运行失败:', e); process.exitCode = 1; });