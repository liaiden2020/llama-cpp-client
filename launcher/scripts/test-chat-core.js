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
  assert.deepEqual(ev, { kind: 'chunk', content: '你好', reasoning: '', timings: null });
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

console.log(`\n${passed} tests passed${process.exitCode ? ', some FAILED' : ''}`);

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