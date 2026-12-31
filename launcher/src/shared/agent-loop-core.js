/*
 * Llama 启动台 · agent-loop-core.js（v4.8.0 P8）
 * 多步 Agent 循环的纯函数内核：预算、重复调用熔断、工具 schema 转换、流式 tool_calls 累积与结果截断。
 * 不碰 DOM / 网络 / Electron；挂到 window.AgentLoopCore，Node 可 require 做单测。
 */
(function (global) {
  'use strict';

  const DEFAULTS = Object.freeze({
    maxSteps: 8, // 模型轮次上限（每次请求模型算 1 步）
    maxToolCalls: 12, // 单次任务内工具执行总次数上限
    maxWallTimeMs: 180000 // 单次任务墙钟上限（3 分钟）
  });
  const MAX_TOOL_RESULT_CHARS = 12000;

  function createBudget(opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    return {
      maxSteps: Number.isFinite(o.maxSteps) && o.maxSteps > 0 ? Math.floor(o.maxSteps) : DEFAULTS.maxSteps,
      maxToolCalls: Number.isFinite(o.maxToolCalls) && o.maxToolCalls > 0 ? Math.floor(o.maxToolCalls) : DEFAULTS.maxToolCalls,
      maxWallTimeMs: Number.isFinite(o.maxWallTimeMs) && o.maxWallTimeMs > 0 ? Math.floor(o.maxWallTimeMs) : DEFAULTS.maxWallTimeMs
    };
  }

  function createState(opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const b = createBudget(o);
    const now = Number.isFinite(o.now) ? o.now : Date.now();
    return {
      ...b,
      startedAt: now,
      steps: 0,
      toolCalls: 0,
      seen: {},
      calls: []
    };
  }

  /** 每轮模型请求前检查预算：墙钟 → 轮次 →（工具次数在注册调用时检查） */
  function checkBudget(state, now) {
    if (!state) return { ok: true };
    const t = Number.isFinite(now) ? now : Date.now();
    if (t - state.startedAt > state.maxWallTimeMs) return { ok: false, reason: 'wall-time' };
    if (state.steps >= state.maxSteps) return { ok: false, reason: 'max-steps' };
    return { ok: true };
  }

  /** 稳定序列化参数：对象 key 递归排序，保证 {a:1,b:2} 与 {b:2,a:1} 视为同一调用 */
  function canonicalArgs(args) {
    const seen = new WeakSet();
    function norm(v) {
      if (v === null || typeof v !== 'object') {
        if (typeof v === 'undefined') return null;
        if (typeof v === 'number' && !Number.isFinite(v)) return String(v);
        return v;
      }
      if (seen.has(v)) return '[Circular]';
      seen.add(v);
      if (Array.isArray(v)) return v.map(norm);
      const out = {};
      Object.keys(v)
        .sort()
        .forEach((k) => {
          if (typeof v[k] !== 'undefined') out[k] = norm(v[k]);
        });
      return out;
    }
    try {
      return JSON.stringify(norm(args == null ? {} : args));
    } catch {
      return String(args);
    }
  }

  /**
   * 登记一次工具调用：同工具 + 同参数（规范化后）再次出现 → duplicate-call 熔断；
   * 超过单任务工具次数上限 → max-tool-calls。
   */
  function registerToolCall(state, name, args) {
    if (!state) return { ok: true };
    if (state.toolCalls >= state.maxToolCalls) return { ok: false, reason: 'max-tool-calls' };
    const key = `${String(name)}|${canonicalArgs(args)}`;
    if (state.seen[key]) return { ok: false, reason: 'duplicate-call' };
    state.seen[key] = true;
    state.toolCalls += 1;
    state.calls.push({ name: String(name), key });
    return { ok: true };
  }

  /** 编排层工具元数据 → OpenAI tools 定义 */
  function buildToolDefinitions(metaList) {
    const list = Array.isArray(metaList) ? metaList : [];
    const out = [];
    for (const m of list) {
      if (!m || typeof m.name !== 'string' || !m.name.trim()) continue;
      const schema = m.inputSchema && typeof m.inputSchema === 'object' ? m.inputSchema : { type: 'object', properties: {} };
      out.push({
        type: 'function',
        function: {
          name: m.name.trim(),
          description: String(m.description || ''),
          parameters: schema
        }
      });
    }
    return out;
  }

  /**
   * 流式 tool_calls 增量累积（OpenAI chat.completions chunk 的 delta.tool_calls）。
   * delta 形如 {index:0, id:'call_x', type:'function', function:{name:'model-doctor', arguments:'{"a":'}}。
   */
  function accumulateToolCallDeltas(acc, deltas) {
    const list = Array.isArray(deltas) ? deltas : [];
    for (const d of list) {
      if (!d || typeof d !== 'object') continue;
      const idx = Number.isInteger(d.index) ? d.index : 0;
      if (!acc[idx]) acc[idx] = { id: '', type: 'function', function: { name: '', arguments: '' } };
      const cur = acc[idx];
      if (typeof d.id === 'string' && d.id) {
        if (!cur.id) cur.id = d.id;
        else if (cur.id !== d.id && !cur.id.startsWith(d.id)) cur.id += d.id;
      }
      if (typeof d.type === 'string' && d.type) cur.type = d.type;
      const fn = d.function && typeof d.function === 'object' ? d.function : null;
      if (fn) {
        if (typeof fn.name === 'string' && fn.name) {
          if (!cur.function.name) cur.function.name = fn.name;
          else if (cur.function.name !== fn.name && !cur.function.name.endsWith(fn.name)) cur.function.name += fn.name;
        }
        if (typeof fn.arguments === 'string') cur.function.arguments += fn.arguments;
      }
    }
    return acc;
  }

  /** 累积结果 → 最终调用数组（解析 arguments；非法 JSON 保留 argsError，由调用方作为工具错误回传） */
  function finalizeToolCalls(acc) {
    const entries = Array.isArray(acc)
      ? acc.map((v, i) => [i, v])
      : Object.keys(acc || {})
          .map((k) => [Number(k), acc[k]])
          .sort((a, b) => a[0] - b[0]);
    const out = [];
    let seq = 0;
    for (const [, raw] of entries) {
      if (!raw) continue;
      const name = String((raw.function && raw.function.name) || raw.name || '').trim();
      if (!name) continue;
      const rawArgs = String((raw.function && raw.function.arguments) || raw.arguments || '').trim();
      let args = {};
      let argsError = '';
      if (rawArgs) {
        try {
          const parsed = JSON.parse(rawArgs);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
          else {
            args = {};
            argsError = 'arguments 必须是 JSON 对象';
          }
        } catch (err) {
          args = {};
          argsError = `arguments 不是合法 JSON：${(err && err.message) || String(err)}`;
        }
      }
      seq += 1;
      out.push({
        id: String(raw.id || `call_${seq}`),
        name,
        rawArguments: rawArgs,
        args,
        argsError
      });
    }
    return out;
  }

  /** 工具结果 → 回传模型的 tool 消息 content（JSON 字符串，超过 maxChars 截断并标注） */
  function buildToolResultContent(outcome, maxChars) {
    const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : MAX_TOOL_RESULT_CHARS;
    let text;
    try {
      const payload = outcome && typeof outcome === 'object' ? outcome : { result: outcome == null ? null : String(outcome) };
      text = JSON.stringify(payload);
    } catch {
      text = JSON.stringify({ ok: false, error: String(outcome) });
    }
    if (typeof text !== 'string') text = 'null';
    if (text.length <= limit) return text;
    return `${text.slice(0, limit)}…[已截断，原始长度 ${text.length} 字符]`;
  }

  /** UI trace 用的简短参数摘要 */
  function summarizeArgs(args, maxLen) {
    const max = Number.isFinite(maxLen) && maxLen > 0 ? Math.floor(maxLen) : 160;
    let s;
    try {
      s = JSON.stringify(args == null ? {} : args);
    } catch {
      s = String(args);
    }
    s = String(s || '');
    return s.length > max ? `${s.slice(0, max)}…` : s;
  }

  const api = {
    DEFAULTS,
    MAX_TOOL_RESULT_CHARS,
    createBudget,
    createState,
    checkBudget,
    canonicalArgs,
    registerToolCall,
    buildToolDefinitions,
    accumulateToolCallDeltas,
    finalizeToolCalls,
    buildToolResultContent,
    summarizeArgs
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else global.AgentLoopCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
