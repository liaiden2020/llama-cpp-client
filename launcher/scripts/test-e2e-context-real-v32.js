'use strict';
/**
 * v3.2 T1-3 真实 Qwen4 验收（隔离 19931 路由 + 临时 userData；不碰 9931 / 真实 settings.json）
 * 三组真机用例：
 *  1) 空会话纯草稿：UI 估算 vs 真实 usage.prompt_tokens，误差 ≤±15%；
 *  2) 长文本粘贴：UI 估算 vs 真实 usage.prompt_tokens，误差 ≤±15%；
 *  3) 10+ 轮长历史（localStorage 预置 12 轮真实消息，随后两轮真实请求）：有基线后 UI 用量 vs 下一轮真实 usage.prompt_tokens，误差 ≤±5%。
 * 另验证：stream_options.include_usage、conv.ctxBaseline 落盘、刷新/重开应用不丢、服务未启动时显示「上下文 —」。
 * 说明：长历史消息在 UI localStorage 预置（等价于已聊 12 轮的会话状态），后续基线由真实模型 usage 写入，不伪造 usage。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const REPO = path.resolve(ROOT, '..');
const QAROOT = path.resolve(REPO, 'qa-results', 'v3.2', 't1-3');
const SHOTS = path.join(QAROOT, 'real-shots');
const OUT_FILE = path.join(QAROOT, 'e2e-real-result.json');
const LOG_FILE = path.join(QAROOT, 'e2e-real-router.log');
const ELECTRON_BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const LLAMA_EXE = path.join(REPO, 'llama.exe');
const TASKKILL_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
const MODEL_DIR = 'D:\\AISHEN\\Model';
const PORT = 19931;
const MODEL_ID = 'Q4_K_M';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round1 = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 10) / 10 : NaN);
const pctStr = (v) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)}%` : 'n/a');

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

function buildLongDraft() {
  const paragraph = '资料：本地推理部署说明。模型文件放在 D 盘 Model 目录，使用 llama.cpp Vulkan 后端加载；启动参数包括 -c 16384、-np 1、-fa on，并开启 --no-reasoning-preserve。长对话里，KV cache 会保留历史 token 的键值状态，prompt_tokens 决定本轮输入总长度，output_tokens 与思考 token 会占用生成长度预算。建议每 10 轮检查一次上下文用量，必要时新开对话或压缩历史。';
  return (paragraph + '\n').repeat(5) + 'JSON 示例：{"ctx":16384,"slots":1,"flash_attn":"on","note":"context budget check"}\n以上是资料，请只回复「收到」两个字。';
}

function buildSeededMessages() {
  const msgs = [];
  const base = Date.now() - 3600 * 1000;
  for (let i = 1; i <= 12; i++) {
    const user = `第 ${i} 轮记录：我们在整理本地模型部署日志。接口路径 /v1/chat/completions，参数包括 temperature=${(0.1 * (i % 5)).toFixed(1)}、max_tokens=1024、stream=true；需要关注 prompt_tokens、completion_tokens 与 KV cache 命中情况。请用两句话总结第 ${i} 条要点。`;
    let assistant;
    if (i % 3 === 0) assistant = `第 ${i} 条要点：请求通过本地 router 转发到 Qwen4 模型，上下文槽位为 16384 tokens；记录 usage 与 timings 可核对缓存命中与生成速度。`;
    else if (i % 3 === 1) assistant = `第 ${i} 条要点：长历史会持续占用 prompt 预算，建议保留关键结论、压缩重复日志，并在接近上限前开启新会话。`;
    else assistant = `第 ${i} 条要点：部署脚本需要固定端口、模型目录和线程参数；日志中保留 request id 便于回查，同时避免把敏感路径写入外部服务。`;
    msgs.push({ role: 'user', content: user, ts: base + i * 2000 });
    msgs.push({ role: 'assistant', content: assistant, ts: base + i * 2000 + 1200, model: MODEL_ID, agentId: 'general' });
  }
  return msgs;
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
        if (!/Failed to load resource|ERR_CONNECTION_REFUSED|net::ERR_|status of 4\d\d|status of 5\d\d/i.test(txt)) this.consoleErrors.push(txt);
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
  async shot(filePath) {
    await sleep(220);
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(r.data, 'base64'));
    return filePath;
  }
  close() { try { this.ws.close(); } catch {} }
}

class RealHarness {
  constructor() {
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-t13-real-'));
    this.userData = path.join(this.base, 'userData');
    fs.mkdirSync(this.userData, { recursive: true });
    this.router = null;
    this.routerLog = '';
    this.cdp = null;
    this.proc = null;
    this.results = [];
    this.caseData = {};
    this.routerInfo = null;
  }
  async startRouter() {
    this.router = spawn(LLAMA_EXE, [
      'serve', '--host', '127.0.0.1', '--port', String(PORT), '--models-dir', MODEL_DIR,
      '-c', '16384', '-np', '1', '-fa', 'on', '--no-reasoning-preserve'
    ], { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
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
              cmd: `llama.exe serve --host 127.0.0.1 --port ${PORT} --models-dir ${MODEL_DIR} -c 16384 -np 1 -fa on --no-reasoning-preserve`,
              pid: this.router.pid,
              models: m.json
            };
            return this.routerInfo;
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
      maxTokens: 1024,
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
    await this.cdp.waitFor('!!window.launcher && !!document.getElementById("ctxMeter")', { timeout: 20000, label: '启动台首屏就绪' });
    await sleep(700);
    await this.cdp.eval(`(() => { const b = document.getElementById('btnUpdateLater'); if (b) b.click(); return true; })()`);
    await this.instrumentFetch();
  }
  async instrumentFetch() {
    await this.cdp.eval(`(() => {
      window.__reqBodies = [];
      window.__streamMeta = [];
      if (!window.__origFetchForCtxReal) {
        window.__origFetchForCtxReal = window.fetch.bind(window);
        window.fetch = async function(input, init) {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          const b = init && typeof init.body === 'string' ? init.body : null;
          let bodyObj = null;
          if (/\\/v1\\/chat\\/completions/.test(url) && b && !(init && init.headers && (init.headers['X-Launcher-Warmup'] === '1' || init.headers['x-launcher-warmup'] === '1'))) {
            try { bodyObj = JSON.parse(b); window.__reqBodies.push(bodyObj); } catch {}
          }
          const res = await window.__origFetchForCtxReal(input, init);
          if (bodyObj && res && res.ok && res.body) {
            const meta = { idx: window.__reqBodies.length, done: false, timings: null, usage: null, contentChunks: 0, reasoningChunks: 0 };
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
                      if (typeof ch.delta.content === 'string' && ch.delta.content.length) meta.contentChunks += 1;
                    }
                    if (j.timings) meta.timings = j.timings;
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
    if (this.cdp) {
      try { await this.cdp.eval('window.launcher.win.close(), true'); } catch {}
      this.cdp.close();
      this.cdp = null;
    }
    if (this.proc && this.proc.exitCode === null) {
      await sleep(900);
      try { execFileSync(TASKKILL_EXE, ['/pid', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      await sleep(500);
    }
  }
  async killRouter() {
    if (this.router && this.router.exitCode === null) {
      try { execFileSync(TASKKILL_EXE, ['/PID', String(this.router.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      for (let i = 0; i < 10; i++) {
        await sleep(300);
        try { await httpJson(PORT, 'GET', '/health', null, 500); } catch { break; }
      }
    }
  }
  async cleanup() {
    await this.closeWindow();
    await this.killRouter();
    fs.mkdirSync(QAROOT, { recursive: true });
    if (this.routerLog) fs.writeFileSync(LOG_FILE, this.routerLog);
    try { fs.rmSync(this.base, { recursive: true, force: true }); } catch {}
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
  async click(sel) {
    const r = await this.cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return 'MISSING'; el.click(); return 'OK'; })()`);
    assert(r === 'OK', `点击失败，找不到元素 ${sel}`);
  }
  async setInput(sel, value) {
    await this.cdp.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) throw new Error('missing input');
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
  }
  async meter() {
    return this.cdp.eval(`(() => {
      const m = document.getElementById('ctxMeter');
      if (!m) return null;
      return {
        text: document.getElementById('ctxText').textContent,
        title: m.title,
        used: m.dataset.used ? Number(m.dataset.used) : null,
        limit: m.dataset.limit ? Number(m.dataset.limit) : null,
        pct: m.dataset.pct ? Number(m.dataset.pct) : null,
        level: m.dataset.level || '',
        source: m.dataset.source || '',
        baseline: m.dataset.baseline || '',
        streaming: Number(m.dataset.streaming || 0),
        cls: m.className,
        warnHidden: document.getElementById('ctxWarn').hidden
      };
    })()`);
  }
  async latestConv() {
    return this.cdp.eval(`(() => {
      try {
        const list = JSON.parse(localStorage.getItem('llamaLauncher.conversations.v2') || '[]');
        return list.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0] || null;
      } catch { return null; }
    })()`);
  }
  async convById(id) {
    return this.cdp.eval(`(() => {
      try {
        const list = JSON.parse(localStorage.getItem('llamaLauncher.conversations.v2') || '[]');
        return list.find((c) => c && c.id === ${JSON.stringify(id)}) || null;
      } catch { return null; }
    })()`);
  }
  async waitServiceRunning() {
    await this.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 20000, label: '接管 19931 外部服务 running' });
    await sleep(500);
    // 确保选中 Q4_K_M 且上限已解析
    const hasQwen = await this.cdp.eval(`(() => {
      const b = document.getElementById('btnModelPicker');
      return !!(b && /Q4_K_M|Qwen/i.test(b.textContent || ''));
    })()`);
    if (!hasQwen) {
      await this.cdp.eval(`(() => { document.body.click(); const b = document.getElementById('btnModelPicker'); if (b) b.click(); return true; })()`);
      await this.cdp.waitFor(`!document.getElementById('modelMenu').hidden`, { timeout: 5000, label: '模型菜单' });
      const r = await this.cdp.eval(`(() => {
        const items = Array.from(document.querySelectorAll('#modelMenu [data-model], #modelMenu .m-item'));
        const hit = items.find((x) => /Q4_K_M/i.test(x.textContent || '') || /Q4_K_M/i.test(x.dataset.model || ''));
        if (hit) { hit.click(); return 'OK'; }
        return 'MISSING:' + items.map((x) => x.dataset.model || x.textContent).join('|');
      })()`);
      assert.equal(r, 'OK', `选择 Q4_K_M 失败: ${r}`);
      await sleep(350);
    }
    await this.cdp.waitFor(`(() => { const m = document.getElementById('ctxMeter'); return m && m.dataset.limit === '16384' && m.dataset.source === 'models'; })()`, { timeout: 8000, label: '上限 16384 已解析' });
  }
  async waitStreamDone(timeout = 240000) {
    await this.cdp.waitFor(`!document.querySelector('.msg-assistant.is-streaming') && !document.getElementById('btnSend').classList.contains('is-stop')`, { timeout, interval: 130, label: '生成结束' });
    await sleep(500);
    await this.cdp.waitFor(`(() => { const a = window.__streamMeta && window.__streamMeta[window.__streamMeta.length - 1]; return !!(a && a.done); })()`, { timeout: 8000, label: 'SSE 抓取完成' });
  }
  async uiErrorText() {
    return this.cdp.eval(`(() => { const e = Array.from(document.querySelectorAll('#messages .msg-error')).pop(); return e ? e.textContent.trim() : ''; })()`);
  }
  async runTurn({ text, timeout = 240000, onLive }) {
    await this.setInput('#input', text);
    await sleep(360);
    const before = await this.cdp.eval('window.__reqBodies.length');
    const beforeMeta = await this.cdp.eval('window.__streamMeta.length');
    const meterBeforeSend = await this.meter();
    await this.cdp.waitFor(`!document.getElementById('btnSend').disabled`, { timeout: 6000, label: '发送按钮可用' });
    const t0 = Date.now();
    await this.click('#btnSend');
    let live = null;
    if (onLive) {
      const start = Date.now();
      while (Date.now() - start < Math.min(timeout, 240000)) {
        const m = await this.meter();
        if (m.streaming > 0) { live = m; break; }
        if (Date.now() - t0 > 4000 && await this.cdp.eval(`!document.querySelector('.msg-assistant.is-streaming')`)) break;
        await sleep(80);
      }
    }
    await this.waitStreamDone(timeout);
    await this.cdp.waitFor(`window.__reqBodies.length > ${before} && window.__streamMeta.length > ${beforeMeta}`, { timeout: 5000, label: '请求抓取更新' });
    const err = await this.uiErrorText();
    assert(!err, `模型返回错误: ${err}`);
    const reqBody = await this.cdp.eval(`window.__reqBodies[window.__reqBodies.length - 1]`);
    const streamMeta = await this.cdp.eval(`window.__streamMeta[window.__streamMeta.length - 1]`);
    const conv = await this.latestConv();
    const lastMsg = (conv.messages || []).filter((m) => m.role === 'assistant').pop();
    const meterEnd = await this.meter();
    return { elapsedMs: Date.now() - t0, reqBody, streamMeta, conv, lastMsg, meterBeforeSend, meterEnd, live };
  }
  async pickConvByText(text) {
    await this.cdp.waitFor(`document.querySelectorAll('.conv-item').length > 0`, { timeout: 8000, label: '会话列表' });
    const r = await this.cdp.eval(`(() => {
      const items = Array.from(document.querySelectorAll('.conv-item'));
      const hit = items.find((x) => (x.textContent || '').includes(${JSON.stringify(text)}));
      if (!hit) return 'MISSING';
      hit.click();
      return 'OK';
    })()`);
    assert.equal(r, 'OK', `找不到会话「${text}」`);
    await sleep(450);
  }
}

async function run() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const h = new RealHarness();
  try {
    console.log('启动隔离 router 19931 ...');
    const routerInfo = await h.startRouter();
    console.log(`router 就绪 healthMs=${routerInfo.healthMs}，models=${(routerInfo.models.data || []).map((m) => m.id + ':' + (m.meta && m.meta.n_ctx)).join(', ')}`);
    await h.launch();
    await h.cdp.eval('window.launcher.start()');
    await h.waitServiceRunning();
    const initMeter = await h.meter();
    console.log(`服务接管完成，初始用量条：${initMeter.text}（${initMeter.source}/${initMeter.limit}）`);

    // ---------- 用例 1：空会话纯草稿估算 ≤±15% ----------
    const draft1 = '请用三句话说明：在 16K 上下文的本地推理里，为什么长对话需要关注上下文用量？请结合 KV cache、prompt tokens 与 output tokens 的关系回答，并给出两条能落地的建议。';
    let emptyCase = null;
    await h.check('真机用例 1｜空会话纯草稿估算 vs 真实 usage.prompt_tokens（≤±15%）', async () => {
      await h.click('#btnNewChat');
      await sleep(350);
      const beforeMeter = await h.meter();
      assert.equal(beforeMeter.baseline, '0');
      const turn = await h.runTurn({ text: draft1, timeout: 420000 });
      assert(turn.reqBody.stream_options && turn.reqBody.stream_options.include_usage === true, '请求必须带 stream_options.include_usage=true');
      assert(turn.reqBody.model === MODEL_ID || /Q4_K_M/i.test(turn.reqBody.model || ''), `模型不符: ${turn.reqBody.model}`);
      const usage = turn.streamMeta.usage || (turn.lastMsg && turn.lastMsg.usage);
      assert(usage && Number(usage.prompt_tokens) > 0, `SSE 未捕获 usage: ${JSON.stringify(turn.streamMeta)}`);
      const uiUsed = turn.meterBeforeSend.used;
      const err = (uiUsed - usage.prompt_tokens) / usage.prompt_tokens * 100;
      assert(Math.abs(err) <= 15, `空会话草稿估算误差 ${pctStr(err)} 超出 ±15%（ui=${uiUsed}, actual=${usage.prompt_tokens}）`);
      assert(turn.conv.ctxBaseline && turn.conv.ctxBaseline.promptTokens === usage.prompt_tokens, `usage 基线未写入: ${JSON.stringify(turn.conv.ctxBaseline)}`);
      assert.equal(turn.conv.ctxBaseline.source, 'usage');
      const expectedEndUsed = usage.prompt_tokens + usage.completion_tokens;
      assert.equal(turn.meterEnd.used, expectedEndUsed, `结束 used 应为 prompt+completion=${expectedEndUsed}，实际 ${turn.meterEnd.used}`);
      assert.equal(turn.meterEnd.baseline, '1');
      emptyCase = {
        draft: draft1,
        draftChars: { total: draft1.length, cjk: (draft1.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || []).length },
        uiUsedBeforeSend: uiUsed,
        uiTextBeforeSend: turn.meterBeforeSend.text,
        promptTokens: usage.prompt_tokens,
        completionTokens: usage.completion_tokens,
        totalTokens: usage.total_tokens,
        errorPct: round1(err * 10) / 10,
        usageRaw: usage,
        requestOptions: { model: turn.reqBody.model, stream_options: turn.reqBody.stream_options, timings_per_token: turn.reqBody.timings_per_token, max_tokens: turn.reqBody.max_tokens },
        elapsedMs: turn.elapsedMs,
        baseline: turn.conv.ctxBaseline,
        meterEnd: turn.meterEnd,
        liveSeen: !!turn.live
      };
      h.caseData.empty = emptyCase;
      await h.cdp.shot(path.join(SHOTS, '01-empty-draft-after.png'));
      return `ui=${uiUsed} vs usage.prompt_tokens=${usage.prompt_tokens}，误差 ${pctStr(err)}；结束 ${turn.meterEnd.text}（${turn.elapsedMs} ms）`;
    });

    await h.check('持久化：刷新页面后选回会话，ctxBaseline 数值不丢', async () => {
      assert(h.caseData.empty, '前置空会话用例未通过');
      await h.cdp.send('Page.reload');
      await h.cdp.waitFor('!!window.launcher && !!document.getElementById("ctxMeter")', { timeout: 15000, label: '刷新后首屏' });
      await sleep(800);
      await h.waitServiceRunning();
      await h.instrumentFetch();
      await h.pickConvByText('用三句话说明');
      await h.cdp.waitFor(`(() => { const m = document.getElementById('ctxMeter'); return m && m.dataset.baseline === '1' && m.dataset.used === ${JSON.stringify(String(emptyCase.totalTokens))}; })()`, { timeout: 6000, label: '刷新后基线保留' });
      const m = await h.meter();
      assert(m.title.includes('当前已应用基线'), 'tooltip 应标明已应用基线');
      h.caseData.empty.reloadMeter = m;
      await h.cdp.shot(path.join(SHOTS, '02-reload-persisted.png'));
      return `${m.text}，baseline=${m.baseline}（本地持久化，无需重新请求）`;
    });

    // ---------- 用例 2：长文本粘贴纯草稿估算 ≤±15% ----------
    const draftLong = buildLongDraft();
    await h.check('真机用例 2｜长文本粘贴纯草稿估算 vs 真实 usage.prompt_tokens（≤±15%）', async () => {
      await h.click('#btnNewChat');
      await sleep(350);
      const turn = await h.runTurn({ text: draftLong, timeout: 180000 });
      const usage = turn.streamMeta.usage || (turn.lastMsg && turn.lastMsg.usage);
      assert(usage && Number(usage.prompt_tokens) > 0, '未捕获 usage');
      const uiUsed = turn.meterBeforeSend.used;
      const err = (uiUsed - usage.prompt_tokens) / usage.prompt_tokens * 100;
      assert(Math.abs(err) <= 15, `长文本草稿估算误差 ${pctStr(err)} 超出 ±15%（ui=${uiUsed}, actual=${usage.prompt_tokens}）`);
      assert(turn.conv.ctxBaseline && turn.conv.ctxBaseline.promptTokens === usage.prompt_tokens);
      h.caseData.long = {
        draftChars: { total: draftLong.length, cjk: (draftLong.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || []).length },
        uiUsedBeforeSend: uiUsed,
        uiTextBeforeSend: turn.meterBeforeSend.text,
        promptTokens: usage.prompt_tokens,
        completionTokens: usage.completion_tokens,
        totalTokens: usage.total_tokens,
        errorPct: round1(err * 10) / 10,
        usageRaw: usage,
        elapsedMs: turn.elapsedMs,
        baseline: turn.conv.ctxBaseline,
        meterEnd: turn.meterEnd,
        liveSeen: !!turn.live
      };
      await h.cdp.shot(path.join(SHOTS, '03-long-draft-after.png'));
      return `字符 ${draftLong.length}；ui≈${uiUsed} vs usage.prompt_tokens=${usage.prompt_tokens}，误差 ${pctStr(err)}；结束 ${turn.meterEnd.text}（${turn.elapsedMs} ms）`;
    });

    // ---------- 用例 3：10+ 轮长历史（有基线后 ≤±5%） ----------
    await h.check('真机用例 3｜10+ 轮长历史：真实 usage 建基线后，下一轮 UI vs usage.prompt_tokens（≤±5%）', async () => {
      const seeded = buildSeededMessages();
      await h.cdp.eval(`(() => {
        const storeKey = 'llamaLauncher.conversations.v2';
        let list = [];
        try { list = JSON.parse(localStorage.getItem(storeKey) || '[]'); } catch {}
        if (!Array.isArray(list)) list = [];
        list = list.filter((c) => c && c.id !== 'c_t13_seeded_long');
        list.unshift({
          id: 'c_t13_seeded_long',
          title: 'T1-3 长历史（12 轮预置）',
          createdAt: Date.now() - 3600 * 1000,
          updatedAt: Date.now() - 1000,
          modelId: '${MODEL_ID}',
          agentId: 'general',
          messages: ${JSON.stringify(seeded)}
        });
        localStorage.setItem(storeKey, JSON.stringify(list));
        return true;
      })()`);
      await h.cdp.send('Page.reload');
      await h.cdp.waitFor('!!window.launcher && !!document.getElementById("ctxMeter")', { timeout: 15000, label: '刷新后首屏' });
      await sleep(800);
      await h.waitServiceRunning();
      await h.instrumentFetch();
      await h.pickConvByText('T1-3 长历史');
      await h.cdp.waitFor(`(() => { const m = document.getElementById('ctxMeter'); return m && m.dataset.limit === '16384' && m.dataset.baseline === '0' && m.dataset.used && Number(m.dataset.used) > 500; })()`, { timeout: 6000, label: '长历史估算态' });
      const preMeter = await h.meter();
      const preConv = await h.convById('c_t13_seeded_long');
      assert(preConv && preConv.messages.length === 24, `预置消息应为 24 条，实际 ${preConv ? preConv.messages.length : 'null'}`);

      // 第 13 轮：建立真实 usage 基线
      const turn1 = await h.runTurn({ text: '请只回复：收到', timeout: 180000 });
      const u1 = turn1.streamMeta.usage || (turn1.lastMsg && turn1.lastMsg.usage);
      assert(u1 && u1.prompt_tokens > 500, `第 13 轮 usage 异常: ${JSON.stringify(u1)}`);
      const b1 = turn1.conv.ctxBaseline;
      assert(b1 && b1.source === 'usage' && b1.promptTokens === u1.prompt_tokens && b1.completionTokens === u1.completion_tokens, `第 13 轮基线不符: ${JSON.stringify(b1)}`);
      assert.equal(turn1.meterEnd.used, u1.prompt_tokens + u1.completion_tokens, '第 13 轮结束 used 应为 prompt+completion');

      // 第 14 轮：输入草稿后读取 UI 用量，再发送对照真实 usage.prompt_tokens
      const draft2 = '请基于上一条记录再核对一次，并只回复：收到';
      const turn2 = await h.runTurn({ text: draft2, timeout: 180000, onLive: true });
      const u2 = turn2.streamMeta.usage || (turn2.lastMsg && turn2.lastMsg.usage);
      assert(u2 && u2.prompt_tokens > 500, `第 14 轮 usage 异常: ${JSON.stringify(u2)}`);
      const uiUsed = turn2.meterBeforeSend.used;
      const err = (uiUsed - u2.prompt_tokens) / u2.prompt_tokens * 100;
      assert(Math.abs(err) <= 5, `长历史有基线误差 ${pctStr(err)} 超出 ±5%（ui=${uiUsed}, actual=${u2.prompt_tokens}）`);
      const b2 = turn2.conv.ctxBaseline;
      assert(b2 && b2.source === 'usage' && b2.promptTokens === u2.prompt_tokens, '第 14 轮基线未更新');
      assert.equal(turn2.meterBeforeSend.baseline, '1');
      assert.equal(turn2.meterEnd.baseline, '1');
      assert.equal(turn2.meterEnd.used, u2.prompt_tokens + u2.completion_tokens);
      h.caseData.longHistory = {
        seededTurns: 12,
        seededMessages: 24,
        preBaselineEstimate: { uiUsed: preMeter.used, text: preMeter.text },
        turn13: { promptTokens: u1.prompt_tokens, completionTokens: u1.completion_tokens, usageRaw: u1, baseline: b1, meterEnd: turn1.meterEnd, elapsedMs: turn1.elapsedMs },
        turn14: {
          draft: draft2,
          uiUsedBeforeSend: uiUsed,
          uiTextBeforeSend: turn2.meterBeforeSend.text,
          promptTokens: u2.prompt_tokens,
          completionTokens: u2.completion_tokens,
          errorPct: round1(err * 10) / 10,
          usageRaw: u2,
          baseline: b2,
          meterEnd: turn2.meterEnd,
          liveSeen: !!turn2.live,
          elapsedMs: turn2.elapsedMs
        }
      };
      await h.cdp.shot(path.join(SHOTS, '04-long-history-baseline.png'));
      return `预置估算 ${preMeter.used} → 第13轮真实 prompt=${u1.prompt_tokens}；第14轮 ui=${uiUsed} vs usage.prompt_tokens=${u2.prompt_tokens}，误差 ${pctStr(err)}`;
    });

    // ---------- 用例 4：整应用重开（落盘）+ 服务未启动优雅降级 ----------
    await h.check('整应用重开：服务停止时显示「上下文 —」，启动接管后选回会话基线不丢', async () => {
      assert(h.caseData.longHistory && h.caseData.empty, '前置用例未通过');
      await h.closeWindow();
      await sleep(500);
      await h.launch();
      await sleep(500);
      const stopped = await h.meter();
      assert.equal(stopped.text, '上下文 —', `重开后服务未启动应显示 上下文 —，实际 ${stopped.text}`);
      assert(stopped.title.includes('模型服务未运行'), `tooltip 应说明服务未运行: ${stopped.title}`);
      await h.cdp.shot(path.join(SHOTS, '05-relaunch-stopped.png'));

      await h.cdp.eval('window.launcher.start()');
      await h.waitServiceRunning();
      await h.instrumentFetch();
      // 选回空会话/长历史会话，验证 disk 持久化基线
      await h.pickConvByText('T1-3 长历史');
      const expectUsed = h.caseData.longHistory.turn14.promptTokens + h.caseData.longHistory.turn14.completionTokens;
      await h.cdp.waitFor(`(() => { const m = document.getElementById('ctxMeter'); return m && m.dataset.baseline === '1' && m.dataset.used === ${JSON.stringify(String(expectUsed))}; })()`, { timeout: 6000, label: '重开后长历史基线保留' });
      const restoredLong = await h.meter();
      await h.pickConvByText('用三句话说明');
      const expectEmpty = h.caseData.empty.totalTokens;
      await h.cdp.waitFor(`(() => { const m = document.getElementById('ctxMeter'); return m && m.dataset.baseline === '1' && m.dataset.used === ${JSON.stringify(String(expectEmpty))}; })()`, { timeout: 6000, label: '重开后空会话基线保留' });
      const restoredEmpty = await h.meter();
      await h.cdp.shot(path.join(SHOTS, '06-relaunch-restored.png'));
      h.caseData.relaunch = { stoppedMeterText: stopped.text, stoppedTitleFirstLine: stopped.title.split('\n')[0], restoredLong: restoredLong.text, restoredEmpty: restoredEmpty.text };
      return `停止态「${stopped.text}」；接管后长历史 ${restoredLong.text}；空会话 ${restoredEmpty.text}`;
    });

    await h.check('真机运行期无未捕获异常 / 意外 console.error', async () => {
      const ex = (h.cdp && h.cdp.exceptions) || [];
      const errs = (h.cdp && h.cdp.consoleErrors) || [];
      assert.equal(ex.length, 0, `未捕获异常：${ex.join(' | ')}`);
      assert.equal(errs.length, 0, `意外 console.error：${errs.join(' | ')}`);
      return 'exceptions=0, unexpected consoleErrors=0';
    });
  } finally {
    const routerPid = h.router ? h.router.pid : null;
    await h.cleanup();
    let portClosed = false;
    try { await httpJson(PORT, 'GET', '/health', null, 800); } catch { portClosed = true; }
    fs.mkdirSync(QAROOT, { recursive: true });
    const passed = h.results.filter((x) => x.status === 'passed').length;
    const failed = h.results.length - passed;
    const out = {
      suite: 'v3.2 T1-3 real Qwen4 acceptance',
      at: new Date().toISOString(),
      env: { port: PORT, modelId: MODEL_ID, modelsDir: MODEL_DIR, routerCmd: h.routerInfo && h.routerInfo.cmd, routerPid, routerHealthMs: h.routerInfo && h.routerInfo.healthMs },
      passed, failed, results: h.results, cases: h.caseData, cleanup: { routerKilled: portClosed }
    };
    fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2));
    console.log(`\nv3.2 T1-3 real acceptance: ${passed} passed / ${failed} failed；19931 已清理=${portClosed}`);
    if (failed) process.exitCode = 1;
  }
}

run().catch((e) => { console.error(e); process.exitCode = 1; });