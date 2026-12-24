'use strict';
/**
 * 【已归档 · 仅作历史参考】v3.2 T1-5 隔离 Mock E2E
 * v3.3 起思考开关迁入「模型·思考」合并弹层、技能入口迁到输入框下方，
 * 本脚本断言的旧 `.composer-foot` 单行/两行底栏契约已被取代，不再作为当前回归套件执行。
 * 现行覆盖请见 `test-e2e-v33-chat.js`（dock / 合并弹层 / 窄屏）与 `test-e2e-v34-agents.js`（技能菜单 / 键盘 / 窄屏）。
 *
 * 原 v3.2 说明：
 * 覆盖：
 * - 1920×1080 / 1440×900 / 1280×720 底栏单行布局：左侧提示语 · 思考分段开关 · 上下文用量条，顺序正确、不重叠、不截断、无横向溢出
 * - <1100px（1024×768）底栏折两行：第一行提示语 + 思考开关，第二行上下文条铺满；文字完整
 * - 上下文 95% 危险提示、思考 maxTokens 提示不截断、不挤压主行，hover / focus-visible 态有效
 * - 键盘 Tab 可达思考开关并用 Space / Enter 切换档位；Tab 可达上下文条并显示青瓷焦点环
 * - 消息元信息（长模型名 / 性能文案 / reasoning-stats）在窄屏完整换行，不挤压正文、无横向滚动
 * - 运行期 0 未捕获异常 / 0 意外 console.error
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const REPO = path.resolve(ROOT, '..');
const OUT = path.join(REPO, 'qa-results', 'v3.2', 't1-5');
const SHOTS = path.join(OUT, 'shots');
const ELECTRON_BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const TASKKILL_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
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
  const kvs = [kvString('general.architecture', arch), kvString('general.name', name), kvString('tokenizer.chat_template', template)];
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

function startMockServer(port) {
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
        data: [{ id: 'Qwen4', object: 'model', owned_by: 'mock', status: { value: 'loaded', args: [] }, meta: { n_ctx: 16384, n_ctx_train: 1048576 } }]
      }));
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/props' || u.pathname === '/v1/props')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ role: 'model', default_generation_settings: { n_ctx: 16384 }, total_slots: 1 }));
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
        if (!/Failed to load resource|ERR_CONNECTION_REFUSED|net::ERR_|status of 400|status of 404|status of 500/i.test(txt)) this.consoleErrors.push(txt);
      }
    });
  }
  send(method, params = {}, timeoutMs = 25000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      if (this.closed || this.ws.readyState !== 1) { reject(new Error(`CDP 连接不可用 (readyState=${this.ws.readyState})`)); return; }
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
  async waitFor(expression, { timeout = 15000, interval = 100, label = '' } = {}) {
    const start = Date.now();
    let lastErr = null;
    while (Date.now() - start < timeout) {
      try { const v = await this.eval(expression); if (v) return v; }
      catch (e) { if (/CDP WebSocket 已断开|CDP 连接不可用/.test(e.message || '')) throw e; lastErr = e; }
      await sleep(interval);
    }
    throw new Error(`等待超时 (${timeout}ms): ${label || expression}${lastErr ? ` | lastErr=${lastErr.message}` : ''}`);
  }
  async shot(filePath) {
    await sleep(260);
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(r.data, 'base64'));
    return filePath;
  }
  close() { try { this.ws.close(); } catch {} }
}

const ASSISTANT_1 = {
  role: 'assistant',
  content: '### 底栏布局检查\n\n底栏与消息元信息已经按统一网格重排：左侧是本地推理提示，右侧是思考强度分段开关和上下文用量条。\n\n- 宽屏保持单行、不重叠、不截断\n- 窄窗口折成两行，上下文进度条铺满整行\n- 长模型名、性能文案和思考统计在窄屏完整换行，不挤压正文宽度',
  reasoning: '先确认底栏包含提示语、思考分段开关、上下文用量条三部分，再检查各宽度断点与消息元信息换行；最后确认键盘焦点与危险提示不被截断。',
  agentId: 'general',
  thinkingLevel: 'medium',
  thinkingEffort: 'xhigh',
  thinkingDegraded: false,
  reasoningTokens: 1250,
  contentTokens: 860,
  reasoningTps: 18.4,
  contentTps: 21.6,
  ttftMs: 2600,
  thinkingFirstMs: 1100,
  totalMs: 5700,
  reasoningDone: true,
  reasoningInterrupted: false,
  reasoningApprox: false,
  contentApprox: false
};
const ASSISTANT_2 = {
  role: 'assistant',
  content: '上下文接近上限时会完整显示危险提示，三个处理动作（新开对话 / 降低输出上限 / 关闭思考）不会被省略号截断。',
  agentId: 'general',
  thinkingLevel: 'high',
  thinkingEffort: 'high',
  thinkingDegraded: true,
  thinkingDegradedReason: '当前模型模板不接受 xhigh 思考字段，已退回 high 档（mock 降级原因）',
  contentTokens: 120,
  contentTps: 22.1,
  ttftMs: 1800,
  totalMs: 3200
};

function seedPayload(targetUsed) {
  const now = Date.now();
  const longModel = 'Qwen4-9B-Instruct-2507-GGUF-Q4_K_M-imatrix-long-model-name-for-meta-wrap-check-00001-of-00002.gguf';
  const messages = [
    { role: 'user', content: '请检查底栏在 1280、1440、1920 和窄窗口下的排版，并确认长元信息不会挤压正文。', ts: now - 50000 },
    { ...ASSISTANT_1, model: longModel, ts: now - 40000 },
    { role: 'user', content: '再确认上下文达到 95% 时的危险提示是否完整可读。', ts: now - 30000 },
    { ...ASSISTANT_2, model: longModel, ts: now - 20000 }
  ];
  return {
    longModel,
    conv: {
      id: 'c_t15_layout',
      title: 'T1-5 底栏布局自检',
      createdAt: now - 60000,
      updatedAt: now,
      modelId: 'Qwen4',
      agentId: 'general',
      ctxBaseline: {
        promptTokens: targetUsed - 400,
        completionTokens: 400,
        reasoningTokens: 0,
        modelId: 'Qwen4',
        messageCount: messages.length,
        source: 'usage',
        at: now
      },
      messages
    }
  };
}

class Harness {
  constructor() {
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-t15-e2e-'));
    this.userData = path.join(this.base, 'userData');
    this.modelsDir = path.join(this.base, 'models');
    fs.mkdirSync(this.userData, { recursive: true });
    fs.mkdirSync(this.modelsDir, { recursive: true });
    writeFakeGguf(path.join(this.modelsDir, 'Qwen4.gguf'), { name: 'Qwen4', arch: 'qwen4', template: QWEN4_TEMPLATE });
    this.cdp = null;
    this.proc = null;
    this.results = [];
    this.llamaPort = 0;
    this.longModel = '';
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
      try { await this.cdp.shot(path.join(SHOTS, `FAIL-${this.results.length}.png`)); } catch {}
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
      maxTokens: 2048,
      ctxSize: 8192,
      parallelSlots: 1,
      flashAttn: 'on',
      kvCacheType: 'f16',
      threads: -1,
      // 正常态用 low：避免模板默认 high 在 auto 下被输出上限警告打破“正常单行”基线；键盘用例再切到 high 展示思考警告
      thinkingLevel: 'low',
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
    await this.setViewport(1440, 900);
    await this.cdp.waitFor('!!window.launcher && !!document.getElementById("ctxMeter")', { timeout: 20000, label: '启动台首屏就绪' });
    await sleep(550);
    await this.cdp.eval(`(() => { const b = document.getElementById('btnUpdateLater'); if (b) b.click(); return true; })()`);
    await this.installHelpers();
  }
  async installHelpers() {
    await this.cdp.eval(`(() => {
      window.__t15 = {
        rect(el) {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { left: +r.left.toFixed(1), top: +r.top.toFixed(1), right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1), width: +r.width.toFixed(1), height: +r.height.toFixed(1) };
        },
        visible(el) {
          if (!el || el.hidden) return false;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden') return false;
          return el.getClientRects().length > 0;
        },
        rows(items) {
          const sorted = items.filter((x) => x.rect).slice().sort((a, b) => a.rect.top - b.rect.top);
          const out = [];
          for (const it of sorted) {
            const cy = (it.rect.top + it.rect.bottom) / 2;
            let row = out.find((r) => Math.abs(r.cy - cy) <= 10 || (Math.min(r.bottom, it.rect.bottom) - Math.max(r.top, it.rect.top)) > Math.min(r.height, it.rect.height) * 0.5);
            if (!row) { row = { cy, top: it.rect.top, bottom: it.rect.bottom, height: it.rect.height, names: [] }; out.push(row); }
            row.names.push(it.name);
          }
          out.sort((a, b) => a.top - b.top);
          return out.map((r) => r.names);
        },
        measureFoot() {
          const cs = (el) => getComputedStyle(el);
          const foot = document.querySelector('.composer-foot');
          const tools = document.querySelector('.composer-foot-tools');
          const hint = document.getElementById('composerHint');
          const sw = document.getElementById('thinkingSwitch');
          const ctx = document.getElementById('ctxMeter');
          const ctxText = document.getElementById('ctxText');
          const ctxBar = document.querySelector('.ctx-meter-bar');
          const tw = document.getElementById('thinkingWarn');
          const cw = document.getElementById('ctxWarn');
          const gen = document.getElementById('genParams');
          const R = (el) => window.__t15.rect(el);
          const V = (el) => window.__t15.visible(el);
          const items = [];
          if (V(hint)) items.push({ name: 'hint', rect: R(hint) });
          if (V(sw)) items.push({ name: 'thinking', rect: R(sw) });
          if (V(ctx)) items.push({ name: 'ctx', rect: R(ctx) });
          if (V(tw)) items.push({ name: 'thinkingWarn', rect: R(tw) });
          if (V(cw)) items.push({ name: 'ctxWarn', rect: R(cw) });
          const fs = cs(foot);
          return {
            viewport: { w: innerWidth, h: innerHeight },
            doc: { scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, bodyScrollWidth: document.body.scrollWidth },
            foot: { rect: R(foot), clientWidth: foot.clientWidth, scrollWidth: foot.scrollWidth, display: fs.display, flexWrap: fs.flexWrap },
            toolsDisplay: tools ? cs(tools).display : '',
            hint: { visible: V(hint), rect: R(hint), text: hint ? hint.textContent : '', clientWidth: hint ? hint.clientWidth : 0, scrollWidth: hint ? hint.scrollWidth : 0, whiteSpace: hint ? cs(hint).whiteSpace : '', order: hint ? cs(hint).order : '' },
            thinking: {
              visible: V(sw), rect: R(sw), order: cs(sw).order,
              activeLevel: (sw.querySelector('.thinking-opt.is-active') || {}).dataset ? sw.querySelector('.thinking-opt.is-active').dataset.level : '',
              activeText: (sw.querySelector('.thinking-opt.is-active') || {}).textContent || '',
              options: [...sw.querySelectorAll('.thinking-opt')].map((b) => ({ level: b.dataset.level, text: b.textContent, disabled: b.disabled, pressed: b.getAttribute('aria-pressed'), rect: R(b) }))
            },
            ctx: {
              visible: V(ctx), rect: R(ctx), order: cs(ctx).order, text: ctxText.textContent,
              textClientWidth: ctxText.clientWidth, textScrollWidth: ctxText.scrollWidth,
              whiteSpace: cs(ctxText).whiteSpace, bar: R(ctxBar), barWidth: ctxBar.clientWidth, ctxClientWidth: ctx.clientWidth, ctxScrollWidth: ctx.scrollWidth
            },
            thinkingWarn: { visible: V(tw), rect: R(tw), text: tw ? tw.textContent : '', title: tw ? tw.title : '', whiteSpace: tw ? cs(tw).whiteSpace : '', clientWidth: tw ? tw.clientWidth : 0, scrollWidth: tw ? tw.scrollWidth : 0 },
            ctxWarn: { visible: V(cw), rect: R(cw), text: cw ? cw.textContent : '', title: cw ? cw.title : '', whiteSpace: cw ? cs(cw).whiteSpace : '', clientWidth: cw ? cw.clientWidth : 0, scrollWidth: cw ? cw.scrollWidth : 0 },
            gen: { visible: V(gen), rect: R(gen), text: gen ? gen.textContent : '', position: gen ? cs(gen).position : '', overflow: gen ? cs(gen).overflow : '', clip: gen ? cs(gen).clip : '', clipPath: gen ? cs(gen).clipPath : '' },
            rows: window.__t15.rows(items),
            items
          };
        },
        measureMsgs() {
          const cs = (el) => getComputedStyle(el);
          const stream = document.querySelector('.msg-stream');
          const assistants = [...document.querySelectorAll('.msg-assistant')];
          const first = assistants[0];
          const meta = first.querySelector('.msg-meta');
          const model = meta.querySelector('.m-model');
          const perf = meta.querySelector('.msg-perf');
          const think = meta.querySelector('.msg-think');
          const reasoning = first.querySelector('.reasoning');
          const stats = reasoning.querySelector('.reasoning-stats');
          const main = first.querySelector('.msg-main');
          const content = first.querySelector('.msg-content');
          const R = (el) => window.__t15.rect(el);
          const info = (el) => el ? { rect: R(el), text: el.textContent, clientWidth: el.clientWidth, scrollWidth: el.scrollWidth, whiteSpace: cs(el).whiteSpace, overflowWrap: cs(el).overflowWrap, textOverflow: cs(el).textOverflow, overflowX: cs(el).overflowX, display: cs(el).display, height: el.getBoundingClientRect().height, title: el.title || '' } : null;
          return {
            stream: { rect: R(stream), clientWidth: stream.clientWidth, scrollWidth: stream.scrollWidth, text: stream.textContent.slice(0, 80) },
            assistants: assistants.length,
            meta: { rect: R(meta), clientWidth: meta.clientWidth, scrollWidth: meta.scrollWidth, display: cs(meta).display, flexWrap: cs(meta).flexWrap, align: cs(meta).alignItems },
            model: info(model),
            perf: info(perf),
            think: info(think),
            reasoning: reasoning ? { open: reasoning.open, rect: R(reasoning) } : null,
            stats: info(stats),
            main: { rect: R(main), clientWidth: main.clientWidth, scrollWidth: main.scrollWidth },
            content: { rect: R(content), clientWidth: content.clientWidth, scrollWidth: content.scrollWidth },
            degradedPill: assistants[1] ? (assistants[1].querySelector('.msg-think') || {}).textContent || '' : ''
          };
        }
      };
      return true;
    })()`);
  }
  async setViewport(width, height) {
    await this.cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await sleep(280);
  }
  async click(sel) {
    const r = await this.cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return 'MISSING'; el.click(); return 'OK'; })()`);
    assert(r === 'OK', `点击失败，找不到元素 ${sel}`);
  }
  async selectModel(id) {
    await this.cdp.eval(`(() => { document.body.click(); const b = document.getElementById('btnModelPicker'); if (b) b.click(); return true; })()`);
    await this.cdp.waitFor(`!document.getElementById('modelMenu').hidden && !!document.querySelector('.m-item[data-model=${JSON.stringify(id)}]')`, { timeout: 6000, label: `模型菜单出现 ${id}` });
    await this.click(`.m-item[data-model=${JSON.stringify(id)}]`);
    await sleep(350);
  }
  async seed(targetUsed) {
    const payload = seedPayload(targetUsed);
    this.longModel = payload.longModel;
    await this.cdp.eval(`(() => {
      const storeKey = 'llamaLauncher.conversations.v2';
      localStorage.setItem(storeKey, JSON.stringify(${JSON.stringify([payload.conv])}));
      return true;
    })()`);
    await this.reloadAndPick('T1-5 底栏布局自检');
  }
  async reloadAndPick(title) {
    await this.cdp.send('Page.reload');
    await this.cdp.waitFor('!!window.launcher && !!document.getElementById("ctxMeter")', { timeout: 20000, label: '刷新后首屏就绪' });
    await sleep(650);
    await this.cdp.eval(`(() => { const b = document.getElementById('btnUpdateLater'); if (b) b.click(); return true; })()`);
    await this.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '接管 Mock 服务 running' });
    await sleep(350);
    await this.installHelpers();
    await this.pickConv(title);
  }
  async pickConv(title) {
    const ok = await this.cdp.eval(`(() => {
      const items = [...document.querySelectorAll('.conv-item')];
      const el = items.find((x) => x.textContent.includes(${JSON.stringify(title)}));
      if (!el) return false;
      el.click();
      return true;
    })()`);
    assert(ok, `找不到会话：${title}`);
    await sleep(500);
  }
  async waitFootStable() {
    await this.cdp.waitFor(`(() => { const c = document.getElementById('ctxMeter'); return c && c.dataset.baseline === '1' && document.querySelectorAll('.msg-assistant').length >= 2; })()`, { timeout: 6000, label: '底栏与会话已渲染' });
    await sleep(220);
  }
  async key(key, code, vk) {
    if (key === 'Enter') {
      await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' });
      await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    } else if (key === ' ') {
      await this.cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
      await this.cdp.send('Input.dispatchKeyEvent', { type: 'char', text: ' ', unmodifiedText: ' ', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
      await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    } else {
      await this.cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
      await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    }
    await sleep(160);
  }
  async focused() {
    return this.cdp.eval(`(() => { const a = document.activeElement; if (!a) return null; const cs = getComputedStyle(a); return { tag: a.tagName, id: a.id || '', cls: a.className || '', level: a.dataset ? a.dataset.level || '' : '', text: (a.textContent || '').trim().slice(0, 30), outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, outlineColor: cs.outlineColor }; })()`);
  }
  async closeWindow() {
    if (this.cdp) {
      try { await this.cdp.eval('window.launcher.win.close(), true'); } catch {}
      this.cdp.close();
      this.cdp = null;
    }
    if (this.proc && this.proc.exitCode === null) {
      await sleep(1000);
      try { execFileSync(TASKKILL_EXE, ['/pid', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      await sleep(400);
    }
  }
  async cleanup() {
    await this.closeWindow();
    try { fs.rmSync(this.base, { recursive: true, force: true }); } catch {}
  }
}

function assertNoDocOverflow(m, label) {
  assert(m.doc.scrollWidth <= m.doc.clientWidth, `${label}: 页面横向溢出 scrollWidth=${m.doc.scrollWidth} > clientWidth=${m.doc.clientWidth}`);
  assert(m.foot.scrollWidth <= m.foot.clientWidth + 1, `${label}: 底栏横向溢出 ${m.foot.scrollWidth} > ${m.foot.clientWidth}`);
  assert(m.ctx.ctxScrollWidth <= m.ctx.ctxClientWidth + 1, `${label}: 上下文条横向溢出 ${m.ctx.ctxScrollWidth} > ${m.ctx.ctxClientWidth}`);
}

function assertSingleRow(m, label) {
  assertNoDocOverflow(m, label);
  assert.equal(m.rows.length, 1, `${label}: 期望单行，实际 rows=${JSON.stringify(m.rows)}`);
  assert(m.rows[0].includes('hint') && m.rows[0].includes('thinking') && m.rows[0].includes('ctx'), `${label}: 单行缺少提示语/思考/上下文: ${JSON.stringify(m.rows)}`);
  assert(m.hint.visible, `${label}: 提示语应可见`);
  assert(m.hint.scrollWidth <= m.hint.clientWidth + 1, `${label}: 提示语被截断 ${m.hint.scrollWidth}>${m.hint.clientWidth}`);
  assert(m.hint.rect.right <= m.thinking.rect.left + 1, `${label}: 提示语与思考开关重叠 hint.right=${m.hint.rect.right} thinking.left=${m.thinking.rect.left}`);
  assert(m.thinking.rect.right <= m.ctx.rect.left + 1, `${label}: 思考开关与上下文条重叠 thinking.right=${m.thinking.rect.right} ctx.left=${m.ctx.rect.left}`);
  assert(m.ctx.rect.right <= m.foot.rect.right + 1, `${label}: 上下文条超出底栏右侧 ${m.ctx.rect.right} > ${m.foot.rect.right}`);
  assert(m.ctx.visible && /上下文 ≈ .* \/ 16K/.test(m.ctx.text), `${label}: 上下文文案异常 "${m.ctx.text}"`);
  assert(!m.ctxWarn.visible && !m.thinkingWarn.visible, `${label}: 正常态不应出现预警行`);
  assert(m.ctx.textScrollWidth <= m.ctx.textClientWidth + 1, `${label}: 上下文文案被截断`);
}

async function run() {
  fs.mkdirSync(SHOTS, { recursive: true });
  // 先清理旧失败截图，保留本轮高清截图
  try { for (const f of fs.readdirSync(SHOTS)) if (/^FAIL-/.test(f)) fs.unlinkSync(path.join(SHOTS, f)); } catch {}
  const h = new Harness();
  let server = null;
  let metrics = {};
  try {
    await h.launch();
    server = await startMockServer(h.llamaPort);
    await h.cdp.eval('window.launcher.start()');
    await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '接管 Mock 服务 running' });
    await sleep(450);
    await h.selectModel('Qwen4');
    await h.seed(6400);
    await h.waitFootStable();

    await h.check('1440×900 底栏单行：左侧提示语 → 思考开关 → 上下文用量条，无重叠/截断/横向溢出', async () => {
      await h.setViewport(1440, 900);
      const m = await h.cdp.eval('window.__t15.measureFoot()');
      assertSingleRow(m, '1440');
      assert(m.thinking.visible, '思考开关应可见');
      assert.equal(m.thinking.options.length, 5);
      assert(m.thinking.options.every((o) => o.rect.height >= 19 && o.rect.width >= 26), `思考选项点击区过小: ${JSON.stringify(m.thinking.options.map((o) => ({ l: o.level, w: o.rect.width, h: o.rect.height })))}`);
      assert(m.gen.rect.width <= 1 && m.gen.rect.height <= 1 && m.gen.overflow === 'hidden' && (m.gen.clip !== 'auto' || m.gen.clipPath !== 'none'), `genParams 应视觉隐藏（sr-only，DOM 保留更新契约）: ${JSON.stringify(m.gen)}`);
      assert(m.gen.text.length > 0, 'genParams DOM 文本应继续更新');
      assert.equal(m.hint.text, '本地推理 · 对话仅保存在本机');
      assert(m.ctx.bar.width >= 100, `上下文进度条宽度应 >=100，实际 ${m.ctx.bar.width}`);
      await h.cdp.shot(path.join(SHOTS, '02-1440x900-default.png'));
      metrics['1440_default'] = m;
      return `rows=${JSON.stringify(m.rows)} hint w=${m.hint.rect.width} thinking w=${m.thinking.rect.width} ctx w=${m.ctx.rect.width} text="${m.ctx.text}"`;
    });

    await h.check('1920×1080 底栏单行且文字完整（三档之一）', async () => {
      await h.setViewport(1920, 1080);
      const m = await h.cdp.eval('window.__t15.measureFoot()');
      assertSingleRow(m, '1920');
      await h.cdp.shot(path.join(SHOTS, '01-1920x1080-default.png'));
      metrics['1920_default'] = m;
      return `rows=${JSON.stringify(m.rows)} hint w=${m.hint.rect.width} ctx w=${m.ctx.rect.width}`;
    });

    await h.check('1280×720 底栏单行且文字完整（三档之一）', async () => {
      await h.setViewport(1280, 720);
      const m = await h.cdp.eval('window.__t15.measureFoot()');
      assertSingleRow(m, '1280');
      await h.cdp.shot(path.join(SHOTS, '03-1280x720-default.png'));
      metrics['1280_default'] = m;
      return `rows=${JSON.stringify(m.rows)} hint w=${m.hint.rect.width} ctx w=${m.ctx.rect.width}`;
    });

    await h.check('<1100px（1024×768）折成两行：第一行提示语+思考，第二行上下文条铺满，无截断无横向滚动', async () => {
      await h.setViewport(1024, 768);
      const m = await h.cdp.eval('window.__t15.measureFoot()');
      assertNoDocOverflow(m, '1024');
      assert.equal(m.rows.length, 2, `1024 应折成两行，实际 ${JSON.stringify(m.rows)}`);
      assert.deepEqual(m.rows[0].slice().sort(), ['hint', 'thinking'], `第一行应为提示语+思考: ${JSON.stringify(m.rows)}`);
      assert.deepEqual(m.rows[1], ['ctx'], `第二行应为上下文条: ${JSON.stringify(m.rows)}`);
      assert(m.hint.visible && m.hint.scrollWidth <= m.hint.clientWidth + 1, '1024 提示语应完整');
      assert(Math.abs(m.ctx.rect.width - (m.foot.rect.width - 20)) <= 3, `第二行上下文条应铺满底栏内容宽度: ctx=${m.ctx.rect.width}, footInner=${m.foot.rect.width - 20}`);
      assert(m.ctx.barWidth >= m.foot.rect.width - 26, `窄屏进度条应接近整行宽: ${m.ctx.barWidth}`);
      assert(m.ctx.textScrollWidth <= m.ctx.textClientWidth + 1, '1024 上下文文案不应被截断');
      assert.equal(m.ctx.whiteSpace, 'normal', '窄屏上下文文案应允许换行');
      assert(m.thinking.visible && m.thinking.rect.right <= m.foot.rect.right + 1, '1024 思考开关应位于底栏内');
      await h.cdp.shot(path.join(SHOTS, '04-1024x768-narrow-2rows.png'));
      metrics['1024_narrow'] = m;
      return `rows=${JSON.stringify(m.rows)} row1(hint ${m.hint.rect.width}+thinking ${m.thinking.rect.width}) row2(ctx ${m.ctx.rect.width}, bar ${m.ctx.barWidth})`;
    });

    await h.check('小屏（820×720，<1100）消息元信息：长模型名 / 性能文案完整换行，reasoning-stats 不省略，不挤压正文', async () => {
      await h.setViewport(820, 720);
      const mm = await h.cdp.eval('window.__t15.measureMsgs()');
      assert.equal(mm.assistants, 2, `应渲染 2 条助手消息，实际 ${mm.assistants}`);
      assert(mm.stream.scrollWidth <= mm.stream.clientWidth + 1, `消息列横向溢出 ${mm.stream.scrollWidth}>${mm.stream.clientWidth}`);
      assert(mm.meta.scrollWidth <= mm.meta.clientWidth + 1, `消息元信息横向溢出 ${mm.meta.scrollWidth}>${mm.meta.clientWidth}`);
      assert(mm.model.text === h.longModel, '长模型名应完整保留');
      assert(mm.model.title === h.longModel, '模型名 title 应完整保留，便于桌面省略时悬停查看');
      assert.equal(mm.model.whiteSpace, 'normal', '窄屏模型名应允许换行');
      assert(mm.model.scrollWidth <= mm.model.clientWidth + 1, `窄屏模型名被截断/溢出 ${mm.model.scrollWidth}>${mm.model.clientWidth}`);
      assert(mm.model.height >= 30, `长模型名应换行（高度 ${mm.model.height}）`);
      assert.equal(mm.perf.whiteSpace, 'normal', '窄屏性能文案应允许换行');
      assert(mm.perf.scrollWidth <= mm.perf.clientWidth + 1, `窄屏性能文案溢出 ${mm.perf.scrollWidth}>${mm.perf.clientWidth}`);
      assert(mm.perf.text.includes('思考 18.4 tok/s') && mm.perf.text.includes('用时 5.7s'), `性能文案缺失: ${mm.perf.text}`);
      assert(mm.perf.height >= 30, `长性能文案应换行（高度 ${mm.perf.height}）`);
      assert(mm.stats && mm.stats.text.includes('思考完成') && (mm.stats.text.includes('1,250') || mm.stats.text.includes('1.3K')), `reasoning-stats 文案缺失: ${mm.stats && mm.stats.text}`);
      assert.equal(mm.stats.whiteSpace, 'normal', '窄屏 reasoning-stats 应允许换行');
      assert.equal(mm.stats.textOverflow, 'clip', '窄屏 reasoning-stats 不应使用省略号');
      assert(mm.stats.scrollWidth <= Math.max(mm.stats.clientWidth, mm.stats.rect.width) + 2, `窄屏 reasoning-stats 被截断 ${mm.stats.scrollWidth} vs ${mm.stats.clientWidth}/${mm.stats.rect.width}`);
      assert(mm.stats.rect.right <= mm.meta.rect.right + 2, `reasoning-stats 超出元信息容器 ${mm.stats.rect.right}>${mm.meta.rect.right}`);
      assert(mm.main.scrollWidth <= mm.main.clientWidth + 1, `正文容器横向溢出 ${mm.main.scrollWidth}>${mm.main.clientWidth}`);
      assert(mm.content.rect.width >= mm.main.rect.width - 2, `正文宽度被元信息挤压: content=${mm.content.rect.width}, main=${mm.main.rect.width}`);
      assert(mm.content.rect.width >= 340, `窄屏正文宽度过小: ${mm.content.rect.width}`);
      assert(mm.degradedPill.includes('已降级'), `降级消息元信息标记缺失: ${mm.degradedPill}`);
      await h.cdp.shot(path.join(SHOTS, '07-820x720-long-meta.png'));
      metrics['820_msgs'] = mm;
      return `model h=${mm.model.height} perf h=${mm.perf.height} stats h=${mm.stats.height} content w=${mm.content.rect.width}/${mm.main.rect.width}`;
    });

    await h.check('键盘可达：Tab 聚焦思考选项并显示焦点环，Space 切到不思考、Enter 切到高并显示思考提示', async () => {
      await h.setViewport(1440, 900);
      await h.cdp.eval(`(() => { const i = document.getElementById('input'); if (i) i.focus(); return true; })()`);
      let reachedOff = false;
      let focusInfo = null;
      for (let i = 0; i < 18; i++) {
        await h.key('Tab', 'Tab', 9);
        const f = await h.focused();
        if (f && /thinking-opt/.test(f.cls) && f.level === 'off') { reachedOff = true; focusInfo = f; break; }
      }
      assert(reachedOff, 'Tab 未能聚焦到“不思考”思考选项');
      assert(focusInfo.outlineStyle !== 'none' && focusInfo.outlineWidth !== '0px', `思考选项缺少可见焦点环: ${JSON.stringify(focusInfo)}`);
      await h.key(' ', 'Space', 32);
      let active = await h.cdp.eval(`({ level: (document.querySelector('.thinking-opt.is-active') || {}).dataset?.level || '', pressed: (document.querySelector('.thinking-opt[data-level="off"]') || {}).getAttribute('aria-pressed'), convLevel: (() => { try { const l = JSON.parse(localStorage.getItem('llamaLauncher.conversations.v2') || '[]'); return (l.find((c) => c.id === 'c_t15_layout') || {}).thinkingLevel || ''; } catch { return ''; } })() })`);
      assert.equal(active.level, 'off', `Space 后应切到不思考，实际 ${active.level}`);
      assert.equal(active.pressed, 'true', '不思考 aria-pressed 应为 true');
      assert.equal(active.convLevel, 'off', `会话思考档位未写入 off: ${active.convLevel}`);

      let reachedHigh = false;
      for (let i = 0; i < 8; i++) {
        await h.key('Tab', 'Tab', 9);
        const f = await h.focused();
        if (f && /thinking-opt/.test(f.cls) && f.level === 'high') { reachedHigh = true; break; }
      }
      assert(reachedHigh, 'Tab 未能聚焦到“高”思考选项');
      await h.key('Enter', 'Enter', 13);
      await sleep(300);
      active = await h.cdp.eval(`({ level: (document.querySelector('.thinking-opt.is-active') || {}).dataset?.level || '', pressed: (document.querySelector('.thinking-opt[data-level="high"]') || {}).getAttribute('aria-pressed') })`);
      assert.equal(active.level, 'high', `Enter 后应切到高，实际 ${active.level}`);
      assert.equal(active.pressed, 'true', '高 aria-pressed 应为 true');
      const m = await h.cdp.eval('window.__t15.measureFoot()');
      assert(m.thinkingWarn.visible, '切到高档且 maxTokens=2048 应显示思考输出上限提示');
      assert.equal(m.rows.length, 2, `思考提示应单独占一行而不是挤入主行: ${JSON.stringify(m.rows)}`);
      assert(m.rows[0].includes('hint') && m.rows[0].includes('thinking') && m.rows[0].includes('ctx'), '主行应保持提示语/思考/上下文同排');
      assert(m.rows[1].includes('thinkingWarn'), `第二行应为思考提示: ${JSON.stringify(m.rows)}`);
      assert(m.thinkingWarn.text.includes('思考可能占满输出上限') && m.thinkingWarn.title.includes('maxTokens=2048 < 4096'), `思考提示文案/title 异常: ${m.thinkingWarn.text} / ${m.thinkingWarn.title}`);
      assert(m.thinkingWarn.scrollWidth <= m.thinkingWarn.clientWidth + 1, '思考提示文字被截断');
      assertNoDocOverflow(m, '1440 thinkingWarn');
      await h.cdp.shot(path.join(SHOTS, '06-1440x900-thinking-warn.png'));

      // 继续 Tab 应可聚焦上下文条并显示青瓷焦点环
      let reachedCtx = false;
      let ctxFocus = null;
      for (let i = 0; i < 8; i++) {
        await h.key('Tab', 'Tab', 9);
        const f = await h.focused();
        if (f && f.id === 'ctxMeter') { reachedCtx = true; ctxFocus = f; break; }
      }
      assert(reachedCtx, 'Tab 未能聚焦到上下文用量条');
      assert(ctxFocus.outlineStyle !== 'none' && ctxFocus.outlineWidth !== '0px', `上下文条缺少可见焦点环: ${JSON.stringify(ctxFocus)}`);
      metrics['keyboard'] = { focusInfo, ctxFocus, active, rows: m.rows };
      return `Tab 聚焦不思考(${focusInfo.outlineStyle}/${focusInfo.outlineWidth}) → Space=off；Tab 聚焦高 → Enter=high；提示行 ${JSON.stringify(m.rows)}；Tab 聚焦 ctxMeter(${ctxFocus.outlineStyle}/${ctxFocus.outlineWidth})`;
    });

    await h.check('hover 态：思考选项与上下文条悬停有可见反馈；恢复低档后布局复位为单行', async () => {
      await h.cdp.eval(`(() => { const b = document.querySelector('.thinking-opt[data-level="low"]'); if (b) b.click(); if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); return true; })()`);
      await sleep(300);
      await h.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 });
      await sleep(250);
      const noWarn = await h.cdp.eval('window.__t15.measureFoot()');
      assert.equal(noWarn.rows.length, 1, `恢复低档后底栏应回到单行: ${JSON.stringify(noWarn.rows)}`);
      assert(!noWarn.thinkingWarn.visible, '恢复低档后思考提示应消失');

      await h.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 });
      const lowRect = await h.cdp.eval(`(() => { const r = document.querySelector('.thinking-opt[data-level="low"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      const bgBefore = await h.cdp.eval(`getComputedStyle(document.querySelector('.thinking-opt[data-level="low"]')).backgroundColor`);
      await h.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: lowRect.x, y: lowRect.y });
      await sleep(220);
      const bgHover = await h.cdp.eval(`getComputedStyle(document.querySelector('.thinking-opt[data-level="low"]')).backgroundColor`);
      assert.notEqual(bgHover, bgBefore, `思考选项 hover 背景未变化: ${bgBefore}`);

      const ctxRect = await h.cdp.eval(`(() => { const r = document.getElementById('ctxMeter').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      await h.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 });
      await sleep(120);
      const ctxBefore = await h.cdp.eval(`getComputedStyle(document.getElementById('ctxMeter')).backgroundColor`);
      await h.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: ctxRect.x, y: ctxRect.y });
      await sleep(220);
      const ctxHover = await h.cdp.eval(`getComputedStyle(document.getElementById('ctxMeter')).backgroundColor`);
      assert.notEqual(ctxHover, ctxBefore, `上下文条 hover 背景未变化: ${ctxBefore}`);
      await h.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 });
      metrics['hover'] = { bgBefore, bgHover, ctxBefore, ctxHover };
      return `thinking ${bgBefore}→${bgHover}；ctx ${ctxBefore}→${ctxHover}`;
    });

    await h.check('上下文 95% 危险提示：完整显示在第二行、不截断不挤压主行（1440×900）', async () => {
      await h.setViewport(1440, 900);
      await h.seed(15600);
      await h.waitFootStable();
      const m = await h.cdp.eval('window.__t15.measureFoot()');
      assert(m.ctxWarn.visible, '95% 应显示危险提示');
      assert(m.ctx.text.includes('已用 95%'), `上下文文案应显示 95%: ${m.ctx.text}`);
      assert(m.ctxWarn.text === '上下文即将用尽：可新开对话 / 降低输出上限 / 关闭思考', `危险提示文案不符: ${m.ctxWarn.text}`);
      assert.equal(m.rows.length, 2, `危险提示应单独占第二行: ${JSON.stringify(m.rows)}`);
      assert(m.rows[0].includes('hint') && m.rows[0].includes('thinking') && m.rows[0].includes('ctx'), '危险态主行不应被打乱');
      assert(m.rows[1].includes('ctxWarn'), `第二行应为 ctxWarn: ${JSON.stringify(m.rows)}`);
      assert.equal(m.ctxWarn.whiteSpace, 'normal', '危险提示应允许换行');
      assert(m.ctxWarn.scrollWidth <= m.ctxWarn.clientWidth + 1, `危险提示被截断 ${m.ctxWarn.scrollWidth}>${m.ctxWarn.clientWidth}`);
      assert(m.hint.visible && m.hint.scrollWidth <= m.hint.clientWidth + 1, '危险态提示语不应被挤掉或截断');
      assertNoDocOverflow(m, '1440 danger');
      await h.cdp.shot(path.join(SHOTS, '05-1440x900-ctx-danger.png'));
      metrics['1440_danger'] = m;
      return `rows=${JSON.stringify(m.rows)} warn="${m.ctxWarn.text}" warn w=${m.ctxWarn.rect.width} h=${m.ctxWarn.rect.height} ctx="${m.ctx.text}"`;
    });

    await h.check('运行期无未捕获异常 / 无意外 console.error', async () => {
      assert.equal(h.cdp.exceptions.length, 0, `未捕获异常: ${h.cdp.exceptions.join(' | ')}`);
      assert.equal(h.cdp.consoleErrors.length, 0, `console.error: ${h.cdp.consoleErrors.join(' | ')}`);
      return 'exceptions=0, consoleErrors=0';
    });
  } catch (e) {
    console.error('\nFATAL:', e.stack || e);
    h.results.push({ name: 'FATAL', status: 'failed', detail: e.message || String(e) });
  } finally {
    try { await h.cleanup(); } catch {}
    try { if (server) await new Promise((r) => server.close(r)); } catch {}
  }

  const passed = h.results.filter((r) => r.status === 'passed').length;
  const failed = h.results.filter((r) => r.status === 'failed').length;
  const summary = {
    generatedAt: new Date().toISOString(),
    script: 'scripts/test-e2e-layout-v32.js',
    isolated: true,
    userDataTemp: 'removed on exit (llama-t15-e2e-*)',
    passed,
    failed,
    results: h.results,
    metrics
  };
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'e2e-result.json'), JSON.stringify(summary, null, 2));
  console.log(`\nT1-5 E2E: ${passed} passed / ${failed} failed`);
  console.log(`JSON: ${path.join(OUT, 'e2e-result.json')}`);
  if (failed === 0) {
    try { for (const f of fs.readdirSync(SHOTS)) if (/^FAIL-/.test(f)) fs.unlinkSync(path.join(SHOTS, f)); } catch {}
  }
  process.exit(failed ? 1 : 0);
}

run();