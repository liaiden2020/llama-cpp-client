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

  // 粗略 token 估算：CJK/全角等非 ASCII 按 1 token/字，ASCII 按 4 字符/token。
  // 仅用于无引擎 timings 时的速度兜底与草稿预估计；精确值一律以服务端 timings / usage 为准。
  function estimateTokenDelta(text) {
    const s = String(text == null ? '' : text);
    if (!s) return 0;
    let wide = 0;
    let ascii = 0;
    for (const ch of s) {
      const cp = ch.codePointAt(0);
      if (cp >= 0x2e80) wide += 1;
      else ascii += 1;
    }
    return wide + ascii / 4;
  }

  function estimateTokens(text) {
    const d = estimateTokenDelta(text);
    return d > 0 ? Math.max(1, Math.ceil(d)) : 0;
  }

  function formatTokenCount(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '0';
    if (v < 1000) return String(Math.round(v));
    if (v < 1000000) {
      const k = v / 1000;
      const txt = k >= 100 ? k.toFixed(0) : k.toFixed(1);
      return `${txt.replace(/\.0$/, '')}K`;
    }
    return `${(v / 1000000).toFixed(2).replace(/\.?0+$/, '')}M`;
  }

  function formatTps(tps, approx) {
    const v = Number(tps);
    if (!Number.isFinite(v) || v <= 0) return '';
    return `${approx ? '≈' : ''}${v.toFixed(1)}`;
  }

  // ------------------------------------------------------------------
  // v3.2 T1-3：上下文用量估算、上限解析与汇总（纯函数，便于单测）
  // ------------------------------------------------------------------

  // T0-3 + 2026-12-24 真机 Qwen4 tokenize 探针校准（隔离 19931，body 带 model）：
  //   system prompt 47 CJK + 4 ASCII = 31 tokens；空会话草稿 58 CJK + 43 ASCII = 48 tokens；
  //   长文本 561 CJK + 717 ASCII = 621 tokens；off 模式 system+user 聊天模板固定开销 = 28 tokens。
  // Qwen4 词表对中文常见词会合并，并非 1 字 = 1 token：取 CJK 0.65、ASCII 0.28 更贴近真实；
  // 每条消息保留 +8 开销，无基线时另计固定模板开销 12（8+8+12=28，与实测 107=31+48+28 吻合）。
  const CTX_CJK_WEIGHT = 0.65;
  const CTX_ASCII_WEIGHT = 0.28;
  const CTX_MSG_OVERHEAD = 8;
  const CTX_TEMPLATE_OVERHEAD = 12;
  // 图片 token 预估（v3.3）：仅用于首轮/草稿预估计入上下文条，轮末仍以服务端 usage 校准
  const IMAGE_TOKEN_ESTIMATE = 1024;

  function countImageAttachments(attachments) {
    if (!Array.isArray(attachments)) return 0;
    let n = 0;
    for (const a of attachments) {
      if (!a) continue;
      if (a.kind === 'image') n += 1;
      else if (a.kind === 'video') {
        const frames = Array.isArray(a.frameIds) ? a.frameIds.length : Number(a.frameCount) || 0;
        n += Math.max(0, frames);
      }
    }
    return n;
  }

  /**
   * v3.3：把 /v1/models 的 architecture.input_modalities 归一为视觉能力。
   * vision: true（含 image）/ false（有 modalities 但不含 image）/ null（旧引擎或离线，未知）
   */
  function parseModelCapabilities(row) {
    const arch = row && row.architecture && typeof row.architecture === 'object' ? row.architecture : {};
    const raw = Array.isArray(arch.input_modalities)
      ? arch.input_modalities
      : Array.isArray(row && row.input_modalities)
        ? row.input_modalities
        : [];
    const inputModalities = raw.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean);
    const vision = inputModalities.length ? inputModalities.includes('image') : null;
    return { inputModalities, vision };
  }

  /**
   * v3.3 OpenAI 多模态消息体：
   * - 无图片时返回原字符串（向后兼容旧服务）
   * - 有图片时返回 content 数组：text（如有）+ 每个 image_url data URL
   */
  function buildOpenAIMessageContent(text, imageUrls) {
    const t = String(text == null ? '' : text);
    const urls = Array.isArray(imageUrls)
      ? imageUrls.filter((u) => typeof u === 'string' && u.trim()).map((u) => u.trim())
      : [];
    if (!urls.length) return t;
    const parts = [];
    if (t.trim()) parts.push({ type: 'text', text: t });
    for (const url of urls) parts.push({ type: 'image_url', image_url: { url } });
    return parts;
  }

  function estimateContextTokenDelta(text) {
    const s = String(text == null ? '' : text);
    if (!s) return 0;
    let wide = 0;
    let ascii = 0;
    for (const ch of s) {
      const cp = ch.codePointAt(0);
      if (cp >= 0x2e80) wide += 1;
      else ascii += 1;
    }
    return wide * CTX_CJK_WEIGHT + ascii * CTX_ASCII_WEIGHT;
  }

  function estimateMessageTokens(text) {
    const s = String(text == null ? '' : text);
    if (!s) return 0;
    return Math.max(1, Math.ceil(estimateContextTokenDelta(s))) + CTX_MSG_OVERHEAD;
  }

  /** 从 /v1/models 返回体解析指定模型的槽位上限 meta.n_ctx 与原生训练上限 meta.n_ctx_train */
  function parseModelContextMeta(payload, modelId) {
    const list = payload && Array.isArray(payload.data) ? payload.data : Array.isArray(payload) ? payload : [];
    let row = null;
    if (modelId) row = list.find((m) => m && String(m.id) === String(modelId)) || null;
    if (!row) row = list.find((m) => m && m.id) || null;
    if (!row) return { nCtx: 0, nCtxTrain: 0 };
    const meta = row.meta && typeof row.meta === 'object' ? row.meta : {};
    const nCtx = Number(meta.n_ctx) > 0 ? Number(meta.n_ctx) : Number(row.context_length) > 0 ? Number(row.context_length) : 0;
    const nCtxTrain = Number(meta.n_ctx_train) > 0 ? Number(meta.n_ctx_train) : 0;
    return { nCtx: nCtx > 0 ? Math.round(nCtx) : 0, nCtxTrain: nCtxTrain > 0 ? Math.round(nCtxTrain) : 0 };
  }

  /** 从 /props?model=<id> 返回体解析 default_generation_settings.n_ctx（裸 /props 在 router 下为 0，不可用） */
  function parsePropsContextLimit(payload) {
    if (!payload || typeof payload !== 'object') return 0;
    const dgs = payload.default_generation_settings && typeof payload.default_generation_settings === 'object' ? payload.default_generation_settings : null;
    const n = dgs ? Number(dgs.n_ctx) : 0;
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  }

  /** 上限显示：按二进制 K 取整（16384 → 16K，32768 → 32K），避免 32.768K；小数最多 1 位 */
  function formatContextLimit(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '—';
    if (v < 1024) return String(Math.round(v));
    const k = v / 1024;
    if (k >= 100) return `${Math.round(k)}K`;
    return `${String(Math.round(k * 10) / 10).replace(/\.0$/, '')}K`;
  }

  function formatContextCount(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '0';
    return formatTokenCount(v);
  }

  /**
   * 汇总上下文用量。
   * - 有基线：已用 = promptTokens + (completionTokens - reasoningTokens) + 基线后新增消息估算 + 草稿估算 + 生成中新增 tokens；
   *   （思考 reasoning 不会进入下一轮 prompt，故从下一轮基线中扣除；当前轮生成中仍按真实占用累加）
   * - 无基线：已用 = system 估算 + 历史消息估算 + 草稿估算 + 生成中 tokens；
   * - 生成中（streamingTokens > 0）接近/超过上限时把显示值钳制在上限，避免数字继续溢出；
   * - 预警：≥80% 警示；≥95% 或 已用 + maxTokens > 上限 为危险。
   */
  function buildContextUsage(input) {
    const o = input && typeof input === 'object' ? input : {};
    const limitRaw = Number(o.limit);
    const hasLimit = Number.isFinite(limitRaw) && limitRaw > 0;
    const limit = hasLimit ? Math.round(limitRaw) : 0;
    const nativeCtxRaw = Number(o.nativeCtx);
    const nativeCtx = Number.isFinite(nativeCtxRaw) && nativeCtxRaw > 0 ? Math.round(nativeCtxRaw) : 0;
    const limitSource = String(o.limitSource || '');
    const maxTokensRaw = Number(o.maxTokens);
    const maxTokens = Number.isFinite(maxTokensRaw) && maxTokensRaw > 0 ? Math.round(maxTokensRaw) : 0;
    const baseline = o.baseline && Number(o.baseline.promptTokens) > 0 ? o.baseline : null;
    const newMessages = Array.isArray(o.newMessages) ? o.newMessages : [];
    const systemText = String(o.systemText == null ? '' : o.systemText);
    const draftText = String(o.draftText == null ? '' : o.draftText);
    const historyDelta = newMessages.reduce((sum, m) => {
      if (m && Number.isFinite(Number(m.tokens)) && Number(m.tokens) >= 0) return sum + Number(m.tokens);
      const text = m && typeof m.content === 'string' ? m.content : '';
      return sum + (text.trim() ? estimateMessageTokens(text) : 0);
    }, 0);
    const draftExtraRaw = Number(o.draftExtraTokens);
    const draftExtraTokens = Number.isFinite(draftExtraRaw) && draftExtraRaw > 0 ? Math.round(draftExtraRaw) : 0;
    const draftTokens = (draftText.trim() ? estimateMessageTokens(draftText) : 0) + draftExtraTokens;
    const streamRaw = Number(o.streamingTokens);
    const streamTokens = Number.isFinite(streamRaw) && streamRaw > 0 ? Math.round(streamRaw) : 0;
    const hasNoBaselineText = !baseline && (!!systemText.trim() || !!draftText.trim() || historyDelta > 0 || draftExtraTokens > 0);
    const systemTokens = (systemText.trim() ? estimateMessageTokens(systemText) : 0)
      + (hasNoBaselineText ? CTX_TEMPLATE_OVERHEAD : 0);

    let rawUsed;
    let systemPart;
    let historyPart;
    if (baseline) {
      const basePrompt = Number(baseline.promptTokens) || 0;
      const baseCompletion = Math.max(0, Number(baseline.completionTokens) || 0);
      const baseReasoning = Math.max(0, Number(baseline.reasoningTokens) || 0);
      // 上一轮 reasoning 不进入下一轮 prompt；若缺少 reasoningTokens 字段则按完整 completion 计。
      const baseUsed = basePrompt + Math.max(0, baseCompletion - baseReasoning);
      rawUsed = baseUsed + historyDelta + draftTokens + streamTokens;
      systemPart = systemTokens;
      historyPart = Math.max(0, rawUsed - systemTokens - draftTokens - streamTokens);
    } else {
      rawUsed = systemTokens + historyDelta + draftTokens + streamTokens;
      systemPart = systemTokens;
      historyPart = Math.max(0, historyDelta + streamTokens);
    }
    rawUsed = Math.max(0, Math.round(rawUsed));
    let used = rawUsed;
    if (hasLimit && streamTokens > 0 && used > limit) used = limit; // 生成中接近上限停止数字溢出

    let pct = 0;
    let barPct = 0;
    let remaining = 0;
    let level = 'none';
    let warnText = '';
    let text = '上下文 —';
    if (hasLimit) {
      remaining = Math.max(0, limit - used);
      pct = Math.max(0, Math.round((used / limit) * 100));
      barPct = Math.min(100, Math.max(0, pct));
      const critical = used >= limit || pct >= 95 || (maxTokens > 0 && used + maxTokens > limit);
      const warn = pct >= 80;
      if (critical) {
        level = 'danger';
        warnText = '上下文即将用尽：可新开对话 / 降低输出上限 / 关闭思考';
      } else if (warn) {
        level = 'warn';
        warnText = '上下文接近上限';
      } else {
        level = 'ok';
      }
      text = `上下文 ≈ ${formatContextCount(used)} / ${formatContextLimit(limit)} · 剩余 ${formatContextCount(remaining)}（已用 ${pct}%）`;
    }

    return {
      hasLimit,
      limit,
      nativeCtx,
      limitSource,
      used,
      rawUsed,
      remaining,
      pct,
      barPct,
      level,
      warnText,
      text,
      hasBaseline: !!baseline,
      breakdown: {
        system: systemPart,
        history: historyPart,
        draft: draftTokens,
        reserved: maxTokens,
        streaming: streamTokens
      }
    };
  }

  /**
   * 流式分段速度计（纯状态机，不依赖 DOM）。
   * - 优先使用服务端 per-token timings（predicted_per_second / predicted_n）；
   * - 首个 token 后 fallbackAfterMs 仍无有效服务端速度时，自动切最近 windowMs 滑窗估算，
   *   优先 predicted_n 差分，否则按字符估算 token；EWMA 平滑并标 approx=true；
   * - finalize(finalTimings) 用引擎最终 timings.predicted_per_second 覆盖正文速度（或仅思考时的思考速度）。
   */
  function createSpeedMeter(opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const nowFn = typeof o.now === 'function' ? o.now : () => Date.now();
    const fallbackAfterMs = Number(o.fallbackAfterMs) > 0 ? Number(o.fallbackAfterMs) : 2000;
    const windowMs = Number(o.windowMs) > 0 ? Number(o.windowMs) : 1500;
    const alphaRaw = Number(o.ewmaAlpha);
    const ewmaAlpha = alphaRaw > 0 && alphaRaw <= 1 ? alphaRaw : 0.35;

    let firstTokenAt = null;
    let firstReasoningAt = null;
    let firstContentAt = null;
    let phase = 'waiting'; // waiting | reasoning | content | done
    let reasoningTokens = 0;
    let contentTokens = 0;
    let reasoningTps = null;
    let contentTps = null;
    let reasoningApprox = false;
    let contentApprox = false;
    let reasoningInterrupted = false;
    let lastPredictedN = null;
    let lastServerTimingAt = 0;
    let phaseServerSeen = false;
    let samples = [];
    let phaseStartedAt = null;
    let smoothed = null;

    function resetWindow(t) {
      samples = [];
      phaseStartedAt = t;
      smoothed = null;
    }

    function switchPhase(next, t) {
      if (phase === next) return;
      phase = next;
      phaseServerSeen = false;
      resetWindow(t);
      if (next === 'reasoning' && firstReasoningAt == null) firstReasoningAt = t;
      if (next === 'content' && firstContentAt == null) firstContentAt = t;
    }

    function recordSample(t, tokens) {
      if (tokens <= 0) return;
      samples.push({ t, tokens });
      // 保留窗口起点前最近一个样本，保证窗口跨度足够
      while (samples.length > 2 && samples[1].t <= t - windowMs) samples.shift();
    }

    function applyFallback(kind, t) {
      const tokens = kind === 'reasoning' ? reasoningTokens : contentTokens;
      if (tokens <= 0) return;
      if (t - firstTokenAt < fallbackAfterMs) return;
      let raw = null;
      if (samples.length > 1) {
        const first = samples[0];
        const last = samples[samples.length - 1];
        const dt = (last.t - first.t) / 1000;
        if (dt >= 0.15 && last.tokens > first.tokens) raw = (last.tokens - first.tokens) / dt;
      }
      if (!(raw > 0) && phaseStartedAt != null && t > phaseStartedAt) {
        const dtAll = (t - phaseStartedAt) / 1000;
        if (dtAll >= 0.1) raw = tokens / dtAll;
      }
      if (!(raw > 0) || !Number.isFinite(raw)) return;
      smoothed = smoothed == null ? raw : smoothed * (1 - ewmaAlpha) + raw * ewmaAlpha;
      if (smoothed > 999) smoothed = 999;
      if (kind === 'reasoning') {
        reasoningTps = smoothed;
        reasoningApprox = true;
      } else {
        contentTps = smoothed;
        contentApprox = true;
      }
    }

    function ingest(ev, at) {
      if (phase === 'done') return snapshot();
      const t = Number.isFinite(at) ? at : nowFn();
      const e = ev && typeof ev === 'object' ? ev : {};
      const timings = e.timings && typeof e.timings === 'object' ? e.timings : null;
      const rText = typeof e.reasoning === 'string' ? e.reasoning : '';
      const cText = typeof e.content === 'string' ? e.content : '';
      const hasDelta = !!(rText || cText);

      let nDelta = null;
      const pnRaw = timings ? Number(timings.predicted_n) : NaN;
      if (Number.isFinite(pnRaw) && pnRaw >= 0) {
        if (lastPredictedN == null) nDelta = pnRaw;
        else if (pnRaw > lastPredictedN) nDelta = pnRaw - lastPredictedN;
        else nDelta = 0;
        if (lastPredictedN == null || pnRaw > lastPredictedN) lastPredictedN = pnRaw;
      }

      let rDelta = 0;
      let cDelta = 0;
      if (hasDelta) {
        if (rText && cText) {
          const rEst = estimateTokenDelta(rText);
          const cEst = estimateTokenDelta(cText);
          const sum = rEst + cEst || 1;
          const total = nDelta != null ? nDelta : sum;
          rDelta = total * (rEst / sum);
          cDelta = total * (cEst / sum);
        } else if (rText) {
          rDelta = nDelta != null ? nDelta : estimateTokenDelta(rText);
        } else {
          cDelta = nDelta != null ? nDelta : estimateTokenDelta(cText);
        }
      } else if (nDelta != null && nDelta > 0) {
        if (phase === 'reasoning') rDelta = nDelta;
        else if (phase === 'content') cDelta = nDelta;
      }

      const sp = timings ? Number(timings.predicted_per_second) : NaN;
      const validServer = hasDelta && Number.isFinite(sp) && sp > 0;

      if (rDelta > 0 || rText) {
        if (firstTokenAt == null) firstTokenAt = t;
        if (phase !== 'reasoning') switchPhase('reasoning', t);
        if (firstReasoningAt == null) firstReasoningAt = t;
        if (rDelta > 0) reasoningTokens += rDelta;
        if (validServer) {
          reasoningTps = sp;
          reasoningApprox = false;
          phaseServerSeen = true;
          lastServerTimingAt = t;
        } else {
          recordSample(t, reasoningTokens);
          const stale = phaseServerSeen && t - lastServerTimingAt >= fallbackAfterMs;
          if (!phaseServerSeen || stale) applyFallback('reasoning', t);
        }
      }

      if (cDelta > 0 || cText) {
        if (firstTokenAt == null) firstTokenAt = t;
        if (phase !== 'content') switchPhase('content', t);
        if (firstContentAt == null) firstContentAt = t;
        if (cDelta > 0) contentTokens += cDelta;
        if (validServer) {
          contentTps = sp;
          contentApprox = false;
          phaseServerSeen = true;
          lastServerTimingAt = t;
        } else {
          recordSample(t, contentTokens);
          const stale = phaseServerSeen && t - lastServerTimingAt >= fallbackAfterMs;
          if (!phaseServerSeen || stale) applyFallback('content', t);
        }
      }

      return snapshot();
    }

    function finalize(finalTimings, finalizeOpts) {
      if (phase !== 'done') {
        const fo = finalizeOpts && typeof finalizeOpts === 'object' ? finalizeOpts : {};
        if (fo.interrupted && firstReasoningAt != null && firstContentAt == null) reasoningInterrupted = true;
        const ft = finalTimings && typeof finalTimings === 'object' ? finalTimings : null;
        const finalSpeed = ft ? Number(ft.predicted_per_second) : NaN;
        if (Number.isFinite(finalSpeed) && finalSpeed > 0) {
          const hasContent = !!(firstContentAt != null || contentTokens > 0);
          if (hasContent) {
            contentTps = finalSpeed;
            contentApprox = false;
          } else if (firstReasoningAt != null || reasoningTokens > 0) {
            reasoningTps = finalSpeed;
            reasoningApprox = false;
          }
        }
        phase = 'done';
      }
      return snapshot();
    }

    function snapshot() {
      return {
        phase,
        done: phase === 'done',
        reasoningDone: phase === 'content' || phase === 'done',
        reasoningTokens: Math.round(reasoningTokens),
        contentTokens: Math.round(contentTokens),
        reasoningTps,
        contentTps,
        reasoningApprox,
        contentApprox,
        reasoningInterrupted,
        firstTokenAt: firstTokenAt == null ? 0 : firstTokenAt,
        firstReasoningAt: firstReasoningAt == null ? 0 : firstReasoningAt,
        firstContentAt: firstContentAt == null ? 0 : firstContentAt
      };
    }

    return { ingest, finalize, snapshot };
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
    const out = { kind: 'chunk', content: '', reasoning: '', timings: null, usage: null };
    const ch = json && Array.isArray(json.choices) ? json.choices[0] : null;
    if (ch && ch.delta && typeof ch.delta === 'object') {
      if (typeof ch.delta.content === 'string') out.content += ch.delta.content;
      const r = ch.delta.reasoning_content !== undefined ? ch.delta.reasoning_content : ch.delta.reasoning;
      if (typeof r === 'string') out.reasoning += r;
    }
    if (json && json.timings && typeof json.timings === 'object') out.timings = json.timings;
    // H4：stream_options.include_usage 时末 chunk 为 choices:[] 且带 usage；不能因无 delta 被丢弃
    if (json && json.usage && typeof json.usage === 'object') out.usage = json.usage;
    if (ch && typeof ch.finish_reason === 'string' && ch.finish_reason) out.finishReason = ch.finish_reason;
    if (!out.content && !out.reasoning && !out.timings && !out.usage && !out.finishReason) return null;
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

  /**
   * 思考退化检测（v3.5）：
   * 模型偶尔会陷入重复字符/短片段循环（例如整屏 `/`），继续生成只会耗尽输出上限。
   * 只看非空白字符，并在足够长的样本上判定，避免误伤 `...` / Markdown 分隔线等正常标点。
   */
  function detectDegenerateReasoning(text) {
    const s = String(text == null ? '' : text).replace(/\s+/g, '');
    if (s.length < 100) return { degenerate: false, reason: '' };
    const tail = s.slice(-260);
    let run = 1;
    let maxRun = 1;
    let runChar = tail[0] || '';
    for (let i = 1; i < tail.length; i++) {
      if (tail[i] === tail[i - 1]) {
        run += 1;
        if (run > maxRun) {
          maxRun = run;
          runChar = tail[i];
        }
      } else {
        run = 1;
      }
    }
    if (maxRun >= 60) {
      return { degenerate: true, reason: `同一字符「${runChar}」连续重复 ${maxRun} 次` };
    }
    const chars = Array.from(tail);
    const distinct = new Set(chars);
    if (chars.length >= 160 && distinct.size <= 3) {
      return { degenerate: true, reason: `最近 160+ 字符只有 ${distinct.size} 种字符` };
    }
    // 2–8 字符的短单元循环（如 "/ / /"、"哈/"、"abcdabcd..."）
    for (let unit = 1; unit <= 8; unit++) {
      const need = unit * 24;
      if (tail.length < need) continue;
      const last = tail.slice(-need);
      let loop = true;
      for (let i = unit; i < last.length; i++) {
        if (last[i] !== last[i - unit]) {
          loop = false;
          break;
        }
      }
      if (loop) {
        return { degenerate: true, reason: `短片段「${last.slice(0, unit)}」循环重复 ≥ 24 次` };
      }
    }
    return { degenerate: false, reason: '' };
  }

  /**
   * 是否应自动关闭思考并重试一次（v3.5）：
   * - 思考内容明显退化重复且没有正文 → degenerate_reasoning
   * - 输出预算全部耗在思考上、finish_reason=length 且没有正文 → thinking_budget
   * - 用户主动停止、已有报错、已重试过一次 → 不自动重试
   */
  function shouldAutoRecoverTurn(input) {
    const o = input && typeof input === 'object' ? input : {};
    if (o.stopped || o.error || o.autoRetried) return null;
    const hasContent = !!String(o.content == null ? '' : o.content).trim();
    const hasReasoning = !!String(o.reasoning == null ? '' : o.reasoning).trim();
    if (hasContent) return null;
    const deg = detectDegenerateReasoning(o.reasoning);
    if (deg.degenerate && hasReasoning) return 'degenerate_reasoning';
    if (o.finishReason === 'length' && hasReasoning) return 'thinking_budget';
    return null;
  }

  function recoveryNoteText(reason) {
    if (reason === 'thinking_budget') return '思考耗尽了单次输出上限，已自动关闭思考重试一次';
    if (reason === 'degenerate_reasoning') return '检测到思考内容异常重复，已自动关闭思考重试一次';
    return '';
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

  const ChatCore = {
    escapeHtml,
    formatDuration,
    formatBytes,
    makeTitle,
    estimateTokenDelta,
    estimateTokens,
    formatTokenCount,
    formatTps,
    CTX_MSG_OVERHEAD,
    CTX_TEMPLATE_OVERHEAD,
    CTX_CJK_WEIGHT,
    CTX_ASCII_WEIGHT,
    IMAGE_TOKEN_ESTIMATE,
    countImageAttachments,
    parseModelCapabilities,
    buildOpenAIMessageContent,
    estimateMessageTokens,
    parseModelContextMeta,
    parsePropsContextLimit,
    formatContextLimit,
    formatContextCount,
    buildContextUsage,
    createSpeedMeter,
    parseSsePayload,
    createSseParser,
    detectDegenerateReasoning,
    shouldAutoRecoverTurn,
    recoveryNoteText,
    inlineMarkdown,
    renderMarkdown
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = ChatCore;
  else global.ChatCore = ChatCore;
})(typeof window !== 'undefined' ? window : globalThis);