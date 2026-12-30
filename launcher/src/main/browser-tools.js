'use strict';

/**
 * Llama 启动台 · browser-tools.js（v4.7.0 P1-B：浏览器自动化工具契约）
 *
 * 读工具：
 *   - browser-open    : 打开 URL 并返回页面可见元素快照（≤60 节点）
 *   - browser-observe : 重新观察当前读取页签
 * 写工具（必须审批）：
 *   - browser-submit  : 自包含的一次表单提交（独立页签 → 预检 → 填写 → 点击一次 → 等待成功标记 → 关闭页签）
 *                       + 只读 reconcile（GET 对账页查标记，只返回 committed / unknown，永不返回 not_committed）
 *
 * 契约约束（对应 docs/v4.7.0-P1-B-浏览器自动化接入-任务清单与设计稿.md §3）：
 *   - validate(args) 返回错误字符串数组（由 orch.plan 转 VALIDATION，不落账）
 *   - 点击前任何失败 ToolError{sent:false} → 编排层 failed；点击已发出后的异常/未知 ToolError{sent:true} → ambiguous
 *   - 点击后未见成功标记：invoke 正常返回 matched:false → verify 失败 → 编排层 handoff(VERIFY_FAILED)
 *   - describe(args) 只做白名单投影：不包含页面内容 / 账本原文
 */

const { ToolError } = require('../shared/agent-orchestrator');
const { matchExpectation } = require('./browser-service');

const MAX_URL_LEN = 2048;
const MAX_FIELD_VALUE_LEN = 2000;
const MAX_TARGET_NAME_LEN = 80;
const MAX_CONTAINER_TEXT_LEN = 120;
const MAX_MARKER_LEN = 120;
const MAX_FIELDS = 10;
const MIN_WAIT_MS = 500;
const MAX_WAIT_MS = 10000;
const DEFAULT_WAIT_MS = 5000;
const MAX_ARGS_BYTES = 16 * 1024;
const MAX_QUERY_LEN = 200;
const MAX_SEARCH_LIMIT = 10;
const MAX_FIND_LIMIT = 10;
const MIN_READ_CHARS = 1000;
const MAX_READ_CHARS = 20000;

const FIELD_ROLES = Object.freeze(['textbox', 'combobox']);
const SUBMIT_ROLES = Object.freeze(['button']);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function validateUrlString(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, code: 'INVALID_URL', message: '网址不能为空' };
  }
  const s = raw.trim();
  if (s.length > MAX_URL_LEN) {
    return { ok: false, code: 'URL_TOO_LONG', message: `网址长度不能超过 ${MAX_URL_LEN} 字符` };
  }
  let u;
  try {
    u = new URL(s);
  } catch {
    return { ok: false, code: 'INVALID_URL', message: '网址格式不合法（示例：https://example.com）' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, code: 'URL_SCHEME_BLOCKED', message: '只允许 http:// 或 https:// 网址' };
  }
  if (u.username || u.password) {
    return { ok: false, code: 'URL_HAS_CREDENTIALS', message: '网址中不允许包含账号密码' };
  }
  if (!u.hostname) {
    return { ok: false, code: 'INVALID_URL', message: '网址缺少主机名' };
  }
  return { ok: true, url: s };
}

function validateBrowserOpenArgs(args) {
  const errors = [];
  if (!isPlainObject(args)) return ['browser-open 参数应为对象 { url }'];
  const extra = Object.keys(args).filter((k) => k !== 'url');
  if (extra.length) errors.push(`browser-open 不允许的字段：${extra.join(', ')}`);
  if (!('url' in args)) errors.push('url 必填');
  else {
    const u = validateUrlString(args.url);
    if (!u.ok) errors.push(`url：${u.message}`);
  }
  return errors;
}

function validateBrowserObserveArgs(args) {
  if (args === undefined) return [];
  if (!isPlainObject(args)) return ['browser-observe 参数应为空对象 {}'];
  const keys = Object.keys(args);
  if (keys.length) return [`browser-observe 不接受参数：${keys.join(', ')}`];
  return [];
}

function validateWebSearchArgs(args) {
  const errors = [];
  if (!isPlainObject(args)) return ['web-search 参数应为对象 { query, limit? }'];
  const extra = Object.keys(args).filter((k) => k !== 'query' && k !== 'limit');
  if (extra.length) errors.push(`web-search 不允许的字段：${extra.join(', ')}`);
  if (typeof args.query !== 'string' || !args.query.trim()) errors.push('query 必须是非空字符串');
  else if (args.query.trim().length > MAX_QUERY_LEN) errors.push(`query 不能超过 ${MAX_QUERY_LEN} 字符`);
  if (args.limit !== undefined) {
    if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > MAX_SEARCH_LIMIT) {
      errors.push(`limit 必须是 1–${MAX_SEARCH_LIMIT} 之间的整数`);
    }
  }
  return errors;
}

function validateBrowserReadArgs(args) {
  if (args === undefined) return [];
  if (!isPlainObject(args)) return ['browser-read 参数应为对象 { url?, maxChars? }'];
  const errors = [];
  const extra = Object.keys(args).filter((k) => k !== 'url' && k !== 'maxChars');
  if (extra.length) errors.push(`browser-read 不允许的字段：${extra.join(', ')}`);
  if (args.url !== undefined) {
    const u = validateUrlString(args.url);
    if (!u.ok) errors.push(`url：${u.message}`);
  }
  if (args.maxChars !== undefined) {
    if (!Number.isInteger(args.maxChars) || args.maxChars < MIN_READ_CHARS || args.maxChars > MAX_READ_CHARS) {
      errors.push(`maxChars 必须是 ${MIN_READ_CHARS}–${MAX_READ_CHARS} 之间的整数`);
    }
  }
  return errors;
}

function validateBrowserFindArgs(args) {
  const errors = [];
  if (!isPlainObject(args)) return ['browser-find 参数应为对象 { query, limit? }'];
  const extra = Object.keys(args).filter((k) => k !== 'query' && k !== 'limit');
  if (extra.length) errors.push(`browser-find 不允许的字段：${extra.join(', ')}`);
  if (typeof args.query !== 'string' || !args.query.trim()) errors.push('query 必须是非空字符串');
  else if (args.query.trim().length > MAX_QUERY_LEN) errors.push(`query 不能超过 ${MAX_QUERY_LEN} 字符`);
  if (args.limit !== undefined) {
    if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > MAX_FIND_LIMIT) {
      errors.push(`limit 必须是 1–${MAX_FIND_LIMIT} 之间的整数`);
    }
  }
  return errors;
}

function targetErrors(raw, roles, at, errors) {
  if (!isPlainObject(raw)) {
    errors.push(`${at} 应为对象 { role, name, testId?, containerText? }`);
    return;
  }
  const allowed = ['role', 'name', 'testId', 'containerText'];
  const extra = Object.keys(raw).filter((k) => !allowed.includes(k));
  if (extra.length) errors.push(`${at} 不允许的字段：${extra.join(', ')}`);
  if (!roles.includes(raw.role)) errors.push(`${at}.role 必须是 ${roles.join(' / ')} 之一`);
  if (typeof raw.name !== 'string' || !raw.name.trim()) errors.push(`${at}.name 必须是非空字符串`);
  else if (raw.name.trim().length > MAX_TARGET_NAME_LEN) errors.push(`${at}.name 不能超过 ${MAX_TARGET_NAME_LEN} 字符`);
  if (raw.testId !== undefined) {
    if (typeof raw.testId !== 'string') errors.push(`${at}.testId 必须是字符串`);
    else if (raw.testId.length > 100) errors.push(`${at}.testId 过长`);
  }
  if (raw.containerText !== undefined) {
    if (typeof raw.containerText !== 'string') errors.push(`${at}.containerText 必须是字符串`);
    else if (raw.containerText.length > MAX_CONTAINER_TEXT_LEN) errors.push(`${at}.containerText 不能超过 ${MAX_CONTAINER_TEXT_LEN} 字符`);
  }
}

function markerErrors(exp, at, errors, required) {
  if (!isPlainObject(exp)) {
    errors.push(`${at} 应为对象 { text?, urlIncludes? }`);
    return;
  }
  const allowed = ['text', 'urlIncludes'];
  const extra = Object.keys(exp).filter((k) => !allowed.includes(k));
  if (extra.length) errors.push(`${at} 不允许的字段：${extra.join(', ')}`);
  let count = 0;
  for (const k of allowed) {
    if (exp[k] === undefined) continue;
    if (typeof exp[k] !== 'string') {
      errors.push(`${at}.${k} 必须是字符串`);
      continue;
    }
    const v = exp[k].trim();
    if (v) {
      count += 1;
      if (v.length > MAX_MARKER_LEN) errors.push(`${at}.${k} 不能超过 ${MAX_MARKER_LEN} 字符`);
    }
  }
  if (required && count === 0) errors.push(`${at} 至少需要 text 或 urlIncludes 之一（非空）`);
}

function validateBrowserSubmitArgs(args) {
  const errors = [];
  if (!isPlainObject(args)) return ['browser-submit 参数应为对象'];
  const topAllowed = ['url', 'fields', 'submit', 'expect', 'waitMs', 'reconcile'];
  const extraTop = Object.keys(args).filter((k) => !topAllowed.includes(k));
  if (extraTop.length) errors.push(`browser-submit 不允许的字段：${extraTop.join(', ')}`);
  try {
    const bytes = Buffer.byteLength(JSON.stringify(args), 'utf8');
    if (bytes > MAX_ARGS_BYTES) errors.push(`参数总大小不能超过 ${MAX_ARGS_BYTES} 字节`);
  } catch {
    errors.push('参数无法序列化');
  }
  if (!('url' in args)) errors.push('url 必填');
  else {
    const u = validateUrlString(args.url);
    if (!u.ok) errors.push(`url：${u.message}`);
  }

  if (args.fields !== undefined) {
    if (!Array.isArray(args.fields)) errors.push('fields 应为数组');
    else {
      if (args.fields.length > MAX_FIELDS) errors.push(`fields 一次最多 ${MAX_FIELDS} 个字段`);
      const seen = new Set();
      args.fields.forEach((f, i) => {
        const at = `fields[${i}]`;
        if (!isPlainObject(f)) {
          errors.push(`${at} 应为对象 { target, value }`);
          return;
        }
        const extra = Object.keys(f).filter((k) => k !== 'target' && k !== 'value');
        if (extra.length) errors.push(`${at} 不允许的字段：${extra.join(', ')}`);
        targetErrors(f.target, FIELD_ROLES, `${at}.target`, errors);
        if (typeof f.value !== 'string') errors.push(`${at}.value 必须是字符串`);
        else if (f.value.length > MAX_FIELD_VALUE_LEN) errors.push(`${at}.value 不能超过 ${MAX_FIELD_VALUE_LEN} 字符`);
        if (isPlainObject(f.target) && typeof f.target.name === 'string') {
          const key = `${f.target.role || ''}|${f.target.name.trim()}|${typeof f.target.testId === 'string' ? f.target.testId : ''}`;
          if (seen.has(key)) errors.push(`${at} 与前面的字段目标重复：${f.target.name.trim()}`);
          seen.add(key);
        }
      });
    }
  }

  if (!('submit' in args)) errors.push('submit 必填');
  else targetErrors(args.submit, SUBMIT_ROLES, 'submit', errors);

  if (!('expect' in args)) errors.push('expect 必填');
  else markerErrors(args.expect, 'expect', errors, true);

  if (args.waitMs !== undefined) {
    if (!Number.isInteger(args.waitMs) || args.waitMs < MIN_WAIT_MS || args.waitMs > MAX_WAIT_MS) {
      errors.push(`waitMs 必须是 ${MIN_WAIT_MS}–${MAX_WAIT_MS} 之间的整数`);
    }
  }

  if (args.reconcile !== undefined) {
    if (!isPlainObject(args.reconcile)) errors.push('reconcile 应为对象 { url, text?, urlIncludes? }');
    else {
      const extra = Object.keys(args.reconcile).filter((k) => !['url', 'text', 'urlIncludes'].includes(k));
      if (extra.length) errors.push(`reconcile 不允许的字段：${extra.join(', ')}`);
      if (!('url' in args.reconcile)) errors.push('reconcile.url 必填（对账页地址）');
      else {
        const u = validateUrlString(args.reconcile.url);
        if (!u.ok) errors.push(`reconcile.url：${u.message}`);
      }
      const marker = {};
      if (args.reconcile.text !== undefined) marker.text = args.reconcile.text;
      if (args.reconcile.urlIncludes !== undefined) marker.urlIncludes = args.reconcile.urlIncludes;
      markerErrors(marker, 'reconcile', errors, true);
    }
  }
  return errors;
}

function roleLabel(role) {
  return role === 'combobox' ? '下拉' : role === 'button' ? '按钮' : role === 'textbox' ? '字段' : String(role || '');
}

function truncateText(s, max) {
  const str = String(s == null ? '' : s);
  return str.length > max ? `${str.slice(0, max)}…` : str;
}

function markerTextOf(exp) {
  const parts = [];
  const e = exp && typeof exp === 'object' ? exp : {};
  if (typeof e.text === 'string' && e.text.trim()) parts.push(`文字「${truncateText(e.text.trim(), 40)}」`);
  if (typeof e.urlIncludes === 'string' && e.urlIncludes.trim()) parts.push(`地址包含 ${truncateText(e.urlIncludes.trim(), 60)}`);
  return parts.join(' · ');
}

function describeBrowserSubmit(args) {
  const rows = [];
  const url = typeof args.url === 'string' ? args.url : '';
  rows.push({ label: '页面', value: url, mono: true });
  const fields = Array.isArray(args.fields) ? args.fields : [];
  if (!fields.length) {
    rows.push({ label: '填写', value: '（不填写字段，仅点击按钮）' });
  } else {
    fields.forEach((f, i) => {
      const t = (f && f.target) || {};
      const rawVal = String(f && f.value != null ? f.value : '');
      const shown = rawVal === '' ? '（空）' : truncateText(rawVal, 40);
      const subParts = [roleLabel(t.role)];
      if (t.testId) subParts.push(`testId ${truncateText(t.testId, 40)}`);
      rows.push({ label: `字段 ${i + 1}`, value: `${t.name || ''} = ${shown}`, sub: subParts.join(' · ') });
    });
  }
  const submit = args.submit && typeof args.submit === 'object' ? args.submit : {};
  rows.push({
    label: '按钮',
    value: String(submit.name || ''),
    sub: submit.testId ? `testId ${truncateText(submit.testId, 40)}` : ''
  });
  rows.push({ label: '成功标记', value: markerTextOf(args.expect) || '（未设置）' });
  const rec = args.reconcile && typeof args.reconcile === 'object' ? args.reconcile : null;
  if (rec && typeof rec.url === 'string' && rec.url) {
    rows.push({
      label: '对账依据',
      value: `GET ${rec.url}`,
      mono: true,
      sub: markerTextOf(rec) || '未设置对账标记'
    });
  } else {
    rows.push({ label: '对账依据', value: '未提供（结果未知时只能交人工）' });
  }
  const waitMs = Number.isInteger(args.waitMs) ? args.waitMs : DEFAULT_WAIT_MS;
  rows.push({ label: '等待上限', value: `${waitMs} 毫秒` });
  return {
    title: '向网页提交表单',
    toolLabel: '浏览器 · 提交表单',
    danger: true,
    rows,
    note:
      '仅读取当前页面可见元素与可见文本，并在本机处理；不读取密码框、Cookie 或本地存储；页面内容不会上传。' +
      '批准后将在独立无头浏览器页签中填写并点击一次提交；点击后若未见到成功标记会转人工，不会自动重试。',
    hint: '只读对账 · 不会重新提交',
    approveLabel: '批准并提交'
  };
}

function toToolError(err, fallbackCode, fallbackMessage, fallbackSent) {
  if (err instanceof ToolError) return err;
  const code = (err && typeof err.code === 'string' && err.code) || fallbackCode;
  const sent = err && typeof err.sent === 'boolean' ? err.sent : fallbackSent;
  return new ToolError({
    code,
    message: (err && err.message) || fallbackMessage || code,
    sent: !!sent,
    retryable: false,
    cause: err
  });
}

function buildBrowserToolDefs(deps = {}) {
  function getBrowserService() {
    let svc = null;
    try {
      svc = typeof deps.getBrowserService === 'function' ? deps.getBrowserService() : null;
    } catch (err) {
      throw new ToolError({
        code: (err && err.code) || 'BROWSER_UNAVAILABLE',
        message: (err && err.message) || '浏览器自动化服务不可用',
        sent: false,
        retryable: false
      });
    }
    if (!svc) {
      throw new ToolError({ code: 'BROWSER_UNAVAILABLE', message: '浏览器自动化服务不可用', sent: false, retryable: false });
    }
    return svc;
  }

  const browserOpen = {
    name: 'browser-open',
    risk: 'read',
    approval: 'none',
    maxAttempts: 1,
    persistResult: false,
    description: '用本机无头浏览器打开网页并返回可见元素快照（只读；快照正文只在进程内使用，不整页落账本）',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['url'],
      properties: {
        url: { type: 'string', minLength: 1 }
      }
    },
    validate(args) {
      return validateBrowserOpenArgs(args);
    },
    ledgerSummary(result) {
      return {
        url: result && (result.finalUrl || result.url),
        title: result && result.title,
        nodeCount: result && result.nodeCount,
        totalNodes: result && result.totalNodes,
        truncated: !!(result && result.truncated),
        ephemeral: true
      };
    },
    async invoke(args) {
      const svc = getBrowserService();
      try {
        return await svc.open(String(args.url || '').trim());
      } catch (err) {
        throw toToolError(err, 'NAV_FAILED', '打开网页失败', false);
      }
    },
    verify(result) {
      if (!result || typeof result !== 'object' || typeof result.url !== 'string' || !Array.isArray(result.nodes)) {
        return { ok: false, error: { message: '浏览器页面快照为空' } };
      }
      return {
        ok: true,
        evidence: {
          kind: 'browser-page',
          url: result.finalUrl || result.url,
          title: result.title || '',
          nodeCount: result.nodes.length,
          truncated: !!result.truncated
        }
      };
    }
  };

  const browserObserve = {
    name: 'browser-observe',
    risk: 'read',
    approval: 'none',
    maxAttempts: 1,
    persistResult: false,
    description: '重新观察当前浏览器页面的可见元素（只读；快照正文只在进程内使用，不整页落账本）',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {}
    },
    validate(args) {
      return validateBrowserObserveArgs(args);
    },
    ledgerSummary(result) {
      return {
        url: result && (result.finalUrl || result.url),
        title: result && result.title,
        nodeCount: result && result.nodeCount,
        totalNodes: result && result.totalNodes,
        truncated: !!(result && result.truncated),
        ephemeral: true
      };
    },
    async invoke(args) {
      const svc = getBrowserService();
      try {
        return await svc.observe();
      } catch (err) {
        throw toToolError(err, 'OBSERVE_FAILED', '重新观察页面失败', false);
      }
    },
    verify(result) {
      if (!result || typeof result !== 'object' || typeof result.url !== 'string' || !Array.isArray(result.nodes)) {
        return { ok: false, error: { message: '浏览器页面快照为空' } };
      }
      return {
        ok: true,
        evidence: {
          kind: 'browser-page',
          url: result.finalUrl || result.url,
          title: result.title || '',
          nodeCount: result.nodes.length,
          truncated: !!result.truncated
        }
      };
    }
  };

  const webSearch = {
    name: 'web-search',
    risk: 'read',
    approval: 'none',
    maxAttempts: 1,
    persistResult: false,
    description: '用本机无头浏览器联网搜索，返回结果标题、链接与摘要（只读）',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', minLength: 1 },
        limit: { type: 'integer', minimum: 1, maximum: MAX_SEARCH_LIMIT }
      }
    },
    validate(args) {
      return validateWebSearchArgs(args);
    },
    ledgerSummary(result) {
      return {
        query: result && result.query,
        engine: result && result.engine,
        resultCount: result && Array.isArray(result.results) ? result.results.length : 0
      };
    },
    async invoke(args) {
      const svc = getBrowserService();
      try {
        return await svc.search(String(args.query || '').trim(), { limit: args.limit });
      } catch (err) {
        throw toToolError(err, 'SEARCH_FAILED', '联网搜索失败', false);
      }
    },
    verify(result) {
      if (!result || typeof result !== 'object' || !Array.isArray(result.results)) {
        return { ok: false, error: { message: '搜索返回结构异常（缺少 results）' } };
      }
      return {
        ok: true,
        evidence: {
          kind: 'web-search',
          query: String(result.query || ''),
          engine: String(result.engine || ''),
          resultCount: result.results.length
        }
      };
    }
  };

  const browserRead = {
    name: 'browser-read',
    risk: 'read',
    approval: 'none',
    maxAttempts: 1,
    persistResult: false,
    description: '读取指定网址或当前已打开网页的正文（标题、段落、字符数；只读，正文不整页落账本）',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        url: { type: 'string', minLength: 1 },
        maxChars: { type: 'integer', minimum: MIN_READ_CHARS, maximum: MAX_READ_CHARS }
      }
    },
    validate(args) {
      return validateBrowserReadArgs(args);
    },
    ledgerSummary(result) {
      return {
        url: result && (result.finalUrl || result.url),
        title: result && result.title,
        charCount: result && result.charCount,
        truncated: !!(result && result.truncated),
        ephemeral: true
      };
    },
    async invoke(args) {
      const svc = getBrowserService();
      const req = {};
      if (args && typeof args.url === 'string' && args.url.trim()) req.url = args.url.trim();
      if (args && args.maxChars !== undefined) req.maxChars = args.maxChars;
      try {
        return await svc.read(req);
      } catch (err) {
        throw toToolError(err, 'READ_FAILED', '读取网页正文失败', false);
      }
    },
    verify(result) {
      if (!result || typeof result !== 'object' || typeof result.url !== 'string' || typeof result.text !== 'string') {
        return { ok: false, error: { message: '网页正文返回结构异常（缺少 url/text）' } };
      }
      if (!result.text && !result.description) {
        return { ok: false, error: { message: '页面没有可读正文' } };
      }
      return {
        ok: true,
        evidence: {
          kind: 'browser-read',
          url: result.finalUrl || result.url,
          title: String(result.title || '').slice(0, 160),
          charCount: Number(result.charCount) || result.text.length,
          truncated: !!result.truncated
        }
      };
    }
  };

  const browserFind = {
    name: 'browser-find',
    risk: 'read',
    approval: 'none',
    maxAttempts: 1,
    persistResult: false,
    description: '在当前已读取网页的正文中检索关键词并返回命中片段（只读）',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', minLength: 1 },
        limit: { type: 'integer', minimum: 1, maximum: MAX_FIND_LIMIT }
      }
    },
    validate(args) {
      return validateBrowserFindArgs(args);
    },
    ledgerSummary(result) {
      return {
        query: result && result.query,
        url: result && result.url,
        total: Number(result && result.total) || 0,
        matchCount: result && Array.isArray(result.matches) ? result.matches.length : 0
      };
    },
    async invoke(args) {
      const svc = getBrowserService();
      try {
        return await svc.find(String(args.query || '').trim(), { limit: args.limit });
      } catch (err) {
        throw toToolError(err, 'FIND_FAILED', '页内检索失败', false);
      }
    },
    verify(result) {
      if (!result || typeof result !== 'object' || typeof result.query !== 'string' || !Array.isArray(result.matches)) {
        return { ok: false, error: { message: '页内检索返回结构异常（缺少 query/matches）' } };
      }
      return {
        ok: true,
        evidence: {
          kind: 'browser-find',
          query: result.query,
          url: String(result.url || ''),
          total: Number(result.total) || 0,
          matchCount: result.matches.length
        }
      };
    }
  };

  const browserSubmit = {
    name: 'browser-submit',
    risk: 'write',
    approval: 'required',
    maxAttempts: 1,
    description: '在网页中填写字段并点击一次提交按钮，等待成功标记出现（需要审批）',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['url', 'submit', 'expect'],
      properties: {
        url: { type: 'string', minLength: 1 },
        fields: { type: 'array' },
        submit: { type: 'object' },
        expect: { type: 'object' },
        waitMs: { type: 'number' },
        reconcile: { type: 'object' }
      }
    },
    validate(args) {
      return validateBrowserSubmitArgs(args);
    },
    describe(args) {
      return describeBrowserSubmit(args);
    },
    async invoke(args) {
      const svc = getBrowserService();
      try {
        return await svc.submit(args);
      } catch (err) {
        // 服务层错误自带 sent；未知异常按 sent:true 保守处理（可能已点击 → ambiguous）
        throw toToolError(err, 'BROWSER_SUBMIT_FAILED', '网页提交失败', true);
      }
    },
    verify(result) {
      if (result && result.matched === true) {
        return {
          ok: true,
          evidence: {
            kind: 'browser-submit',
            matchedBy: result.matchedBy || null,
            waitedMs: Number(result.waitedMs) || 0,
            finalUrl: result.finalUrl || '',
            title: result.title || ''
          }
        };
      }
      const waited = result && Number.isFinite(Number(result.waitedMs)) ? Number(result.waitedMs) : 0;
      return {
        ok: false,
        error: {
          message: `点击提交后经过 ${waited}ms 仍未看到成功标记${result && result.finalUrl ? `（当前页面 ${result.finalUrl}）` : ''}`
        }
      };
    },
    async reconcile(args) {
      const spec = args && args.reconcile && typeof args.reconcile === 'object' ? args.reconcile : null;
      if (!spec || typeof spec.url !== 'string' || !spec.url.trim()) {
        return { status: 'unknown', evidence: { reason: 'no-reconcile-spec' } };
      }
      let svc;
      try {
        svc = getBrowserService();
      } catch (err) {
        return { status: 'unknown', evidence: { reason: 'navigate-failed', code: (err && err.code) || 'BROWSER_UNAVAILABLE' } };
      }
      try {
        const r = await svc.probe(spec.url.trim(), {
          text: typeof spec.text === 'string' ? spec.text : '',
          urlIncludes: typeof spec.urlIncludes === 'string' ? spec.urlIncludes : ''
        });
        if (r && r.ok && r.matched) {
          return {
            status: 'committed',
            evidence: {
              kind: 'browser-reconcile',
              url: r.url || spec.url.trim(),
              matchedBy: r.matchedBy || null,
              matchedText: truncateText(r.matchedText || '', MAX_MARKER_LEN)
            }
          };
        }
        if (r && r.ok) {
          return { status: 'unknown', evidence: { reason: 'marker-not-found', url: r.url || spec.url.trim() } };
        }
        return { status: 'unknown', evidence: { reason: 'navigate-failed', detail: String((r && r.detail) || '') } };
      } catch (err) {
        // 对账任何异常都保持 unknown（绝不返回 not_committed，避免误触发重试或错误定论）
        return { status: 'unknown', evidence: { reason: 'navigate-failed', code: (err && err.code) || 'RECONCILE_ERROR' } };
      }
    }
  };

  // 能力探测：旧测试/旧注入只实现 open/observe/submit 时保持原工具表；真实 BrowserService 具备 search/read/find 时自动挂载新只读工具
  let probeSvc = null;
  try {
    probeSvc = typeof deps.getBrowserService === 'function' ? deps.getBrowserService() : null;
  } catch {
    probeSvc = null;
  }
  const readDefs = [browserOpen, browserObserve];
  if (probeSvc && typeof probeSvc.search === 'function') readDefs.push(webSearch);
  if (probeSvc && typeof probeSvc.read === 'function') readDefs.push(browserRead);
  if (probeSvc && typeof probeSvc.find === 'function') readDefs.push(browserFind);
  return { read: readDefs, write: [browserSubmit] };
}

module.exports = {
  buildBrowserToolDefs,
  validateBrowserOpenArgs,
  validateBrowserObserveArgs,
  validateWebSearchArgs,
  validateBrowserReadArgs,
  validateBrowserFindArgs,
  validateBrowserSubmitArgs,
  describeBrowserSubmit,
  validateUrlString,
  matchExpectation,
  FIELD_ROLES,
  SUBMIT_ROLES,
  MAX_FIELDS,
  MAX_SEARCH_LIMIT,
  MAX_FIND_LIMIT,
  MIN_READ_CHARS,
  MAX_READ_CHARS,
  MIN_WAIT_MS,
  MAX_WAIT_MS,
  DEFAULT_WAIT_MS
};