'use strict';

/*
 * v4.8.0 架构 P2b · 聊天媒体存储（chat-media-store）
 *
 * 职责（纯 Node，不 require electron，可注入 fs / 时钟 / 随机源后单测）：
 *   - 魔数识别：sniffImageMime / sniffVideoMime 及扩展名白名单
 *   - 落盘与读回：chat-images / chat-videos 目录下的 persist / load / find / import
 *   - 媒体治理宿主：扫描目录、计算清理计划（委托 media-gc）、统计、执行清理
 *
 * 不负责：剪贴板读取、附件读取（readAttachmentFile 等仍在 main.js）、ffmpeg / whisper 探测（通过 getFfmpegStatus 注入）。
 *
 * 调用方：main.js 创建单例 `createChatMediaStore({ fs, path, crypto, gc: mediaGc, getUserDataDir, getSettings, getFfmpegStatus, pushLog })`，
 *   其余函数名（persistChatImage / loadChatImage / chatMediaStats …）在 main.js 内以薄转发别名保留，既有 IPC ctx 不变。
 */

const nodeFs = require('node:fs');
const nodePath = require('node:path');
const nodeCrypto = require('node:crypto');
const defaultMediaGc = require('./media-gc');

// 附件读取：文本/代码作为上下文；图片按魔数校验后落盘并返回本次可用的 data URL
const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'];
const IMAGE_EXT_FOR_MIME = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp'
};
// v4.3：视频附件（主进程负责校验/落盘/按需读回）；v4.5 扩展 HEVC/ProRes/MKV/AVI 等容器，浏览器解码失败时由 ffmpeg 兜底
const VIDEO_EXTS = ['mp4', 'm4v', 'webm', 'mov', 'ogv', 'mkv', 'avi', 'wmv', 'flv', 'mts', 'm2ts', '3gp'];
const VIDEO_EXT_FOR_MIME = {
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'video/ogg': 'ogv',
  'video/x-matroska': 'mkv',
  'video/x-msvideo': 'avi',
  'video/x-ms-wmv': 'wmv',
  'video/x-flv': 'flv',
  'video/mp2t': 'mts',
  'video/3gpp': '3gp'
};
const VIDEO_MAX_BYTES = 80 * 1024 * 1024;

/** 按文件头魔数识别图片 MIME；不支持的格式返回 '' */
function sniffImageMime(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  const head6 = buf.subarray(0, 6).toString('ascii');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
  return '';
}

/** 按文件头魔数识别视频容器 MIME；不支持的格式返回 '' */
function sniffVideoMime(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii').toLowerCase();
    if (brand.startsWith('qt')) return 'video/quicktime';
    return 'video/mp4';
  }
  // EBML：webm / mkv 共用容器头，按 DocType 区分
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    const head = buf.subarray(0, Math.min(buf.length, 256)).toString('latin1').toLowerCase();
    if (head.includes('webm')) return 'video/webm';
    return 'video/x-matroska';
  }
  if (buf.subarray(0, 4).toString('ascii') === 'OggS') return 'video/ogg';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'AVI ') return 'video/x-msvideo';
  if (buf[0] === 0x30 && buf[1] === 0x26 && buf[2] === 0xb2 && buf[3] === 0x75) return 'video/x-ms-wmv';
  if (buf.subarray(0, 3).toString('ascii') === 'FLV') return 'video/x-flv';
  // MPEG-TS：188 字节同步字节 0x47
  if (buf[0] === 0x47 && (buf.length < 189 || buf[188] === 0x47)) return 'video/mp2t';
  const brand3 = buf.subarray(4, 8).toString('ascii');
  if (brand3 === '3gp4' || brand3 === '3gp5' || brand3 === '3g2a') return 'video/3gpp';
  return '';
}

/** 剪贴板粘贴图片默认文件名的时间戳后缀（本地时间 YYYYMMDD-HHmmss-SSS） */
function clipboardImageStamp(d = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`;
}

const VIDEO_LOAD_EXTS = ['mp4', 'mov', 'webm', 'ogv', 'm4v', 'mkv', 'avi', 'wmv', 'flv', 'mts', 'm2ts', '3gp'];
const IMAGE_LOAD_EXTS = ['png', 'jpg', 'webp', 'gif', 'bmp'];
const VIDEO_ID_RE = /^vid_[a-z0-9_]{6,48}$/i;
const IMAGE_ID_RE = /^img_[a-z0-9_]{6,48}$/i;

function fallbackVideoMime(ext) {
  return `video/${
    ext === 'mov' ? 'quicktime'
      : ext === 'ogv' ? 'ogg'
        : ext === 'mkv' ? 'x-matroska'
          : ext === 'avi' ? 'x-msvideo'
            : ext === 'wmv' ? 'x-ms-wmv'
              : ext === 'flv' ? 'x-flv'
                : ext === 'mts' || ext === 'm2ts' ? 'mp2t'
                  : 'mp4'
  }`;
}

/**
 * @param {object} deps
 * @param {object} [deps.fs]              node:fs 兼容实现（existsSync / mkdirSync / writeFileSync / readFileSync / readdirSync / statSync / unlinkSync）
 * @param {object} [deps.path]            node:path 兼容实现
 * @param {object} [deps.crypto]          { randomBytes }
 * @param {object} [deps.gc]              media-gc 模块（planCleanup / parseManagedFile）
 * @param {() => string} deps.getUserDataDir  返回 userData 目录（懒解析，app ready 后可用）
 * @param {() => object} [deps.getSettings]   读取当前设置（whisperModel 展示用）
 * @param {() => object} [deps.getFfmpegStatus] 返回 ffmpegStatus() 结果
 * @param {(line:string, level?:string) => void} [deps.pushLog]
 * @param {() => number} [deps.now]       时钟（默认 Date.now）
 */
function createChatMediaStore(deps = {}) {
  const fs = deps.fs || nodeFs;
  const path = deps.path || nodePath;
  const crypto = deps.crypto || nodeCrypto;
  const gc = deps.gc || defaultMediaGc;
  const getUserDataDir = deps.getUserDataDir;
  if (typeof getUserDataDir !== 'function') throw new Error('createChatMediaStore: 缺少 getUserDataDir 依赖');
  const getSettings = deps.getSettings || (() => ({}));
  const getFfmpegStatus = deps.getFfmpegStatus || (() => ({ available: false, path: '', source: 'none', version: '', error: '' }));
  const pushLog = deps.pushLog || (() => {});
  const now = deps.now || (() => Date.now());

  function chatImagesDir() {
    return path.join(getUserDataDir(), 'chat-images');
  }

  function chatVideosDir() {
    return path.join(getUserDataDir(), 'chat-videos');
  }

  function persistChatVideo(buf, mime) {
    const dir = chatVideosDir();
    fs.mkdirSync(dir, { recursive: true });
    const id = `vid_${now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
    const ext = VIDEO_EXT_FOR_MIME[mime] || 'mp4';
    const filePath = path.join(dir, `${id}.${ext}`);
    fs.writeFileSync(filePath, buf);
    return { id, filePath };
  }

  function persistChatImage(buf, mime) {
    const dir = chatImagesDir();
    fs.mkdirSync(dir, { recursive: true });
    const id = `img_${now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
    const ext = IMAGE_EXT_FOR_MIME[mime] || 'png';
    const filePath = path.join(dir, `${id}.${ext}`);
    fs.writeFileSync(filePath, buf);
    return { id, filePath };
  }

  function importImageBuffer(buf, rawName) {
    if (!buf || !buf.length) throw new Error('图片内容为空');
    if (buf.length > IMAGE_MAX_BYTES) throw new Error(`图片超过 ${Math.round(IMAGE_MAX_BYTES / 1024 / 1024)} MB 上限`);
    const mime = sniffImageMime(buf);
    if (!mime) throw new Error('图片格式无效或不受支持（仅支持 PNG / JPG / WebP / GIF / BMP）');
    const saved = persistChatImage(buf, mime);
    const ext = IMAGE_EXT_FOR_MIME[mime] || 'png';
    const baseName = String(rawName || '').trim() || `粘贴图片-${clipboardImageStamp()}.${ext}`;
    return {
      kind: 'image',
      imageId: saved.id,
      name: baseName,
      size: buf.length,
      mime,
      dataUrl: `data:${mime};base64,${buf.toString('base64')}`
    };
  }

  function loadChatVideoData(videoId) {
    const id = String(videoId || '');
    if (!VIDEO_ID_RE.test(id)) return { ok: false, error: '无效的视频标识' };
    const dir = chatVideosDir();
    for (const ext of VIDEO_LOAD_EXTS) {
      const filePath = path.join(dir, `${id}.${ext}`);
      try {
        if (!fs.existsSync(filePath)) continue;
        const buf = fs.readFileSync(filePath);
        const mime = sniffVideoMime(buf) || fallbackVideoMime(ext);
        // v4.3：返回原始字节而非 base64 dataURL，避免 80MB 视频在 IPC 中再膨胀 33%；
        // 渲染层用 Blob URL 交给 <video> 解码，抽帧完成后立即 revoke。
        return { ok: true, mime, ext, bytes: buf };
      } catch {
        return { ok: false, error: '读取视频失败' };
      }
    }
    return { ok: false, error: '视频文件已不存在' };
  }

  function findChatVideoPath(videoId) {
    const id = String(videoId || '');
    if (!VIDEO_ID_RE.test(id)) return '';
    const dir = chatVideosDir();
    for (const ext of VIDEO_LOAD_EXTS) {
      const filePath = path.join(dir, `${id}.${ext}`);
      try {
        if (fs.existsSync(filePath)) return filePath;
      } catch {}
    }
    return '';
  }

  function loadChatImage(imageId) {
    const id = String(imageId || '');
    if (!IMAGE_ID_RE.test(id)) return { ok: false, error: '无效的图片标识' };
    const dir = chatImagesDir();
    for (const ext of IMAGE_LOAD_EXTS) {
      const filePath = path.join(dir, `${id}.${ext}`);
      try {
        if (!fs.existsSync(filePath)) continue;
        const buf = fs.readFileSync(filePath);
        const mime = sniffImageMime(buf) || `image/${ext === 'jpg' ? 'jpeg' : ext}`;
        return { ok: true, dataUrl: `data:${mime};base64,${buf.toString('base64')}` };
      } catch {
        return { ok: false, error: '读取图片失败' };
      }
    }
    return { ok: false, error: '图片文件已不存在' };
  }

  function scanChatMediaDir(dir, kind) {
    const out = [];
    try {
      if (!fs.existsSync(dir)) return out;
      for (const name of fs.readdirSync(dir)) {
        try {
          const st = fs.statSync(path.join(dir, name));
          if (!st.isFile()) continue;
          out.push({ name, size: st.size, mtimeMs: st.mtimeMs });
        } catch {}
      }
    } catch {}
    return out;
  }

  function mediaRefsFromPayload(payload) {
    const p = payload && typeof payload === 'object' ? payload : {};
    const src = p.refs && typeof p.refs === 'object' ? p.refs : p;
    return {
      imageIds: Array.isArray(src.imageIds) ? src.imageIds : [],
      videoIds: Array.isArray(src.videoIds) ? src.videoIds : [],
      keepImageIds: Array.isArray(src.keepImageIds) ? src.keepImageIds : [],
      keepVideoIds: Array.isArray(src.keepVideoIds) ? src.keepVideoIds : []
    };
  }

  function computeChatMediaPlan(payload) {
    const refs = mediaRefsFromPayload(payload);
    const imageFiles = scanChatMediaDir(chatImagesDir(), 'image');
    const videoFiles = scanChatMediaDir(chatVideosDir(), 'video');
    return gc.planCleanup({ imageFiles, videoFiles, refs, now: now() });
  }

  function chatMediaStats(payload) {
    const plan = computeChatMediaPlan(payload);
    const stats = { images: {}, videos: {} };
    for (const kind of ['images', 'videos']) {
      const dir = kind === 'images' ? chatImagesDir() : chatVideosDir();
      const files = scanChatMediaDir(dir, kind === 'images' ? 'image' : 'video');
      const managed = files.filter((f) => gc.parseManagedFile(f.name, kind === 'images' ? 'image' : 'video'));
      const bytes = managed.reduce((n, f) => n + (Number(f.size) || 0), 0);
      stats[kind] = { count: managed.length, bytes };
    }
    return {
      ok: true,
      images: stats.images,
      videos: stats.videos,
      totalBytes: stats.images.bytes + stats.videos.bytes,
      pendingImages: plan.imageDelete.length,
      pendingVideos: plan.videoDelete.length,
      pendingBytes: plan.summary.deleteBytes,
      ffmpeg: getFfmpegStatus(),
      whisperModel: getSettings().whisperModel || 'base-q5_1'
    };
  }

  function cleanupChatMedia(payload) {
    const p = payload && typeof payload === 'object' ? payload : {};
    const plan = computeChatMediaPlan(p);
    const deleted = { images: 0, videos: 0 };
    let freedBytes = 0;
    const errors = [];
    const removeList = (dir, files, kind, key) => {
      for (const f of files) {
        const safeName = path.basename(String(f.name || ''));
        if (!gc.parseManagedFile(safeName, kind)) continue;
        const full = path.join(dir, safeName);
        if (path.dirname(full) !== dir) continue;
        try {
          fs.unlinkSync(full);
          deleted[key] += 1;
          freedBytes += Number(f.size) || 0;
        } catch (err) {
          if (err && err.code !== 'ENOENT') errors.push(`${safeName}: ${err.message}`);
        }
      }
    };
    removeList(chatImagesDir(), plan.imageDelete, 'image', 'images');
    removeList(chatVideosDir(), plan.videoDelete, 'video', 'videos');
    const summary = `聊天媒体清理${p.auto ? '（自动）' : ''}：图片 ${deleted.images} 个 / 视频 ${deleted.videos} 个，释放 ${Math.round(freedBytes / 1024)} KB`;
    if (deleted.images || deleted.videos) pushLog(summary, 'sys');
    else if (!p.auto) pushLog(`${summary}（无可清理文件）`, 'sys');
    return {
      ok: true,
      deletedImages: deleted.images,
      deletedVideos: deleted.videos,
      freedBytes,
      plannedBytes: plan.summary.deleteBytes,
      errors
    };
  }

  return {
    chatImagesDir,
    chatVideosDir,
    persistChatVideo,
    persistChatImage,
    importImageBuffer,
    loadChatVideoData,
    findChatVideoPath,
    loadChatImage,
    scanChatMediaDir,
    mediaRefsFromPayload,
    computeChatMediaPlan,
    chatMediaStats,
    cleanupChatMedia
  };
}

module.exports = {
  createChatMediaStore,
  sniffImageMime,
  sniffVideoMime,
  clipboardImageStamp,
  IMAGE_MAX_BYTES,
  VIDEO_MAX_BYTES,
  IMAGE_EXTS,
  VIDEO_EXTS,
  IMAGE_EXT_FOR_MIME,
  VIDEO_EXT_FOR_MIME
};
