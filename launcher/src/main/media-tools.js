'use strict';
/*
 * v4.5 视频兼容兜底：ffmpeg 探测、探针帧批量导出、指定时间点抽帧
 * 仅作为浏览器解码失败/不支持格式（HEVC、ProRes、MKV、AVI 等）的第二引擎。
 * 所有调用使用 spawn + 参数数组，不经过 shell，不拼接用户输入命令。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

let cachedFfmpeg = null;
let cachedFfmpegVersion = '';

function isFile(p) {
  try {
    return !!p && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function findOnPath(names) {
  const list = Array.isArray(names) ? names : [names];
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of list) {
      const full = path.join(dir, name);
      if (isFile(full)) return full;
    }
  }
  return '';
}

function ffmpegNameCandidates() {
  return process.platform === 'win32' ? ['ffmpeg.exe', 'ffmpeg'] : ['ffmpeg'];
}

/**
 * 解析可用的 ffmpeg：设置指定 → 环境变量 → 应用内置 resources/bin → PATH
 * @returns {{path:string, source:string}|null}
 */
function resolveFfmpeg(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const configured = String(o.ffmpegPath || '').trim();
  if (configured && isFile(configured)) return { path: configured, source: 'custom' };
  const envPath = String(process.env.LLAMA_FFMPEG_PATH || '').trim();
  if (envPath && isFile(envPath)) return { path: envPath, source: 'env' };
  const resourceDirs = [];
  if (o.resourcesPath) resourceDirs.push(path.join(o.resourcesPath, 'bin'), o.resourcesPath);
  for (const dir of resourceDirs) {
    for (const name of ffmpegNameCandidates()) {
      const full = path.join(dir, name);
      if (isFile(full)) return { path: full, source: 'bundled' };
    }
  }
  const onPath = findOnPath(ffmpegNameCandidates());
  if (onPath) return { path: onPath, source: 'path' };
  return null;
}

function probeFfmpeg(exe) {
  const p = String(exe || '').trim();
  if (!p || !isFile(p)) return { ok: false, error: '未找到 ffmpeg 可执行文件' };
  if (cachedFfmpeg === p && cachedFfmpegVersion) return { ok: true, path: p, version: cachedFfmpegVersion };
  try {
    const r = spawnSync(p, ['-hide_banner', '-version'], { windowsHide: true, timeout: 6000, encoding: 'utf8' });
    const text = `${(r && r.stdout) || ''}\n${(r && r.stderr) || ''}`;
    const first = text.split(/\r?\n/).find((l) => l.trim()) || '';
    if (r && r.status === 0 && /ffmpeg version/i.test(first)) {
      cachedFfmpeg = p;
      cachedFfmpegVersion = first.trim().slice(0, 160);
      return { ok: true, path: p, version: cachedFfmpegVersion };
    }
    return { ok: false, error: '该文件不是可运行的 ffmpeg' };
  } catch (err) {
    return { ok: false, error: (err && err.message) || 'ffmpeg 探测失败' };
  }
}

function ffprobePathFor(ffmpegExe) {
  const dir = path.dirname(ffmpegExe);
  for (const name of process.platform === 'win32' ? ['ffprobe.exe', 'ffprobe'] : ['ffprobe']) {
    const p = path.join(dir, name);
    if (isFile(p)) return p;
  }
  return findOnPath(process.platform === 'win32' ? ['ffprobe.exe', 'ffprobe'] : ['ffprobe']);
}

function parseDurationText(text) {
  const m = String(text || '').match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

function parseFfmpegInfoStderr(stderr) {
  const text = String(stderr || '');
  const duration = parseDurationText(text);
  const vLine = text.split(/\r?\n/).find((l) => /Stream #\d+:\d+.*Video:/.test(l)) || '';
  const codec = (vLine.match(/Video:\s*([a-zA-Z0-9_]+)/) || [])[1] || '';
  const dim = vLine.match(/(\d{2,5})x(\d{2,5})/);
  return {
    duration,
    width: dim ? Number(dim[1]) : 0,
    height: dim ? Number(dim[2]) : 0,
    codec
  };
}

function runFfmpeg(exe, args, opts) {
  const o = opts || {};
  return new Promise((resolve) => {
    let settled = false;
    let stderr = '';
    let stdout = '';
    let proc;
    let timer = null;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(r);
    };
    try {
      proc = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      finish({ ok: false, error: (err && err.message) || '启动 ffmpeg 失败', stdout: '', stderr: '' });
      return;
    }
    timer = setTimeout(() => {
      try { proc.kill(); } catch {}
      finish({ ok: false, error: 'ffmpeg 执行超时', stdout, stderr, timeout: true });
    }, Math.max(2000, Number(o.timeoutMs) || 30000));
    if (o.signal) {
      try {
        if (o.signal.aborted) {
          try { proc.kill(); } catch {}
          finish({ ok: false, error: '已取消', aborted: true, stdout, stderr });
          return;
        }
        o.signal.addEventListener('abort', () => {
          try { proc.kill(); } catch {}
          finish({ ok: false, error: '已取消', aborted: true, stdout, stderr });
        }, { once: true });
      } catch {}
    }
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 65536) stderr = stderr.slice(-32768); });
    proc.on('error', (err) => finish({ ok: false, error: (err && err.message) || 'ffmpeg 执行失败', stdout, stderr }));
    proc.on('close', (code) => finish({ ok: code === 0, code, error: code === 0 ? '' : `ffmpeg 退出码 ${code}`, stdout, stderr }));
  });
}

async function probeVideo(ffmpegExe, filePath) {
  const ffprobe = ffprobePathFor(ffmpegExe);
  if (ffprobe && isFile(filePath)) {
    const r = await runFfmpeg(ffprobe, [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,codec_name,duration:format=duration',
      '-of', 'json', filePath
    ], { timeoutMs: 15000 });
    if (r.ok) {
      try {
        const data = JSON.parse(r.stdout || '{}');
        const st = (data.streams && data.streams[0]) || {};
        const fmt = data.format || {};
        const duration = Number(st.duration) || Number(fmt.duration) || 0;
        return {
          ok: true,
          duration,
          width: Number(st.width) || 0,
          height: Number(st.height) || 0,
          codec: String(st.codec_name || '')
        };
      } catch {}
    }
  }
  const r = await runFfmpeg(ffmpegExe, ['-hide_banner', '-i', filePath], { timeoutMs: 10000 });
  const info = parseFfmpegInfoStderr(r.stderr || '');
  if (info.width && info.height) return { ok: true, ...info };
  return { ok: false, error: '无法读取视频信息（文件可能损坏或不是视频）', ...info };
}

function safeUnlink(p) {
  try { fs.unlinkSync(p); } catch {}
}

function safeRmdir(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch {}
}

async function extractFramesAt(ffmpegExe, filePath, times, opts) {
  const o = opts || {};
  const maxEdge = Math.max(64, Math.min(2048, Number(o.maxEdge) || 768));
  const quality = Math.max(2, Math.min(20, Number(o.quality) || 3));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-frame-'));
  const frames = [];
  try {
    for (let i = 0; i < times.length; i++) {
      if (o.signal && o.signal.aborted) return { ok: false, error: '已取消', aborted: true };
      const t = Math.max(0, Number(times[i]) || 0);
      const out = path.join(tmpDir, `f_${i}.jpg`);
      const r = await runFfmpeg(ffmpegExe, [
        '-hide_banner', '-loglevel', 'error',
        '-ss', t.toFixed(3), '-i', filePath,
        '-frames:v', '1',
        '-vf', `scale=w=${maxEdge}:h=${maxEdge}:force_original_aspect_ratio=decrease`,
        '-q:v', String(quality), '-y', out
      ], { timeoutMs: Number(o.timeoutMs) || 20000, signal: o.signal });
      if (!r.ok) {
        if (r.aborted) return { ok: false, error: '已取消', aborted: true };
        return { ok: false, error: r.error || `第 ${i + 1} 帧抽取失败` };
      }
      if (!isFile(out)) continue;
      const bytes = fs.readFileSync(out);
      if (bytes.length) frames.push({ ts: t, bytes });
      safeUnlink(out);
      if (typeof o.onProgress === 'function') o.onProgress(i + 1, times.length);
    }
    return { ok: true, frames };
  } finally {
    safeRmdir(tmpDir);
  }
}

async function probeFrames(ffmpegExe, filePath, duration, count, opts) {
  const o = opts || {};
  const d = Number(duration) || 0;
  const n = Math.max(2, Math.min(100, Number(count) || 32));
  if (!(d > 0)) return { ok: false, error: '视频时长无效' };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-probe-'));
  try {
    const fps = `${n}/${d.toFixed(3)}`;
    const r = await runFfmpeg(ffmpegExe, [
      '-hide_banner', '-loglevel', 'error', '-i', filePath,
      '-vf', `fps=${fps},scale=w=64:h=36:force_original_aspect_ratio=decrease`,
      '-q:v', '8', '-y', path.join(tmpDir, 'p_%04d.jpg')
    ], { timeoutMs: Math.max(15000, Math.min(120000, d * 250)), signal: o.signal });
    if (!r.ok) return { ok: false, error: r.aborted ? '已取消' : r.error || '探针抽帧失败', aborted: !!r.aborted };
    const names = fs.readdirSync(tmpDir).filter((x) => /^p_\d+\.jpg$/i.test(x)).sort();
    const bytesList = names.map((x) => fs.readFileSync(path.join(tmpDir, x))).filter((b) => b.length);
    return { ok: true, frames: bytesList.slice(0, n) };
  } finally {
    safeRmdir(tmpDir);
  }
}

async function extractAudioWav(ffmpegExe, filePath, opts) {
  const o = opts || {};
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-audio-'));
  const out = path.join(tmpDir, 'audio.wav');
  try {
    const r = await runFfmpeg(ffmpegExe, [
      '-hide_banner', '-loglevel', 'error', '-i', filePath,
      '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'wav', '-y', out
    ], { timeoutMs: Number(o.timeoutMs) || 180000, signal: o.signal });
    if (!r.ok) {
      if (r.aborted) return { ok: false, error: '已取消', aborted: true };
      const errText = `${r.stderr || ''} ${r.error || ''}`;
      if (/matches no streams|does not contain any stream|Output file .* does not contain any stream|no audio/i.test(errText)) {
        return { ok: false, error: '视频没有可提取的音轨', noAudio: true };
      }
      return { ok: false, error: r.error || '音轨提取失败' };
    }
    if (!isFile(out)) return { ok: false, error: '视频没有可提取的音轨', noAudio: true };
    const bytes = fs.readFileSync(out);
    return { ok: true, bytes };
  } finally {
    safeRmdir(tmpDir);
  }
}

module.exports = {
  isFile,
  resolveFfmpeg,
  probeFfmpeg,
  ffprobePathFor,
  parseFfmpegInfoStderr,
  runFfmpeg,
  probeVideo,
  extractFramesAt,
  probeFrames,
  extractAudioWav
};