/*
 * Llama 启动台 · chat-core.js
 * 纯函数工具：SSE 流式解析、轻量 Markdown 渲染、格式化。
 * 浏览器里挂到 window.ChatCore；Node 里可 require（scripts/test-chat-core.js 做单测）。
 */
(function (global) {
  'use strict';

  // ------------------------------------------------------------------
  // 通用
  // ------------------------------------------------------------------

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function formatDuration(ms) {
    let s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const h = Math.floor(s / 3600);
    s -= h * 3600;
    const m = Math.floor(s / 60);
    s -= m * 60;
    const pad2 = (n) => String(n).padStart(2, '0');
    return `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
  }

  function formatBytes(bytes) {
    if (!bytes) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let v = Number(bytes) || 0;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i += 1;
    }
    return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
  }

  function makeTitle(text) {
    const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    if (!s) return '新对话';
    const chars = Array.from(s);
    return chars.length > 22 ? `${chars.slice(0, 22).join('')}…` : s;
  }

  // ------------------------------------------------------------------
  // SSE（OpenAI 兼容 /v1/chat/completions 流式响应）
  // ------------------------------------------------------------------

  /**
   * 解析一条 SSE payload（data: 后面的内容）。
   * 返回：null | { kind: 'done' } | { kind: 'error', message } |
   *      { kind: 'chunk', content, reasoning, timings }
   */
  function parseSsePayload(payload) {
    const p = String(payload == null ? '' : payload).trim();
    if (!p) return null;
    if (p === '[DONE]') return { kind: 'done' };
    let json;
    try {
      json = JSON.parse(p);
    } catch {
      return null;
    }
    if (json && json.error) {
      return { kind: 'error', message: (json.error && json.error.message) || String(json.error) };
    }
    const out = { kind: 'chunk', content: '', reasoning: '', timings: null };
    const ch = json && Array.isArray(json.choices) ? json.choices[0] : null;
    if (ch && ch.delta && typeof ch.delta === 'object') {
      if (typeof ch.delta.content === 'string') out.content += ch.delta.content;
      const r = ch.delta.reasoning_content !== undefined ? ch.delta.reasoning_content : ch.delta.reasoning;
      if (typeof r === 'string') out.reasoning += r;
    }
    if (json && json.timings && typeof json.timings === 'object') out.timings = json.timings;
    if (ch && typeof ch.finish_reason === 'string' && ch.finish_reason) out.finishReason = ch.finish_reason;
    if (!out.content && !out.reasoning && !out.timings && !out.finishReason) return null;
    return out;
  }

  /** 增量 SSE 解析器：push(文本片段) → 事件数组；flush() → 收尾事件数组 */
  function createSseParser() {
    let buffer = '';
    const processLine = (rawLine) => {
      const line = rawLine.replace(/\r$/, '');
      if (!/^data:/.test(line)) return null;
      return parseSsePayload(line.slice(5));
    };
    return {
      push(chunk) {
        buffer += String(chunk == null ? '' : chunk);
        const events = [];
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          const ev = processLine(line);
          if (ev) events.push(ev);
        }
        return events;
      },
      flush() {
        const events = [];
        if (buffer.trim()) {
          const ev = processLine(buffer);
          if (ev) events.push(ev);
        }
        buffer = '';
        return events;
      }
    };
  }

  // ------------------------------------------------------------------
  // 轻量 Markdown → HTML（所有原文先转义，杜绝 HTML 注入）
  // ------------------------------------------------------------------

  function inlineMarkdown(text) {
    // 行内代码先隔离，避免里面的 * [ ] 被当作格式
    const parts = String(text).split(/(`[^`\n]+`)/g);
    return parts
      .map((part) => {
        if (part.length >= 3 && part.startsWith('`') && part.endsWith('`') && part.indexOf('`', 1) === part.length - 1) {
          return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
        }
        let x = escapeHtml(part);
        x = x.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
        x = x.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
        x = x.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
        x = x.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
        return x;
      })
      .join('');
  }

  function renderMarkdown(src) {
    const text = String(src == null ? '' : src).replace(/\r\n?/g, '\n');
    if (!text.trim()) return '';
    const lines = text.split('\n');
    const html = [];
    let para = [];
    let listType = '';
    let inCode = false;
    let codeLang = '';
    let codeLines = [];

    const flushPara = () => {
      if (!para.length) return;
      html.push(`<p>${para.map((l) => inlineMarkdown(l)).join('<br>')}</p>`);
      para = [];
    };
    const closeList = () => {
      if (!listType) return;
      html.push(listType === 'ol' ? '</ol>' : '</ul>');
      listType = '';
    };
    const flushCode = () => {
      const lang = codeLang || '';
      html.push(
        '<div class="code-block"><div class="code-head"><span class="code-lang">' +
          escapeHtml(lang || 'code') +
          '</span><button type="button" class="code-copy">复制</button></div><pre><code>' +
          escapeHtml(codeLines.join('\n')) +
          '</code></pre></div>'
      );
      inCode = false;
      codeLang = '';
      codeLines = [];
    };

    for (const rawLine of lines) {
      const line = rawLine.replace(/\s+$/, '');
      const fence = /^\s*```\s*([\w.+#-]*)\s*$/.exec(rawLine);
      if (!inCode && fence) {
        flushPara();
        closeList();
        inCode = true;
        codeLang = fence[1] || '';
        codeLines = [];
        continue;
      }
      if (inCode) {
        if (/^\s*```\s*$/.test(rawLine)) flushCode();
        else codeLines.push(rawLine);
        continue;
      }
      if (!line.trim()) {
        flushPara();
        closeList();
        continue;
      }
      const head = /^(#{1,4})\s+(.*)$/.exec(line);
      if (head) {
        flushPara();
        closeList();
        const lv = head[1].length;
        html.push(`<div class="md-h md-h${lv}">${inlineMarkdown(head[2])}</div>`);
        continue;
      }
      const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
      if (ul) {
        flushPara();
        if (listType !== 'ul') {
          closeList();
          html.push('<ul>');
          listType = 'ul';
        }
        html.push(`<li>${inlineMarkdown(ul[1])}</li>`);
        continue;
      }
      const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
      if (ol) {
        flushPara();
        if (listType !== 'ol') {
          closeList();
          html.push('<ol>');
          listType = 'ol';
        }
        html.push(`<li>${inlineMarkdown(ol[1])}</li>`);
        continue;
      }
      const bq = /^\s*>\s?(.*)$/.exec(line);
      if (bq) {
        flushPara();
        closeList();
        html.push(`<blockquote>${inlineMarkdown(bq[1])}</blockquote>`);
        continue;
      }
      if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
        flushPara();
        closeList();
        html.push('<hr>');
        continue;
      }
      closeList();
      para.push(line);
    }
    flushPara();
    closeList();
    if (inCode) flushCode(); // 流式输出中尚未闭合的代码块也按代码显示
    return html.join('');
  }

  const ChatCore = { escapeHtml, formatDuration, formatBytes, makeTitle, parseSsePayload, createSseParser, inlineMarkdown, renderMarkdown };

  if (typeof module !== 'undefined' && module.exports) module.exports = ChatCore;
  else global.ChatCore = ChatCore;
})(typeof window !== 'undefined' ? window : globalThis);