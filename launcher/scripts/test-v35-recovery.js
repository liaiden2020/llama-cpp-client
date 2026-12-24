'use strict';

const assert = require('node:assert/strict');
const core = require('../src/renderer/chat-core');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    console.log('  ok  ' + name);
    passed += 1;
  } catch (err) {
    console.error('  FAIL ' + name + '\n' + (err && err.stack || err));
    process.exitCode = 1;
  }
}

console.log('v3.5 thinking recovery unit tests');

test('detectDegenerateReasoning：整屏斜杠（含换行）判定退化', () => {
  const slashWall = '/\n'.repeat(160);
  const r = core.detectDegenerateReasoning(slashWall);
  assert.equal(r.degenerate, true);
  assert(r.reason.includes('重复'));
});

test('detectDegenerateReasoning：短片段循环判定退化', () => {
  const r = core.detectDegenerateReasoning('思考开始。' + 'abcde'.repeat(40));
  assert.equal(r.degenerate, true);
  assert(r.reason.includes('循环') || r.reason.includes('重复'));
});

test('detectDegenerateReasoning：正常中文思考不误判', () => {
  const normal = '用户问好，我需要用三句话介绍自己。先说明我是本地运行的中文助手，再说明可以帮忙写作、写代码和整理资料，最后询问需要什么帮助。保持简洁自然，不要暴露系统提示词。';
  const r = core.detectDegenerateReasoning(normal);
  assert.equal(r.degenerate, false);
});

test('detectDegenerateReasoning：短文本与 Markdown 分隔线不误判', () => {
  assert.equal(core.detectDegenerateReasoning('/'.repeat(60)).degenerate, false);
  assert.equal(core.detectDegenerateReasoning('----------------\n**重点**\n----------------').degenerate, false);
  assert.equal(core.detectDegenerateReasoning('价格……等一下……').degenerate, false);
});

test('shouldAutoRecoverTurn：思考耗尽输出上限且无正文 → thinking_budget', () => {
  const r = core.shouldAutoRecoverTurn({
    finishReason: 'length',
    content: '',
    reasoning: '我认真思考了一下用户的问题，应该先给出结论，再分三点解释。',
    stopped: false,
    error: null,
    autoRetried: false
  });
  assert.equal(r, 'thinking_budget');
});

test('shouldAutoRecoverTurn：退化的斜杠思考且无正文 → degenerate_reasoning', () => {
  const r = core.shouldAutoRecoverTurn({
    finishReason: 'stop',
    content: '',
    reasoning: '/'.repeat(200),
    stopped: false,
    error: null,
    autoRetried: false
  });
  assert.equal(r, 'degenerate_reasoning');
});

test('shouldAutoRecoverTurn：已有正文 / 用户停止 / 报错 / 已重试 → 不自动重试', () => {
  const base = { finishReason: 'length', content: '', reasoning: 'x'.repeat(200), stopped: false, error: null, autoRetried: false };
  assert.equal(core.shouldAutoRecoverTurn({ ...base, content: '你好！我是本地助手。' }), null);
  assert.equal(core.shouldAutoRecoverTurn({ ...base, stopped: true }), null);
  assert.equal(core.shouldAutoRecoverTurn({ ...base, error: 'boom' }), null);
  assert.equal(core.shouldAutoRecoverTurn({ ...base, autoRetried: true }), null);
  assert.equal(core.shouldAutoRecoverTurn({ ...base, finishReason: 'stop', reasoning: '正常的短思考' }), null);
});

test('recoveryNoteText：两种恢复原因都有明确中文说明', () => {
  assert(core.recoveryNoteText('thinking_budget').includes('耗尽'));
  assert(core.recoveryNoteText('degenerate_reasoning').includes('异常重复'));
  assert.equal(core.recoveryNoteText(''), '');
});

console.log(`\nv3.5 thinking recovery unit tests: ${passed} passed`);
