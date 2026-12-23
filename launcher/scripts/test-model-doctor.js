'use strict';

/**
 * model-doctor 单元测试
 *   node scripts/test-model-doctor.js
 *
 * 覆盖：GGUF v2/v3 头解析（全部 13 种 value type + 嵌套数组 + 超长字符串跨窗口跳读）、
 *       LFS 指针、非 GGUF 假文件、分片身份与缺失检测、Strata PLE 专属格式诊断、
 *       不支持架构、OOM、端口冲突、正常硬件适配建议。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Doc = require('../src/shared/model-doctor');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok - ${name}`);
  } catch (err) {
    console.error(`  FAIL - ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

/** 构造符合 GGUF 规范的测试 Buffer（支持 v2/v3 及全部 value type） */
function buildGguf({ version = 3, arch = 'qwen2', tensors = 12, kvs = null } = {}) {
  const chunks = [];
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
  const f32 = (n) => { const b = Buffer.alloc(4); b.writeFloatLE(n); return b; };
  const str = (s) => { const b = Buffer.from(String(s), 'utf8'); return Buffer.concat([u64(b.length), b]); };

  const list = kvs || [
    ['general.architecture', 8, arch],
    ['general.name', 8, 'UnitTest Model'],
    ['general.file_type', 4, 15],
    ['general.context_test', 10, 32768]
  ];

  for (const [key, type, val] of list) {
    chunks.push(str(key), u32(type));
    if (type === 8) chunks.push(str(val));
    else if (type === 0 || type === 1 || type === 7) chunks.push(Buffer.from([val ? 1 : 0]));
    else if (type === 2) { const b = Buffer.alloc(2); b.writeUInt16LE(val); chunks.push(b); }
    else if (type === 3) { const b = Buffer.alloc(2); b.writeInt16LE(val); chunks.push(b); }
    else if (type === 4) chunks.push(u32(val));
    else if (type === 5) { const b = Buffer.alloc(4); b.writeInt32LE(val); chunks.push(b); }
    else if (type === 6) chunks.push(f32(val));
    else if (type === 10 || type === 11) chunks.push(u64(val));
    else if (type === 12) { const b = Buffer.alloc(8); b.writeDoubleLE(val); chunks.push(b); }
    else if (type === 9) {
      const [subType, arr] = val;
      chunks.push(u32(subType), u64(arr.length));
      for (const item of arr) {
        if (subType === 8) chunks.push(str(item));
        else if (subType === 4) chunks.push(u32(item));
        else if (subType === 6) chunks.push(f32(item));
        else if (subType === 9) {
          // 二维数组 [subType2, items]
          const [s2, items] = item;
          chunks.push(u32(s2), u64(items.length));
          for (const x of items) chunks.push(u32(x));
        }
      }
    }
  }

  const header =
    version === 3
      ? Buffer.concat([Buffer.from('GGUF'), u32(3), u64(tensors), u64(list.length)])
      : Buffer.concat([Buffer.from('GGUF'), u32(2), (() => { const b = Buffer.alloc(4); b.writeUInt32LE(tensors); return b; })(), (() => { const b = Buffer.alloc(4); b.writeUInt32LE(list.length); return b; })()]);
  return Buffer.concat([header, ...chunks]);
}

test('parseGgufHeaderBuffer：v3 基本 KV 解析正确', () => {
  const h = Doc.parseGgufHeaderBuffer(buildGguf({ arch: 'qwen3', tensors: 339 }));
  assert.equal(h.ok, true);
  assert.equal(h.version, 3);
  assert.equal(h.tensorCount, 339);
  assert.equal(h.architecture, 'qwen3');
  assert.equal(h.name, 'UnitTest Model');
  assert.equal(h.quantLabel, 'Q4_K_M');
  assert.equal(h.scalarKV['general.context_test'], 32768);
});

test('parseGgufHeaderBuffer：v2 头部（u32 计数）与 13 种类型、嵌套数组、长字符串安全跳读', () => {
  const bigStr = 'x'.repeat(5000);
  const h = Doc.parseGgufHeaderBuffer(
    buildGguf({
      version: 2,
      arch: 'llama',
      kvs: [
        ['t.u8', 0, 255],
        ['t.i8', 1, 7],
        ['t.u16', 2, 65535],
        ['t.i16', 3, 32000],
        ['t.u32', 4, 123456],
        ['t.i32', 5, -123],
        ['t.f32', 6, 0.25],
        ['t.bool', 7, 1],
        ['t.str', 8, 'ok'],
        ['t.arr_str', 9, [8, ['alpha', 'beta', 'gamma']]],
        ['t.arr_num', 9, [4, [1, 2, 3, 4, 5]]],
        ['t.arr_2d', 9, [9, [[4, [9, 8, 7]], [4, [6, 5]]]]],
        ['t.u64', 10, 123456789],
        ['t.i64', 11, 987654321],
        ['t.f64', 12, 1.125],
        ['tokenizer.ggml.tokens', 9, [8, Array.from({ length: 300 }, (_, i) => `tok_${i}_` + bigStr)]],
        ['general.architecture', 8, 'llama'],
        ['general.name', 8, 'AfterHugeArray']
      ]
    })
  );
  assert.equal(h.ok, true, h.error);
  assert.equal(h.architecture, 'llama');
  assert.equal(h.name, 'AfterHugeArray', '跳过超长字符串数组后仍能读到后面的 general.name');
  assert.equal(h.scalarKV['t.str'], 'ok');
  assert.equal(h.scalarKV['t.u64'], 123456789);
});

test('readGgufHeaderFile：真实落盘文件跨 1MB 窗口读取正确', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gguf-doctor-test-'));
  try {
    // 在文件头里插入 2.5MB 的 tokenizer 字符串数组，确保跨越 1MB 窗口边界
    const arr = Array.from({ length: 900 }, (_, i) => `token_${i}_` + '汉'.repeat(300));
    const buf = buildGguf({
      kvs: [
        ['tokenizer.ggml.tokens', 9, [8, arr]],
        ['general.architecture', 8, 'qwen4exp'],
        ['general.name', 8, 'CrossWindow'],
        ['general.file_type', 4, 15]
      ]
    });
    const file = path.join(dir, 'cross-window-Q4_K_M.gguf');
    fs.writeFileSync(file, buf);
    const h = Doc.readGgufHeaderFile(file);
    assert.equal(h.ok, true, h.error);
    assert.equal(h.architecture, 'qwen4exp');
    assert.equal(h.name, 'CrossWindow');
    assert.equal(h.fileSize, buf.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('LFS 指针与非 GGUF 全零假文件识别', () => {
  const lfs = Buffer.from('version https://git-lfs.github.com/spec/v1\noid sha256:abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890\nsize 11520226288\n');
  const r1 = Doc.parseGgufHeaderBuffer(lfs);
  assert.equal(r1.ok, false);
  assert.equal(r1.kind, 'lfs-pointer');
  assert.equal(r1.lfsSize, 11520226288);

  const zero = Doc.parseGgufHeaderBuffer(Buffer.alloc(1024, 0));
  assert.equal(zero.ok, false);
  assert.equal(zero.kind, 'bad-magic');
});

test('分片解析与缺失检查、非首分片识别', () => {
  assert.deepEqual(Doc.parseShardName('Foo-Q4_K_M-00002-of-00003.gguf'), { isShard: true, index: 2, total: 3 });
  assert.equal(Doc.isNonStandaloneFileName('Foo-00002-of-00002.gguf'), true);
  assert.equal(Doc.isNonStandaloneFileName('Foo-00001-of-00002.gguf'), false);
  assert.equal(Doc.isNonStandaloneFileName('mmproj-F16.gguf'), true);
  const chk = Doc.checkShards('Foo-Q4_K_M-00001-of-00003.gguf', ['Foo-Q4_K_M-00001-of-00003.gguf', 'Foo-Q4_K_M-00003-of-00003.gguf']);
  assert.equal(chk.allPresent, false);
  assert.deepEqual(chk.missing, [2]);
});

const SUP = new Set(['llama', 'qwen2', 'qwen3', 'qwen4', 'qwen4exp', 'qwen4exp_ple']);

test('Strata PLE 专用格式诊断：给出 strata-ple 根因与替代下载建议，不误判为下载损坏', () => {
  const header = {
    ok: true,
    kind: 'gguf',
    version: 3,
    tensorCount: 1,
    kvCount: 7,
    architecture: 'strata-ple',
    name: 'Qwen4-35B-A3B PLE (IQ4_NL)',
    quantLabel: '',
    fileType: null,
    extra: { isStrataPle: true, pleSource: 'qwen4_bf16' }
  };
  const logs = "0.03.123 E llama_model_load: error loading model: unknown model architecture: 'strata-ple'\n0.03.200 E model name=Qwen4-35B-A3B-PLE-Q4 failed to load";
  const r = Doc.buildDiagnosis({
    modelId: 'Qwen4-35B-A3B-PLE-Q4',
    fileName: 'Qwen4-35B-A3B-PLE-Q4.gguf',
    fileSize: 11520226288,
    header,
    shardCheck: { isShard: false },
    logsText: logs,
    supportedArchs: SUP,
    hardware: { gpuName: 'Intel(R) Arc(TM) A770 Graphics', vramTotalMiB: 16258, vramFreeMiB: 15488, ramTotalBytes: 32 * 1073741824 }
  });
  assert.equal(r.severity, 'error');
  assert.equal(r.rootCauseCode, 'STRATA_PLE_SPECIAL');
  assert.ok(r.verdict.includes('Strata'));
  assert.ok(r.reasons.some((x) => x.includes('不是下载损坏')));
  assert.ok(r.fixes.some((f) => f.act === 'open-online-search' && f.primary));
  const md = Doc.diagnosisToMarkdown(r);
  assert.ok(md.includes("unknown model architecture: 'strata-ple'"));
});

test('分片不全与 OOM 日志诊断', () => {
  const h = { ok: true, kind: 'gguf', version: 3, tensorCount: 100, kvCount: 30, architecture: 'llama', quantLabel: 'Q4_K_M', extra: {} };
  const shardMissing = Doc.buildDiagnosis({
    modelId: 'Foo-00001-of-00003',
    fileName: 'Foo-00001-of-00003.gguf',
    header: h,
    shardCheck: Doc.checkShards('Foo-00001-of-00003.gguf', ['Foo-00001-of-00003.gguf']),
    supportedArchs: SUP
  });
  assert.equal(shardMissing.rootCauseCode, 'SHARD_INCOMPLETE');
  assert.deepEqual(shardMissing.reasons, ['缺失分片编号：#2、#3（共缺 2 片）。']);

  const oom = Doc.buildDiagnosis({
    modelId: 'llama-big',
    fileName: 'llama-big-Q8_0.gguf',
    fileSize: 40 * 1073741824,
    header: h,
    shardCheck: { isShard: false },
    logsText: 'ggml_backend_cuda_buffer_type_alloc_buffer: allocating 38000 MiB ... failed: out of memory\nllama_model_load: error loading model',
    supportedArchs: SUP,
    hardware: { gpuName: 'Test GPU', vramTotalMiB: 16258, ramTotalBytes: 32 * 1073741824 }
  });
  assert.equal(oom.rootCauseCode, 'OUT_OF_MEMORY');
  assert.ok(oom.fixes.some((f) => f.act === 'adjust-inference'));
});

test('正常兼容模型体检通过并给出显存评估', () => {
  const h = { ok: true, kind: 'gguf', version: 3, tensorCount: 290, kvCount: 30, architecture: 'qwen2', quantLabel: 'Q4_K_M', extra: {} };
  const r = Doc.buildDiagnosis({
    modelId: 'qwen-7b',
    fileName: 'qwen-7b-Q4_K_M.gguf',
    fileSize: 4.7 * 1073741824,
    header: h,
    shardCheck: { isShard: false },
    supportedArchs: SUP,
    hardware: { gpuName: 'Intel(R) Arc(TM) A770 Graphics', vramTotalMiB: 16258, ramTotalBytes: 32 * 1073741824 }
  });
  assert.equal(r.severity, 'ok');
  assert.equal(r.rootCauseCode, 'OK');
  assert.ok(r.facts.some((f) => f.label === '显存适配评估'));
});

test('跨 1MB 窗口边界的字符串值不抛 EOF、不串字节（readBytes 回归）', () => {
  const WIN = 1024 * 1024;
  // 96 + padLen 是 general.architecture 值起始偏移；令值为 8 字节 qwen4exp 且起点 = WIN - 5，恰好跨窗口
  const padLen = WIN - 5 - 96;
  const buf = buildGguf({
    arch: 'qwen4exp',
    kvs: [
      ['general.pad', 8, 'x'.repeat(padLen)],
      ['general.architecture', 8, 'qwen4exp'],
      ['general.name', 8, 'CrossWindowBoundary模型']
    ]
  });
  const tmp = path.join(os.tmpdir(), `gguf-cross-win-${process.pid}-${Date.now()}.gguf`);
  try {
    fs.writeFileSync(tmp, buf);
    const h = Doc.readGgufHeaderFile(tmp);
    assert.equal(h.ok, true, h.error || 'should parse');
    assert.equal(h.architecture, 'qwen4exp');
    assert.equal(h.name, 'CrossWindowBoundary模型');
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
});

test('大词表字符串数组跳读后紧随的架构字段跨窗口仍精确解析', () => {
  const tokens = Array.from({ length: 30000 }, (_, i) => (i % 7 === 0 ? '中文token' + i : 'tok_' + i));
  const base = buildGguf({
    arch: 'qwen4exp',
    kvs: [
      ['tokenizer.ggml.tokens', 9, [8, tokens]],
      ['general.architecture', 8, 'qwen4exp']
    ]
  });
  // 将数组大小微调使其尾部恰跨 1MB 边界：在数组后放一个变长说明字符串，直接测真实字节流任意偏移
  for (let extra = 0; extra < 64; extra += 1) {
    const buf = buildGguf({
      arch: 'qwen4exp',
      kvs: [
        ['tokenizer.ggml.tokens', 9, [8, tokens]],
        ['tokenizer.ggml.model', 8, 'g'.repeat(extra)],
        ['general.architecture', 8, 'qwen4exp']
      ]
    });
    const tmp = path.join(os.tmpdir(), `gguf-arr-win-${process.pid}-${extra}.gguf`);
    try {
      fs.writeFileSync(tmp, buf);
      const h = Doc.readGgufHeaderFile(tmp);
      assert.equal(h.ok, true, `extra=${extra}: ${h.error}`);
      assert.equal(h.architecture, 'qwen4exp');
    } finally {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }
  assert.ok(base.length > 0);
});

test('general.chat_template 长字符串跨窗口截断保留且不丢后续字段', () => {
  const WIN = 1024 * 1024;
  const tplLen = 5000;
  // header(24) + key("general.chat_template"=22 -> 8+22+4=34) + strlen(8) = 66 → 值起点 = 66
  // 让模板末尾跨界：pad 放在模板之后，改让模板起点 = WIN - 4900（4900 < 5000，值跨界且触发 readBytes(512) 后跳读）
  const tplStart = WIN - 4900;
  const padLen = tplStart - (24 + (8 + 16 + 4 + 8) + (8 + 16 + 4 + 8 + 8));
  const buf = buildGguf({
    arch: 'qwen4exp',
    kvs: [
      ['general.pad', 8, 'y'.repeat(Math.max(0, padLen))],
      ['general.chat_template', 8, 'T'.repeat(tplLen)],
      ['general.architecture', 8, 'qwen4exp']
    ]
  });
  const tmp = path.join(os.tmpdir(), `gguf-tpl-win-${process.pid}.gguf`);
  try {
    fs.writeFileSync(tmp, buf);
    const h = Doc.readGgufHeaderFile(tmp);
    assert.equal(h.ok, true, h.error || 'should parse');
    assert.equal(h.architecture, 'qwen4exp');
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
});

test('多模型 router 日志中 A 模型的子进程报错不会误判到 B 模型头上', () => {
  const h = { ok: true, kind: 'gguf', version: 3, tensorCount: 911, kvCount: 40, architecture: 'qwen4exp', quantLabel: 'Q4_K_M', extra: {} };
  const logs = [
    "[10:00:20] load: spawning server instance with name=BrokenModel on port 55823",
    "[10:00:21] [55823] I load_model: loading model 'D:\\Model\\BrokenModel.gguf'",
    "[10:00:28] [55823] E llama_model_load: error loading model: unknown model architecture: 'strata-ple'",
    "[10:00:28] [55823] E llama_model_load_from_file_impl: failed to load model",
    "[10:54:42] load: spawning server instance with name=Q4_K_M on port 64184",
    "[10:54:43] [64184] I load_model: loading model 'D:\\Model\\Q4_K_M\\Foo-00001-of-00002.gguf'",
    "[10:56:07] [64184] I srv load_model: model loaded"
  ].join('\n');
  const rB = Doc.buildDiagnosis({
    modelId: 'Q4_K_M',
    fileName: 'Foo-00001-of-00002.gguf',
    fileSize: 35 * 1073741824,
    header: h,
    shardCheck: { isShard: true, index: 1, total: 2, missing: [], allPresent: true },
    logsText: logs,
    supportedArchs: SUP,
    modelStatus: 'loaded'
  });
  assert.equal(rB.rootCauseCode, 'OK');
  assert.equal(rB.logEvidence.length, 0);

  const rA = Doc.buildDiagnosis({
    modelId: 'BrokenModel',
    fileName: 'BrokenModel.gguf',
    fileSize: 11 * 1073741824,
    header: h,
    shardCheck: { isShard: false },
    logsText: logs,
    supportedArchs: SUP,
    modelStatus: 'failed'
  });
  assert.equal(rA.logEvidence.length > 0, true);
});

console.log(`\n${passed} passed${process.exitCode ? ' (with failures)' : ''}`);
