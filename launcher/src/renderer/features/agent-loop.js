(() => {
  'use strict';
  /**
   * v4.8.0 P8 多步 Agent 循环切片（模型能力门控）。
   *   - 底栏根据当前模型能力显示入口：supported → 「多步 Agent」开关；unknown → 仅「检测 Agent 能力」；unsupported → 什么都不显示；
   *   - 开启且模型 supported 时，普通对话发送改走本切片的多步循环：请求模型 → 只读工具自动经编排账本执行 → 写工具必须出审批卡、等用户批准 → 工具结果回传模型继续，直到最终答复 / 停止 / 预算用尽 / 重复调用熔断；
   *   - 停止按钮复用 chat 的 stopGeneration（stream.controller.abort + msg.stopped），切换模型立即中止循环并重新门控；
   *   - 审批卡复用 orchestrator.buildApprovalCardEl / handleApprovalAction 全链路，不新增任何绕过审批的执行路径。
   */
  const LT = window.LT;
  if (!LT) throw new Error('kernel.js 必须在 features/agent-loop.js 之前加载');

  const STORAGE_ENABLED = 'llamaLauncher.agentLoop.enabled.v1';
  const SYSTEM_LOOP_RULES =
    '[多步 Agent 模式]\n你可以调用提供的本机工具分步完成任务：根据工具返回结果决定下一步；任务完成后再用中文给出最终答复。\n' +
    '不要编造工具结果；工具失败、被拒绝或超时，请如实说明并给出下一步建议；写操作必须等待用户在审批卡上确认，批准前不会执行。';

  function statusLabel(status) {
    const map = {
      running: '执行中',
      verified: '已核验',
      failed: '失败',
      rejected: '已拒绝',
      expired: '已过期',
      'awaiting-approval': '等待你确认',
      blocked: '已熔断',
      info: '模型说明',
      ambiguous: '结果待核对',
      handoff: '已转人工',
      executing: '执行中'
    };
    return map[status] || status || '';
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  LT.registerFeature('agent-loop', function initAgentLoop(ctx) {
    const api = ctx.api;
    const S = ctx.state;
    const Core = window.AgentLoopCore;
    const Cap = window.ModelCapabilities;
    if (!Core || !Cap) return {};

    // ---------- 样式（切片自注入，避免改 style.css） ----------
    try {
      const style = document.createElement('style');
      style.id = 'agentLoopStyle';
      style.textContent = `
.dock-loop-btn { height: 34px; padding: 0 10px; border-radius: 10px; border: 1px solid var(--line); background: rgba(232, 235, 238, 0.035); color: var(--mist-200); font-size: 12.5px; display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; cursor: pointer; transition: background-color .15s ease, border-color .15s ease, color .15s ease; }
.dock-loop-btn:hover { background: rgba(143, 179, 168, 0.1); border-color: rgba(143, 179, 168, 0.34); color: var(--mist-100); }
.dock-loop-btn.is-active { background: rgba(143, 179, 168, 0.16); border-color: rgba(143, 179, 168, 0.5); color: var(--mist-100); }
.dock-loop-btn:disabled { opacity: .55; cursor: default; }
.dock-loop-btn[hidden] { display: none !important; }
.loop-trace { margin: 6px 0 8px; display: flex; flex-direction: column; gap: 4px; }
.loop-step { font-size: 12px; line-height: 1.45; color: var(--mist-300, #b7c1c6); background: rgba(232, 235, 238, 0.04); border: 1px solid var(--line, rgba(232,235,238,.12)); border-radius: 8px; padding: 4px 8px; display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.loop-step[data-status="verified"] { border-color: rgba(143, 179, 168, 0.42); }
.loop-step[data-status="failed"], .loop-step[data-status="rejected"], .loop-step[data-status="blocked"], .loop-step[data-status="expired"], .loop-step[data-status="ambiguous"], .loop-step[data-status="handoff"] { border-color: rgba(214, 120, 112, 0.42); }
.loop-step .ls-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; opacity: .65; flex: none; }
.loop-step .ls-tool { font-weight: 600; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.loop-step .ls-status { opacity: .9; }
.loop-step .ls-summary { opacity: .74; overflow-wrap: anywhere; }
.loop-step .ls-text { flex-basis: 100%; opacity: .78; white-space: pre-wrap; overflow-wrap: anywhere; }
`;
      document.head.append(style);
    } catch {
      /* 样式注入失败不影响功能 */
    }

    const byId = (id) => document.getElementById(id);
    const btnLoop = byId('btnAgentLoop');
    const btnProbe = byId('btnAgentLoopProbe');

    let enabled = false;
    try {
      enabled = localStorage.getItem(STORAGE_ENABLED) === '1';
    } catch {
      enabled = false;
    }

    let capModelId = '';
    let cap = null;
    let capLoading = false;
    let capSeq = 0;
    let lastServiceRunning = false;
    let activeRun = null;
    let pollTimer = 0;
    let loopObserver = null;
    let decScheduled = false;

    // ---------- 门控 UI ----------
    function renderGate() {
      if (!btnLoop || !btnProbe) return;
      const view = Cap.capabilityView(cap);
      const loadingInitial = capLoading && !cap;
      const showToggle = !loadingInitial && view.showToggle;
      const showProbe = !loadingInitial && view.showProbe;
      btnLoop.hidden = !showToggle;
      btnProbe.hidden = !showProbe;
      if (showToggle) {
        btnLoop.disabled = !!activeRun;
        btnLoop.classList.toggle('is-active', enabled);
        btnLoop.setAttribute('aria-pressed', enabled ? 'true' : 'false');
        btnLoop.title = enabled
          ? '多步 Agent 已开启（点击关闭）：模型会调用本机工具分步完成任务'
          : '开启多步 Agent：允许模型调用本机工具分步完成任务';
      } else {
        btnLoop.classList.remove('is-active');
        btnLoop.setAttribute('aria-pressed', 'false');
      }
      btnProbe.disabled = !!capLoading;
      btnProbe.textContent = capLoading ? '检测中…' : '检测 Agent 能力';
      btnProbe.title = '检测当前模型是否支持工具调用（读取模型模板 + 本地服务极短探测）';
    }

    async function fetchCapability(modelId, opts) {
      const o = opts && typeof opts === 'object' ? opts : {};
      const id = String(modelId || '');
      if (!id || !api || typeof api.modelCapabilities !== 'function') {
        cap = null;
        capModelId = id;
        renderGate();
        return null;
      }
      const seq = ++capSeq;
      capLoading = true;
      if (!o.quiet) renderGate();
      try {
        const res = await api.modelCapabilities({ modelId: id, refresh: !!o.refresh });
        if (seq !== capSeq) return null;
        if (S.selectedModel && S.selectedModel !== id) return null;
        cap = res && typeof res === 'object' ? res : { ok: false, toolCalling: 'unknown' };
        capModelId = id;
      } catch (err) {
        if (seq === capSeq) {
          cap = { ok: false, toolCalling: 'unknown', error: { code: 'CAPABILITY_FAILED', message: (err && err.message) || String(err) } };
          capModelId = id;
        }
      } finally {
        if (seq === capSeq) {
          capLoading = false;
          renderGate();
        }
      }
      return cap;
    }

    function stopActiveRunForModelChange() {
      if (!activeRun) return;
      const runRef = activeRun;
      runRef.cancelledByModel = true;
      try {
        if (runRef.msg) runRef.msg.stopped = true;
      } catch {
        /* ignore */
      }
      try {
        runRef.controller.abort();
      } catch {
        /* ignore */
      }
      try {
        if (typeof ctx.toast === 'function') ctx.toast('已切换模型，多步任务已停止');
      } catch {
        /* ignore */
      }
    }

    function onModelChanged(id) {
      const modelId = id || S.selectedModel || '';
      stopActiveRunForModelChange();
      if (modelId !== capModelId) {
        cap = null;
        capLoading = false;
        capSeq += 1;
        renderGate();
      }
      fetchCapability(modelId, { refresh: false });
    }

    function tick() {
      try {
        const modelId = S.selectedModel || '';
        if (modelId && modelId !== capModelId && !capLoading) {
          onModelChanged(modelId);
        }
        const running = !!(S.service && S.service.status === 'running');
        const skipped = !!(cap && cap.evidence && cap.evidence.dynamic && cap.evidence.dynamic.reason === 'service-not-running');
        if (running && !lastServiceRunning && cap && cap.toolCalling === 'unknown' && skipped && capModelId && !capLoading) {
          fetchCapability(capModelId, { refresh: true, quiet: true });
        }
        lastServiceRunning = running;
      } catch {
        /* 轮询容错 */
      }
    }

    if (btnLoop) {
      btnLoop.addEventListener('click', () => {
        if (activeRun) return;
        const modelId = S.selectedModel || '';
        if (!Cap.canRunAgentLoop(cap, true) || capModelId !== modelId) {
          renderGate();
          return;
        }
        enabled = !enabled;
        try {
          localStorage.setItem(STORAGE_ENABLED, enabled ? '1' : '0');
        } catch {
          /* ignore */
        }
        renderGate();
        if (typeof ctx.toast === 'function') ctx.toast(enabled ? '已开启多步 Agent：发送消息后模型可调用本机工具分步完成任务' : '已关闭多步 Agent');
      });
    }
    if (btnProbe) {
      btnProbe.addEventListener('click', async () => {
        if (capLoading) return;
        const id = S.selectedModel || capModelId || '';
        if (!id) return;
        await fetchCapability(id, { refresh: true });
        const view = Cap.capabilityView(cap);
        if (typeof ctx.toast === 'function') {
          if (view.state === 'supported') ctx.toast('检测完成：当前模型支持工具调用，已显示「多步 Agent」开关');
          else if (view.state === 'unsupported') ctx.toast('检测完成：当前模型的对话模板不含工具调用语法，不支持多步 Agent');
          else ctx.toast('检测完成：暂未确认当前模型支持工具调用，可稍后点击「检测 Agent 能力」重新检测', true);
        }
      });
    }

    // ---------- 流式预览（轻量更新，不整页重绘） ----------
    function paintStreaming(msg) {
      if (!msg || !S.stream || S.stream.msg !== msg) return;
      const row = document.querySelector('#msgStream .msg-assistant.is-streaming');
      if (!row) return;
      const contentEl = row.querySelector('.msg-content');
      if (!contentEl) return;
      if (msg.content) {
        contentEl.classList.add('is-stream-preview');
        contentEl.textContent = msg.content;
        const wait = row.querySelector('.msg-stream-wait');
        if (wait) wait.remove();
      } else if (!msg.reasoning && !contentEl.querySelector('.typing')) {
        contentEl.innerHTML = '<span class="typing" aria-label="正在生成"><i></i><i></i><i></i></span>';
      }
      let stick = true;
      try {
        const box = ctx.els && ctx.els.messages;
        if (box) stick = box.scrollHeight - box.scrollTop - box.clientHeight < 130;
      } catch {
        stick = true;
      }
      if (stick && typeof ctx.scrollMessagesToBottom === 'function') ctx.scrollMessagesToBottom();
    }

    let paintQueued = false;
    function schedulePaint(msg) {
      if (paintQueued) return;
      paintQueued = true;
      requestAnimationFrame(() => {
        paintQueued = false;
        paintStreaming(msg);
      });
    }

    // ---------- 轨迹装饰（MutationObserver：任何重绘后自动补回） ----------
    function decorateLoopMessages() {
      const conv = typeof ctx.activeConv === 'function' ? ctx.activeConv() : null;
      if (!conv) return;
      if (loopObserver) loopObserver.disconnect();
      try {
        const rows = document.querySelectorAll('#msgStream [data-idx]');
        for (const row of rows) {
          const idx = Number(row.dataset.idx);
          const m = conv.messages && conv.messages[idx];
          if (!m || !Array.isArray(m.loopTrace) || !m.loopTrace.length || m.toolData || m.toolPending) {
            const stale = row.querySelector('.loop-trace');
            if (stale) stale.remove();
            continue;
          }
          const main = row.querySelector('.msg-main');
          if (!main) continue;
          const sig = JSON.stringify(m.loopTrace.map((s) => [s.index, s.tool, s.argsSummary, s.status, s.summary, s.text]));
          let box = main.querySelector('.loop-trace');
          if (box && box.dataset.sig === sig) continue;
          if (box) box.remove();
          box = document.createElement('div');
          box.className = 'loop-trace';
          box.dataset.sig = sig;
          for (const s of m.loopTrace) {
            const el = document.createElement('div');
            el.className = 'loop-step';
            el.dataset.loopStep = String(s.index || 0);
            el.dataset.tool = s.tool || '';
            el.dataset.status = s.status || '';
            const dot = document.createElement('span');
            dot.className = 'ls-dot';
            const tool = document.createElement('span');
            tool.className = 'ls-tool';
            tool.textContent = `${s.index || ''}. ${s.tool || ''}`.trim();
            const st = document.createElement('span');
            st.className = 'ls-status';
            st.textContent = statusLabel(s.status);
            const sm = document.createElement('span');
            sm.className = 'ls-summary';
            sm.textContent = s.summary || s.argsSummary || '';
            el.append(dot, tool, st, sm);
            if (s.text) {
              const tx = document.createElement('div');
              tx.className = 'ls-text';
              tx.textContent = s.text;
              el.append(tx);
            }
            box.append(el);
          }
          const contentEl = main.querySelector('.msg-content');
          if (contentEl && contentEl.parentNode === main) main.insertBefore(box, contentEl);
          else main.append(box);
        }
      } finally {
        observeLoopStream();
      }
    }

    function observeLoopStream() {
      if (!loopObserver) return;
      const target = document.getElementById('msgStream');
      if (target) loopObserver.observe(target, { childList: true, subtree: true, characterData: true });
    }

    function setupObserver() {
      const target = document.getElementById('msgStream');
      if (!target || typeof MutationObserver !== 'function') return;
      loopObserver = new MutationObserver(() => {
        if (decScheduled) return;
        decScheduled = true;
        requestAnimationFrame(() => {
          decScheduled = false;
          decorateLoopMessages();
        });
      });
      observeLoopStream();
    }

    function refreshLoopUI() {
      if (typeof ctx.renderMessages === 'function') ctx.renderMessages();
      decorateLoopMessages();
      if (typeof ctx.scrollMessagesToBottom === 'function') ctx.scrollMessagesToBottom();
    }

    // ---------- 请求构造与流式解析 ----------
    function buildHistoryMessages(conv, msg, cfg) {
      const systemPrompt = `${String(cfg.systemPrompt || '').trim()}${String(cfg.systemPrompt || '').trim() ? '\n\n' : ''}${SYSTEM_LOOP_RULES}`;
      const out = [{ role: 'system', content: systemPrompt }];
      for (const m of conv.messages || []) {
        if (m === msg) continue;
        if (m.role === 'user') {
          const atts = Array.isArray(m.attachments) ? m.attachments : [];
          let text = String(m.content == null ? '' : m.content);
          if (atts.length) {
            try {
              text = ctx.AgentCore.buildAttachmentContext(text, atts);
            } catch {
              /* 附件说明构造失败时保留纯文本 */
            }
          }
          if (text && text.trim()) out.push({ role: 'user', content: text });
        } else if (m.role === 'assistant' && m.content && !m.error && !m.toolData && !m.toolPending && !m.stopped) {
          out.push({ role: 'assistant', content: String(m.content) });
        }
      }
      return out;
    }

    function buildTurnPayload(baseMessages, turnMessages, modelId, cfg, thinkingReq, toolDefs) {
      const body = {
        model: modelId,
        messages: baseMessages.concat(turnMessages),
        stream: true,
        temperature: cfg.temperature,
        top_p: cfg.topP,
        repeat_penalty: cfg.repeatPenalty,
        max_tokens: cfg.maxTokens > 0 ? cfg.maxTokens : -1,
        cache_prompt: true,
        stream_options: { include_usage: true },
        timings_per_token: true,
        tools: toolDefs,
        tool_choice: 'auto'
      };
      if (Number.isInteger(cfg.topK) && cfg.topK > 0) body.top_k = cfg.topK;
      if (thinkingReq && thinkingReq.fields) {
        if (thinkingReq.fields.chat_template_kwargs) body.chat_template_kwargs = { ...thinkingReq.fields.chat_template_kwargs };
        if (thinkingReq.fields.reasoning_effort) body.reasoning_effort = thinkingReq.fields.reasoning_effort;
      }
      return body;
    }

    function parseErrorBody(txt, status) {
      try {
        const j = JSON.parse(txt);
        if (j && j.error && j.error.message) return String(j.error.message);
      } catch {
        /* 非 JSON 错误体 */
      }
      const plain = txt ? String(txt).slice(0, 300) : `请求失败（HTTP ${status}）`;
      return plain || `请求失败（HTTP ${status}）`;
    }

    async function requestTurn(baseUrl, basePayload, controller, streamObj, msg) {
      const post = (payload) =>
        fetch(`${baseUrl}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal
        });
      let res = await post(basePayload);
      if (res.status === 400 && (Object.prototype.hasOwnProperty.call(basePayload, 'stream_options') || Object.prototype.hasOwnProperty.call(basePayload, 'timings_per_token'))) {
        const p2 = { ...basePayload };
        delete p2.stream_options;
        delete p2.timings_per_token;
        res = await post(p2);
      }
      if (!res.ok) {
        let txt = '';
        try {
          txt = await res.text();
        } catch {
          txt = '';
        }
        const err = new Error(parseErrorBody(txt, res.status));
        err.httpStatus = res.status;
        throw err;
      }
      const ct = String((res.headers && res.headers.get && res.headers.get('content-type')) || '').toLowerCase();
      const acc = {};
      if (ct.includes('application/json')) {
        const j = await res.json();
        if (j && j.error) throw new Error((j.error && j.error.message) || '模型返回错误');
        const m = (j && j.choices && j.choices[0] && j.choices[0].message) || {};
        msg.content = String(m.content || '');
        msg.reasoning = String(m.reasoning_content || m.reasoning || '');
        if (Array.isArray(m.tool_calls)) {
          m.tool_calls.forEach((tc, i) => {
            Core.accumulateToolCallDeltas(acc, [{ index: i, id: tc && tc.id, type: (tc && tc.type) || 'function', function: tc && tc.function }]);
          });
        }
        return { toolCalls: acc, usage: j.usage || null };
      }
      if (!res.body || typeof res.body.getReader !== 'function') {
        const txt = await res.text();
        let j = null;
        try {
          j = JSON.parse(txt);
        } catch {
          throw new Error('模型响应无法解析');
        }
        const m = (j && j.choices && j.choices[0] && j.choices[0].message) || {};
        msg.content = String(m.content || '');
        msg.reasoning = String(m.reasoning_content || m.reasoning || '');
        if (Array.isArray(m.tool_calls)) {
          m.tool_calls.forEach((tc, i) => {
            Core.accumulateToolCallDeltas(acc, [{ index: i, id: tc && tc.id, type: (tc && tc.type) || 'function', function: tc && tc.function }]);
          });
        }
        return { toolCalls: acc, usage: (j && j.usage) || null };
      }
      const reader = res.body.getReader();
      streamObj.reader = reader;
      const decoder = new TextDecoder();
      let buf = '';
      let usage = null;
      const handleData = (data) => {
        if (!data || data === '[DONE]') return;
        let j = null;
        try {
          j = JSON.parse(data);
        } catch {
          return;
        }
        if (j && j.error) throw new Error((j.error && j.error.message) || '模型返回错误');
        if (j && j.usage) usage = j.usage;
        const choice = j && j.choices && j.choices[0];
        if (!choice) return;
        const d = choice.delta || {};
        if (typeof d.content === 'string' && d.content) {
          msg.content += d.content;
          schedulePaint(msg);
        }
        if (typeof d.reasoning_content === 'string' && d.reasoning_content) {
          msg.reasoning += d.reasoning_content;
          schedulePaint(msg);
        } else if (typeof d.reasoning === 'string' && d.reasoning) {
          msg.reasoning += d.reasoning;
          schedulePaint(msg);
        }
        if (Array.isArray(d.tool_calls)) Core.accumulateToolCallDeltas(acc, d.tool_calls);
      };
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl = buf.indexOf('\n');
        while (nl >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line && !line.startsWith(':') && line.startsWith('data:')) handleData(line.slice(5).trim());
          nl = buf.indexOf('\n');
        }
      }
      const tail = buf.trim();
      if (tail && tail.startsWith('data:')) handleData(tail.slice(5).trim());
      return { toolCalls: acc, usage };
    }

    function toolResultMessage(call, outcome) {
      return {
        role: 'tool',
        tool_call_id: call.id,
        name: call.name,
        content: Core.buildToolResultContent(outcome)
      };
    }

    function outcomeFromWritePhase(phase, st, call, planW) {
      const tool = call.name;
      const operationId = planW.operationId || '';
      if (phase === 'verified') {
        return { ok: true, status: 'verified', tool, operationId, resultSummary: (st && st.resultSummary) || null, result: (st && st.resultSummary) || null };
      }
      if (phase === 'rejected') return { ok: false, status: 'rejected', tool, operationId, error: { code: 'USER_REJECTED', message: '用户拒绝了本次写操作' } };
      if (phase === 'expired') {
        const reason = (st && st.reason) || 'approval-timeout';
        return { ok: false, status: 'expired', tool, operationId, reason, error: { code: 'APPROVAL_EXPIRED', message: reason === 'approval-invalidated' ? '审批已失效，写操作未执行' : '审批超时未确认，写操作未执行' } };
      }
      if (phase === 'failed') return { ok: false, status: 'failed', tool, operationId, error: (st && st.error) || { code: 'TOOL_FAILED', message: '写操作执行失败' } };
      if (phase === 'ambiguous') return { ok: false, status: 'ambiguous', tool, operationId, reason: (st && st.reason) || '', error: { code: 'RESULT_AMBIGUOUS', message: '执行结果不确定，需人工核对（未自动重试）' } };
      if (phase === 'handoff') return { ok: false, status: 'handoff', tool, operationId, reason: (st && st.reason) || '', error: { code: 'HANDOFF', message: '写操作已转人工处理，不会自动执行' } };
      return { ok: false, status: phase || 'failed', tool, operationId, error: { code: 'TOOL_FAILED', message: `写操作状态：${phase || '未知'}` } };
    }

    async function planAndAwaitApproval(call, step, conv, msg, budget) {
      const planW = await api.orchestrator.planWrite({ tool: call.name, args: call.args, meta: { source: 'agent-loop' } }).catch((err) => ({
        ok: false,
        code: 'IPC_FAILED',
        error: { code: 'IPC_FAILED', message: (err && err.message) || String(err) }
      }));
      if (!(planW && planW.ok === true && planW.status === 'awaiting-approval')) {
        const why = (planW && planW.error && planW.error.message) || (planW && planW.code) || '审批门禁不可用';
        step.status = 'failed';
        step.summary = why;
        return { outcome: { ok: false, status: 'failed', tool: call.name, error: { code: (planW && planW.code) || 'PLAN_FAILED', message: why } } };
      }
      const pv = planW.preview || {};
      const approvalMsg = {
        role: 'assistant',
        content: '',
        ts: Date.now(),
        agentId: msg.agentId || conv.agentId || '',
        toolData: {
          kind: 'approval',
          tool: planW.tool || call.name,
          toolLabel: pv.toolLabel || call.name,
          operationId: planW.operationId,
          approvalId: planW.approvalId,
          risk: planW.risk || 'write',
          danger: !!planW.danger,
          title: planW.title || pv.title || '写操作待确认',
          preview: pv,
          expiresAt: planW.expiresAt,
          ttlMs: planW.ttlMs,
          phase: 'awaiting',
          decision: '',
          statusNote: '',
          reason: '',
          webResult: null
        }
      };
      conv.messages.push(approvalMsg);
      step.status = 'awaiting-approval';
      step.summary = `等待你确认 · ${planW.operationId}`;
      ctx.saveConversations();
      refreshLoopUI();
      let st = null;
      let stopReason = '';
      while (true) {
        if (msg.stopped) {
          stopReason = 'stopped';
          break;
        }
        if (Date.now() - budget.startedAt > budget.maxWallTimeMs) {
          stopReason = 'wall-time';
          break;
        }
        const data = approvalMsg.toolData;
        st = await api.orchestrator.operationState(planW.operationId).catch(() => null);
        if (st && st.ok === true) {
          let phase = '';
          try {
            if (LT.hasCommand('orchestrator.approvalPhaseFromState')) phase = LT.call('orchestrator.approvalPhaseFromState', st);
          } catch {
            phase = '';
          }
          const terminal = phase === 'expired' || phase === 'rejected' || phase === 'verified' || phase === 'failed' || phase === 'ambiguous' || phase === 'handoff';
          if (phase && terminal && phase !== data.phase) {
            try {
              if (LT.hasCommand('orchestrator.applyApprovalState')) LT.call('orchestrator.applyApprovalState', data, st);
            } catch {
              /* ignore */
            }
            data.phase = phase;
            if (st.error && st.error.message) data.statusNote = st.error.message;
            ctx.saveConversations();
            refreshLoopUI();
          }
        }
        const cur = data.phase || 'awaiting';
        if (cur === 'awaiting' || cur === 'executing' || data.deciding) {
          await sleep(350);
          continue;
        }
        break;
      }
      if (stopReason) return { stopped: true, reason: stopReason, approvalMsg };
      if (!st || st.ok !== true) st = await api.orchestrator.operationState(planW.operationId).catch(() => null);
      const phase = (approvalMsg.toolData && approvalMsg.toolData.phase) || 'handoff';
      // 审批结束后把卡片移到本轮工作消息之前，最终答复保持在最后
      const ai = conv.messages.indexOf(approvalMsg);
      if (ai >= 0) conv.messages.splice(ai, 1);
      const mi = conv.messages.indexOf(msg);
      if (mi >= 0) conv.messages.splice(mi, 0, approvalMsg);
      else conv.messages.push(approvalMsg);
      ctx.saveConversations();
      const outcome = outcomeFromWritePhase(phase, st, call, planW);
      step.status = phase;
      const stSummary = st && st.resultSummary && typeof st.resultSummary === 'object' ? st.resultSummary : null;
      if (phase === 'verified') step.summary = `已核验 · ${planW.operationId}${stSummary && stSummary.taskId ? ` · 任务 ${stSummary.taskId}` : ''}`;
      else if (phase === 'rejected') step.summary = '你已拒绝，未执行';
      else step.summary = (outcome.error && outcome.error.message) || `状态：${phase}`;
      refreshLoopUI();
      return { outcome, approvalMsg };
    }

    // ---------- 多步循环主流程 ----------
    async function runLoop(conv, msg, agent) {
      const controller = new AbortController();
      const streamObj = {
        convId: conv.id,
        msg,
        controller,
        meter: ctx.core.createSpeedMeter(),
        startedAt: performance.now(),
        reader: null
      };
      activeRun = { controller, msg, convId: conv.id, cancelledByModel: false };
      S.stream = streamObj;
      S.toolRunning = false;
      msg.stopped = false;
      msg.error = null;
      msg.loopRan = true;
      msg.loopTrace = [];
      msg.loopReason = '';
      renderGate();

      let finalReason = 'final';
      let lastToolName = '';
      let budget = Core.createState({ now: Date.now() });

      try {
        renderMessagesSafe();
        ctx.updateComposer();
        ctx.scrollMessagesToBottom();

        const defRes = await api.orchestrator.listToolDefinitions().catch((err) => ({ ok: false, error: { message: (err && err.message) || String(err) } }));
        const metaList = defRes && defRes.ok === true && Array.isArray(defRes.tools) ? defRes.tools : [];
        if (!metaList.length) throw new Error('编排工具定义不可用，无法进入多步 Agent 模式');
        const metaByName = new Map(metaList.filter((m) => m && m.name).map((m) => [m.name, m]));
        const toolDefs = Core.buildToolDefinitions(metaList);
        if (!toolDefs.length) throw new Error('没有可用的工具定义');

        const settings = (S.info && S.info.settings) || {};
        const modelId = msg.model || S.selectedModel || conv.modelId || '';
        const cfg = ctx.AgentCore.resolveChatConfig(agent, settings, conv);
        const thinkingReq = ctx.AgentCore.buildThinkingRequest(ctx.thinkingProfileForModel(modelId), cfg.thinkingLevel);
        const baseMessages = buildHistoryMessages(conv, msg, cfg);
        const baseUrl = String((S.service && (S.service.url || `http://127.0.0.1:${S.service.port}`)) || '').replace(/\/+$/, '');
        if (!baseUrl) throw new Error('本地服务地址不可用，请先启动服务');
        const turnMessages = [];

        // 与普通对话一致：首轮发送前等待模型加载并做一次预热（加载/预热不计入生成耗时）
        let prepOk = true;
        try {
          await ctx.ensureModelReadyForChat(baseUrl, modelId, msg, controller, {
            systemPrompt: baseMessages[0] ? String(baseMessages[0].content || '') : '',
            chatTemplateKwargs: (thinkingReq.fields && thinkingReq.fields.chat_template_kwargs) || null,
            reasoningEffort: (thinkingReq.fields && thinkingReq.fields.reasoning_effort) || ''
          });
          if (msg.stopped) {
            prepOk = false;
            finalReason = 'stopped';
          } else {
            streamObj.meter = ctx.core.createSpeedMeter();
            streamObj.startedAt = performance.now();
          }
        } catch (err) {
          prepOk = false;
          if (msg.stopped || (err && err.name === 'AbortError')) finalReason = 'stopped';
          else throw err;
        }

        while (prepOk) {
          if (msg.stopped) {
            finalReason = 'stopped';
            break;
          }
          const bc = Core.checkBudget(budget, Date.now());
          if (!bc.ok) {
            finalReason = bc.reason;
            break;
          }
          msg.content = '';
          msg.reasoning = '';
          msg.error = null;
          renderMessagesSafe();
          ctx.updateComposer();
          schedulePaint(msg);
          budget.steps += 1;

          const payload = buildTurnPayload(baseMessages, turnMessages, modelId, cfg, thinkingReq, toolDefs);
          let timedOut = false;
          const remaining = Math.max(1000, budget.maxWallTimeMs - (Date.now() - budget.startedAt));
          const timer = setTimeout(() => {
            if (!msg.stopped) {
              timedOut = true;
              try {
                controller.abort();
              } catch {
                /* ignore */
              }
            }
          }, remaining);
          let turn;
          try {
            turn = await requestTurn(baseUrl, payload, controller, streamObj, msg);
          } catch (err) {
            clearTimeout(timer);
            if (msg.stopped) {
              finalReason = 'stopped';
              break;
            }
            if (timedOut || (err && err.name === 'AbortError')) {
              finalReason = 'wall-time';
              break;
            }
            msg.loopReason = 'request-failed';
            msg.content = `多步任务请求失败：${(err && err.message) || String(err)}`;
            finalReason = 'request-failed';
            break;
          } finally {
            clearTimeout(timer);
            try {
              if (streamObj.reader) {
                streamObj.reader.releaseLock && streamObj.reader.releaseLock();
              }
            } catch {
              /* ignore */
            }
            streamObj.reader = null;
          }
          if (msg.stopped) {
            finalReason = 'stopped';
            break;
          }
          if (turn.usage) msg.usage = turn.usage;
          const finalCalls = Core.finalizeToolCalls(turn.toolCalls || {});
          if (!finalCalls.length) {
            finalReason = 'final';
            break;
          }

          const prefix = String(msg.content || '').trim();
          if (prefix) {
            msg.loopTrace.push({ index: msg.loopTrace.length + 1, tool: '（模型说明）', argsSummary: '', status: 'info', summary: '', text: prefix });
          }
          msg.content = '';
          msg.reasoning = '';
          turnMessages.push({
            role: 'assistant',
            content: prefix,
            tool_calls: finalCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.rawArguments || '{}' } }))
          });

          let fuseReason = '';
          for (const call of finalCalls) {
            if (msg.stopped) {
              finalReason = 'stopped';
              break;
            }
            if (Date.now() - budget.startedAt > budget.maxWallTimeMs) {
              fuseReason = 'wall-time';
              break;
            }
            lastToolName = call.name;
            const step = { index: msg.loopTrace.length + 1, tool: call.name, argsSummary: Core.summarizeArgs(call.args), status: 'running', summary: '' };
            msg.loopTrace.push(step);
            const meta = metaByName.get(call.name);
            if (!meta) {
              step.status = 'failed';
              step.summary = '未知工具';
              const outcome = { ok: false, status: 'failed', tool: call.name, error: { code: 'UNKNOWN_TOOL', message: `未知工具：${call.name}` } };
              turnMessages.push(toolResultMessage(call, outcome));
              refreshLoopUI();
              continue;
            }
            if (call.argsError) {
              step.status = 'failed';
              step.summary = '参数不是合法 JSON 对象';
              const outcome = { ok: false, status: 'failed', tool: call.name, error: { code: 'INVALID_ARGS', message: call.argsError } };
              turnMessages.push(toolResultMessage(call, outcome));
              refreshLoopUI();
              continue;
            }
            const reg = Core.registerToolCall(budget, call.name, call.args);
            if (!reg.ok) {
              step.status = 'blocked';
              step.summary = reg.reason === 'duplicate-call' ? '检测到重复调用同一工具与参数，已熔断' : '已达到工具调用次数上限';
              fuseReason = reg.reason;
              refreshLoopUI();
              break;
            }
            refreshLoopUI();

            if (meta.risk === 'write') {
              const wr = await planAndAwaitApproval(call, step, conv, msg, budget);
              if (wr.stopped) {
                finalReason = wr.reason || 'stopped';
                break;
              }
              turnMessages.push(toolResultMessage(call, wr.outcome));
              refreshLoopUI();
            } else {
              let res = null;
              try {
                res = await api.orchestrator.runRead({ tool: call.name, args: call.args, meta: { source: 'agent-loop' } });
              } catch (err) {
                res = { ok: false, status: 'failed', error: { code: 'IPC_FAILED', message: (err && err.message) || String(err) } };
              }
              const outcome =
                res && res.ok === true
                  ? { ok: true, status: 'verified', tool: call.name, result: res.result, operationId: res.operationId || '' }
                  : {
                      ok: false,
                      status: (res && res.status) || 'failed',
                      tool: call.name,
                      error: (res && res.error) || { code: 'TOOL_FAILED', message: '工具执行失败' },
                      operationId: (res && res.operationId) || ''
                    };
              step.status = outcome.ok ? 'verified' : 'failed';
              step.summary = outcome.ok
                ? `已核验${outcome.operationId ? ` · ${outcome.operationId}` : ''}`
                : (outcome.error && outcome.error.message) || '执行失败';
              turnMessages.push(toolResultMessage(call, outcome));
              refreshLoopUI();
            }
          }
          if (finalReason === 'stopped') break;
          if (fuseReason) {
            finalReason = fuseReason;
            break;
          }
        }
      } catch (err) {
        finalReason = 'request-failed';
        if (!String(msg.content || '').trim()) msg.content = `多步任务失败：${(err && err.message) || String(err)}`;
      } finally {
        msg.loopReason = finalReason || 'final';
        if (finalReason === 'stopped' && !String(msg.content || '').trim()) {
          msg.content = '已停止多步任务。';
        } else if (finalReason === 'duplicate-call') {
          if (!String(msg.content || '').trim()) msg.content = `检测到重复调用同一工具与参数（${lastToolName || '工具'}），已熔断停止，本次不会重复执行。`;
        } else if (finalReason === 'max-tool-calls') {
          if (!String(msg.content || '').trim()) msg.content = `已达到单次任务工具调用次数上限（${budget.maxToolCalls} 次），已停止多步任务。`;
        } else if (finalReason === 'max-steps') {
          if (!String(msg.content || '').trim()) msg.content = `已达到多步上限（${budget.maxSteps} 步），已停止多步任务。`;
        } else if (finalReason === 'wall-time') {
          if (!String(msg.content || '').trim()) msg.content = `已达到多步任务时长上限（${Math.round(budget.maxWallTimeMs / 60000)} 分钟），已停止多步任务。`;
        } else if (finalReason === 'request-failed') {
          if (!String(msg.content || '').trim()) msg.content = '多步任务请求失败，请稍后重试。';
        } else if (finalReason === 'final' && !String(msg.content || '').trim() && !String(msg.reasoning || '').trim()) {
          msg.content = '模型没有返回可显示的内容。';
        }
        try {
          if (streamObj.reader && typeof streamObj.reader.cancel === 'function') streamObj.reader.cancel().catch(() => {});
        } catch {
          /* ignore */
        }
        if (S.stream === streamObj) S.stream = null;
        S.toolRunning = false;
        if (activeRun && activeRun.msg === msg) activeRun = null;
        try {
          ctx.saveConversations();
        } catch {
          /* ignore */
        }
        try {
          ctx.renderMessages();
        } catch {
          /* ignore */
        }
        decorateLoopMessages();
        try {
          ctx.updateComposer();
          ctx.scrollMessagesToBottom();
        } catch {
          /* ignore */
        }
        renderGate();
      }
    }

    function renderMessagesSafe() {
      try {
        if (typeof ctx.renderMessages === 'function') ctx.renderMessages();
        decorateLoopMessages();
      } catch (err) {
        console.error('[agent-loop] renderMessages failed:', err);
      }
    }

    function maybeRun(conv, msg, agent) {
      if (!enabled) return false;
      if (!cap || capModelId !== (S.selectedModel || '')) return false;
      if (!Cap.canRunAgentLoop(cap, enabled)) return false;
      if (!conv || !msg) return false;
      if (agent && typeof ctx.isToolAgent === 'function' && ctx.isToolAgent(agent)) return false;
      if (!api || !api.orchestrator || typeof api.orchestrator.listToolDefinitions !== 'function') return false;
      if (!S.service || S.service.status !== 'running') return false;
      return true;
    }

    // ---------- 初始化 ----------
    setupObserver();
    renderGate();
    pollTimer = setInterval(tick, 1000);
    setTimeout(() => {
      const id = S.selectedModel || '';
      if (id && id !== capModelId && !capLoading) fetchCapability(id, { refresh: false });
    }, 0);
    window.addEventListener('beforeunload', () => {
      if (pollTimer) clearInterval(pollTimer);
      if (loopObserver) loopObserver.disconnect();
    });

    return {
      maybeRun,
      run: runLoop,
      onModelChanged,
      getCapability: () => ({ modelId: capModelId, capability: cap, enabled: !!enabled, loading: !!capLoading }),
      refreshCapability: (refresh) => fetchCapability(S.selectedModel || capModelId, { refresh: refresh !== false })
    };
  });
})();
