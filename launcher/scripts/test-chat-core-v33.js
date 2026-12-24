'use strict';
/**
 * v3.3 chat-core 新增纯函数单测：
 * - 视觉能力解析 parseModelCapabilities
 * - OpenAI 多模态 content 构造 buildOpenAIMessageContent
 * - 图片附件计数 countImageAttachments / 上下文估算 draftExtraTokens
 */
const assert = require('assert');
const path = require('path');
const core = require(path.join(__dirname, '..', 'src', 'renderer', 'chat-core.js'));

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (e) {
    console.error(`  FAIL ${name}\n       ${e.message}`);
    process.exitCode = 1;
  }
}

console.log('v3.3 chat-core tests');

test('parseModelCapabilities：architecture.input_modalities 含 image → vision=true', () => {
  const c = core.parseModelCapabilities({ id: 'M', architecture: { input_modalities: ['text', 'image'] } });
  assert.deepEqual(c.inputModalities, ['text', 'image']);
  assert.strictEqual(c.vision, true);
});

test('parseModelCapabilities：仅 text → vision=false；缺失 → null；大小写与顶层回退', () => {
  assert.strictEqual(core.parseModelCapabilities({ architecture: { input_modalities: ['text'] } }).vision, false);
  assert.strictEqual(core.parseModelCapabilities({ id: 'plain' }).vision, null);
  assert.strictEqual(core.parseModelCapabilities(null).vision, null);
  assert.strictEqual(core.parseModelCapabilities({ input_modalities: ['TEXT', 'Image'] }).vision, true);
  assert.deepEqual(core.parseModelCapabilities({ input_modalities: ['TEXT', 'Image'] }).inputModalities, ['text', 'image']);
});

test('buildOpenAIMessageContent：无图片返回原字符串（含空串）', () => {
  assert.strictEqual(core.buildOpenAIMessageContent('你好', []), '你好');
  assert.strictEqual(core.buildOpenAIMessageContent('', ['', '   ']), '');
  assert.strictEqual(core.buildOpenAIMessageContent(null, null), '');
});

test('buildOpenAIMessageContent：文本 + 图片 → text 在前，image_url 按序追加', () => {
  const out = core.buildOpenAIMessageContent('看图', ['data:image/png;base64,AAA', 'data:image/jpeg;base64,BBB']);
  assert.deepEqual(out, [
    { type: 'text', text: '看图' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
    { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BBB' } }
  ]);
});

test('buildOpenAIMessageContent：纯图片不带空 text part，URL 去空白', () => {
  const out = core.buildOpenAIMessageContent('   ', ['  data:image/png;base64,AAA  ']);
  assert.deepEqual(out, [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }]);
});

test('countImageAttachments：只统计 kind=image', () => {
  assert.strictEqual(core.IMAGE_TOKEN_ESTIMATE, 1024);
  assert.strictEqual(core.countImageAttachments(null), 0);
  assert.strictEqual(core.countImageAttachments([
    { kind: 'image' }, { kind: 'text' }, null, { kind: 'image' }
  ]), 2);
});

test('buildContextUsage：draftExtraTokens（图片预估）计入已用并触发预警', () => {
  const baseInput = { limit: 16384, draftText: '', newMessages: [] };
  const empty = core.buildContextUsage(baseInput);
  const withOneImage = core.buildContextUsage({ ...baseInput, draftExtraTokens: 1024 });
  assert.strictEqual(withOneImage.breakdown.draft, 1024, '草稿预估应精确包含 1024');
  assert(withOneImage.used - empty.used >= 1024 && withOneImage.used - empty.used <= 1050, '已用应增加约 1024（含空上下文模板开销）');

  const nearFull = core.buildContextUsage({ limit: 1200, draftText: '', newMessages: [], draftExtraTokens: 1024 });
  assert.strictEqual(nearFull.level, 'warn', '1024/1200 应落在预警区间');
  const over = core.buildContextUsage({ limit: 1000, draftText: '', newMessages: [], draftExtraTokens: 1024 });
  assert.strictEqual(over.level, 'danger', '超过上限应危险');
});

console.log(`\nv3.3 chat-core: ${passed} passed`);