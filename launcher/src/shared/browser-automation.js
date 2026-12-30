'use strict';

/**
 * Llama 启动台 · browser-automation.js
 * 浏览器自动化流程层（Node 侧，通过 Chrome DevTools Protocol 驱动真实 Chromium；无第三方依赖）
 *
 * 解决的问题：
 *   普通 DOM 自动化只保存 CSS 选择器 / 临时句柄，页面一重渲染就点错或点空；
 *   页面导航、切换 tab、失焦后旧快照仍被复用；采集失败被当成「空页面」继续决策。
 *   本模块按 ai-agent-engineering 的恢复约束实现：
 *
 *   1. 引用（ElementRef）绑定 sessionId + targetId + contextGeneration + documentGeneration + snapshotGeneration，
 *      任何一维不一致都判 stale，旧 ref 不能直接动作。
 *   2. stale 后先重观察，再做语义重定位（role + 可访问名称 + testId + 可见容器文本），
 *      只有唯一匹配才执行；0 个匹配或多匹配 → 交还调用方接管（needsHandoff），绝不按位置猜测。
 *   3. 真实句柄失效用 CDP 实时验证（isConnected / 句柄报错），不是「人工抛 stale」。
 *   4. 观测状态与动作结果分开：observe() 失败返回 ok:false、snapshot:null —— 不返回伪空节点列表。
 *   5. 活动 target 变化（显式切 tab / 焦点变化）使 contextGeneration 自增、旧选择器表与句柄立即失效。
 *   6. 自动切 tab 仅在策略 unique-new-tab 且恰好一个新 page 时尝试；切换后重读真实焦点
 *      （document.visibilityState === 'visible' && document.hasFocus()）才承认 switched，否则保留原目标。
 *   7. 前台/后台意图是本次动作的显式参数（createTab 的 background），不存入共享可变状态。
 *
 * 说明：CdpConnection / launchChrome 也导出，测试与上层编排可直接复用。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CdpError extends Error {
  constructor(message, code) {
    super(message || 'CDP error');
    this.name = 'CdpError';
    this.code = code;
  }
}

class CdpConnection {
  constructor(ws) {
    this.ws = ws;
    this._nextId = 0;
    this._pending = new Map();
    this._listeners = new Map();
    this.closed = false;
    ws.onmessage = (evt) => this._onMessage(evt.data);
    ws.onclose = () => this._onClose();
    ws.onerror = () => {
      /* 具体的挂起请求由 onclose 统一拒绝 */
    };
  }

  static connect(wsUrl, { timeoutMs = 10000 } = {}) {
    return new Promise((resolve, reject) => {
      let ws;
      try {
        ws = new WebSocket(wsUrl);
      } catch (err) {
        reject(new CdpError(`无法创建 WebSocket：${err.message}`, 'WS_CREATE'));
        return;
      }
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(new CdpError(`连接 CDP 超时（${timeoutMs}ms）：${wsUrl}`, 'WS_TIMEOUT'));
      }, timeoutMs);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve(new CdpConnection(ws));
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new CdpError(`连接 CDP 失败：${wsUrl}`, 'WS_CONNECT'));
      };
    });
  }

  _onMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
    } catch {
      return;
    }
    if (msg.id && this._pending.has(msg.id)) {
      const p = this._pending.get(msg.id);
      this._pending.delete(msg.id);
      if (p.timer) clearTimeout(p.timer);
      if (msg.error) p.reject(new CdpError(msg.error.message || 'CDP error', msg.error.code));
      else p.resolve(msg.result || {});
      return;
    }
    if (msg.method) {
      const handlers = this._listeners.get(msg.method);
      if (handlers) {
        for (const fn of handlers.slice()) {
          try {
            fn(msg.params || {}, msg.sessionId);
          } catch {
            /* 单个消费者异常不影响其它监听者 */
          }
        }
      }
    }
  }

  _onClose() {
    this.closed = true;
    for (const [, p] of this._pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new CdpError('CDP WebSocket 已关闭', 'WS_CLOSED'));
    }
    this._pending.clear();
  }

  send(method, params = {}, sessionId, { timeoutMs = 15000 } = {}) {
    if (this.closed) return Promise.reject(new CdpError('CDP WebSocket 已关闭', 'WS_CLOSED'));
    return new Promise((resolve, reject) => {
      const id = ++this._nextId;
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            this._pending.delete(id);
            reject(new CdpError(`CDP 命令超时（${timeoutMs}ms）：${method}`, 'CDP_TIMEOUT'));
          }, timeoutMs)
        : null;
      this._pending.set(id, { resolve, reject, timer });
      const payload = { id, method, params: params || {} };
      if (sessionId) payload.sessionId = sessionId;
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        if (timer) clearTimeout(timer);
        this._pending.delete(id);
        reject(new CdpError(`CDP 发送失败：${err.message}`, 'WS_SEND'));
      }
    });
  }

  on(method, handler) {
    if (!this._listeners.has(method)) this._listeners.set(method, []);
    const arr = this._listeners.get(method);
    arr.push(handler);
    return () => {
      const i = arr.indexOf(handler);
      if (i >= 0) arr.splice(i, 1);
    };
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

function defaultChromeCandidates() {
  const env = process.env;
  const list = [];
  if (env.CHROME_PATH) list.push(env.CHROME_PATH);
  if (env.LOCALAPPDATA) list.push(path.join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  list.push('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
  list.push('C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe');
  list.push('C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe');
  list.push('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe');
  return list;
}

function findChromeExecutable() {
  for (const p of defaultChromeCandidates()) {
    try {
      if (p && fs.existsSync(p)) return p;
    } catch {
      /* ignore */
    }
  }
  return null;
}

/**
 * 启动 headless Chromium 并连接浏览器级 CDP。
 * 返回 { connection, port, userDataDir, proc, close }；close 会关闭连接、结束进程树并清理临时 profile。
 */
async function launchChrome({ chromePath, headless = true, windowSize = '1200,800', startupTimeoutMs = 15000, extraArgs = [] } = {}) {
  const exe = chromePath || findChromeExecutable();
  if (!exe || !fs.existsSync(exe)) {
    throw new Error('未找到可用于浏览器自动化的 Chrome / Edge 可执行文件（可用 CHROME_PATH 指定）');
  }
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-launcher-cdp-'));
  const args = [
    ...(headless ? ['--headless=new'] : []),
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-extensions',
    `--window-size=${windowSize}`,
    ...extraArgs,
    'about:blank'
  ];
  const proc = spawn(exe, args, { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
  let spawnError = null;
  proc.on('error', (err) => {
    spawnError = err;
  });

  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  const deadline = Date.now() + startupTimeoutMs;
  let lines = null;
  while (Date.now() < deadline) {
    if (spawnError) throw new Error(`启动浏览器失败：${spawnError.message}`);
    if (proc.exitCode !== null) throw new Error(`浏览器进程提前退出（code=${proc.exitCode}）`);
    if (fs.existsSync(portFile)) {
      try {
        const txt = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
        if (txt[0] && txt[1]) {
          lines = txt;
          break;
        }
      } catch {
        /* 文件可能正在写入，下一轮再读 */
      }
    }
    await sleep(50);
  }
  if (!lines) {
    try {
      proc.kill();
    } catch {
      /* ignore */
    }
    throw new Error(`等待浏览器 DevToolsActivePort 超时（${startupTimeoutMs}ms）`);
  }
  const port = Number(lines[0]);
  const wsUrl = `ws://127.0.0.1:${port}${lines[1]}`;
  let connection;
  try {
    connection = await CdpConnection.connect(wsUrl, { timeoutMs: Math.max(2000, Math.min(startupTimeoutMs, 10000)) });
  } catch (err) {
    try {
      proc.kill();
    } catch {
      /* ignore */
    }
    throw err;
  }

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      connection.close();
    } catch {
      /* ignore */
    }
    try {
      if (proc.exitCode === null) {
        if (process.platform === 'win32' && proc.pid) {
          spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        } else {
          proc.kill('SIGKILL');
        }
      }
    } catch {
      /* ignore */
    }
    const exitDeadline = Date.now() + 3000;
    while (proc.exitCode === null && Date.now() < exitDeadline) await sleep(50);
    for (let i = 0; i < 6; i++) {
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
        break;
      } catch {
        await sleep(150);
      }
    }
  };

  return { connection, port, userDataDir, proc, close };
}

// 页面内采集脚本：只读取可见的可交互/地标元素，连同最近的业务容器文本一起返回
// 安全约束（v4.7.0 P1-B）：排除 password / hidden 输入（密码框永远不进入观测结果与账本）；
// 字段名称不再无条件用 el.value 作为回退（预填值可能是隐私数据），仅 submit/button/reset 允许用 value 当标签。
const COLLECT_EXPR = `(() => {
  const sel = 'button, [role="button"], a[href], input, textarea, select, [data-testid], h1, h2, [role="tab"]';
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const sensitive = (el) => el.tagName === 'INPUT' && (el.type === 'password' || el.type === 'hidden');
  const roleOf = (el) => el.getAttribute('role') || ({ BUTTON: 'button', A: 'link', INPUT: 'textbox', TEXTAREA: 'textbox', SELECT: 'combobox', H1: 'heading', H2: 'heading' }[el.tagName] || el.tagName.toLowerCase());
  const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const labelValue = (el) => (el.tagName === 'INPUT' && (el.type === 'submit' || el.type === 'button' || el.type === 'reset')) ? el.value : '';
  const els = Array.from(document.querySelectorAll(sel)).filter((el) => visible(el) && !sensitive(el));
  const nodes = els.map((el) => {
    const box = el.closest('form, section, article, li, [role="form"], [data-business-container]') || el.parentElement;
    const name = norm(el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || labelValue(el) || el.getAttribute('name') || '').slice(0, 80);
    return {
      role: roleOf(el),
      name,
      testId: el.getAttribute('data-testid') || '',
      href: el.getAttribute('href') || '',
      tag: el.tagName.toLowerCase(),
      containerText: norm(box && box.innerText).slice(0, 120)
    };
  });
  return { url: location.href, title: document.title, nodes, els };
})()`;

/**
 * 语义匹配（纯函数，便于单测）：
 *   严格匹配 = role + name + testId（如有）+ containerText 完全一致；
 *   严格匹配为空时才放宽 containerText（列表条数/状态文案变化），但仍要求 role + name(+testId) 唯一。
 *   返回全部候选，由调用方判断 0 / 1 / 多。
 */
function matchSemantic(nodes, semantic) {
  const list = Array.isArray(nodes) ? nodes : [];
  const s = semantic || {};
  const strict = list.filter((n) =>
    n.role === s.role &&
    n.name === s.name &&
    (!s.testId || n.testId === s.testId) &&
    (s.containerText === undefined || n.containerText === s.containerText)
  );
  if (strict.length > 0) return strict;
  return list.filter((n) => n.role === s.role && n.name === s.name && (!s.testId || n.testId === s.testId));
}

class BrowserAutomation {
  /**
   * @param {CdpConnection} connection 浏览器级 CDP 连接（launchChrome 返回）
   * @param {object} [opts]
   * @param {'manual'|'unique-new-tab'} [opts.autoSwitch='manual'] 新 tab 出现的默认策略
   * @param {function} [opts.now=Date.now]
   */
  constructor(connection, { autoSwitch = 'manual', now = () => Date.now() } = {}) {
    this.conn = connection;
    this.autoSwitch = autoSwitch;
    this.now = now;

    this.knownTargetIds = new Set();
    this.sessions = new Map(); // targetId -> { targetId, sessionId, documentGeneration, detached, loadCount, detachedAt }
    this.active = null;
    this.contextGeneration = 0;
    this.snapshotGeneration = 0;
    this.snapshot = null;
    this.lastFocus = null;
    this._handles = new Map(); // refId -> { objectId, backendNodeId, group }
    this._group = null;
    this._refSeq = 0;
    this._unsubs = [];

    this._unsubs.push(
      connection.on('Page.frameNavigated', (params, sessionId) => {
        if (!params || !params.frame || params.frame.parentId) return;
        const sess = this._sessionBySessionId(sessionId);
        if (!sess) return;
        sess.documentGeneration += 1;
        if (this.active && this.active.sessionId === sessionId) {
          this.snapshot = null;
          this.lastFocus = null;
        }
      })
    );
    this._unsubs.push(
      connection.on('Page.loadEventFired', (params, sessionId) => {
        const sess = this._sessionBySessionId(sessionId);
        if (sess) sess.loadCount += 1;
      })
    );
    this._unsubs.push(
      connection.on('Target.detachedFromTarget', (params) => {
        if (!params || !params.sessionId) return;
        const sess = this._sessionBySessionId(params.sessionId);
        if (sess) {
          sess.detached = true;
          sess.detachedAt = this.now();
        }
      })
    );
  }

  async init() {
    const targets = await this.listTargets();
    const page = targets.find((t) => t.type === 'page');
    if (!page) throw new Error('没有可 attach 的 page target');
    const sess = await this._attach(page.targetId);
    this.contextGeneration = 1;
    this.active = sess;
    this.snapshot = null;
    this.lastFocus = await this._readFocus(sess.sessionId).catch(() => null);
    return this.generation();
  }

  close() {
    for (const off of this._unsubs) {
      try {
        off();
      } catch {
        /* ignore */
      }
    }
    this._unsubs = [];
    this.active = null;
    this.snapshot = null;
    this._handles.clear();
  }

  generation() {
    return {
      contextGeneration: this.contextGeneration,
      snapshotGeneration: this.snapshotGeneration,
      active: this.active
        ? { targetId: this.active.targetId, sessionId: this.active.sessionId, documentGeneration: this.active.documentGeneration }
        : null
    };
  }

  async listTargets() {
    const r = await this.conn.send('Target.getTargets');
    return (r.targetInfos || [])
      .filter((t) => t.type === 'page')
      .map((t) => ({ targetId: t.targetId, type: t.type, url: t.url, title: t.title, attached: !!t.attached, openerId: t.openerId || null }));
  }

  // ---------- 观测 ----------

  /**
   * 观测（快照）。失败时返回 { ok:false, error, snapshot:null }，绝不伪造空节点列表。
   */
  async observe() {
    if (!this.active) {
      return { ok: false, error: 'no-active-target', snapshot: null, generations: this.generation() };
    }
    if (this.active.detached) {
      this.snapshot = null;
      return { ok: false, error: 'target-detached', snapshot: null, generations: this.generation() };
    }
    try {
      const snapshot = await this._captureSnapshot(this.active);
      this.snapshot = snapshot;
      return { ok: true, snapshot, generations: this.generation() };
    } catch (err) {
      this.snapshot = null;
      return { ok: false, error: (err && err.message) || String(err), snapshot: null, generations: this.generation() };
    }
  }

  /**
   * 读取当前页的可见文本（document.body.innerText，截断 4000 字符）与地址。
   * 仅用于成功标记 / 对账标记匹配；内容不写入账本全文。
   */
  async pageState() {
    if (!this.active) return { ok: false, error: 'no-active-target', url: '', text: '' };
    if (this.active.detached) return { ok: false, error: 'target-detached', url: '', text: '' };
    try {
      const r = await this.conn.send(
        'Runtime.evaluate',
        {
          expression:
            'JSON.stringify({ url: location.href, text: (document.body && document.body.innerText ? String(document.body.innerText) : "").slice(0, 4000) })',
          returnByValue: true
        },
        this.active.sessionId
      );
      if (r.exceptionDetails || !r.result || typeof r.result.value !== 'string') {
        return { ok: false, error: 'page-state-failed', url: '', text: '' };
      }
      const parsed = JSON.parse(r.result.value);
      return { ok: true, url: String(parsed.url || ''), text: String(parsed.text || '') };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err), url: '', text: '' };
    }
  }

  async visibleText() {
    const s = await this.pageState();
    return s.ok ? { ok: true, text: s.text } : { ok: false, error: s.error, text: '' };
  }

  async currentUrl() {
    const s = await this.pageState();
    return s.ok ? { ok: true, url: s.url } : { ok: false, error: s.error, url: '' };
  }

  async _captureSnapshot(sess) {
    const previousGroup = this._group;
    const gen = ++this.snapshotGeneration;
    const group = `apex-snap-${gen}-${Math.random().toString(36).slice(2, 8)}`;
    if (previousGroup) {
      try {
        await this.conn.send('Runtime.releaseObjectGroup', { objectGroup: previousGroup }, sess.sessionId);
      } catch {
        /* 旧组已随上下文销毁也无妨 */
      }
    }
    this._handles = new Map();

    const res = await this.conn.send('Runtime.evaluate', { expression: COLLECT_EXPR, objectGroup: group, returnByValue: false }, sess.sessionId);
    if (res.exceptionDetails) {
      const d = res.exceptionDetails.exception && res.exceptionDetails.exception.description;
      throw new Error(`页面语义采集异常：${d || res.exceptionDetails.text || 'unknown'}`);
    }
    const rootObj = res.result && res.result.objectId;
    if (!rootObj) throw new Error('页面语义采集未返回对象句柄');

    const metaRes = await this.conn.send(
      'Runtime.callFunctionOn',
      {
        objectId: rootObj,
        functionDeclaration: 'function(){ return JSON.stringify({ url: this.url, title: this.title, nodes: this.nodes }); }',
        returnByValue: true
      },
      sess.sessionId
    );
    if (metaRes.exceptionDetails) throw new Error('页面语义元数据读取异常');
    const meta = JSON.parse(metaRes.result.value);
    const arrRes = await this.conn.send(
      'Runtime.callFunctionOn',
      { objectId: rootObj, functionDeclaration: 'function(){ return this.els; }', objectGroup: group, returnByValue: false },
      sess.sessionId
    );
    const arrObj = arrRes.result && arrRes.result.objectId;
    if (!arrObj) throw new Error('页面语义采集未返回元素数组句柄');

    const nodes = [];
    for (let i = 0; i < meta.nodes.length; i++) {
      const elRes = await this.conn.send(
        'Runtime.callFunctionOn',
        { objectId: arrObj, functionDeclaration: 'function(i){ return this[i]; }', arguments: [{ value: i }], objectGroup: group, returnByValue: false },
        sess.sessionId
      );
      if (elRes.exceptionDetails) throw new Error('页面语义元素句柄获取异常');
      const elObj = elRes.result && elRes.result.objectId;
      if (!elObj) throw new Error('页面语义元素句柄缺失');
      const desc = await this.conn.send('DOM.describeNode', { objectId: elObj }, sess.sessionId);
      const backendNodeId = desc.node && desc.node.backendNodeId;
      const m = meta.nodes[i];
      const refId = `ref_${(++this._refSeq).toString(36)}`;
      const semantic = { role: m.role, name: m.name, testId: m.testId, containerText: m.containerText };
      const ref = {
        refId,
        sessionId: sess.sessionId,
        targetId: sess.targetId,
        contextGeneration: this.contextGeneration,
        documentGeneration: sess.documentGeneration,
        snapshotGeneration: gen,
        semantic
      };
      this._handles.set(refId, { objectId: elObj, backendNodeId, group });
      nodes.push({ ...m, ref });
    }

    this._group = group;
    return {
      fetchedAt: this.now(),
      sessionId: sess.sessionId,
      targetId: sess.targetId,
      url: meta.url,
      title: meta.title,
      contextGeneration: this.contextGeneration,
      documentGeneration: sess.documentGeneration,
      snapshotGeneration: gen,
      nodes
    };
  }

  // ---------- 动作 ----------

  /**
   * 在 ref（或 snapshot node）上执行动作。stale 时先重新观测 + 语义重定位，只有唯一匹配才执行。
   * 返回 { action: {...}, observation: {ok, snapshot|null}|null, needsHandoff? }；动作结果与观测结果互不覆盖。
   */
  async act(refOrNode, action = { type: 'click' }, opts = {}) {
    let ref = refOrNode && refOrNode.ref ? refOrNode.ref : refOrNode;
    if (!this.active) return { action: { ok: false, type: action.type, executed: false, error: 'no-active-target' }, observation: null };
    if (!ref || !ref.semantic) return { action: { ok: false, type: action.type, executed: false, error: 'invalid-ref' }, observation: null };

    let stale = this._staleReason(ref);
    if (!stale) {
      const handle = this._handles.get(ref.refId);
      if (!handle) stale = 'missing-handle';
      else {
        const connected = await this._probeConnected(handle.objectId, this.active.sessionId);
        if (!connected) stale = 'stale-handle';
      }
    }

    let relocated = null;
    let handle = this._handles.get(ref.refId);
    if (stale) {
      if (opts.allowRelocate === false) {
        return { action: { ok: false, type: action.type, executed: false, error: 'stale-ref', stale }, observation: null };
      }
      const observation = await this.observe();
      if (!observation.ok) {
        return { action: { ok: false, type: action.type, executed: false, error: 'relocate-observe-failed', stale, detail: observation.error }, observation };
      }
      const matches = matchSemantic(observation.snapshot.nodes, ref.semantic);
      if (matches.length === 0) {
        return { action: { ok: false, type: action.type, executed: false, error: 'relocate-not-found', stale }, observation, needsHandoff: true };
      }
      if (matches.length > 1) {
        return {
          action: { ok: false, type: action.type, executed: false, error: 'relocate-ambiguous', stale, candidateCount: matches.length },
          observation,
          needsHandoff: true
        };
      }
      const node = matches[0];
      relocated = { stale, fromRefId: ref.refId, toRefId: node.ref.refId };
      ref = node.ref;
      handle = this._handles.get(ref.refId);
    }

    if (!handle) {
      return { action: { ok: false, type: action.type, executed: false, error: 'missing-handle' }, observation: null };
    }

    let dispatched = false;
    let outcome;
    try {
      if (action.type === 'click') {
        dispatched = true;
        outcome = await this._callClick(handle.objectId, this.active.sessionId);
      } else if (action.type === 'fill') {
        dispatched = true;
        outcome = await this._callFill(handle.objectId, action.value, this.active.sessionId);
      } else {
        outcome = { ok: false, error: `unsupported-action: ${action.type}` };
      }
    } catch (err) {
      outcome = { ok: false, error: (err && err.message) || String(err) };
    }

    const observation = opts.observeAfter === false ? null : await this.observe();
    const ok = outcome.ok === true;
    return {
      // dispatched：是否已真正尝试把动作发给页面（stale/重定位/无句柄等前置失败为 false）；
      // uncertain：已发给页面但没有确认成功 —— 对不可逆动作（click）必须按「结果未知」处理（sent:true）
      action: {
        ok,
        type: action.type,
        executed: ok,
        dispatched,
        uncertain: dispatched && !ok,
        error: outcome.error || null,
        relocated,
        value: outcome.value
      },
      observation
    };
  }

  _staleReason(ref) {
    const a = this.active;
    if (!a) return 'no-active-target';
    if (ref.sessionId !== a.sessionId) return 'stale-session';
    if (ref.targetId !== a.targetId) return 'stale-target';
    if (ref.contextGeneration !== this.contextGeneration) return 'stale-context';
    if (ref.documentGeneration !== a.documentGeneration) return 'stale-document';
    if (ref.snapshotGeneration !== this.snapshotGeneration) return 'stale-snapshot';
    return null;
  }

  async _probeConnected(objectId, sessionId) {
    try {
      const r = await this.conn.send(
        'Runtime.callFunctionOn',
        { objectId, functionDeclaration: 'function(){ return this.isConnected === true; }', returnByValue: true },
        sessionId
      );
      if (r.exceptionDetails) return false;
      return !!(r.result && r.result.value === true);
    } catch {
      return false;
    }
  }

  async _callClick(objectId, sessionId) {
    const r = await this.conn.send(
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration: 'function(){ if (this.isConnected !== true) return { ok:false, error:"detached" }; this.click(); return { ok:true }; }',
        returnByValue: true
      },
      sessionId
    );
    if (r.exceptionDetails) {
      return { ok: false, error: (r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text || 'click-exception' };
    }
    return (r.result && r.result.value) || { ok: false, error: 'empty-click-result' };
  }

  async _callFill(objectId, value, sessionId) {
    const r = await this.conn.send(
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration: 'function(v){ if (this.isConnected !== true) return { ok:false, error:"detached" }; if (this.tagName === "INPUT" && this.type === "password") return { ok:false, error:"SENSITIVE_FIELD_BLOCKED" }; this.focus(); this.value = v; this.dispatchEvent(new Event("input", { bubbles:true })); this.dispatchEvent(new Event("change", { bubbles:true })); return { ok:true, value: this.value }; }',
        arguments: [{ value: value === undefined || value === null ? '' : String(value) }],
        returnByValue: true
      },
      sessionId
    );
    if (r.exceptionDetails) {
      return { ok: false, error: (r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text || 'fill-exception' };
    }
    return (r.result && r.result.value) || { ok: false, error: 'empty-fill-result' };
  }

  // ---------- 导航与等待 ----------

  async navigate(url, { timeoutMs = 8000 } = {}) {
    if (!this.active) return { ok: false, error: 'no-active-target', observation: null };
    const sess = this.active;
    const beforeLoads = sess.loadCount;
    let navError = null;
    try {
      const res = await this.conn.send('Page.navigate', { url }, sess.sessionId);
      if (res && res.errorText) navError = res.errorText;
    } catch (err) {
      navError = (err && err.message) || String(err);
    }
    const deadline = this.now() + timeoutMs;
    while (sess.loadCount <= beforeLoads && !sess.detached && this.now() < deadline) {
      await sleep(25);
    }
    const observation = await this.observe();
    if (this.active === sess && observation.ok) {
      this.lastFocus = await this._readFocus(sess.sessionId).catch(() => null);
    }
    return { ok: !navError && observation.ok, error: navError || (observation.ok ? null : observation.error), observation };
  }

  /**
   * 轮询等待条件成立；首次检查即成立时立即返回（无变化路径不强制等待）。
   */
  async waitFor(predicate, { timeoutMs = 3000, intervalMs = 50 } = {}) {
    const started = this.now();
    let observation = await this.observe();
    if (!observation.ok) return { matched: false, observation, timedOut: false, waitedMs: this.now() - started };
    if (predicate(observation.snapshot)) return { matched: true, observation, timedOut: false, waitedMs: this.now() - started };
    while (this.now() - started < timeoutMs) {
      await sleep(intervalMs);
      observation = await this.observe();
      if (!observation.ok) return { matched: false, observation, timedOut: false, waitedMs: this.now() - started };
      if (predicate(observation.snapshot)) return { matched: true, observation, timedOut: false, waitedMs: this.now() - started };
    }
    return { matched: false, observation, timedOut: true, waitedMs: this.now() - started };
  }

  // ---------- 目标 / 焦点管理 ----------

  async createTab(url, { background = false } = {}) {
    const created = await this.conn.send('Target.createTarget', { url, background: !!background });
    const targetId = created.targetId;
    this.knownTargetIds.add(targetId);
    const sess = await this._attach(targetId);
    await this._waitForSessionLoad(sess, 8000);
    let focus = null;
    let switched = false;
    if (!background) {
      try {
        await this.conn.send('Page.bringToFront', {}, sess.sessionId);
      } catch {
        /* 焦点读取会反映真实结果 */
      }
      focus = await this._readFocus(sess.sessionId).catch((e) => ({ focused: false, visible: false, error: e.message }));
      if (focus && focus.focused === true && focus.visible === true) {
        this._switchActive(sess, focus);
        switched = true;
      }
    } else {
      focus = await this._readFocus(sess.sessionId).catch(() => null);
    }
    return { targetId, background: !!background, switched, focus };
  }

  /**
   * 处理「不是本模块显式创建」的新 page target（例如页面脚本 window.open / 用户点链接弹新 tab）。
   * 只有 policy === 'unique-new-tab' 且恰好一个新 page 时才尝试切换；
   * 切换后必须重读真实焦点成功才承认 switched，否则保持原 active。
   */
  async handleNewTargets(policy = this.autoSwitch) {
    const targets = await this.listTargets();
    const newOnes = targets.filter((t) => !this.knownTargetIds.has(t.targetId));
    if (newOnes.length === 0) return { switched: false, reason: 'no-new-target', pending: [] };
    if (policy !== 'unique-new-tab') {
      return { switched: false, reason: `policy-${policy}`, pending: newOnes.map((t) => ({ targetId: t.targetId, url: t.url, title: t.title })) };
    }
    if (newOnes.length !== 1) {
      return {
        switched: false,
        reason: 'ambiguous-multiple-new-tabs',
        needsHandoff: true,
        pending: newOnes.map((t) => ({ targetId: t.targetId, url: t.url, title: t.title }))
      };
    }
    const nt = newOnes[0];
    const previousTargetId = this.active ? this.active.targetId : null;
    const sess = await this._attach(nt.targetId);
    let bringError = null;
    try {
      await this.conn.send('Page.bringToFront', {}, sess.sessionId);
    } catch (err) {
      bringError = (err && err.message) || String(err);
    }
    const focus = await this._readFocus(sess.sessionId).catch((e) => ({ focused: false, visible: false, error: e.message }));
    if (focus && focus.focused === true && focus.visible === true) {
      this._switchActive(sess, focus);
      return {
        switched: true,
        fromTargetId: previousTargetId,
        toTargetId: nt.targetId,
        url: nt.url,
        focus,
        classification: 'foreground'
      };
    }
    return { switched: false, reason: 'focus-not-acquired', attemptedTargetId: nt.targetId, focus, bringError, previousTargetId };
  }

  /**
   * 重新读取当前 active target 的真实焦点；焦点/可见性变化也会让旧上下文失效（contextGeneration 自增）。
   */
  async syncFocus() {
    if (!this.active) return { changed: false, reason: 'no-active-target', contextGeneration: this.contextGeneration };
    const focus = await this._readFocus(this.active.sessionId);
    const prev = this.lastFocus || { focused: true, visible: true };
    const changed = focus.focused !== prev.focused || focus.visible !== prev.visible;
    const previous = this.lastFocus;
    this.lastFocus = focus;
    if (changed) {
      this.contextGeneration += 1;
      this.snapshot = null;
      this._handles.clear();
    }
    return { changed, focus, previous, contextGeneration: this.contextGeneration };
  }

  async closeTarget(targetId) {
    const res = await this.conn.send('Target.closeTarget', { targetId });
    const deadline = this.now() + 1000;
    while (this.now() < deadline) {
      const sess = this.sessions.get(targetId);
      if (!sess || sess.detached) break;
      await sleep(25);
    }
    return res;
  }

  /**
   * 把某个已知 target 提到前台（不改变 active 归属；焦点是否变化由 syncFocus 重读真实焦点判定）。
   */
  async bringToFront(targetId) {
    const sess = this.sessions.get(targetId);
    if (!sess) throw new Error(`未知 target：${targetId}`);
    await this.conn.send('Page.bringToFront', {}, sess.sessionId);
    return this._readFocus(sess.sessionId);
  }

  /**
   * 显式切换 active 到指定 target：attach → bringToFront → 重读真实焦点，只有 focused && visible 才切换。
   * 用于从提交临时页签切回常驻页面（P1-B BrowserService）。
   */
  async focusTarget(targetId) {
    const targets = await this.listTargets();
    if (!targets.some((t) => t.targetId === targetId)) return { ok: false, reason: 'target-not-found', targetId };
    let sess;
    try {
      sess = await this._attach(targetId);
    } catch (err) {
      return { ok: false, reason: 'attach-failed', targetId, error: (err && err.message) || String(err) };
    }
    try {
      await this.conn.send('Page.bringToFront', {}, sess.sessionId);
    } catch (err) {
      return { ok: false, reason: 'bring-failed', targetId, error: (err && err.message) || String(err) };
    }
    const focus = await this._readFocus(sess.sessionId).catch((e) => ({ focused: false, visible: false, error: e.message }));
    if (focus && focus.focused === true && focus.visible === true) {
      if (!this.active || this.active.targetId !== targetId) this._switchActive(sess, focus);
      else this.lastFocus = focus;
      return { ok: true, focus, targetId };
    }
    return { ok: false, reason: 'focus-not-acquired', focus, targetId };
  }

  // ---------- 内部 ----------

  _sessionBySessionId(sessionId) {
    for (const sess of this.sessions.values()) {
      if (sess.sessionId === sessionId) return sess;
    }
    return null;
  }

  async _attach(targetId) {
    const existing = this.sessions.get(targetId);
    if (existing && !existing.detached) {
      this.knownTargetIds.add(targetId);
      return existing;
    }
    const r = await this.conn.send('Target.attachToTarget', { targetId, flatten: true });
    const sessionId = r.sessionId;
    const sess = { targetId, sessionId, documentGeneration: 1, detached: false, detachedAt: null, loadCount: 0 };
    this.sessions.set(targetId, sess);
    this.knownTargetIds.add(targetId);
    await this.conn.send('Page.enable', {}, sessionId);
    await this.conn.send('Runtime.enable', {}, sessionId);
    try {
      await this.conn.send('DOM.enable', {}, sessionId);
    } catch {
      /* DOM.enable 在部分版本返回非致命告警，可忽略 */
    }
    return sess;
  }

  _switchActive(sess, focus) {
    this.active = sess;
    this.contextGeneration += 1;
    this.snapshot = null;
    this.lastFocus = focus;
    this._handles.clear();
  }

  async _readFocus(sessionId) {
    const r = await this.conn.send(
      'Runtime.evaluate',
      {
        expression: 'JSON.stringify({ focused: document.hasFocus(), visible: document.visibilityState === "visible", visibilityState: document.visibilityState })',
        returnByValue: true
      },
      sessionId
    );
    if (r.exceptionDetails || !r.result || typeof r.result.value !== 'string') throw new Error('focus-read-failed');
    return JSON.parse(r.result.value);
  }

  async _waitForSessionLoad(sess, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (!sess.detached && Date.now() < deadline) {
      try {
        const r = await this.conn.send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }, sess.sessionId);
        if (r && r.result && (r.result.value === 'complete' || r.result.value === 'interactive')) return;
      } catch {
        /* 页面还未就绪，继续轮询 */
      }
      await sleep(30);
    }
  }
}

module.exports = {
  CdpConnection,
  CdpError,
  launchChrome,
  findChromeExecutable,
  BrowserAutomation,
  matchSemantic
};