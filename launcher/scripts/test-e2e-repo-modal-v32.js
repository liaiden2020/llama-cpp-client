'use strict';
/**
 * v3.2 T1-4 隔离 Mock E2E：#repoModal 放大 / 拖拽 / 最大化 / 尺寸持久化
 *
 * 安全隔离：
 * - 全新临时 --user-data-dir，绝不触碰真实 %APPDATA%\Llama 启动台\settings.json / 真实 9931
 * - HF 接口全部指向 127.0.0.1 本地 Mock 服务，不访问外网
 * - 结束用 taskkill /PID <pid> /T /F 杀进程树并清理临时目录
 *
 * 用法：node scripts/test-e2e-repo-modal-v32.js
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
const QAROOT = path.resolve(REPO, 'qa-results', 'v3.2', 't1-4');
const SHOTS = path.join(QAROOT, 'shots');
const ELECTRON_BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const TASKKILL_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
const MODAL_GEO_KEY = 'llamaLauncher.modalSize.repoModal';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const approx = (a, b, tol = 1.5) => Math.abs(a - b) <= tol;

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

const MOCK_REPO = 'mocklab/Qwen4-9B-GGUF';
const MOCK_META = [
  {
    id: MOCK_REPO,
    author: 'mocklab',
    likes: 128,
    downloads: 45200,
    lastModified: '2026-12-20T10:00:00.000Z',
    tags: ['gguf', 'text-generation', 'Qwen4']
  }
];
const MOCK_FILES = [
  ['Qwen4-9B-Q4_K_M.gguf', 4510000000],
  ['Qwen4-9B-Q5_K_M.gguf', 5120000000],
  ['Qwen4-9B-Q6_K.gguf', 5980000000],
  ['Qwen4-9B-Q8_0.gguf', 8420000000],
  ['Qwen4-9B-Q4_K_S.gguf', 4140000000],
  ['Qwen4-9B-Q3_K_L.gguf', 3610000000],
  ['Qwen4-9B-Q2_K.gguf', 2980000000],
  ['mmproj-Qwen4-9B-BF16.gguf', 1240000000]
];

function startMockHfServer(port) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, `http://127.0.0.1:${port}`);
    const p = decodeURIComponent(u.pathname);
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (p === '/api/models') {
      const limit = Number(u.searchParams.get('limit') || 20);
      const search = (u.searchParams.get('search') || '').toLowerCase().trim();
      const words = search.split(/\s+/).filter(Boolean);
      let list = MOCK_META.filter((m) => words.every((w) => m.id.toLowerCase().includes(w) || m.tags.join(' ').toLowerCase().includes(w)));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(list.slice(0, limit).map((m) => ({ ...m, cardData: { base_model: 'Qwen/Qwen4' } }))));
      return;
    }
    const apiMatch = p.match(/^\/api\/models\/([^/]+\/[^/]+)(\/tree\/main)?/);
    if (apiMatch) {
      const repoId = apiMatch[1];
      const m = MOCK_META.find((x) => x.id === repoId);
      if (!m) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Repository not found' }));
        return;
      }
      if (apiMatch[2]) {
        const files = MOCK_FILES.map(([rel, size]) => ({
          type: 'file',
          path: rel,
          size,
          lfs: { size, oid: '0'.repeat(40) }
        }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(files));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...m, cardData: { base_model: 'Qwen/Qwen4' } }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'mock route not found: ' + p }));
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
        if (!/Failed to load resource|ERR_CONNECTION_REFUSED|net::ERR_|status of 4\d\d|status of 500/i.test(txt)) this.consoleErrors.push(txt);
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
    await sleep(220);
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(r.data, 'base64'));
    return filePath;
  }
  close() { try { this.ws.close(); } catch {} }
}

class Harness {
  constructor() {
    this.base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-t14-e2e-'));
    this.userData = path.join(this.base, 'userData');
    this.modelsDir = path.join(this.base, 'models');
    fs.mkdirSync(this.userData, { recursive: true });
    fs.mkdirSync(this.modelsDir, { recursive: true });
    this.cdp = null;
    this.proc = null;
    this.results = [];
    this.mockServer = null;
    this.llamaPort = 0;
    this.mockPort = 0;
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
  async launch() {
    this.llamaPort = await getFreePort();
    this.mockPort = await getFreePort();
    this.mockServer = await startMockHfServer(this.mockPort);
    const settings = {
      port: this.llamaPort,
      modelsDir: this.modelsDir,
      autoStart: false,
      closeToTray: false,
      temperature: 0.7,
      contextSize: 8192,
      hfRoute: 'custom',
      hfCustomMirror: `http://127.0.0.1:${this.mockPort}`,
      hfProxy: '',
      hfToken: ''
    };
    fs.writeFileSync(path.join(this.userData, 'settings.json'), JSON.stringify(settings, null, 2));
    const portFile = path.join(this.userData, 'DevToolsActivePort');
    try { if (fs.existsSync(portFile)) fs.unlinkSync(portFile); } catch {}
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    this.proc = spawn(ELECTRON_BIN, [
      ROOT,
      `--user-data-dir=${this.userData}`,
      '--remote-debugging-port=0',
      '--no-first-run',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding'
    ], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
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
    await this.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
    await this.cdp.waitFor('!!window.launcher && !!document.getElementById("navModels")', { timeout: 20000, label: '启动台首屏就绪' });
    await sleep(700);
    await this.cdp.eval(`(() => { const b = document.getElementById('btnUpdateLater'); if (b) b.click(); return true; })()`);
  }
  async setViewport(width, height) {
    await this.cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await sleep(280);
  }
  async click(sel) {
    const r = await this.cdp.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) return 'MISSING';
      el.click();
      return 'OK';
    })()`);
    assert.equal(r, 'OK', `点击失败，找不到元素 ${sel}`);
  }
  async openModal() {
    await this.cdp.waitFor(`!!document.querySelector('#hfResults .hf-card[data-repo="${MOCK_REPO}"] [data-hf-act="detail"]')`, { timeout: 10000, label: 'HF 搜索结果卡片出现' });
    await this.click(`#hfResults .hf-card[data-repo="${MOCK_REPO}"] [data-hf-act="detail"]`);
    await this.cdp.waitFor(`!document.getElementById('repoModal').hidden && document.querySelectorAll('#repoModalBody .quant-group-card[data-role="main"]').length >= 2 && !document.getElementById('btnRepoDownload').disabled`, { timeout: 15000, label: '量化弹窗加载完成' });
    await sleep(180);
  }
  async modalInfo() {
    return this.cdp.eval(`(() => {
      const root = document.getElementById('repoModal');
      const modal = document.getElementById('repoModalDialog');
      const body = document.getElementById('repoModalBody');
      const foot = modal.querySelector('.modal-foot');
      const handle = document.getElementById('repoModalResize');
      const maxBtn = document.getElementById('btnRepoMax');
      const r = modal.getBoundingClientRect();
      const br = body.getBoundingClientRect();
      const fr = foot.getBoundingClientRect();
      const hr = handle.getBoundingClientRect();
      const cs = getComputedStyle(modal);
      let stored = null;
      try { stored = JSON.parse(localStorage.getItem(${JSON.stringify(MODAL_GEO_KEY)}) || 'null'); } catch {}
      return {
        vw: window.innerWidth,
        vh: window.innerHeight,
        hidden: root.hidden,
        rect: { x: r.x, y: r.y, left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
        bodyRect: { top: br.top, bottom: br.bottom, height: br.height, scrollHeight: body.scrollHeight, clientHeight: body.clientHeight, overflowY: getComputedStyle(body).overflowY, minHeight: getComputedStyle(body).minHeight },
        footRect: { top: fr.top, bottom: fr.bottom, height: fr.height },
        handleRect: { left: hr.left, top: hr.top, right: hr.right, bottom: hr.bottom, width: hr.width, height: hr.height, cx: hr.left + hr.width / 2, cy: hr.top + hr.height / 2 },
        radius: cs.borderRadius,
        className: modal.className,
        maximized: modal.classList.contains('is-maximized'),
        positioned: modal.classList.contains('is-user-positioned'),
        resizing: modal.classList.contains('is-resizing'),
        bodyResizing: document.body.classList.contains('modal-resizing'),
        maxBtn: { ariaLabel: maxBtn.getAttribute('aria-label'), title: maxBtn.title, ariaPressed: maxBtn.getAttribute('aria-pressed') },
        handle: { ariaLabel: handle.getAttribute('aria-label'), title: handle.title, tag: handle.tagName },
        stored
      };
    })()`);
  }
  async mouseMove(x, y, buttons = 0, button = 'none') {
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button, buttons });
  }
  async mousePress(x, y) {
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  }
  async mouseRelease(x, y) {
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  }
  async clickAt(x, y) {
    await this.mouseMove(x, y);
    await this.mousePress(x, y);
    await this.mouseRelease(x, y);
    await sleep(160);
  }
  async dblClickAt(x, y) {
    await this.mouseMove(x, y);
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 2 });
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 2 });
    await sleep(220);
  }
  async dragHandleBy(dx, dy, steps = 5) {
    const info = await this.modalInfo();
    const sx = info.handleRect.cx;
    const sy = info.handleRect.cy;
    await this.mouseMove(sx, sy);
    await this.mousePress(sx, sy);
    for (let i = 1; i <= steps; i++) {
      const tx = sx + (dx * i) / steps;
      const ty = sy + (dy * i) / steps;
      if (tx < 0 || ty < 0 || tx > info.vw || ty > info.vh) break;
      await this.mouseMove(tx, ty, 1, 'none');
      await sleep(30);
    }
    const endX = Math.min(info.vw - 1, Math.max(0, sx + dx));
    const endY = Math.min(info.vh - 1, Math.max(0, sy + dy));
    await this.mouseRelease(endX, endY);
    await sleep(220);
  }
  async syntheticDragHandleBy(dx, dy) {
    await this.cdp.eval(`(() => {
      const h = document.getElementById('repoModalResize');
      const r = h.getBoundingClientRect();
      const sx = r.left + r.width / 2;
      const sy = r.top + r.height / 2;
      const base = { bubbles: true, cancelable: true, composed: true, pointerId: 42, pointerType: 'mouse', isPrimary: true, button: 0 };
      h.dispatchEvent(new PointerEvent('pointerdown', { ...base, buttons: 1, clientX: sx, clientY: sy }));
      h.dispatchEvent(new PointerEvent('pointermove', { ...base, buttons: 1, clientX: sx + ${Number(dx)}, clientY: sy + ${Number(dy)} }));
      h.dispatchEvent(new PointerEvent('pointerup', { ...base, buttons: 0, clientX: sx + ${Number(dx)}, clientY: sy + ${Number(dy)} }));
      return true;
    })()`);
    await sleep(180);
  }
  async pressEscape() {
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await sleep(180);
  }
  async closeWindow() {
    if (this.cdp) {
      try { await this.cdp.eval('window.launcher.win.close(), true'); } catch {}
      this.cdp.close();
      this.cdp = null;
    }
    if (this.proc && this.proc.exitCode === null) {
      await sleep(900);
      try { execFileSync(TASKKILL_EXE, ['/PID', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      await sleep(400);
    }
    try { if (this.mockServer) { this.mockServer.closeAllConnections && this.mockServer.closeAllConnections(); await new Promise((r) => this.mockServer.close(() => r())); } } catch {}
  }
  async cleanup() {
    await this.closeWindow();
    try { fs.rmSync(this.base, { recursive: true, force: true }); } catch {}
  }
}

function assertNoOverflow(info, label) {
  assert(info.rect.left >= -0.5 && info.rect.top >= -0.5, `${label} 弹窗左上溢出视口: ${JSON.stringify(info.rect)}`);
  assert(info.rect.right <= info.vw + 0.5 && info.rect.bottom <= info.vh + 0.5, `${label} 弹窗右下溢出视口: ${JSON.stringify(info.rect)} / ${info.vw}x${info.vh}`);
  assert(info.footRect.bottom <= info.rect.bottom + 1, `${label} 底部按钮被裁切: foot.bottom=${info.footRect.bottom}, modal.bottom=${info.rect.bottom}`);
  assert(info.footRect.bottom <= info.vh + 0.5, `${label} 底部按钮超出视口: ${info.footRect.bottom}`);
}

async function run() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const h = new Harness();
  try {
    await h.launch();
    await h.cdp.eval(`(() => { const m = document.getElementById('repoModal'); if (m && !m.hidden) document.getElementById('btnRepoCancel').click(); return true; })()`);
    await h.click('#navModels');
    await h.click('#tabOnlineModels');
    await h.cdp.waitFor('!document.getElementById("modelOnlinePane").hidden', { timeout: 6000, label: '在线模型库面板' });
    await h.cdp.eval(`(() => {
      const el = document.getElementById('hfSearchInput');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, 'Qwen4');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await h.click('#btnHfSearch');
    await h.cdp.waitFor(`document.querySelectorAll('#hfResults .hf-card').length >= 1`, { timeout: 15000, label: '在线搜索结果' });
    await h.openModal();

    await h.check('1920×1080 默认尺寸放大到 1080×86vh 且不溢出、圆角保留、列表与底栏完整', async () => {
      const info = await h.modalInfo();
      assert.equal(info.vw, 1920);
      assert.equal(info.vh, 1080);
      assert(approx(info.rect.width, 1080, 1.5), `默认宽度应为 1080，实际 ${info.rect.width}`);
      assert(approx(info.rect.height, 1080 * 0.86, 2), `默认高度应约 86vh=928.8，实际 ${info.rect.height}`);
      assert(info.rect.width > 840, '默认宽度应大于旧版 840');
      assertNoOverflow(info, '1920 默认');
      assert(parseFloat(info.radius) >= 12, `圆角应保留，实际 ${info.radius}`);
      assert.equal(info.bodyRect.overflowY, 'auto');
      assert.equal(info.bodyRect.minHeight, '0px');
      assert(info.bodyRect.bottom <= info.footRect.top + 1, '正文列表应止于底栏上方');
      assert(info.footRect.height > 30, `底栏高度异常: ${info.footRect.height}`);
      assert(info.handleRect.width >= 18 && info.handleRect.height >= 18, `拖拽手柄过小: ${JSON.stringify(info.handleRect)}`);
      assert(info.maxBtn.ariaLabel === '放大到近全屏' && /双击标题栏切换/.test(info.maxBtn.title), `最大化按钮提示缺失: ${JSON.stringify(info.maxBtn)}`);
      assert(info.maxBtn.ariaPressed === 'false');
      await h.cdp.shot(path.join(SHOTS, '01-default-1920x1080.png'));
      return `rect=${info.rect.width.toFixed(1)}×${info.rect.height.toFixed(1)}，body=${info.bodyRect.height.toFixed(1)}，foot.bottom=${info.footRect.bottom.toFixed(1)}，圆角=${info.radius}`;
    });

    await h.check('最大化按钮：放大到 视口-48px ↔ 还原默认尺寸，图标/ARIA 同步', async () => {
      const before = await h.modalInfo();
      await h.click('#btnRepoMax');
      await sleep(180);
      const maxed = await h.modalInfo();
      assert(approx(maxed.rect.width, 1920 - 48, 1.5), `最大化宽度应为 1872，实际 ${maxed.rect.width}`);
      assert(approx(maxed.rect.height, 1080 - 48, 1.5), `最大化高度应为 1032，实际 ${maxed.rect.height}`);
      assert(maxed.maximized, '应带 is-maximized');
      assert(maxed.maxBtn.ariaPressed === 'true' && maxed.maxBtn.ariaLabel === '还原为默认尺寸', `最大化态 ARIA 不符: ${JSON.stringify(maxed.maxBtn)}`);
      assert(/还原/.test(maxed.maxBtn.title), `最大化态 title 不符: ${maxed.maxBtn.title}`);
      assertNoOverflow(maxed, '1920 最大化');
      assert(maxed.bodyRect.height > before.bodyRect.height + 40, `正文区未随高度增长: ${before.bodyRect.height} → ${maxed.bodyRect.height}`);
      await h.cdp.shot(path.join(SHOTS, '02-maximized-1920x1080.png'));

      await h.click('#btnRepoMax');
      await sleep(180);
      const restored = await h.modalInfo();
      assert(approx(restored.rect.width, before.rect.width, 1.5), `还原宽度不符: ${restored.rect.width} vs ${before.rect.width}`);
      assert(approx(restored.rect.height, before.rect.height, 1.5), `还原高度不符: ${restored.rect.height} vs ${before.rect.height}`);
      assert(!restored.maximized, '还原后不应保留 is-maximized');
      assert(restored.maxBtn.ariaPressed === 'false' && restored.maxBtn.ariaLabel === '放大到近全屏');
      return `1080×928.8 → 1872×1032 → ${restored.rect.width.toFixed(1)}×${restored.rect.height.toFixed(1)}；正文高度同步增长`;
    });

    await h.check('双击标题栏：最大化 / 还原切换生效', async () => {
      const before = await h.modalInfo();
      const getTitleCenter = () => h.cdp.eval(`(() => { const r = document.getElementById('repoModalTitle').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      const title1 = await getTitleCenter();
      await h.dblClickAt(title1.x, title1.y);
      const maxed = await h.modalInfo();
      assert(maxed.maximized, '双击标题栏应进入最大化');
      assert(approx(maxed.rect.width, 1920 - 48, 1.5) && approx(maxed.rect.height, 1080 - 48, 1.5), `双击最大化尺寸不符: ${maxed.rect.width}×${maxed.rect.height}`);
      const title2 = await getTitleCenter();
      await h.dblClickAt(title2.x, title2.y);
      const restored = await h.modalInfo();
      assert(!restored.maximized, '再次双击应还原');
      assert(approx(restored.rect.width, before.rect.width, 1.5) && approx(restored.rect.height, before.rect.height, 1.5), `双击还原尺寸不符: ${restored.rect.width}×${restored.rect.height}`);
      return `双击标题栏：${before.rect.width.toFixed(0)}×${before.rect.height.toFixed(0)} ↔ ${maxed.rect.width.toFixed(0)}×${maxed.rect.height.toFixed(0)}`;
    });

    await h.check('鼠标拖拽手柄：手柄 1:1 跟手、松手不漂移、localStorage 写入 {w,h,maximized}', async () => {
      const before = await h.modalInfo();
      const dx = 140;
      const dy = 40;
      const expectedW = Math.min(1920 - 24, before.rect.width + dx);
      const expectedH = Math.min(1080 - 24, before.rect.height + dy);
      await h.dragHandleBy(dx, dy);
      const after = await h.modalInfo();
      assert(approx(after.rect.width, expectedW, 2), `拖拽后宽度应约 ${expectedW.toFixed(1)}，实际 ${after.rect.width}`);
      assert(approx(after.rect.height, expectedH, 2), `拖拽后高度应约 ${expectedH.toFixed(1)}，实际 ${after.rect.height}`);
      assert(approx(after.rect.left, before.rect.left, 1.5) && approx(after.rect.top, before.rect.top, 1.5), `左上角不应跳动: ${before.rect.left},${before.rect.top} → ${after.rect.left},${after.rect.top}`);
      assert(after.positioned && !after.resizing && !after.bodyResizing, '拖拽结束态未清理');
      assert(after.maximized === false);
      assertNoOverflow(after, '1920 拖拽后');
      assert(after.stored && approx(after.stored.w, Math.round(after.rect.width), 1.5) && approx(after.stored.h, Math.round(after.rect.height), 1.5), `localStorage 尺寸不符: ${JSON.stringify(after.stored)}`);
      assert(after.stored.maximized === false && Object.keys(after.stored).sort().join(',') === 'h,maximized,w', `localStorage 字段形状不符: ${JSON.stringify(after.stored)}`);
      assert(after.handleRect.cx > before.handleRect.cx + dx - 4 && approx(after.handleRect.cy, before.handleRect.cy + dy, 4), `手柄未跟手: before=${JSON.stringify(before.handleRect)} after=${JSON.stringify(after.handleRect)}`);
      await sleep(260);
      const settled = await h.modalInfo();
      assert(approx(settled.rect.width, after.rect.width, 0.6) && approx(settled.rect.height, after.rect.height, 0.6) && approx(settled.rect.left, after.rect.left, 0.6) && approx(settled.rect.top, after.rect.top, 0.6), `松手后发生漂移: ${JSON.stringify(after.rect)} → ${JSON.stringify(settled.rect)}`);
      await h.cdp.shot(path.join(SHOTS, '03-dragged-1920x1080.png'));
      return `rect ${before.rect.width.toFixed(0)}×${before.rect.height.toFixed(0)} → ${after.rect.width.toFixed(0)}×${after.rect.height.toFixed(0)}，松手 260ms 无漂移，存储=${JSON.stringify(after.stored)}`;
    });

    await h.check('拖拽边界 clamp：[640×420, 视口-24px] 且弹窗始终留在视口内', async () => {
      // 从默认重置后先用真实鼠标拖到最小边界（目标点仍在视口内）
      await h.cdp.eval(`(() => { const h = document.getElementById('repoModalResize'); h.focus(); h.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true })); return true; })()`);
      await sleep(160);
      let info = await h.modalInfo();
      assert(!info.stored, `Home 恢复默认应清除尺寸存储: ${JSON.stringify(info.stored)}`);
      assert(approx(info.rect.width, 1080, 1.5) && approx(info.rect.height, 1080 * 0.86, 2), `Home 后未回默认尺寸: ${info.rect.width}×${info.rect.height}`);
      await h.dragHandleBy(-500, -700);
      info = await h.modalInfo();
      assert(approx(info.rect.width, 640, 1.5), `真实拖拽到下限宽度应为 640，实际 ${info.rect.width}`);
      assert(approx(info.rect.height, 420, 1.5), `真实拖拽到下限高度应为 420，实际 ${info.rect.height}`);
      assertNoOverflow(info, '下限');

      // 再用带越界坐标的 pointer 事件验证上限 clamp（真实鼠标无法移出屏幕外）
      await h.syntheticDragHandleBy(4000, 4000);
      info = await h.modalInfo();
      assert(approx(info.rect.width, 1920 - 24, 1.5), `拖到上限宽度应为 1896，实际 ${info.rect.width}`);
      assert(approx(info.rect.height, 1080 - 24, 1.5), `拖到上限高度应为 1056，实际 ${info.rect.height}`);
      assertNoOverflow(info, '上限');
      assert(info.rect.left >= -0.5 && info.rect.top >= -0.5 && info.rect.right <= 1920.5 && info.rect.bottom <= 1080.5, `上限位置溢出: ${JSON.stringify(info.rect)}`);

      await h.syntheticDragHandleBy(-4000, -4000);
      info = await h.modalInfo();
      assert(approx(info.rect.width, 640, 1.5), `拖到下限宽度应为 640，实际 ${info.rect.width}`);
      assert(approx(info.rect.height, 420, 1.5), `拖到下限高度应为 420，实际 ${info.rect.height}`);
      assertNoOverflow(info, '下限');
      assert(info.rect.left >= -0.5 && info.rect.top >= -0.5 && info.rect.right <= 1920.5 && info.rect.bottom <= 1080.5, `下限位置溢出: ${JSON.stringify(info.rect)}`);
      await h.cdp.shot(path.join(SHOTS, '04-min-clamp-1920x1080.png'));
      return `真实鼠标下限 640×420；越界 pointer 上限 1896×1056（视口-24）；两次均在视口内`;
    });

    await h.check('关闭重开保持尺寸（localStorage）；最大化状态也可跨次记忆', async () => {
      // 当前 640×420；拖拽到 900×650 后关闭重开
      await h.dragHandleBy(260, 230);
      const saved = await h.modalInfo();
      assert(approx(saved.rect.width, 900, 2) && approx(saved.rect.height, 650, 2), `准备状态尺寸异常: ${saved.rect.width}×${saved.rect.height}`);
      await h.click('#btnRepoCancel');
      await h.cdp.waitFor('document.getElementById("repoModal").hidden', { timeout: 3000, label: '取消关闭' });
      await h.openModal();
      const reopened = await h.modalInfo();
      assert(approx(reopened.rect.width, saved.rect.width, 1.5) && approx(reopened.rect.height, saved.rect.height, 1.5), `重开后尺寸丢失: 期望 ${saved.rect.width}×${saved.rect.height}，实际 ${reopened.rect.width}×${reopened.rect.height}`);
      assert(!reopened.positioned, '重开应回到居中布局');
      assert(!reopened.maximized);
      await h.cdp.shot(path.join(SHOTS, '05-reopen-persisted-1920x1080.png'));

      // 最大化后关闭重开，仍应为最大化
      await h.click('#btnRepoMax');
      await sleep(180);
      const maxed = await h.modalInfo();
      assert(maxed.maximized && approx(maxed.rect.width, 1872, 1.5) && approx(maxed.rect.height, 1032, 1.5));
      await h.click('#btnRepoCloseX');
      await h.cdp.waitFor('document.getElementById("repoModal").hidden', { timeout: 3000, label: 'X 关闭' });
      await h.openModal();
      const reopenedMax = await h.modalInfo();
      assert(reopenedMax.maximized, '重开应恢复最大化状态');
      assert(approx(reopenedMax.rect.width, 1872, 1.5) && approx(reopenedMax.rect.height, 1032, 1.5), `重开最大化尺寸不符: ${reopenedMax.rect.width}×${reopenedMax.rect.height}`);
      assert(reopenedMax.maxBtn.ariaLabel === '还原为默认尺寸' && reopenedMax.maxBtn.ariaPressed === 'true');
      return `普通 900×650 重开保持；最大化 1872×1032 重开保持`;
    });

    await h.check('关闭路径不变：遮罩点击 / ESC / 关闭按钮均可关闭并移除 body 状态', async () => {
      // 当前已打开且最大化
      await h.pressEscape();
      await h.cdp.waitFor('document.getElementById("repoModal").hidden', { timeout: 3000, label: 'ESC 关闭' });
      assert(await h.cdp.eval(`!document.body.classList.contains('has-modal-open') && !document.body.classList.contains('modal-resizing')`), 'ESC 后 body 状态未清理');
      await h.openModal();
      await h.clickAt(10, 10);
      await h.cdp.waitFor('document.getElementById("repoModal").hidden', { timeout: 3000, label: '遮罩点击关闭' });
      await h.openModal();
      await h.click('#btnRepoCloseX');
      await h.cdp.waitFor('document.getElementById("repoModal").hidden', { timeout: 3000, label: '关闭按钮关闭' });
      assert(await h.cdp.eval(`!document.body.classList.contains('has-modal-open')`), '关闭按钮后 body 状态未清理');
      return 'ESC、遮罩、X 均关闭且清理 has-modal-open / modal-resizing';
    });

    await h.check('键盘可达性：方向键微调、Shift 加速、Home 恢复默认并清存储', async () => {
      await h.cdp.eval(`localStorage.removeItem(${JSON.stringify(MODAL_GEO_KEY)})`);
      await h.openModal();
      const before = await h.modalInfo();
      await h.cdp.eval(`document.getElementById('repoModalResize').focus()`);
      await h.cdp.eval(`document.getElementById('repoModalResize').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))`);
      await sleep(120);
      let info = await h.modalInfo();
      assert(approx(info.rect.width, before.rect.width + 16, 1.5), `ArrowRight 应 +16，实际 ${before.rect.width}→${info.rect.width}`);
      await h.cdp.eval(`document.getElementById('repoModalResize').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true, bubbles: true, cancelable: true }))`);
      await sleep(120);
      info = await h.modalInfo();
      assert(approx(info.rect.height, before.rect.height + 48, 2), `Shift+ArrowDown 应 +48，实际 ${before.rect.height}→${info.rect.height}`);
      await h.cdp.eval(`document.getElementById('repoModalResize').dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))`);
      await sleep(160);
      info = await h.modalInfo();
      assert(approx(info.rect.width, before.rect.width, 1.5) && approx(info.rect.height, before.rect.height, 1.5), 'Home 未恢复默认尺寸');
      assert(!info.stored, `Home 应清除存储: ${JSON.stringify(info.stored)}`);
      return `ArrowRight +16 → ${info.rect.width.toFixed(0)}×${before.rect.height.toFixed(0)}；Shift+ArrowDown +48；Home 回默认并清存储`;
    });

    await h.check('1366×768：默认尺寸更大且不溢出；打开时按视口夹紧超大存储尺寸', async () => {
      await h.cdp.eval(`localStorage.removeItem(${JSON.stringify(MODAL_GEO_KEY)})`);
      await h.setViewport(1366, 768);
      await h.click('#btnRepoCancel');
      await sleep(150);
      await h.cdp.eval(`(() => { const m = document.getElementById('repoModal'); if (m && !m.hidden) document.getElementById('btnRepoCancel').click(); return true; })()`);
      await h.openModal();
      const info = await h.modalInfo();
      assert.equal(info.vw, 1366);
      assert.equal(info.vh, 768);
      assert(approx(info.rect.width, 1080, 1.5), `1366 默认宽度应为 1080，实际 ${info.rect.width}`);
      assert(approx(info.rect.height, 768 * 0.86, 2), `1366 默认高度应约 660.5，实际 ${info.rect.height}`);
      assert(info.rect.width > 840 && info.rect.height > 600, '1366 默认应更大');
      assertNoOverflow(info, '1366 默认');
      assert(info.bodyRect.height > 300, `正文列表过矮: ${info.bodyRect.height}`);
      await h.cdp.shot(path.join(SHOTS, '06-default-1366x768.png'));

      // 写入超大尺寸后重开，应按当前视口夹紧到视口-24
      await h.click('#btnRepoCancel');
      await h.cdp.waitFor('document.getElementById("repoModal").hidden', { timeout: 3000 });
      await h.cdp.eval(`localStorage.setItem(${JSON.stringify(MODAL_GEO_KEY)}, JSON.stringify({ w: 1600, h: 1100, maximized: false }))`);
      await h.openModal();
      const clamped = await h.modalInfo();
      assert(approx(clamped.rect.width, 1366 - 24, 1.5), `超大存储宽度应夹紧到 1342，实际 ${clamped.rect.width}`);
      assert(approx(clamped.rect.height, 768 - 24, 1.5), `超大存储高度应夹紧到 744，实际 ${clamped.rect.height}`);
      assertNoOverflow(clamped, '1366 打开夹紧');
      await h.cdp.shot(path.join(SHOTS, '07-open-clamped-1366x768.png'));
      return `默认 ${info.rect.width.toFixed(0)}×${info.rect.height.toFixed(0)} 不溢出；1600×1100 存储打开后夹紧为 ${clamped.rect.width.toFixed(0)}×${clamped.rect.height.toFixed(0)}`;
    });

    await h.check('窗口 resize 夹紧：最大化态从 1920×1080 缩到 1366×768 自动跟随视口-48', async () => {
      await h.click('#btnRepoMax');
      await sleep(200);
      await h.setViewport(1920, 1080);
      await sleep(220);
      let info = await h.modalInfo();
      if (!info.maximized) { await h.click('#btnRepoMax'); await sleep(180); info = await h.modalInfo(); }
      assert(info.maximized && approx(info.rect.width, 1920 - 48, 2) && approx(info.rect.height, 1080 - 48, 2), `1920 最大化尺寸不符: ${info.rect.width}×${info.rect.height}`);
      await h.setViewport(1366, 768);
      await sleep(300);
      const clamped = await h.modalInfo();
      assert(clamped.maximized, 'resize 后应保持最大化态');
      assert(approx(clamped.rect.width, 1366 - 48, 1.5), `resize 后最大化宽度应为 1318，实际 ${clamped.rect.width}`);
      assert(approx(clamped.rect.height, 768 - 48, 1.5), `resize 后最大化高度应为 720，实际 ${clamped.rect.height}`);
      assertNoOverflow(clamped, '1366 resize 最大化');
      await h.cdp.shot(path.join(SHOTS, '08-resized-max-1366x768.png'));

      // 关闭重开：最大化在 1366 下也应重算为视口-48
      await h.click('#btnRepoCloseX');
      await h.cdp.waitFor('document.getElementById("repoModal").hidden', { timeout: 3000 });
      await h.openModal();
      const reopened = await h.modalInfo();
      assert(reopened.maximized && approx(reopened.rect.width, 1366 - 48, 1.5) && approx(reopened.rect.height, 768 - 48, 1.5), `1366 重开最大化不符: ${reopened.rect.width}×${reopened.rect.height}`);
      return `1920 最大化 1872×1032 → 缩窗后 1318×720，重开仍为 1318×720`;
    });

    await h.check('运行期无未捕获异常 / 意外 console.error', async () => {
      assert.equal(h.cdp.exceptions.length, 0, `未捕获异常：${h.cdp.exceptions.join(' | ')}`);
      assert.equal(h.cdp.consoleErrors.length, 0, `意外 console.error：${h.cdp.consoleErrors.join(' | ')}`);
      return 'exceptions=0, consoleErrors=0';
    });
  } finally {
    await h.cleanup();
    fs.mkdirSync(QAROOT, { recursive: true });
    const passed = h.results.filter((x) => x.status === 'passed').length;
    const failed = h.results.length - passed;
    const out = {
      suite: 'v3.2 T1-4 repoModal 尺寸交互 Mock E2E',
      at: new Date().toISOString(),
      viewports: ['1920x1080', '1366x768'],
      passed,
      failed,
      results: h.results
    };
    fs.writeFileSync(path.join(QAROOT, 'e2e-result.json'), JSON.stringify(out, null, 2));
    console.log(`\nv3.2 T1-4 Mock E2E: ${passed} passed / ${failed} failed`);
    if (failed) process.exitCode = 1;
  }
}

run().catch((e) => { console.error(e); process.exitCode = 1; });