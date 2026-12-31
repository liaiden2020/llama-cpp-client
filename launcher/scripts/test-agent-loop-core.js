'use strict';

/**
 * v4.8.0 P8 单测：多步 Agent 循环纯函数内核（预算 / 重复熔断 / 工具 schema / 流式 tool_calls / 结果截断）
 */

const assert = require('node:assert');
const Core = require('../src/shared/agent-loop-core');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL ${name} — ${(err && err.message) || err}`);
  }
}

test('默认预算：8 步 / 12 次工具 / 3 分钟', () => {
  const s = Core.createState({ now: 1000 });
  assert.strictEqual(s.maxSteps, 8);
  assert.strictEqual(s.maxToolCalls, 12);
  assert.strictEqual(s.maxWallTimeMs, 180000);
  assert.strictEqual(s.steps, 0);
  assert.strictEqual(s.toolCalls, 0);
  assert.strictEqual(s.startedAt, 1000);
});

test('预算检查：轮次上限与墙钟上限', () => {
  const s = Core.createState({ now: 0 });
  s.steps = 7;
  assert.strictEqual(Core.checkBudget(s, 100).ok, true);
  s.steps = 8;
  const r = Core.checkBudget(s, 100);
  assert.deepStrictEqual(r, { ok: false, reason: 'max-steps' });
  const s2 = Core.createState({ now: 0 });
  const w = Core.checkBudget(s2, 180001);
  assert.deepStrictEqual(w, { ok: false, reason: 'wall-time' });
  assert.strictEqual(Core.checkBudget(s2, 180000).ok, true);
});

test('参数规范化：对象 key 顺序不影响重复判定', () => {
  assert.strictEqual(Core.canonicalArgs({ a: 1, b: { c: 2, d: 3 } }), Core.canonicalArgs({ b: { d: 3, c: 2 }, a: 1 }));
  assert.notStrictEqual(Core.canonicalArgs({ a: 1 }), Core.canonicalArgs({ a: 2 }));
});

test('重复调用熔断：同工具同参数第二次拒绝；不同工具或不同参数允许', () => {
  const s = Core.createState({ now: 0 });
  assert.strictEqual(Core.registerToolCall(s, 'model-doctor', { action: 'scan', a: 1, b: 2 }).ok, true);
  const dup = Core.registerToolCall(s, 'model-doctor', { b: 2, a: 1, action: 'scan' });
  assert.deepStrictEqual(dup, { ok: false, reason: 'duplicate-call' });
  assert.strictEqual(s.toolCalls, 1);
  assert.strictEqual(Core.registerToolCall(s, 'model-doctor', { action: 'scan', a: 2, b: 2 }).ok, true);
  assert.strictEqual(Core.registerToolCall(s, 'hf-search', { action: 'recommend' }).ok, true);
  assert.strictEqual(s.toolCalls, 3);
});

test('工具调用次数上限：第 13 次被拒绝（max-tool-calls）', () => {
  const s = Core.createState({ now: 0 });
  for (let i = 0; i < 12; i++) {
    assert.strictEqual(Core.registerToolCall(s, 'tool', { i }).ok, true);
  }
  const r = Core.registerToolCall(s, 'tool', { i: 12 });
  assert.deepStrictEqual(r, { ok: false, reason: 'max-tool-calls' });
  assert.strictEqual(s.toolCalls, 12);
});

test('工具 schema 转换：过滤无效项、缺省 parameters 兜底 object', () => {
  const defs = Core.buildToolDefinitions([
    { name: 'model-doctor', description: '体检', inputSchema: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] } },
    { name: '', description: 'bad' },
    null,
    { name: 'hf-download', description: '下载' }
  ]);
  assert.strictEqual(defs.length, 2);
  assert.strictEqual(defs[0].type, 'function');
  assert.strictEqual(defs[0].function.name, 'model-doctor');
  assert.deepStrictEqual(defs[0].function.parameters.required, ['action']);
  assert.deepStrictEqual(defs[1].function.parameters, { type: 'object', properties: {} });
});

test('流式 tool_calls 累积：按 index 合并 id/name/arguments 片段并解析', () => {
  const acc = {};
  Core.accumulateToolCallDeltas(acc, [{ index: 0, id: 'call_a', type: 'function', function: { name: 'model-doctor', arguments: '{"act' } }]);
  Core.accumulateToolCallDeltas(acc, [{ index: 0, function: { arguments: 'ion":"scan"}' } }]);
  Core.accumulateToolCallDeltas(acc, [{ index: 1, id: 'call_b', type: 'function', function: { name: 'hf-search', arguments: '{}' } }]);
  const calls = Core.finalizeToolCalls(acc);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[0].id, 'call_a');
  assert.strictEqual(calls[0].name, 'model-doctor');
  assert.deepStrictEqual(calls[0].args, { action: 'scan' });
  assert.strictEqual(calls[0].argsError, '');
  assert.strictEqual(calls[1].name, 'hf-search');
  assert.deepStrictEqual(calls[1].args, {});
});

test('流式 tool_calls：重复 name 片段不会拼接重复名', () => {
  const acc = {};
  Core.accumulateToolCallDeltas(acc, [{ index: 0, id: 'call_x', function: { name: 'model-doctor', arguments: '{}' } }]);
  Core.accumulateToolCallDeltas(acc, [{ index: 0, function: { name: 'model-doctor', arguments: '' } }]);
  const calls = Core.finalizeToolCalls(acc);
  assert.strictEqual(calls[0].name, 'model-doctor');
  assert.deepStrictEqual(calls[0].args, {});
});

test('finalizeToolCalls：非法 JSON arguments 保留 argsError 且 args 为空对象', () => {
  const calls = Core.finalizeToolCalls({ 0: { id: 'call_1', function: { name: 'model-doctor', arguments: '{bad json' } } });
  assert.strictEqual(calls.length, 1);
  assert.deepStrictEqual(calls[0].args, {});
  assert.ok(calls[0].argsError.includes('不是合法 JSON'));
  const nonObj = Core.finalizeToolCalls({ 0: { id: 'c2', function: { name: 'x', arguments: '[1,2]' } } });
  assert.ok(nonObj[0].argsError.includes('JSON 对象'));
});

test('finalizeToolCalls：缺 id 自动补 call_N；空名称丢弃', () => {
  const calls = Core.finalizeToolCalls({ 0: { function: { name: 'model-doctor', arguments: '{}' } }, 1: { id: 'c', function: { name: '', arguments: '{}' } } });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].id, 'call_1');
});

test('工具结果回传：JSON 序列化并在超长时截断标注', () => {
  const small = Core.buildToolResultContent({ ok: true, status: 'verified', result: { a: 1 } });
  assert.strictEqual(JSON.parse(small).ok, true);
  const big = Core.buildToolResultContent({ ok: true, result: 'x'.repeat(20000) });
  assert.ok(big.length < 20000);
  assert.ok(big.includes('已截断'));
  const str = Core.buildToolResultContent('plain');
  assert.strictEqual(JSON.parse(str).result, 'plain');
});

test('参数摘要：超长截断', () => {
  const s = Core.summarizeArgs({ a: 'y'.repeat(500) }, 40);
  assert.ok(s.length <= 41);
  assert.ok(s.endsWith('…'));
});

console.log(`\nagent-loop-core tests: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
