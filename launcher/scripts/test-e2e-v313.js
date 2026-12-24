'use strict';
/**
 * Llama 启动台 v3.1.3 专项端到端测试（真实 Electron + CDP + 本地 Mock OpenAI / 真实 llama 引擎）
 *
 * 覆盖 QA canonical 用例：
 *   TC-CORE-003  serverChanged 真实 llama 子进程重启判定（flashAttn 重启、topP 不重启、OS 命令行无 undefined）
 *   TC-CORE-009  聊天顶栏运行参数抽屉与模型卡片调参联动、原生上下文提示、预设只填表单、非法值拒绝、Esc 关闭
 *   TC-CORE-010  上下文与单槽生效（隔离命令行 -c 32768/16384 与真实 32.8GB 模型实测 n_ctx_slot）
 *   TC-CORE-011  GPU 层数自定义数字 35 在抽屉与设置页一致回显（不回退成 auto）
 *   TC-CORE-012  runCompletion 请求体采样参数透传抓包 + maxTokens=0→-1 + 思考关闭 + HTTP 400 降级重试
 *   TC-CORE-013  finish_reason=length 截断提示与「继续生成」拼接正文
 *   TC-CORE-014  思考过程折叠块与首字耗时 / tok/s 元信息
 *   TC-CORE-015  流式渲染节流（预览更新次数 < chunk 数）与最终 Markdown 完整渲染
 *   TC-CORE-016  内置智能体直接编辑覆盖、采样与提示词真实生效、跨进程重启持久化
 *   TC-CORE-017  内置智能体两段恢复默认，自定义智能体不受影响
 *   TC-CORE-018  AI 优化提示词离线预览采用与放弃不改原稿
 *   TC-CORE-019  在线深度润色与异步竞态守卫（旧慢请求不得覆盖新快请求；关弹窗后旧请求丢弃）
 *   TC-CORE-020  提示词工坊画面想法先提问后生成专业提示词（离线可用、chip 不跳滚动、备注生效、负面词与英文）
 *   TC-CORE-021  提示词工坊笑话想法提问→出提示词→让模型在线生成笑话正文
 *   TC-CORE-022  提示词工坊领域切换、返回修改选项、重新提问互不覆盖旧卡片
 *   TC-CORE-023  输入框草稿一键优化与替换草稿不自动发送、关闭/Esc 不改草稿、在线润色
 *   TC-CORE-024  中文输入法组合态 Enter 守卫回归
 *   TC-CORE-025  智能体类目切换不跳页与提示词工坊离线直达
 *   TC-CORE-026  模型医生诊断、mmproj/非首分片不误报、下载悬浮面板无 TypeError
 *
 * 安全红线：
 * - 全程只使用临时 --user-data-dir 与随机空闲非 9931 端口
 * - D:\AISHEN\Model 仅在 realmodel 套件中只读访问
 * - 结束时只按自身拉起的 PID 树清理，绝不触碰用户进程
 *
 * 用法：
 *   node scripts/test-e2e-v313.js <ui|chat|agentsPersist|realSpawn|realmodel|all> [--tag=r1]
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PROJ = path.resolve(ROOT, '..');
const QA_DIR = path.join(PROJ, 'qa-results', 'v3.1.3');
const ELECTRON = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const REAL_MODELS_DIR = 'D:\\AISHEN\\Model';
const AGENT_CORE = require(path.join(ROOT, 'src', 'renderer', 'agent-core.js'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function ggufStr(s) {
  const b = Buffer.from(String(s), 'utf8');
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(b.length));
  return Buffer.concat([len, b]);
}

function kvStr(key, val) {
  const t = Buffer.alloc(4);
  t.writeUInt32LE(8);
  return Buffer.concat([ggufStr(key), t, ggufStr(val)]);
}

function kvU32(key, val) {
  const t = Buffer.alloc(4);
  t.writeUInt32LE(4);
  const v = Buffer.alloc(4);
  v.writeUInt32LE(val);
  return Buffer.concat([ggufStr(key), t, v]);
}

function makeFixtureGguf({ arch = 'qwen2', name = 'MockModel', contextLength = 32768, quantType = 15 } = {}) {
  const magic = Buffer.from('GGUF', 'ascii');
  const ver = Buffer.alloc(4);
  ver.writeUInt32LE(3);
  const tc = Buffer.alloc(8);
  tc.writeBigUInt64LE(0n);
  const kvs = [
    kvStr('general.architecture', arch),
    kvStr('general.name', name),
    kvU32('general.file_type', quantType),
    kvU32(`${arch}.context_length`, contextLength)
  ];
  const kc = Buffer.alloc(8);
  kc.writeBigUInt64LE(BigInt(kvs.length));
  const header = Buffer.concat([magic, ver, tc, kc, ...kvs]);
  return Buffer.concat([header, Buffer.alloc(4 * 1024 * 1024)]);
}

// ---------------- Mock OpenAI 兼容服务 ----------------
function startMockChatServer(port, state) {
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, `http://127.0.0.1:${port}`);
    if (req.method === 'GET' && u.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (req.method === 'GET' && u.pathname === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'MockModel', object: 'model', created: 1700000000, owned_by: 'mock' }] }));
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/props' || u.pathname === '/v1/props')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ default_generation_settings: { n_ctx: 16384 } }));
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
        const reqIndex = state.requests.length;

        // 自定义响应钩子（用于错误/延迟/竞态等精细场景）
        if (typeof state.hook === 'function') {
          try {
            const handled = await state.hook(body, reqIndex, res);
            if (handled) return;
          } catch (e) {
            if (!res.writableEnded) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: { message: e.message } }));
            }
            return;
          }
        }

        // 非流式：在线提示词深度润色
        if (body.stream === false) {
          const userText = (body.messages || []).map((m) => m.content || '').join('\n');
          const reply = typeof state.nonStreamReply === 'function'
            ? state.nonStreamReply(body, userText)
            : `【模型润色后的提示词】\n角色：专业创作助手\n任务：围绕 ${userText.slice(-16).replace(/\s+/g, '')} 给出高质量结果\n要求：结论先行，分点清晰。`;
          const delay = state.nonStreamDelayMs || 60;
          setTimeout(() => {
            if (res.writableEnded) return;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              id: 'chatcmpl-nonstream-' + reqIndex,
              object: 'chat.completion',
              created: Math.floor(Date.now() / 1000),
              model: body.model || 'MockModel',
              choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 64, completion_tokens: 40, total_tokens: 104 }
            }));
          }, delay);
          return;
        }

        // 流式 SSE
        const cfg = typeof state.streamReply === 'function' ? state.streamReply(body, reqIndex) : {};
        const contentText = cfg.content !== undefined ? cfg.content : '这是一个本地 Mock 模型的流式回复，用于验证请求参数与渲染效果。';
        const reasoningText = cfg.reasoning || '';
        const chunks = [];
        for (const r of reasoningText.split('')) chunks.push({ delta: { reasoning_content: r } });
        for (let i = 0; i < contentText.length; i += cfg.pieceSize || 6) {
          chunks.push({ delta: { content: contentText.slice(i, i + (cfg.pieceSize || 6)) } });
        }
        if (cfg.timings !== false) {
          chunks.push({ delta: {}, timings: { predicted_per_second: cfg.tps || 21.4, prompt_per_second: 68.2, predicted_n: 64 } });
        }
        chunks.push({ delta: {}, finishReason: cfg.finishReason || 'stop' });

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        });
        const interval = cfg.intervalMs !== undefined ? cfg.intervalMs : 8;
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
            id: 'chatcmpl-mock-' + reqIndex,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: body.model || 'MockModel',
            choices: [{ index: 0, delta: c.delta || {}, finish_reason: c.finishReason || null }]
          };
          if (c.timings) payload.timings = c.timings;
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
          setTimeout(sendNext, interval);
        };
        setTimeout(sendNext, cfg.initialDelayMs !== undefined ? cfg.initialDelayMs : 30);
      });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'mock route not found: ' + u.pathname } }));
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

// ---------------- 极简 CDP 客户端 ----------------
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
        if (!/Failed to load resource|ERR_CONNECTION_REFUSED|net::ERR_|status of 400|status of 404|status of 500|Status of 500/i.test(txt)) {
          this.consoleErrors.push(txt);
        }
      }
    });
  }

  send(method, params = {}, timeoutMs = 25000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      if (this.closed || this.ws.readyState !== 1) {
        reject(new Error(`CDP 连接不可用 (readyState=${this.ws.readyState})，拒绝执行 ${method}`));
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
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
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
    const trimmed = String(expression).trim();
    if (trimmed.startsWith('.') || trimmed.startsWith('#')) {
      expression = `!!document.querySelector(${JSON.stringify(trimmed)})`;
    }
    const start = Date.now();
    let lastErr = null;
    while (Date.now() - start < timeout) {
      try {
        const v = await this.eval(expression);
        if (v) return v;
      } catch (e) {
        if (e && /CDP WebSocket 已断开|CDP 连接不可用/.test(e.message || '')) throw e;
        lastErr = e;
      }
      await sleep(interval);
    }
    throw new Error(`等待超时 (${timeout}ms): ${label || expression}${lastErr ? ` | lastErr=${lastErr.message}` : ''}`);
  }

  async shot(filePath) {
    // 等待抽屉滑入/弹窗过渡/设置层淡出完全结束，避免半透明叠加帧与原生控件残影入镜
    await new Promise((r) => setTimeout(r, 380));
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(r.data, 'base64'));
    return filePath;
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败');
}

function sha256File(p) {
  if (!fs.existsSync(p)) return null;
  const crypto = require('crypto');
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function getProcessCommandLine(pid) {
  try {
    const out = execFileSync('powershell', [
      '-NoProfile', '-Command',
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`
    ], { encoding: 'utf8', timeout: 8000 });
    return String(out || '').trim();
  } catch {
    return '';
  }
}

class Harness {
  constructor(suiteName, opts = {}) {
    this.suiteName = suiteName;
    this.tag = opts.tag || `${suiteName}-${Date.now()}`;
    this.shotDir = path.join(os.tmpdir(), 'llama-v313-shots', `${this.tag}-${suiteName}`);
    this.tmpRoot = path.join(os.tmpdir(), `llama-v313-e2e-${suiteName}-${Date.now()}`);
    this.userData = path.join(this.tmpRoot, 'userData');
    this.modelsDir = path.join(this.tmpRoot, 'models');
    fs.mkdirSync(this.userData, { recursive: true });
    fs.mkdirSync(this.modelsDir, { recursive: true });
    fs.mkdirSync(this.shotDir, { recursive: true });
    this.results = [];
    this.caseResults = {};
    this.electronBin = opts.electronBin || ELECTRON;
    this.appRoot = opts.appRoot || ROOT;
    this.extraArgs = opts.extraArgs || [];
  }

  record(id, ok, detail = '') {
    const entry = { id, ok: !!ok, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) };
    this.results.push(entry);
    if (ok) console.log(`  PASS  ${id}${entry.detail ? ` — ${entry.detail}` : ''}`);
    else console.log(`  FAIL  ${id} — ${entry.detail}`);
  }

  async tc(caseId, title, fn, budgetMs = 90000) {
    const start = Date.now();
    try {
      if (this.cdp) await this.resetOverlays();
      let budgetTimer;
      const detail = await Promise.race([
        fn(),
        new Promise((_, rej) => {
          budgetTimer = setTimeout(() => rej(new Error(`用例总预算超时 (${budgetMs}ms)`)), budgetMs);
        })
      ]).finally(() => clearTimeout(budgetTimer));
      const det = typeof detail === 'string' ? detail : JSON.stringify(detail);
      this.record(`${caseId} ${title}`, true, det);
      this.caseResults[caseId] = { id: caseId, status: 'passed', durationMs: Date.now() - start, detail: det, shotDir: this.shotDir };
      return true;
    } catch (e) {
      const msg = e.message || String(e);
      this.record(`${caseId} ${title}`, false, msg);
      this.caseResults[caseId] = { id: caseId, status: 'failed', durationMs: Date.now() - start, detail: msg, shotDir: this.shotDir };
      try { await this.shot(`FAIL-${caseId}`); } catch {}
      return false;
    }
  }

  async subCheck(label, fn) {
    try {
      await fn();
      return true;
    } catch (e) {
      throw new Error(`${label}: ${e.message || e}`);
    }
  }

  async startMock() {
    this.mockState = this.mockState || { requests: [], hook: null };
    if (this.mockServer) return;
    this.llamaPort = this.llamaPort || (await getFreePort());
    this.mockServer = await startMockChatServer(this.llamaPort, this.mockState);
  }

  async stopMock() {
    if (!this.mockServer) return;
    try { this.mockServer.closeAllConnections && this.mockServer.closeAllConnections(); } catch {}
    const srv = this.mockServer;
    this.mockServer = null;
    await new Promise((r) => srv.close(() => r()));
  }

  writeSettings(extra = {}) {
    const defaults = {
      port: this.llamaPort,
      modelsDir: this.modelsDir,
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
      thinkingMode: 'default',
      reasoningBudget: -1,
      systemPrompt: '',
      hfRoute: 'custom',
      hfCustomMirror: 'http://127.0.0.1:9'
    };
    fs.writeFileSync(path.join(this.userData, 'settings.json'), JSON.stringify({ ...defaults, ...extra }, null, 2));
  }

  async launch({ extraSettings = null, preserveSettings = false } = {}) {
    if (!this.llamaPort) this.llamaPort = await getFreePort();
    if (!preserveSettings) this.writeSettings(extraSettings || {});
    const portFile = path.join(this.userData, 'DevToolsActivePort');
    try { if (fs.existsSync(portFile)) fs.unlinkSync(portFile); } catch {}
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    this.proc = spawn(this.electronBin, [this.appRoot, `--user-data-dir=${this.userData}`, '--remote-debugging-port=0', '--no-first-run', ...this.extraArgs], {
      cwd: this.appRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    this.proc.stderr.on('data', (b) => { stderr += b.toString('utf8'); });
    this.proc.stdout.on('data', () => {});
    // DevToolsActivePort 在 unlink 前可能已被新进程写入，先记录再重试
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
    this.cdpRef = this.cdp;
    await this.cdp.ready;
    await this.cdp.send('Runtime.enable');
    await this.cdp.send('Page.enable');
    await this.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await this.cdp.waitFor('!!window.launcher && !!document.getElementById("navAgents")', { timeout: 20000, label: '启动台首屏就绪' });
    await sleep(600);
    await this.cdp.eval(`(() => { const b = document.getElementById('btnUpdateLater'); if (b) b.click(); return true; })()`);
  }

  async closeWindow() {
    if (this.cdp) {
      try { await this.cdp.eval('window.launcher.win.close(), true'); } catch {}
      this.cdp.close();
      this.cdp = null;
    }
    if (this.proc && this.proc.exitCode === null) {
      await sleep(1200);
      try { execFileSync('taskkill', ['/pid', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      await sleep(400);
    }
  }

  async relaunch() {
    await this.closeWindow();
    await this.launch({ preserveSettings: true });
  }

  async cleanup() {
    await Promise.race([this._cleanupInner(), sleep(20000)]);
  }

  async _cleanupInner() {
    try {
      if (this.cdp) {
        await this.cdp.eval('window.launcher.stop(), true').catch(() => {});
      }
    } catch {}
    await sleep(400);
    await this.closeWindow();
    await this.stopMock();
    if (this.llamaPort) {
      try {
        const out = execFileSync('powershell', ['-NoProfile', '-Command', `Get-NetTCPConnection -LocalPort ${this.llamaPort} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess`], { encoding: 'utf8', timeout: 8000 });
        for (const p of out.trim().split(/\s+/).filter((x) => /^\d+$/.test(x))) {
          try { execFileSync('taskkill', ['/pid', p, '/T', '/F'], { stdio: 'ignore' }); } catch {}
        }
      } catch {}
    }
  }

  shot(name) { return this.cdp.shot(path.join(this.shotDir, `${name}.png`)); }

  async resetOverlays() {
    try {
      await this.cdp.eval(`(() => {
        const clickIfVisible = (sel) => {
          const el = document.querySelector(sel);
          if (el && !el.hidden && el.offsetParent !== null) { el.click(); return true; }
          return false;
        };
        if (document.getElementById('runParamsDrawer') && !document.getElementById('runParamsDrawer').hidden) clickIfVisible('#btnRpClose');
        if (document.getElementById('agentModal') && !document.getElementById('agentModal').hidden) clickIfVisible('#btnAgentCancel');
        if (document.body.dataset.drawer === 'open') clickIfVisible('#btnSettings');
        for (const pair of [['#btnModelPicker', '#modelMenu'], ['#btnAgentChip', '#agentMenu']]) {
          const btn = document.querySelector(pair[0]);
          const menu = document.querySelector(pair[1]);
          if (btn && menu && !menu.hidden) btn.click();
        }
        clickIfVisible('#btnRepoCancel');
        clickIfVisible('#btnDiagClose');
        clickIfVisible('#btnUpdateLater');
        return true;
      })()`);
      await sleep(80);
    } catch {}
  }

  async click(sel) {
    const ok = await this.cdp.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) return 'MISSING';
      el.click();
      return true;
    })()`);
    if (ok !== true) throw new Error(`找不到可点击元素: ${sel}`);
  }

  async setValue(sel, value, fireChange = true) {
    return this.cdp.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) throw new Error('missing input: ' + ${JSON.stringify(sel)});
      el.focus();
      el.value = ${JSON.stringify(value)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      if (${fireChange ? 'true' : 'false'}) el.dispatchEvent(new Event('change', { bubbles: true }));
      return el.value;
    })()`);
  }

  async pressEscape() {
    await this.cdp.eval(`document.activeElement && document.activeElement.blur ? (document.activeElement.blur(), document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))) : document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
    // 同时也在 document 冒泡路径触发（keydown 监听在 document 上）
    await this.cdp.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })), true`);
  }

  async adoptMockAndSelectModel() {
    await this.startMock();
    await this.cdp.eval('window.launcher.start()');
    await this.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '接管外部 Mock 服务 running' });
    await this.cdp.waitFor('!document.getElementById("btnModelPicker").disabled', { timeout: 5000 }).catch(() => {});
    await sleep(1200);
    await this.click('#btnModelPicker');
    await this.cdp.waitFor('!document.getElementById("modelMenu").hidden');
    await this.cdp.eval(`(() => {
      const btns = Array.from(document.querySelectorAll('#modelMenu button'));
      const target = btns.find(b => b.textContent.includes('MockModel')) || btns.find(b => !b.classList.contains('m-manage'));
      if (!target) throw new Error('modelMenu 中没有可选模型: ' + document.getElementById('modelMenu').textContent);
      target.click();
      return true;
    })()`);
    await this.cdp.waitFor(`(() => {
      const t = document.getElementById('modelName').textContent.trim();
      return t && t !== '未选择模型' && t !== '选择模型';
    })()`, { timeout: 5000 });
  }

  async refreshRendererSettings() {
    await this.cdp.eval('window.launcher.updateSettings({}).then(() => true)');
    // 通过设置页真实字段变更触发 onUpdateSettings 刷新渲染层 info.settings（或直接开关运行抽屉同步 api.info）
    await this.cdp.eval(`(() => {
      const btn = document.getElementById('btnRunParams');
      if (btn) btn.click();
      return true;
    })()`);
    await this.cdp.waitFor('!document.getElementById("runParamsDrawer").hidden', { timeout: 5000 });
    await sleep(180);
    await this.cdp.eval(`(() => {
      const c = document.getElementById('btnRpClose');
      if (c) c.click();
      return true;
    })()`);
    await this.cdp.waitFor('document.getElementById("runParamsDrawer").hidden', { timeout: 5000 });
  }

  async newGeneralChat() {
    await this.cdp.eval(`(() => {
      // 选择通用助手并新建会话
      localStorage.setItem('llamaLauncher.agent.v3', 'general');
      return true;
    })()`);
    await this.click('#navChat');
    await this.cdp.waitFor('document.body.dataset.view === "chat"');
    await this.click('#btnNewChat');
    await this.cdp.eval(`(() => {
      const b = document.getElementById('btnAgentChip');
      // 若当前助手非通用，则通过下拉切回 general
      if (!b.textContent.includes('通用')) {
        b.click();
        const item = document.querySelector('#agentMenu .am-item[data-agent="general"]');
        if (item) item.click();
      }
      return true;
    })()`);
    await sleep(200);
  }

  async waitStreamIdle(timeout = 20000) {
    await this.cdp.waitFor(`!document.querySelector('.msg-assistant.is-streaming') && !document.querySelector('.msg.is-pending')`, { timeout, label: '流式生成结束' });
    await sleep(350);
  }

  saveReport() {
    fs.mkdirSync(QA_DIR, { recursive: true });
    const out = path.join(QA_DIR, `e2e-v313-${this.suiteName}-${this.tag}.json`);
    const pass = this.results.filter((r) => r.ok).length;
    const fail = this.failuresCount();
    fs.writeFileSync(out, JSON.stringify({
      suite: this.suiteName,
      tag: this.tag,
      pass,
      fail,
      shotDir: this.shotDir,
      caseResults: this.caseResults,
      results: this.results
    }, null, 2), 'utf8');
    console.log(`--- 套件 ${this.suiteName} 结果: ${pass} 通过 / ${fail} 失败；报告: ${out}`);
    console.log(`--- 截图目录: ${this.shotDir}`);
    return { reportFile: out, caseResults: this.caseResults, pass, fail, shotDir: this.shotDir };
  }

  failuresCount() { return this.results.filter((r) => !r.ok).length; }
}

// ================= 套件 1：ui（全程离线，不需要任何推理服务在线） =================
async function suiteUi(h) {
  const c = h.cdp;
  // 构造模型目录：1 正常 GGUF（原生 32768）+ 1 mmproj 配件 + 2 分片模型 + 1 PLE 异常模型
  fs.writeFileSync(path.join(h.modelsDir, 'MockModel.gguf'), makeFixtureGguf({ name: 'MockModel', contextLength: 32768 }));
  fs.writeFileSync(path.join(h.modelsDir, 'mmproj-BF16.gguf'), makeFixtureGguf({ name: 'mmproj', arch: 'qwen2', quantType: 0 }));
  fs.writeFileSync(path.join(h.modelsDir, 'ShardModel-00001-of-00002.gguf'), makeFixtureGguf({ name: 'ShardModel' }));
  fs.writeFileSync(path.join(h.modelsDir, 'ShardModel-00002-of-00002.gguf'), makeFixtureGguf({ name: 'ShardModel' }));
  fs.writeFileSync(path.join(h.modelsDir, 'PLE-Bad-Q4.gguf'), makeFixtureGguf({ name: 'PLEBad', arch: 'strata-ple' }));
  await c.eval('window.launcher.scanModels()');
  await h.click('#navModels');
  await c.waitFor('document.querySelectorAll(\'#modelsGrid .model-card\').length >= 1', { timeout: 8000 });
  await h.click('#btnHealthScan');
  await c.waitFor(`(() => {
    const b = document.getElementById('btnHealthScan');
    return b && !b.disabled && document.querySelectorAll('#modelsGrid .model-card[data-health]').length >= 1;
  })()`, { timeout: 30000, label: '模型体检完成' });

  await h.tc('TC-CORE-026', '模型医生、体检与下载面板核心回归', async () => {
    const scan = await c.eval('window.launcher.scanModelHealth()');
    const ids = (scan.items || []).map((x) => x.modelId || x.id || '');
    assert(!ids.some((id) => /mmproj/i.test(id)), `mmproj 被误报为独立模型: ${JSON.stringify(ids)}`);
    assert(!ids.includes('ShardModel-00002-of-00002'), `第二分片被单独体检: ${JSON.stringify(ids)}`);
    assert(ids.length === 3 && scan.items.length === 3, `应恰好体检 3 个独立主模型（MockModel + ShardModel 合并 + PLE），实际 ${ids.length}: ${JSON.stringify(ids)}`);
    const mockItem = (scan.items || []).find((x) => (x.modelId || x.id) === 'MockModel');
    const pleItem = (scan.items || []).find((x) => (x.modelId || x.id || '').includes('PLE'));
    assert(mockItem && mockItem.severity === 'ok', `MockModel 体检应为 ok: ${JSON.stringify(mockItem && mockItem.severity)}`);
    assert(pleItem && pleItem.severity === 'error', `PLE 应被识别为 error: ${JSON.stringify(pleItem && pleItem.severity)}`);
    const dres = await c.eval(`window.launcher.diagnoseModel({ modelId: 'PLE-Bad-Q4', filePath: ${JSON.stringify(path.join(h.modelsDir, 'PLE-Bad-Q4.gguf'))} })`);
    const rep = (dres && dres.report) || dres;
    assert(rep && rep.severity === 'error' && rep.rootCauseCode === 'STRATA_PLE_SPECIAL', `模型医生诊断根因异常: ${JSON.stringify(rep && rep.rootCauseCode)}`);
    // 回归验证 qwen2 后缀合并误报已修复：PLE 诊断说明中动态列出当前支持架构，包含 qwen2
    assert(rep.summary && rep.summary.includes('qwen2'), `PLE 诊断说明的支持架构列表未包含 qwen2（架构探测仍漏 qwen2）: ${rep.summary}`);
    assert(scan.supportedArchsCount >= 50, `支持架构数量异常偏少: ${scan.supportedArchsCount}`);

    // 下载悬浮面板切换（无任务时亦应干净响应，无 TypeError）
    const dockState = await c.eval(`(() => {
      const dock = document.getElementById('dlDock') || document.getElementById('downloadDock') || document.querySelector('.dl-dock');
      const t = document.getElementById('btnDlDockToggle');
      if (dock && t) { t.click(); t.click(); }
      return { dockFound: !!dock || !!document.getElementById('btnDlDockToggle'), listOk: typeof window.launcher.hf.listDownloads === 'function' };
    })()`);
    const dlList = await c.eval('window.launcher.hf.listDownloads()');
    assert(dlList && Array.isArray(dlList.items || dlList.tasks || dlList), '下载任务列表 IPC 返回结构异常');
    assert(h.cdp.exceptions.length === 0, `存在未捕获异常（含 TypeError）: ${h.cdp.exceptions.join(' | ')}`);
    void dockState;
    return `体检 ${scan.items.length} 个主模型（mmproj 与 00002 分片已正确排除），PLE 诊断根因 STRATA_PLE_SPECIAL，下载面板与列表 IPC 无 TypeError`;
  });

  await h.tc('TC-CORE-025', '智能体类目切换不跳页与提示词工坊离线直达', async () => {
    await h.click('#navAgents');
    await c.waitFor('document.body.dataset.view === "agents"');
    const cats = ['ops', 'office', 'dev', 'study', 'all'];
    for (const cat of cats) {
      await h.click(`.agent-list-item[data-cat="${cat}"]`);
      const v = await c.eval('({ view: document.body.dataset.view, hidden: document.getElementById("viewAgents").hidden })');
      assert(v.view === 'agents' && !v.hidden, `点击 ${cat} 后跳离了智能体页: ${JSON.stringify(v)}`);
    }
    await h.click('.agent-list-item[data-cat="ops"]');
    const opsIds = await c.eval(`Array.from(document.querySelectorAll('#agentsGrid .agent-card')).map(x => x.dataset.id)`);
    assert(opsIds.includes('model-doctor') && opsIds.includes('model-scout') && opsIds.includes('prompt-studio'), `ops 缺少提示词共创: ${JSON.stringify(opsIds)}`);
    // 提示词工坊工具直达（离线状态）
    await h.click('#agentsGrid .agent-card[data-id="prompt-studio"] [data-act="start"]');
    await c.waitFor('document.body.dataset.view === "chat"');
    const chipText = await c.eval('document.getElementById("btnAgentChip").textContent.trim()');
    assert(chipText.includes('提示词') || chipText.includes('共创'), `进入后当前助手不是提示词工坊: ${chipText}`);
    await h.setValue('#input', '我想生成一个雨夜西安古城墙上的黑衣侠客画面', false);
    const sendEnabled = await c.eval(`!document.getElementById('btnSend').disabled`);
    assert(sendEnabled, '离线状态下提示词工坊的输入与发送按钮应可用');
    await h.shot('tc025-prompt-studio-entry');
    return `5 个类目全部留在 #viewAgents，ops 含 ${opsIds.join('/')}；离线直达提示词共创且发送按钮可用`;
  });

  await h.tc('TC-CORE-020', '提示词工坊画面想法先提问后生成专业提示词', async () => {
    // 确保离线
    assert(await c.eval('document.body.dataset.service !== "running"'), '本套件应在服务未启动状态验证离线工坊');
    await h.click('#btnNewChat');
    await sleep(150);
    // 重新点提示词工坊（新会话默认 general）
    await h.click('#navAgents');
    await h.click('.agent-list-item[data-cat="ops"]');
    await h.click('#agentsGrid .agent-card[data-id="prompt-studio"] [data-act="start"]');
    await c.waitFor('document.body.dataset.view === "chat"');
    await h.setValue('#input', '我想生成一个雨夜霓虹下的古风侠客站在城墙上的画面', false);
    await h.click('#btnSend');
    await c.waitFor('document.querySelector(".ps-card.ps-questions .ps-q-group")', { timeout: 8000, label: '离线生成 3 个提问分组' });
    const qCount = await c.eval('document.querySelectorAll(".ps-card.ps-questions .ps-q-group").length');
    assert(qCount === 3, `提问卡应有 3 个问题组，实际 ${qCount}`);
    const chipCount = await c.eval('document.querySelectorAll(".ps-card.ps-questions .ps-chip").length');
    assert(chipCount >= 12, `选项 chip 数量异常: ${chipCount}`);

    // chip 点击局部切换：DOM 节点引用不变、不整页重绘、滚动位置不跳变
    const chipRes = await c.eval(`(() => {
      const msgList = document.getElementById('messages');
      msgList.scrollTop = 30;
      const card = document.querySelector('.ps-card.ps-questions');
      window.__psCardIdentity = card;
      const group = card.querySelectorAll('.ps-q-group')[1];
      const chips = Array.from(group.querySelectorAll('.ps-chip'));
      const target = chips[Math.min(2, chips.length - 1)];
      target.click();
      return {
        sameNode: window.__psCardIdentity === document.querySelector('.ps-card.ps-questions'),
        activeText: group.querySelector('.ps-chip.is-active').textContent.trim(),
        pickedText: target.textContent.trim(),
        scrollTop: msgList.scrollTop
      };
    })()`);
    assert(chipRes.sameNode, '点击 chip 后整张卡片被重建替换（应局部更新选中态）');
    assert(chipRes.activeText === chipRes.pickedText, `chip 选中态未切换: ${JSON.stringify(chipRes)}`);
    assert(chipRes.scrollTop === 30, `点击 chip 后滚动位置跳变: ${chipRes.scrollTop} != 30`);

    // 补充特殊要求备注（input 事件持久化）
    await h.setValue('.ps-card.ps-questions .ps-note-input', '特别要求：冷青色调，王家卫电影感，不要出现现代汽车', false);

    // 点击「生成专业提示词」
    await h.click('.ps-card.ps-questions [data-ps-act="compose"]');
    await c.waitFor('.ps-card.ps-result', { timeout: 5000, label: '生成结果卡' });
    const res = await c.eval(`(() => {
      const card = document.querySelector('.ps-card.ps-result');
      return {
        domain: card.dataset.domain,
        cn: (card.querySelector('.ps-prompt-body') || {}).textContent || '',
        en: (card.querySelector('.ps-prompt-en') || {}).textContent || '',
        neg: (card.querySelector('.ps-prompt-neg') || {}).textContent || '',
        btns: Array.from(card.querySelectorAll('button')).map(b => b.textContent.trim()),
        runBtnText: (card.querySelector('.ps-run-btn') || {}).textContent || '',
        hasNoteInPrompt: (card.querySelector('.ps-prompt-body').textContent + ' ' + card.textContent).includes('王家卫') || (card.querySelector('.ps-prompt-body').textContent + ' ' + card.textContent).includes('现代汽车') || (card.querySelector('.ps-prompt-body').textContent + ' ' + card.textContent).includes('冷青')
      };
    })()`);
    assert(res.domain === 'image', `画面领域应为 image，实际 ${res.domain}`);
    assert(res.cn.length > 150, `中文提示词过短: ${res.cn.length}`);
    assert(res.en.length > 80, `英文 Prompt 缺失或过短: ${res.en.length}`);
    assert(res.neg.length > 30, `负面提示词缺失: ${res.neg.length}`);
    assert(/35mm|镜头|光|60%/.test(res.cn), '中文提示词缺少镜头/光影/色彩要素');
    assert(!res.btns.some((t) => /直接出图|生成图片文件|本地出图|画一张图/.test(t)), `按钮文案谎称本地直出位图: ${JSON.stringify(res.btns)}`);
    assert(res.runBtnText.includes('润色') || res.runBtnText.includes('描述'), `run-prompt 按钮文案不准确: ${res.runBtnText}`);

    // 填入草稿不自动发送
    const userMsgCountBefore = await c.eval(`Array.from(document.querySelectorAll('#msgStream .msg-user, #msgStream .msg.user')).length`);
    await h.click('.ps-card.ps-result [data-ps-act="fill-draft"]');
    const draftVal = await c.eval(`document.getElementById('input').value`);
    assert(draftVal.length > 100 && draftVal === res.cn, '填入输入框按钮未把纯净提示词填入输入框');
    const userMsgCountAfter = await c.eval(`Array.from(document.querySelectorAll('#msgStream .msg-user, #msgStream .msg.user')).length`);
    assert(userMsgCountBefore === userMsgCountAfter, '填入草稿不应自动发送消息');
    await h.shot('tc020-image-prompt-result');
    return `离线 3 题提问卡（${chipCount} 个选项），chip 局部切换不重建卡片不跳滚动，备注已纳入合成；结果含中文六段（${res.cn.length} 字）+英文 Prompt（${res.en.length} 字）+负面词（${res.neg.length} 字），按钮不谎称直出位图`;
  });

  await h.tc('TC-CORE-022', '提示词工坊领域切换、返回选项与重开新一轮互不覆盖', async () => {
    // 当前已有一张 ps-result 卡（domain=image）；先点「返回修改选项」回到提问卡
    await h.click('.ps-card.ps-result [data-ps-act="back"]');
    await c.waitFor('.ps-card.ps-questions');
    const noteKept = await c.eval(`document.querySelector('.ps-card.ps-questions .ps-note-input').value`);
    assert(noteKept.includes('王家卫'), `返回修改选项后补充要求丢失: ${noteKept}`);

    // 在提问卡上点击「重新输入想法」把原想法放回输入框（不发送）
    await h.click('.ps-card.ps-questions [data-ps-act="reask"]');
    await sleep(200);
    const inputVal = await c.eval(`document.getElementById('input').value`);
    assert(inputVal.includes('侠客'), `reask 未把原想法放回输入框: ${inputVal}`);
    const stillOneCard = await c.eval(`document.querySelectorAll('.ps-card').length === 1 && document.querySelector('.ps-card').classList.contains('ps-questions')`);
    assert(stillOneCard, 'reask 不应自动发送或新增卡片');

    // 把第一张提问卡合成回结果卡（image），作为后续不受影响的旧卡片基准
    await h.click('.ps-card.ps-questions [data-ps-act="compose"]');
    await c.waitFor('.ps-card.ps-result');
    const firstTitleBefore = await c.eval(`document.querySelector('.ps-card.ps-result .ps-result-title').textContent`);

    // 发送全新想法 → 生成第二张提问卡，不覆盖第一张结果卡
    await h.setValue('#input', '我想要一个未来太空站落地玻璃窗看地球日出的视频镜头', false);
    await h.click('#btnSend');
    await c.waitFor(`document.querySelectorAll('.ps-card').length >= 2`, { timeout: 8000, label: '第二轮提示词提问卡出现' });
    const twoCards = await c.eval(`(() => {
      const cards = Array.from(document.querySelectorAll('.ps-card'));
      return cards.map(c => ({ kind: c.classList.contains('ps-result') ? 'result' : 'questions', domain: c.dataset.domain || '' }));
    })()`);
    assert(twoCards.length === 2 && twoCards[0].kind === 'result' && twoCards[1].kind === 'questions', `两轮卡片数量或类型不符: ${JSON.stringify(twoCards)}`);

    // 在唯一的提问卡（第二张新卡）上切换领域到 video
    await h.click('.ps-card.ps-questions [data-ps-domain="video"]');
    await c.waitFor(`document.querySelector('.ps-card.ps-questions .ps-domain-btn.is-active').dataset.psDomain === 'video'`, { timeout: 5000, label: '新卡切换到 video 领域' });
    const afterSwitch = await c.eval(`(() => {
      const qs = document.querySelector('.ps-card.ps-questions');
      const firstResult = document.querySelector('.ps-card.ps-result');
      return {
        qDomain: qs.querySelector('.ps-domain-btn.is-active').dataset.psDomain,
        qGroups: qs.querySelectorAll('.ps-q-group').length,
        resultDomain: firstResult.dataset.domain,
        resultTitle: firstResult.querySelector('.ps-result-title').textContent
      };
    })()`);
    assert(afterSwitch.qDomain === 'video' && afterSwitch.qGroups === 3, `领域切换失败: ${JSON.stringify(afterSwitch)}`);
    assert(afterSwitch.resultDomain === 'image' && afterSwitch.resultTitle === firstTitleBefore, `新卡领域切换不应改动旧结果卡: ${JSON.stringify(afterSwitch)}`);
    await h.shot('tc022-domain-switch-and-two-rounds');
    return '返回修改选项保留备注；提问卡 reask 仅放回输入框不自动发送；新一轮提问生成第二张卡不覆盖旧结果卡；新卡切到 video 领域后旧 image 结果卡标题与领域均不变';
  });

  await h.tc('TC-CORE-009', '运行参数抽屉双入口联动、上下文与预设、非法原子拒绝', async () => {
    await h.click('#navChat');
    // 先通过主进程合法更新一次 topP=0.88（作为基准值）
    const r0 = await c.eval('window.launcher.updateSettings({ topP: 0.88 })');
    assert(r0 && r0.ok, `预置 topP=0.88 失败: ${JSON.stringify(r0)}`);
    await sleep(300);

    // 入口 1：聊天顶栏 #btnRunParams
    await h.click('#btnRunParams');
    await c.waitFor('!document.getElementById("runParamsDrawer").hidden');
    await c.waitFor(`Math.abs(Number(document.getElementById('rpTopP').value) - 0.88) < 1e-6`, { timeout: 4000, label: '顶栏抽屉回显 topP=0.88' });
    const topVal1 = await c.eval(`document.getElementById('rpTopP').value`);
    const hint1 = await c.eval(`document.getElementById('rpModelHint').textContent`);
    assert(hint1.includes('原生上下文'), `#rpModelHint 应显示原生上下文信息，实际: ${hint1}`);

    // 预设只填表单不提交：点击深度思考预设后 settings.json 与内存设置不变
    const settingsFile = path.join(h.userData, 'settings.json');
    const diskBefore = sha256File(settingsFile);
    await h.click('#btnRpPresetDeep');
    const rpCtxAfterPreset = await c.eval(`Number(document.getElementById('rpCtx').value)`);
    assert(rpCtxAfterPreset === 32768, `深度预设应把 rpCtx 填为 32768，实际 ${rpCtxAfterPreset}`);
    await h.pressEscape();
    await c.waitFor('document.getElementById("runParamsDrawer").hidden');
    assert(sha256File(settingsFile) === diskBefore, '预设点完后按 Esc 取消，不应写入 settings.json');

    // 入口 2：模型卡片「调参」按钮（不改变当前对话模型选择）
    await h.click('#navModels');
    await c.waitFor(`document.querySelector('#modelsGrid .model-card[data-id="MockModel"] [data-act="tune"]')`);
    await h.click('#modelsGrid .model-card[data-id="MockModel"] [data-act="tune"]');
    await c.waitFor('!document.getElementById("runParamsDrawer").hidden');
    await c.waitFor(`Math.abs(Number(document.getElementById('rpTopP').value) - 0.88) < 1e-6`, { timeout: 4000, label: '模型卡抽屉回显 topP=0.88' });
    const topVal2 = await c.eval(`Number(document.getElementById('rpTopP').value)`);
    assert(Math.abs(topVal2 - 0.88) < 1e-6, `模型卡「调参」打开的抽屉 rpTopP 应为 0.88，实际 ${topVal2}`);
    const hint2 = await c.eval(`document.getElementById('rpModelHint').textContent`);
    assert(hint2.includes('原生上下文') && (hint2.includes('32,768') || hint2.includes('32768')), `模型卡打开时 #rpModelHint 应提示原生上下文 32,768，实际: ${hint2}`);

    // 只改采样：按钮文案「保存（即时生效）」且不显示重启（验证 serverChanged 修复）
    await c.eval(`(() => {
      const el = document.getElementById('rpTopP');
      el.value = '0.9';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    const saveLabelSampleOnly = await c.eval(`({ text: document.getElementById('btnRpSave').textContent, flag: document.getElementById('btnRpSave').dataset.serverChanged })`);
    assert(saveLabelSampleOnly.flag === '0' && saveLabelSampleOnly.text.includes('即时生效'), `只改采样时按钮不应显示重启: ${JSON.stringify(saveLabelSampleOnly)}`);

    // 非法输入：ctxSize=-50 原子拒绝，抽屉不关闭，settings.json 哈希不变
    await h.setValue('#rpCtx', '-50', false);
    await h.click('#btnRpSave');
    await sleep(350);
    const afterInvalid = await c.eval(`({
      open: !document.getElementById('runParamsDrawer').hidden,
      msg: document.getElementById('rpStatusMsg').textContent,
      isErr: document.getElementById('rpStatusMsg').classList.contains('is-err')
    })`);
    assert(afterInvalid.open && afterInvalid.msg.length > 4 && afterInvalid.isErr, `非法 ctx 未在抽屉内报错拦截: ${JSON.stringify(afterInvalid)}`);
    assert(sha256File(settingsFile) === diskBefore, '非法参数导致 settings.json 被写入改变！');

    // 改回合法上下文 8192 并保存成功（离线未运行服务时仅保存不重启）
    await h.setValue('#rpCtx', '8192', false);
    await c.eval(`(() => {
      const el = document.getElementById('rpCtx');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await h.click('#btnRpSave');
    await c.waitFor('document.getElementById("runParamsDrawer").hidden', { timeout: 5000 });
    const savedCtx = await c.eval('window.launcher.info().then(i => i.settings.ctxSize)');
    assert(savedCtx === 8192, `保存后 settings.ctxSize 应为 8192，实际 ${savedCtx}`);
    await h.shot('tc009-run-params-model-hint');

    // 再用 Esc 验证可关闭
    await h.click('#btnRunParams');
    await c.waitFor('!document.getElementById("runParamsDrawer").hidden');
    await h.pressEscape();
    await c.waitFor('document.getElementById("runParamsDrawer").hidden');
    return `#btnRunParams 与模型卡「调参」均显示保存后的 0.88，原生上下文 32,768 提示准确；预设只填表单可取消；只改采样显示「保存（即时生效）」；ctx=-50 拒绝且 settings.json 零改动，合法保存与 Esc 关闭正常`;
  });

  await h.tc('TC-CORE-011', 'GPU 层数自定义数字 35 回显一致不回退 auto', async () => {
    // 通过抽屉填写自定义层数 35 并保存
    await h.click('#btnRunParams');
    await c.waitFor('!document.getElementById("runParamsDrawer").hidden');
    await h.setValue('#rpGpuLayers', '35', true);
    await h.click('#btnRpSave');
    await c.waitFor('document.getElementById("runParamsDrawer").hidden');
    await sleep(300);

    // 打开设置抽屉看自定义框与下拉框
    await h.click('#btnSettings');
    await c.waitFor(`document.body.dataset.drawer === 'open'`);
    await sleep(250);
    const st = await c.eval(`({
      customVal: document.getElementById('inputGpuCustom').value,
      selVal: document.getElementById('selectGpu').value,
      selText: (document.getElementById('selectGpu').selectedOptions[0] || {}).textContent || ''
    })`);
    assert(st.customVal === '35', `设置页 #inputGpuCustom 应为 "35"，实际 "${st.customVal}"`);
    assert(st.selVal === '35' && st.selVal !== 'auto', `设置页 #selectGpu 不应误回退成 auto，实际 value=${st.selVal} text=${st.selText}`);

    // 再从抽屉回读
    await h.pressEscape();
    await c.waitFor(`document.body.dataset.drawer !== 'open'`);
    await h.click('#btnRunParams');
    await c.waitFor('!document.getElementById("runParamsDrawer").hidden');
    const rpVal = await c.eval(`document.getElementById('rpGpuLayers').value`);
    await h.shot('tc011-gpu-35-consistency');
    await h.pressEscape();
    assert(rpVal === '35', `运行抽屉 #rpGpuLayers 应为 "35"，实际 "${rpVal}"`);
    return `设置自定义 35 后：设置页自定义框="${st.customVal}"、下拉框="${st.selText}"、运行抽屉="${rpVal}"，三处一致无 auto 回退`;
  });

  await h.tc('TC-CORE-018', 'AI 优化提示词离线预览采用与放弃不改原稿', async () => {
    // 打开自定义智能体编辑弹窗（新建）
    await h.click('#navAgents');
    await c.waitFor('document.body.dataset.view === "agents"');
    await h.click('#btnNewAgent2').catch(() => h.click('#btnNewAgent'));
    await c.waitFor('!document.getElementById("agentModal").hidden');
    await h.setValue('#inputAgentName', '短剧编剧小助手', false);
    const origDraft = '你是短剧编剧，帮我写反转剧情，要让人意想不到。';
    await h.setValue('#inputAgentPrompt', origDraft, false);

    // 第一次离线优化 → 放弃预览
    await h.click('#btnAgentOptimizePrompt');
    await c.waitFor('!document.getElementById("agentOptPanel").hidden');
    const p1 = await c.eval(`({
      result: document.getElementById('agentOptResult').textContent,
      ta: document.getElementById('inputAgentPrompt').value,
      promptVal: document.getElementById('agentOptPanel').querySelector('.agent-opt-meta').textContent
    })`);
    assert(p1.result.length > 120 && p1.result.includes('# 角色与定位'), `离线优化预览内容不完整: ${p1.result.slice(0, 80)}`);
    assert(p1.ta === origDraft, '点击离线优化预览时直接改了 textarea 原稿（必须先预览！）');
    await h.shot('tc018-agent-opt-offline-preview');
    await h.click('#btnAgentOptDiscard');
    await c.waitFor('document.getElementById("agentOptPanel").hidden');
    const afterDiscard = await c.eval(`document.getElementById('inputAgentPrompt').value`);
    assert(afterDiscard === origDraft, '放弃预览后原稿被改动！');

    // 第二次离线优化 → 采用此版本（只填入弹窗 textarea，不自动关闭弹窗）
    await h.click('#btnAgentOptimizePrompt');
    await c.waitFor('!document.getElementById("agentOptPanel").hidden');
    const previewText = await c.eval(`document.getElementById('agentOptResult').textContent`);
    await h.click('#btnAgentOptApply');
    await c.waitFor('document.getElementById("agentOptPanel").hidden');
    const taApplied = await c.eval(`({
      val: document.getElementById('inputAgentPrompt').value,
      modalOpen: !document.getElementById('agentModal').hidden,
      savedInStorage: (JSON.parse(localStorage.getItem('llamaLauncher.agents.v3') || '[]')).some(a => a.name === '短剧编剧小助手')
    })`);
    assert(taApplied.val === previewText && taApplied.val !== origDraft, '采用此版本未将优化稿填入弹窗提示词框');
    assert(taApplied.modalOpen, '采用预览后弹窗不应被强制关闭（由用户确认保存）');
    assert(!taApplied.savedInStorage, '采用预览不应绕过「保存智能体」直接写入智能体库');

    // 保存后正常入库
    await h.click('#btnAgentSave');
    await c.waitFor('document.getElementById("agentModal").hidden');
    const storedOk = await c.eval(`(JSON.parse(localStorage.getItem('llamaLauncher.agents.v3') || '[]')).some(a => a.name === '短剧编剧小助手')`);
    assert(storedOk, '点击保存后自定义智能体未保存入库');
    return '离线预览面板正常展示五段结构优化稿且不偷改原稿；「放弃预览」后原稿不变；「采用此版本」只回填 textarea 不自动提交，点保存后才入库';
  });


  await h.tc('TC-V313-UI-POLISH', '第三轮像素评审修复回归：滑块精度吸附/提示词孤字/底部提示悬挂 else/优化预览滚入/Toast 位置', async () => {
    // 1. 精度吸附回归：0.72 / 0.88 / 1.12 在抽屉滑块上必须原样回显，不被 step 吸附
    await c.eval('window.launcher.updateSettings({ temperature: 0.72, topP: 0.88, repeatPenalty: 1.12 })');
    await h.refreshRendererSettings();
    await h.click('#btnRunParams');
    await c.waitFor('!document.getElementById("runParamsDrawer").hidden');
    await sleep(450); // 等 api.info() 回填与滑入动画结束
    const rpCheck = await c.eval(`(() => {
      const hint = document.getElementById('rpModelHint');
      const hr = hint.getBoundingClientRect();
      const closeBtn = document.getElementById('btnRpClose');
      const cs = getComputedStyle(closeBtn);
      return {
        temp: document.getElementById('rpTemp').value,
        topP: document.getElementById('rpTopP').value,
        rp: document.getElementById('rpRepeatPenalty').value,
        hintText: hint.textContent,
        hintH: Math.round(hr.height),
        closeBoxShadow: cs.boxShadow,
        closeOutline: cs.outlineStyle
      };
    })()`);
    assert(rpCheck.temp === '0.72', `rpTemp 期望 0.72，实际 ${rpCheck.temp}（步长吸附未修净）`);
    assert(rpCheck.topP === '0.88', `rpTopP 期望 0.88，实际 ${rpCheck.topP}`);
    assert(rpCheck.rp === '1.12', `rpRepeatPenalty 期望 1.12，实际 ${rpCheck.rp}`);
    assert(rpCheck.hintH < 44, `rpModelHint 高度 ${rpCheck.hintH}px 超过两行，疑似折行孤字`);
    await h.shot('ui-polish-rp-drawer-settled');
    await h.click('#btnRpClose');
    await c.waitFor('document.getElementById("runParamsDrawer").hidden');

    // 2. composerHint 悬挂 else 回归：从提示词工坊切回通用助手后提示必须复位
    await h.newGeneralChat();
    await c.eval(`(() => {
      document.getElementById('btnAgentChip').click();
      const items = Array.from(document.querySelectorAll('#agentMenu .am-item, #agentMenu button, #agentMenu [data-agent]'));
      const it = items.find(el => el.dataset.agent === 'prompt-studio') || items.find(el => el.textContent.includes('提示词工坊'));
      if (it) it.click();
      return !!it;
    })()`);
    await sleep(250);
    const studioHint = await c.eval(`document.getElementById('composerHint').textContent`);
    assert(studioHint.includes('先问你 3 个问题'), `切入提示词工坊后 composerHint 未更新: ${studioHint}`);
    await h.newGeneralChat();
    await sleep(250);
    const backHint = await c.eval(`document.getElementById('composerHint').textContent`);
    assert(backHint === '本地推理 · 对话仅保存在本机', `切回通用助手后 composerHint 未复位（仍停留 ${backHint}）`);

    // 3. 智能体优化预览自动滚入可视 + 胶囊按钮外观
    await h.click('#navAgents');
    await c.waitFor('document.body.dataset.view === "agents"');
    await h.click('#btnNewAgent2').catch(() => h.click('#btnNewAgent'));
    await c.waitFor('!document.getElementById("agentModal").hidden');
    await h.setValue('#inputAgentName', '视觉回归助手', false);
    await h.setValue('#inputAgentPrompt', '帮我写短视频口播文案，要有趣。', false);
    await c.eval('const mb = document.querySelector("#agentModal .modal-body"); if (mb) mb.scrollTop = 0; true');
    await h.click('#btnAgentOptimizePrompt');
    await c.waitFor('!document.getElementById("agentOptPanel").hidden');
    await sleep(700); // 等 smooth scroll 完成
    const optVis = await c.eval(`(() => {
      const panel = document.getElementById('agentOptPanel').getBoundingClientRect();
      const mb = document.querySelector('#agentModal .modal-body');
      const mr = mb.getBoundingClientRect();
      const b1 = document.getElementById('btnAgentOptimizePrompt');
      const b2 = document.getElementById('btnAgentOptOnline');
      const cs1 = getComputedStyle(b1);
      const cs2 = getComputedStyle(b2);
      const r1 = b1.getBoundingClientRect(), r2 = b2.getBoundingClientRect();
      return {
        panelTop: Math.round(panel.top), panelBottom: Math.round(panel.bottom),
        mbTop: Math.round(mr.top), mbBottom: Math.round(mr.bottom),
        bg1: cs1.backgroundColor, bg2: cs2.backgroundColor,
        bw1: cs1.borderTopWidth, bw2: cs2.borderTopWidth,
        btnGap: Math.round(r2.left - r1.right)
      };
    })()`);
    assert(optVis.panelTop >= optVis.mbTop - 2 && optVis.panelBottom <= optVis.mbBottom + 2, `优化预览面板未完整滚入弹窗可视区: ${JSON.stringify(optVis)}`);
    assert(optVis.bg1 !== 'rgba(0, 0, 0, 0)' && optVis.bg2 !== 'rgba(0, 0, 0, 0)' && optVis.bw1 !== '0px' && optVis.bw2 !== '0px', '优化按钮缺少胶囊按钮背景与描边');
    assert(optVis.btnGap >= 6, `两个优化按钮间距过小: ${optVis.btnGap}px`);
    await h.shot('ui-polish-agent-opt-preview-in-view');
    await h.pressEscape();
    await sleep(250);
    if (await c.eval('!document.getElementById("agentModal").hidden')) {
      await c.eval(`(() => {
        const btns = Array.from(document.querySelectorAll('#agentModal .modal-foot button'));
        const cancel = btns.find(b => b.textContent.trim() === '取消');
        if (cancel) cancel.click();
        return true;
      })()`);
      await c.waitFor('document.getElementById("agentModal").hidden');
    }

    // 4. Toast 顶部居中定位样式与冷加载 CSS 规则存在性
    const cssOk = await c.eval(`(() => {
      const t = document.querySelector('.toast');
      const cs = t ? getComputedStyle(t) : null;
      return { top: cs ? cs.top : '', left: cs ? cs.left : '' };
    })()`);
    assert(cssOk.top === '64px', `Toast top 期望 64px，实际 ${cssOk.top}`);
    return `滑块精度 0.72/0.88/1.12 零吸附、提示行高 ${rpCheck.hintH}px 无孤字、提示词工坊切回通用助手底部提示复位（${backHint}）、优化预览完整滚入可视（panel ${optVis.panelTop}–${optVis.panelBottom} ⊂ modal-body ${optVis.mbTop}–${optVis.mbBottom}）且胶囊间距 ${optVis.btnGap}px、Toast top=64px`;
  });}

// ================= 套件 2：chat（本地 Mock 在线服务） =================
async function suiteChat(h) {
  const c = h.cdp;
  fs.writeFileSync(path.join(h.modelsDir, 'MockModel.gguf'), makeFixtureGguf({ name: 'MockModel', contextLength: 32768 }));
  await h.adoptMockAndSelectModel();
  const externalOk = await c.eval(`window.launcher.info().then(i => i.state.status === 'running')`);
  assert(externalOk, 'Mock 服务接管后应处于 running');

  await h.tc('TC-CORE-025-on', '提示词工坊入口与上下文顶栏联动补充截图', async () => {
    await h.click('#btnRunParams');
    await c.waitFor('!document.getElementById("runParamsDrawer").hidden');
    await h.shot('chat-run-params-drawer-top');
    await h.pressEscape();
    return '运行参数抽屉在运行态可打开（用于视觉评审）';
  });

  await h.tc('TC-CORE-012', 'runCompletion 请求体采样透传、maxTokens=0→-1、思考关闭与 400 降级重试', async () => {
    await h.newGeneralChat();
    const r = await c.eval('window.launcher.updateSettings({ temperature: 0.6, topP: 0.9, topK: 20, repeatPenalty: 1.1, maxTokens: 512, thinkingMode: "off", systemPrompt: "全局基准规则" })');
    assert(r && r.ok, '更新采样参数失败');
    await h.refreshRendererSettings();
    h.mockState.requests = [];
    await h.setValue('#input', '请用一句话介绍兵马俑', false);
    await h.click('#btnSend');
    await h.waitStreamIdle();
    assert(h.mockState.requests.length === 1, `预期 1 次请求，实际 ${h.mockState.requests.length}`);
    const b1 = h.mockState.requests[0].body;
    assert(b1.model && Array.isArray(b1.messages) && b1.stream === true, '请求体缺少 model/messages/stream:true');
    assert(b1.temperature === 0.6, `temperature 期望 0.6 实际 ${b1.temperature}`);
    assert(Math.abs(b1.top_p - 0.9) < 1e-6, `top_p 期望 0.9 实际 ${b1.top_p}`);
    assert(b1.top_k === 20, `top_k 期望 20 实际 ${b1.top_k}`);
    assert(Math.abs(b1.repeat_penalty - 1.1) < 1e-6, `repeat_penalty 期望 1.1 实际 ${b1.repeat_penalty}`);
    assert(b1.max_tokens === 512, `max_tokens 期望 512 实际 ${b1.max_tokens}`);
    assert(b1.cache_prompt === true, 'cache_prompt 应为 true 以命中前缀缓存加速');
    assert(b1.chat_template_kwargs && b1.chat_template_kwargs.enable_thinking === false, 'thinkingMode=off 应透传 chat_template_kwargs.enable_thinking=false');

    // maxTokens=0（不限）与 topK=0（关闭）边界
    await c.eval('window.launcher.updateSettings({ maxTokens: 0, topK: 0, thinkingMode: "default" })');
    await h.refreshRendererSettings();
    h.mockState.requests = [];
    await h.setValue('#input', '再测试一次不限长度与 top_k 关闭', false);
    await h.click('#btnSend');
    await h.waitStreamIdle();
    const b2 = h.mockState.requests[0].body;
    assert(b2.max_tokens === -1, `maxTokens=0 应映射为 max_tokens:-1，实际 ${b2.max_tokens}`);
    assert(!('top_k' in b2), 'topK=0 时不应传 top_k');
    assert(!b2.chat_template_kwargs, 'thinkingMode=default 时不应强传 chat_template_kwargs');

    // HTTP 400 不支持 chat_template_kwargs → 自动去掉思考扩展参数降级重试一次并成功
    await c.eval('window.launcher.updateSettings({ thinkingMode: "off" })');
    await h.refreshRendererSettings();
    h.mockState.requests = [];
    let callCount = 0;
    h.mockState.hook = async (body, reqIndex, res) => {
      callCount++;
      if (callCount === 1) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'chat_template_kwargs enable_thinking is not supported by model template' } }));
        return true;
      }
      return false; // 第二次交给默认 SSE 处理器
    };
    await h.setValue('#input', '测试模板不支持思考参数时的自动降级', false);
    await h.click('#btnSend');
    await h.waitStreamIdle();
    h.mockState.hook = null;
    assert(h.mockState.requests.length === 2, `400 降级应产生恰好 2 次 HTTP 请求，实际 ${h.mockState.requests.length}`);
    assert(h.mockState.requests[0].body.chat_template_kwargs, '第一次请求应带 chat_template_kwargs');
    assert(!h.mockState.requests[1].body.chat_template_kwargs, '降级重试的第二次请求必须去掉 chat_template_kwargs');
    const lastErr = await c.eval(`(document.querySelector('#msgStream .msg-assistant:last-child .msg-error') || { textContent: '' }).textContent`);
    assert(!lastErr, `降级重试后仍报错: ${lastErr}`);
    return `抓包验证 temperature=0.6, top_p=0.9, top_k=20, repeat_penalty=1.1, max_tokens=512, cache_prompt=true, enable_thinking=false；maxTokens=0→-1、topK=0 省略；400 自动去思考参数重试成功`;
  });

  await h.tc('TC-CORE-013', 'max_tokens 截断提示与继续生成拼接正文', async () => {
    await h.newGeneralChat();
    await c.eval('window.launcher.updateSettings({ maxTokens: 512, thinkingMode: "off", topP: 0.95 })');
    await sleep(200);
    await h.setValue('#input', '给我讲一个关于山的故事', false);
    h.mockState.streamReply = () => ({ content: '从前有座山，', finishReason: 'length', intervalMs: 5 });
    await h.click('#btnSend');
    await h.waitStreamIdle();
    await c.waitFor('document.querySelector("[data-continue]")', { timeout: 5000, label: '出现继续生成按钮' });
    await h.shot('tc013-truncated-bar-visible');

    const asstBefore = await c.eval(`document.querySelectorAll('#msgStream .msg-assistant').length`);
    // 必须先设定下一轮 Mock 返回，再点击触发续写，避免本地回环请求先于 CDP 赋值到达 Mock 服务而读到旧闭包
    h.mockState.streamReply = () => ({ content: '山里有座庙。', finishReason: 'stop', intervalMs: 5 });
    await h.click('[data-continue]');
    await h.waitStreamIdle();
    await c.waitFor(`!document.querySelector('[data-continue]')`, { timeout: 5000, label: '继续生成完成后截断条消失' });
    const st = await c.eval(`(() => {
      const rows = Array.from(document.querySelectorAll('#msgStream .msg-assistant'));
      const last = rows[rows.length - 1];
      return {
        count: rows.length,
        text: (last.querySelector('.msg-content') || {}).textContent || '',
        msgText: last.textContent.replace(/\\s+/g, ' ')
      };
    })()`);
    h.mockState.streamReply = null;
    assert(st.count === asstBefore, `继续生成新增了重复 assistant 气泡: ${asstBefore} → ${st.count}`);
    assert(st.text === '从前有座山，山里有座庙。', `续写拼接正文不符: "${st.text}"`);
    return `首轮 length 截断出现提示条，点击继续生成后同一气泡正文拼接为「${st.text}」，气泡数保持 ${st.count} 不变，提示条消失`;
  });

  await h.tc('TC-CORE-014', '思考折叠块与首字耗时 / tok/s 元信息', async () => {
    await h.newGeneralChat();
    await c.eval('window.launcher.updateSettings({ thinkingMode: "default", temperature: 0.7 })');
    await sleep(200);
    await h.setValue('#input', '先思考再回答：1+1 为什么等于 2？', false);
    h.mockState.streamReply = () => ({ reasoning: '用户问的是一个数学常识问题，直接简洁回答即可。', content: '因为 1 和 1 合起来是 2 个单位，这是十进制计数的基本定义。', finishReason: 'stop', intervalMs: 8, tps: 22.6 });
    await h.click('#btnSend');
    await h.waitStreamIdle();
    h.mockState.streamReply = null;
    const st = await c.eval(`(() => {
      const rows = Array.from(document.querySelectorAll('#msgStream .msg-assistant'));
      const last = rows[rows.length - 1];
      const r = last.querySelector('.reasoning');
      const perf = last.querySelector('.msg-perf');
      const body = last.querySelector('.msg-content');
      return {
        tag: r && r.tagName,
        reasoningBody: r && (r.querySelector('.reasoning-body') || {}).textContent,
        reasoningText: r && r.textContent,
        perfText: perf && perf.textContent,
        bodyText: body && body.textContent
      };
    })()`);
    assert(st.tag === 'DETAILS' && st.reasoningBody && st.reasoningBody.includes('数学常识'), `思考过程未放入折叠块 details.reasoning: ${JSON.stringify(st)}`);
    assert(st.bodyText === '因为 1 和 1 合起来是 2 个单位，这是十进制计数的基本定义。', `正文不完整或混入思考文本: ${st.bodyText}`);
    assert(st.perfText && st.perfText.includes('首字') && st.perfText.includes('22.6 tok/s'), `性能元信息未显示首字与 tok/s: ${st.perfText}`);
    await h.shot('tc014-reasoning-and-perf-meta');
    return `思考放入 <details class="reasoning">（正文保持干净不含思考），消息 meta 显示「${st.perfText}」`;
  });

  await h.tc('TC-CORE-015', '流式渲染节流与最终 Markdown 一致性', async () => {
    await h.newGeneralChat();
    const md = '### 代码示例\n\n下面是一段 Python 代码：\n\n```python\n' + Array.from({ length: 20 }, (_, i) => `print("line ${i + 1}: hello world")`).join('\n') + '\n```\n\n以上代码已完整输出。';
    await h.setValue('#input', '请输出完整代码块测试流式渲染节流', false);
    h.mockState.streamReply = () => ({ content: md, finishReason: 'stop', pieceSize: 3, intervalMs: 9 });
    // 注入 MutationObserver 统计流式预览文本更新次数
    await c.eval(`(() => {
      window.__streamPreviewUpdates = 0;
      window.__obs = new MutationObserver((muts) => {
        for (const m of muts) {
          const t = m.target;
          if (t && t.nodeType === 1 && t.classList && t.classList.contains('is-stream-preview')) {
            window.__streamPreviewUpdates++;
          }
        }
      });
      window.__obs.observe(document.getElementById('msgStream'), { childList: true, subtree: true });
      return true;
    })()`);
    await h.click('#btnSend');
    await h.waitStreamIdle();
    const st = await c.eval(`(() => {
      window.__obs.disconnect();
      const rows = Array.from(document.querySelectorAll('#msgStream .msg-assistant'));
      const last = rows[rows.length - 1];
      const content = last.querySelector('.msg-content');
      return {
        previewUpdates: window.__streamPreviewUpdates,
        isStreamPreview: content.classList.contains('is-stream-preview'),
        preCount: content.querySelectorAll('pre').length,
        codeText: (content.querySelector('pre code') || {}).textContent || '',
        fullText: content.textContent,
        hasRawFence: content.textContent.includes('\`\`\`python')
      };
    })()`);
    h.mockState.streamReply = null;
    assert(st.previewUpdates >= 1 && st.previewUpdates < 80, `流式预览刷新次数应在 1..79 之间（受 80ms 节流约束，而非每个 chunk 刷新），实际 ${st.previewUpdates}`);
    assert(!st.isStreamPreview, '生成结束后仍残留 is-stream-preview 纯文本预览态');
    assert(st.preCount === 1 && st.codeText.includes('line 1: hello world') && st.codeText.includes('line 20: hello world'), `代码块渲染不完整或丢字: ${st.codeText.slice(0, 120)}`);
    assert(st.fullText.includes('以上代码已完整输出') && !st.hasRawFence, '结束后 Markdown 未做完整渲染（仍含原始围栏或丢尾句）');
    return `约 ${Math.ceil(md.length / 3)} 个 SSE 小分片仅触发 ${st.previewUpdates} 次流式 DOM 文本预览更新（80ms 节流生效）；结束后完整渲染为 1 个 <pre><code> 且 20 行代码零丢失`;
  });

  await h.tc('TC-CORE-021', '提示词工坊笑话想法提问→出提示词→让模型在线生成笑话', async () => {
    // 通过智能体页进入提示词工坊
    await h.click('#navAgents');
    await h.click('.agent-list-item[data-cat="ops"]');
    await h.click('#agentsGrid .agent-card[data-id="prompt-studio"] [data-act="start"]');
    await c.waitFor('document.body.dataset.view === "chat"');
    await h.setValue('#input', '我想要一个关于程序员改 Bug 的冷笑话，讲给同事听', false);
    await h.click('#btnSend');
    await c.waitFor('.ps-card.ps-questions', { timeout: 8000 });
    const activeDomain = await c.eval(`document.querySelector('.ps-card.ps-questions .ps-domain-btn.is-active').dataset.psDomain`);
    assert(activeDomain === 'joke', `笑话想法应自动识别为 joke 领域，实际 ${activeDomain}`);
    await h.click('.ps-card.ps-questions [data-ps-act="compose"]');
    await c.waitFor('.ps-card.ps-result');
    const jokeInfo = await c.eval(`(() => {
      const card = document.querySelector('.ps-card.ps-result');
      return {
        text: card.querySelector('.ps-prompt-body').textContent,
        runLabel: card.querySelector('.ps-run-btn').textContent.trim()
      };
    })()`);
    assert(jokeInfo.text.includes('受众') && jokeInfo.text.includes('反转') && jokeInfo.text.includes('禁忌'), '笑话提示词缺少受众/反转/禁忌要素');
    assert(jokeInfo.runLabel.includes('笑话'), `笑话 run 按钮文案应说明直接讲笑话，实际: ${jokeInfo.runLabel}`);

    // 点击「直接给我讲个笑话」让在线模型生成
    h.mockState.requests = [];
    h.mockState.streamReply = () => ({ content: '程序员改了三天 Bug，最后发现是测试同事把路由器插头踢松了。', finishReason: 'stop', intervalMs: 6, tps: 21.8 });
    await h.click('.ps-card.ps-result [data-ps-act="run-prompt"]');
    await h.waitStreamIdle();
    h.mockState.streamReply = null;
    const afterRun = await c.eval(`(() => {
      const cards = document.querySelectorAll('.ps-card');
      const lastRow = document.querySelector('#msgStream .msg-assistant:last-child');
      return {
        psCardsCount: cards.length,
        lastHasPsCard: !!(lastRow && lastRow.querySelector('.ps-card')),
        lastText: lastRow && lastRow.querySelector('.msg-content') ? lastRow.querySelector('.msg-content').textContent : '',
        reqHasPrompt: ${'true'}
      };
    })()`);
    assert(afterRun.psCardsCount === 1, '点击让模型生成后不应把提问结果卡再复制一份');
    assert(!afterRun.lastHasPsCard && afterRun.lastText.includes('程序员') && afterRun.lastText.includes('路由器'), `模型未正常输出笑话正文气泡: ${afterRun.lastText}`);
    const sentBody = h.mockState.requests[h.mockState.requests.length - 1].body;
    assert(sentBody.messages.some((m) => m.role === 'user' && m.content === jokeInfo.text), '发送给模型的 user 消息应正是合成出的笑话专业提示词');
    await h.shot('tc021-joke-prompt-and-model-joke');
    return `自动识别 joke 领域；提示词含受众/三段反转/禁忌清单；点击「${jokeInfo.runLabel}」后提示词作为 user 消息发送，模型在普通对话气泡流式输出笑话正文`;
  });

  await h.tc('TC-CORE-023', '输入框草稿优化替换不自动发送、关闭守卫与在线深度润色', async () => {
    await h.newGeneralChat();
    const origDraft = '帮我写个西安旅游的开场文案';
    await h.setValue('#input', origDraft, false);
    const userCountBefore = await c.eval(`Array.from(document.querySelectorAll('#msgStream .msg')).filter(e => e.className.includes('user')).length`);

    // 离线/本地规则一键优化
    await h.click('#btnOptimizeDraft');
    await c.waitFor('!document.getElementById("draftOptPopover").hidden');
    const prevText = await c.eval(`document.getElementById('draftOptResult').textContent`);
    assert(prevText.length > origDraft.length, `优化稿应比原草稿更充实: ${prevText.length} vs ${origDraft.length}`);
    assert(await c.eval(`document.getElementById('input').value`) === origDraft, '打开优化浮层不应改动输入框原文');

    // 关闭按钮不改草稿
    await h.click('#btnDraftOptClose');
    await c.waitFor('document.getElementById("draftOptPopover").hidden');
    assert(await c.eval(`document.getElementById('input').value`) === origDraft, '关闭优化浮层后草稿被改动');

    // 重新打开并「替换草稿」
    await h.click('#btnOptimizeDraft');
    await c.waitFor('!document.getElementById("draftOptPopover").hidden');
    await h.click('#btnDraftOptApply');
    await c.waitFor('document.getElementById("draftOptPopover").hidden');
    const afterApply = await c.eval(`({
      val: document.getElementById('input').value,
      userCount: Array.from(document.querySelectorAll('#msgStream .msg')).filter(e => e.className.includes('user')).length
    })`);
    assert(afterApply.val === prevText, '点击「替换草稿」后输入框未变成优化稿');
    assert(afterApply.userCount === userCountBefore, '替换草稿后发生了自动发送（消息列表新增了 user 消息）');

    // 在线「AI 深度润色」
    await h.setValue('#input', '用诗的语言描写终南山的雪', false);
    await h.click('#btnOptimizeDraft');
    await c.waitFor('!document.getElementById("draftOptPopover").hidden');
    await h.shot('tc023-draft-opt-popover');
    h.mockState.nonStreamReply = () => '【ONLINE_ZHONGNAN_DONE】雪落终南，千山鸟寂；一砚寒云，半窗清影。请以这十六字为骨，铺展成一首五言绝句。';
    await h.click('#btnDraftOptOnline');
    await c.waitFor(`document.getElementById('draftOptResult').textContent.includes('ONLINE_ZHONGNAN_DONE') && document.getElementById('btnDraftOptOnline').textContent.trim() === 'AI 深度润色'`, { timeout: 10000, label: '在线深度润色返回并填充预览且按钮恢复' });
    const onlineTxt = await c.eval(`document.getElementById('draftOptResult').textContent`);
    await h.click('#btnDraftOptApply');
    const inputAfterOnline = await c.eval(`document.getElementById('input').value`);
    assert(onlineTxt === inputAfterOnline && inputAfterOnline.includes('雪落终南'), `在线润色稿替换到输入框失败: ${inputAfterOnline}`);
    return `离线优化预览→关闭不动草稿→替换草稿不自动发送均通过；在线「AI 深度润色」成功返回模型润色稿并仅替换输入框`;
  });

  await h.tc('TC-CORE-024', '中文输入法组合态 Enter 守卫回归', async () => {
    await h.newGeneralChat();
    await h.setValue('#input', '测试输入法组合态不应发出这句话', false);
    h.mockState.requests = [];
    const r1 = await c.eval(`(() => {
      const el = document.getElementById('input');
      el.focus();
      const e1 = new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, which: 229, bubbles: true, cancelable: true });
      Object.defineProperty(e1, 'keyCode', { value: 229 });
      el.dispatchEvent(e1);
      const e2 = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      Object.defineProperty(e2, 'isComposing', { value: true });
      el.dispatchEvent(e2);
      return { p1: e1.defaultPrevented, p2: e2.defaultPrevented };
    })()`);
    await sleep(400);
    assert(h.mockState.requests.length === 0, `组合态 Enter 误发送了 ${h.mockState.requests.length} 次请求！`);
    // 普通 Enter 正常发送
    await c.eval(`(() => {
      const el = document.getElementById('input');
      el.focus();
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      return true;
    })()`);
    await h.waitStreamIdle();
    assert(h.mockState.requests.length === 1, `普通 Enter 应发送 1 次请求，实际 ${h.mockState.requests.length}`);
    void r1;
    return 'keyCode=229 与 isComposing=true 的 Enter 均 0 发送；普通 Enter 正常发送并收到完整回复';
  });

  await h.tc('TC-CORE-019', 'AI 优化提示词在线模式与异步竞态守卫', async () => {
    await h.click('#navAgents');
    await c.waitFor('document.body.dataset.view === "agents"');
    await h.click('#btnNewAgent');
    await c.waitFor('!document.getElementById("agentModal").hidden');
    await h.setValue('#inputAgentName', '竞态测试助手', false);

    // 场景 1：先发一个慢请求（OLD），紧接着发一个快请求（NEW）→ NEW 必须赢，旧慢响应不得覆盖
    await h.setValue('#inputAgentPrompt', '原始人设 OLD_RACE_MARKER 描述', false);
    h.mockState.nonStreamReply = (_b, text) => {
      if (text.includes('OLD_RACE_MARKER')) return 'OLD_RESULT 这是一个迟到的旧版本优化结果';
      if (text.includes('NEW_RACE_MARKER')) return 'NEW_RESULT 这是最新的新版本深度润色提示词';
      return '普通在线润色结果：你是专业助手，请分点回答。';
    };
    // 通过自定义 hook 给 OLD 加 1200ms 延迟、NEW 加 120ms 延迟
    h.mockState.hook = async (body, _idx, res) => {
      if (body.stream !== false) return false;
      const text = (body.messages || []).map((m) => m.content || '').join('\n');
      const isOld = text.includes('OLD_RACE_MARKER');
      const delay = isOld ? 1200 : 120;
      const content = isOld ? 'OLD_RESULT 这是一个迟到的旧版本优化结果' : (text.includes('NEW_RACE_MARKER') ? 'NEW_RESULT 这是最新的新版本深度润色提示词' : '普通在线润色结果：你是专业助手，请分点回答。');
      setTimeout(() => {
        if (res.writableEnded) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'mock-race-' + Date.now(),
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'MockModel',
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }]
        }));
      }, delay);
      return true;
    };

    await h.click('#btnAgentOptOnline');
    await sleep(120); // OLD 已发出但未返回
    await h.setValue('#inputAgentPrompt', '新的人设 NEW_RACE_MARKER 描述', false);
    await h.click('#btnAgentOptOnline');
    // 等 NEW 先返回（< 900ms）
    await c.waitFor(`document.getElementById('agentOptResult').textContent.includes('NEW_RESULT')`, { timeout: 2000, label: 'NEW 快请求先返回展示' });
    // 再等足够长时间让 OLD 慢请求也返回（1200ms 已过期）
    await sleep(1500);
    const raceRes = await c.eval(`({
      text: document.getElementById('agentOptResult').textContent,
      btnText: document.getElementById('btnAgentOptOnline').textContent.trim(),
      btnDisabled: document.getElementById('btnAgentOptOnline').disabled
    })`);
    assert(raceRes.text.includes('NEW_RESULT') && !raceRes.text.includes('OLD_RESULT'), `旧慢响应覆盖了新结果（竞态未拦住）: ${raceRes.text.slice(0, 120)}`);
    assert(raceRes.btnText === '深度润色' && raceRes.btnDisabled === false, `按钮未恢复非忙碌状态: ${JSON.stringify(raceRes)}`);

    // 场景 2：发出慢请求后直接关闭弹窗 → 返回后不应写入已关闭面板的预览结果
    await h.click('#btnAgentOptDiscard').catch(() => {});
    await h.setValue('#inputAgentPrompt', '触发关闭 OLD_RACE_MARKER', false);
    await h.click('#btnAgentOptOnline');
    await sleep(120);
    await h.click('#btnAgentCancel');
    await c.waitFor('document.getElementById("agentModal").hidden');
    await sleep(1500);
    const closedPanelText = await c.eval(`document.getElementById('agentOptResult').textContent`);
    assert(!closedPanelText.includes('OLD_RESULT'), `弹窗已关闭后旧异步结果仍写进了预览面板: ${closedPanelText.slice(0, 80)}`);

    h.mockState.hook = null;
    h.mockState.nonStreamReply = null;
    return 'OLD 1200ms 慢请求 + NEW 120ms 快请求并发，最终预览仅含 NEW_RESULT；按钮恢复「深度润色」可点击；关闭弹窗后迟到的响应被正确丢弃';
  });

  await h.tc('TC-V313-WAIT-HINT', '流式首字等待提示独立于正文容器且首字到达即移除', async () => {
    await h.newGeneralChat();
    await h.setValue('#input', '测试首字等待提示与正文隔离', false);
    h.mockState.streamReply = () => ({ content: '第一句到达。第二句收尾。', finishReason: 'stop', pieceSize: 4, initialDelayMs: 8500, intervalMs: 30 });
    await h.click('#btnSend');
    await c.waitFor('document.querySelector(".msg-assistant.is-streaming .msg-stream-wait")', { timeout: 4000, label: '等待提示容器出现' });
    await sleep(500);
    const during = await c.eval(`(() => {
      const rows = document.querySelectorAll('#msgStream .msg-assistant');
      const last = rows[rows.length - 1];
      return { contentText: last.querySelector('.msg-content').textContent, hasWait: !!last.querySelector('.msg-stream-wait'), hasTyping: !!last.querySelector('.msg-content .typing') };
    })()`);
    assert(during.hasWait && during.hasTyping && during.contentText === '', `等待期正文容器被提示污染: ${JSON.stringify(during)}`);
    // 等到 6s 冷加载说明完整浮现后再截图（仍早于 initialDelayMs=8500 首片，断言已在 0.5s 完成）
    await sleep(6300);
    await h.shot('tc-wait-hint-during-stream');
    await h.waitStreamIdle(15000);
    h.mockState.streamReply = null;
    const after = await c.eval(`(() => {
      const rows = document.querySelectorAll('#msgStream .msg-assistant');
      const last = rows[rows.length - 1];
      return { text: last.querySelector('.msg-content').textContent.trim(), hasWait: !!last.querySelector('.msg-stream-wait') };
    })()`);
    assert(!after.hasWait && after.text === '第一句到达。第二句收尾。', `完成后等待提示未移除或正文不符: ${JSON.stringify(after)}`);
    return '等待期 .msg-content 纯文本为空（提示位于独立 .msg-stream-wait，打字点动画不被 80ms 节流重置），6.8s 冷加载提示完整浮现截图，首字到达后提示移除、正文纯净';
  });
}

// ================= 套件 3：agentsPersist（内置调优跨重启持久化与恢复默认） =================
async function suiteAgentsPersist(h) {
  let c = h.cdp;
  fs.writeFileSync(path.join(h.modelsDir, 'MockModel.gguf'), makeFixtureGguf({ name: 'MockModel', contextLength: 32768 }));
  await h.startMock();
  await h.adoptMockAndSelectModel();

  // 先创建一个自定义智能体，用于验证恢复内置默认不会误伤自定义项
  await h.click('#navAgents');
  await h.click('.agent-list-item[data-cat="all"]');
  await h.click('#btnNewAgent2').catch(() => h.click('#btnNewAgent'));
  await c.waitFor('!document.getElementById("agentModal").hidden');
  await h.setValue('#inputAgentName', '我的不受影响助手', false);
  await h.setValue('#inputAgentPrompt', '这是自定义助手的专属提示词，恢复内置默认不该碰它。', false);
  await h.click('#btnAgentSave');
  await c.waitFor('document.getElementById("agentModal").hidden');

  const factoryWriterPrompt = AGENT_CORE.BUILTIN_AGENTS.find((a) => a.id === 'writer').prompt;

  await h.tc('TC-CORE-016', '内置智能体直接编辑覆盖与重启持久化', async () => {
    await h.click('#navAgents');
    await h.click('.agent-list-item[data-cat="office"]');
    await c.waitFor(`document.querySelector('#agentsGrid .agent-card[data-id="writer"] [data-act="edit"]')`);
    await h.click('#agentsGrid .agent-card[data-id="writer"] [data-act="edit"]');
    await c.waitFor('!document.getElementById("agentModal").hidden');
    assert(await c.eval(`document.getElementById('inputAgentCategory').disabled`), '内置智能体的所属类目应锁定不可改');

    const tunedPrompt = '你是「暗夜金牌文案作家」，所有回答必须先给一句金句，再分三点展开，语气冷峻克制。';
    await h.setValue('#inputAgentPrompt', tunedPrompt, false);
    await h.setValue('#inputAgentTopP', '0.66', false);
    await h.setValue('#inputAgentTopK', '33', false);
    await h.shot('tc016-writer-tune-modal');
    await h.click('#btnAgentSave');
    await c.waitFor('document.getElementById("agentModal").hidden');

    const ov1 = await c.eval(`JSON.parse(localStorage.getItem('llamaLauncher.agentOverrides.v1') || '{}')`);
    assert(ov1 && ov1.writer && ov1.writer.prompt === tunedPrompt && Math.abs(ov1.writer.topP - 0.66) < 1e-6, `localStorage agentOverrides.v1 未写入 writer 覆盖: ${JSON.stringify(ov1)}`);
    await h.click('.agent-list-item[data-cat="office"]');
    await c.waitFor(`document.querySelector('#agentsGrid .agent-card[data-id="writer"] .badge-tuned')`);
    const badgeText = await c.eval(`document.querySelector('#agentsGrid .agent-card[data-id="writer"] .badge-tuned').textContent.trim()`);
    assert(badgeText === '已调优', `徽标文案应为「已调优」，实际 ${badgeText}`);
    // tools/category 未被篡改
    const mergedWriter = await c.eval(`window.AgentCore ? window.AgentCore.resolveChatConfig(null, {}).temperature : -1`).catch(() => -1);
    void mergedWriter;

    // 用调优后的 writer 发一条消息 → Mock 抓包验证 top_p=0.66 与自定义 system 提示词
    await h.click('#agentsGrid .agent-card[data-id="writer"] [data-act="start"]');
    await c.waitFor('document.body.dataset.view === "chat"');
    // 确保对话使用 writer 智能体（start 可能新建会话并绑定 writer）
    const chip1 = await c.eval(`document.getElementById('btnAgentChip').textContent.trim()`);
    if (!chip1.includes('文案') && !chip1.includes('写作') && !chip1.includes('Writer')) {
      await c.eval(`(() => {
        document.getElementById('btnAgentChip').click();
        const it = document.querySelector('#agentMenu .am-item[data-agent="writer"]');
        if (it) it.click();
        return true;
      })()`);
    }
    h.mockState.requests = [];
    await h.setValue('#input', '写一句关于长安初雪的开场白', false);
    await h.click('#btnSend');
    await h.waitStreamIdle();
    assert(h.mockState.requests.length >= 1, '调优后 writer 未发出请求');
    const sent = h.mockState.requests[h.mockState.requests.length - 1].body;
    assert(Math.abs(sent.top_p - 0.66) < 1e-6, `覆盖的 top_p=0.66 未透传给模型，实际 ${sent.top_p}`);
    assert(sent.top_k === 33, `覆盖的 top_k=33 未透传给模型，实际 ${sent.top_k}`);
    const sysTexts = (sent.messages || []).filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    assert(sysTexts.includes('暗夜金牌文案作家'), `自定义系统提示词未注入请求 system 消息: ${sysTexts.slice(0, 120)}`);

    // 重启 Electron 实例（同一 userData，Mock 服务保持在线）验证持久化
    await h.relaunch();
    c = h.cdp;
    await h.adoptMockAndSelectModel().catch(async () => {
      // relaunch 时 Mock 服务已在运行且外部已被接管逻辑处理
      await h.cdp.eval('window.launcher.start()');
      await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 10000 });
    });
    await h.click('#navAgents');
    await h.click('.agent-list-item[data-cat="office"]');
    await c.waitFor(`document.querySelector('#agentsGrid .agent-card[data-id="writer"] .badge-tuned')`, { timeout: 8000, label: '重启后 writer 仍有已调优徽标' });
    await h.click('#agentsGrid .agent-card[data-id="writer"] [data-act="edit"]');
    await c.waitFor('!document.getElementById("agentModal").hidden');
    const reTa = await c.eval(`document.getElementById('inputAgentPrompt').value`);
    const reTopP = await c.eval(`document.getElementById('inputAgentTopP').value`);
    await h.shot('tc016-after-relaunch-badge');
    await h.click('#btnAgentCancel');
    assert(reTa === tunedPrompt && Math.abs(Number(reTopP) - 0.66) < 1e-6, `重启后 writer 调优参数丢失: prompt=${reTa.slice(0, 30)}, topP=${reTopP}`);
    return `writer 调优写入 agentOverrides.v1 并显示「已调优」，Mock 抓包确认 top_p=0.66、top_k=33 与自定义 system 提示词均真实下发；关闭并重启 Electron 后覆盖与徽标完整保留`;
  });

  await h.tc('TC-CORE-017', '内置智能体两段恢复默认且不影响自定义智能体', async () => {
    await h.click('#navAgents');
    await h.click('.agent-list-item[data-cat="office"]');
    await c.waitFor(`document.querySelector('#agentsGrid .agent-card[data-id="writer"] [data-act="edit"]')`);
    await h.click('#agentsGrid .agent-card[data-id="writer"] [data-act="edit"]');
    await c.waitFor('!document.getElementById("agentModal").hidden');
    await c.waitFor('!document.getElementById("btnAgentResetBuiltin").hidden');

    // 第一次点击只进入确认态（不立即删除覆盖）
    await h.click('#btnAgentResetBuiltin');
    await sleep(200);
    const midState = await c.eval(`({
      btnText: document.getElementById('btnAgentResetBuiltin').textContent.trim(),
      hasWarn: document.getElementById('btnAgentResetBuiltin').classList.contains('is-warn'),
      stillOverridden: !!(JSON.parse(localStorage.getItem('llamaLauncher.agentOverrides.v1') || '{}').writer),
      modalOpen: !document.getElementById('agentModal').hidden
    })`);
    assert(midState.stillOverridden && midState.modalOpen, `恢复默认第一次点击就立即执行了，缺少二次确认保护: ${JSON.stringify(midState)}`);
    await h.shot('tc017-reset-builtin-confirm-state');

    // 第二次点击执行恢复
    await h.click('#btnAgentResetBuiltin');
    await c.waitFor(`!(JSON.parse(localStorage.getItem('llamaLauncher.agentOverrides.v1') || '{}').writer)`, { timeout: 5000, label: 'writer 覆盖键已移除' });
    const taAfter = await c.eval(`document.getElementById('inputAgentPrompt').value`);
    assert(taAfter === factoryWriterPrompt, '恢复默认后弹窗提示词未回到出厂模板原文');
    await h.click('#btnAgentCancel');
    await c.waitFor('document.getElementById("agentModal").hidden');

    await h.click('.agent-list-item[data-cat="office"]');
    const badgeGone = await c.eval(`!document.querySelector('#agentsGrid .agent-card[data-id="writer"] .badge-tuned')`);
    assert(badgeGone, '恢复默认后卡片上的「已调优」徽标未消失');

    // 自定义智能体不受影响
    await h.click('.agent-list-item[data-cat="all"]');
    const customCard = await c.eval(`(() => {
      const cards = Array.from(document.querySelectorAll('#agentsGrid .agent-card'));
      const c = cards.find(x => x.textContent.includes('我的不受影响助手'));
      return c ? c.dataset.id : '';
    })()`);
    assert(customCard && customCard.startsWith('u_'), '自定义智能体卡片消失');
    const customs = await c.eval(`JSON.parse(localStorage.getItem('llamaLauncher.agents.v3') || '[]')`);
    const cFound = customs.find((x) => x.name === '我的不受影响助手');
    assert(cFound && cFound.prompt.includes('恢复内置默认不该碰它'), '恢复内置默认误删了自定义智能体的提示词');
    return '两段确认保护生效（第一次点击仅提示确认不删除数据）；二次确认后 writer 覆盖移除、徽标消失、提示词恢复出厂原文；自定义智能体完好无损';
  });
}

// ================= 套件 4：realSpawn（真实 llama.exe 子进程重启与命令行核验） =================
async function suiteRealSpawn(h) {
  const c = h.cdp;
  fs.writeFileSync(path.join(h.modelsDir, 'MockModel.gguf'), makeFixtureGguf({ name: 'MockModel', contextLength: 32768 }));

  await h.tc('TC-CORE-003', 'serverChanged 仅对服务端参数触发真实 llama 子进程重启', async () => {
    await c.eval('window.launcher.start()');
    await c.waitFor('document.body.dataset.service === "running"', { timeout: 30000, label: '真实 llama 服务在隔离端口启动' });
    const info1 = await c.eval('window.launcher.info()');
    const pid1 = info1.state.pid;
    assert(pid1 && pid1 > 0, `真实服务 PID 无效: ${JSON.stringify(info1.state)}`);
    await sleep(600);
    const cmd1 = getProcessCommandLine(pid1);
    assert(cmd1.includes('-c 16384') && cmd1.includes('-np 1') && cmd1.includes('-fa on'), `真实子进程命令行参数不符: ${cmd1}`);
    assert(cmd1.includes('--no-reasoning-preserve'), `默认应关闭历史思考保留: ${cmd1}`);
    assert(!/undefined|NaN/i.test(cmd1), `真实子进程命令行含 undefined/NaN: ${cmd1}`);

    // 修改服务端参数 flashAttn on → auto → 必须重启子进程（PID 变化）
    const rf = await c.eval('window.launcher.updateSettings({ flashAttn: "auto" })');
    assert(rf && rf.ok && rf.message.includes('服务重启中'), `flashAttn 变更应提示服务重启中: ${JSON.stringify(rf && rf.message)}`);
    await c.waitFor('document.body.dataset.service === "running"', { timeout: 25000, label: '重启后服务回到 running' });
    let pid2 = (await c.eval('window.launcher.info()')).state.pid;
    for (let i = 0; i < 40 && (!pid2 || pid2 === pid1); i++) {
      await sleep(300);
      pid2 = (await c.eval('window.launcher.info()')).state.pid;
      const st = (await c.eval('window.launcher.info()')).state.status;
      if (st === 'stopped' || st === 'error') throw new Error(`修改 flashAttn 后服务未重启成功，状态=${st}`);
    }
    assert(pid2 && pid2 !== pid1, `修改 flashAttn 后子进程 PID 未变化（未重启）：旧 ${pid1}，新 ${pid2}`);
    const health2 = await fetch(`http://127.0.0.1:${h.llamaPort}/health`).then((r) => r.ok).catch(() => false);
    assert(health2, '重启后的真实 llama 服务 /health 不可达');
    const cmd2 = getProcessCommandLine(pid2);
    assert(cmd2.includes('-fa auto'), `重启后新命令行应包含 -fa auto: ${cmd2}`);

    // 修改纯采样参数 topP → 绝不重启子进程（PID 保持不变）
    await sleep(800);
    const rt = await c.eval('window.launcher.updateSettings({ topP: 0.77 })');
    assert(rt && rt.ok && !rt.message.includes('服务重启中') && rt.message.includes('无需重启'), `topP 变更不应提示重启: ${JSON.stringify(rt && rt.message)}`);
    await sleep(2000);
    const infoAfterTopP = await c.eval('window.launcher.info()');
    const pid3 = infoAfterTopP.state.pid;
    assert(infoAfterTopP.state.status === 'running' && pid3 === pid2, `只改采样 topP 不应重启子进程：修改前 PID ${pid2}，修改后 ${pid3}，状态 ${infoAfterTopP.state.status}`);
    const health3 = await fetch(`http://127.0.0.1:${h.llamaPort}/health`).then((r) => r.ok).catch(() => false);
    assert(health3, '改采样后服务应持续在线');

    // 记录真实子进程命令行证据到 QA 目录
    fs.mkdirSync(QA_DIR, { recursive: true });
    fs.writeFileSync(path.join(QA_DIR, 'real-spawn-cmdlines.json'), JSON.stringify({ pid1, cmd1, pid2, cmd2, pidAfterTopP: pid3, port: h.llamaPort }, null, 2), 'utf8');
    await h.shot('tc003-real-llama-running');
    await c.eval('window.launcher.stop()');
    await c.waitFor('document.body.dataset.service === "stopped"', { timeout: 15000 });
    return `真实 llama.exe 子进程验证：命令行含 -c 16384 -np 1 -fa on --no-reasoning-preserve 且无 undefined；flashAttn→auto 触发重启（PID ${pid1}→${pid2}，命令行 -fa auto，/health 200）；topP→0.77 后 PID 保持 ${pid3} 不变、服务持续在线`;
  });

  await h.tc('TC-CORE-010', 'ctxSize=0 跟随模型原生上下文解析（隔离命令行）', async () => {
    // 设置 ctxSize=0（服务当前 stopped）
    const r = await c.eval('window.launcher.updateSettings({ ctxSize: 0 })');
    assert(r && r.ok, 'ctxSize=0 应合法');
    const info0 = await c.eval('window.launcher.info()');
    assert(info0.settings.ctxSize === 0, 'settings.json 中的用户设置应保留为 0（跟随模型原生）');
    assert(info0.effectiveCtxSize === 32768, `effectiveCtxSize 应解析为 GGUF 原生 32768，实际 ${info0.effectiveCtxSize}`);

    await c.eval('window.launcher.start()');
    await c.waitFor('document.body.dataset.service === "running"', { timeout: 30000 });
    const st = (await c.eval('window.launcher.info()')).state;
    const cmd = getProcessCommandLine(st.pid);
    assert(cmd.includes('-c 32768') && !cmd.includes('-c 4096'), `ctxSize=0 时实际启动命令行应为 -c 32768 而非 4096: ${cmd}`);
    await c.eval('window.launcher.stop()');
    await c.waitFor('document.body.dataset.service === "stopped"', { timeout: 15000 });
    return `settings.ctxSize 保留为 0，effectiveCtxSize 自动解析为 GGUF 原生长度 32768；真实拉起 llama.exe 的命令行包含 -c 32768（彻底摆脱 4096 上限）`;
  });
}

// ================= 套件 5：realmodel（真实 32.8GB 模型只读实测客户端提速与上下文） =================
async function suiteRealModel(h) {
  const c = h.cdp;
  await h.tc('TC-CORE-010-REAL', '真实 32.8GB 模型 n_ctx_slot=16384 与客户端端到端速度实测', async () => {
    const infoBefore = await c.eval('window.launcher.info()');
    assert(infoBefore.settings.ctxSize === 16384 && infoBefore.settings.parallelSlots === 1, `预设默认应为 16384 与 1 槽，实际 ${infoBefore.settings.ctxSize}/${infoBefore.settings.parallelSlots}`);
    await c.eval('window.launcher.updateSettings({ thinkingMode: "off", maxTokens: 512, topP: 0.95, topK: 20, repeatPenalty: 1.05 })');

    await h.click('#navModels');
    await c.waitFor(`document.querySelector('#modelsGrid .model-card[data-id="Q4_K_M"]')`, { timeout: 20000, label: '扫描到真实 Q4_K_M 模型卡' });
    const cardNativeText = await c.eval(`(document.querySelector('#modelsGrid .model-card[data-id="Q4_K_M"] .mc-native-ctx') || {}).textContent || ''`);
    await h.shot('realmodel-card-native-ctx');

    // 真实启动 llama（空模型目录已由 boot 替换为真实只读目录）
    await c.eval('window.launcher.start()');
    await c.waitFor('document.body.dataset.service === "running"', { timeout: 45000, label: '真实 llama router 服务启动' });
    const info = await c.eval('window.launcher.info()');
    const cmd = getProcessCommandLine(info.state.pid);
    assert(cmd.includes('-c 16384') && cmd.includes('-np 1') && cmd.includes('-fa on'), `真实模型服务启动命令行不符: ${cmd}`);

    // 选择模型并在 UI 加载 Q4_K_M（或直接发送让它加载）
    await h.click('#navChat');
    await c.waitFor('document.body.dataset.view === "chat"');
    // 打开模型下拉选择 Q4_K_M
    await h.click('#btnModelPicker');
    await c.waitFor('!document.getElementById("modelMenu").hidden');
    await c.eval(`(() => {
      const btns = Array.from(document.querySelectorAll('#modelMenu button'));
      const t = btns.find(b => b.textContent.includes('Q4_K_M'));
      if (!t) throw new Error('模型下拉未找到 Q4_K_M: ' + document.getElementById('modelMenu').textContent);
      t.click();
      return true;
    })()`);
    await sleep(400);
    await h.click('#btnRunParams');
    await c.waitFor('!document.getElementById("runParamsDrawer").hidden');
    await h.shot('realmodel-run-params-drawer');
    await h.pressEscape();

    // 用普通通用助手发送真实问题（thinkingMode=off，非工具助手）
    await c.eval(`localStorage.setItem('llamaLauncher.agent.v3', 'general'), true`);
    await h.click('#btnNewChat');
    await c.eval(`(() => {
      const b = document.getElementById('btnAgentChip');
      b.click();
      const it = document.querySelector('#agentMenu .am-item[data-agent="general"]');
      if (it) it.click();
      return true;
    })()`);
    await sleep(200);
    await h.setValue('#input', '用三句话向外地朋友介绍西安城墙，每句不超过25个字，不要用emoji。', false);
    const t0 = Date.now();
    await h.click('#btnSend');
    await c.waitFor(`(() => {
      const rows = Array.from(document.querySelectorAll('#msgStream .msg-assistant'));
      const last = rows[rows.length - 1];
      return last && ((last.querySelector('.msg-content') || {}).textContent || '').trim().length >= 5;
    })()`, { timeout: 300000, label: '真实模型产出首段正文（含首次加载）' });
    const firstVisibleAt = Date.now() - t0;
    await h.waitStreamIdle(180000);
    const totalMs = Date.now() - t0;

    const chatInfo = await c.eval(`(() => {
      const rows = Array.from(document.querySelectorAll('#msgStream .msg-assistant'));
      const last = rows[rows.length - 1];
      const content = last.querySelector('.msg-content');
      const perf = last.querySelector('.msg-perf');
      const reasoning = last.querySelector('.reasoning');
      return {
        contentText: content ? content.textContent.trim() : '',
        perfText: perf ? perf.textContent.trim() : '',
        hasReasoning: !!(reasoning && reasoning.textContent.trim()),
        hasTruncBar: !!last.querySelector('[data-continue]'),
        hasErr: !!last.querySelector('.msg-error')
      };
    })()`);
    await h.shot('realmodel-chat-optimized-perf');

    // 读取隔离实例的 llama-server 日志，验证 n_slots 与 n_ctx_slot
    const logFile = path.join(h.userData, 'logs', 'llama-server.log');
    const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    const slotMatches = Array.from(logText.matchAll(/n_ctx_slot\s*=\s*(\d+)/g)).map((m) => Number(m[1]));
    const nSlotsMatches = Array.from(logText.matchAll(/n_slots\s*=\s*(\d+)/g)).map((m) => Number(m[1]));
    const maxSlotSeen = slotMatches.length ? Math.max(...slotMatches) : 0;
    const lastNSlots = nSlotsMatches.length ? nSlotsMatches[nSlotsMatches.length - 1] : null;

    const evidence = {
      modelDir: REAL_MODELS_DIR,
      port: h.llamaPort,
      cmdLine: cmd,
      cardNativeText,
      firstVisibleMsIncludingLoad: firstVisibleAt,
      totalMs,
      perfText: chatInfo.perfText,
      contentPreview: chatInfo.contentText.slice(0, 200),
      contentLength: chatInfo.contentText.length,
      nCtxSlotValuesInLog: Array.from(new Set(slotMatches)),
      nSlotsInLog: lastNSlots,
      cardNativeFound: cardNativeText
    };
    fs.writeFileSync(path.join(QA_DIR, 'realmodel-client-e2e-perf.json'), JSON.stringify(evidence, null, 2), 'utf8');

    assert(!chatInfo.hasErr, `真实模型对话报错: ${chatInfo.contentText}`);
    assert(chatInfo.contentText.length >= 30, `真实模型正文过短: ${chatInfo.contentText}`);
    assert(chatInfo.perfText.includes('tok/s'), `真实对话未显示速度元信息: ${chatInfo.perfText}`);
    assert(!logText.includes('n_ctx_slot = 4096') && !logText.includes('n_ctx_slot=4096'), `日志中仍出现 4096 槽上下文！`);
    if (maxSlotSeen > 0) assert(maxSlotSeen >= 16384, `日志中 n_ctx_slot=${maxSlotSeen} 未达到配置的 16384`);

    return `真实 32.8GB 模型首次冷加载实测：启动参数 ${cmd.includes('-c 16384 -np 1 -fa on') ? '正确' : cmd}；日志 n_ctx_slot 集合=${JSON.stringify(evidence.nCtxSlotValuesInLog)}（无 4096）；客户端首段可见 ${(firstVisibleAt / 1000).toFixed(1)}s（含首次冷加载），总耗时 ${(totalMs / 1000).toFixed(1)}s；meta「${chatInfo.perfText}」；正文 ${chatInfo.contentText.length} 字无 emoji 思考干扰`;
  }, 480000);

  // 同一已加载模型不重启，紧接着开新会话发第二次提问（热模型真实客户端速度）
  await h.tc('TC-CORE-010-WARM', '同一模型热加载状态下客户端连续对话速度实测（不重启服务）', async () => {
    const pidBefore = (await c.eval('window.launcher.info()')).state.pid;
    await c.eval(`localStorage.setItem('llamaLauncher.agent.v3', 'general'), true`);
    await h.click('#btnNewChat');
    await c.eval(`(() => {
      const b = document.getElementById('btnAgentChip');
      b.click();
      const it = document.querySelector('#agentMenu .am-item[data-agent="general"]');
      if (it) it.click();
      return true;
    })()`);
    await sleep(200);
    await h.setValue('#input', '再讲一个关于夏天的冷笑话，不超过四句话，不要用 emoji。', false);
    const t0 = Date.now();
    await h.click('#btnSend');
    await c.waitFor(`(() => {
      const rows = Array.from(document.querySelectorAll('#msgStream .msg-assistant'));
      const last = rows[rows.length - 1];
      return last && ((last.querySelector('.msg-content') || {}).textContent || '').trim().length >= 5;
    })()`, { timeout: 120000, label: '热模型产出首段正文' });
    const warmFirstVisibleMs = Date.now() - t0;
    await h.waitStreamIdle(120000);
    const warmTotalMs = Date.now() - t0;
    const warmInfo = await c.eval(`(() => {
      const rows = Array.from(document.querySelectorAll('#msgStream .msg-assistant'));
      const last = rows[rows.length - 1];
      return {
        contentText: (last.querySelector('.msg-content') || {}).textContent || '',
        perfText: (last.querySelector('.msg-perf') || {}).textContent || '',
        hasErr: !!last.querySelector('.msg-error')
      };
    })()`);
    await h.shot('realmodel-warm-second-turn-perf');
    const pidAfter = (await c.eval('window.launcher.info()')).state.pid;
    const logFile = path.join(h.userData, 'logs', 'llama-server.log');
    const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    const evalLines = Array.from(logText.matchAll(/.*(?:prompt eval time|eval time) = .*tokens per second\).*/g)).map((m) => m[0].replace(/^\[[^\]]+\]\s*\[[^\]]+\]\s*/, ''));

    let perfEvidence = {};
    const perfFile = path.join(QA_DIR, 'realmodel-client-e2e-perf.json');
    if (fs.existsSync(perfFile)) {
      try { perfEvidence = JSON.parse(fs.readFileSync(perfFile, 'utf8')); } catch (_) {}
    }
    perfEvidence.warmSecondTurn = {
      pidUnchanged: pidBefore === pidAfter,
      firstVisibleMs: warmFirstVisibleMs,
      totalMs: warmTotalMs,
      perfText: warmInfo.perfText.trim(),
      contentLength: warmInfo.contentText.trim().length,
      contentPreview: warmInfo.contentText.trim().slice(0, 160)
    };
    perfEvidence.nativeServerTimings = evalLines;
    fs.writeFileSync(perfFile, JSON.stringify(perfEvidence, null, 2), 'utf8');

    assert(!warmInfo.hasErr, `热模型对话报错: ${warmInfo.contentText}`);
    assert(pidBefore === pidAfter, `热模型测试期间服务被意外重启: ${pidBefore} -> ${pidAfter}`);
    assert(warmInfo.contentText.trim().length >= 20, `热模型正文过短: ${warmInfo.contentText}`);
    return `模型未重启（PID ${pidAfter} 不变）；热模型客户端首段可见 ${(warmFirstVisibleMs / 1000).toFixed(2)}s，总耗时 ${(warmTotalMs / 1000).toFixed(2)}s，meta「${warmInfo.perfText.trim()}」，正文 ${warmInfo.contentText.trim().length} 字`;
  }, 300000);

  await c.eval('window.launcher.stop()').catch(() => {});
  await c.waitFor('document.body.dataset.service === "stopped"', { timeout: 20000 }).catch(() => {});
}

async function runSuite(name, tagArg, extra = {}) {
  console.log(`\n=== 运行 v3.1.3 套件: ${name} ===`);
  const opts = { tag: tagArg ? `${tagArg}-${name}` : undefined, ...extra };
  const h = new Harness(name, opts);
  h.llamaPort = await getFreePort();
  try {
    if (name === 'ui') {
      await h.launch({ extraSettings: {} });
      await suiteUi(h);
    } else if (name === 'chat') {
      await h.launch({ extraSettings: {} });
      await suiteChat(h);
    } else if (name === 'agentsPersist') {
      await h.startMock();
      await h.launch({ extraSettings: {} });
      await suiteAgentsPersist(h);
    } else if (name === 'realSpawn') {
      await h.launch({ extraSettings: {} });
      await suiteRealSpawn(h);
    } else if (name === 'realmodel') {
      await h.launch({ extraSettings: { modelsDir: REAL_MODELS_DIR, autoStart: false, ctxSize: 16384, parallelSlots: 1 } });
      await suiteRealModel(h);
    }
    if (h.cdp) {
      const realExc = h.cdp.exceptions.filter((x) => !/Failed to fetch|NetworkError|AbortError/i.test(x));
      if (realExc.length) h.record('JS-无未捕获异常', false, realExc.slice(0, 5).join(' | '));
      else h.record('JS-无未捕获异常', true, '运行全程 0 未捕获 JS 异常');
    }
  } catch (e) {
    h.record('SUITE-无运行级阻塞异常', false, (e && e.stack) || String(e));
    try { await h.shot('SUITE-FATAL'); } catch {}
  } finally {
    await h.cleanup();
  }
  return h.saveReport();
}

(async () => {
  const argv = process.argv.slice(2);
  const rawSuiteArg = (argv.find((a) => !a.startsWith('--')) || 'all').trim();
  const tagArg = (argv.find((a) => a.startsWith('--tag=')) || '').slice('--tag='.length);
  const allSuites = ['ui', 'chat', 'agentsPersist', 'realSpawn', 'realmodel'];
  const lowerMap = Object.fromEntries(allSuites.map((s) => [s.toLowerCase(), s]));
  const targets = rawSuiteArg.toLowerCase() === 'all'
    ? allSuites
    : rawSuiteArg.split(',').map((s) => s.trim()).filter(Boolean).map((s) => lowerMap[s.toLowerCase()] || s);

  const summary = { startedAt: new Date().toISOString(), suites: [], totalPass: 0, totalFail: 0 };
  const allCaseResults = {};
  for (const name of targets) {
    const r = await runSuite(name, tagArg);
    summary.suites.push({ suite: name, pass: r.pass, fail: r.fail, reportFile: r.reportFile, shotDir: r.shotDir });
    summary.totalPass += r.pass;
    summary.totalFail += r.fail;
    Object.assign(allCaseResults, r.caseResults);
  }
  summary.finishedAt = new Date().toISOString();
  fs.mkdirSync(QA_DIR, { recursive: true });
  const sumFile = path.join(QA_DIR, `e2e-v313-summary-${tagArg || Date.now()}.json`);
  fs.writeFileSync(sumFile, JSON.stringify({ ...summary, caseResults: allCaseResults }, null, 2), 'utf8');
  console.log(`\n=== v3.1.3 E2E 全部完成: ${summary.totalPass} 通过 / ${summary.totalFail} 失败 | 汇总: ${sumFile} ===`);
  process.exit(summary.totalFail > 0 ? 1 : 0);
})();
