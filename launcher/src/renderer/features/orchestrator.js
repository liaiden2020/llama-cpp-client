(() => {
  'use strict';
  /**
   * v4.8.0 P5b 工具编排切片（无打包器 / 经典脚本 / 零依赖）。
   * 职责：编排只读/写工具调用（runOrchestratedRead / planOrchestratedWrite）、
   * 工具型智能体执行（executeToolTurn）、审批卡（approvalViewOf / buildApprovalCardEl / handleApprovalAction）、
   * 恢复入口/面板（renderRecoveryEntry / renderRecoveryPanel / handleRecoveryAction / handleApprovalResolveAction）
   * 以及模型医生/HF/网页助手工具响应卡（buildToolResponseEl 等）。
   * 状态读写经 ctx.state（chat.js 的 live accessor）；其余共享能力在 init 时从 ctx 解构。
   */
  const LT = window.LT;
  if (!LT) throw new Error('kernel.js 必须在 orchestrator.js 之前加载');
  LT.registerFeature('orchestrator', (ctx) => {
    const S = ctx.state;
    const { api, core, els } = ctx;
    const { toast, saveConversations, renderConversations, renderAgentLists, renderAgentsView, stopStreamWaitTicker, ensureModelReadyForChat, renderModelsView, updateBanner, updateComposer, renderMessages, scrollMessagesToBottom, fmtBytes, fmtNum, fmtDateShort, diagnoseOneModel, diagnosisToMarkdown, buildDiagnosisCardEl, closeDiagnosisModal, buildHfRepoCard, hfToMarkdownList, healthScanToMarkdown, pickTargetModelForDoctor, closeRepoModal, buildPsQuestionsCard, buildPsResultCard } = ctx;
    const hfGroupRegistry = ctx.getHfGroupRegistry();
    const dlTasks = ctx.getDlTasks();
    const dlRequests = ctx.getDlRequests();

  // v4.7.0 P0-①：只读工具统一经主进程编排账本执行（plan → execute → verified）。
  // 返回 { ok:true, result, operationId? } 或 { ok:false, error:{code,message}, operationId? }。
  // 仅当编排层不可用（账本损坏 / 初始化失败 / 旧 preload）时回退到旧直连只读路径 legacy()——两条路都不产生写副作用。
  async function runOrchestratedRead(tool, args, legacy) {
    const orch = api && api.orchestrator;
    let resp = null;
    if (orch && typeof orch.runRead === 'function') {
      try {
        resp = await orch.runRead({ tool, args, meta: { source: 'executeToolTurn' } });
      } catch (err) {
        resp = { ok: false, status: 'unavailable', code: 'ORCHESTRATOR_UNAVAILABLE', error: { code: 'ORCHESTRATOR_UNAVAILABLE', message: (err && err.message) || '编排层不可用' } };
      }
    }
    const unavailable = !resp || resp.status === 'unavailable';
    if (!unavailable) {
      if (resp.ok === true) return { ok: true, result: resp.result, operationId: resp.operationId };
      const e = resp.error || {};
      return { ok: false, operationId: resp.operationId, error: { code: e.code || resp.code || 'TOOL_FAILED', message: e.message || '工具执行失败' } };
    }
    if (typeof legacy === 'function') {
      try {
        const result = await legacy();
        return { ok: true, result, fallback: true };
      } catch (err) {
        return { ok: false, error: { code: (err && err.code) || 'LEGACY_FAILED', message: (err && err.message) || String(err) } };
      }
    }
    return { ok: false, error: { code: (resp && resp.code) || 'ORCHESTRATOR_UNAVAILABLE', message: (resp && resp.error && resp.error.message) || '编排层不可用' } };
  }

  // v4.7.0 P0-②：写工具只能走「planWrite（落账 awaiting-approval）→ 审批卡 → decideApproval（批准后同调用内执行）」。
  // 写工具没有直连回退：编排层不可用 / 计划被拒绝时一律 fail-closed，绝不改为直连下载。
  async function planOrchestratedWrite(payload) {
    const orch = api && api.orchestrator;
    if (!orch || typeof orch.planWrite !== 'function') {
      return { ok: false, status: 'unavailable', code: 'ORCHESTRATOR_UNAVAILABLE', error: { code: 'ORCHESTRATOR_UNAVAILABLE', message: '编排层不可用，写工具已停用（不会直连执行）' } };
    }
    try {
      const r = await orch.planWrite(payload || {});
      if (!r || typeof r !== 'object') {
        return { ok: false, status: 'unavailable', code: 'ORCHESTRATOR_UNAVAILABLE', error: { code: 'ORCHESTRATOR_UNAVAILABLE', message: '编排层无响应，写工具已停用' } };
      }
      return r;
    } catch (err) {
      return { ok: false, status: 'unavailable', code: 'ORCHESTRATOR_UNAVAILABLE', error: { code: 'ORCHESTRATOR_UNAVAILABLE', message: (err && err.message) || '编排层不可用' } };
    }
  }

  /** 写工具前置探活：编排层不可用（如账本损坏）时直接停用写工具，不发任何检索/下载请求 */
  async function orchestratorAvailable() {
    const orch = api && api.orchestrator;
    if (!orch || typeof orch.status !== 'function' || typeof orch.planWrite !== 'function') return false;
    try {
      const st = await orch.status();
      return !!(st && st.ok === true);
    } catch {
      return false;
    }
  }

  /** 下载意图 → 选量化规格：先匹配用户文本里的量化名（取最长命中），否则推荐项，否则第一个主模型 */
  function pickQuantGroupForDownload(groups, userText) {
    const all = Array.isArray(groups) ? groups : [];
    const mains = all.filter((g) => g && g.role === 'main');
    const pool = mains.length ? mains : all;
    if (!pool.length) return null;
    const text = String(userText || '').toLowerCase();
    let best = null;
    let bestLen = 0;
    for (const g of pool) {
      for (const key of [g.label, g.quant]) {
        const k = String(key || '').toLowerCase();
        if (k && k.length > bestLen && text.includes(k)) {
          best = g;
          bestLen = k.length;
        }
      }
    }
    if (best) return best;
    const rec = pool.find((g) => g && g.isRecommended);
    if (rec) return rec;
    return pool.find((g) => Array.isArray(g.files) && g.files.length) || pool[0];
  }

  function lastWebContextFor(conv, msg) {
    const list = conv && Array.isArray(conv.messages) ? conv.messages : [];
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (!m || m === msg || m.role !== 'assistant' || !m.toolData || typeof m.toolData !== 'object') continue;
      const td = m.toolData;
      const ctx = td.webCtx && typeof td.webCtx === 'object' ? td.webCtx : (td.webAnswer && td.webAnswer.webCtx) || null;
      if (ctx && Array.isArray(ctx.sources) && ctx.sources.length) return ctx;
    }
    return null;
  }

  function articleToWebSource(art, fallback = {}) {
    const a = art && typeof art === 'object' ? art : {};
    const fb = fallback && typeof fallback === 'object' ? fallback : {};
    const url = String(a.finalUrl || a.url || fb.url || '').trim();
    const text = String(a.text || fb.snippet || '').trim();
    return {
      title: String(a.title || fb.title || url).slice(0, 160),
      url,
      snippet: String(fb.snippet || a.description || '').replace(/\s+/g, ' ').slice(0, 300),
      text,
      charCount: Number(a.charCount) || text.length,
      truncated: !!a.truncated
    };
  }

  /** 调本机已启动的 llama.cpp 服务做网页总结/追问（非流式；任何失败返回 {ok:false} 由调用方降级，不抛） */
  async function requestLocalWebSummary({ question, sources, mode, historyNote, msg }) {
    const WA = window.WebAssistant;
    if (!WA) return { ok: false, reason: '网页助手模块未加载' };
    if (!S.service || S.service.status !== 'running' || !S.service.url) {
      return { ok: false, reason: '本地模型未启动' };
    }
    const modelId = S.selectedModel || (Array.isArray(S.models) && S.models.find((m) => m && m.loaded) && S.models.find((m) => m && m.loaded).id) || (Array.isArray(S.models) && S.models[0] && S.models[0].id) || '';
    if (!modelId) return { ok: false, reason: '没有可用的本地模型' };
    const base = String(S.service.url).replace(/\/+$/, '');
    const messages = WA.buildSummaryMessages({ question, sources, mode, historyNote });
    const ctrl = new AbortController();
    try {
      // 模型可能尚未加载：复用现有 /models/load + 轮询 + 预热链路（失败则降级，不影响搜索/正文结果）
      msg.stage = 'loading';
      msg.stageStartedAt = Date.now();
      await ensureModelReadyForChat(base, modelId, msg, ctrl, {});
    } catch (err) {
      return { ok: false, reason: `模型加载失败：${(err && err.message) || err}` };
    } finally {
      msg.stage = '';
      msg.stageStartedAt = 0;
      try { stopStreamWaitTicker(); } catch { /* ignore */ }
    }
    const timer = setTimeout(() => ctrl.abort(), 90000);
    const doFetch = (extra) => fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: modelId,
        messages,
        temperature: 0.2,
        top_p: 0.9,
        max_tokens: 900,
        stream: false,
        cache_prompt: true,
        ...extra
      }),
      signal: ctrl.signal
    });
    try {
      let res = await doFetch({ chat_template_kwargs: { enable_thinking: false } });
      if (res.status === 400) {
        const t = await res.text().catch(() => '');
        if (/chat_template_kwargs|reasoning|template/i.test(t)) res = await doFetch({});
        else return { ok: false, reason: `模型服务返回 400：${t.slice(0, 120)}` };
      }
      if (!res.ok) {
        const t = await res.text().catch(() => '');
        return { ok: false, reason: `模型服务返回 ${res.status}：${t.slice(0, 120)}` };
      }
      const raw = await res.text();
      let content = '';
      try {
        const data = JSON.parse(raw);
        if (data && data.error) return { ok: false, reason: (data.error.message || String(data.error)).slice(0, 160) };
        const c0 = data && Array.isArray(data.choices) ? data.choices[0] : null;
        content =
          (c0 && c0.message && typeof c0.message.content === 'string' && c0.message.content) ||
          (c0 && typeof c0.text === 'string' && c0.text) ||
          (typeof data.content === 'string' && data.content) ||
          '';
      } catch (e) {
        if (!(e instanceof SyntaxError)) return { ok: false, reason: `模型返回无法解析：${(e && e.message) || e}` };
        let sse = '';
        for (const line of raw.split(/\r?\n/)) {
          const t = line.trim();
          if (!t.startsWith('data:')) continue;
          const p = t.slice(5).trim();
          if (!p || p === '[DONE]') continue;
          try {
            const obj = JSON.parse(p);
            const d = obj.choices && obj.choices[0] && obj.choices[0].delta;
            if (d && typeof d.content === 'string') sse += d.content;
          } catch { /* ignore */ }
        }
        content = sse;
      }
      if (content && content.trim()) return { ok: true, content: content.trim(), modelId };
      return { ok: false, reason: '模型没有返回可用总结' };
    } catch (err) {
      return { ok: false, reason: err && err.name === 'AbortError' ? '模型总结超时' : `模型总结失败：${(err && err.message) || err}` };
    } finally {
      clearTimeout(timer);
    }
  }

  /** 生成网页答案：模型在线→AI 总结+来源；离线/失败→原文摘录降级（不编造） */
  async function summarizeWebSources({ question, sources, mode, historyNote, searchResults, msg }) {
    const WA = window.WebAssistant;
    if (!WA) throw new Error('网页助手模块未加载，请重启启动台');
    const cleanSources = WA.normalizeSources(sources, { maxTotalChars: 8000, maxPerSourceChars: 3500, maxSources: 3 });
    const stored = WA.truncateSourcesForStorage(cleanSources, { maxSources: 3, maxChars: 2500 });
    const model = await requestLocalWebSummary({ question, sources: cleanSources, mode, historyNote, msg });
    if (model.ok) {
      const footer = stored.length
        ? `\n\n---\n**来源**\n` + stored.map((s, i) => `${i + 1}. ${WA.markdownLink(s.title || s.url, s.url)}`).join('\n')
        : '';
      return { answerMd: `${model.content}${footer}`, answerMode: 'model', modelId: model.modelId, degradeReason: '', storedSources: stored };
    }
    const reasonLabel = model.reason || '本地模型未启动';
    let answerMd = '';
    if (mode === 'followup') {
      const f = WA.findInSources(stored, question, { limit: 4, maxSnippet: 200 });
      if (f.matches.length) {
        answerMd =
          `> ${reasonLabel}：未生成 AI 总结。以下为已读网页中与问题相关的原文片段（未调用模型，不编造）。\n\n` +
          f.matches.map((m, i) => `${i + 1}. ${m.snippet}${m.url ? ` — ${WA.markdownLink(m.title || m.url, m.url)}` : ''}`).join('\n');
      }
    }
    if (!answerMd) {
      answerMd = WA.offlineEvidenceAnswer({ question, sources: cleanSources, searchResults, reasonLabel, mode, }).markdown;
    }
    return { answerMd, answerMode: 'excerpt', modelId: '', degradeReason: reasonLabel, storedSources: stored };
  }

  function webSourceFooter(sources) {
    const WA = window.WebAssistant;
    const list = Array.isArray(sources) ? sources : [];
    if (!list.length) return '';
    return `\n\n---\n**来源**\n` + list.map((s, i) => `${i + 1}. ${WA.markdownLink(s.title || s.url, s.url)}`).join('\n');
  }

  async function executeToolTurn(conv, msg, userText, agent) {
    S.toolRunning = true;
    msg.toolPending = true;
    updateComposer();
    const toolKey = (agent.tools && agent.tools[0]) || 'model-doctor';
    let data = null;
    let content = '';
    let summary = '';

    try {
      if (toolKey === 'model-doctor') {
        const isAll = /全部|所有|整个(?:模型)?(?:目录|库)|全库|一键体检|都(?:检查|体检|测)|挨个|逐个|每个模型/.test(userText) && !/这个|当前模型|这一个/.test(userText);
        const isRepoUrl = /huggingface\.co|hf-mirror\.com/i.test(userText);
        if (isRepoUrl) {
          // 用户给 HF 链接想下载，转交模型猎手详情逻辑
          const m = /(?:huggingface\.co|hf-mirror\.com)\/([^/\s]+\/[^/\s?#]+)/i.exec(userText);
          if (m) {
            const repoId = m[1].replace(/\.git$/i, '');
            const res = await runOrchestratedRead('hf-search', { action: 'detail', repoId }, async () => {
              const r = await api.hf.detail(repoId);
              if (!r || r.ok === false) throw new Error((r && r.error) || '读取仓库失败');
              return r;
            });
            if (!res.ok) throw new Error(res.error.message || '读取仓库失败');
            const r = res.result;
            data = { kind: 'hf-repo', repo: r.repo, groups: r.groups, base: r.base };
            for (const g of r.groups || []) hfGroupRegistry.set(`${repoId}::${g.key}`, { repoId, group: g });
            const mains = (r.groups || []).filter((g) => g.role === 'main');
            summary = `仓库 ${repoId} 找到 ${mains.length} 个主模型量化规格，可直接点下方按钮下载（下载前会自动预检文件头架构）。`;
            content = `## Hugging Face 仓库：${repoId}\n\n共 ${mains.length} 个可选 GGUF 量化主模型规格。\n\n` + mains.map((g) => `- **${g.label}**（${fmtBytes(g.totalBytes)}，${g.shardCount > 1 ? `${g.shardCount} 片` : '单文件'}）：${(g.fit && g.fit.label) || ''}`).join('\n');
          } else {
            throw new Error('请提供完整的仓库地址，例如 https://huggingface.co/ggml-org/Qwen4-35B-A3B-GGUF');
          }
        } else if (isAll || (userText.trim().length <= 8 && /体检|扫描|检查/.test(userText))) {
          const res = await runOrchestratedRead('model-doctor', { action: 'scan' }, async () => {
            const scan = await api.scanModelHealth();
            if (!scan || scan.ok === false) throw new Error((scan && scan.message) || '全库体检失败');
            return scan;
          });
          if (!res.ok) throw new Error(res.error.message || '全库体检失败');
          const scan = res.result;
          S.healthMap = {};
          for (const it of scan.items || []) {
            S.healthMap[it.modelId] = it;
            if (it.baseId) S.healthMap[it.baseId] = it;
            S.healthMap[it.fileName] = it;
          }
          S.lastHealthScan = scan;
          if (scan.hardware) S.hardwareInfo = scan.hardware;
          updateBanner();
          if (S.currentView === 'models') renderModelsView();
          data = { kind: 'health-scan', scan };
          summary =
            scan.total === 0
              ? '模型目录里还没有发现可独立运行的主模型文件。可以直接告诉我「帮我推荐 16G 显存能跑的最新模型」，我把模型猎手叫过来帮你下载。'
              : scan.errorCount > 0
                ? `体检了 ${scan.total} 个主模型，发现 ${scan.errorCount} 个无法直接被 llama.cpp 加载（例如 ${(scan.items.find((x) => x.severity === 'error') || {}).modelId || ''}）。原因和解决办法如下，也可以点模型下方的按钮一键去找替代模型。`
                : `体检了 ${scan.total} 个主模型，全部通过文件头与架构兼容性检查${scan.warnCount ? `（${scan.warnCount} 个有显存/参数注意事项）` : ''}。`;
          content = healthScanToMarkdown(scan);
        } else {
          const target = pickTargetModelForDoctor(userText);
          if (target && target.missing) {
            data = { kind: 'tool-error', message: `本地模型目录里没有找到「${target.id}」。本次没有诊断其他无关模型，请核对文件名，或先做一次全库体检查看目录里现有的模型。` };
            summary = `没有找到模型「${target.id}」`;
            content = `**没有找到模型「${target.id}」**\n\n我在本地模型目录里没有找到这个名字对应的模型，为避免误导，没有拿目录里其他模型顶替诊断。\n\n你可以：\n1. 发送「帮我体检整个模型目录」查看现有模型和体检结果；\n2. 核对模型文件名（可只发其中一段，例如 \`Qwen3-8B\` 或完整 \`.gguf\` 文件名）；\n3. 如果这个模型还没下载，切到「模型猎手」搜索并下载。`;
          } else if (!target) {
            // 目录为空：跑全库扫描给出明确引导
            const res = await runOrchestratedRead('model-doctor', { action: 'scan' }, async () => {
              const scan = await api.scanModelHealth();
              if (!scan || scan.ok === false) throw new Error((scan && scan.message) || '全库体检失败');
              return scan;
            });
            if (!res.ok) throw new Error(res.error.message || '全库体检失败');
            const scan = res.result;
            data = { kind: 'health-scan', scan };
            summary = '模型目录里目前没有找到 .gguf 主模型文件。请先确认「设置 → 服务与启动」里的模型目录是否正确，或者让我帮你在线下载一个标准 GGUF 模型。';
            content = healthScanToMarkdown(scan || { dir: '', total: 0, okCount: 0, warnCount: 0, errorCount: 0, items: [] });
          } else {
            // 只有模型状态确实为 failed（或命中了体检异常项）才传 failed；不能仅凭用户句子里带「报错/为什么」就断言某个模型运行失败
            const modelStatus = target.status === 'failed' ? 'failed' : target.status || undefined;
            const diagArgs = { action: 'diagnose', modelId: target.id };
            if (target.filePath) diagArgs.filePath = target.filePath;
            if (modelStatus) diagArgs.modelStatus = modelStatus;
            const res = await runOrchestratedRead('model-doctor', diagArgs, async () => diagnoseOneModel({
              modelId: target.id,
              filePath: target.filePath,
              modelStatus
            }));
            if (!res.ok) throw new Error(res.error.message || '无法读取该模型的诊断信息');
            const rep = res.result;
            if (rep && rep.modelId) {
              S.healthMap[rep.modelId] = rep;
              if (rep.fileName) S.healthMap[rep.fileName] = rep;
            }
            data = { kind: 'diagnosis', report: rep };
            summary =
              rep.severity === 'error'
                ? `已经查出原因了：${rep.verdict}。简单说——${(rep.reasons && rep.reasons[0]) || rep.summary || '该文件不是当前 llama.cpp 可直接加载的模型'} 下面有「一键去下载兼容替代模型」按钮，不需要你自己重新搜。`
                : `体检完成：${rep.verdict}。${rep.summary || ''}`;
            content = diagnosisToMarkdown(rep);
          }
        }
      } else if (toolKey === 'prompt-studio' || (Array.isArray(agent.tools) && agent.tools.includes('prompt-studio'))) {
        // 提示词工坊：离线先问 3 个关键问题澄清想法（不访问网络、不需要模型在线）
        const prepareLocal = () => {
          const d = PromptStudio.detectDomain(userText);
          const qs = PromptStudio.buildQuestions(d, userText);
          const ss = PromptStudio.defaultSelections(qs);
          const label = (PromptStudio.DOMAINS.find((x) => x.key === d) || {}).label || '提示词';
          return { domain: d, domainLabel: label, questions: qs, selections: ss };
        };
        const res = await runOrchestratedRead('prompt-studio', { userText }, async () => prepareLocal());
        if (!res.ok) throw new Error(res.error.message || '提示词工坊预处理失败');
        const ps = res.result || prepareLocal();
        const domain = ps.domain;
        const questions = ps.questions || [];
        const selections = ps.selections || {};
        const domainLabel = ps.domainLabel || '提示词';
        data = {
          kind: 'ps-questions',
          domain,
          userInput: userText,
          questions,
          selections,
          note: ''
        };
        summary = `为了让提示词更准、不跑偏，我先问你 3 个关键问题（领域：${domainLabel}）。已按你的想法预选推荐项，可以直接点「生成专业提示词」，也可以点选调整。`;
        content =
          `### 你的想法\n\n${userText}\n\n` +
          `### 为你预选的 3 个关键设定\n\n` +
          questions.map((q, i) => {
            const picked = q.options.find((o) => o.value === selections[q.key]) || q.options[0];
            return `${i + 1}. **${q.title}** → ${picked.label}`;
          }).join('\n');
      } else if (toolKey === 'browser') {
        // 网页助手：自然语言搜索/读正文/页内检索/总结/追问 + 兼容旧的快照、观察与提交表单审批
        const BCmd = window.BrowserCommand;
        const WA = window.WebAssistant;
        if (!BCmd || !WA) throw new Error('网页助手模块未加载，请重启启动台');
        const parsed = BCmd.parseBrowserCommand(userText);
        const webCtx = lastWebContextFor(conv, msg);
        const plan = WA.planWebTurn(userText, {
          ctx: { hasSources: !!(webCtx && Array.isArray(webCtx.sources) && webCtx.sources.length), hasCurrentPage: false },
          parseCommand: BCmd.parseBrowserCommand
        });

        if (plan.kind === 'observe') {
          const res = await runOrchestratedRead('browser-observe', {}, null);
          if (!res.ok) throw new Error((res.error && res.error.message) || '重新观察失败');
          const r = res.result || {};
          const nodes = Array.isArray(r.nodes) ? r.nodes : [];
          data = {
            kind: 'browser-page',
            mode: 'observe',
            operationId: res.operationId || '',
            requestedUrl: '',
            url: r.finalUrl || r.url || '',
            title: r.title || '',
            nodes,
            nodeCount: Number.isFinite(Number(r.nodeCount)) ? Number(r.nodeCount) : nodes.length,
            totalNodes: Number.isFinite(Number(r.totalNodes)) ? Number(r.totalNodes) : nodes.length,
            truncated: !!r.truncated
          };
          summary = `已重新观察当前页面「${data.title || data.url}」，读取到 ${data.totalNodes} 个可见元素${data.truncated ? `（仅展示前 ${nodes.length} 个）` : ''}。可以继续问我「总结当前页面」「页面里有没有提到 关键词」，或发送「提交表单」。`;
          content = browserPageToMarkdown(data);
        } else if (plan.kind === 'submit') {
          const orchReady = await orchestratorAvailable();
          if (!orchReady) {
            data = { kind: 'tool-error', message: '编排层不可用，浏览器提交已停用：本次没有打开提交页面，也没有点击任何按钮。请检查本机数据目录后重启启动台再试。' };
            summary = '编排层不可用，浏览器提交已停用';
            content = `**编排层不可用**\n\n审批账本不可用，浏览器提交已停用；本次没有打开任何页面，也没有点击提交。\n\n排查建议：\n1. 关闭启动台后检查用户数据目录下的 \`orchestrator-ledger.json\` 是否损坏或被占用；\n2. 如已损坏，可先备份该文件再移除，然后重启启动台重新发起。`;
          } else {
            const submitArgs = (parsed && parsed.kind === 'submit' && parsed.args) || (plan.cmd && plan.cmd.args);
            const planW = await planOrchestratedWrite({ tool: 'browser-submit', args: submitArgs, meta: { source: 'executeToolTurn', agent: 'browser-pilot' } });
            if (planW && planW.ok === true && planW.status === 'awaiting-approval') {
              const pv = planW.preview || {};
              data = {
                kind: 'approval',
                tool: planW.tool || 'browser-submit',
                toolLabel: pv.toolLabel || '浏览器 · 提交表单',
                operationId: planW.operationId,
                approvalId: planW.approvalId,
                risk: planW.risk || 'write',
                danger: !!planW.danger,
                title: planW.title || pv.title || '向网页提交表单',
                preview: pv,
                expiresAt: planW.expiresAt,
                ttlMs: planW.ttlMs,
                phase: 'awaiting',
                decision: '',
                statusNote: '',
                reason: '',
                webResult: null
              };
              summary = '';
              content =
                `## 等待你确认：向网页提交表单\n\n` +
                `- 页面：${submitArgs.url}\n` +
                `- 操作编号：\`${planW.operationId}\`\n` +
                `- 审批编号：\`${planW.approvalId}\`\n\n` +
                `请在上方卡片点击「${pv.approveLabel || '批准并提交'}」或「拒绝」；**批准前不会打开提交页面、不会填写字段、也不会点击提交**。审批有效期约 ${Math.max(1, Math.round((Number(planW.ttlMs) || 600000) / 60000))} 分钟。`;
            } else {
              const why = (planW && planW.error && planW.error.message) || (planW && planW.code) || '审批门禁不可用';
              // fail-closed：写工具没有直连兜底，审批没建成就不提交
              data = { kind: 'tool-error', message: `未能发起提交审批：${why}` };
              summary = data.message;
              content = `**未能发起提交审批**\n\n${why}\n\n写工具必须经过审批门禁，本次没有打开任何提交页面，也没有点击提交。请稍后重新发起。`;
            }
          }
        } else if (plan.kind === 'submit-invalid' || plan.kind === 'help') {
          // 解析失败或纯帮助：不写账本、不出卡；帮助中同时给出自然语言用法与提交表单模板
          data = null;
          summary = '';
          const err = plan.kind === 'submit-invalid' ? plan.error || parsed.error || '' : '';
          content = BCmd.formatSubmitHelp(err);
        } else if (plan.kind === 'open') {
          // 打开网址：保留既有页面快照卡（.bw-card 结构不变），再读取正文并总结/摘录
          const res = await runOrchestratedRead('browser-open', { url: plan.url }, null);
          if (!res.ok) throw new Error((res.error && res.error.message) || '打开网页失败');
          const r = res.result || {};
          const nodes = Array.isArray(r.nodes) ? r.nodes : [];
          data = {
            kind: 'browser-page',
            mode: 'open',
            operationId: res.operationId || '',
            requestedUrl: plan.url,
            url: r.finalUrl || r.url || plan.url,
            title: r.title || '',
            nodes,
            nodeCount: Number.isFinite(Number(r.nodeCount)) ? Number(r.nodeCount) : nodes.length,
            totalNodes: Number.isFinite(Number(r.totalNodes)) ? Number(r.totalNodes) : nodes.length,
            truncated: !!r.truncated
          };
          const snapshotMd = browserPageToMarkdown(data);
          try {
            const readRes = await runOrchestratedRead('browser-read', {}, null);
            if (!readRes.ok) throw new Error((readRes.error && readRes.error.message) || '读取正文失败');
            const art = readRes.result || {};
            const src = articleToWebSource(art, { url: plan.url, title: r.title || '' });
            const summar = await summarizeWebSources({ question: plan.question, sources: [src], mode: 'open', msg });
            data.webAnswer = {
              kind: 'web-answer',
              mode: 'open',
              question: plan.question,
              answerMd: summar.answerMd,
              sources: summar.storedSources,
              answerMode: summar.answerMode,
              modelId: summar.modelId,
              degradeReason: summar.degradeReason
            };
            data.webCtx = { query: plan.question, sources: summar.storedSources, hasPage: true, lastUrl: src.url };
            data.article = {
              title: src.title,
              url: src.url,
              charCount: src.charCount,
              truncated: src.truncated,
              excerpt: WA.clipText(src.text || '', 280).text
            };
            content = `${snapshotMd}\n\n---\n\n${summar.answerMd}`;
            summary = `已打开网页「${data.title || data.url}」：读取到 ${data.totalNodes} 个可见元素，并提取正文 ${src.charCount || 0} 字；${summar.answerMode === 'model' ? `已用本地模型 ${summar.modelId} 总结` : `本地模型未启动，已展示原文摘录（${summar.degradeReason}）`}。可继续追问页面内容。`;
          } catch (readErr) {
            const note = (readErr && readErr.message) || '读取正文失败';
            content = snapshotMd;
            summary = `已打开网页「${data.title || data.url}」，读取到 ${data.totalNodes} 个可见元素。正文提取未完成：${note}（可稍后发送「总结当前页面」重试）。`;
          }
        } else if (plan.kind === 'summarize-url') {
          // 直接给网址总结（可选页内检索关键词）
          const readRes = await runOrchestratedRead('browser-read', { url: plan.url, maxChars: 12000 }, null);
          if (!readRes.ok) throw new Error((readRes.error && readRes.error.message) || '读取网页正文失败');
          const art = readRes.result || {};
          const src = articleToWebSource(art, { url: plan.url, title: art.title || '' });
          let findMatches = null;
          if (plan.findQuery) {
            const fRes = await runOrchestratedRead('browser-find', { query: plan.findQuery, limit: 5 }, null);
            if (fRes.ok) findMatches = (fRes.result && fRes.result.matches) || [];
            else {
              const local = WA.buildFindMatches([src.text, src.snippet].join('\n'), plan.findQuery, { limit: 5, maxSnippet: 220 });
              findMatches = local.matches.map((m) => ({ snippet: m.snippet, matched: m.text }));
            }
          }
          if (plan.findQuery && findMatches && !findMatches.length) {
            const storedOne = WA.truncateSourcesForStorage([src], { maxSources: 1, maxChars: 2500 });
            data = {
              kind: 'web-answer',
              mode: 'find',
              question: plan.question,
              query: plan.findQuery,
              url: src.url,
              title: src.title,
              sources: storedOne,
              findMatches: [],
              answerMode: 'excerpt',
              modelId: '',
              degradeReason: '',
              webCtx: { query: plan.question, sources: storedOne, hasPage: true, lastUrl: src.url }
            };
            content = `### 页内检索：「${plan.findQuery}」\n\n未在「${src.title || src.url}」的正文中找到「${plan.findQuery}」。\n\n网页：${src.url}`;
            summary = `已读取「${src.title || src.url}」（${src.charCount || 0} 字），但正文里没有找到「${plan.findQuery}」。`;
          } else {
            const ask = plan.findQuery ? `网页里有没有提到「${plan.findQuery}」？请只依据网页资料回答并引用来源。` : plan.question;
            const summar = await summarizeWebSources({ question: ask, sources: [src], mode: plan.findQuery ? 'find' : 'url', msg });
            const matchMd = findMatches && findMatches.length ? `\n\n**命中片段**\n` + findMatches.map((m, i) => `${i + 1}. ${m.snippet}`).join('\n') : '';
            content = summar.answerMd + matchMd;
            data = {
              kind: 'web-answer',
              mode: plan.findQuery ? 'find' : 'url',
              question: plan.question,
              query: plan.findQuery || src.url,
              answerMd: summar.answerMd,
              url: src.url,
              title: src.title,
              sources: summar.storedSources,
              findMatches: findMatches || [],
              answerMode: summar.answerMode,
              modelId: summar.modelId,
              degradeReason: summar.degradeReason,
              webCtx: { query: plan.question, sources: summar.storedSources, hasPage: true, lastUrl: src.url }
            };
            summary = `已读取「${src.title || src.url}」（${src.charCount || 0} 字）；${summar.answerMode === 'model' ? `已用本地模型 ${summar.modelId} 总结${plan.findQuery ? '并回答页内检索' : ''}` : `本地模型未启动，已展示原文摘录（${summar.degradeReason}）`}。可继续追问。`;
          }
        } else if (plan.kind === 'summarize-current') {
          let src = null;
          let readErr = '';
          try {
            const readRes = await runOrchestratedRead('browser-read', {}, null);
            if (readRes.ok) {
              const art = readRes.result || {};
              src = articleToWebSource(art, { url: art.finalUrl || art.url || '', title: art.title || '' });
            } else {
              readErr = (readRes.error && readRes.error.message) || '读取当前页面失败';
            }
          } catch (err) {
            readErr = (err && err.message) || String(err);
          }
          if (src) {
            const summar = await summarizeWebSources({ question: plan.question, sources: [src], mode: 'current', msg });
            content = summar.answerMd;
            data = {
              kind: 'web-answer',
              mode: 'current',
              question: plan.question,
              answerMd: summar.answerMd,
              url: src.url,
              title: src.title,
              sources: summar.storedSources,
              answerMode: summar.answerMode,
              modelId: summar.modelId,
              degradeReason: summar.degradeReason,
              webCtx: { query: plan.question, sources: summar.storedSources, hasPage: true, lastUrl: src.url }
            };
            summary = `已总结当前页面「${src.title || src.url}」（${src.charCount || 0} 字）；${summar.answerMode === 'model' ? `已用本地模型 ${summar.modelId} 生成总结` : `本地模型未启动，已展示原文摘录（${summar.degradeReason}）`}。`;
          } else if (webCtx && webCtx.sources && webCtx.sources.length) {
            const summar = await summarizeWebSources({ question: plan.question, sources: webCtx.sources, mode: 'followup', historyNote: webCtx.query, msg });
            content = `> 当前浏览器页面不可用（${readErr || '页面已关闭'}），以下基于上一轮读取的网页内容。\n\n${summar.answerMd}`;
            data = {
              kind: 'web-answer',
              mode: 'current',
              question: plan.question,
              answerMd: summar.answerMd,
              sources: summar.storedSources,
              answerMode: summar.answerMode,
              modelId: summar.modelId,
              degradeReason: summar.degradeReason,
              webCtx: { query: webCtx.query || plan.question, sources: summar.storedSources, hasPage: false, lastUrl: webCtx.lastUrl || '' }
            };
            summary = summar.answerMode === 'model' ? `已基于上一轮网页内容用本地模型总结（当前浏览器页不可用：${readErr}）。` : `当前浏览器页不可用；已列出上一轮网页的原文摘录（未生成 AI 总结）。`;
          } else {
            throw new Error(readErr || '尚未打开任何网页，请先发给我要总结的网址（例如「总结 https://example.com」）');
          }
        } else if (plan.kind === 'find') {
          let findRes = null;
          try {
            findRes = await runOrchestratedRead('browser-find', { query: plan.query, limit: 5 }, null);
          } catch (err) {
            findRes = { ok: false, error: { message: (err && err.message) || String(err) } };
          }
          let matches = [];
          let url = '';
          let title = '';
          let from = 'page';
          if (findRes && findRes.ok) {
            const fr = findRes.result || {};
            matches = Array.isArray(fr.matches) ? fr.matches : [];
            url = fr.url || '';
            title = fr.title || '';
          } else if (webCtx && webCtx.sources && webCtx.sources.length) {
            const lf = WA.findInSources(webCtx.sources, plan.query, { limit: 5, maxSnippet: 200 });
            matches = lf.matches.map((m) => ({ snippet: m.snippet, matched: m.matched, url: m.url, title: m.title }));
            from = 'sources';
          } else {
            throw new Error((findRes && findRes.error && findRes.error.message) || '页内检索失败');
          }
          if (!matches.length) {
            const ctxSources = webCtx && webCtx.sources && webCtx.sources.length
              ? webCtx.sources
              : (url ? [
                  {
                    id: 1,
                    title: title || url,
                    url,
                    snippet: '',
                    text: '',
                    truncated: false
                  }
                ]
              : []);
            content = `### 页内检索：「${plan.query}」\n\n未在${from === 'page' ? '当前页面正文' : '已读网页摘录'}中找到「${plan.query}」。${title ? `\n\n页面：${title}（${url}）` : ''}`;
            summary = `没有找到「${plan.query}」${from === 'page' && title ? `（页面：${title}）` : ''}。`;
            data = {
              kind: 'web-answer',
              mode: 'find',
              question: plan.question,
              query: plan.query,
              url,
              title,
              sources: ctxSources,
              findMatches: [],
              answerMode: 'excerpt',
              modelId: '',
              degradeReason: '',
              webCtx: webCtx || (url ? { query: plan.question, sources: ctxSources, hasPage: true, lastUrl: url } : null)
            };
          } else {
            const matchText = matches.map((m) => m.snippet).join('\n');
            const sourceForFind =
              webCtx && webCtx.sources && webCtx.sources.length
                ? webCtx.sources
                : WA.truncateSourcesForStorage([{ id: 1, title: title || url, url, snippet: '', text: matchText }], { maxSources: 1, maxChars: 2500 });
            content =
              `### 页内检索：「${plan.query}」\n\n在${title ? `「${title}」` : from === 'page' ? '当前页面' : '已读网页'}中找到 ${matches.length} 处相关内容：\n\n` +
              matches
                .map((m, i) => {
                  const link = m.url ? ` — ${WA.markdownLink(m.title || m.url, m.url)}` : url ? ` — ${WA.markdownLink(title || url, url)}` : '';
                  return `${i + 1}. ${m.snippet}${link}`;
                })
                .join('\n') +
              `\n\n> 以上为页面原文命中片段，未做改写；如需进一步归纳，可继续追问。`;
            summary = `在${title ? `「${title}」` : from === 'page' ? '当前页面' : '已读网页'}中找到 ${matches.length} 处「${plan.query}」相关内容。`;
            data = {
              kind: 'web-answer',
              mode: 'find',
              question: plan.question,
              query: plan.query,
              url: from === 'page' ? url : '',
              title: from === 'page' ? title : '',
              sources: sourceForFind,
              findMatches: matches,
              answerMode: 'excerpt',
              modelId: '',
              degradeReason: '',
              webCtx: webCtx || { query: plan.question, sources: sourceForFind, hasPage: true, lastUrl: url }
            };
          }
        } else if (plan.kind === 'search') {
          // 自然语言搜索：web-search → 打开前 3 条读正文 → 本地模型总结（离线则搜索摘要+原文摘录）
          const sres = await runOrchestratedRead('web-search', { query: plan.query, limit: 8 }, null);
          if (!sres.ok) throw new Error((sres.error && sres.error.message) || '联网搜索失败');
          const sr = sres.result || {};
          const results = Array.isArray(sr.results) ? sr.results : [];
          if (!results.length) throw new Error(`没有搜索到「${plan.query}」的结果，请换个关键词，或在「设置 → 下载与网络」检查网络/代理。`);
          const toRead = results.slice(0, 3);
          const sources = [];
          const readFailures = [];
          const seen = new Set();
          for (const rr of toRead) {
            const u = rr && rr.url;
            if (!u || seen.has(u)) continue;
            seen.add(u);
            try {
              const rres = await runOrchestratedRead('browser-read', { url: u, maxChars: 8000 }, null);
              if (!rres.ok) {
                readFailures.push({ title: rr.title || u, url: u, reason: (rres.error && rres.error.message) || '读取失败' });
                continue;
              }
              const src = articleToWebSource(rres.result || {}, rr);
              if (src.text || src.snippet) sources.push(src);
              else readFailures.push({ title: rr.title || u, url: u, reason: '页面没有可读正文' });
            } catch (err) {
              readFailures.push({ title: rr.title || u, url: u, reason: (err && err.message) || String(err) });
            }
          }
          const readSuccess = sources.length;
          if (!sources.length) {
            for (const rr of toRead) {
              if (rr && rr.url && rr.snippet) {
                sources.push({
                  title: rr.title || rr.url,
                  url: rr.url,
                  snippet: rr.snippet,
                  text: rr.snippet,
                  charCount: rr.snippet.length,
                  truncated: false,
                  fromSnippet: true
                });
              }
            }
          }
          if (!sources.length) {
            throw new Error(`找到 ${results.length} 条搜索结果，但前几条网页都无法读取正文。请检查网络/代理后重试，或直接发送「总结 <网址>」。`);
          }
          const summar = await summarizeWebSources({ question: plan.question, sources, mode: 'search', searchResults: results, msg });
          const failNote = readFailures.length
            ? `\n\n> 有 ${readFailures.length} 个结果页面未能读取（${readFailures
                .slice(0, 2)
                .map((f) => `${f.title}：${f.reason}`)
                .join('；')}${readFailures.length > 2 ? ' 等' : ''}），以上回答仅基于成功读取的内容。`
            : '';
          content = summar.answerMd + failNote;
          const stored = summar.storedSources;
          data = {
            kind: 'web-research',
            mode: 'search',
            question: plan.question,
            query: plan.query,
            answerMd: summar.answerMd,
            engine: sr.engine || '',
            searchUrl: sr.searchUrl || '',
            results,
            sources: stored,
            readFailures,
            answerMode: summar.answerMode,
            modelId: summar.modelId,
            degradeReason: summar.degradeReason,
            webCtx: {
              query: plan.question,
              sources: stored,
              hasPage: true,
              lastUrl: (sources[sources.length - 1] && sources[sources.length - 1].url) || ''
            }
          };
          summary = `搜索「${plan.query}」：找到 ${results.length} 条结果，打开并读取 ${readSuccess} 个网页；${summar.answerMode === 'model' ? `已用本地模型 ${summar.modelId} 总结并附来源` : `未生成 AI 总结（${summar.degradeReason}），已展示搜索摘要与原文摘录`}。`;
        } else if (plan.kind === 'followup') {
          if (!webCtx || !webCtx.sources || !webCtx.sources.length) {
            data = null;
            summary = '';
            content = BCmd.formatSubmitHelp('');
          } else {
            const summar = await summarizeWebSources({
              question: plan.question,
              sources: webCtx.sources,
              mode: 'followup',
              historyNote: webCtx.query,
              msg
            });
            content = summar.answerMd;
            const n = summar.storedSources.length;
            data = {
              kind: 'web-answer',
              mode: 'followup',
              question: plan.question,
              answerMd: summar.answerMd,
              sources: summar.storedSources,
              answerMode: summar.answerMode,
              modelId: summar.modelId,
              degradeReason: summar.degradeReason,
              webCtx: {
                query: webCtx.query || plan.question,
                sources: summar.storedSources,
                hasPage: !!webCtx.hasPage,
                lastUrl: webCtx.lastUrl || ''
              }
            };
            summary =
              summar.answerMode === 'model'
                ? `已基于上一轮读到的 ${n} 个网页，用本地模型 ${summar.modelId} 回答追问。`
                : `本地模型未启动或总结失败（${summar.degradeReason}），已列出已读网页中的相关原文片段（未生成 AI 总结）。`;
          }
        } else {
          data = null;
          summary = '';
          content = BCmd.formatSubmitHelp('');
        }
      } else {
        // 模型猎手（HF 检索 / 推荐 / 详情 / 下载）
        const repoMatch = /(?<![\w./])([A-Za-z0-9](?:[A-Za-z0-9_.-]{0,95}[A-Za-z0-9])?)\/([A-Za-z0-9](?:[A-Za-z0-9_.-]{1,95}[A-Za-z0-9])?)(?![\w/])/i.exec(userText);
        const urlMatch = /(?:huggingface\.co|hf-mirror\.com)\/([^/\s]+\/[^/\s?#]+)/i.exec(userText);
        let repoId = urlMatch ? urlMatch[1].replace(/\.git$/i, '') : repoMatch ? `${repoMatch[1]}/${repoMatch[2]}` : '';
        // v4.7.x 审计修复：推荐/仓库详情后直接说「下载第一个 / 就下推荐的」时，从上一轮工具卡解析仓库目标（仍需审批）
        if (!repoId) {
          const WA = window.WebAssistant;
          const follow = WA && typeof WA.resolveHfFollowupTarget === 'function' ? WA.resolveHfFollowupTarget(userText, conv.messages) : null;
          if (follow && follow.repoId) repoId = follow.repoId;
        }
        const wantDetail = urlMatch || (repoId && (/详情|这个仓库|下载|看看|版本|量化/.test(userText) || userText.trim().length < repoId.length + 8));
        // v4.7.0 P0-②：下载意图（如「帮我下载 MockLab/xxx 的 Q4_K_M」）走写工具审批门禁，先出审批卡，批准后才创建下载任务
        const hasDlVerb = /下载|下下来|就下|下这个|下那个|下它|帮我装|装一下|安装|离线包/.test(userText) && !/下载量|下载排行|下载榜|下载次数|下载数|下载进度|下载面板|下载任务|下载按钮|下载链接|下载速度/.test(userText);
        if (hasDlVerb && repoId) {
          const orchReady = await orchestratorAvailable();
          if (!orchReady) {
            // 账本损坏等导致编排层不可用：写工具一律停用——不发任何 HF 请求、不出可点击审批卡、不直连下载
            data = { kind: 'tool-error', message: '编排层不可用，写工具已停用：本次没有发起下载，也没有直连下载。请检查本机数据目录后重启启动台再试。' };
            summary = '编排层不可用，写工具已停用';
            content = `**编排层不可用**\n\n审批账本不可用，写工具（下载模型）已停用；本次没有发起下载，也没有改为直连下载。\n\n排查建议：\n1. 关闭启动台后检查用户数据目录下的 \`orchestrator-ledger.json\` 是否损坏或被占用；\n2. 如已损坏，可先备份该文件再移除，然后重启启动台重新发起。`;
          } else {
          const detRes = await runOrchestratedRead('hf-search', { action: 'detail', repoId }, async () => {
            const r = await api.hf.detail(repoId);
            if (!r || r.ok === false) throw new Error((r && r.error) || `未找到仓库 ${repoId}（请确认仓库名拼写是否正确、仓库是否公开）`);
            return r;
          });
          if (!detRes.ok) throw new Error(detRes.error.message || `未找到仓库 ${repoId}（请确认仓库名拼写是否正确、仓库是否公开）`);
          const repoDetail = detRes.result;
          const group = pickQuantGroupForDownload(repoDetail.groups, userText);
          const groupFiles = group && Array.isArray(group.files) ? group.files.filter((f) => f && typeof f.path === 'string' && /\.gguf$/i.test(f.path)) : [];
          if (!group || !groupFiles.length) {
            // 没有可下载的 GGUF 文件清单：不落写账本，退回仓库详情卡让用户挑规格
            data = { kind: 'hf-repo', repo: repoDetail.repo, groups: repoDetail.groups, base: repoDetail.base };
            for (const g of repoDetail.groups || []) hfGroupRegistry.set(`${repoId}::${g.key}`, { repoId, group: g });
            const mains = (repoDetail.groups || []).filter((g) => g.role === 'main');
            summary = `仓库 ${repoId} 里没有可直接下载的 GGUF 文件清单，请在下方选择具体量化规格。`;
            content = `## 仓库详情：${repoId}\n\n未找到可直接下载的 GGUF 文件，请从下方选择量化规格。`;
          } else {
            const files = groupFiles.slice(0, 16).map((f) => ({ path: f.path, size: Number.isFinite(Number(f.size)) ? Number(f.size) : 0 }));
            const plan = await planOrchestratedWrite({ tool: 'hf-download', args: { repoId, files }, meta: { source: 'executeToolTurn', agent: 'model-scout' } });
            if (plan && plan.ok === true && plan.status === 'awaiting-approval') {
              const pv = plan.preview || {};
              data = {
                kind: 'approval',
                tool: plan.tool || 'hf-download',
                toolLabel: pv.toolLabel || '模型下载',
                operationId: plan.operationId,
                approvalId: plan.approvalId,
                risk: plan.risk || 'write',
                danger: !!plan.danger,
                title: plan.title || pv.title || '开始下载模型文件',
                preview: pv,
                expiresAt: plan.expiresAt,
                ttlMs: plan.ttlMs,
                repoId,
                files,
                phase: 'awaiting',
                decision: '',
                taskId: '',
                statusNote: '',
                reason: ''
              };
              summary = '';
              content =
                `## 等待你确认：下载 ${repoId}\n\n` +
                `- 规格：**${group.label || group.quant || ''}**（${group.shardCount > 1 ? `${group.shardCount} 分片` : '单文件'}，${fmtBytes(group.totalBytes)}）\n` +
                `- 操作编号：\`${plan.operationId}\`\n` +
                `- 审批编号：\`${plan.approvalId}\`\n\n` +
                `请在上方卡片点击「${pv.approveLabel || '批准'}」或「拒绝」；**批准前不会写入磁盘，也不会创建下载任务**。审批有效期约 ${Math.max(1, Math.round((Number(plan.ttlMs) || 600000) / 60000))} 分钟。`;
            } else {
              const why = (plan && plan.error && plan.error.message) || (plan && plan.code) || '审批门禁不可用';
              // fail-closed：写工具没有直连兜底，审批没建成就不下载
              data = { kind: 'tool-error', message: `未能发起下载审批：${why}` };
              summary = data.message;
              content = `**未能发起下载审批**\n\n${why}\n\n写工具必须经过审批门禁，本次没有创建任何下载任务，也没有改为直连下载。请稍后重新发起。`;
            }
          }
          }
        } else if (wantDetail && repoId) {
          const res = await runOrchestratedRead('hf-search', { action: 'detail', repoId }, async () => {
            const r = await api.hf.detail(repoId);
            if (!r || r.ok === false) throw new Error((r && r.error) || `未找到仓库 ${repoId}（请确认仓库名拼写是否正确、仓库是否公开）`);
            return r;
          });
          if (!res.ok) throw new Error(res.error.message || `未找到仓库 ${repoId}（请确认仓库名拼写是否正确、仓库是否公开）`);
          const r = res.result;
          data = { kind: 'hf-repo', repo: r.repo, groups: r.groups, base: r.base };
          for (const g of r.groups || []) hfGroupRegistry.set(`${repoId}::${g.key}`, { repoId, group: g });
          const mains = (r.groups || []).filter((g) => g.role === 'main');
          summary = `仓库 ${repoId} 里有 ${mains.length} 个主模型量化版本${mains.some((g) => g.isRecommended) ? `，推荐你选 ${(mains.find((g) => g.isRecommended) || {}).label}` : ''}。点下面任意一个规格的「立即下载」，我会边下边做文件头预检，完成后自动出现在模型中心。`;
          content =
            `## 仓库详情：${repoId}\n\n下载量 ${fmtNum(r.repo.downloads)} · 点赞 ${fmtNum(r.repo.likes)} · 更新于 ${fmtDateShort(r.repo.lastModified)}\n\n` +
            mains.map((g) => `- **${g.label}**：${fmtBytes(g.totalBytes)}（${g.shardCount > 1 ? `${g.shardCount} 分片` : '单文件'}） — ${(g.fit && g.fit.label) || ''}`).join('\n') +
            `\n\n${r.repo.isStrataRepo ? '> 注意：该仓库包含 Strata PLE 专用分包，请只下普通主模型量化。\n' : ''}`;
        } else {
          const recRes = await runOrchestratedRead('hf-search', { action: 'recommend', intent: userText, limit: 6 }, async () => {
            const r = await api.hf.recommend({ intent: userText, limit: 6 });
            if (!r || r.ok === false) throw new Error((r && r.error) || '搜索 Hugging Face 失败');
            return r;
          });
          if (!recRes.ok) {
            throw new Error(`${recRes.error.message || '搜索 Hugging Face 失败'}。当前网络若无法访问官网，可在「设置 → 下载与网络」把线路设为「国内镜像（自动回退）」或填入 HTTP 代理后重试。`);
          }
          let r = recRes.result;
          let isRecommend = true;
          if (r && r.ok !== false && (!r.items || !r.items.length)) {
            // 推荐召回为空时退化为直接关键词搜索（最新优先）
            const qClean = userText.replace(/推荐|帮我|找一下|找找|下载|最新|模型/g, ' ').replace(/\s+/g, ' ').trim() || userText;
            const srchRes = await runOrchestratedRead('hf-search', { action: 'search', query: qClean, sort: 'lastModified', limit: 12 }, async () => {
              const s = await api.hf.search({ query: qClean, sort: 'lastModified', limit: 12 });
              if (!s || s.ok === false) throw new Error((s && s.error) || '搜索 Hugging Face 失败');
              return s;
            });
            if (srchRes.ok) {
              const s = srchRes.result;
              r = { ...s, intent: userText, items: (s.items || []).map((it) => ({ ...it, reasons: [], topPick: null })) };
              isRecommend = false;
            }
          }
          data = { kind: 'hf-recommend', intent: userText, items: r.items || [], base: r.base || '', recommend: isRecommend };
          summary = (r.items && r.items.length)
            ? `为你找到 ${r.items.length} 个合适的开源 GGUF 模型（数据源：${(r.base || '').includes('hf-mirror') ? '国内镜像 hf-mirror.com' : r.base || 'Hugging Face'}）。每张卡片都可以「一键下载推荐版本」或「挑选其他量化」（卡片/弹窗按钮为你本人手动点击的直接下载；在对话里说「下载 xxx」则先出审批卡）。下载完成后会出现在模型中心，可随时让模型医生体检。`
            : `没搜到匹配「${userText}」的 GGUF 模型仓库。你可以换个关键词（例如直接说「Qwen4 GGUF」或「DeepSeek」），或者把具体的 作者/仓库名 发给我。`;
          content = (r.items && r.items.length ? `## 为你推荐的模型（${r.items.length} 个）\n\n` + hfToMarkdownList(r.items) : `未找到匹配「${userText}」的 GGUF 仓库，换个关键词再试试。`);
        }
      }
    } catch (err) {
      const message = (err && err.message) || String(err);
      data = { kind: 'tool-error', message };
      summary = message;
      if (toolKey === 'browser') {
        const hints = [];
        if (/BROWSER_UNAVAILABLE|Chrome|Edge|浏览器|未找到可用/.test(message)) {
          hints.push('确认本机已安装 Chrome 或 Edge，并且未被安全软件拦截；安装后可重新发送本次请求。');
        }
        if (/SEARCH_FAILED|搜索|验证拦截/.test(message)) {
          hints.push('搜索使用本机无头浏览器访问 Bing 等搜索结果页；若网络受限，请打开「设置 → 下载与网络」填写可用 HTTP 代理后重试。');
        }
        if (/打开网页失败|NAV_FAILED|ERR_|超时/.test(message)) {
          hints.push('确认网址可以在普通浏览器打开；有些站点需要登录、会拦截无头浏览器或加载较慢，可换一个公开网页再试。');
        }
        if (/READ_EMPTY|没有可提取的正文/.test(message)) {
          hints.push('该页面可能需要登录、由 JavaScript 动态加载，或内容在图片/PDF 中；可换一个公开文章页。');
        }
        if (/NO_PAGE|尚未打开/.test(message)) {
          hints.push('先发送要读取的网址（例如「总结 https://example.com」或「打开 https://example.com」），再做页内检索或总结当前页。');
        }
        content =
          `**网页助手未完成**\n\n${message}\n\n` +
          (hints.length
            ? `可尝试：\n${hints.map((h, i) => `${i + 1}. ${h}`).join('\n')}`
            : '请稍后重试，或换一个更具体的关键词/网址。');
      } else {
        content = `**工具执行未完成**\n\n${message}\n\n建议：\n1. 网络超时时，打开「设置 → 下载与网络」，点「保存并测试网络」，必要时填写代理地址；\n2. 镜像返回 429 限流时稍候 30 秒再点下方「重新检测」。`;
      }
    }

    msg.toolPending = false;
    msg.toolData = data;
    msg.toolSummary = summary;
    msg.content = content;
    msg.ts = Date.now();
    if (!conv.title || conv.title === '新对话') {
      const toolTitleTag =
        toolKey === 'model-doctor'
          ? '模型体检'
          : toolKey === 'prompt-studio'
            ? '提示词工坊'
            : toolKey === 'browser'
              ? (data && data.kind === 'approval' ? '网页提交' : '网页浏览')
              : '模型检索';
      conv.title = `${toolTitleTag} · ${core.makeTitle(userText)}`;
    }
    conv.updatedAt = Date.now();
    S.toolRunning = false;
    saveConversations();
    renderConversations();
    if (S.activeId === conv.id) {
      renderMessages();
      scrollMessagesToBottom();
    }
    renderAgentLists();
    renderAgentsView();
    updateComposer();
  }

  // ------------------------------------------------------------------
  // v4.7.0 P0-②：写工具审批卡（.ap-*）
  //   状态谱：待确认 awaiting / 已批准执行中 executing / 已完成 verified / 已拒绝 rejected /
  //           已超时 expired / 执行失败 failed / 结果待核对 ambiguous / 需人工处理 handoff(resume-required)
  //   规则：卡片只是账本状态的投影；批准/拒绝只发 approvalId + decision，执行只发生在主进程 decideApproval 内。
  // ------------------------------------------------------------------

  const approvalDeciding = new Set(); // operationId：正在提交审批（防双击）
  const approvalReconciling = new Set(); // operationId：正在向主进程对账（防并发重复 IPC）
  const approvalReconciled = new Set(); // "opId:aprId"：挂载时已对账过一次（同一张卡不重复触发）
  let approvalTicker = null;

  function apNode(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }

  function apFmtCountdown(ms) {
    const total = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function apStartTicker() {
    if (approvalTicker) return;
    approvalTicker = setInterval(() => {
      const nodes = document.querySelectorAll('[data-ap-expires]');
      for (const n of nodes) {
        const exp = Number(n.dataset.apExpires) || 0;
        if (exp > 0) n.textContent = apFmtCountdown(exp - Date.now());
      }
    }, 1000);
  }

  function findApprovalTarget(operationId, approvalId) {
    for (const conv of S.conversations || []) {
      for (const msg of (conv && conv.messages) || []) {
        const d = msg && msg.toolData;
        if (!d || d.kind !== 'approval') continue;
        if (operationId && d.operationId === operationId) return { conv, msg, data: d };
        if (!operationId && approvalId && d.approvalId === approvalId) return { conv, msg, data: d };
      }
    }
    return null;
  }

  function approvalPhaseFromState(st) {
    if (!st || st.ok !== true) return '';
    const s = st.status;
    if (s === 'awaiting-approval') return st.approvalStatus === 'expired' ? 'expired' : 'awaiting';
    if (s === 'verified') return 'verified';
    if (s === 'rejected') return 'rejected';
    if (s === 'failed') return 'failed';
    if (s === 'ambiguous') return 'ambiguous';
    if (s === 'handoff') {
      if (st.reason === 'approval-timeout') return 'expired';
      if (st.reason === 'resume-required') return 'resume-required';
      return 'handoff';
    }
    if (s === 'planned' || s === 'dispatched' || s === 'observed') return 'executing';
    return '';
  }

  /** 已完成核验的审批卡：把下载请求补登到 dlRequests，保证下载面板的「继续下载」可复用原请求参数 */
  function registerApprovedDownload(data) {
    if (!data || !data.taskId || !data.repoId || !Array.isArray(data.files) || !data.files.length) return;
    if (dlTasks.has(data.taskId) || dlRequests.has(data.taskId)) return;
    dlRequests.set(data.taskId, { repoId: data.repoId, files: data.files, preflight: true, force: false });
  }

  function applyApprovalState(data, st) {
    const phase = approvalPhaseFromState(st);
    if (!phase) return false;
    data.phase = phase;
    if (st.approvalStatus) data.approvalStatus = st.approvalStatus;
    if (st.reason) data.reason = st.reason;
    if (st.decidedAt) data.decidedAt = st.decidedAt;
    if (phase === 'awaiting') {
      if (Number(st.expiresAt) > 0) data.expiresAt = Number(st.expiresAt);
      if (Number(st.ttlMs) > 0) data.ttlMs = Number(st.ttlMs);
    }
    if (st.resultSummary && st.resultSummary.taskId) data.taskId = st.resultSummary.taskId;
    if (st.resultSummary && st.resultSummary.kind === 'browser-submit') data.webResult = st.resultSummary;
    if (st.error && st.error.message) data.statusNote = st.error.message;
    if (phase === 'verified') registerApprovedDownload(data);
    return true;
  }

  async function reconcileApprovalCard(operationId) {
    const opId = String(operationId || '');
    if (!opId || approvalReconciling.has(opId)) return;
    const orch = api && api.orchestrator;
    if (!orch || typeof orch.operationState !== 'function') return;
    approvalReconciling.add(opId);
    try {
      const st = await orch.operationState(opId);
      if (!st || st.ok !== true) return;
      const target = findApprovalTarget(opId, '');
      if (!target) return;
      const data = target.msg.toolData;
      if (!data || data.kind !== 'approval') return;
      const snap = () => JSON.stringify([data.phase, !!data.deciding, data.expiresAt || 0, data.taskId || '', data.statusNote || '', data.reason || '', data.approvalStatus || '', data.webResult ? [data.webResult.matched, data.webResult.matchedBy || '', data.webResult.waitedMs || 0] : '']);
      const before = snap();
      const applied = applyApprovalState(data, st);
      if (applied && snap() !== before) {
        saveConversations();
        if (S.activeId === target.conv.id) renderMessages();
      }
    } catch {
      /* 对账失败保持本地状态，下一次事件/挂载再试 */
    } finally {
      approvalReconciling.delete(opId);
    }
  }

  async function handleApprovalAction(act, btn) {
    if (act !== 'approve' && act !== 'reject') return;
    const opId = btn.dataset.op || '';
    const aprId = btn.dataset.apr || '';
    const target = findApprovalTarget(opId, aprId);
    if (!target) return;
    const { conv, data } = target;
    if (!data || data.kind !== 'approval' || data.phase !== 'awaiting' || data.deciding) return;
    if (approvalDeciding.has(opId)) return;
    const orch = api && api.orchestrator;
    if (!orch || typeof orch.decideApproval !== 'function') {
      toast('编排层不可用，无法提交审批', true);
      return;
    }
    approvalDeciding.add(opId);
    data.deciding = true;
    if (act === 'approve') data.phase = 'executing';
    saveConversations();
    if (S.activeId === conv.id) renderMessages();
    try {
      let resp = null;
      const decision = act === 'approve' ? 'approved' : 'rejected';
      try {
        // 网关白名单只接受 approved / rejected（DOM 按钮 data-ap-act 是 approve / reject）
        resp = await orch.decideApproval({ approvalId: aprId, decision });
      } catch (err) {
        resp = { ok: false, code: 'DECIDE_FAILED', error: { code: 'DECIDE_FAILED', message: (err && err.message) || '审批提交失败' } };
      }
      const respCode = (resp && resp.code) || (resp && resp.error && resp.error.code) || '';
      if (resp && resp.ok === true && !resp.alreadySettled) {
        if (resp.decision === 'rejected') {
          data.phase = 'rejected';
        } else if (resp.decision === 'approved') {
          data.decidedAt = Date.now();
          const ops = resp.operationStatus;
          if (ops === 'verified') {
            data.phase = 'verified';
            if (resp.result && resp.result.taskId) data.taskId = resp.result.taskId;
            if (resp.result && typeof resp.result.matched === 'boolean') {
              data.webResult = {
                matched: resp.result.matched,
                matchedBy: resp.result.matchedBy || '',
                matchedText: resp.result.matchedText || '',
                waitedMs: Number(resp.result.waitedMs) || 0,
                finalUrl: resp.result.finalUrl || '',
                title: resp.result.title || ''
              };
            }
          } else if (ops === 'failed') {
            data.phase = 'failed';
            data.statusNote = (resp.error && resp.error.message) || data.statusNote || '';
          } else if (ops === 'ambiguous') {
            data.phase = 'ambiguous';
          } else if (ops === 'handoff') {
            data.phase = 'handoff';
            data.statusNote = (resp.error && resp.error.message) || '';
          } else {
            data.phase = 'executing';
          }
        }
      } else if (resp && resp.ok === true && resp.alreadySettled) {
        // 已结算（重复点击 / 迟到 / 已超时）：以账本投影为准，不重新执行
        const fb = { ok: true, status: resp.operationStatus, approvalStatus: resp.approvalStatus, reason: resp.expired ? 'approval-timeout' : '' };
        applyApprovalState(data, fb);
        if (resp.expired || (resp.approvalStatus === 'expired' && (resp.operationStatus === 'handoff' || resp.operationStatus === 'awaiting-approval'))) {
          data.phase = 'expired';
        }
      } else if (respCode === 'APPROVAL_STALE_BINDING') {
        data.phase = 'handoff';
        data.reason = 'approval-stale-binding';
        data.statusNote = (resp.error && resp.error.message) || '';
      } else if (resp && resp.status === 'unavailable') {
        data.phase = 'awaiting';
        toast('编排层不可用，未执行任何操作', true);
      } else {
        data.phase = 'awaiting';
        toast((resp && resp.error && resp.error.message) || '审批未生效，请重试', true);
      }
    } finally {
      approvalDeciding.delete(opId);
      data.deciding = false;
      if (data.phase === 'verified') registerApprovedDownload(data);
      saveConversations();
      if (S.activeId === conv.id) renderMessages();
    }
    // 对账兜底：仍处未决 / 执行中时向主进程取权威投影（含超时、崩溃恢复等非本端引起的变化）
    if (data.phase === 'executing' || data.phase === 'awaiting') {
      approvalReconciled.delete(`${opId}:${aprId}`);
      setTimeout(() => reconcileApprovalCard(opId), 20);
    }
  }

  function initApprovalEvents() {
    apStartTicker();
    const orch = api && api.orchestrator;
    if (!orch || typeof orch.onEvent !== 'function') return;
    orch.onEvent((evt) => {
      if (!evt) return;
      // P1-A：任何编排事件都可能改变待处理集合（审批 / 恢复 / 对账 / 交人工），节流刷新侧栏入口与面板
      scheduleRecoveryRefresh();
      if (!evt.operationId) return;
      const t = String(evt.type || '');
      if (t === 'approval.expired' || t === 'approval.decided' || t === 'operation.handoff' || t === 'operation.verified' || t === 'operation.failed' || t === 'operation.reconciled') {
        // 事件只带编号/原因：统一回到账本投影取权威状态
        reconcileApprovalCard(evt.operationId);
      }
    });
  }

  // ------------------------------------------------------------------
  // v4.7.0 P1-A：恢复入口与待处理操作面板（.rv-*）
  //   账本权威：待确认（批准 / 拒绝）、待核对（对账 / 交人工）、已转人工（只读）。
  //   对账只对 ambiguous 生效且只调用工具只读 reconcile；handoff 永不自动执行。
  //   入口在左侧资料架顶部，重启后落在「新对话」也可从账本找回无卡片 pending。
  // ------------------------------------------------------------------

  const recoveryState = {
    items: [],
    counts: { approval: 0, ambiguous: 0, handoff: 0, total: 0 },
    loaded: false,
    loading: false,
    error: '',
    busy: new Set(), // "act:operationId"：面板动作互斥（防双击 / 并发 IPC）
    refreshing: false,
    refreshQueued: false,
    lastFocus: null
  };
  let recoveryRefreshTimer = 0;
  const approvalResolving = new Set(); // operationId：会话内卡片正在对账 / 交人工

  const RECOVERY_REASON_TEXT = {
    'manual-handoff': '已由你转人工处理',
    'approval-timeout': '审批超时未确认，已自动作废且未执行',
    'approval-invalidated': '审批记录失效，已停止执行',
    'resume-required': '已批准但进程在开始执行前中断，已停止自动化',
    VERIFY_FAILED: '结果校验未通过，已停止自动化',
    'approval-stale-binding': '审批绑定失效（参数变化或账本被改写），未执行',
    'reconcile-retry-manual': '对账确认未提交且仍有重试额度，按规则不自动重放，已转人工',
    CRASH_IN_FLIGHT: '进程在等待工具响应期间中断，结果未知',
    timeout: '工具响应超时，结果未知'
  };

  function rvFmtTime(ms) {
    const n = Number(ms) || 0;
    if (!n) return '—';
    const d = new Date(n);
    if (Number.isNaN(d.getTime())) return '—';
    const p = (x) => String(x).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function recoveryReasonText(item) {
    const code = String((item && item.reason) || '');
    if (RECOVERY_REASON_TEXT[code]) return RECOVERY_REASON_TEXT[code];
    if (item && item.error && item.error.message) return item.error.message;
    return code || '已转人工处理';
  }

  function recoveryBusyFor(opId) {
    for (const k of recoveryState.busy) {
      if (k.endsWith(`:${opId}`)) return true;
    }
    return false;
  }

  function isRecoveryModalOpen() {
    return !!(els.recoveryModal && !els.recoveryModal.hidden);
  }

  function scheduleRecoveryRefresh() {
    if (recoveryRefreshTimer) return;
    recoveryRefreshTimer = setTimeout(() => {
      recoveryRefreshTimer = 0;
      recoveryRefresh();
    }, 60);
  }

  function renderRecoveryEntry() {
    const el = els.rvEntry;
    if (!el) return;
    const c = recoveryState.counts || {};
    const total = Number(c.total) || 0;
    const err = recoveryState.error || '';
    if (err) {
      el.hidden = false;
      el.dataset.rvTone = 'error';
      if (els.rvEntryCount) els.rvEntryCount.textContent = '!';
      if (els.rvEntrySub) els.rvEntrySub.textContent = '编排层不可用 · 点击查看';
      el.title = `编排层不可用：${err}`;
      return;
    }
    el.title = '查看账本中待确认 / 待核对 / 已转人工的操作';
    if (!total) {
      el.hidden = true;
      delete el.dataset.rvTone;
      return;
    }
    const actionable = (Number(c.approval) || 0) + (Number(c.ambiguous) || 0) > 0;
    el.hidden = false;
    el.dataset.rvTone = actionable ? 'action' : 'info';
    if (els.rvEntryCount) els.rvEntryCount.textContent = String(total);
    const parts = [];
    if (Number(c.approval) > 0) parts.push(`待确认 ${c.approval}`);
    if (Number(c.ambiguous) > 0) parts.push(`待核对 ${c.ambiguous}`);
    if (Number(c.handoff) > 0) parts.push(`人工处理 ${c.handoff}`);
    if (els.rvEntrySub) els.rvEntrySub.textContent = parts.join(' · ') || '账本中有待处理操作';
  }

  async function recoveryRefresh() {
    if (recoveryState.refreshing) {
      recoveryState.refreshQueued = true;
      return;
    }
    recoveryState.refreshing = true;
    recoveryState.loading = true;
    try {
      const orch = api && api.orchestrator;
      let res = null;
      if (!orch || typeof orch.recoveryList !== 'function') {
        res = { ok: false, error: { message: '编排层不可用' } };
      } else {
        try {
          res = await orch.recoveryList();
        } catch (err) {
          res = { ok: false, error: { message: (err && err.message) || '编排层不可用' } };
        }
      }
      if (res && res.ok === true && Array.isArray(res.items)) {
        recoveryState.items = res.items;
        if (res.counts && typeof res.counts === 'object') {
          recoveryState.counts = res.counts;
        } else {
          const approval = res.items.filter((i) => i && i.kind === 'approval').length;
          const ambiguous = res.items.filter((i) => i && i.kind === 'ambiguous').length;
          const handoff = res.items.filter((i) => i && i.kind === 'handoff').length;
          recoveryState.counts = { approval, ambiguous, handoff, total: res.items.length };
        }
        recoveryState.error = '';
        recoveryState.loaded = true;
      } else {
        recoveryState.error = (res && res.error && res.error.message) || (res && res.code) || '编排层不可用';
        recoveryState.items = [];
        recoveryState.counts = { approval: 0, ambiguous: 0, handoff: 0, total: 0 };
        recoveryState.loaded = true;
      }
    } catch (err) {
      recoveryState.error = (err && err.message) || '编排层不可用';
      recoveryState.items = [];
      recoveryState.counts = { approval: 0, ambiguous: 0, handoff: 0, total: 0 };
      recoveryState.loaded = true;
    } finally {
      recoveryState.refreshing = false;
      recoveryState.loading = false;
      renderRecoveryEntry();
      if (isRecoveryModalOpen()) renderRecoveryPanel();
      if (recoveryState.refreshQueued) {
        recoveryState.refreshQueued = false;
        setTimeout(() => {
          recoveryRefresh();
        }, 0);
      }
    }
  }

  function rvAddRows(box, rows) {
    if (!Array.isArray(rows) || !rows.length) return;
    const dl = apNode('dl', 'rv-rows');
    for (const r of rows.slice(0, 5)) {
      if (!r || !r.label) continue;
      const row = apNode('div', 'rv-row');
      row.append(apNode('dt', '', r.label));
      const dd = apNode('dd', r.path ? 'mono path' : '');
      dd.textContent = String(r.value || '');
      if (r.sub) dd.append(apNode('span', 'rv-sub', r.sub));
      row.append(dd);
      dl.append(row);
    }
    if (dl.childNodes.length) box.append(dl);
  }

  function buildRecoveryItemEl(item) {
    const kind = item.kind || 'handoff';
    const busy = recoveryBusyFor(item.operationId);
    const box = apNode('article', `rv-item rv-kind-${kind}`);
    box.dataset.rvItem = kind;
    box.dataset.rvOp = item.operationId || '';
    box.dataset.rvStatus = item.status || '';

    const head = apNode('div', 'rv-item-head');
    const kick = kind === 'approval' ? '待确认' : kind === 'ambiguous' ? '待核对' : '已转人工';
    head.append(apNode('span', 'rv-kicker', kick));
    const toolLabel = item.toolLabel || (item.preview && item.preview.toolLabel) || item.tool || '操作';
    const riskText = item.risk === 'read' ? '只读操作' : '写入操作';
    head.append(apNode('span', kind === 'handoff' ? 'rv-pill' : 'rv-pill is-warn', `${riskText} · ${toolLabel}`));
    if (kind === 'approval' && Number(item.expiresAt) > 0) {
      const timer = apNode('span', 'rv-timer');
      timer.append(document.createTextNode('剩余 '));
      const b = apNode('b', 'mono', apFmtCountdown(Number(item.expiresAt) - Date.now()));
      b.dataset.apExpires = String(Number(item.expiresAt));
      timer.append(b);
      head.append(timer);
    } else {
      head.append(apNode('span', 'rv-time', rvFmtTime(item.updatedAt || item.createdAt)));
    }
    box.append(head);

    box.append(apNode('div', 'rv-item-title', item.title || `${toolLabel}操作`));
    rvAddRows(box, item.preview && item.preview.rows);

    if (kind === 'approval') {
      box.append(apNode('div', 'rv-item-desc', '等待你确认：批准后才会开始执行；超过有效期未确认会自动作废，不执行任何操作。'));
    } else if (kind === 'ambiguous') {
      box.append(apNode('div', 'rv-item-desc', (item.error && item.error.message) || '请求已发出，但没有收到结果'));
      if (item.reconciliation && Number(item.reconciliation.at)) {
        box.append(apNode('div', 'rv-item-meta', `上次对账：${rvFmtTime(item.reconciliation.at)} · 仍无法确认`));
      }
      box.append(apNode('div', 'rv-item-desc', '为避免重复操作，不会自动重发。点「对账」只读核对本机任务列表与磁盘；仍无法确认时可「交人工」处理。'));
    } else {
      box.append(apNode('div', 'rv-item-desc', `原因：${recoveryReasonText(item)}`));
      if (item.error && item.error.code && item.error.message && item.error.message !== recoveryReasonText(item)) {
        box.append(apNode('div', 'rv-item-meta', `${item.error.code} · ${item.error.message}`));
      }
      box.append(apNode('div', 'rv-item-desc', '已停止自动化，仅供只读查看；该操作永不自动执行。'));
    }

    if (kind === 'approval' || kind === 'ambiguous') {
      const bar = apNode('div', 'rv-actions');
      if (kind === 'approval') {
        const approveLabel = (item.preview && item.preview.approveLabel) || '批准';
        const okBtn = apNode('button', 'b-btn sm primary', busy ? '正在提交…' : approveLabel);
        okBtn.type = 'button';
        okBtn.dataset.rvAct = 'approve';
        okBtn.dataset.rvOp = item.operationId || '';
        okBtn.dataset.rvApr = item.approvalId || '';
        const noBtn = apNode('button', 'b-btn sm', '拒绝');
        noBtn.type = 'button';
        noBtn.dataset.rvAct = 'reject';
        noBtn.dataset.rvOp = item.operationId || '';
        noBtn.dataset.rvApr = item.approvalId || '';
        if (busy || !item.approvalId) {
          okBtn.disabled = true;
          noBtn.disabled = true;
        }
        bar.append(okBtn, noBtn, apNode('span', 'rv-hint', '批准只执行一次，拒绝后不会执行'));
      } else {
        const recBtn = apNode('button', 'b-btn sm primary', busy ? '对账中…' : '对账');
        recBtn.type = 'button';
        recBtn.dataset.rvAct = 'reconcile';
        recBtn.dataset.rvOp = item.operationId || '';
        const handBtn = apNode('button', 'b-btn sm', '交人工');
        handBtn.type = 'button';
        handBtn.dataset.rvAct = 'handoff';
        handBtn.dataset.rvOp = item.operationId || '';
        if (busy) {
          recBtn.disabled = true;
          handBtn.disabled = true;
        }
        bar.append(recBtn, handBtn, apNode('span', 'rv-hint', '对账不会重新执行'));
      }
      box.append(bar);
    }

    const foot = apNode('div', 'rv-foot');
    foot.append(apNode('span', 'mono', item.operationId || ''));
    if (item.tool) foot.append(apNode('span', '', item.tool));
    if (Number(item.attempts) > 0) foot.append(apNode('span', '', `尝试 ${item.attempts} 次`));
    if (kind !== 'approval') foot.append(apNode('span', '', `更新 ${rvFmtTime(item.updatedAt || item.createdAt)}`));
    box.append(foot);
    return box;
  }

  function renderRecoveryPanel() {
    const body = els.recoveryBody;
    if (!body) return;
    body.textContent = '';
    if (els.btnRecoveryRefresh) els.btnRecoveryRefresh.disabled = !!recoveryState.loading;
    const footNote = els.recoveryFootNote;
    if (recoveryState.error) {
      const empty = apNode('div', 'rv-empty is-error');
      empty.append(apNode('b', '', '无法读取编排账本'));
      empty.append(apNode('p', '', recoveryState.error));
      const retry = apNode('button', 'b-btn sm', '重试');
      retry.type = 'button';
      retry.dataset.rvAct = 'retry';
      empty.append(retry);
      body.append(empty);
      if (footNote) footNote.textContent = '编排层不可用时不提供任何执行入口';
      return;
    }
    if (!recoveryState.loaded && recoveryState.loading) {
      body.append(apNode('div', 'rv-empty', '正在读取编排账本…'));
      if (footNote) footNote.textContent = '';
      return;
    }
    const items = recoveryState.items || [];
    if (!items.length) {
      const empty = apNode('div', 'rv-empty');
      empty.append(apNode('b', '', '没有待处理操作'));
      empty.append(apNode('p', '', '账本里没有待确认的审批、待核对的结果或已转人工的操作。'));
      body.append(empty);
      if (footNote) footNote.textContent = '账本是权威记录';
      return;
    }
    const groups = [
      { kind: 'approval', title: '待确认', sub: '写操作在你批准前不会执行；重启后仍可在这里批准或拒绝，无卡片也可见' },
      { kind: 'ambiguous', title: '待核对', sub: '请求已发出但没有收到结果；只做只读对账，绝不自动重发' },
      { kind: 'handoff', title: '已转人工', sub: '以下操作已停止自动化，只读查看，永不自动执行' }
    ];
    for (const g of groups) {
      const list = items.filter((it) => it && it.kind === g.kind);
      if (!list.length) continue;
      const sec = apNode('section', `rv-sec rv-sec-${g.kind}`);
      const head = apNode('div', 'rv-sec-head');
      head.append(apNode('h4', '', g.title));
      head.append(apNode('span', 'rv-sec-count', String(list.length)));
      sec.append(head);
      sec.append(apNode('p', 'rv-sec-sub', g.sub));
      for (const it of list) sec.append(buildRecoveryItemEl(it));
      body.append(sec);
    }
    if (footNote) footNote.textContent = `共 ${items.length} 项待处理 · 账本为权威记录`;
  }

  function openRecoveryModal() {
    if (!els.recoveryModal) return;
    if (!isRecoveryModalOpen()) {
      recoveryState.lastFocus = document.activeElement;
      if (els.diagModal && !els.diagModal.hidden) closeDiagnosisModal();
      if (els.repoModal && !els.repoModal.hidden) closeRepoModal();
    }
    els.recoveryModal.hidden = false;
    document.body.classList.add('has-modal-open');
    renderRecoveryPanel();
    recoveryRefresh();
    const closeBtn = els.btnRecoveryCloseX || els.btnRecoveryClose;
    if (closeBtn) {
      try {
        closeBtn.focus({ preventScroll: true });
      } catch {
        /* 忽略 */
      }
    }
  }

  function closeRecoveryModal() {
    if (!isRecoveryModalOpen()) return;
    els.recoveryModal.hidden = true;
    const otherOpen = (els.diagModal && !els.diagModal.hidden) || (els.repoModal && !els.repoModal.hidden);
    if (!otherOpen) document.body.classList.remove('has-modal-open');
    const restoreTo = recoveryState.lastFocus;
    recoveryState.lastFocus = null;
    if (restoreTo && restoreTo.isConnected && typeof restoreTo.focus === 'function') {
      try {
        restoreTo.focus({ preventScroll: true });
      } catch {
        /* 忽略 */
      }
    }
  }

  async function recoveryRefreshSafe() {
    try {
      await recoveryRefresh();
    } catch {
      /* 刷新失败由面板错误态呈现 */
    }
  }

  async function handleRecoveryAction(act, btn) {
    if (act === 'retry') {
      await recoveryRefreshSafe();
      return;
    }
    const opId = String((btn && btn.dataset.rvOp) || '');
    if (!opId || recoveryBusyFor(opId)) return;
    const item = (recoveryState.items || []).find((it) => it && it.operationId === opId);
    if (!item) return;
    const orch = api && api.orchestrator;
    if (!orch) {
      toast('编排层不可用，未执行任何操作', true);
      return;
    }
    const key = `${act}:${opId}`;
    recoveryState.busy.add(key);
    if (isRecoveryModalOpen()) renderRecoveryPanel();
    try {
      if (act === 'approve' || act === 'reject') {
        if (item.kind !== 'approval' || !item.approvalId) return;
        if (typeof orch.decideApproval !== 'function') {
          toast('编排层不可用，无法提交审批', true);
          return;
        }
        const decision = act === 'approve' ? 'approved' : 'rejected';
        let resp = null;
        try {
          resp = await orch.decideApproval({ approvalId: item.approvalId, decision });
        } catch (err) {
          resp = { ok: false, code: 'DECIDE_FAILED', error: { code: 'DECIDE_FAILED', message: (err && err.message) || '审批提交失败' } };
        }
        if (resp && resp.ok === true && !resp.alreadySettled) {
          if (resp.decision === 'rejected') {
            toast('已拒绝 · 未执行任何操作');
          } else if (resp.operationStatus === 'verified') {
            toast(resp.result && resp.result.taskId ? `已批准并开始下载 · 任务 ${resp.result.taskId}` : '已批准并开始执行');
          } else if (resp.operationStatus === 'failed') {
            toast(`已批准，但执行失败：${(resp.error && resp.error.message) || '未通过核验'}`, true);
          } else if (resp.operationStatus === 'ambiguous') {
            toast('已批准，但结果待核对；请稍后在「待核对」里对账');
          } else if (resp.operationStatus === 'handoff') {
            toast(`已批准但已转人工处理：${(resp.error && resp.error.message) || '请人工确认'}`, true);
          } else {
            toast('已批准 · 状态已更新');
          }
        } else if (resp && resp.ok === true && resp.alreadySettled) {
          toast(resp.expired || resp.approvalStatus === 'expired' ? '该审批已超时作废，未执行任何操作' : '该审批已结算，未重复执行');
        } else {
          toast((resp && resp.error && resp.error.message) || '审批未生效，请重试', true);
        }
      } else if (act === 'reconcile') {
        if (item.kind !== 'ambiguous') return;
        if (typeof orch.reconcileOperation !== 'function') {
          toast('编排层不可用，无法对账', true);
          return;
        }
        let resp = null;
        try {
          resp = await orch.reconcileOperation(opId);
        } catch (err) {
          resp = { ok: false, error: { message: (err && err.message) || '对账失败' } };
        }
        if (resp && resp.ok === true) {
          if (resp.alreadySettled) toast('该操作已转人工，保持只读');
          else if (resp.operationStatus === 'verified') toast('对账完成：已确认结果存在，操作已完成');
          else if (resp.operationStatus === 'failed') toast('对账完成：确认未提交且尝试次数已用尽，已标记失败', true);
          else if (resp.operationStatus === 'handoff') toast('对账：确认未提交但仍有重试额度，已转人工处理');
          else toast('对账完成：仍无法确认结果，保持「待核对」，可继续对账或交人工');
        } else {
          toast((resp && resp.error && resp.error.message) || '对账失败，请重试', true);
        }
      } else if (act === 'handoff') {
        if (item.kind !== 'ambiguous') return;
        if (typeof orch.handoffOperation !== 'function') {
          toast('编排层不可用，无法交人工', true);
          return;
        }
        let resp = null;
        try {
          resp = await orch.handoffOperation(opId);
        } catch (err) {
          resp = { ok: false, error: { message: (err && err.message) || '转人工失败' } };
        }
        if (resp && resp.ok === true) toast(resp.alreadySettled ? '该操作已在人工处理列表' : '已转人工处理 · 该操作不会自动执行');
        else toast((resp && resp.error && resp.error.message) || '转人工失败，请重试', true);
      }
    } finally {
      recoveryState.busy.delete(key);
      try {
        await reconcileApprovalCard(opId);
      } catch {
        /* 会话卡片回填失败不影响面板刷新 */
      }
      await recoveryRefreshSafe();
    }
  }

  function setCardResolveBusy(opId, busy) {
    const btns = document.querySelectorAll('[data-ap-resolve]');
    for (const b of btns) {
      if ((b.dataset.op || '') === opId) b.disabled = !!busy;
    }
  }

  async function handleApprovalResolveAction(resolve, btn) {
    if (resolve !== 'reconcile' && resolve !== 'handoff') return;
    const opId = String((btn && btn.dataset.op) || '');
    if (!opId || approvalResolving.has(opId)) return;
    const orch = api && api.orchestrator;
    if (!orch) {
      toast('编排层不可用，未执行任何操作', true);
      return;
    }
    approvalResolving.add(opId);
    setCardResolveBusy(opId, true);
    try {
      let resp = null;
      try {
        resp = resolve === 'reconcile' ? await orch.reconcileOperation(opId) : await orch.handoffOperation(opId);
      } catch (err) {
        resp = { ok: false, error: { message: (err && err.message) || '操作失败' } };
      }
      if (resp && resp.ok === true) {
        if (resolve === 'reconcile') {
          if (resp.alreadySettled) toast('该操作已转人工，保持只读');
          else if (resp.operationStatus === 'verified') toast('对账完成：已确认结果存在，操作已完成');
          else if (resp.operationStatus === 'failed') toast('对账完成：确认未提交且尝试次数已用尽，已标记失败', true);
          else if (resp.operationStatus === 'handoff') toast('对账：确认未提交但仍有重试额度，已转人工处理');
          else toast('对账完成：仍无法确认结果，保持「待核对」');
        } else {
          toast(resp.alreadySettled ? '该操作已在人工处理列表' : '已转人工处理 · 该操作不会自动执行');
        }
      } else {
        toast((resp && resp.error && resp.error.message) || '操作失败，请重试', true);
      }
    } finally {
      approvalResolving.delete(opId);
      try {
        await reconcileApprovalCard(opId);
      } catch {
        /* 忽略 */
      }
      setCardResolveBusy(opId, false);
      await recoveryRefreshSafe();
    }
  }

  function initRecovery() {
    if (els.rvEntry) els.rvEntry.addEventListener('click', openRecoveryModal);
    if (els.btnRecoveryClose) els.btnRecoveryClose.addEventListener('click', closeRecoveryModal);
    if (els.btnRecoveryCloseX) els.btnRecoveryCloseX.addEventListener('click', closeRecoveryModal);
    if (els.recoveryModalScrim) els.recoveryModalScrim.addEventListener('click', closeRecoveryModal);
    if (els.btnRecoveryRefresh) {
      els.btnRecoveryRefresh.addEventListener('click', () => {
        recoveryRefreshSafe();
      });
    }
    renderRecoveryEntry();
    recoveryRefreshSafe();
  }

  function escapeMdPageText(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function browserPageToMarkdown(data) {
    const BCmd = window.BrowserCommand;
    const nodes = Array.isArray(data.nodes) ? data.nodes : [];
    const lines = [];
    lines.push(`## 网页快照：${escapeMdPageText(data.title || data.url || '')}`, '');
    lines.push(`- 地址：${escapeMdPageText(data.url || data.requestedUrl || '')}`);
    lines.push(`- 可见元素：${Number(data.totalNodes) || nodes.length} 个${data.truncated ? `（仅展示前 ${nodes.length} 个）` : ''}`, '');
    nodes.forEach((n, i) => {
      const role = BCmd ? BCmd.roleLabelOf(n.role) : String(n.role || '元素');
      const name = escapeMdPageText(n.name || '（无名称）');
      const tid = n.testId ? ` \`#${escapeMdPageText(n.testId)}\`` : '';
      const ctx = n.containerText ? ` — ${escapeMdPageText(n.containerText)}` : '';
      lines.push(`${i + 1}. **${role}** · ${name}${tid}${ctx}`);
    });
    if (!nodes.length) lines.push('当前页面上没有发现可读取的可见元素（按钮、链接、输入框、标题等）。');
    lines.push('', '仅读取当前页面可见元素与可见文本，并在本机处理；不读取密码框、Cookie 或本地存储；页面内容不会上传。提交表单需先审批，点击后不会自动重试。');
    return lines.join('\n');
  }

  /** 网页助手快照卡（.bw-*）：全部用 textContent 构建，页面文本绝不拼 innerHTML */
  function buildBrowserPageEl(data) {
    const wrap = document.createElement('div');
    wrap.className = 'bw-card';
    const BCmd = window.BrowserCommand;
    const nodes = Array.isArray(data.nodes) ? data.nodes : [];
    const head = document.createElement('div');
    head.className = 'bw-head';
    head.append(apNode('span', 'bw-tag', data.mode === 'observe' ? '重新观察' : '页面快照'));
    head.append(apNode('span', 'bw-count', `${Number(data.totalNodes) || nodes.length} 个可见元素`));
    wrap.append(head);
    wrap.append(apNode('div', 'bw-url mono', String(data.url || data.requestedUrl || '')));
    if (data.title) wrap.append(apNode('div', 'bw-title', String(data.title)));
    if (!nodes.length) {
      wrap.append(apNode('div', 'bw-empty', '当前页面上没有发现可读取的可见元素（按钮、链接、输入框、标题等）。'));
    } else {
      const list = document.createElement('div');
      list.className = 'bw-nodes';
      for (const n of nodes) {
        const row = document.createElement('div');
        row.className = 'bw-node';
        row.append(apNode('span', 'bw-role', BCmd ? BCmd.roleLabelOf(n && n.role) : String((n && n.role) || '元素')));
        row.append(apNode('b', 'bw-name', String((n && n.name) || '（无名称）')));
        if (n && n.testId) row.append(apNode('span', 'bw-testid mono', `#${n.testId}`));
        if (n && n.containerText) row.append(apNode('span', 'bw-ctx', String(n.containerText)));
        list.append(row);
      }
      wrap.append(list);
      if (data.truncated) wrap.append(apNode('div', 'bw-trunc', `仅显示前 ${nodes.length} 个可见元素（共 ${Number(data.totalNodes) || nodes.length} 个）`));
    }
    wrap.append(apNode('div', 'bw-sec', '仅读取当前页面可见元素与可见文本，并在本机处理；不读取密码框、Cookie 或本地存储；页面内容不会上传。提交表单需先审批，点击后不会自动重试。'));
    return wrap;
  }

  function wrSafeLink(url, text, cls) {
    const raw = String(url || '').trim();
    const a = document.createElement('a');
    a.className = cls || '';
    if (/^https?:\/\//i.test(raw)) {
      a.href = raw;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    }
    a.textContent = String(text || raw || '');
    return a;
  }

  /** 网页研究 / 总结 / 页内检索 / 追问 卡（.wr-*）；全部用 textContent 构建，网页文本绝不拼 innerHTML */
  function buildWebCardEl(data) {
    const WA = window.WebAssistant;
    const wrap = document.createElement('div');
    wrap.className = 'wr-card';
    const mode = String((data && data.mode) || 'search');
    const modeLabels = { search: '联网搜索', url: '网页总结', current: '当前页总结', find: '页内检索', followup: '追问', open: '网页正文' };
    const sources = Array.isArray(data && data.sources) ? data.sources : [];
    const results = Array.isArray(data && data.results) ? data.results : [];
    const matches = Array.isArray(data && data.findMatches) ? data.findMatches : [];
    const answerMode = data && data.answerMode === 'model' ? 'model' : 'excerpt';

    const head = document.createElement('div');
    head.className = 'wr-head';
    head.append(apNode('span', 'wr-tag', modeLabels[mode] || '网页助手'));
    const metaParts = [];
    if (data && data.engine) metaParts.push(`引擎 ${data.engine === 'custom' ? '本地测试检索' : data.engine}`);
    if (results.length) metaParts.push(`${results.length} 条搜索结果`);
    if (sources.length) metaParts.push(`已读 ${sources.length} 个来源`);
    if (mode === 'find') metaParts.push(matches.length ? `命中 ${matches.length} 处` : '未命中');
    head.append(apNode('span', 'wr-meta', metaParts.join(' · ') || '只读 · 本机处理'));
    wrap.append(head);

    if (data && data.question && mode !== 'open') {
      const q = String(data.question).replace(/\s+/g, ' ').trim();
      if (q) wrap.append(apNode('div', 'wr-question', q.length > 200 ? q.slice(0, 200) + '…' : q));
    }

    // 回答正文直接展示在卡片内（模型总结或离线原文摘录）；不把核心答案藏在折叠的「纯文字版」里
    const answerMd = String((data && data.answerMd) || '').trim();
    if (answerMd) {
      const ans = document.createElement('div');
      ans.className = 'wr-answer tc-md-body';
      try {
        ans.innerHTML = core.renderMarkdown(answerMd);
      } catch (e) {
        ans.textContent = answerMd;
      }
      wrap.append(ans);
    }

    if (results.length && mode === 'search') {
      wrap.append(apNode('div', 'wr-section-title', '搜索结果'));
      const list = document.createElement('div');
      list.className = 'wr-list';
      results.slice(0, 5).forEach((r, i) => {
        const item = document.createElement('div');
        item.className = 'wr-item';
        const ih = document.createElement('div');
        ih.className = 'wr-item-head';
        ih.append(apNode('span', 'wr-idx', String(i + 1).padStart(2, '0')));
        ih.append(wrSafeLink(r && r.url, (r && (r.title || r.url)) || '（无标题）', 'wr-title'));
        item.append(ih);
        if (r && r.url) item.append(apNode('div', 'wr-url mono', String(r.url)));
        if (r && r.snippet) item.append(apNode('div', 'wr-snippet', String(r.snippet)));
        list.append(item);
      });
      wrap.append(list);
      if (results.length > 5) wrap.append(apNode('div', 'wr-meta', `仅展示前 5 条搜索结果；已自动打开前 3 条读取正文。`));
    }

    if (mode === 'find' && matches.length) {
      wrap.append(apNode('div', 'wr-section-title', '命中片段'));
      const list = document.createElement('div');
      list.className = 'wr-list';
      matches.slice(0, 5).forEach((m, i) => {
        const item = document.createElement('div');
        item.className = 'wr-item';
        const ih = document.createElement('div');
        ih.className = 'wr-item-head';
        ih.append(apNode('span', 'wr-idx', String(i + 1).padStart(2, '0')));
        const linkUrl = (m && m.url) || (data && data.url) || '';
        const linkTitle = (m && m.title) || (data && data.title) || '';
        if (linkUrl) ih.append(wrSafeLink(linkUrl, linkTitle || linkUrl, 'wr-title'));
        else ih.append(apNode('span', 'wr-title', data && data.title ? String(data.title) : '页面片段'));
        item.append(ih);
        item.append(apNode('div', 'wr-match', String((m && m.snippet) || '')));
        list.append(item);
      });
      wrap.append(list);
    }

    if (sources.length && mode !== 'find') {
      wrap.append(apNode('div', 'wr-section-title', '已读取来源'));
      const list = document.createElement('div');
      list.className = 'wr-list';
      sources.slice(0, 3).forEach((s, i) => {
        const item = document.createElement('div');
        item.className = 'wr-item';
        const ih = document.createElement('div');
        ih.className = 'wr-item-head';
        ih.append(apNode('span', 'wr-idx', `[${s && s.id ? s.id : i + 1}]`));
        ih.append(wrSafeLink(s && s.url, (s && (s.title || s.url)) || '（无标题）', 'wr-title'));
        item.append(ih);
        if (s && s.url) item.append(apNode('div', 'wr-url mono', String(s.url)));
        if (answerMode === 'excerpt' || mode === 'url' || mode === 'followup' || mode === 'open') {
          const pts = WA ? WA.extractivePoints(String((s && (s.text || s.snippet)) || ''), { limit: answerMode === 'model' ? 1 : 2, maxChars: 150 }) : [];
          if (pts.length) item.append(apNode('div', 'wr-snippet', pts.join(' ')));
        }
        list.append(item);
      });
      wrap.append(list);
    }

    if (mode === 'find' && !matches.length) {
      wrap.append(apNode('div', 'wr-snippet', '当前可读正文中没有命中该关键词。可以换一个更短的关键词再试。'));
    }

    if (answerMode === 'model') {
      wrap.append(apNode('div', 'wr-status', `已用本地模型${data && data.modelId ? ` ${data.modelId}` : ''} 总结 · 引用编号对应来源 · 正文仅在本机处理`));
    } else {
      wrap.append(apNode('div', 'wr-status is-degraded', `未生成 AI 总结（${(data && data.degradeReason) || '本地模型未启动'}）· 仅展示搜索摘要与原文摘录，不编造`));
    }
    const failures = Array.isArray(data && data.readFailures) ? data.readFailures : [];
    if (failures.length) {
      wrap.append(apNode('div', 'wr-fails', `有 ${failures.length} 个结果页面未能读取正文：${failures.slice(0, 2).map((f) => (f && f.title) || '页面').join('、')}${failures.length > 2 ? ' 等' : ''}`));
    }
    wrap.append(apNode('div', 'wr-sec', '仅读取公开网页的可见正文并在本机处理；网页正文不整页写入账本，也不会上传云端。提交表单仍需审批，点击后不会自动重试。'));
    return wrap;
  }

  function webApprovalViewOf(data, base) {
    const phase = data.phase || 'awaiting';
    const ttlMs = Number(data.ttlMs) || 0;
    const ttlText = ttlMs >= 60000 ? `${Math.round(ttlMs / 60000)} 分钟` : `${Math.max(1, Math.round(ttlMs / 1000))} 秒`;
    const note = data.statusNote || '';
    const rows = base.rows || [];
    const pageRow = rows.find((r) => r && r.label === '页面') || rows[0] || null;
    const wr = data.webResult && typeof data.webResult === 'object' ? data.webResult : null;
    if (phase === 'awaiting') {
      if (data.deciding) return { ...base, right: { text: '正在提交…' }, actions: 'busy', hint: '正在提交，请稍候' };
      return { ...base, right: { expiresAt: Number(data.expiresAt) || 0 }, actions: 'approve' };
    }
    if (phase === 'executing') {
      return {
        ...base,
        icoCls: 'ico-run',
        icoInner: 'ring',
        kicker: '已批准',
        kCls: 'k-run',
        right: { text: '执行中…' },
        state: { cls: 'is-run', spin: true, b: '已批准 · 正在打开网页并提交…', subs: [{ text: '将先做唯一性预检，再填写并点击一次提交。' }] },
        actions: 'busy',
        hint: '已提交，不可重复操作'
      };
    }
    if (phase === 'verified') {
      const subs = [];
      if (wr) {
        const by = wr.matchedBy === 'url' ? '地址' : '页面文字';
        const hit = wr.matchedText ? `「${String(wr.matchedText).slice(0, 80)}」` : '';
        subs.push({ text: `命中${by}${hit} · 等待 ${Number(wr.waitedMs) || 0} ms` });
        if (wr.finalUrl) subs.push({ text: String(wr.finalUrl), mono: true });
      } else {
        subs.push({ text: '成功标记已在页面出现。' });
      }
      return {
        ...base,
        icoCls: 'ico-ok',
        icoInner: '✓',
        kicker: '已完成',
        kCls: 'k-ok',
        right: { text: '已记录 · verified' },
        state: { cls: 'is-ok', mark: '✓', b: '已提交并确认成功', subs },
        rows: [pageRow].filter(Boolean),
        note: '',
        footLeft: '已核验：成功标记已在页面出现'
      };
    }
    if (phase === 'rejected') {
      return {
        ...base,
        dim: true,
        icoCls: 'ico-no',
        icoInner: '✕',
        kicker: '已拒绝',
        kCls: 'k-no',
        right: { text: '未执行' },
        state: {
          cls: 'is-no',
          mark: '✕',
          b: '已拒绝 · 未执行任何操作',
          subs: [{ text: '未打开提交页面，未填写任何内容，也未点击提交。重复回复或迟到的「批准」不会让它复活。' }]
        },
        rows: [pageRow].filter(Boolean),
        note: ''
      };
    }
    if (phase === 'expired') {
      return {
        ...base,
        dim: true,
        icoCls: 'ico-exp',
        icoInner: '–',
        kicker: '已超时',
        kCls: 'k-exp',
        right: { text: '未执行' },
        state: {
          cls: 'is-exp',
          mark: '–',
          b: '审批已超时失效 · 未执行任何操作',
          subs: [{ text: `超过 ${ttlText}未确认，本次请求自动作废；如需提交，请重新发送「提交表单」指令。` }]
        },
        rows: [pageRow].filter(Boolean),
        note: ''
      };
    }
    if (phase === 'failed') {
      return {
        ...base,
        icoCls: 'ico-bad',
        icoInner: '✕',
        kicker: '执行失败',
        kCls: 'k-bad',
        pillBad: true,
        right: { text: '已记录 · failed' },
        state: {
          cls: 'is-bad',
          mark: '✕',
          b: '执行失败 · 未提交任何内容',
          subs: [{ text: note || '页面预检或打开阶段未通过' }, { text: '点击提交前已停止，未产生任何外部副作用。' }]
        },
        rows: [pageRow].filter(Boolean),
        note: '',
        footLeft: '失败原因来自浏览器预检或页面打开阶段'
      };
    }
    if (phase === 'ambiguous') {
      return {
        ...base,
        icoCls: 'ico-warn',
        icoInner: '?',
        kicker: '结果待核对',
        kCls: 'k-warn',
        right: { text: '不自动重试' },
        state: {
          cls: 'is-warn',
          mark: '?',
          b: '请求已发出，但没有收到结果',
          subs: [{ text: '已点击提交但结果未知（响应超时或进程中断）。为避免重复提交，不会自动重试；请点「对账」核对（需提供对账页），仍无法确认时可「交人工」处理。' }]
        },
        rows: [pageRow].filter(Boolean),
        note: '',
        actions: 'resolve',
        hint: '只读对账 · 不会重新提交',
        footLeft: '状态保留在编排账本，等待对账或交人工'
      };
    }
    let bText = '需要你人工处理';
    let subText = note || '自动化已停止，请人工确认后再决定是否重新发送。';
    const reason = data.reason || '';
    if (phase === 'resume-required' || reason === 'resume-required') {
      bText = '已批准但上次未执行，已停止自动化';
      subText = '为避免重复操作，批准不会跨重启自动执行；如需提交，请重新发送「提交表单」指令。';
    } else if (reason === 'VERIFY_FAILED') {
      bText = '结果校验未通过，已停止自动化';
      subText = (note ? `${note}；` : '') + '已点击提交但未看到成功标记，可能已提交，不会自动重试；请人工确认后再决定是否重新发送。';
    } else if (reason === 'approval-stale-binding') {
      bText = '审批已失效，未执行任何操作';
      subText = note || '审批绑定的参数已变化（或账本被改写），本次审批已作废。请重新发送「提交表单」指令。';
    } else if (reason === 'approval-timeout') {
      return webApprovalViewOf({ ...data, phase: 'expired' }, base);
    }
    return {
      ...base,
      icoCls: 'ico-warn',
      icoInner: '!',
      kicker: '需人工处理',
      kCls: 'k-warn',
      right: { text: '已记录 · handoff' },
      state: { cls: 'is-warn', mark: '!', b: bText, subs: [{ text: subText }] },
      rows: [pageRow].filter(Boolean),
      note: '',
      footLeft: 'handoff 状态永不自动执行'
    };
  }

  function approvalViewOf(data) {
    const phase = data.phase || 'awaiting';
    const pv = data.preview || {};
    const rows = Array.isArray(pv.rows) ? pv.rows : [];
    const findRow = (label) => rows.find((r) => r && r.label === label) || null;
    const fileRow = findRow('文件');
    const sizeRow = findRow('大小');
    const repoRow = findRow('仓库');
    const pathRow = findRow('保存到');
    const ttlMs = Number(data.ttlMs) || 0;
    const ttlText = ttlMs >= 60000 ? `${Math.round(ttlMs / 60000)} 分钟` : `${Math.max(1, Math.round(ttlMs / 1000))} 秒`;
    const note = data.statusNote || '';
    const files = Array.isArray(data.files) ? data.files : [];
    const fileNames =
      files
        .map((f) => String((f && f.path) || '').split('/').pop())
        .filter(Boolean)
        .join('、') || (fileRow && fileRow.value) || '';
    const totalBytes = files.reduce((acc, f) => acc + (Number(f && f.size) || 0), 0);
    const sizeText = totalBytes > 0 ? fmtBytes(totalBytes) : (sizeRow && sizeRow.value) || '';
    const base = {
      dim: false,
      icoCls: 'ico-wait',
      icoInner: 'diamond',
      kicker: '需要你确认',
      kCls: 'k-run',
      pillBad: !!data.danger,
      right: null,
      state: null,
      rows,
      note: pv.note || '',
      actions: null,
      hint: pv.hint || '',
      footLeft: '审批与执行结果会记录在编排账本'
    };
    if (data.tool === 'browser-submit') return webApprovalViewOf(data, base);
    if (phase === 'awaiting') {
      if (data.deciding) {
        return { ...base, right: { text: '正在提交…' }, actions: 'busy', hint: '正在提交，请稍候' };
      }
      return { ...base, right: { expiresAt: Number(data.expiresAt) || 0 }, actions: 'approve' };
    }
    if (phase === 'executing') {
      return {
        ...base,
        icoCls: 'ico-run',
        icoInner: 'ring',
        kicker: '已批准',
        kCls: 'k-run',
        right: { text: '执行中…' },
        state: { cls: 'is-run', spin: true, b: '已批准 · 正在开始下载…', subs: [{ text: '正在创建下载任务，通常只需一两秒' }] },
        actions: 'busy',
        hint: '已提交，不可重复操作'
      };
    }
    if (phase === 'verified') {
      const subs = [];
      const taskLine = [data.taskId ? `任务 ${data.taskId}` : '', fileNames, sizeText].filter(Boolean).join(' · ');
      if (taskLine) subs.push({ text: taskLine, mono: true });
      subs.push({ text: '进度可在右下角下载面板查看，支持暂停与继续。' });
      return {
        ...base,
        icoCls: 'ico-ok',
        icoInner: '✓',
        kicker: '已完成',
        kCls: 'k-ok',
        right: { text: '已记录 · verified' },
        state: { cls: 'is-ok', mark: '✓', b: '已批准并开始下载', subs },
        rows: [repoRow, pathRow].filter(Boolean),
        note: '',
        footLeft: '已核验：下载任务已创建并出现在任务列表'
      };
    }
    if (phase === 'rejected') {
      return {
        ...base,
        dim: true,
        icoCls: 'ico-no',
        icoInner: '✕',
        kicker: '已拒绝',
        kCls: 'k-no',
        right: { text: '未执行' },
        state: {
          cls: 'is-no',
          mark: '✕',
          b: '已拒绝 · 未执行任何操作',
          subs: [{ text: '未写入磁盘，也未创建下载任务。重复回复或迟到的「批准」不会让它复活。' }]
        },
        rows: [repoRow, fileRow].filter(Boolean),
        note: ''
      };
    }
    if (phase === 'expired') {
      return {
        ...base,
        dim: true,
        icoCls: 'ico-exp',
        icoInner: '–',
        kicker: '已超时',
        kCls: 'k-exp',
        right: { text: '未执行' },
        state: {
          cls: 'is-exp',
          mark: '–',
          b: '审批已超时失效 · 未执行任何操作',
          subs: [{ text: `超过 ${ttlText}未确认，本次请求自动作废；如需下载，请重新发起一次。` }]
        },
        rows: [repoRow, fileRow].filter(Boolean),
        note: ''
      };
    }
    if (phase === 'failed') {
      return {
        ...base,
        icoCls: 'ico-bad',
        icoInner: '✕',
        kicker: '执行失败',
        kCls: 'k-bad',
        pillBad: true,
        right: { text: '已记录 · failed' },
        state: {
          cls: 'is-bad',
          mark: '✕',
          b: '执行失败 · 未开始下载',
          subs: [{ text: note || '本机下载服务未能创建下载任务' }, { text: '未产生任何写入。清理磁盘或稍后重新发起。' }]
        },
        rows: [repoRow, pathRow].filter(Boolean),
        note: '',
        footLeft: '失败原因来自本机下载服务'
      };
    }
    if (phase === 'ambiguous') {
      return {
        ...base,
        icoCls: 'ico-warn',
        icoInner: '?',
        kicker: '结果待核对',
        kCls: 'k-warn',
        right: { text: '不自动重试' },
        state: {
          cls: 'is-warn',
          mark: '?',
          b: '请求已发出，但没有收到结果',
          subs: [{ text: '可能是响应超时或进程中断。为避免重复下载，不会自动重试；请点「对账」核对本机任务列表与磁盘，仍无法确认时可「交人工」处理。' }]
        },
        rows: [repoRow, fileRow].filter(Boolean),
        note: '',
        actions: 'resolve',
        hint: '只读对账 · 不会重新执行',
        footLeft: '状态保留在编排账本，等待对账或交人工'
      };
    }
    // handoff / resume-required / 其他未知终态
    let bText = '需要你人工处理';
    let subText = note || '自动化已停止，请人工确认后再决定是否重新发起。';
    const reason = data.reason || '';
    if (phase === 'resume-required' || reason === 'resume-required') {
      bText = '已批准但上次未执行，已停止自动化';
      subText = '为避免重复操作，批准不会跨重启自动执行；如需下载，请重新发起一次。';
    } else if (reason === 'VERIFY_FAILED') {
      bText = '结果校验未通过，已停止自动化';
      subText = '下载任务可能已创建，但未在任务列表或磁盘中找到对应结果，请人工确认后再决定是否重新发起。';
    } else if (reason === 'approval-stale-binding') {
      bText = '审批已失效，未执行任何操作';
      subText = note || '审批绑定的参数已变化（或账本被改写），本次审批已作废。请重新发起。';
    } else if (reason === 'approval-timeout') {
      return approvalViewOf({ ...data, phase: 'expired' });
    }
    return {
      ...base,
      icoCls: 'ico-warn',
      icoInner: '!',
      kicker: '需人工处理',
      kCls: 'k-warn',
      right: { text: '已记录 · handoff' },
      state: { cls: 'is-warn', mark: '!', b: bText, subs: [{ text: subText }] },
      rows: [repoRow, fileRow].filter(Boolean),
      note: '',
      footLeft: 'handoff 状态永不自动执行'
    };
  }

  function buildApprovalCardEl(box, msg, data) {
    const phase = data.phase || 'awaiting';
    const view = approvalViewOf(data);
    box.classList.toggle('is-dim', !!view.dim);
    box.dataset.apPhase = phase;
    box.dataset.op = data.operationId || '';
    box.dataset.apr = data.approvalId || '';
    const pv = data.preview || {};
    const toolLabel = data.toolLabel || pv.toolLabel || '写操作';

    const head = apNode('div', 'ap-head');
    const ico = apNode('span', `ap-ico ${view.icoCls}`);
    if (view.icoInner === 'diamond' || view.icoInner === 'ring') ico.append(apNode('i', view.icoInner));
    else ico.textContent = view.icoInner;
    head.append(ico, apNode('span', `ap-kicker ${view.kCls}`, view.kicker), apNode('span', `ap-pill${view.pillBad ? ' pill-bad' : ''}`, `写入操作 · ${toolLabel}`));
    if (view.right && view.right.expiresAt) {
      const timer = apNode('span', 'ap-timer');
      timer.append(document.createTextNode('剩余'));
      const b = apNode('b', 'mono', apFmtCountdown(view.right.expiresAt - Date.now()));
      b.dataset.apExpires = String(view.right.expiresAt);
      timer.append(b);
      head.append(timer);
    } else if (view.right && view.right.text) {
      head.append(apNode('span', 'ap-right', view.right.text));
    }
    box.append(head);

    box.append(apNode('div', 'ap-title', data.title || pv.title || '写操作需要你的确认'));

    if (view.state) {
      const st = apNode('div', `ap-state ${view.state.cls}`);
      if (view.state.spin) st.append(apNode('span', 'st-spin'));
      else st.append(apNode('span', 'st-mark', view.state.mark || ''));
      const body = apNode('div', 'st-body');
      body.append(apNode('b', '', view.state.b || ''));
      for (const s of view.state.subs || []) {
        if (!s || !s.text) continue;
        body.append(apNode('span', `st-sub${s.mono ? ' mono' : ''}`, s.text));
      }
      st.append(body);
      box.append(st);
    }

    if (view.rows && view.rows.length) {
      const dl = apNode('dl', 'ap-rows');
      for (const r of view.rows) {
        if (!r) continue;
        const row = apNode('div', 'ap-row');
        row.append(apNode('dt', '', r.label || ''));
        const dd = apNode('dd', r.path ? 'mono path' : '');
        if (r.path) {
          dd.textContent = String(r.value || '');
        } else {
          if (r.mono) dd.append(apNode('span', 'mono', r.value));
          else dd.append(document.createTextNode(String(r.value || '')));
          if (r.sub) dd.append(apNode('span', 'ap-sub', r.sub));
        }
        row.append(dd);
        dl.append(row);
      }
      box.append(dl);
    }

    if (view.note) box.append(apNode('div', 'ap-note', view.note));

    if (view.actions === 'resolve') {
      // P1-A：ambiguous 卡片提供「对账 / 交人工」；handoff 卡片没有此分支（只读）
      const bar = apNode('div', 'ap-actions');
      const recBtn = apNode('button', 'ap-btn ap-primary', '对账');
      recBtn.type = 'button';
      recBtn.dataset.apResolve = 'reconcile';
      recBtn.dataset.op = data.operationId || '';
      const handBtn = apNode('button', 'ap-btn ap-ghost', '交人工');
      handBtn.type = 'button';
      handBtn.dataset.apResolve = 'handoff';
      handBtn.dataset.op = data.operationId || '';
      if (approvalResolving.has(data.operationId || '')) {
        recBtn.disabled = true;
        handBtn.disabled = true;
      }
      bar.append(recBtn, handBtn);
      if (view.hint) bar.append(apNode('span', 'ap-hint', view.hint));
      box.append(bar);
    }

    if (view.actions === 'approve' || view.actions === 'busy') {
      const bar = apNode('div', 'ap-actions');
      const okBtn = apNode('button', view.actions === 'busy' ? 'ap-btn is-busy' : 'ap-btn ap-primary', pv.approveLabel || '批准');
      okBtn.type = 'button';
      const noBtn = apNode('button', view.actions === 'busy' ? 'ap-btn is-busy' : 'ap-btn ap-ghost', '拒绝');
      noBtn.type = 'button';
      if (view.actions === 'busy') {
        okBtn.disabled = true;
        noBtn.disabled = true;
      } else {
        okBtn.dataset.apAct = 'approve';
        okBtn.dataset.op = data.operationId || '';
        okBtn.dataset.apr = data.approvalId || '';
        noBtn.dataset.apAct = 'reject';
        noBtn.dataset.op = data.operationId || '';
        noBtn.dataset.apr = data.approvalId || '';
      }
      bar.append(okBtn, noBtn);
      if (view.hint) bar.append(apNode('span', 'ap-hint', view.hint));
      box.append(bar);
    }

    const foot = apNode('div', 'ap-foot');
    foot.append(apNode('span', '', view.footLeft || '审批与执行结果会记录在编排账本'));
    foot.append(apNode('span', 'mono', `${data.operationId || ''}${data.tool ? ' · ' + data.tool : ''}`));
    box.append(foot);

    // 挂载对账：未决 / 执行中的卡在挂载时向主进程取一次权威投影（超时、跨重启、事件丢失都能自愈）
    if ((phase === 'awaiting' && !data.deciding) || phase === 'executing') {
      const opId = data.operationId || '';
      const key = `${opId}:${data.approvalId || ''}`;
      if (opId && !approvalReconciled.has(key)) {
        approvalReconciled.add(key);
        setTimeout(() => reconcileApprovalCard(opId), 30);
      }
    }
  }

  function buildToolResponseEl(msg, conv, idx) {
    const wrap = document.createElement('div');
    wrap.className = 'tool-response';
    const box = document.createElement('div');
    box.className = 'tool-card';
    wrap.append(box);

    if (msg.toolPending) {
      box.classList.add('is-pending');
      box.innerHTML = `<div class="tc-pending"><span class="typing"><i></i><i></i><i></i></span><div><b>正在执行本机工具…</b><p>模型医生读取模型文件头 / 模型猎手连接 Hugging Face / 网页助手联网搜索或读取网页正文（提交表单须先审批）。全程不需要对话模型在线。</p></div></div>`;
      return wrap;
    }

    const data = msg.toolData || {};
    if (data.kind === 'approval') {
      // 审批卡：卡片本身即结果（含状态谱/倒计时/决定按钮），不渲染摘要行与「纯文字版」折叠区
      buildApprovalCardEl(box, msg, data);
      return wrap;
    }
    if (msg.toolSummary) {
      const sum = document.createElement('div');
      sum.className = 'tc-summary';
      sum.textContent = msg.toolSummary;
      box.append(sum);
    }

    if (data.kind === 'ps-questions') {
      box.append(buildPsQuestionsCard(msg, data, idx));
    } else if (data.kind === 'ps-result') {
      box.append(buildPsResultCard(msg, data, idx));
    } else if (data.kind === 'diagnosis' && data.report) {
      box.append(buildDiagnosisCardEl(data.report));
    } else if (data.kind === 'health-scan' && data.scan) {
      const scan = data.scan;
      const list = document.createElement('div');
      list.className = 'scan-list';
      for (const it of (scan.items || []).slice(0, 30)) {
        const row = document.createElement('div');
        row.className = `scan-row is-${it.severity}`;
        const ico = document.createElement('span');
        ico.className = 'scan-ico';
        ico.textContent = it.severity === 'error' ? '✕' : it.severity === 'warning' ? '!' : '✓';
        const body = document.createElement('div');
        body.className = 'scan-body';
        const name = document.createElement('div');
        name.className = 'scan-name';
        name.textContent = it.fileName;
        const verdict = document.createElement('div');
        verdict.className = 'scan-verdict';
        verdict.textContent = `${it.verdict}${it.reasons && it.reasons[0] && it.severity !== 'ok' ? ' — ' + it.reasons[0] : ''}`;
        body.append(name, verdict);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-mini' + (it.severity === 'error' ? ' is-primary' : '');
        btn.dataset.diagAct = 'open-report';
        btn.dataset.targetModel = it.modelId;
        btn.textContent = it.severity === 'error' ? '看根因/换模型' : '完整报告';
        row.append(ico, body, btn);
        list.append(row);
      }
      box.append(list);
      if (!scan.items || !scan.items.length) {
        const btns = document.createElement('div');
        btns.className = 'dc-actions';
        const goOnline = document.createElement('button');
        goOnline.type = 'button';
        goOnline.className = 'btn is-primary';
        goOnline.dataset.hfAct = 'open-online-tab';
        goOnline.textContent = '去在线模型库下载';
        btns.append(goOnline);
        box.append(btns);
      }
    } else if (data.kind === 'hf-recommend') {
      if (data.items && data.items.length) {
        const grid = document.createElement('div');
        grid.className = 'tc-hf-list';
        for (const it of data.items) grid.append(buildHfRepoCard(it, { recommend: !!data.recommend && !!it.topPick }));
        box.append(grid);
      } else {
        const chips = document.createElement('div');
        chips.className = 'dc-actions';
        for (const q of ['Qwen4 GGUF', 'DeepSeek GGUF', 'Qwen3.5 GGUF']) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'btn btn-mini';
          b.dataset.toolAct = 'chat-query';
          b.dataset.query = q;
          b.textContent = `试试搜「${q}」`;
          chips.append(b);
        }
        box.append(chips);
      }
    } else if (data.kind === 'hf-repo') {
      const repoId = data.repo && data.repo.id ? data.repo.id : '';
      const mains = (data.groups || []).filter((g) => g.role === 'main').slice(0, 12);
      const boxList = document.createElement('div');
      boxList.className = 'tc-repo-quants';
      for (const g of mains) {
        const row = document.createElement('div');
        row.className = 'tc-quant-row';
        const left = document.createElement('div');
        left.className = 'tc-quant-info';
        const t = document.createElement('b');
        t.textContent = g.label || g.quant || 'GGUF';
        const s = document.createElement('span');
        s.textContent = `${fmtBytes(g.totalBytes)} · ${g.shardCount > 1 ? `${g.shardCount} 分片` : '单文件'}${g.fit ? ' · ' + g.fit.label : ''}`;
        left.append(t, s);
        const dl = document.createElement('button');
        dl.type = 'button';
        dl.className = 'btn btn-mini' + (g.isRecommended ? ' is-primary' : '');
        dl.dataset.hfAct = 'quick-dl';
        dl.dataset.repo = repoId;
        dl.dataset.gkey = g.key;
        dl.textContent = g.allDownloaded ? '已有文件 · 重新校验' : g.isRecommended ? '一键下载（推荐）' : '立即下载';
        row.append(left, dl);
        boxList.append(row);
      }
      box.append(boxList);
      const footBtns = document.createElement('div');
      footBtns.className = 'dc-actions';
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'btn btn-mini';
      more.dataset.hfAct = 'detail';
      more.dataset.repo = repoId;
      more.textContent = '完整量化与配件选择';
      footBtns.append(more);
      box.append(footBtns);
    } else if (data.kind === 'browser-page') {
      box.append(buildBrowserPageEl(data));
      if (data.webAnswer) box.append(buildWebCardEl(data.webAnswer));
    } else if (data.kind === 'web-research' || data.kind === 'web-answer') {
      box.append(buildWebCardEl(data));
    } else if (data.kind === 'tool-error') {
      const errBox = document.createElement('div');
      errBox.className = 'tc-error-text';
      errBox.textContent = data.message || '执行失败';
      box.append(errBox);
      const btns = document.createElement('div');
      btns.className = 'dc-actions';
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'btn btn-mini is-primary';
      retry.dataset.diagAct = 'retry-tool-msg';
      retry.dataset.msgIdx = String(idx);
      retry.textContent = '重新检测';
      const net = document.createElement('button');
      net.type = 'button';
      net.className = 'btn btn-mini';
      net.dataset.hfAct = 'open-net-settings';
      net.textContent = '网络与代理设置';
      btns.append(retry, net);
      box.append(btns);
    }

    if (data.kind && data.kind !== 'tool-error' && !String(data.kind).startsWith('ps-')) {
      const moreBar = document.createElement('div');
      moreBar.className = 'tc-more-bar';
      const det = document.createElement('details');
      det.className = 'tc-md-details';
      const sum = document.createElement('summary');
      sum.textContent = '查看 / 复制纯文字版结果';
      const md = document.createElement('div');
      md.className = 'msg-content tc-md-body';
      md.innerHTML = core.renderMarkdown(msg.content || '');
      det.append(sum, md);
      moreBar.append(det);
      box.append(moreBar);
    }

    return wrap;
  }

    return { runOrchestratedRead, planOrchestratedWrite, orchestratorAvailable, pickQuantGroupForDownload, lastWebContextFor, articleToWebSource, requestLocalWebSummary, summarizeWebSources, webSourceFooter, executeToolTurn, apNode, apFmtCountdown, apStartTicker, findApprovalTarget, approvalPhaseFromState, registerApprovedDownload, applyApprovalState, reconcileApprovalCard, handleApprovalAction, initApprovalEvents, rvFmtTime, recoveryReasonText, recoveryBusyFor, isRecoveryModalOpen, scheduleRecoveryRefresh, renderRecoveryEntry, recoveryRefresh, rvAddRows, buildRecoveryItemEl, renderRecoveryPanel, openRecoveryModal, closeRecoveryModal, recoveryRefreshSafe, handleRecoveryAction, setCardResolveBusy, handleApprovalResolveAction, initRecovery, escapeMdPageText, browserPageToMarkdown, buildBrowserPageEl, wrSafeLink, buildWebCardEl, webApprovalViewOf, approvalViewOf, buildApprovalCardEl, buildToolResponseEl };
  });
})();
