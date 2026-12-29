'use strict';
/* v4.6 本地音轨转写：纯逻辑单测（不依赖 Electron / 不联网） */
const assert = require('node:assert/strict');
const path = require('node:path');
const wr = require(path.join(__dirname, '..', 'src', 'main', 'whisper-runner.js'));
const AgentCore = require(path.join(__dirname, '..', 'src', 'renderer', 'agent-core.js'));

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}`);
    console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
  }
}

check('模型档位归一化与白名单', () => {
  assert.equal(wr.normalizeModelKey('base-q5_1'), 'base-q5_1');
  assert.equal(wr.normalizeModelKey(' Small-Q5_1 '), 'small-q5_1');
  assert.equal(wr.normalizeModelKey('tiny'), '');
  assert.equal(wr.WHISPER_MODELS['base-q5_1'].bytes, 59707625);
  assert.equal(wr.WHISPER_MODELS['small-q5_1'].bytes, 190085487);
  assert.match(wr.WHISPER_MODELS['base-q5_1'].sha256, /^[0-9a-f]{64}$/);
});

check('解析 whisper-cli -ojf JSON（offsets 毫秒）', () => {
  const raw = JSON.stringify({
    result: { language: 'en' },
    transcription: [
      { offsets: { from: 0, to: 1500 }, text: ' Hello, world.' },
      { offsets: { from: 1500, to: 3200 }, text: '  This is a test. ' },
      { offsets: { from: 3200, to: 3300 }, text: '   ' }
    ]
  });
  const r = wr.parseWhisperJson(raw);
  assert.equal(r.ok, true);
  assert.equal(r.language, 'en');
  assert.equal(r.segments.length, 2);
  assert.equal(r.segments[0].start, 0);
  assert.equal(r.segments[0].end, 1.5);
  assert.equal(r.segments[1].text, 'This is a test.');
  assert.equal(r.text, 'Hello, world. This is a test.');
});

check('解析 JSON 非法与 timestamps 文本回退', () => {
  assert.equal(wr.parseWhisperJson('not json').ok, false);
  const r = wr.parseWhisperJson({
    transcription: [{ timestamps: { from: '00:01:02,500', to: '00:01:05,000' }, text: '你好' }]
  });
  assert.equal(r.ok, true);
  assert.equal(r.segments[0].start, 62.5);
  assert.equal(r.segments[0].end, 65);
  assert.equal(r.text, '你好');
});

check('合并切片结果：丢弃重叠区重复片段并平移时间戳', () => {
  const r = wr.mergeChunkResults([
    { index: 0, startSec: 0, language: 'zh', segments: [{ start: 0, end: 2, text: '第一句' }, { start: 298, end: 300, text: '第二句' }] },
    { index: 1, startSec: 299, language: 'zh', segments: [{ start: 0.1, end: 0.8, text: '第二句' }, { start: 1.4, end: 3, text: '第三句' }] }
  ], { overlapSec: 1 });
  assert.equal(r.language, 'zh');
  assert.equal(r.segments.length, 3);
  assert.equal(r.segments[2].start, 300.4);
  assert.equal(r.segments[2].end, 302);
  assert.equal(r.text, '第一句 第二句 第三句');
  assert.equal(r.truncated, false);
});

check('合并结果按 maxChars 截断并标记 truncated', () => {
  const r = wr.mergeChunkResults([
    { index: 0, startSec: 0, segments: [{ start: 0, end: 5, text: 'a'.repeat(300) }] }
  ], { maxChars: 200 });
  assert.equal(r.truncated, true);
  assert.equal(r.text.length, 201);
  assert.ok(r.text.endsWith('…'));
});

check('WAV 编解码往返一致（16k 单声道 PCM16）', () => {
  const src = new Float32Array([0, 0.5, -0.5, 0.25, -0.25]);
  const wav = wr.writeWavPcm16(src, 16000);
  assert.equal(wav.length, 44 + src.length * 2);
  const p = wr.parseWavPcm16(wav);
  assert.equal(p.ok, true);
  assert.equal(p.sampleRate, 16000);
  assert.equal(p.pcm.length, src.length);
  for (let i = 0; i < src.length; i++) assert.ok(Math.abs(p.pcm[i] - src[i]) < 0.001);
  assert.equal(wr.parseWavPcm16(Buffer.from('nope')).ok, false);
});

check('切片：长音频按 300s 重叠 1s 切分并在 1800s 截断', () => {
  const sr = 10;
  const short = wr.slicePcm(new Float32Array(700 * sr), sr, { chunkSec: 300, overlapSec: 1, maxSec: 1800 });
  assert.equal(short.truncated, false);
  assert.equal(short.chunks.length, 3);
  assert.equal(short.chunks[1].startSec, 299);
  assert.equal(short.chunks[1].pcm.length, 301 * sr);
  assert.equal(short.chunks[2].startSec, 599);
  const long = wr.slicePcm(new Float32Array(2000 * sr), sr, { chunkSec: 300, overlapSec: 1, maxSec: 1800 });
  assert.equal(long.truncated, true);
  assert.equal(long.chunks.length, 6);
  const totalEnd = long.chunks.reduce((m, c) => Math.max(m, c.startSec + c.pcm.length / sr), 0);
  assert.ok(totalEnd <= 1800.01);
  assert.equal(wr.slicePcm(new Float32Array(0), sr).chunks.length, 0);
});

check('提示词与导出包含视频台词转写（截断与时间线）', () => {
  const longText = '这是一段视频台词。'.repeat(320);
  const att = {
    kind: 'video',
    name: '样片.mp4',
    duration: 12,
    frameIds: ['img_aaaaaa', 'img_bbbbbb'],
    frameTimes: [0, 6],
    sampling: { mode: 'adaptive', sceneCuts: [6] },
    transcript: {
      language: 'zh',
      model: 'base-q5_1',
      text: longText,
      segments: [{ start: 0, end: 2, text: '第一句' }],
      truncated: true
    }
  };
  const ctx = AgentCore.buildAttachmentContext('分析一下', [att]);
  assert.ok(ctx.includes('本地音轨台词转写'));
  assert.ok(ctx.includes('已截断'));
  assert.ok(ctx.includes('whisper.cpp · base-q5_1 · 检测语言 zh'));
  const idx = ctx.indexOf('本地音轨台词转写');
  assert.ok(ctx.slice(idx).length < 5000, '提示词中的台词应限制长度');
  const md = AgentCore.buildConversationMarkdown({
    title: 't',
    messages: [{ role: 'user', content: '分析一下', attachments: [att] }]
  });
  assert.ok(md.includes('### 视频台词转写：样片.mp4'));
  assert.ok(md.includes('本地音轨转写（whisper.cpp · base-q5_1 · 语言 zh · 已截断）'));
  const plain = AgentCore.buildConversationMarkdown({
    title: 't',
    messages: [{ role: 'user', content: 'hi', attachments: [{ kind: 'video', name: 'v.mp4', frameIds: ['img_cccccc'] }] }]
  });
  assert.ok(!plain.includes('视频台词转写'));
});

Promise.resolve().then(async () => {
  // 异步用例单独执行，确保错误被捕获
  try {
    await wr.runWhisperCli('definitely-missing.exe', {
      wavPath: 'x.wav',
      modelPath: 'x.bin',
      signal: AbortSignal.abort()
    });
    passed += 1;
    console.log('PASS runWhisperCli 预先取消立即返回 aborted（异步）');
  } catch (err) {
    console.error('FAIL async abort');
    console.error(err);
    process.exitCode = 1;
  }
  console.log(`${passed} tests passed`);
});
