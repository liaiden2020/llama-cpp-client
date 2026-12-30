'use strict';

/**
 * Llama 启动台 · browser-service.js（v4.7.0 P1-B：浏览器自动化主进程托管）
 *
 * 职责：把 src/shared/browser-automation.js 的 CDP 能力层包装成主进程单例服务：
 *   - 懒启动系统 Chrome / Edge（headless，临时 profile），缺浏览器 → BROWSER_UNAVAILABLE（fail-closed）
 *   - 串行队列：所有操作排队执行，避免并发操作同一 active target
 *   - 空闲回收（默认 180s，unref 定时器）与 dispose()（清定时器 + 关闭连接 + taskkill 进程树 + 删临时 profile）
 *   - 进程退出 / CDP 断开后自愈：下一次调用重新启动
 *   - 代理与 system-proxy 一致：settings.netProxy || detectSystemProxy() → --proxy-server 启动参数；
 *     带账号密码的代理无法用 --proxy-server 传递 → BROWSER_PROXY_UNSUPPORTED（不静默直连）
 *   - 常驻「读取页签」承载 browser-open / browser-observe；browser-submit / reconcile 探测使用独立临时页签，
 *     操作后关闭并切回读取页签
 *
 * 提交语义（与 docs/v4.7.0-P1-B-浏览器自动化接入-任务清单与设计稿.md §3.3 一致）：
 *   点击提交按钮是唯一不可逆动作。点击前任何失败抛 sent:false（编排层 → failed）；
 *   点击已发出后的异常 / 页面状态无法读取 / 点击返回 uncertain 抛 sent:true（编排层 → ambiguous）；
 *   点击后等待成功标记超时是「正常返回 matched:false」→ verify 失败 → 编排层 handoff(VERIFY_FAILED)，不自动重试。
 */

const { launchChrome, BrowserAutomation, matchSemantic } = require('../shared/browser-automation');
const { normalizeProxyUrl } = require('./system-proxy');
const { buildFindMatches } = require('../shared/web-assistant');

const MAX_SNAPSHOT_NODES = 60;
const DEFAULT_WAIT_MS = 5000;
const MIN_WAIT_MS = 500;
const MAX_WAIT_MS = 10000;
const DEFAULT_IDLE_MS = 180000;
const DEFAULT_STARTUP_TIMEOUT_MS = 15000;
const NAV_TIMEOUT_MS = 8000;
const SEARCH_NAV_TIMEOUT_MS = 10000;
const DEFAULT_PROBE_INTERVAL_MS = 150;
const DEFAULT_MAX_ARTICLE_CHARS = 12000;
const MIN_MAX_ARTICLE_CHARS = 1000;
const MAX_MAX_ARTICLE_CHARS = 20000;
const DEFAULT_SEARCH_LIMIT = 8;
const MAX_SEARCH_LIMIT = 10;
const SEARCH_WAIT_MS = 2500;

/** 默认搜索引擎顺序：本机实测 Bing 可达；其余作为回退（均通过无头浏览器 + 统一代理访问） */
const DEFAULT_SEARCH_ENGINES = Object.freeze([
  { key: 'bing', template: 'https://www.bing.com/search?q={q}' },
  { key: 'cn-bing', template: 'https://cn.bing.com/search?q={q}' },
  { key: 'duckduckgo', template: 'https://html.duckduckgo.com/html/?q={q}' },
  { key: 'baidu', template: 'https://www.baidu.com/s?wd={q}' }
]);

function buildSearchUrl(template, query) {
  const tpl = String(template || '').trim();
  const q = encodeURIComponent(String(query == null ? '' : query));
  if (!tpl) return '';
  if (tpl.includes('{q}')) return tpl.replace(/\{q\}/g, q);
  return `${tpl}${tpl.includes('?') ? '&' : '?'}q=${q}`;
}

function clampArticleChars(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return DEFAULT_MAX_ARTICLE_CHARS;
  return Math.min(MAX_MAX_ARTICLE_CHARS, Math.max(MIN_MAX_ARTICLE_CHARS, Math.round(v)));
}

class BrowserServiceError extends Error {
  constructor(code, message, sent = false) {
    super(message || code);
    this.name = 'BrowserServiceError';
    this.code = code;
    this.sent = !!sent;
  }
}

function bsError(code, message, sent = false) {
  return new BrowserServiceError(code, message, sent);
}

function normText(s) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
}

/**
 * 成功标记 / 对账标记匹配（纯函数，便于单测）：
 *   expect.text 或 expect.urlIncludes 至少一项；两者都有时任意命中即 matched（优先报告 text）。
 */
function matchExpectation(rawText, rawUrl, expect) {
  const text = normText(rawText);
  const url = String(rawUrl || '');
  const exp = expect && typeof expect === 'object' ? expect : {};
  const textNeedle = normText(exp.text || '');
  const urlNeedle = String(exp.urlIncludes || '').trim();
  if (textNeedle && text.indexOf(textNeedle) >= 0) {
    return { matched: true, matchedBy: 'text', matchedText: textNeedle };
  }
  if (urlNeedle && url.indexOf(urlNeedle) >= 0) {
    return { matched: true, matchedBy: 'url', matchedText: urlNeedle };
  }
  return { matched: false, matchedBy: null, matchedText: '' };
}

function summarizeSnapshot(snapshot, requestedUrl) {
  const all = snapshot && Array.isArray(snapshot.nodes) ? snapshot.nodes : [];
  const sliced = all.slice(0, MAX_SNAPSHOT_NODES).map((n) => ({
    role: String((n && n.role) || ''),
    name: String((n && n.name) || ''),
    testId: String((n && n.testId) || ''),
    containerText: String((n && n.containerText) || '')
  }));
  return {
    url: String(requestedUrl || (snapshot && snapshot.url) || ''),
    finalUrl: String((snapshot && snapshot.url) || ''),
    title: String((snapshot && snapshot.title) || ''),
    nodes: sliced,
    nodeCount: sliced.length,
    totalNodes: all.length,
    truncated: all.length > MAX_SNAPSHOT_NODES
  };
}

function createBrowserService(opts = {}) {
  const getProxy = typeof opts.getProxy === 'function' ? opts.getProxy : () => '';
  const getChromePath = typeof opts.getChromePath === 'function' ? opts.getChromePath : () => '';
  const headless = opts.headless !== false;
  const windowSize = opts.windowSize || '1280,900';
  const idleMs = Number.isFinite(opts.idleMs) && opts.idleMs > 0 ? opts.idleMs : DEFAULT_IDLE_MS;
  const startupTimeoutMs =
    Number.isFinite(opts.startupTimeoutMs) && opts.startupTimeoutMs > 0 ? opts.startupTimeoutMs : DEFAULT_STARTUP_TIMEOUT_MS;
  const launch = typeof opts.launch === 'function' ? opts.launch : launchChrome;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const probeIntervalMs =
    Number.isFinite(opts.probeIntervalMs) && opts.probeIntervalMs > 0 ? opts.probeIntervalMs : DEFAULT_PROBE_INTERVAL_MS;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const customSearchTemplate = typeof opts.searchUrlTemplate === 'string' ? opts.searchUrlTemplate.trim() : '';
  const searchEngines = customSearchTemplate
    ? [{ key: 'custom', template: customSearchTemplate }]
    : DEFAULT_SEARCH_ENGINES.map((e) => ({ key: e.key, template: e.template }));

  const state = {
    disposed: false,
    launching: null,
    procRec: null,
    auto: null,
    conn: null,
    alive: false,
    lastErrorCode: '',
    lastProxy: '',
    pageTargetId: null,
    hasOpenedPage: false,
    pending: 0,
    idleTimer: null,
    lastUsedAt: 0
  };
  let chain = Promise.resolve();

  function armIdle() {
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
    if (state.disposed || !state.auto || !(idleMs > 0)) return;
    const h = setTimeout(() => {
      state.idleTimer = null;
      if (state.pending > 0 || !state.auto) return;
      runOp(async () => {
        // 若空闲定时器触发前已有新的工具调用，跳过本次关闭并重新计时
        if (state.lastUsedAt && now() - state.lastUsedAt < idleMs) {
          armIdle();
          return;
        }
        await closeCurrent('IDLE');
      }).catch(() => {});
    }, idleMs);
    if (h && typeof h.unref === 'function') h.unref();
    state.idleTimer = h;
  }

  async function closeCurrent(reason) {
    const rec = state.procRec;
    const auto = state.auto;
    state.alive = false;
    state.auto = null;
    state.conn = null;
    state.procRec = null;
    state.pageTargetId = null;
    state.hasOpenedPage = false;
    try {
      if (auto && typeof auto.close === 'function') auto.close();
    } catch {
      /* ignore */
    }
    if (rec && typeof rec.close === 'function') {
      try {
        await rec.close();
      } catch {
        /* ignore */
      }
    }
  }

  async function reapIfDead() {
    if (!state.procRec) return;
    const proc = state.procRec.proc;
    const connClosed = !!(state.conn && state.conn.closed);
    const exited = !!(proc && proc.exitCode !== null && proc.exitCode !== undefined);
    if (!state.alive || !state.auto || connClosed || exited) {
      state.lastErrorCode = state.lastErrorCode || (connClosed ? 'CDP_DISCONNECTED' : exited ? 'BROWSER_EXITED' : 'BROWSER_DEAD');
      await closeCurrent('REAP');
    }
  }

  function buildLaunchArgs() {
    const extraArgs = [];
    let proxyRaw = '';
    try {
      proxyRaw = String(getProxy() || '').trim();
    } catch {
      proxyRaw = '';
    }
    if (proxyRaw) {
      const norm = normalizeProxyUrl(proxyRaw);
      if (!norm) {
        throw bsError('BROWSER_PROXY_UNSUPPORTED', '代理地址无法被浏览器识别（仅支持 http/https 代理），请检查设置中的统一代理', false);
      }
      let hasCreds = false;
      try {
        const u = new URL(norm);
        hasCreds = !!(u.username || u.password);
      } catch {
        hasCreds = false;
      }
      if (hasCreds) {
        throw bsError(
          'BROWSER_PROXY_UNSUPPORTED',
          '浏览器自动化暂不支持带账号密码的代理（--proxy-server 无法内联认证）；请改用无认证代理或留空直连',
          false
        );
      }
      extraArgs.push(`--proxy-server=${norm}`);
      state.lastProxy = norm;
    } else {
      state.lastProxy = '';
    }
    return extraArgs;
  }

  async function ensureBrowser() {
    if (state.disposed) throw bsError('BROWSER_DISPOSED', '浏览器服务已关闭', false);
    await reapIfDead();
    if (state.auto && state.alive) return state;
    if (state.launching) return state.launching;

    const task = (async () => {
      const extraArgs = buildLaunchArgs();
      let res;
      try {
        res = await launch({
          chromePath: getChromePath() || undefined,
          headless,
          windowSize,
          startupTimeoutMs,
          extraArgs
        });
      } catch (err) {
        if (err instanceof BrowserServiceError) throw err;
        state.lastErrorCode = 'BROWSER_UNAVAILABLE';
        throw bsError('BROWSER_UNAVAILABLE', (err && err.message) || '未找到可用的 Chrome / Edge，或浏览器启动失败', false);
      }
      try {
        const conn = res && res.connection;
        if (!conn) throw new Error('浏览器启动未返回 CDP 连接');
        const auto = new BrowserAutomation(conn);
        await auto.init();
        state.conn = conn;
        state.auto = auto;
        state.procRec = res;
        state.alive = true;
        state.lastErrorCode = '';
        state.pageTargetId = auto.active ? auto.active.targetId : null;
        state.hasOpenedPage = false;
        if (res.proc && typeof res.proc.once === 'function') {
          res.proc.once('exit', () => {
            if (state.procRec === res) {
              state.alive = false;
              state.lastErrorCode = 'BROWSER_EXITED';
            }
          });
        }
      } catch (err) {
        try {
          if (res && typeof res.close === 'function') await res.close();
        } catch {
          /* ignore */
        }
        state.lastErrorCode = 'BROWSER_UNAVAILABLE';
        throw bsError('BROWSER_UNAVAILABLE', `浏览器初始化失败：${(err && err.message) || err}`, false);
      }
    })();
    state.launching = task;
    try {
      await task;
    } finally {
      if (state.launching === task) state.launching = null;
    }
    return state;
  }

  async function ensureReadPage() {
    await ensureBrowser();
    const auto = state.auto;
    let targets;
    try {
      targets = await auto.listTargets();
    } catch (err) {
      state.alive = false;
      state.lastErrorCode = 'CDP_DISCONNECTED';
      throw bsError('CDP_DISCONNECTED', `浏览器连接异常：${(err && err.message) || err}`, false);
    }
    let pageTid = state.pageTargetId;
    if (!pageTid || !targets.some((t) => t.targetId === pageTid)) {
      const fallback = targets.find((t) => t.type === 'page');
      if (!fallback) {
        state.pageTargetId = null;
        throw bsError('NO_PAGE', '没有可用的浏览器页面，请先打开网页', false);
      }
      pageTid = fallback.targetId;
      state.pageTargetId = pageTid;
    }
    if (!auto.active || auto.active.targetId !== pageTid || auto.active.detached) {
      const fr = await auto.focusTarget(pageTid);
      if (!fr || !fr.ok) {
        throw bsError('TAB_FOCUS_FAILED', `无法切换到浏览器页面（${(fr && fr.reason) || 'focus-failed'}），请重试`, false);
      }
    }
    return auto;
  }

  async function doOpen(url) {
    const auto = await ensureReadPage();
    const nav = await auto.navigate(url, { timeoutMs: NAV_TIMEOUT_MS });
    if (!nav || !nav.ok || !nav.observation || !nav.observation.ok) {
      const detail = (nav && (nav.error || (nav.observation && nav.observation.error))) || '导航失败';
      throw bsError('NAV_FAILED', `打开网页失败：${detail}`, false);
    }
    state.hasOpenedPage = true;
    return summarizeSnapshot(nav.observation.snapshot, url);
  }

  async function doObserve() {
    if (state.disposed) throw bsError('BROWSER_DISPOSED', '浏览器服务已关闭', false);
    if (!state.hasOpenedPage) {
      throw bsError('NO_PAGE', '尚未打开任何网页，请先发送要打开的网址', false);
    }
    const auto = await ensureReadPage();
    const obs = await auto.observe();
    if (!obs || !obs.ok || !obs.snapshot) {
      throw bsError('OBSERVE_FAILED', `重新观察页面失败：${(obs && obs.error) || 'unknown'}`, false);
    }
    return summarizeSnapshot(obs.snapshot, obs.snapshot.url);
  }

  function clampWait(waitMs) {
    const n = Number(waitMs);
    if (!Number.isFinite(n)) return DEFAULT_WAIT_MS;
    return Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, Math.round(n)));
  }

  async function doSubmit(args) {
    await ensureBrowser();
    const auto = state.auto;
    const waitMs = clampWait(args.waitMs);
    const requestedUrl = String(args.url || '');
    const fields = Array.isArray(args.fields) ? args.fields : [];
    let tempTid = null;
    try {
      // P0：打开独立临时页签并导航
      let created;
      try {
        created = await auto.createTab('about:blank', { background: false });
      } catch (err) {
        throw bsError('NAV_FAILED', `无法打开浏览器页签：${(err && err.message) || err}`, false);
      }
      tempTid = created.targetId;
      if (!created.switched) {
        const fr = await auto.focusTarget(tempTid);
        if (!fr || !fr.ok) {
          throw bsError('TAB_FOCUS_FAILED', '提交页签未能获得焦点，已停止（未填写、未提交）', false);
        }
      }
      const nav = await auto.navigate(requestedUrl, { timeoutMs: NAV_TIMEOUT_MS });
      if (!nav || !nav.ok || !nav.observation || !nav.observation.ok) {
        const detail = (nav && (nav.error || (nav.observation && nav.observation.error))) || '导航失败';
        throw bsError('NAV_FAILED', `打开提交页面失败：${detail}`, false);
      }

      // P1：预检（零副作用）——标记预存在拒绝、所有目标严格唯一
      let obs = nav.observation;
      let preState;
      try {
        preState = await auto.pageState();
      } catch (err) {
        preState = { ok: false, error: (err && err.message) || String(err) };
      }
      if (!preState || !preState.ok) {
        throw bsError('OBSERVE_FAILED', `无法读取提交页面：${(preState && preState.error) || 'unknown'}`, false);
      }
      if (matchExpectation(preState.text, preState.url, args.expect).matched) {
        throw bsError('MARKER_ALREADY_PRESENT', '提交前页面上已出现成功标记，无法区分旧结果与新提交，已停止（未填写、未提交）', false);
      }
      const fieldNodes = [];
      for (let i = 0; i < fields.length; i++) {
        const f = fields[i];
        const matches = matchSemantic(obs.snapshot.nodes, f.target);
        const label = (f.target && f.target.name) || `#${i + 1}`;
        if (matches.length === 0) {
          throw bsError('TARGET_NOT_FOUND', `第 ${i + 1} 个字段「${label}」未在页面找到，已停止（未填写、未提交）`, false);
        }
        if (matches.length > 1) {
          throw bsError('TARGET_AMBIGUOUS', `第 ${i + 1} 个字段「${label}」匹配到 ${matches.length} 个元素（须唯一），已停止（未填写、未提交）`, false);
        }
        fieldNodes.push(matches[0]);
      }
      const submitMatches = matchSemantic(obs.snapshot.nodes, args.submit);
      const submitLabel = (args.submit && args.submit.name) || '提交';
      if (submitMatches.length === 0) {
        throw bsError('TARGET_NOT_FOUND', `提交按钮「${submitLabel}」未在页面找到，已停止（未提交）`, false);
      }
      if (submitMatches.length > 1) {
        throw bsError('TARGET_AMBIGUOUS', `提交按钮「${submitLabel}」匹配到 ${submitMatches.length} 个元素（须唯一），已停止（未提交）`, false);
      }

      // P2：填写（本地 DOM 状态，视为可丢弃；失败一律 sent:false）
      for (let i = 0; i < fields.length; i++) {
        let res;
        try {
          res = await auto.act(fieldNodes[i], { type: 'fill', value: fields[i].value }, { observeAfter: false });
        } catch (err) {
          throw bsError('FILL_FAILED', `填写第 ${i + 1} 个字段失败：${(err && err.message) || err}，已停止（未提交）`, false);
        }
        const actObj = (res && res.action) || {};
        if (actObj.ok !== true) {
          const errCode = String(actObj.error || 'unknown');
          if (errCode === 'SENSITIVE_FIELD_BLOCKED') {
            throw bsError('SENSITIVE_FIELD_BLOCKED', `第 ${i + 1} 个字段是密码框，浏览器工具不会填写密码，已停止（未提交）`, false);
          }
          throw bsError('FILL_FAILED', `填写第 ${i + 1} 个字段失败（${errCode}），已停止（未提交）`, false);
        }
      }

      // P3：点击前重新观察并重新唯一匹配提交按钮（填写可能改变 DOM）
      const reObs = await auto.observe();
      if (!reObs || !reObs.ok || !reObs.snapshot) {
        throw bsError('OBSERVE_FAILED', '点击前重新观察页面失败，已停止（未提交）', false);
      }
      obs = reObs;
      const submitAgain = matchSemantic(obs.snapshot.nodes, args.submit);
      if (submitAgain.length === 0) {
        throw bsError('TARGET_NOT_FOUND', `点击前提交按钮「${submitLabel}」未找到，已停止（未提交）`, false);
      }
      if (submitAgain.length > 1) {
        throw bsError('TARGET_AMBIGUOUS', `点击前提交按钮「${submitLabel}」匹配到 ${submitAgain.length} 个元素（须唯一），已停止（未提交）`, false);
      }

      // P4：点击（唯一不可逆动作）——只要已尝试发给页面而结果不是 ok，一律按 sent:true（ambiguous）处理
      let clickRes;
      try {
        clickRes = await auto.act(submitAgain[0], { type: 'click' }, { observeAfter: false });
      } catch (err) {
        throw bsError('CLICK_OUTCOME_UNKNOWN', `点击提交后未收到确认结果：${(err && err.message) || err}`, true);
      }
      const clickAct = (clickRes && clickRes.action) || {};
      if (clickAct.ok !== true) {
        const errCode = String(clickAct.error || 'unknown');
        if (clickAct.dispatched !== true) {
          throw bsError('CLICK_NOT_EXECUTED', `点击提交未执行（${errCode}），未产生外部提交`, false);
        }
        throw bsError('CLICK_OUTCOME_UNKNOWN', `点击提交后结果未知（${errCode}）`, true);
      }

      // P5：轮询页面可见文本与地址，等待成功标记（超时属于正常返回 matched:false → verify 失败 → handoff）
      const started = now();
      const deadline = started + waitMs;
      let matched = false;
      let matchedBy = null;
      let matchedText = '';
      let finalUrl = '';
      for (;;) {
        let st;
        try {
          st = await auto.pageState();
        } catch (err) {
          st = { ok: false, error: (err && err.message) || String(err) };
        }
        if (!st || !st.ok) {
          throw bsError('CLICK_OUTCOME_UNKNOWN', `点击提交后读取页面结果失败：${(st && st.error) || 'unknown'}`, true);
        }
        finalUrl = st.url || '';
        const mm = matchExpectation(st.text, st.url, args.expect);
        if (mm.matched) {
          matched = true;
          matchedBy = mm.matchedBy;
          matchedText = mm.matchedText;
          break;
        }
        if (now() >= deadline) break;
        await sleep(probeIntervalMs);
      }
      const waitedMs = Math.max(0, now() - started);
      let title = '';
      try {
        const tObs = await auto.observe();
        if (tObs && tObs.ok && tObs.snapshot) title = String(tObs.snapshot.title || '');
      } catch {
        /* 标题仅用于展示，失败不影响结论 */
      }
      return {
        matched,
        matchedBy: matchedBy || null,
        matchedText: matchedText || '',
        waitedMs,
        finalUrl,
        title,
        expect: { text: String((args.expect && args.expect.text) || ''), urlIncludes: String((args.expect && args.expect.urlIncludes) || '') }
      };
    } finally {
      if (tempTid) {
        try {
          await auto.closeTarget(tempTid);
        } catch {
          /* ignore */
        }
        if (state.pageTargetId && state.pageTargetId !== tempTid) {
          try {
            await auto.focusTarget(state.pageTargetId);
          } catch {
            /* 切回失败时下一次 ensureReadPage 会再尝试 */
          }
        }
      }
    }
  }

  async function doProbe(url, expect) {
    await ensureBrowser();
    const auto = state.auto;
    let tempTid = null;
    try {
      let created;
      try {
        created = await auto.createTab('about:blank', { background: false });
      } catch (err) {
        return { ok: false, reason: 'navigate-failed', detail: `create-tab-failed: ${(err && err.message) || err}` };
      }
      tempTid = created.targetId;
      if (!created.switched) {
        const fr = await auto.focusTarget(tempTid);
        if (!fr || !fr.ok) return { ok: false, reason: 'navigate-failed', detail: 'focus-failed' };
      }
      const nav = await auto.navigate(url, { timeoutMs: NAV_TIMEOUT_MS });
      if (!nav || !nav.ok || !nav.observation || !nav.observation.ok) {
        const detail = (nav && (nav.error || (nav.observation && nav.observation.error))) || 'nav-failed';
        return { ok: false, reason: 'navigate-failed', detail: String(detail) };
      }
      const st = await auto.pageState();
      if (!st || !st.ok) return { ok: false, reason: 'navigate-failed', detail: (st && st.error) || 'page-state-failed' };
      const mm = matchExpectation(st.text, st.url, expect);
      return { ok: true, matched: mm.matched, matchedBy: mm.matchedBy, matchedText: mm.matchedText, url: st.url || url };
    } finally {
      if (tempTid) {
        try {
          await auto.closeTarget(tempTid);
        } catch {
          /* ignore */
        }
        if (state.pageTargetId && state.pageTargetId !== tempTid) {
          try {
            await auto.focusTarget(state.pageTargetId);
          } catch {
            /* ignore */
          }
        }
      }
    }
  }

  /** 在独立临时页签执行只读操作，结束后关闭并切回读取页签（不污染当前读取页） */
  async function withTempTab(fn) {
    await ensureBrowser();
    const auto = state.auto;
    let tempTid = null;
    try {
      let created;
      try {
        created = await auto.createTab('about:blank', { background: false });
      } catch (err) {
        throw bsError('NAV_FAILED', `无法打开浏览器页签：${(err && err.message) || err}`, false);
      }
      tempTid = created.targetId;
      if (!created.switched) {
        const fr = await auto.focusTarget(tempTid);
        if (!fr || !fr.ok) throw bsError('TAB_FOCUS_FAILED', '搜索页签未能获得焦点，请重试', false);
      }
      return await fn(auto, tempTid);
    } finally {
      if (tempTid) {
        try {
          await auto.closeTarget(tempTid);
        } catch {
          /* ignore */
        }
        if (state.pageTargetId && state.pageTargetId !== tempTid) {
          try {
            await auto.focusTarget(state.pageTargetId);
          } catch {
            /* 切回失败时下一次 ensureReadPage 会再尝试 */
          }
        }
      }
    }
  }

  async function doSearch(query, limit) {
    const q = String(query == null ? '' : query).replace(/\s+/g, ' ').trim();
    if (!q) throw bsError('INVALID_QUERY', '搜索关键词不能为空', false);
    const lim = Math.min(MAX_SEARCH_LIMIT, Math.max(1, Math.round(Number(limit)) || DEFAULT_SEARCH_LIMIT));
    const attempts = [];
    for (const eng of searchEngines) {
      const searchUrl = buildSearchUrl(eng.template, q);
      if (!searchUrl) continue;
      try {
        const r = await withTempTab(async (auto) => {
          const nav = await auto.navigate(searchUrl, { timeoutMs: SEARCH_NAV_TIMEOUT_MS });
          if (!nav || !nav.ok || !nav.observation || !nav.observation.ok) {
            const detail = (nav && (nav.error || (nav.observation && nav.observation.error))) || '导航失败';
            return { ok: false, reason: `导航失败：${detail}` };
          }
          const deadline = now() + SEARCH_WAIT_MS;
          let last = null;
          let blocked = false;
          for (;;) {
            const ex = await auto.extractSearchResults(eng.key);
            last = ex;
            if (ex && ex.ok && ex.data) {
              if (ex.data.results.length) return { ok: true, data: ex.data };
              blocked = !!ex.data.blocked;
              if (blocked) break;
            }
            if (now() >= deadline) break;
            await sleep(250);
          }
          return { ok: false, reason: blocked ? '被搜索页安全验证拦截' : (last && last.error) || '没有解析到结果' };
        });
        if (r && r.ok && r.data) {
          const seen = new Set();
          const results = [];
          for (const it of r.data.results) {
            if (!it || typeof it.url !== 'string' || !/^https?:\/\//i.test(it.url)) continue;
            const title = String(it.title || '').replace(/\s+/g, ' ').trim();
            if (!title) continue;
            const key = it.url.replace(/#.*$/, '').replace(/\/$/, '');
            if (seen.has(key)) continue;
            seen.add(key);
            results.push({
              title: title.slice(0, 160),
              url: it.url,
              snippet: String(it.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 280)
            });
            if (results.length >= lim) break;
          }
          if (results.length) {
            return { query: q, engine: r.data.engine || eng.key, searchUrl, results, total: results.length };
          }
        }
        attempts.push(`${eng.key}：${(r && r.reason) || '无结果'}`);
      } catch (err) {
        attempts.push(`${eng.key}：${(err && err.message) || '请求失败'}`);
      }
    }
    throw bsError(
      'SEARCH_FAILED',
      `联网搜索没有返回可用结果（${attempts.join('；').slice(0, 220) || '无可用搜索引擎'}）。请检查网络或在「设置 → 下载与网络」配置代理后重试。`,
      false
    );
  }

  async function doRead(args) {
    const input = args && typeof args === 'object' ? args : {};
    const url = typeof input.url === 'string' ? input.url.trim() : '';
    const maxChars = clampArticleChars(input.maxChars);
    const auto = await ensureReadPage();
    let requestedUrl = '';
    if (url) {
      const nav = await auto.navigate(url, { timeoutMs: NAV_TIMEOUT_MS });
      if (!nav || !nav.ok || !nav.observation || !nav.observation.ok) {
        const detail = (nav && (nav.error || (nav.observation && nav.observation.error))) || '导航失败';
        throw bsError('NAV_FAILED', `打开网页失败：${detail}`, false);
      }
      state.hasOpenedPage = true;
      requestedUrl = url;
    } else if (!state.hasOpenedPage) {
      throw bsError('NO_PAGE', '尚未打开任何网页，请先给出要读取的网址（例如「总结 https://example.com」）', false);
    }
    let ex = await auto.extractArticle(maxChars);
    if (!ex.ok) throw bsError('READ_FAILED', `读取页面正文失败：${ex.error || 'unknown'}`, false);
    let article = ex.article || {};
    // 单页应用/懒加载页面：正文过短时短暂等待并重试抽取
    if (String(article.text || '').trim().length < 40) {
      for (let i = 0; i < 4; i++) {
        await sleep(300);
        const again = await auto.extractArticle(maxChars);
        if (again.ok && again.article && String(again.article.text || '').trim().length > String(article.text || '').trim().length) {
          article = again.article;
          if (String(article.text || '').trim().length >= 120) break;
        }
      }
    }
    const finalUrl = String(article.url || requestedUrl || '');
    const text = String(article.text || '').trim();
    const result = {
      requestedUrl,
      url: finalUrl,
      finalUrl,
      title: String(article.title || '').trim(),
      siteName: String(article.siteName || '').trim(),
      description: String(article.description || '').trim(),
      headings: Array.isArray(article.headings) ? article.headings.slice(0, 20).map((x) => String(x).slice(0, 200)) : [],
      text,
      charCount: Number(article.charCount) || text.length,
      truncated: !!article.truncated,
      maxChars
    };
    if (!result.text && !result.description) {
      throw bsError('READ_EMPTY', '页面没有可提取的正文（可能需要登录、由 JavaScript 动态加载，或内容位于图片/PDF 中）', false);
    }
    return result;
  }

  async function doFind(query, limit) {
    const q = String(query == null ? '' : query).replace(/\s+/g, ' ').trim();
    if (!q) throw bsError('INVALID_QUERY', '页内检索关键词不能为空', false);
    const lim = Math.min(10, Math.max(1, Math.round(Number(limit)) || 5));
    if (!state.hasOpenedPage) {
      throw bsError('NO_PAGE', '尚未打开任何网页，请先打开或总结一个网页后再做页内检索', false);
    }
    const auto = await ensureReadPage();
    const ex = await auto.extractArticle(MAX_MAX_ARTICLE_CHARS);
    if (!ex || !ex.ok || !ex.article) {
      throw bsError('FIND_FAILED', `读取当前页面失败：${(ex && ex.error) || 'unknown'}`, false);
    }
    const article = ex.article || {};
    const body = [String(article.text || ''), String(article.description || ''), ...(Array.isArray(article.headings) ? article.headings : [])].join('\n');
    const found = buildFindMatches(body, q, { limit: lim, maxSnippet: 220 });
    return {
      query: q,
      url: String(article.url || ''),
      title: String(article.title || ''),
      total: found.total,
      matches: (found.matches || []).map((m) => ({ snippet: String(m.snippet || ''), matched: String(m.text || '') })),
      textLength: body.length,
      terms: found.terms || []
    };
  }

  async function withSlot(fn) {
    if (state.disposed) throw bsError('BROWSER_DISPOSED', '浏览器服务已关闭', false);
    state.pending += 1;
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
    try {
      return await fn();
    } finally {
      state.pending -= 1;
      state.lastUsedAt = now();
      armIdle();
    }
  }

  function runOp(fn) {
    if (state.disposed) return Promise.reject(bsError('BROWSER_DISPOSED', '浏览器服务已关闭', false));
    const p = chain.then(() => withSlot(fn));
    chain = p.catch(() => {});
    return p;
  }

  function open(url) {
    return runOp(() => doOpen(url));
  }

  function observe() {
    return runOp(() => doObserve());
  }

  function submit(args) {
    return runOp(() => doSubmit(args || {}));
  }

  function probe(url, expect) {
    return runOp(() => doProbe(url, expect || {}));
  }

  function search(query, opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    return runOp(() => doSearch(query, o.limit));
  }

  function read(arg) {
    const a = typeof arg === 'string' ? { url: arg } : arg || {};
    return runOp(() => doRead(a));
  }

  function find(query, opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    return runOp(() => doFind(query, o.limit));
  }

  function status() {
    return {
      alive: !!(state.auto && state.alive && !(state.conn && state.conn.closed)),
      launching: !!state.launching,
      queued: state.pending,
      idleScheduled: !!state.idleTimer,
      hasProxy: !!state.lastProxy,
      proxy: state.lastProxy || '',
      disposed: state.disposed,
      lastErrorCode: state.lastErrorCode,
      pageTargetId: state.pageTargetId || null,
      hasOpenedPage: !!state.hasOpenedPage
    };
  }

  async function dispose() {
    if (state.disposed) return;
    state.disposed = true;
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
    // 等在途队列结束（最多 3 秒），之后强制关闭连接、结束进程树并清理临时 profile
    await Promise.race([chain.catch(() => {}), sleep(3000)]);
    try {
      if (state.launching) await state.launching.catch(() => {});
    } catch {
      /* ignore */
    }
    await closeCurrent('DISPOSE');
  }

  return { open, observe, submit, probe, search, read, find, status, dispose };
}

module.exports = {
  createBrowserService,
  BrowserServiceError,
  matchExpectation,
  summarizeSnapshot,
  buildSearchUrl,
  clampArticleChars,
  DEFAULT_SEARCH_ENGINES,
  MAX_SNAPSHOT_NODES,
  DEFAULT_MAX_ARTICLE_CHARS,
  MIN_MAX_ARTICLE_CHARS,
  MAX_MAX_ARTICLE_CHARS,
  DEFAULT_SEARCH_LIMIT,
  MAX_SEARCH_LIMIT
};