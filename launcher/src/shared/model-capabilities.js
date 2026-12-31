/*
 * Llama 启动台 · model-capabilities.js（v4.8.0 P8）
 * 模型工具调用能力判定（静态模板解析 + 动态探测结果分类 + UI 门控规则）。
 * 纯函数模块（不碰 DOM / 网络 / Electron），挂到 window.ModelCapabilities；Node 可 require 做单测。
 */
(function (global) {
  'use strict';

  const PROBE_TOOL_NAME = 'list_probe_models';
  const TOOL_CALLING = Object.freeze({ SUPPORTED: 'supported', UNSUPPORTED: 'unsupported', UNKNOWN: 'unknown' });
  const MAX_PROBE_CONTENT_CHARS = 64 * 1024;

  /**
   * 静态解析 GGUF 的 chat_template，判断是否声明了工具调用语法。
   * 返回：
   *   templateFound / templateTruncated / hasTools / family / signals[] / reason
   * reason: 'ok'（含 tools 语法，可进入动态探测）| 'no-tools-syntax'（明确不支持）|
   *         'template-missing' / 'template-truncated'（无法静态判定 → unknown）
   */
  function analyzeChatTemplate(template, opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const truncated = !!o.truncated;
    const text = typeof template === 'string' ? template : '';
    if (!text.trim()) {
      return {
        templateFound: false,
        templateTruncated: truncated,
        hasTools: false,
        family: 'unknown',
        signals: [],
        reason: truncated ? 'template-truncated' : 'template-missing'
      };
    }

    const signals = [];
    const toolsIf = /\{%-?\s*(?:if|elif)\b[^%]*\btools\b[^%]*%\}/i.test(text);
    const toolsFor = /\{%-?\s*for\s+\w+\s+in\s+tools\b/i.test(text);
    const toolsVar = /\btools\b/i.test(text);
    const toolCallTag = /<tool_call\s*>|\[\s*tool_calls?\s*\]|<\|tool_call\|>|<｜tool▁calls▁begin｜>|\[AVAILABLE_TOOLS\]|<\|python_tag\|>/i.test(text);
    const toolCallKey = /\btool_calls?\b|function_call/i.test(text);
    const argsWords = /arguments|parameters/i.test(text);
    const toolsNameRef = /(?:function['"]?\]?\[['"]name['"]\]|tool\s*\.\s*name|tool\[['"]name['"]\])/i.test(text);

    if (toolsIf) signals.push('jinja-tools-if');
    if (toolsFor) signals.push('jinja-tools-for');
    if (toolCallTag) signals.push('tool-call-tag');
    if (toolCallKey) signals.push('tool-call-key');
    if (argsWords) signals.push('arguments-or-parameters');
    if (toolsNameRef) signals.push('tool-name-reference');

    // 必须同时出现 tools 变量/循环与「工具调用标记」（标签、tool_calls 关键字、或 tools 分支里拼 JSON arguments）
    const hasTools =
      toolsVar &&
      (toolCallTag ||
        toolCallKey ||
        toolsNameRef ||
        ((toolsIf || toolsFor) && argsWords));

    let family = 'none';
    if (/<tool_call\s*>|<\|im_start\|>/i.test(text) && hasTools) family = 'qwen-like';
    else if (/<｜tool▁calls▁begin｜>|<｜tool▁calls▁end｜>/i.test(text)) family = 'deepseek-like';
    else if (/\[TOOL_CALLS\]|\[AVAILABLE_TOOLS\]/i.test(text)) family = 'mistral-like';
    else if (/<\|python_tag\|>|<\|eom_id\|>/i.test(text)) family = 'llama-like';
    else if (hasTools) family = 'generic-tools';

    return {
      templateFound: true,
      templateTruncated: truncated,
      hasTools,
      family,
      signals,
      reason: hasTools ? 'ok' : truncated ? 'template-truncated' : 'no-tools-syntax'
    };
  }

  /** 静态判定：unsupported（明确无 tools 语法）| candidate（可动态探测）| unknown（模板缺失/截断） */
  function staticVerdict(info) {
    if (!info) return TOOL_CALLING.UNKNOWN;
    if (info.reason === 'no-tools-syntax') return TOOL_CALLING.UNSUPPORTED;
    if (info.hasTools) return TOOL_CALLING.SUPPORTED; // 候选，待动态确认
    return TOOL_CALLING.UNKNOWN;
  }

  // ---------- 动态探测请求与响应分类 ----------

  function buildProbeRequestBody(modelId) {
    return {
      model: String(modelId || ''),
      messages: [
        { role: 'system', content: '你是工具调用能力检测器，只调用工具，不要解释。' },
        { role: 'user', content: `请调用 ${PROBE_TOOL_NAME} 工具。` }
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: PROBE_TOOL_NAME,
            description: '列出本地可用的模型',
            parameters: { type: 'object', properties: {}, additionalProperties: false }
          }
        }
      ],
      tool_choice: 'auto',
      temperature: 0,
      max_tokens: 256,
      stream: false
    };
  }

  /** 从文本里提取第一个平衡的 JSON 对象/数组（尊重字符串与转义） */
  function extractJsonBlocks(text) {
    const s = String(text || '');
    const out = [];
    for (let i = 0; i < s.length && out.length < 8; i++) {
      const ch = s[i];
      if (ch !== '{' && ch !== '[') continue;
      const open = ch;
      const close = ch === '{' ? '}' : ']';
      let depth = 0;
      let inStr = false;
      let esc = false;
      for (let j = i; j < s.length; j++) {
        const c = s[j];
        if (inStr) {
          if (esc) esc = false;
          else if (c === '\\') esc = true;
          else if (c === '"') inStr = false;
          continue;
        }
        if (c === '"') {
          inStr = true;
          continue;
        }
        if (c === open) depth += 1;
        else if (c === close) {
          depth -= 1;
          if (depth === 0) {
            out.push(s.slice(i, j + 1));
            i = j;
            break;
          }
        }
      }
    }
    return out;
  }

  function isToolLikeObject(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    const fn = obj.function && typeof obj.function === 'object' ? obj.function : null;
    const name = typeof obj.name === 'string' ? obj.name.trim() : fn && typeof fn.name === 'string' ? fn.name.trim() : '';
    if (!name) return false;
    const hasArgs =
      Object.prototype.hasOwnProperty.call(obj, 'arguments') ||
      Object.prototype.hasOwnProperty.call(obj, 'parameters') ||
      (fn && (Object.prototype.hasOwnProperty.call(fn, 'arguments') || Object.prototype.hasOwnProperty.call(fn, 'parameters'))) ||
      Object.prototype.hasOwnProperty.call(obj, 'input');
    return hasArgs || !!fn;
  }

  function findToolObjectInParsed(value, depth) {
    if (!value || depth > 4) return null;
    if (Array.isArray(value)) {
      for (const item of value) {
        const hit = findToolObjectInParsed(item, depth + 1);
        if (hit) return hit;
      }
      return null;
    }
    if (typeof value !== 'object') return null;
    if (isToolLikeObject(value)) return value;
    for (const k of ['tool_call', 'tool_calls', 'function_call', 'function']) {
      if (value[k]) {
        const hit = findToolObjectInParsed(value[k], depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  }

  function toolNameOf(obj) {
    if (!obj || typeof obj !== 'object') return '';
    if (typeof obj.name === 'string' && obj.name.trim()) return obj.name.trim();
    if (obj.function && typeof obj.function.name === 'string' && obj.function.name.trim()) return obj.function.name.trim();
    return '';
  }

  /**
   * 尝试从模型正文中按模板语法解析工具调用（不依赖服务端结构化 tool_calls 字段）。
   * 仅在明确的工具调用标签/前缀内解析，或整段正文本身就是工具 JSON 时才认定，避免误伤普通文本。
   */
  function parseToolCallFromText(content) {
    const raw = String(content == null ? '' : content).trim();
    if (!raw) return null;
    const clipped = raw.slice(0, MAX_PROBE_CONTENT_CHARS);

    const markedBlocks = [];
    const tagRe = /<tool_call\s*>([\s\S]*?)<\/tool_call\s*>/gi;
    let m;
    while ((m = tagRe.exec(clipped))) markedBlocks.push(m[1]);
    const mistralRe = /\[\s*TOOL_CALLS\s*\]\s*(\[[\s\S]*?\]|\{[\s\S]*?\})/i;
    const mm = mistralRe.exec(clipped);
    if (mm) markedBlocks.push(mm[1]);
    const pyRe = /<\|python_tag\|>\s*(\{[\s\S]*?\})/i;
    const pm = pyRe.exec(clipped);
    if (pm) markedBlocks.push(pm[1]);
    const dsRe = /<｜tool▁calls▁begin｜>([\s\S]*?)<｜tool▁calls▁end｜>/i;
    const dm = dsRe.exec(clipped);
    if (dm) markedBlocks.push(dm[1]);

    const candidates = [];
    if (markedBlocks.length) {
      for (const block of markedBlocks) {
        const t = block.trim();
        if (!t) continue;
        try {
          candidates.push(JSON.parse(t));
          continue;
        } catch {
          /* 继续尝试块内 JSON */
        }
        for (const blk of extractJsonBlocks(t)) {
          try {
            candidates.push(JSON.parse(blk));
          } catch {
            /* 忽略非法片段 */
          }
        }
      }
    } else if (/^[\[{]/.test(clipped)) {
      // 整段正文就是 JSON 时（部分模板要求纯 JSON 输出）
      try {
        candidates.push(JSON.parse(clipped));
      } catch {
        /* 不是合法 JSON，按普通文本处理 */
      }
    }

    for (const c of candidates) {
      const hit = findToolObjectInParsed(c, 0);
      if (hit) return { name: toolNameOf(hit), source: 'template-text' };
    }
    return null;
  }

  /**
   * 分类动态探测结果：
   *   HTTP 200 且 message.tool_calls 非空且结构合法 → supported (structured)
   *   正文按模板语法产出工具调用 → supported (template-text)
   *   正常返回但无任何工具调用 → unknown (no-tool-call)
   *   其它（非 200 / JSON 解析失败 / 缺 choices）→ unknown (probe-error / parse-error)
   */
  function classifyProbeResponse(httpStatus, json) {
    if (httpStatus !== 200) {
      return {
        toolCalling: TOOL_CALLING.UNKNOWN,
        dynamic: { status: 'probe-error', reason: `http-${Number(httpStatus) || 0}`, kind: '', toolName: '' }
      };
    }
    const msg = json && Array.isArray(json.choices) && json.choices[0] && json.choices[0].message;
    if (!msg || typeof msg !== 'object') {
      return {
        toolCalling: TOOL_CALLING.UNKNOWN,
        dynamic: { status: 'parse-error', reason: 'missing-message', kind: '', toolName: '' }
      };
    }
    const rawCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    for (const tc of rawCalls) {
      if (!tc || typeof tc !== 'object') continue;
      const fn = tc.function && typeof tc.function === 'object' ? tc.function : null;
      const name = fn && typeof fn.name === 'string' ? fn.name.trim() : '';
      if (!name) continue;
      return {
        toolCalling: TOOL_CALLING.SUPPORTED,
        dynamic: { status: 'ok', reason: '', kind: 'structured', toolName: name }
      };
    }
    if (rawCalls.length) {
      return {
        toolCalling: TOOL_CALLING.UNKNOWN,
        dynamic: { status: 'parse-error', reason: 'malformed-tool-calls', kind: '', toolName: '' }
      };
    }
    const content = typeof msg.content === 'string' ? msg.content : '';
    const parsed = parseToolCallFromText(content);
    if (parsed && parsed.name) {
      return {
        toolCalling: TOOL_CALLING.SUPPORTED,
        dynamic: { status: 'ok', reason: '', kind: 'template-text', toolName: parsed.name }
      };
    }
    return {
      toolCalling: TOOL_CALLING.UNKNOWN,
      dynamic: { status: 'no-tool-call', reason: 'no-tool-call', kind: '', toolName: '' }
    };
  }

  /** UI 门控：unsupported 完全不显示入口；unknown 只显示「检测 Agent 能力」；supported 才显示多步开关 */
  function capabilityView(cap) {
    const tc = cap && cap.ok !== false ? String((cap && cap.toolCalling) || '') : '';
    if (tc === TOOL_CALLING.SUPPORTED) {
      return { state: 'supported', showToggle: true, showProbe: false, runnable: true };
    }
    if (tc === TOOL_CALLING.UNSUPPORTED) {
      return { state: 'unsupported', showToggle: false, showProbe: false, runnable: false };
    }
    return { state: 'unknown', showToggle: false, showProbe: true, runnable: false };
  }

  /** 多步循环是否允许真正运行：必须当前模型 supported 且用户已打开开关 */
  function canRunAgentLoop(cap, enabled) {
    return !!(enabled && cap && cap.ok !== false && cap.toolCalling === TOOL_CALLING.SUPPORTED);
  }

  /** 能力缓存 key：模型文件路径 + size + mtime + 引擎缓存标识 */
  function capabilityCacheKey(model, engineTag) {
    if (!model || !model.path) return '';
    const norm = String(model.path).replace(/\\/g, '/').toLowerCase();
    return `${norm}|${Number(model.size) || 0}|${Math.round(Number(model.mtimeMs) || 0)}|${String(engineTag || '')}`;
  }

  const api = {
    PROBE_TOOL_NAME,
    TOOL_CALLING,
    analyzeChatTemplate,
    staticVerdict,
    buildProbeRequestBody,
    extractJsonBlocks,
    parseToolCallFromText,
    classifyProbeResponse,
    capabilityView,
    canRunAgentLoop,
    capabilityCacheKey
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else global.ModelCapabilities = api;
})(typeof window !== 'undefined' ? window : globalThis);
