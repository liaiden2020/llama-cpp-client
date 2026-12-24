'use strict';

/**
 * chat-core.js 的 Node 单测（不依赖任何框架）：
 *   node scripts/test-chat-core.js
 */

const assert = require('node:assert/strict');
const core = require('../src/renderer/chat-core.js');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}\n      ${err.message}`);
    process.exitCode = 1;
  }
}

console.log('chat-core unit tests');

test('escapeHtml 转义全部危险字符', () => {
  assert.equal(core.escapeHtml('<img src=x onerror="a\'b&">'), '&lt;img src=x onerror=&quot;a&#39;b&amp;&quot;&gt;');
});

test('formatDuration 输出 HH:MM:SS', () => {
  assert.equal(core.formatDuration(0), '00:00:00');
  assert.equal(core.formatDuration(59 * 1000), '00:00:59');
  assert.equal(core.formatDuration(3661 * 1000), '01:01:01');
  assert.equal(core.formatDuration(-5), '00:00:00');
});

test('formatBytes 常见单位', () => {
  assert.equal(core.formatBytes(0), '0 B');
  assert.equal(core.formatBytes(512), '512 B');
  assert.equal(core.formatBytes(1024), '1.0 KB');
  assert.equal(core.formatBytes(4.2 * 1024 * 1024 * 1024), '4.2 GB');
});

test('makeTitle 压缩空白并截断到 22 字', () => {
  assert.equal(core.makeTitle('  你好   世界  '), '你好 世界');
  assert.equal(core.makeTitle(''), '新对话');
  const long = core.makeTitle('一'.repeat(30));
  assert.equal(Array.from(long).length, 23);
  assert.ok(long.endsWith('…'));
});

test('parseSsePayload 解析正文增量', () => {
  const ev = core.parseSsePayload('{"choices":[{"delta":{"content":"你好"}}]}');
  assert.deepEqual(ev, { kind: 'chunk', content: '你好', reasoning: '', timings: null, usage: null });
});

test('parseSsePayload 解析 reasoning_content / reasoning', () => {
  assert.equal(core.parseSsePayload('{"choices":[{"delta":{"reasoning_content":"想"}}]}').reasoning, '想');
  assert.equal(core.parseSsePayload('{"choices":[{"delta":{"reasoning":"想2"}}]}').reasoning, '想2');
});

test('parseSsePayload 识别 [DONE] / 错误对象 / 空增量 / 非法 JSON', () => {
  assert.deepEqual(core.parseSsePayload('[DONE]'), { kind: 'done' });
  const err = core.parseSsePayload('{"error":{"code":500,"message":"model failed to load"}}');
  assert.equal(err.kind, 'error');
  assert.equal(err.message, 'model failed to load');
  assert.equal(core.parseSsePayload('{"choices":[{"delta":{},"finish_reason":"stop"}]}').finishReason, 'stop');
  assert.equal(core.parseSsePayload('not json'), null);
  assert.equal(core.parseSsePayload(''), null);
  assert.equal(core.parseSsePayload('   '), null);
});

test('parseSsePayload 提取 timings', () => {
  const ev = core.parseSsePayload('{"choices":[],"timings":{"predicted_per_second":42.5}}');
  assert.equal(ev.kind, 'chunk');
  assert.equal(ev.content, '');
  assert.equal(ev.timings.predicted_per_second, 42.5);
});

test('createSseParser 跨 chunk 断行 + CRLF + 注释行', () => {
  const p = core.createSseParser();
  const a = p.push(': keep-alive\r\ndata: {"choices":[{"delta":{"content":"Hel"}}]}\r\n');
  assert.equal(a.length, 1);
  assert.equal(a[0].content, 'Hel');
  const b = p.push('da');
  assert.equal(b.length, 0);
  const c = p.push('ta: {"choices":[{"delta":{"content":"lo"}}]}\n\ndata: [DONE]\n');
  assert.equal(c.length, 2);
  assert.equal(c[0].content, 'lo');
  assert.equal(c[1].kind, 'done');
  assert.deepEqual(p.flush(), []);
});

test('createSseParser flush 处理末尾无换行的数据', () => {
  const p = core.createSseParser();
  assert.equal(p.push('data: {"choices":[{"delta":{"content":"尾"}}]}').length, 0);
  const ev = p.flush();
  assert.equal(ev.length, 1);
  assert.equal(ev[0].content, '尾');
});

test('renderMarkdown 段落 / 加粗 / 行内代码 / 列表 / 标题', () => {
  const html = core.renderMarkdown('# 标题\n\n这是 **粗体** 和 `code`\n\n- 第一项\n- 第二项\n\n1. 一\n2. 二\n\n> 引用\n\n---');
  assert.ok(html.includes('<div class="md-h md-h1">标题</div>'));
  assert.ok(html.includes('<strong>粗体</strong>'));
  assert.ok(html.includes('<code>code</code>'));
  assert.ok(html.includes('<ul><li>第一项</li><li>第二项</li></ul>'));
  assert.ok(html.includes('<ol><li>一</li><li>二</li></ol>'));
  assert.ok(html.includes('<blockquote>引用</blockquote>'));
  assert.ok(html.includes('<hr>'));
});

test('renderMarkdown 代码块 + 语言标签 + 未闭合围栏', () => {
  const html = core.renderMarkdown('前文\n```python\nprint("hi")\nx = 1 < 2\n```\n后文');
  assert.ok(html.includes('<div class="code-block">'));
  assert.ok(html.includes('<span class="code-lang">python</span>'));
  assert.ok(html.includes('<button type="button" class="code-copy">复制</button>'));
  assert.ok(html.includes('print(&quot;hi&quot;)\nx = 1 &lt; 2'));
  assert.ok(html.includes('<p>后文</p>'));

  const open = core.renderMarkdown('```js\nconst a = 1;');
  assert.ok(open.includes('<div class="code-block">'));
  assert.ok(open.includes('const a = 1;'));
});

test('renderMarkdown 防止 HTML 注入', () => {
  const html = core.renderMarkdown('<script>alert(1)</script> <img src=x onerror=alert(1)>');
  assert.ok(!/<script/i.test(html));
  assert.ok(!/<img/i.test(html));
  assert.ok(html.includes('&lt;script&gt;'));
});

test('renderMarkdown 链接只允许 http(s)', () => {
  const ok = core.renderMarkdown('见 [文档](https://example.com/a?b=1)');
  assert.ok(ok.includes('<a href="https://example.com/a?b=1" target="_blank" rel="noreferrer">文档</a>'));
  const bad = core.renderMarkdown('[点我](javascript:alert(1))');
  assert.ok(!bad.includes('<a '));
});

test('renderMarkdown 空输入返回空串', () => {
  assert.equal(core.renderMarkdown(''), '');
  assert.equal(core.renderMarkdown(null), '');
  assert.equal(core.renderMarkdown('   \n  '), '');
});

test('parseSsePayload / createSseParser 透传 finish_reason=length 与 [DONE]', () => {
  const ev = core.parseSsePayload('{"choices":[{"delta":{},"finish_reason":"length"}]}');
  assert.equal(ev.kind, 'chunk');
  assert.equal(ev.finishReason, 'length');
  const p = core.createSseParser();
  const list = [
    ...p.push('data: {"choices":[{"delta":{"content":"半句"}}]}\n\n'),
    ...p.push('data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n')
  ];
  assert.equal(list.length, 3);
  assert.equal(list[1].finishReason, 'length');
  assert.equal(list[2].kind, 'done');
});

test('parseSsePayload 透传 usage 末 chunk（choices:[] 不被丢弃）', () => {
  const payload = JSON.stringify({
    choices: [],
    usage: { prompt_tokens: 200, completion_tokens: 14, total_tokens: 214, prompt_tokens_details: { cached_tokens: 196 } },
    timings: { prompt_n: 4, cache_n: 196, predicted_n: 14, predicted_per_second: 24.5 }
  });
  const ev = core.parseSsePayload(payload);
  assert.equal(ev.kind, 'chunk');
  assert.equal(ev.content, '');
  assert.equal(ev.usage.prompt_tokens, 200);
  assert.equal(ev.usage.completion_tokens, 14);
  assert.equal(ev.usage.prompt_tokens_details.cached_tokens, 196);
  assert.equal(ev.timings.predicted_per_second, 24.5);
  const p = core.createSseParser();
  const events = p.push(`data: ${payload}\n\ndata: [DONE]\n\n`);
  assert.equal(events.length, 2);
  assert.equal(events[0].usage.total_tokens, 214);
  assert.equal(events[1].kind, 'done');
});

test('parseSsePayload 只有 choices:[] 且无 timings/usage 仍返回 null', () => {
  assert.equal(core.parseSsePayload('{"choices":[]}'), null);
});

test('estimateTokens / formatTokenCount / formatTps', () => {
  assert.equal(core.estimateTokens(''), 0);
  assert.equal(core.estimateTokens('你好世界'), 4);
  assert.equal(core.estimateTokens('abcdefgh'), 2);
  assert.equal(core.estimateTokens('ab中文'), 3);
  assert.equal(core.formatTokenCount(999), '999');
  assert.equal(core.formatTokenCount(1234), '1.2K');
  assert.equal(core.formatTokenCount(1200), '1.2K');
  assert.equal(core.formatTokenCount(1000), '1K');
  assert.equal(core.formatTokenCount(1234567), '1.23M');
  assert.equal(core.formatTps(14.234, false), '14.2');
  assert.equal(core.formatTps(14.234, true), '≈14.2');
  assert.equal(core.formatTps(0, false), '');
});

test('createSpeedMeter 服务端 per-token timings：分段速度、token 与最终校准', () => {
  const m = core.createSpeedMeter({ now: () => 0 });
  let s = m.ingest({ reasoning: '想', timings: { predicted_n: 1, predicted_per_second: 0 } }, 100);
  assert.equal(s.phase, 'reasoning');
  assert.equal(s.reasoningTokens, 1);
  assert.equal(s.reasoningTps, null, '首个 token 的 0 速度无效，不能展示 0');
  s = m.ingest({ reasoning: '法', timings: { predicted_n: 2, predicted_per_second: 14.2 } }, 170);
  assert.equal(s.reasoningTps, 14.2);
  assert.equal(s.reasoningApprox, false);
  s = m.ingest({ reasoning: '二', timings: { predicted_n: 3, predicted_per_second: 15.0 } }, 240);
  assert.equal(s.reasoningTokens, 3);
  s = m.ingest({ content: '答', timings: { predicted_n: 4, predicted_per_second: 20.1 } }, 300);
  assert.equal(s.phase, 'content');
  assert.equal(s.reasoningDone, true);
  assert.equal(s.reasoningTps, 15.0, '思考阶段速度应保留最后一个思考 timing');
  assert.equal(s.reasoningTokens, 3);
  assert.equal(s.contentTps, 20.1);
  s = m.ingest({ content: '案', timings: { predicted_n: 5, predicted_per_second: 21.6 } }, 360);
  assert.equal(s.contentTokens, 2);
  s = m.finalize({ predicted_n: 6, predicted_per_second: 21.64 });
  assert.equal(s.phase, 'done');
  assert.equal(s.contentTps, 21.64, '结束用最终 timings 覆盖正文速度');
  assert.equal(s.reasoningTps, 15.0);
  assert.equal(s.done, true);
});

test('createSpeedMeter 无 per-token timings：2s 后切滑窗 ≈ 估算并 EWMA 平滑', () => {
  let now = 0;
  const m = core.createSpeedMeter({ now: () => now, fallbackAfterMs: 2000, windowMs: 1500, ewmaAlpha: 0.5 });
  // 模拟旧引擎：仅 delta 无 timings；前 2s 不进入估算
  const ingestAt = (t, content) => { now = t; return m.ingest({ content }, t); };
  let s = ingestAt(0, '一二三四五');
  assert.equal(s.contentTps, null);
  assert.equal(s.contentApprox, false);
  s = ingestAt(500, '一二三四五');
  assert.equal(s.contentTps, null);
  s = ingestAt(1000, '一二三四五');
  assert.equal(s.contentTps, null);
  // 2000ms 起估算：窗口内 10 token / 1s（从 1000→2000，5+5=10 tok）≈10 tok/s，EWMA 初值
  s = ingestAt(2000, '一二三四五');
  assert.equal(s.phase, 'content');
  assert.equal(s.contentApprox, true);
  assert.ok(s.contentTps > 0);
  const firstApprox = s.contentTps;
  s = ingestAt(2200, '一二三四五');
  assert.equal(s.contentApprox, true);
  assert.ok(s.contentTps > 0 && Number.isFinite(s.contentTps));
  assert.notEqual(s.contentTps, firstApprox, '后续样本应经 EWMA 更新');
  assert.equal(s.reasoningTokens, 0);
  s = m.ingest({}, 2400);
  s = m.ingest({ content: '' }, 2500);
  assert.equal(s.phase, 'content');
  const beforeFinal = s.contentTps;
  s = m.finalize({ predicted_per_second: 18.42 });
  assert.equal(s.contentTps, 18.42, '结束必须用 timings 覆盖估算值');
  assert.equal(s.contentApprox, false);
  assert.notEqual(beforeFinal, 18.42);
});

test('createSpeedMeter 旧引擎仅末 chunk timings：结束覆盖为 timings 速度', () => {
  let now = 0;
  const m = core.createSpeedMeter({ now: () => now });
  now = 0; m.ingest({ content: '一二' }, 0);
  now = 100; m.ingest({ content: '三四' }, 100);
  now = 200; m.ingest({ content: '五六' }, 200);
  const s = m.finalize({ predicted_n: 6, predicted_per_second: 22.64 });
  assert.equal(s.contentTps, 22.64);
  assert.equal(s.contentApprox, false);
  assert.equal(s.reasoningTokens, 0);
});

test('createSpeedMeter 仅思考被中断：不视为思考完成，finalize 覆盖思考速度', () => {
  let now = 0;
  const m = core.createSpeedMeter({ now: () => now, fallbackAfterMs: 2000 });
  now = 1000; m.ingest({ reasoning: '思考', timings: { predicted_n: 2, predicted_per_second: 17.2 } }, 1000);
  const s = m.finalize({ predicted_per_second: 16.8 }, { interrupted: true });
  assert.equal(s.reasoningInterrupted, true);
  assert.equal(s.reasoningDone, true);
  assert.equal(s.reasoningTps, 16.8);
  assert.equal(s.contentTps, null);
});

test('createSpeedMeter 滑窗使用 predicted_n 差分（无 per-second 值）', () => {
  let now = 0;
  const m = core.createSpeedMeter({ now: () => now, fallbackAfterMs: 2000, windowMs: 1500 });
  // predicted_n 存在但 predicted_per_second 缺失，仍属无有效服务端速度 → 2s 后滑窗按 predicted_n 差分
  const feed = (t, text, n) => { now = t; return m.ingest({ content: text, timings: { predicted_n: n } }, t); };
  feed(0, 'a', 1);
  feed(500, 'a', 4);
  feed(1000, 'a', 7);
  feed(1500, 'a', 10);
  const s = feed(2000, 'a', 13);
  // 1000→2000 窗口内 6 token / 1s = 6 tok/s；若误用字符估算则差很多
  assert.equal(s.contentApprox, true);
  assert.ok(s.contentTps > 5 && s.contentTps < 7, `predicted_n 差分估算应约 6 tok/s，实际 ${s.contentTps}`);
  assert.equal(s.contentTokens, 13);
});

test('T1-3 estimateMessageTokens：Qwen4 校准系数（CJK 0.65、ASCII 0.28）+ 每条消息 +8', () => {
  assert.equal(core.CTX_MSG_OVERHEAD, 8);
  assert.equal(core.CTX_TEMPLATE_OVERHEAD, 12);
  assert.equal(core.CTX_CJK_WEIGHT, 0.65);
  assert.equal(core.CTX_ASCII_WEIGHT, 0.28);
  assert.equal(core.estimateMessageTokens(''), 0);
  assert.equal(core.estimateMessageTokens('你好世界'), Math.ceil(4 * 0.65) + 8);
  assert.equal(core.estimateMessageTokens('abcdefgh'), Math.ceil(8 * 0.28) + 8);
  assert.equal(core.estimateMessageTokens('你好abcd'), Math.ceil(2 * 0.65 + 4 * 0.28) + 8);
  assert.equal(core.estimateMessageTokens(null), 0);
});

test('T1-3 真实 Qwen4 探针校准：system+草稿 107 tokens / 长文本 680 tokens 误差 ≤ ±15%', () => {
  const sys = '你是一个可靠、真诚、简洁的中文 AI 助手。回答先给结论，再给必要的解释；不确定时直接说明，不要编造。';
  const draft = '请用三句话说明：在 16K 上下文的本地推理里，为什么长对话需要关注上下文用量？请结合 KV cache、prompt tokens 与 output tokens 的关系回答，并给出两条能落地的建议。';
  const shortS = core.buildContextUsage({ limit: 16384, systemText: sys, draftText: draft });
  const shortErr = Math.abs(shortS.used - 107) / 107;
  assert.ok(shortErr <= 0.15, `空会话估算 ${shortS.used} 对实测 107 误差 ${(shortErr * 100).toFixed(2)}%`);
  const para = '资料：本地推理部署说明。模型文件放在 D 盘 Model 目录，使用 llama.cpp Vulkan 后端加载；启动参数包括 -c 16384、-np 1、-fa on，并开启 --no-reasoning-preserve。长对话里，KV cache 会保留历史 token 的键值状态，prompt_tokens 决定本轮输入总长度，output_tokens 与思考 token 会占用生成长度预算。建议每 10 轮检查一次上下文用量，必要时新开对话或压缩历史。';
  const long = (para + '\n').repeat(5) + 'JSON 示例：{"ctx":16384,"slots":1,"flash_attn":"on","note":"context budget check"}\n以上是资料，请只回复「收到」两个字。';
  const longS = core.buildContextUsage({ limit: 16384, systemText: sys, draftText: long });
  const longErr = Math.abs(longS.used - 680) / 680;
  assert.ok(longErr <= 0.15, `长文本估算 ${longS.used} 对实测 680 误差 ${(longErr * 100).toFixed(2)}%`);
});

test('T1-3 上限解析：/v1/models meta.n_ctx + n_ctx_train；context_length 回退', () => {
  const payload = {
    data: [
      { id: 'Other', meta: { n_ctx: 4096, n_ctx_train: 8192 } },
      { id: 'Q4_K_M', meta: { n_ctx: 16384, n_ctx_train: 1048576 } }
    ]
  };
  assert.deepEqual(core.parseModelContextMeta(payload, 'Q4_K_M'), { nCtx: 16384, nCtxTrain: 1048576 });
  assert.deepEqual(core.parseModelContextMeta({ data: [{ id: 'X', context_length: 32768 }] }, 'X'), { nCtx: 32768, nCtxTrain: 0 });
  assert.deepEqual(core.parseModelContextMeta({ data: [] }, 'X'), { nCtx: 0, nCtxTrain: 0 });
  assert.deepEqual(core.parseModelContextMeta(null, 'X'), { nCtx: 0, nCtxTrain: 0 });
});

test('T1-3 上限解析：/props?model= 的 default_generation_settings.n_ctx；裸 router /props 返回 0 不可用', () => {
  assert.equal(core.parsePropsContextLimit({ default_generation_settings: { n_ctx: 16384 }, total_slots: 1 }), 16384);
  assert.equal(core.parsePropsContextLimit({ role: 'router', default_generation_settings: { n_ctx: 0 } }), 0);
  assert.equal(core.parsePropsContextLimit({}), 0);
  assert.equal(core.parsePropsContextLimit(null), 0);
});

test('T1-3 上限/用量格式化：16K 而非 16.4K；已用/剩余保留小数 K', () => {
  assert.equal(core.formatContextLimit(16384), '16K');
  assert.equal(core.formatContextLimit(32768), '32K');
  assert.equal(core.formatContextLimit(131072), '128K');
  assert.equal(core.formatContextLimit(1024), '1K');
  assert.equal(core.formatContextLimit(0), '—');
  assert.equal(core.formatContextCount(3200), '3.2K');
  assert.equal(core.formatContextCount(12800), '12.8K');
  assert.equal(core.formatContextCount(0), '0');
});

test('T1-3 buildContextUsage：无基线 = system + 历史 + 草稿 + 生成中 tokens', () => {
  const s = core.buildContextUsage({
    limit: 16384,
    limitSource: 'models',
    nativeCtx: 1048576,
    baseline: null,
    systemText: '你是助手',
    newMessages: [{ role: 'user', content: '你好世界' }, { role: 'assistant', content: '回答' }],
    draftText: '草稿',
    streamingTokens: 5,
    maxTokens: 4096
  });
  // system 4 CST→3+8=11 + 模板固定 12 = 23, user 4→3+8=11, assistant 2→2+8=10, draft 2→2+8=10, streaming 5 => 59
  assert.equal(s.used, 59);
  assert.equal(s.remaining, 16384 - 59);
  assert.equal(s.breakdown.system, 23);
  assert.equal(s.breakdown.history, 26); // 历史 11+10 + 生成中 5
  assert.equal(s.breakdown.draft, 10);
  assert.equal(s.breakdown.reserved, 4096);
  assert.equal(s.breakdown.streaming, 5);
  assert.equal(s.level, 'ok');
  assert.equal(s.text, '上下文 ≈ 59 / 16K · 剩余 16.3K（已用 0%）');
});

test('T1-3 buildContextUsage：有基线用 usage 校准并扣除上轮不进入 prompt 的 reasoning', () => {
  const s = core.buildContextUsage({
    limit: 16384,
    limitSource: 'props',
    baseline: { promptTokens: 1000, completionTokens: 200, reasoningTokens: 120, messageCount: 4 },
    newMessages: [{ role: 'user', content: '新问题' }], // 3*0.65=1.95→2 +8 = 10
    draftText: '',
    streamingTokens: 0,
    maxTokens: 4096
  });
  // baseline = 1000 + (200-120) = 1080; +10 = 1090
  assert.equal(s.used, 1090);
  assert.equal(s.hasBaseline, true);
  assert.equal(s.level, 'ok');
});

test('T1-3 buildContextUsage：80% 预警 / 95% 或 maxTokens 超限危险 / 生成中钳制上限', () => {
  const warn = core.buildContextUsage({ limit: 1000, baseline: { promptTokens: 800, completionTokens: 0 }, maxTokens: 100 });
  assert.equal(warn.pct, 80);
  assert.equal(warn.level, 'warn');
  assert.equal(warn.warnText, '上下文接近上限');
  const dangerPct = core.buildContextUsage({ limit: 1000, baseline: { promptTokens: 950, completionTokens: 0 }, maxTokens: 10 });
  assert.equal(dangerPct.level, 'danger');
  assert.ok(dangerPct.warnText.includes('新开对话') && dangerPct.warnText.includes('降低输出上限') && dangerPct.warnText.includes('关闭思考'));
  const dangerReserve = core.buildContextUsage({ limit: 1000, baseline: { promptTokens: 700, completionTokens: 0 }, maxTokens: 400 });
  assert.equal(dangerReserve.level, 'danger');
  const clamped = core.buildContextUsage({ limit: 1000, baseline: { promptTokens: 900, completionTokens: 0 }, maxTokens: 100, streamingTokens: 250 });
  assert.equal(clamped.rawUsed, 1150);
  assert.equal(clamped.used, 1000, '生成中达到上限停止数字溢出');
  assert.equal(clamped.pct, 100);
  assert.equal(clamped.remaining, 0);
  assert.equal(clamped.barPct, 100);
});

test('T1-3 buildContextUsage：无上限显示 上下文 — 且不报错', () => {
  const s = core.buildContextUsage({ limit: 0, systemText: '系统', draftText: '你好', maxTokens: 4096 });
  assert.equal(s.hasLimit, false);
  assert.equal(s.level, 'none');
  assert.equal(s.text, '上下文 —');
  assert.equal(s.warnText, '');
});

console.log(`\n${passed} tests passed${process.exitCode ? ', some FAILED' : ''}`);