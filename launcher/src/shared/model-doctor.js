'use strict';

/**
 * 模型智能诊断核心（纯 Node 模块，无 Electron 依赖，便于单元测试与主进程复用）
 *
 * 能力：
 *   1. GGUF 头解析：严格按 GGUF 规范步进全部 13 种 value type（含嵌套数组与超长字符串安全跳过），
 *      支持本地文件句柄窗口读取与远程预检 Buffer 解析（无需把 GB 级模型读入内存）。
 *   2. 运行时支持架构检测：结合内置已知架构白名单与本地 llama.dll 字符串表交叉验证。
 *   3. 日志错误归因：识别架构不支持、显存不足、文件缺失/非 GGUF/LFS 指针、分片缺失、端口占用等。
 *   4. 人话诊断报告：输出根因结论、证据事实、修复动作与 Markdown 摘要，供 UI 与智能体共同消费。
 */

const fs = require('node:fs');
const path = require('node:path');

const TYPE_SIZE = {
  0: 1, // UINT8
  1: 1, // INT8
  2: 2, // UINT16
  3: 2, // INT16
  4: 4, // UINT32
  5: 4, // INT32
  6: 4, // FLOAT32
  7: 1, // BOOL
  10: 8, // UINT64
  11: 8, // INT64
  12: 8 // FLOAT64
};

const FILE_TYPE_LABELS = {
  0: 'F32',
  1: 'F16',
  2: 'Q4_0',
  3: 'Q4_1',
  6: 'Q5_0',
  7: 'Q5_1',
  8: 'Q8_0',
  10: 'Q2_K',
  11: 'Q3_K_S',
  12: 'Q3_K_M',
  13: 'Q3_K_L',
  14: 'Q4_K_S',
  15: 'Q4_K_M',
  16: 'Q5_K_S',
  17: 'Q5_K_M',
  18: 'Q6_K',
  19: 'IQ2_XXS',
  20: 'IQ2_XS',
  21: 'Q2_K_S',
  22: 'IQ3_XS',
  23: 'IQ3_XXS',
  24: 'IQ1_S',
  25: 'IQ4_NL',
  26: 'IQ3_S',
  27: 'IQ3_M',
  28: 'IQ2_S',
  29: 'IQ2_M',
  30: 'IQ4_XS',
  31: 'IQ1_M',
  32: 'BF16',
  33: 'IQ4_XS',
  34: 'IQ1_S'
};

/** llama.cpp b13xxx 系列已知支持的 GGUF 架构名（用于与本地二进制实际字符串取交集） */
const KNOWN_ARCHITECTURES = [
  'aquila', 'arctic', 'arwkv7', 'baichuan', 'bailingmoe', 'bailingmoe2', 'bert', 'bloom', 'chameleon',
  'chatglm', 'codeshell', 'codegemma', 'cohere2', 'command-r', 'dbrx', 'deepseek', 'deepseek2', 'deepseek2ocr',
  'deepseek32', 'dots1', 'dream', 'ernie4-5', 'ernie4-5-moe', 'exaone', 'exaone4', 'falcon', 'falcon-h1',
  'gemma', 'gemma2', 'gemma3', 'gemma3n', 'gemma4', 'glm4', 'glm4moe', 'gpt2', 'gptj', 'gptneox', 'granite',
  'granite-moe', 'granitehybrid', 'granitevision', 'grok-2', 'hunyuan-dense', 'hunyuan-moe', 'hunyuan-vl',
  'internlm2', 'internlm3', 'iquestcoder', 'jamba', 'jais', 'kanana2', 'lfm2', 'lfm2moe', 'llama', 'llama4',
  'maincoder', 'mamba', 'mamba2', 'mellum', 'minimax-m2', 'ministral3', 'mistral', 'mistral3', 'mistral4',
  'mixtral', 'mpt', 'nemotron-h', 'nemotron-h-moe', 'olmo', 'olmo2', 'olmo3', 'openai-moe', 'openelm', 'orion',
  'paddleocr', 'phi2', 'phi3', 'phimoe', 'phimoe', 'plamo', 'plamo2', 'plamo3', 'qwen', 'qwen2', 'qwen2moe',
  'qwen2vl', 'qwen2vlmoe', 'qwen3', 'qwen3moe', 'qwen3next', 'qwen35', 'qwen35moe', 'qwen3tts', 'qwen3vl',
  'qwen3vlmoe', 'qwen4', 'qwen4exp', 'rwkv6', 'rwkv6qwen2', 'rwkv7', 'seed-oss', 'smallthinker',
  'smollm3', 'solar-open', 'starcoder2', 'stablelm2', 'step35', 'talkie', 't5', 't5encoder', 'xverse'
];

function toSafeNum(v) {
  if (typeof v === 'bigint') {
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) return Number.MAX_SAFE_INTEGER;
    if (v < -BigInt(Number.MAX_SAFE_INTEGER)) return -Number.MAX_SAFE_INTEGER;
    return Number(v);
  }
  return Number(v);
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '未知';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${units[i]}`;
}

function readScalarFromBuf(buf, pos, type) {
  switch (type) {
    case 0: return buf.readUInt8(pos);
    case 1: return buf.readInt8(pos);
    case 2: return buf.readUInt16LE(pos);
    case 3: return buf.readInt16LE(pos);
    case 4: return buf.readUInt32LE(pos);
    case 5: return buf.readInt32LE(pos);
    case 6: return buf.readFloatLE(pos);
    case 7: return buf.readUInt8(pos) !== 0;
    case 10: return toSafeNum(buf.readBigUInt64LE(pos));
    case 11: return toSafeNum(buf.readBigInt64LE(pos));
    case 12: return buf.readDoubleLE(pos);
    default: throw new Error(`未知的 GGUF value type：${type}`);
  }
}

/**
 * 在内存 Buffer 上解析 GGUF 头（用于远程 Range 预检与单元测试）
 * 若数据不足以读完某个字符串/数组，安全截断返回已读到的 KV，绝不抛 RangeError 崩溃。
 */
function parseGgufHeaderBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) {
    return { ok: false, kind: buf && buf.length > 0 ? 'truncated' : 'empty', error: '文件内容过短，不足 GGUF 文件头（至少 16 字节）' };
  }
  // LFS 指针文件检测（纯文本指针）
  const headText = buf.subarray(0, Math.min(512, buf.length)).toString('utf8');
  if (/^version\s+https:\/\/git-lfs\.github\.com\/spec\/v1/m.test(headText)) {
    const oidMatch = headText.match(/oid\s+sha256:([0-9a-f]{12,64})/i);
    const sizeMatch = headText.match(/size\s+(\d+)/i);
    return {
      ok: false,
      kind: 'lfs-pointer',
      error: '这是一个 Git LFS 指针文件，而不是真正的模型权重（只有一百多字节文本）',
      lfsOid: oidMatch ? oidMatch[1] : '',
      lfsSize: sizeMatch ? Number(sizeMatch[1]) : 0
    };
  }
  if (buf.subarray(0, 4).toString('ascii') !== 'GGUF') {
    return { ok: false, kind: 'bad-magic', error: '文件头不是 GGUF 标识（magic 校验失败），可能是未下载完整、文件损坏或不是 GGUF 格式' };
  }
  const version = buf.readUInt32LE(4);
  if (version < 2 || version > 3) {
    return { ok: false, kind: 'unsupported-version', version, error: `不支持的 GGUF 版本 v${version}（当前支持 v2 / v3）` };
  }
  let pos = 8;
  let tensorCount = 0;
  let kvCount = 0;
  if (version === 3) {
    if (buf.length < 24) return { ok: false, kind: 'truncated', error: 'GGUF v3 头部不完整' };
    tensorCount = toSafeNum(buf.readBigUInt64LE(pos));
    pos += 8;
    kvCount = toSafeNum(buf.readBigUInt64LE(pos));
    pos += 8;
  } else {
    tensorCount = buf.readUInt32LE(pos);
    pos += 4;
    kvCount = buf.readUInt32LE(pos);
    pos += 4;
  }

  const meta = {};
  const scalarKV = {};

  function skipBytes(n) {
    pos += n;
  }

  function readStr(maxKeep = 512) {
    if (pos + 8 > buf.length) throw new Error('EOF_STR_LEN');
    const len = toSafeNum(buf.readBigUInt64LE(pos));
    pos += 8;
    const avail = Math.max(0, Math.min(len, buf.length - pos));
    const keep = Math.min(avail, maxKeep);
    const s = buf.toString('utf8', pos, pos + keep);
    pos += len;
    return { value: s, full: pos <= buf.length, truncatedByCap: len > maxKeep };
  }

  function skipValue(type, depth = 0) {
    if (type === 8) {
      skipStrOnly();
      return;
    }
    if (type === 9) {
      if (depth > 4) throw new Error('ARRAY_DEPTH');
      if (pos + 12 > buf.length) throw new Error('EOF_ARR_HEAD');
      const sub = buf.readUInt32LE(pos);
      pos += 4;
      const cnt = toSafeNum(buf.readBigUInt64LE(pos));
      pos += 8;
      if (TYPE_SIZE[sub]) {
        pos += TYPE_SIZE[sub] * cnt;
      } else {
        for (let i = 0; i < cnt; i++) {
          skipValue(sub, depth + 1);
          if (pos > buf.length) break;
        }
      }
      return;
    }
    if (!TYPE_SIZE[type]) throw new Error(`UNKNOWN_TYPE_${type}`);
    pos += TYPE_SIZE[type];
  }

  function skipStrOnly() {
    if (pos + 8 > buf.length) throw new Error('EOF_STR_SKIP');
    const len = toSafeNum(buf.readBigUInt64LE(pos));
    pos += 8 + len;
  }

  let truncated = false;
  const totalKvs = Math.min(kvCount, 20000);
  for (let i = 0; i < totalKvs; i++) {
    try {
      const { value: key, full } = readStr(256);
      if (!full) {
        truncated = true;
        break;
      }
      if (pos + 4 > buf.length) {
        truncated = true;
        break;
      }
      const type = buf.readUInt32LE(pos);
      pos += 4;
      const keepKey =
        key.startsWith('general.') ||
        key.startsWith('strata.') ||
        /ple\./i.test(key) ||
        key.endsWith('block_count') ||
        key.endsWith('context_length') ||
        key.endsWith('embedding_length') ||
        key.endsWith('expert_count') ||
        key.endsWith('expert_used_count');
      if (type === 8) {
        const { value } = readStr(keepKey ? 1024 : 256);
        if (!key.startsWith('tokenizer.')) scalarKV[key] = value;
      } else if (type === 9) {
        if (pos + 12 > buf.length) {
          truncated = true;
          break;
        }
        const sub = buf.readUInt32LE(pos);
        const cntPos = pos + 4;
        const cnt = toSafeNum(buf.readBigUInt64LE(cntPos));
        if (keepKey) scalarKV[`${key}.__array`] = { elemType: sub, length: cnt };
        skipValue(9, 0);
      } else {
        const sz = TYPE_SIZE[type];
        if (!sz) throw new Error(`UNKNOWN_TYPE_${type}`);
        if (pos + sz > buf.length) {
          truncated = true;
          break;
        }
        if (keepKey || (type !== 9 && !key.startsWith('tokenizer.'))) {
          const val = readScalarFromBuf(buf, pos, type);
          scalarKV[key] = val;
        }
        pos += sz;
      }
    } catch (err) {
      truncated = true;
      break;
    }
  }

  const arch = typeof scalarKV['general.architecture'] === 'string' ? scalarKV['general.architecture'] : '';
  const fileType = typeof scalarKV['general.file_type'] === 'number' ? scalarKV['general.file_type'] : null;
  return {
    ok: true,
    kind: 'gguf',
    version,
    tensorCount,
    kvCount,
    parsedKvCount: Object.keys(scalarKV).length,
    truncated,
    architecture: arch,
    name: scalarKV['general.name'] || '',
    sizeLabel: scalarKV['general.size_label'] || '',
    fileType,
    quantLabel: fileType != null ? FILE_TYPE_LABELS[fileType] || `type #${fileType}` : '',
    kvKeysPreview: Object.keys(scalarKV).slice(0, 30),
    scalarKV,
    extra: {
      isStrataPle:
        arch === 'strata-ple' ||
        typeof scalarKV['strata.ple.source'] === 'string' ||
        Object.keys(scalarKV).some((k) => /qwen4exp\.ple\.|strata\.ple\./.test(k)),
      pleSource: scalarKV['strata.ple.source'] || '',
      blockCount: scalarKV['general.block_count'] || (arch && scalarKV[`${arch}.block_count`]) || 0,
      contextLength: (arch && scalarKV[`${arch}.context_length`]) || 0
    }
  };
}

/**
 * 从本地 GGUF 文件读取头部 KV（文件游标 + 1MB 窗口缓存 + 按需跳读，内存占用恒定）
 */
function readGgufHeaderFile(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    return { ok: false, kind: 'missing', error: `找不到模型文件：${filePath}（${err.code || err.message}）` };
  }
  if (!stat.isFile()) return { ok: false, kind: 'missing', error: '路径不是文件' };

  let fd = null;
  const WIN = 1024 * 1024;
  let winStart = -1;
  let winBuf = null;
  let pos = 0;

  function ensure(posNeeded) {
    if (winBuf && posNeeded >= winStart && posNeeded < winStart + winBuf.length) return;
    const toRead = Math.min(WIN, Math.max(0, stat.size - posNeeded));
    if (toRead <= 0) throw new Error('EOF');
    winBuf = Buffer.alloc(toRead);
    const bytesRead = fs.readSync(fd, winBuf, 0, toRead, posNeeded);
    if (bytesRead <= 0) throw new Error('EOF');
    winStart = posNeeded;
    if (bytesRead < toRead) winBuf = winBuf.subarray(0, bytesRead);
  }

  function readBytes(n) {
    if (n <= 0) return Buffer.alloc(0);
    if (n > stat.size || pos + n > stat.size) throw new Error('EOF');
    if (n <= WIN) {
      ensure(pos);
      const avail = winStart + winBuf.length - pos;
      if (avail >= n) {
        const out = winBuf.subarray(pos - winStart, pos - winStart + n);
        pos += n;
        return out;
      }
    }
    // 跨窗口或大块读取：直接按文件绝对偏移从 fd 精确读取（不依赖窗口偏移，杜绝 pos 二次前移错位）
    const out = Buffer.alloc(n);
    let off = 0;
    while (off < n) {
      const r = fs.readSync(fd, out, off, n - off, pos + off);
      if (r <= 0) throw new Error('EOF');
      off += r;
    }
    pos += n;
    return out;
  }

  function skip(n) {
    pos += n;
  }

  function readU64() {
    const b = readBytes(8);
    return toSafeNum(b.readBigUInt64LE(0));
  }

  function readU32() {
    return readBytes(4).readUInt32LE(0);
  }

  function readStr(keepLimit = 1024) {
    const len = readU64();
    if (len <= keepLimit) {
      const s = readBytes(len).toString('utf8');
      return { value: s, arrayLen: null };
    }
    // 长字符串（如 chat_template）只保留前若干字节并跳过其余，或直接跳过键值
    const prefix = readBytes(Math.min(keepLimit, 512)).toString('utf8');
    skip(len - Math.min(keepLimit, 512));
    return { value: prefix, truncated: true, length: len };
  }

  function skipValue(type, depth = 0) {
    if (type === 8) {
      const len = readU64();
      skip(len);
      return;
    }
    if (type === 9) {
      if (depth > 6) throw new Error('数组嵌套层级异常');
      const sub = readU32();
      const cnt = readU64();
      if (TYPE_SIZE[sub]) {
        skip(TYPE_SIZE[sub] * cnt);
      } else {
        for (let i = 0; i < cnt; i++) skipValue(sub, depth + 1);
      }
      return;
    }
    const sz = TYPE_SIZE[type];
    if (!sz) throw new Error(`未知的 GGUF value type：${type}`);
    skip(sz);
  }

  try {
    fd = fs.openSync(filePath, 'r');
    const head = readBytes(16);
    if (head.length < 16) return { ok: false, kind: 'truncated', fileSize: stat.size, error: '文件不足 16 字节，不是完整的 GGUF 文件（可能是 0 字节占位或未下载完成）' };
    if (head.subarray(0, 4).toString('ascii') !== 'GGUF') {
      return parseGgufHeaderBuffer(Buffer.concat([head, readBytes(Math.min(4096, Math.max(0, stat.size - 16)))]));
    }
    const version = head.readUInt32LE(4);
    let tensorCount = 0;
    let kvCount = 0;
    if (version === 3) {
      tensorCount = toSafeNum(head.readBigUInt64LE(8));
      kvCount = readU64();
    } else if (version === 2) {
      tensorCount = head.readUInt32LE(8);
      kvCount = head.readUInt32LE(12);
    } else {
      return { ok: false, kind: 'unsupported-version', version, fileSize: stat.size, error: `不支持的 GGUF 版本 v${version}` };
    }

    const scalarKV = {};
    let chatTemplate = '';
    let chatTemplateTruncated = false;
    const total = Math.min(kvCount, 20000);
    for (let i = 0; i < total; i++) {
      const key = readStr(256).value;
      const type = readU32();
      const isTemplateKey = key === 'tokenizer.chat_template' || key === 'tokenizer.ggml.chat_template';
      const keepKey =
        isTemplateKey ||
        key.startsWith('general.') ||
        key.startsWith('strata.') ||
        /ple\./i.test(key) ||
        key.endsWith('block_count') ||
        key.endsWith('context_length');
      if (type === 8) {
        const r = readStr(isTemplateKey ? 65536 : keepKey ? 1024 : 32);
        if (isTemplateKey) {
          if (!r.truncated) chatTemplate = r.value;
          else chatTemplateTruncated = true;
        } else if (keepKey && !r.truncated) {
          scalarKV[key] = r.value;
        }
      } else if (type === 9) {
        const sub = readU32();
        const cnt = readU64();
        if (keepKey) scalarKV[`${key}.__array`] = { elemType: sub, length: cnt };
        skipValueArrayRest(sub, cnt);
      } else {
        const sz = TYPE_SIZE[type];
        if (!sz) throw new Error(`未知类型 ${type}（key=${key}）`);
        if (keepKey) {
          const b = readBytes(sz);
          scalarKV[key] = readScalarFromBuf(b, 0, type);
        } else {
          skip(sz);
        }
      }
    }

    function skipValueArrayRest(sub, cnt) {
      if (TYPE_SIZE[sub]) skip(TYPE_SIZE[sub] * cnt);
      else for (let j = 0; j < cnt; j++) skipValue(sub, 1);
    }

    const arch = typeof scalarKV['general.architecture'] === 'string' ? scalarKV['general.architecture'] : '';
    const fileType = typeof scalarKV['general.file_type'] === 'number' ? scalarKV['general.file_type'] : null;
    return {
      ok: true,
      kind: 'gguf',
      version,
      tensorCount,
      kvCount,
      architecture: arch,
      name: scalarKV['general.name'] || '',
      sizeLabel: scalarKV['general.size_label'] || '',
      fileType,
      quantLabel: fileType != null ? FILE_TYPE_LABELS[fileType] || `type #${fileType}` : '',
      scalarKV,
      extra: {
        isStrataPle:
          arch === 'strata-ple' ||
          typeof scalarKV['strata.ple.source'] === 'string' ||
          Object.keys(scalarKV).some((k) => /qwen4exp\.ple\.|strata\.ple\./.test(k)),
        pleSource: scalarKV['strata.ple.source'] || '',
        blockCount: (arch && scalarKV[`${arch}.block_count`]) || 0,
        contextLength: (arch && scalarKV[`${arch}.context_length`]) || 0,
        chatTemplate,
        chatTemplateTruncated
      },
      fileSize: stat.size
    };
  } catch (err) {
    return { ok: false, kind: 'parse-error', fileSize: stat.size, error: `GGUF 头解析中断：${err.message}` };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* 忽略 */
      }
    }
  }
}

function parseShardName(fileName) {
  const m = /^(.+)-(\d{5})-of-(\d{5})\.gguf$/i.exec(String(fileName || ''));
  if (!m) return { isShard: false, index: 1, total: 1 };
  return { isShard: true, index: Number(m[2]), total: Number(m[3]) };
}

/** 判断该 GGUF 文件名是否属于「不可单独加载的非首分片 / 纯视觉投影」 */
function isNonStandaloneFileName(fileName) {
  const s = parseShardName(fileName);
  if (s.isShard && s.index > 1) return true;
  if (/^mmproj[-_.]/i.test(String(fileName || '')) || /[-_.]mmproj[-_.]/i.test(String(fileName || ''))) return true;
  return false;
}

/** 在目录文件列表里找出指定模型 id 对应的主 GGUF 文件（优先首分片） */
function resolveModelFiles(modelId, dirFiles) {
  const files = Array.isArray(dirFiles) ? dirFiles : [];
  const names = files.map((f) => (typeof f === 'string' ? f : f && f.name)).filter(Boolean);
  const exact = `${modelId}.gguf`;
  const lowerExact = exact.toLowerCase();
  const matches = names.filter((n) => {
    if (n.toLowerCase() === lowerExact) return true;
    if (n.replace(/\.gguf$/i, '') === modelId) return true;
    return false;
  });
  matches.sort((a, b) => {
    const sa = parseShardName(a);
    const sb = parseShardName(b);
    return (sa.index || 1) - (sb.index || 1);
  });
  return matches;
}

/** 检测分片完整性（基于目录中实际存在的 .gguf 文件名） */
function checkShards(fileName, dirFiles) {
  const s = parseShardName(fileName);
  if (!s.isShard) return { isShard: false, index: 1, total: 1, missing: [], allPresent: true };
  const names = (dirFiles || []).map((f) => (typeof f === 'string' ? f : f && f.name)).filter(Boolean);
  const lowerSet = new Set(names.map((n) => n.toLowerCase()));
  const prefix = s.isShard ? String(fileName).replace(/-\d{5}-of-\d{5}\.gguf$/i, '') : '';
  const totalDigits = (String(fileName).match(/-of-(\d{5})\.gguf$/i) || [null, '00001'])[1];
  const missing = [];
  for (let i = 1; i <= s.total; i++) {
    const expected = `${prefix}-${String(i).padStart(5, '0')}-of-${totalDigits}.gguf`.toLowerCase();
    if (!lowerSet.has(expected)) missing.push(i);
  }
  return { isShard: true, index: s.index, total: s.total, missing, allPresent: missing.length === 0 };
}

/** 从文本日志中提取模型加载/运行错误的证据 */
function extractLogFindings(logText, modelId = '') {
  const lines = String(logText || '').split(/\r?\n/);
  const findings = [];
  const push = (code, line, extra = {}) => {
    findings.push({ code, line: line.trim().slice(0, 320), ...extra });
  };
  const lowerModel = String(modelId || '').toLowerCase();
  // 先收集属于该模型的子进程端口标签（llama 子进程日志形如 `[64184] ... unknown model architecture`，行内不带模型名）
  const relatedPorts = new Set();
  if (lowerModel) {
    for (const raw of lines) {
      if (!raw || !raw.toLowerCase().includes(lowerModel)) continue;
      const tagMatches = raw.match(/\[(\d{4,5})\]/g) || [];
      for (const t of tagMatches) relatedPorts.add(t.slice(1, -1));
      const m = raw.match(/on port\s+(\d{2,5})/i);
      if (m) relatedPorts.add(m[1]);
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw) continue;
    const l = raw.toLowerCase();
    const tagMatch = raw.match(/\[(\d{4,5})\]/);
    const fromRelatedChild = !!(tagMatch && relatedPorts.has(tagMatch[1]));
    const isErrPattern = /unknown model architecture|error loading model|failed to load|out of memory|failed to allocate|vkAllocateMemory|EADDRINUSE|address already in use|bad magic|LFS/i.test(raw);
    // 带 [子进程端口] 标签的行只认本模型对应的端口（杜绝多模型路由下串台）；无端口标签的行兼容单进程直接加载日志
    const isRelated = !lowerModel || l.includes(lowerModel) || fromRelatedChild || (!tagMatch && isErrPattern);
    if (!isRelated) continue;

    let m = raw.match(/unknown model architecture:\s*'([^']+)'/i);
    if (m) {
      push('UNSUPPORTED_ARCH', raw, { architecture: m[1] });
      continue;
    }
    m = raw.match(/unknown model architecture:\s*([^\s,;'"]+)/i);
    if (m) {
      push('UNSUPPORTED_ARCH', raw, { architecture: m[1] });
      continue;
    }
    if (/llama_model_load:\s*error loading model/i.test(raw) || /failed to load model/i.test(raw) || /failed to load/i.test(l) && /model/i.test(l)) {
      push('MODEL_LOAD_FAIL', raw);
      continue;
    }
    if (/out of memory|cudaMalloc.*fail|failed to allocate|vkAllocateMemory|ggml_backend.*alloc.*fail|insufficient.*memory|cannot allocate/i.test(raw)) {
      push('OOM', raw);
      continue;
    }
    if (/EADDRINUSE|address already in use|failed to bind|couldn't bind|could not bind/i.test(raw)) {
      push('PORT_CONFLICT', raw);
      continue;
    }
    if (/ENOENT|No such file or directory|does not exist|cannot open file|failed to open/i.test(raw)) {
      push('FILE_MISSING', raw);
      continue;
    }
    if (/git-lfs|LFS pointer|bad magic|invalid magic|GGUF.*magic|magic.*invalid/i.test(raw)) {
      push('BAD_MAGIC', raw);
      continue;
    }
    if (/split|shard|part\s+\d|could not find.*gguf|missing.*part/i.test(l) && /gguf|shard|split/i.test(l) && /error|fail|not found|could not/i.test(l)) {
      push('SHARD_MISSING', raw);
      continue;
    }
    if (/ggml_assert|assertion failed|tensor.*(missing|mismatch|not found)|shape mismatch|vk::|vulkan.*(error|fail|lost)|device lost|abort\(|panic/i.test(raw)) {
      push('RUNTIME_OTHER', raw);
    }
  }
  // 保留最近若干条，优先结构化的证据
  const recent = findings.slice(-24);
  const archFinding = [...recent].reverse().find((f) => f.code === 'UNSUPPORTED_ARCH');
  const oomFinding = [...recent].reverse().find((f) => f.code === 'OOM');
  const portFinding = [...recent].reverse().find((f) => f.code === 'PORT_CONFLICT');
  const missingFinding = [...recent].reverse().find((f) => f.code === 'FILE_MISSING');
  return {
    totalMatches: findings.length,
    items: recent.slice(-10),
    archFromLog: archFinding ? archFinding.architecture : '',
    hasLoadFail: recent.some((f) => f.code === 'MODEL_LOAD_FAIL' || f.code === 'UNSUPPORTED_ARCH'),
    hasOom: !!oomFinding,
    hasPortConflict: !!portFinding,
    hasFileMissing: !!missingFinding
  };
}

/** 推断模型文件名中的量化标签 */
function inferQuantFromName(fileName) {
  const s = String(fileName || '');
  const m = s.match(/(UD[-_](?:IQ\d(?:_[A-Z0-9]+)+|Q\d_K(?:_[A-Z0-9]+)?|Q8_0)|IQ\d(?:_[A-Z0-9]+)+|Q\d_K(?:_[A-Z0-9]+)?|Q\d_\d|Q8_0|BF16|F16|F32)/i);
  return m ? m[1].replace(/^ud_/i, 'UD-').toUpperCase().replace(/^UD_/, 'UD-') : '';
}

/**
 * 核心诊断函数：综合文件头、分片、运行时支持架构、日志与硬件，输出结构化报告
 */
function buildDiagnosis(opts) {
  const {
    modelId,
    fileName = '',
    fileSize = 0,
    header = null,
    shardCheck = null,
    logsText = '',
    supportedArchs = null,
    hardware = null,
    modelStatus = 'unloaded',
    logLines = []
  } = opts || {};

  const report = {
    modelId: String(modelId || ''),
    fileName: fileName || `${modelId}.gguf`,
    fileSize: Number(fileSize) || (header && header.fileSize) || 0,
    checkedAt: Date.now(),
    modelStatus: modelStatus || 'unloaded',
    severity: 'ok', // ok | warning | error
    rootCauseCode: 'OK',
    verdict: '',
    summary: '',
    facts: [],
    reasons: [],
    logEvidence: [],
    fixes: [],
    header: null
  };

  const supSet = supportedArchs instanceof Set ? supportedArchs : Array.isArray(supportedArchs) ? new Set(supportedArchs) : null;
  const isArchSupported = (arch) => {
    if (!arch) return true;
    if (!supSet) return null; // 未知支持集，不武断下结论
    return supSet.has(String(arch).toLowerCase());
  };

  const shard = shardCheck || (fileName ? checkShards(fileName, []) : null);
  // 如果未传目录文件列表，只判断分片身份不判缺失
  if (!shardCheck && shard && shard.isShard) {
    shard.missing = [];
    shard.allPresent = true;
  }

  const pushFact = (label, value) => {
    if (value !== undefined && value !== null && value !== '') report.facts.push({ label, value: String(value) });
  };

  pushFact('文件名', report.fileName);
  pushFact('文件大小', report.fileSize ? formatBytes(report.fileSize) : '未知');
  if (shard && shard.isShard) {
    pushFact('模型分片', shard.allPresent ? `共 ${shard.total} 片，已全部就位（体积与显存按整套权重合计）` : `共 ${shard.total} 片，当前文件为第 ${shard.index} 片，尚缺 ${shard.missing.length} 片`);
  }

  const logInfo = extractLogFindings(logsText, modelId);
  report.logEvidence = logInfo.items.filter((x) => /error|fail|unknown|memory|alloc|bind|lfs|magic|exception|abort|assert|cuda|vulkan|ggml|退出|crash|timeout/i.test(x.line)).slice(-8).map((x) => x.line);

  // 1. 文件不存在 / 不可读
  if (!header) {
    report.severity = 'error';
    report.rootCauseCode = 'FILE_MISSING';
    report.verdict = '在模型目录里没有找到这个模型对应的 .gguf 文件。';
    report.summary = '模型列表里还有它的记录，但磁盘上的文件已被移动、删除或改名。';
    report.reasons.push('模型目录中找不到对应的 .gguf 文件。');
    report.fixes.push({ act: 'rescan-models', label: '重新扫描模型目录', primary: true });
    return report;
  }

  if (header.ok) {
    report.header = {
      version: header.version,
      architecture: header.architecture,
      name: header.name,
      quant: header.quantLabel,
      tensorCount: header.tensorCount,
      sizeLabel: header.sizeLabel
    };
    pushFact('GGUF 格式版本', `v${header.version}`);
    pushFact('内部模型架构', header.architecture || '（未写入）');
    if (header.name) pushFact('内部模型名称', header.name);
    const quant = inferQuantFromName(report.fileName) || header.quantLabel;
    if (quant) pushFact('量化精度', quant);
    if (header.tensorCount != null) pushFact('张量（权重张块）数量', String(header.tensorCount));
    if (header.sizeLabel) pushFact('规模标记', header.sizeLabel);
  }

  // 2. LFS 指针文件（只下载了几百字节文本）
  if (!header.ok && header.kind === 'lfs-pointer') {
    report.severity = 'error';
    report.rootCauseCode = 'LFS_POINTER';
    report.verdict = '这个 .gguf 文件只是一个 Git LFS 指针文本，真正的模型权重根本没下载下来。';
    report.summary = '文件内容只有一小段 Git LFS 说明文本（通常 130 字节左右），不是模型二进制数据。';
    report.reasons.push(header.error);
    if (header.lfsSize) pushFact('真实模型应有大小', formatBytes(header.lfsSize));
    report.reasons.push('通过网页「下载」按钮或直接 git clone 未装 Git LFS 时，很容易只拿到这种指针文件。');
    report.fixes.push({ act: 'open-online-search', label: '去在线模型库重新下载', query: modelId.split('-')[0] || modelId, primary: true });
    report.fixes.push({ act: 'open-models-dir', label: '打开模型目录' });
    return report;
  }

  // 3. 非 GGUF 文件 / 损坏
  if (!header.ok) {
    report.severity = 'error';
    report.rootCauseCode = 'BAD_MAGIC';
    report.verdict = '这个文件不是有效的 GGUF 模型（文件头校验失败），llama.cpp 无法识别。';
    report.summary = header.error || '文件头损坏或并非 GGUF 格式。';
    report.reasons.push(header.error || 'magic 校验失败');
    if (report.fileSize > 0 && report.fileSize < 10 * 1024 * 1024) {
      report.reasons.push(`当前文件仅 ${formatBytes(report.fileSize)}，体积过小，很可能是下载中断或占位文件。`);
    }
    // 损坏/非 GGUF 文件无法从文件名推断原仓库，直接用通用量化关键词给出可下载的替代模型，避免搜索无意义的文件名得到空结果
    report.fixes.push({ act: 'open-online-search', label: '去在线模型库找替代模型', query: 'GGUF Q4_K_M', primary: true });
    report.fixes.push({ act: 'open-models-dir', label: '打开模型目录' });
    return report;
  }

  // 4. 分片问题
  if (shard && shard.isShard && shard.index > 1) {
    report.severity = 'warning';
    report.rootCauseCode = 'SHARD_NOT_FIRST';
    report.verdict = `这是多分片模型的第 ${shard.index} 个分片（共 ${shard.total} 片），不能单独加载。`;
    report.summary = `加载多文件分片模型时，请加载第 1 个分片（-00001-of-0000${shard.total}.gguf），llama.cpp 会自动按顺序拼上其余分片。`;
    report.reasons.push(`当前文件名属于第 ${shard.index} 分片，模型完整元数据保存在第 1 分片内。`);
    const firstName = report.fileName.replace(/-\d{5}-of-/i, '-00001-of-');
    report.fixes.push({ act: 'select-model', label: '切换到第 1 分片', modelId: firstName.replace(/\.gguf$/i, ''), primary: true });
    return report;
  }

  if (shard && shard.isShard && Array.isArray(shard.missing) && shard.missing.length > 0) {
    report.severity = 'error';
    report.rootCauseCode = 'SHARD_INCOMPLETE';
    report.verdict = `模型分片没有下全：共 ${shard.total} 片，还缺第 ${shard.missing.join('、')} 片，直接加载必然失败。`;
    report.summary = '多分片 GGUF 必须把全部分片放进同一个模型目录，并且大小都下载完整。';
    report.reasons.push(`缺失分片编号：${shard.missing.map((n) => '#' + n).join('、')}（共缺 ${shard.missing.length} 片）。`);
    report.fixes.push({ act: 'open-online-search', label: '去在线模型库补下分片', query: modelId, primary: true });
    report.fixes.push({ act: 'open-models-dir', label: '打开模型目录' });
    return report;
  }

  const arch = header.architecture || '';
  const archSupported = arch ? isArchSupported(arch) : null;
  if (arch && archSupported === false) {
    // Strata PLE 专用格式特殊处理（用户真实踩坑案例）
    if (header.extra && header.extra.isStrataPle) {
      report.severity = 'error';
      report.rootCauseCode = 'STRATA_PLE_SPECIAL';
      report.verdict = '你下载的不是一个能独立运行的完整模型，而是第三方 Strata 引擎专用的「PLE 查表分包」（strata-ple 格式）。';
      let supSample = 'qwen2 / qwen3 / llama';
      if (supSet && supSet.size) {
        const common = ['llama', 'qwen2', 'qwen3', 'deepseek2', 'mistral', 'glm4', 'gemma3'].filter((a) => supSet.has(a));
        const rest = Array.from(supSet).filter((a) => !common.includes(a)).slice(0, Math.max(0, 5 - common.length));
        supSample = [...common, ...rest].slice(0, 6).join(' / ');
      }
      report.summary = `当前 llama.cpp（本地推理引擎）支持的标准架构包括 ${supSample} 等，但不认识 Strata 私有的 strata-ple 架构，所以加载时直接报「unknown model architecture: 'strata-ple'」。`;
      report.reasons.push(`文件内部写入的模型架构标识是 strata-ple，属于 Strata 推理引擎（GitHub 项目 Niko1221/Strata）的私有扩展格式。`);
      if (header.extra.pleSource) report.reasons.push(`GGUF 元数据里记录了 strata.ple.source = "${header.extra.pleSource}"，且张量数量仅 ${header.tensorCount} 个（主体语言模型权重不在这个文件里）。`);
      report.reasons.push('PLE 是从模型中单独拆出来的 n-gram 查表参数包，需要配合 Strata 专属引擎（≥ 0.2.26）和对应主模型一起运行；把它单独丢进标准 llama.cpp 加载一定会报错。');
      report.reasons.push('文件本身大小是完整的（不是下载损坏），所以重新下载同一个文件也没用。');
      if (logInfo.archFromLog) report.reasons.push(`运行日志也记录了：unknown model architecture: '${logInfo.archFromLog}'。`);
      report.fixes.push({ act: 'open-online-search', label: '下载可直接运行的标准 Qwen 模型', query: 'Qwen4 GGUF', primary: true });
      report.fixes.push({ act: 'open-url', label: '查看 Strata 官方引擎说明（需外网）', url: 'https://github.com/Niko1221/Strata' });
      report.fixes.push({ act: 'copy-report', label: '复制完整诊断报告' });
      return report;
    }

    if (/ple/i.test(arch) || /(^|[-_.])ple([-_.]|$)/i.test(report.fileName)) {
      report.severity = 'error';
      report.rootCauseCode = 'PLE_NOT_STANDALONE';
      report.verdict = `这个文件（架构标识 ${arch}）是拆分出来的 PLE 查表参数文件，不是可独立加载的主模型。`;
      report.summary = 'PLE 文件只包含模型的部分查表参数，主模型权重在另外的「本体」GGUF 文件里，不能单独运行。';
      report.reasons.push(`内部架构标识为 ${arch}，不被当前 llama.cpp 作为主模型加载。`);
      report.fixes.push({ act: 'open-online-search', label: '去下载标准完整 GGUF 主模型', query: 'GGUF Q4_K_M', primary: true });
      return report;
    }

    report.severity = 'error';
    report.rootCauseCode = 'UNSUPPORTED_ARCH';
    report.verdict = `当前 llama.cpp 不支持这个模型的架构「${arch}」。`;
    report.summary = `文件内部声明的模型架构是 ${arch}，不在你当前这套 llama.cpp 运行时的支持列表里（常见于专用引擎格式、转换工具实验性标记或 llama.cpp 版本过旧）。`;
    report.reasons.push(`GGUF 头中的 general.architecture = "${arch}"。`);
    report.reasons.push('不是网络问题、也不是显卡驱动问题 —— 模型格式本身与当前推理引擎不匹配。');
    if (logInfo.archFromLog) report.logEvidence.push(`unknown model architecture: '${logInfo.archFromLog}'`);
    report.fixes.push({ act: 'open-online-search', label: '去在线模型库找兼容模型', query: 'GGUF Q4_K_M', primary: true });
    report.fixes.push({ act: 'open-url', label: '前往 GitHub 更新 llama.cpp', url: 'https://github.com/ggml-org/llama.cpp/releases' });
    return report;
  }

  // 5. 日志中的错误与运行状态（架构本身没问题，但运行失败）
  report.logEvidence = report.logEvidence.slice(0, 8);

  if (logInfo.hasOom) {
    report.severity = 'error';
    report.rootCauseCode = 'OUT_OF_MEMORY';
    report.verdict = '模型本身格式没问题，但加载时显存/内存不足（OOM），被推理引擎终止了。';
    report.summary = buildHardwareHint(hardware, report.fileSize);
    report.reasons.push('运行日志中出现显存或内存分配失败（out of memory / failed to allocate）的记录。');
    if (hardware && hardware.vramTotalMiB) {
      pushFact('显卡与显存', `${hardware.gpuName || 'GPU'} · 共 ${Math.round(hardware.vramTotalMiB / 1024)} GB（空闲约 ${Math.round((hardware.vramFreeMiB || 0) / 1024)} GB）`);
    }
    report.fixes.push({ act: 'adjust-inference', label: '调低上下文 / GPU 层数后重试', primary: true });
    report.fixes.push({ act: 'open-online-search', label: '换一个更小量化版本', query: inferQuantFromName(report.fileName) || 'Q4_K_M' });
    return report;
  }

  if (logInfo.hasPortConflict) {
    report.severity = 'error';
    report.rootCauseCode = 'PORT_CONFLICT';
    report.verdict = '端口被占用，llama 服务没能成功监听网络端口。';
    report.summary = '有另一个程序占用了当前端口，去设置里换一个端口即可。';
    report.reasons.push('日志检测到 EADDRINUSE / 端口绑定失败。');
    report.fixes.push({ act: 'open-settings-service', label: '去设置修改端口', primary: true });
    return report;
  }

  const lowerModelForFail = String(modelId || '').toLowerCase().replace(/\.gguf$/i, '');
  const hasSpecificModelFail =
    !!lowerModelForFail &&
    logInfo.items.some(
      (x) => x.line.toLowerCase().includes(lowerModelForFail) && /error|fail|unknown model|abort/i.test(x.line)
    );

  if (modelStatus === 'failed' || hasSpecificModelFail) {
    report.severity = 'error';
    report.rootCauseCode = 'RUNTIME_LOAD_FAIL';
    const combinedLogsLower = String(logsText || '').toLowerCase();
    report.verdict = arch
      ? `文件架构「${arch}」本身在支持列表里，但运行时加载/推理失败，具体原因见下方日志证据。`
      : '模型这次运行加载失败了，但暂未匹配到典型的单一特征错误。';
    report.summary = '已读取文件头确认它是合法 GGUF 且架构受支持 —— 问题出在运行环境、参数或权重分片搭配上，不是文件格式选错。';
    if (combinedLogsLower.includes('tensor') && /missing|not found|shape|mismatch|unexpected|size mismatch/i.test(logsText)) {
      report.reasons.push('日志提示权重张量缺失或形状不匹配：常见于「把不同版本/不同来源的分片混在一个目录」或下载了残缺的续传分片。请确保同一模型整套分片来自同一个仓库同一批次。');
    }
    if (/vk::|vulkan.*error|device lost|gpu.*crash|adreno|arc.*hang/i.test(logsText)) {
      report.reasons.push('日志含 Vulkan / 显卡设备异常：可尝试在设置里降低上下文长度、减少 GPU 卸载层数（部分层放回 CPU），或更新显卡驱动后重试。');
    }
    if (/ggml_assert|abort\(\)|assertion failed|panic/i.test(logsText)) {
      report.reasons.push('日志含底层断言崩溃（GGML_ASSERT）：通常是该量化变体（如特殊 IQ/自定义混合量化）超出当前 b13605 算子支持范围，换标准 Q4_K_M / Q4_K_S 量化通常可解决。');
    }
    if (!report.reasons.length) {
      if (report.logEvidence.length) {
        report.reasons.push('已从 llama 运行日志中找到该模型的报错原文（点击下方「查看 llama 日志原文证据」展开）。');
      } else {
        report.reasons.push('文件头和分片完整性本身正常，但当前日志缓冲里没查到这次报错的详细行（可能日志已滚动或来自更早一次运行）。建议先点「加载」复现一次报错，再回来点「重新检测」。');
      }
    }
    report.fixes.push({ act: 'open-settings-logs', label: '打开完整运行日志', primary: true });
    report.fixes.push({ act: 'adjust-inference', label: '调小上下文 / GPU 层数后重试' });
    report.fixes.push({ act: 'open-online-search', label: '换个标准 Q4_K_M 模型试试', query: 'GGUF Q4_K_M' });
    report.fixes.push({ act: 'copy-report', label: '复制完整诊断报告' });
    return report;
  }

  // 6. 正常体检结论 + 硬件适配提示
  report.severity = 'ok';
  report.rootCauseCode = 'OK';
  report.verdict = arch
    ? `文件体检正常：标准 GGUF v${header.version}，模型架构 ${arch} 受当前 llama.cpp 支持。`
    : '文件头是合法的 GGUF 格式。';
  if (hardware) {
    report.summary = buildHardwareHint(hardware, report.fileSize);
  } else {
    report.summary = '可以正常加载使用。';
  }
  if (hardware && report.fileSize > 0 && hardware.vramTotalMiB > 0) {
    const budget = hardware.vramTotalMiB * 1024 * 1024 * 0.86;
    if (report.fileSize <= budget) {
      pushFact('显存适配评估', `适合你的显卡（${(report.fileSize / 1073741824).toFixed(1)} GB 权重可放入约 ${Math.round(hardware.vramTotalMiB / 1024)} GB 显存）`);
    } else {
      pushFact('显存适配评估', '权重超过当前显存容量，部分层会放到内存运行（速度会变慢），建议选更小量化');
    }
  }
  report.fixes.push({ act: 'copy-report', label: '复制体检报告' });
  return report;
}

function buildHardwareHint(hw, fileSize) {
  if (!hw) return '';
  const ramGb = Math.round((hw.ramTotalBytes || 0) / 1073741824);
  if (hw.vramTotalMiB) {
    const vramGb = (hw.vramTotalMiB / 1024).toFixed(0);
    const modelGb = fileSize > 0 ? (fileSize / 1073741824).toFixed(1) : '?';
    if (fileSize > 0 && fileSize <= hw.vramTotalMiB * 1024 * 1024 * 0.85) {
      return `你的显卡 ${hw.gpuName}（约 ${vramGb} GB 显存）+ ${ramGb} GB 内存可以胜任：文件权重约 ${modelGb} GB，留有空间给 KV 缓存（上下文）。`;
    }
    return `你的硬件为 ${hw.gpuName}（约 ${vramGb} GB 显存）+ ${ramGb} GB 内存：该文件约 ${modelGb} GB，超出显存部分会放到内存，速度会下降，建议配合自动 GPU 层数或换更小量化。`;
  }
  return `本机内存约 ${ramGb} GB，未检测到可用 Vulkan 显卡显存信息，将主要使用 CPU/内存推理。`;
}

function diagnosisToMarkdown(r) {
  const lines = [];
  lines.push(`### 模型诊断：${r.modelId || r.fileName}`);
  lines.push('');
  const badge = r.severity === 'error' ? '❌ 无法直接运行' : r.severity === 'warning' ? '⚠️ 需要注意' : '✅ 体检通过';
  lines.push(`**结论（${badge}）**：${r.verdict}`);
  if (r.summary) lines.push('', r.summary);
  if (r.facts && r.facts.length) {
    lines.push('', '**检测到的文件事实**：');
    for (const f of r.facts.slice(0, 10)) lines.push(`- ${f.label}：${f.value}`);
  }
  if (r.reasons && r.reasons.length) {
    lines.push('', '**为什么会这样**：');
    for (const x of r.reasons) lines.push(`- ${x}`);
  }
  if (r.logEvidence && r.logEvidence.length) {
    lines.push('', '**相关日志原文证据**：', '```text', ...r.logEvidence.slice(0, 5), '```');
  }
  return lines.join('\n');
}

/**
 * 从 GGUF tokenizer.chat_template 纯文本推导思考能力画像（纯函数，无 IO）。
 * 输出统一供主进程 scanModels 与渲染进程底栏/请求构造消费：
 * - effort：模板支持 reasoning_effort，按可用值映射四档；
 * - bool：仅支持 enable_thinking 开关；
 * - none：模板未声明任何思考开关；
 * - unknown：未读取到模板（保守退化为 bool 语义）。
 */
function detectThinkingProfile(chatTemplate) {
  const tpl = typeof chatTemplate === 'string' ? chatTemplate : '';
  const base = {
    source: 'gguf-template',
    supportsBudget: false,
    defaultEffort: '',
    supportedEfforts: [],
    note: ''
  };
  if (!tpl.trim()) {
    return {
      ...base,
      kind: 'unknown',
      map: { off: 'off' },
      enabled: { auto: true, off: true, low: false, medium: false, high: false },
      note: '未读取到模型模板能力，仅提供 跟随/不思考 两档'
    };
  }
  const hasEffort = /\breasoning_effort\b/.test(tpl);
  const hasEnableThinking = /\benable_thinking\b/.test(tpl);
  if (!hasEffort) {
    if (hasEnableThinking) {
      return {
        ...base,
        kind: 'bool',
        map: { off: 'off' },
        enabled: { auto: true, off: true, low: false, medium: false, high: false },
        note: '该模型模板仅支持开关思考，不支持低/中/高分档'
      };
    }
    return {
      ...base,
      kind: 'none',
      map: {},
      enabled: { auto: true, off: false, low: false, medium: false, high: false },
      note: '该模型模板未声明思考开关，仅按模板默认生成'
    };
  }

  // 1) 优先解析模板里的白名单校验：reasoning_effort not in ('xhigh', 'high', 'low', 'off')
  let supported = [];
  const whitelist = tpl.match(/reasoning_effort\s+not\s+in\s*\(([^)]*)\)/i);
  if (whitelist) {
    supported = (whitelist[1].match(/['"]([a-z_]+)['"]/gi) || []).map((s) => s.replace(/['"]/g, '').toLowerCase());
  }
  // 2) 退而解析分支判断：reasoning_effort == 'low' / reasoning_effort in ('low', 'high')
  if (!supported.length) {
    const set = new Set();
    const eqRe = /reasoning_effort\s*==\s*['"]([a-z_]+)['"]/gi;
    let m;
    while ((m = eqRe.exec(tpl))) set.add(m[1].toLowerCase());
    const inRe = /reasoning_effort\s+in\s*\(([^)]*)\)/gi;
    while ((m = inRe.exec(tpl))) {
      for (const q of m[1].match(/['"]([a-z_]+)['"]/gi) || []) set.add(q.replace(/['"]/g, '').toLowerCase());
    }
    supported = Array.from(set);
  }
  supported = Array.from(new Set(supported.filter((x) => ['off', 'low', 'medium', 'high', 'xhigh'].includes(x))));
  const has = (x) => supported.includes(x);

  if (!supported.length || (!has('low') && !has('medium') && !has('high') && !has('xhigh'))) {
    return {
      ...base,
      kind: hasEnableThinking ? 'bool' : 'unknown',
      map: hasEnableThinking ? { off: 'off' } : {},
      enabled: { auto: true, off: hasEnableThinking, low: false, medium: false, high: false },
      note: '模板包含 reasoning_effort 但未解析出可用档位，仅提供 跟随/不思考 两档'
    };
  }

  let map;
  if (has('medium')) {
    // 模板本身有 medium：低/中/高直接对应，避免跳到 xhigh
    map = {
      off: 'off',
      low: has('low') ? 'low' : 'medium',
      medium: 'medium',
      high: has('high') ? 'high' : 'medium'
    };
  } else if (has('xhigh')) {
    // Qwen4 类：模板合法值 xhigh/high/low/off，四档映射为 low→low、medium→high、high→xhigh
    map = {
      off: 'off',
      low: has('low') ? 'low' : 'high',
      medium: has('high') ? 'high' : 'xhigh',
      high: 'xhigh'
    };
  } else {
    // 通用 low/high 模板：尽量给出合法映射
    map = {
      off: 'off',
      low: has('low') ? 'low' : 'high',
      medium: has('high') ? 'high' : 'low',
      high: has('high') ? 'high' : 'low'
    };
  }

  const defaultMatch = tpl.match(/reasoning_effort\s+if\s+reasoning_effort\s+is\s+not\s+none\s+else\s+['"]([a-z_]+)['"]/i)
    || tpl.match(/else\s+['"](xhigh|high|medium|low)['"]/i)
    || tpl.match(/\|\s*default\(\s*['"](xhigh|high|medium|low)['"]\s*\)/i);
  const defaultEffort = defaultMatch && ['low', 'medium', 'high', 'xhigh'].includes(defaultMatch[1].toLowerCase())
    ? defaultMatch[1].toLowerCase()
    : (has('high') ? 'high' : (has('medium') ? 'medium' : (has('low') ? 'low' : 'xhigh')));

  const mapNote = has('medium')
    ? `模板支持 low/medium/high；默认跟随 ${defaultEffort}`
    : (has('xhigh')
      ? `模板无 medium 档：中→high、高→xhigh；默认跟随 ${defaultEffort}`
      : `模板支持 ${supported.join('/')}；默认跟随 ${defaultEffort}`);

  return {
    ...base,
    kind: 'effort',
    map,
    enabled: { auto: true, off: true, low: true, medium: true, high: true },
    supportedEfforts: supported,
    defaultEffort,
    note: mapNote
  };
}

module.exports = {
  TYPE_SIZE,
  KNOWN_ARCHITECTURES,
  formatBytes,
  parseGgufHeaderBuffer,
  readGgufHeaderFile,
  detectThinkingProfile,
  parseShardName,
  isNonStandaloneFileName,
  resolveModelFiles,
  checkShards,
  extractLogFindings,
  inferQuantFromName,
  buildDiagnosis,
  diagnosisToMarkdown,
  buildHardwareHint
};
