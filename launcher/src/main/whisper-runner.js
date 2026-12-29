'use strict';
/*
 * v4.6 本地音轨转写：whisper-cli 执行封装与 JSON 解析（纯逻辑部分可单测）
 * 不依赖 Electron；调用方传入可执行文件与模型路径。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const WHISPER_MODELS = {
  'base-q5_1': {
    file: 'ggml-base-q5_1.bin',
    bytes: 59707625,
    sha256: '422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898',
    label: 'base-q5_1'
  },
  'small-q5_1': {
    file: 'ggml-small-q5_1.bin',
    bytes: 190085487,
    sha256: 'ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb',
    label: 'small-q5_1'
  }
};

function normalizeModelKey(model) {
  const k = String(model || '').trim().toLowerCase();
  return WHISPER_MODELS[k] ? k : '';
}

function parseTimestampText(text) {
  const m = String(text || '').match(/(\d+):(\d+):(\d+)[,.](\d+)/);
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
}

/** 解析 whisper-cli -ojf 生成的 JSON；兼容 offsets(ms) 或 timestamps 文本 */
function parseWhisperJson(raw) {
  let data = null;
  try {
    data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return { ok: false, error: '转写结果不是有效 JSON' };
  }
  const list = Array.isArray(data && data.transcription) ? data.transcription : [];
  const segments = [];
  for (const item of list) {
    const text = String((item && item.text) || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const off = (item && item.offsets) || {};
    let start = Number(off.from);
    let end = Number(off.to);
    if (!Number.isFinite(start)) start = parseTimestampText(item && item.timestamps && item.timestamps.from) * 1000;
    if (!Number.isFinite(end)) end = parseTimestampText(item && item.timestamps && item.timestamps.to) * 1000;
    segments.push({
      start: Math.max(0, Math.round(start)) / 1000,
      end: Math.max(0, Math.round(end)) / 1000,
      text
    });
  }
  const language = String((data && data.result && data.result.language) || '').trim();
  return {
    ok: true,
    language,
    text: segments.map((s) => s.text).join(' ').replace(/\s+([,.!?;:，。！？；：])/g, '$1').trim(),
    segments
  };
}

/** 合并切片转写结果：后续切片的 overlapSec 内重复片段丢弃并平移时间戳 */
function mergeChunkResults(chunks, opts) {
  const o = opts || {};
  const overlapSec = Math.max(0, Number(o.overlapSec) || 0);
  const maxChars = Math.max(200, Number(o.maxChars) || 6000);
  const segments = [];
  let language = '';
  let truncated = false;
  for (const chunk of Array.isArray(chunks) ? chunks : []) {
    if (!chunk || chunk.ok === false) continue;
    if (!language && chunk.language) language = chunk.language;
    const base = Number(chunk.startSec) || 0;
    const skipBefore = chunk.index > 0 ? overlapSec * 0.95 : 0;
    for (const seg of chunk.segments || []) {
      const start = Math.max(0, Number(seg.start) || 0);
      const end = Math.max(start, Number(seg.end) || start);
      const text = String(seg.text || '').trim();
      if (!text) continue;
      if (chunk.index > 0 && end <= skipBefore) continue;
      const adjStart = base + (chunk.index > 0 ? Math.max(start, 0) : start);
      const adjEnd = base + end;
      if (adjEnd <= 0.2) continue;
      segments.push({ start: Math.round(adjStart * 100) / 100, end: Math.round(adjEnd * 100) / 100, text });
    }
  }
  let text = segments.map((s) => s.text).join(' ').replace(/\s+([,.!?;:，。！？；：])/g, '$1').trim();
  if (text.length > maxChars) {
    text = text.slice(0, maxChars).trimEnd() + '…';
    truncated = true;
  }
  return {
    language: language || 'auto',
    text,
    segments,
    truncated
  };
}

/** 解析 16k 单声道 PCM16 WAV 为 Float32 采样，用于切片（纯函数） */
function parseWavPcm16(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (b.length < 44 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') {
    return { ok: false, error: '不是有效的 WAV 文件' };
  }
  let pos = 12;
  let sampleRate = 0;
  let channels = 0;
  let bits = 0;
  let dataStart = -1;
  let dataLen = 0;
  while (pos + 8 <= b.length) {
    const id = b.toString('ascii', pos, pos + 4);
    const size = b.readUInt32LE(pos + 4);
    if (id === 'fmt ') {
      channels = b.readUInt16LE(pos + 10);
      sampleRate = b.readUInt32LE(pos + 12);
      bits = b.readUInt16LE(pos + 22);
    } else if (id === 'data') {
      dataStart = pos + 8;
      dataLen = Math.min(size, b.length - dataStart);
      break;
    }
    pos += 8 + size + (size % 2);
  }
  if (dataStart < 0 || sampleRate !== 16000 || channels !== 1 || bits !== 16) {
    return { ok: false, error: '仅支持 16kHz 单声道 PCM16 WAV' };
  }
  const count = Math.floor(dataLen / 2);
  const pcm = new Float32Array(count);
  for (let i = 0; i < count; i++) pcm[i] = b.readInt16LE(dataStart + i * 2) / 32768;
  return { ok: true, pcm, sampleRate, duration: count / sampleRate };
}

function writeWavPcm16(pcm, sampleRate) {
  const sr = Number(sampleRate) || 16000;
  const n = Math.max(0, pcm.length);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const v = Math.max(-1, Math.min(1, pcm[i]));
    buf.writeInt16LE(Math.round(v < 0 ? v * 32768 : v * 32767), 44 + i * 2);
  }
  return buf;
}

/** 按 5 分钟切片，相邻切片重叠 1 秒；返回 [{index,startSec,pcm}] */
function slicePcm(pcm, sampleRate, opts) {
  const o = opts || {};
  const sr = Number(sampleRate) || 16000;
  const chunkSec = Math.max(5, Number(o.chunkSec) || 300);
  const overlapSec = Math.max(0, Math.min(10, Number(o.overlapSec) || 1));
  const maxSec = Math.max(chunkSec, Number(o.maxSec) || 1800);
  const data = pcm instanceof Float32Array ? pcm : new Float32Array(pcm || []);
  const totalSec = data.length / sr;
  const out = [];
  if (!data.length) return { chunks: out, duration: 0, truncated: false };
  const limitSec = Math.min(totalSec, maxSec);
  let start = 0;
  let index = 0;
  while (start < limitSec - 0.05) {
    const end = Math.min(limitSec, start + chunkSec);
    const s0 = Math.max(0, Math.floor(start * sr - (index > 0 ? overlapSec * sr : 0)));
    const s1 = Math.min(data.length, Math.ceil(end * sr));
    if (s1 > s0) out.push({ index, startSec: Math.round((s0 / sr) * 100) / 100, pcm: data.subarray(s0, s1) });
    if (end >= limitSec - 0.05) break;
    start = end;
    index += 1;
  }
  return { chunks: out, duration: totalSec, truncated: totalSec > maxSec + 0.05 };
}

function runWhisperCli(exe, opts) {
  const o = opts || {};
  const modelPath = String(o.modelPath || '');
  const wavPath = String(o.wavPath || '');
  const language = String(o.language || 'auto').trim() || 'auto';
  return new Promise((resolve) => {
    let settled = false;
    let stderr = '';
    let proc;
    let timer = null;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-whisper-'));
    const outBase = path.join(tmpDir, 'out');
    const outJson = `${outBase}.json`;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (o.signal && onAbort) o.signal.removeEventListener('abort', onAbort);
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      resolve(r);
    };
    const onAbort = () => {
      try { proc && proc.kill(); } catch {}
      finish({ ok: false, aborted: true, error: '已取消' });
    };
    if (o.signal) {
      if (o.signal.aborted) {
        onAbort();
        return;
      }
      o.signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      proc = spawn(exe, ['-m', modelPath, '-f', wavPath, '-l', language, '-ojf', '-of', outBase, '-np'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (err) {
      finish({ ok: false, error: (err && err.message) || '启动 whisper-cli 失败' });
      return;
    }
    timer = setTimeout(() => {
      try { proc.kill(); } catch {}
      finish({ ok: false, error: '音轨转写超时', timeout: true });
    }, Math.max(10000, Number(o.timeoutMs) || 180000));
    proc.stdout.on('data', () => {});
    proc.stderr.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > 32768) stderr = stderr.slice(-16384);
    });
    proc.on('error', (err) => finish({ ok: false, error: (err && err.message) || 'whisper-cli 执行失败' }));
    proc.on('close', (code) => {
      if (code !== 0) {
        finish({ ok: false, error: `whisper-cli 退出码 ${code}${stderr ? `：${stderr.split(/\r?\n/).filter(Boolean).slice(-1)[0]}` : ''}` });
        return;
      }
      try {
        const raw = fs.readFileSync(outJson, 'utf8');
        finish(parseWhisperJson(raw));
      } catch (err) {
        finish({ ok: false, error: `读取转写结果失败：${(err && err.message) || err}` });
      }
    });
  });
}

module.exports = {
  WHISPER_MODELS,
  normalizeModelKey,
  parseTimestampText,
  parseWhisperJson,
  mergeChunkResults,
  parseWavPcm16,
  writeWavPcm16,
  slicePcm,
  runWhisperCli
};