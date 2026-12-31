'use strict';
/**
 * v4.8.0 P8 模型能力门控多步 Agent 循环 · Electron 端到端验证（真实主进程 + preload + 渲染层）
 *
 * 隔离：临时 userData/modelsDir + 随机端口 + 本文件内置 Mock llama 服务 + Harness 的 Mock HF 服务。
 * 覆盖：
 *   T1 能力门控：unsupported 隐藏入口；supported 显示开关；unknown 仅显示「检测 Agent 能力」，点击重探后转为 supported；结果写入缓存
 *   T2 模型目录写入带 tools 语法模板的 GGUF / 无 tools 模板的 GGUF
 *   T3 只读工具多步循环：开启开关 → 模型返回 tool_calls → 编排账本执行 → 结果回传模型 → 最终答复；轨迹 DOM / 请求体 / 账本 / 会话持久化
 *   T4 写工具审批（拒绝）：审批卡出现 → 拒绝 → 模型收到 USER_REJECTED → 最终答复；未触发下载
 *   T5 写工具审批（批准）：审批卡出现 → 批准 → 写工具核验成功 → 下载文件落盘 → 最终答复；卡片位于工作消息之前
 *   T6 重复调用熔断：模型重复返回同一工具与参数 → 第二次被执行前拦截 → 不重复执行、不再请求模型
 *   T7 停止任务：等待审批时点击停止 → 循环中止、审批卡保留、账本仍为待审批；随后拒绝清理
 *   T8 切换模型中止：等待审批时切换模型 → 循环停止并提示、新模型门控刷新；随后拒绝清理
 *   T9 关闭开关回退普通对话：请求体不带 tools，不产生 loopTrace
 *
 * 用法：node scripts/test-e2e-agent-loop.js [--out=...] [--shots=...]
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const H = require('./e2e-harness-v44.js');
const { sleep, Harness, pickModel, resetComposer, assistantCount, waitChatIdle, sendChat, writeFakeGguf } = H;

const ROOT = path.resolve(__dirname, '..');
const argOut = process.argv.find((a) => a.startsWith('--out='));
const argShots = process.argv.find((a) => a.startsWith('--shots='));
const OUT_FILE = argOut ? path.resolve(argOut.slice('--out='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.8.0', 'arch-p8', 'e2e-agent-loop.json');
const SHOTS = argShots ? path.resolve(argShots.slice('--shots='.length)) : path.resolve(path.dirname(OUT_FILE), 'shots');

const CONV_KEY = 'llamaLauncher.conversations.v2';
const LOOP_KEY = 'llamaLauncher.agentLoop.enabled.v1';
const TOOLS_TEMPLATE = `{%- if tools -%}{%- for tool in tools -%}<tool_call>{"name":"{{ tool.function.name }}","arguments":{{ tool.function.arguments }}}</tool_call>{%- endfor -%}{%- endif -%}{{ messages }}`;
const PROBE_USER = '请调用 list_probe_models 工具。';

function readJson(fp, fallback) {
  try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return fallback; }
}
function readLedger(h) {
  return readJson(path.join(h.userData, 'orchestrator-ledger.json'), null);
}
function opsOf(ledger, tool) {
  const ops = (ledger && ledger.operations) || {};
  return Object.keys(ops).map((k) => ops[k]).filter((o) => o && o.tool === tool);
}

// ---------------- Mock llama.cpp 服务（支持模型列表 / 加载 / 预热 / 能力探测 / 流式工具调用） ----------------
function startAgentMockServer(port, state) {
  const sendJson = (res, code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(obj));
  };
  const cors = (res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  };
  const sseHead = (res) => {
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  };
  const sseSend = (res, obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n');
  const sseFinal = (res, text) => {
    sseHead(res);
    sseSend(res, { choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
    const cut = Math.max(1, Math.floor(text.length / 2));
    sseSend(res, { choices: [{ index: 0, delta: { content: text.slice(0, cut) }, finish_reason: null }] });
    sseSend(res, { choices: [{ index: 0, delta: { content: text.slice(cut) }, finish_reason: null }] });
    sseSend(res, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } });
    res.write('data: [DONE]\n\n');
    res.end();
  };
  const sseToolCall = (res, name, argsObj) => {
    state.callSeq = (state.callSeq || 0) + 1;
    const raw = JSON.stringify(argsObj);
    const cut = Math.min(7, Math.max(1, raw.length - 1));
    sseHead(res);
    sseSend(res, { choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
    sseSend(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `call_${state.callSeq}`, type: 'function', function: { name, arguments: raw.slice(0, cut) } }] }, finish_reason: null }] });
    sseSend(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: raw.slice(cut) } }] }, finish_reason: null }] });
    sseSend(res, { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 30, completion_tokens: 8, total_tokens: 38 } });
    res.write('data: [DONE]\n\n');
    res.end();
  };

  const server = http.createServer((req, res) => {
    cors(res);
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    const u = new URL(req.url, `http://127.0.0.1:${port}`);
    if (req.method === 'GET' && u.pathname === '/health') return sendJson(res, 200, { status: 'ok' });
    if (req.method === 'GET' && u.pathname === '/v1/models') {
      return sendJson(res, 200, { object: 'list', data: state.models.map((id) => ({ id, object: 'model', status: { value: 'loaded' } })) });
    }
    if (req.method === 'GET' && u.pathname === '/props') {
      return sendJson(res, 200, { default_generation_settings: { n_ctx: 16384 }, model_path: 'mock' });
    }
    if (req.method === 'POST' && (u.pathname === '/models/load' || u.pathname === '/models/unload')) {
      return sendJson(res, 200, { success: true });
    }
    if (req.method === 'POST' && u.pathname === '/v1/chat/completions') {
      let raw = '';
      req.on('data', (b) => { raw += b.toString('utf8'); });
      req.on('end', () => {
        let body = null;
        try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
        const isWarmup = String(req.headers['x-launcher-warmup'] || '') === '1' || Number(body.max_tokens) === 1;
        if (isWarmup) {
          state.warmRequests.push({ model: body.model });
          return sendJson(res, 200, { choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
        }
        const toolNames = Array.isArray(body.tools) ? body.tools.map((t) => t && t.function && t.function.name).filter(Boolean) : [];
        const msgs = Array.isArray(body.messages) ? body.messages : [];
        const last = msgs[msgs.length - 1] || {};
        const lastUser = [...msgs].reverse().find((m) => m && m.role === 'user');
        const userText = lastUser ? String(lastUser.content || '') : '';

        const isProbe = body.stream === false && toolNames.includes('list_probe_models');
        if (isProbe) {
          state.probeRequests.push({ model: body.model, stream: body.stream, toolChoice: body.tool_choice, tools: toolNames });
          if (state.probeMode === 'fail') {
            return sendJson(res, 200, { choices: [{ message: { role: 'assistant', content: '我不需要调用任何工具。' }, finish_reason: 'stop' }] });
          }
          return sendJson(res, 200, {
            choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'probe_call_1', type: 'function', function: { name: 'list_probe_models', arguments: '{}' } }] }, finish_reason: 'tool_calls' }]
          });
        }

        state.chatRequests.push({ model: body.model, stream: body.stream, tools: toolNames, tool_choice: body.tool_choice, messages: msgs, system: (msgs[0] && msgs[0].role === 'system' && String(msgs[0].content || '')) || '' });
        if (!Array.isArray(body.tools) || !body.tools.length) {
          return sseFinal(res, '普通回复完成：未启用多步 Agent。');
        }
        const repeatScenario = userText.includes('重复调用');
        if (last.role === 'tool' && !repeatScenario) {
          if (last.name === 'model-doctor') return sseFinal(res, '多步任务完成：已检查本地模型目录，状态正常。');
          if (last.name === 'hf-download') {
            let content = '';
            try { content = String(last.content || ''); } catch { content = ''; }
            let ok = false;
            try { ok = JSON.parse(content).ok === true; } catch { ok = false; }
            if (ok) return sseFinal(res, '多步任务完成：写操作已完成，模型下载任务已创建。');
            return sseFinal(res, `多步任务完成：写操作未执行（${content.slice(0, 120)}）。`);
          }
          return sseFinal(res, '多步任务完成：工具已返回。');
        }
        if (repeatScenario) return sseToolCall(res, 'model-doctor', { action: 'scan' });
        if (userText.includes('查一下模型')) return sseToolCall(res, 'model-doctor', { action: 'scan' });
        if (userText.includes('下载模型')) {
          return sseToolCall(res, 'hf-download', { repoId: 'MockLab/Mini-GGUF', files: [{ path: 'Mini-Q4_K_M.gguf', size: 8192 }] });
        }
        return sseFinal(res, '已收到：' + userText.slice(0, 40));
      });
      return;
    }
    sendJson(res, 404, { error: 'not found' });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

(async () => {
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  const h = new Harness();
  let server = null;
  let hf = null;
  const state = {
    models: ['ToolsModel', 'NoToolModel', 'ProbeModel', 'VisModel', 'TextModel'],
    probeMode: 'fail',
    probeRequests: [],
    warmRequests: [],
    chatRequests: [],
    callSeq: 0
  };

  const capInfo = () => h.cdp.eval(`(() => { try { return window.LT.call('agent-loop.getCapability'); } catch (e) { return { error: String(e && e.message || e) }; } })()`);
  const waitCap = async (modelId, pred, timeout = 12000) => {
    await h.cdp.waitFor(`(() => { try { const g = window.LT.call('agent-loop.getCapability'); return !!(g && g.modelId === ${JSON.stringify(modelId)} && !g.loading && (${pred})(g.capability)); } catch (e) { return false; } })()`, { timeout, interval: 100, label: `能力状态 ${modelId}` });
    return capInfo();
  };
  const gateDom = () => h.cdp.eval(`(() => { const a = document.getElementById('btnAgentLoop'); const b = document.getElementById('btnAgentLoopProbe'); return { loopHidden: !a || a.hidden, probeHidden: !b || b.hidden, active: !!(a && a.classList.contains('is-active')), probeText: b ? b.textContent.trim() : '', enabled: localStorage.getItem(${JSON.stringify(LOOP_KEY)}) }; })()`);
  const lastAssistantMsg = () => h.cdp.eval(`(() => { const rows = Array.from(document.querySelectorAll('#msgStream .msg-assistant')); const row = rows[rows.length - 1]; if (!row) return null; return { idx: Number(row.dataset.idx), text: (row.querySelector('.msg-content')?.textContent || '').trim(), streaming: row.classList.contains('is-streaming'), steps: Array.from(row.querySelectorAll('.loop-step')).map((s) => ({ tool: s.dataset.tool, status: s.dataset.status, text: (s.textContent || '').trim() })), traceCount: row.querySelectorAll('.loop-trace').length }; })()`);
  const storedMsgs = () => h.cdp.eval(`(() => { const arr = JSON.parse(localStorage.getItem(${JSON.stringify(CONV_KEY)}) || '[]'); const conv = arr[0] || null; return conv ? conv.messages : []; })()`);

  try {
    // T2：写入带 tools 语法 / 无 tools 模板的 GGUF（Harness 已有 VisModel/TextModel 无 tools 模板）
    writeFakeGguf(path.join(h.modelsDir, 'ToolsModel.gguf'), { name: 'ToolsModel', arch: 'qwen4', template: TOOLS_TEMPLATE });
    writeFakeGguf(path.join(h.modelsDir, 'NoToolModel.gguf'), { name: 'NoToolModel', arch: 'llama', template: '{{ messages }}' });
    writeFakeGguf(path.join(h.modelsDir, 'ProbeModel.gguf'), { name: 'ProbeModel', arch: 'qwen4', template: TOOLS_TEMPLATE });
    h.hfPort = await H.getFreePort();
    hf = await H.startMockHfServer(h.hfPort, h.hfHits);
    await h.launchSession('p8');
    server = await startAgentMockServer(h.llamaPort, state);
    await h.cdp.eval('window.launcher.start()');
    await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '接管 Mock 服务 running' });
    await sleep(700);
    await h.click('#navChat');
    await sleep(350);

    await h.check('T1 能力门控 + 缓存：unsupported 隐藏 / supported 显示开关 / unknown 可重新检测', async () => {
      // 1) unsupported
      await pickModel(h, 'NoToolModel');
      await waitCap('NoToolModel', `(c) => c && c.toolCalling === 'unsupported'`);
      let dom = await gateDom();
      assert.strictEqual(dom.loopHidden, true, `unsupported 应隐藏开关: ${JSON.stringify(dom)}`);
      assert.strictEqual(dom.probeHidden, true, `unsupported 应隐藏检测按钮: ${JSON.stringify(dom)}`);
      const ipcNoTool = await h.cdp.eval(`window.launcher.modelCapabilities({ modelId: 'NoToolModel' })`);
      assert.strictEqual(ipcNoTool.ok, true);
      assert.strictEqual(ipcNoTool.toolCalling, 'unsupported');
      assert.strictEqual(ipcNoTool.evidence.static.reason, 'no-tools-syntax');

      // 2) supported（动态探测成功）
      state.probeMode = 'ok';
      const probeBefore = state.probeRequests.length;
      await pickModel(h, 'ToolsModel');
      await waitCap('ToolsModel', `(c) => c && c.toolCalling === 'supported'`);
      dom = await gateDom();
      assert.strictEqual(dom.loopHidden, false, `supported 应显示开关: ${JSON.stringify(dom)}`);
      assert.strictEqual(dom.probeHidden, true, `supported 应隐藏检测按钮: ${JSON.stringify(dom)}`);
      assert.strictEqual(state.probeRequests.length, probeBefore + 1, '首次 supported 应发 1 次动态探测');
      const probeReq = state.probeRequests[state.probeRequests.length - 1];
      assert.strictEqual(probeReq.stream, false, '探测应为非流式');
      assert.ok(probeReq.tools.includes('list_probe_models'), JSON.stringify(probeReq));

      // 3) 再次获取应命中持久化缓存（不再探测）
      const ipcCached = await h.cdp.eval(`window.launcher.modelCapabilities({ modelId: 'ToolsModel' })`);
      assert.strictEqual(ipcCached.ok, true);
      assert.strictEqual(ipcCached.toolCalling, 'supported');
      assert.strictEqual(ipcCached.cached, true, '第二次获取应命中缓存');
      assert.strictEqual(state.probeRequests.length, probeBefore + 1, '缓存命中不应重复探测');
      const cache = readJson(path.join(h.userData, 'model-capabilities.json'), null);
      assert.ok(cache && cache.entries && Object.keys(cache.entries).length >= 1, '应写入 model-capabilities.json');

      // 4) unknown（探测返回普通文本）→ 仅显示检测按钮 → 点击重探后 supported
      state.probeMode = 'fail';
      await pickModel(h, 'ProbeModel');
      await waitCap('ProbeModel', `(c) => c && c.toolCalling === 'unknown'`);
      dom = await gateDom();
      assert.strictEqual(dom.loopHidden, true, `unknown 应隐藏开关: ${JSON.stringify(dom)}`);
      assert.strictEqual(dom.probeHidden, false, `unknown 应显示检测按钮: ${JSON.stringify(dom)}`);
      const beforeRefresh = state.probeRequests.length;
      state.probeMode = 'ok';
      await h.click('#btnAgentLoopProbe');
      await waitCap('ProbeModel', `(c) => c && c.toolCalling === 'supported'`, 12000);
      dom = await gateDom();
      assert.strictEqual(dom.loopHidden, false, `重新检测后应显示开关: ${JSON.stringify(dom)}`);
      assert.strictEqual(dom.probeHidden, true, `重新检测后应隐藏检测按钮: ${JSON.stringify(dom)}`);
      assert.ok(state.probeRequests.length > beforeRefresh, '点击检测应发 refresh 探测');
      await h.cdp.shot(path.join(SHOTS, 'p8-01-gate-tools.png'));
      return { noTool: ipcNoTool.evidence.static.reason, toolsProbes: probeBefore + 1, cached: ipcCached.cached, probeModelRecovered: true };
    });

    let readLedgerBefore = 0;
    await h.check('T3 只读工具多步循环：工具调用 → 账本核验 → 结果回传 → 最终答复', async () => {
      const beforeConv = await storedMsgs();
      const beforeOp = opsOf(readLedger(h), 'model-doctor').filter((o) => o.status === 'verified').length;
      await pickModel(h, 'ToolsModel');
      await waitCap('ToolsModel', `(c) => c && c.toolCalling === 'supported'`);
      let dom = await gateDom();
      assert.strictEqual(dom.active, false, '初始开关应关闭');
      await h.click('#btnAgentLoop');
      await sleep(220);
      dom = await gateDom();
      assert.strictEqual(dom.active, true, '点击后开关应激活');
      assert.strictEqual(dom.enabled, '1', '开关状态应写入 localStorage');

      const reqStart = state.chatRequests.length;
      await sendChat(h, '查一下模型');
      await sleep(450);
      const afterMsgs = await storedMsgs();
      assert.strictEqual(afterMsgs.length, beforeConv.length + 2, `应新增 user + assistant 两条消息: ${beforeConv.length} → ${afterMsgs.length}`);
      const aMsg = afterMsgs[afterMsgs.length - 1];
      assert.strictEqual(aMsg.role, 'assistant');
      assert.strictEqual(aMsg.loopRan, true, '助手消息应带 loopRan');
      assert.strictEqual(aMsg.loopReason, 'final', `loopReason 应为 final: ${aMsg.loopReason}`);
      assert.ok(Array.isArray(aMsg.loopTrace) && aMsg.loopTrace.length >= 1, '应记录 loopTrace');
      assert.strictEqual(aMsg.loopTrace[0].tool, 'model-doctor');
      assert.strictEqual(aMsg.loopTrace[0].status, 'verified');
      assert.ok(String(aMsg.content || '').includes('多步任务完成'), `最终答复不正确: ${aMsg.content}`);

      const reqs = state.chatRequests.slice(reqStart);
      assert.strictEqual(reqs.length, 2, `只读任务应请求模型 2 轮（工具调用 + 最终答复），实际 ${reqs.length}`);
      for (const r of reqs) {
        assert.strictEqual(r.stream, true, '多步循环应为流式请求');
        assert.strictEqual(r.tool_choice, 'auto');
        assert.ok(r.tools.length >= 2 && r.tools.includes('model-doctor') && r.tools.includes('hf-download'), `应下发包含模型医生与下载的工具集: ${JSON.stringify(r.tools)}`);
        assert.ok(r.system.includes('[多步 Agent 模式]'), '系统提示应包含多步 Agent 规则');
      }
      const second = reqs[1];
      assert.ok(second.messages.some((m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls[0].function.name === 'model-doctor'), '第二轮应回传 assistant tool_calls');
      const toolMsg = second.messages.find((m) => m.role === 'tool');
      assert.ok(toolMsg && toolMsg.tool_call_id, '第二轮应包含 tool 结果消息与 tool_call_id');
      assert.ok(String(toolMsg.content || '').includes('verified') || String(toolMsg.content || '').includes('"ok":true'), `工具结果应回传核验成功: ${String(toolMsg.content).slice(0, 200)}`);

      const afterOp = opsOf(readLedger(h), 'model-doctor').filter((o) => o.status === 'verified').length;
      assert.strictEqual(afterOp, beforeOp + 1, '编排账本应新增 1 条 model-doctor verified 操作');
      const op = opsOf(readLedger(h), 'model-doctor').filter((o) => o.status === 'verified').slice(-1)[0];
      assert.strictEqual(op.meta && op.meta.source, 'agent-loop', `账本应记录来源 agent-loop: ${JSON.stringify(op.meta)}`);

      const domMsg = await lastAssistantMsg();
      assert.ok(domMsg && domMsg.traceCount >= 1, `应渲染 .loop-trace: ${JSON.stringify(domMsg)}`);
      assert.ok(domMsg.steps.some((s) => s.tool === 'model-doctor' && s.status === 'verified'), `应渲染 model-doctor verified 步骤: ${JSON.stringify(domMsg.steps)}`);
      assert.strictEqual(domMsg.streaming, false, '结束后不应残留流式态');
      await h.cdp.shot(path.join(SHOTS, 'p8-02-read-loop.png'));
      readLedgerBefore = afterOp;
      return { requests: reqs.length, trace: aMsg.loopTrace.map((s) => `${s.tool}:${s.status}`), opId: op.id || op.operationId || '' };
    });

    let rejectOpId = '';
    await h.check('T4 写工具审批拒绝：审批卡出现 → 拒绝 → 回传 USER_REJECTED → 不触发下载', async () => {
      const beforeCount = await assistantCount(h);
      const reqStart = state.chatRequests.length;
      const resolveHitsBefore = h.hfHits.filter((u) => u.includes('/resolve/')).length;
      await resetComposer(h);
      await h.setInput('#input', '帮我下载模型');
      await h.click('#btnSend');
      await h.cdp.waitFor(`(() => { const b = document.querySelector('#msgStream [data-ap-act="reject"]'); return !!(b && !b.disabled); })()`, { timeout: 15000, interval: 100, label: '写工具审批卡出现（拒绝按钮可点）' });
      await sleep(250);
      const cardInfo = await h.cdp.eval(`(() => { const card = document.querySelector('#msgStream [data-ap-phase]'); return { phase: card?.dataset.apPhase || '', op: card?.dataset.op || '', apr: card?.dataset.apr || '', text: (card?.textContent || '').slice(0, 220) }; })()`);
      assert.strictEqual(cardInfo.phase, 'awaiting', `审批卡应为待确认: ${JSON.stringify(cardInfo)}`);
      assert.ok(cardInfo.text.includes('写入操作'), `审批卡应标明写入操作: ${cardInfo.text}`);
      rejectOpId = cardInfo.op;
      await h.cdp.shot(path.join(SHOTS, 'p8-03-approval-awaiting.png'));
      await h.click('#msgStream [data-ap-act="reject"]');
      await waitChatIdle(h, beforeCount, 20000);
      await h.cdp.waitFor(`(() => { const c = document.querySelector(${JSON.stringify(`#msgStream [data-op="${cardInfo.op}"]`)}); return !!(c && c.dataset.apPhase === 'rejected' && !c.querySelector('[data-ap-act]')); })()`, { timeout: 10000, interval: 120, label: '审批卡进入 rejected 终态' });
      await sleep(350);
      const msgs = await storedMsgs();
      const aMsg = msgs[msgs.length - 1];
      assert.strictEqual(aMsg.loopReason, 'final');
      assert.ok(aMsg.loopTrace.some((s) => s.tool === 'hf-download' && s.status === 'rejected'), `轨迹应记录 rejected: ${JSON.stringify(aMsg.loopTrace)}`);
      assert.ok(String(aMsg.content || '').includes('写操作未执行'), `最终答复应说明未执行: ${aMsg.content}`);
      const reqs = state.chatRequests.slice(reqStart);
      assert.strictEqual(reqs.length, 2, `拒绝后仍应把结果回传模型得到最终答复（2 轮），实际 ${reqs.length}`);
      const toolMsg = reqs[1].messages.find((m) => m.role === 'tool' && m.name === 'hf-download');
      assert.ok(toolMsg && String(toolMsg.content).includes('USER_REJECTED'), `工具结果应包含 USER_REJECTED: ${JSON.stringify(toolMsg && toolMsg.content)}`);
      const ops = opsOf(readLedger(h), 'hf-download');
      const op = ops.find((o) => o.id === cardInfo.op || o.operationId === cardInfo.op);
      assert.ok(op && op.status === 'rejected', `账本应记录 rejected: ${JSON.stringify(op && op.status)}`);
      const resolveHitsAfter = h.hfHits.filter((u) => u.includes('/resolve/')).length;
      assert.strictEqual(resolveHitsAfter, resolveHitsBefore, '拒绝后不应发起任何文件下载');
      const domSteps = (await lastAssistantMsg()).steps.map((s) => `${s.tool}:${s.status}`);
      assert.ok(domSteps.includes('hf-download:rejected'), `DOM 轨迹应有 rejected: ${JSON.stringify(domSteps)}`);
      return { op: cardInfo.op, approvalId: cardInfo.apr, requests: reqs.length };
    });

    await h.check('T5 写工具审批批准：核验成功 → 文件落盘 → 卡片移到工作消息前 → 最终答复', async () => {
      const beforeCount = await assistantCount(h);
      const reqStart = state.chatRequests.length;
      const targetPath = path.join(h.modelsDir, 'Mini-Q4_K_M.gguf');
      try { if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath); } catch {}
      await resetComposer(h);
      await h.setInput('#input', '帮我下载模型');
      await h.click('#btnSend');
      await h.cdp.waitFor(`(() => { const b = document.querySelector('#msgStream [data-ap-act="approve"]'); return !!(b && !b.disabled); })()`, { timeout: 15000, interval: 100, label: '写工具审批卡出现（批准按钮可点）' });
      const op = await h.cdp.eval(`(document.querySelector('#msgStream [data-ap-phase="awaiting"]')?.dataset.op || '')`);
      assert.ok(op, '应取到审批操作 ID');
      await sleep(150);
      await h.click('#msgStream [data-ap-act="approve"]');
      await waitChatIdle(h, beforeCount, 25000);
      await h.cdp.waitFor(`(() => { const c = document.querySelector(${JSON.stringify(`#msgStream [data-op="${op}"]`)}); return !!(c && c.dataset.apPhase === 'verified'); })()`, { timeout: 15000, interval: 120, label: '审批卡进入 verified 终态' });
      await sleep(500);
      const msgs = await storedMsgs();
      const aMsg = msgs[msgs.length - 1];
      assert.strictEqual(aMsg.loopReason, 'final');
      assert.ok(aMsg.loopTrace.some((s) => s.tool === 'hf-download' && s.status === 'verified'), `轨迹应记录 verified: ${JSON.stringify(aMsg.loopTrace)}`);
      assert.ok(String(aMsg.content || '').includes('写操作已完成'), `最终答复应说明完成: ${aMsg.content}`);
      const reqs = state.chatRequests.slice(reqStart);
      assert.strictEqual(reqs.length, 2, `批准后应执行并回传模型得到最终答复，实际 ${reqs.length}`);
      const toolMsg = reqs[1].messages.find((m) => m.role === 'tool' && m.name === 'hf-download');
      assert.ok(toolMsg && String(toolMsg.content).includes('"ok":true') && String(toolMsg.content).includes('verified'), `工具结果应回传 verified/ok:true: ${String(toolMsg && toolMsg.content).slice(0, 220)}`);
      const opRec = opsOf(readLedger(h), 'hf-download').find((o) => o.id === op || o.operationId === op);
      assert.ok(opRec && opRec.status === 'verified', `账本应记录 verified: ${JSON.stringify(opRec && opRec.status)}`);
      const opState = await h.cdp.eval(`window.launcher.orchestrator.operationState(${JSON.stringify(op)})`);
      assert.ok(opState && opState.ok === true && opState.resultSummary && opState.resultSummary.taskId, `账本投影应有下载 taskId: ${JSON.stringify(opState && opState.resultSummary)}`);
      assert.ok(opRec.result && opRec.result.taskId === opState.resultSummary.taskId, `账本原始结果应含同一 taskId: ${JSON.stringify(opRec.result)}`);
      // 文件落盘（最多等 10s）
      let landed = false;
      for (let i = 0; i < 50; i++) { if (fs.existsSync(targetPath) && fs.statSync(targetPath).size === 8192) { landed = true; break; } await sleep(200); }
      assert.ok(landed, `批准后 Mock GGUF 应落盘: ${targetPath}`);
      assert.ok(h.hfHits.some((u) => u.includes('/resolve/main/Mini-Q4_K_M.gguf')), '应访问 Mock HF 的 resolve 下载地址');
      // 卡片在工作消息之前
      const order = await h.cdp.eval(`(() => { const rows = Array.from(document.querySelectorAll('#msgStream [data-idx]')); const ci = rows.findIndex((r) => r.querySelector('[data-ap-phase="verified"]')); const lastAssist = Array.from(document.querySelectorAll('#msgStream .msg-assistant')).pop(); const mi = lastAssist ? Number(lastAssist.dataset.idx) : -1; const cardIdx = ci >= 0 ? Number(rows[ci].dataset.idx) : -1; return { cardIdx, mi, cardPhase: rows[ci]?.querySelector('[data-ap-phase]')?.dataset.apPhase || '' }; })()`);
      assert.ok(order.cardIdx >= 0 && order.mi > order.cardIdx, `审批卡应在最终工作消息之前: ${JSON.stringify(order)}`);
      await h.cdp.shot(path.join(SHOTS, 'p8-04-write-approved.png'));
      return { op, taskId: opState.resultSummary.taskId, fileBytes: fs.statSync(targetPath).size, order };
    });

    await h.check('T6 重复调用熔断：第二次被执行前拦截，不重复执行、不再请求模型', async () => {
      const beforeOps = opsOf(readLedger(h), 'model-doctor').filter((o) => o.status === 'verified').length;
      const reqStart = state.chatRequests.length;
      await sendChat(h, '请重复调用同一个工具', { wait: false });
      await h.cdp.waitFor(`(() => { const m = JSON.parse(localStorage.getItem(${JSON.stringify(CONV_KEY)}) || '[]')[0]?.messages || []; const a = m[m.length - 1]; return a && a.role === 'assistant' && a.loopReason === 'duplicate-call'; })()`, { timeout: 15000, interval: 120, label: '重复调用熔断生效（loopReason=duplicate-call）' });
      await sleep(400);
      const msgs = await storedMsgs();
      const aMsg = msgs[msgs.length - 1];
      assert.strictEqual(aMsg.loopReason, 'duplicate-call');
      assert.ok(String(aMsg.content || '').includes('重复调用同一工具与参数'), `熔断文案不正确: ${aMsg.content}`);
      const statuses = aMsg.loopTrace.map((s) => `${s.tool}:${s.status}`);
      assert.ok(statuses.includes('model-doctor:verified'), `第一次调用应正常执行: ${JSON.stringify(statuses)}`);
      assert.ok(statuses.includes('model-doctor:blocked'), `第二次调用应为 blocked: ${JSON.stringify(statuses)}`);
      const blocked = aMsg.loopTrace.find((s) => s.status === 'blocked');
      assert.ok(String(blocked.summary || '').includes('熔断'), `blocked 摘要应说明熔断: ${JSON.stringify(blocked)}`);
      const reqs = state.chatRequests.slice(reqStart);
      assert.strictEqual(reqs.length, 2, `熔断后不应继续请求模型，应为 2 次请求，实际 ${reqs.length}`);
      const afterOps = opsOf(readLedger(h), 'model-doctor').filter((o) => o.status === 'verified').length;
      assert.strictEqual(afterOps, beforeOps + 1, `重复调用不应重复执行：账本 verified 应只 +1（${beforeOps} → ${afterOps}）`);
      await h.cdp.shot(path.join(SHOTS, 'p8-05-duplicate-fused.png'));
      return { requests: reqs.length, statuses, opsDelta: afterOps - beforeOps };
    });

    await h.check('T7 停止任务：等待审批时点击停止 → 循环中止、审批卡保留、账本仍待审批；随后拒绝清理', async () => {
      const beforeCount = await assistantCount(h);
      await resetComposer(h);
      await h.setInput('#input', '帮我下载模型');
      await h.click('#btnSend');
      await h.cdp.waitFor(`(() => { const b = document.querySelector('#msgStream [data-ap-act="reject"]'); return !!(b && !b.disabled); })()`, { timeout: 15000, interval: 100, label: '审批卡出现（准备停止）' });
      const op = await h.cdp.eval(`(document.querySelector('#msgStream [data-ap-phase="awaiting"]')?.dataset.op || '')`);
      assert.ok(op);
      await h.click('#btnSend');
      await h.cdp.waitFor(`(() => { const m = JSON.parse(localStorage.getItem(${JSON.stringify(CONV_KEY)}) || '[]')[0]?.messages || []; const a = [...m].reverse().find((x) => x && x.role === 'assistant' && x.loopRan); return !!(a && a.loopReason === 'stopped'); })()`, { timeout: 10000, interval: 100, label: '停止后 loopReason=stopped' });
      await h.cdp.waitFor(`!document.querySelector('.msg-assistant.is-streaming') && !document.getElementById('btnSend').classList.contains('is-stop')`, { timeout: 8000, interval: 100, label: '停止后退出流式态' });
      await sleep(300);
      const msgs = await storedMsgs();
      const aMsg = [...msgs].reverse().find((m) => m && m.role === 'assistant' && m.loopRan);
      assert.ok(aMsg, '应找到本轮多步任务工作消息');
      assert.strictEqual(aMsg.stopped, true, '消息应标记 stopped');
      assert.strictEqual(aMsg.loopReason, 'stopped');
      assert.ok(String(aMsg.content || '').includes('已停止多步任务'), `停止文案不正确: ${aMsg.content}`);
      const card = await h.cdp.eval(`(() => { const c = document.querySelector(${JSON.stringify(`#msgStream [data-op="${op}"]`)}); return c ? { phase: c.dataset.apPhase, hasReject: !!c.querySelector('[data-ap-act="reject"]') } : null; })()`);
      assert.ok(card && card.phase === 'awaiting' && card.hasReject, `停止后审批卡应保留为待确认: ${JSON.stringify(card)}`);
      const opRec = opsOf(readLedger(h), 'hf-download').find((o) => o.id === op || o.operationId === op);
      assert.strictEqual(opRec && opRec.status, 'awaiting-approval', `停止不应改变账本待审批状态: ${JSON.stringify(opRec && opRec.status)}`);
      // 清理：拒绝保留的审批卡
      await h.click(`#msgStream [data-op="${op}"] [data-ap-act="reject"]`);
      await h.cdp.waitFor(`(() => { const c = document.querySelector(${JSON.stringify(`#msgStream [data-op="${op}"]`)}); return !!(c && c.dataset.apPhase === 'rejected'); })()`, { timeout: 8000, interval: 120, label: '清理：审批卡 rejected' });
      await sleep(250);
      const finalAssistCount = await assistantCount(h);
      assert.ok(finalAssistCount >= beforeCount + 2, `停止任务应保留工作消息与审批卡（assistantCount ${beforeCount} → ${finalAssistCount}）`);
      return { op, cardPhase: card.phase, cleaned: 'rejected', assistantDelta: finalAssistCount - beforeCount };
    });

    await h.check('T8 切换模型中止：等待审批时切到 NoToolModel → 循环停止并提示、门控刷新；随后拒绝清理', async () => {
      await pickModel(h, 'ToolsModel');
      await waitCap('ToolsModel', `(c) => c && c.toolCalling === 'supported'`);
      let dom = await gateDom();
      assert.strictEqual(dom.loopHidden, false, 'ToolsModel 应显示开关');
      assert.strictEqual(dom.active, true, '开关应保持开启');
      await resetComposer(h);
      await h.setInput('#input', '帮我下载模型');
      await h.click('#btnSend');
      await h.cdp.waitFor(`(() => { const b = document.querySelector('#msgStream [data-ap-act="reject"]'); return !!(b && !b.disabled); })()`, { timeout: 15000, interval: 100, label: '审批卡出现（准备切换模型）' });
      const op = await h.cdp.eval(`(document.querySelector('#msgStream [data-ap-phase="awaiting"]')?.dataset.op || '')`);
      assert.ok(op);
      await pickModel(h, 'NoToolModel');
      await h.cdp.waitFor(`(() => { const m = JSON.parse(localStorage.getItem(${JSON.stringify(CONV_KEY)}) || '[]')[0]?.messages || []; const a = [...m].reverse().find((x) => x && x.role === 'assistant' && x.loopRan); return !!(a && a.loopReason === 'stopped' && a.stopped === true); })()`, { timeout: 10000, interval: 100, label: '切换模型后循环停止' });
      await sleep(350);
      dom = await gateDom();
      assert.strictEqual(dom.loopHidden, true, `切到 NoToolModel 后应隐藏开关: ${JSON.stringify(dom)}`);
      assert.strictEqual(dom.probeHidden, true, '切到 NoToolModel 后应隐藏检测按钮');
      const toast = await h.cdp.eval(`(() => { const t = document.getElementById('toast'); return { text: (t?.textContent || '').trim(), show: !!(t && t.classList.contains('is-show')) }; })()`);
      assert.ok(toast.show && toast.text.includes('已切换模型，多步任务已停止'), `切换模型应给出停止提示: ${JSON.stringify(toast)}`);
      const msgs = await storedMsgs();
      const aMsg = [...msgs].reverse().find((m) => m && m.role === 'assistant' && m.loopRan);
      assert.ok(aMsg, '应找到被中止的多步任务工作消息');
      assert.strictEqual(aMsg.loopReason, 'stopped');
      assert.ok(String(aMsg.content || '').includes('已停止多步任务'), `停止文案不正确: ${aMsg.content}`);
      const card = await h.cdp.eval(`(() => { const c = document.querySelector(${JSON.stringify(`#msgStream [data-op="${op}"]`)}); return c ? { phase: c.dataset.apPhase, hasReject: !!c.querySelector('[data-ap-act="reject"]') } : null; })()`);
      assert.ok(card && card.phase === 'awaiting' && card.hasReject, `切换模型后审批卡应保留: ${JSON.stringify(card)}`);
      await h.click(`#msgStream [data-op="${op}"] [data-ap-act="reject"]`);
      await h.cdp.waitFor(`(() => { const c = document.querySelector(${JSON.stringify(`#msgStream [data-op="${op}"]`)}); return !!(c && c.dataset.apPhase === 'rejected'); })()`, { timeout: 8000, interval: 120, label: '清理：审批卡 rejected' });
      await sleep(250);
      return { op, toast: toast.text, gate: dom };
    });

    await h.check('T9 关闭开关回退普通对话：请求体无 tools、无 loopTrace 装饰', async () => {
      await pickModel(h, 'ToolsModel');
      await waitCap('ToolsModel', `(c) => c && c.toolCalling === 'supported'`);
      let dom = await gateDom();
      assert.strictEqual(dom.active, true, '重新选回 ToolsModel 开关应仍为开启');
      await h.click('#btnAgentLoop');
      await sleep(220);
      dom = await gateDom();
      assert.strictEqual(dom.active, false, '点击后开关应关闭');
      assert.strictEqual(dom.enabled, '0');
      const reqStart = state.chatRequests.length;
      await sendChat(h, '普通聊天一下');
      await sleep(350);
      const reqs = state.chatRequests.slice(reqStart);
      assert.strictEqual(reqs.length, 1, `普通对话应只请求 1 次，实际 ${reqs.length}`);
      assert.deepStrictEqual(reqs[0].tools, [], `普通对话请求体不应带 tools: ${JSON.stringify(reqs[0].tools)}`);
      const msgs = await storedMsgs();
      const aMsg = msgs[msgs.length - 1];
      assert.ok(!aMsg.loopRan, '普通对话不应带 loopRan');
      assert.ok(String(aMsg.content || '').includes('普通回复完成'), `普通回复内容异常: ${aMsg.content}`);
      const domMsg = await lastAssistantMsg();
      assert.strictEqual(domMsg.traceCount, 0, `普通对话不应有 .loop-trace: ${JSON.stringify(domMsg)}`);
      await h.cdp.shot(path.join(SHOTS, 'p8-06-loop-off-fallback.png'));
      return { requests: reqs.length, tools: reqs[0].tools, traceCount: domMsg.traceCount };
    });

    const failed = h.results.filter((r) => r.status === 'failed');
    const out = {
      ok: failed.length === 0,
      stage: 'v4.8.0 P8 E2E 多步 Agent 循环',
      startedAt: h.startedAt,
      finishedAt: new Date().toISOString(),
      total: h.results.length,
      passed: h.results.length - failed.length,
      failed: failed.length,
      results: h.results,
      exceptions: h.cdp ? h.cdp.exceptions : [],
      consoleErrors: h.cdp ? h.cdp.consoleErrors : []
    };
    fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2));
    console.log(`\nP8 E2E ${out.ok ? 'PASS' : 'FAIL'} ${out.passed}/${out.total} → ${OUT_FILE}`);
    if (!out.ok) process.exitCode = 1;
  } catch (e) {
    console.error('P8 E2E FATAL', e && e.stack ? e.stack : e);
    try {
      fs.writeFileSync(OUT_FILE, JSON.stringify({ ok: false, fatal: String(e && e.stack ? e.stack : e), results: h.results }, null, 2));
    } catch {}
    process.exitCode = 1;
  } finally {
    if (server) try { server.close(); } catch {}
    if (hf) try { hf.close(); } catch {}
    await h.cleanup();
  }
})();
