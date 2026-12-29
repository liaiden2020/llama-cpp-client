'use strict';
/*
 * v4.4 历史聊天媒体孤儿文件清理（纯逻辑，无 Electron 依赖，可单独单测）
 * - 图片：仅当未被任何会话/待发附件/水合任务引用，且 mtime 超过宽限期（默认 10 分钟）时删除
 * - 视频：消息展示只用关键帧，原视频保留 24 小时 TTL；未引用且过宽限期也可提前清理
 * - 只处理白名单目录中、文件名符合 img_/vid_ 规则的受管文件，其他文件一律不碰
 */

const path = require('path');

const IMAGE_ID_RE = /^img_[a-z0-9_]{6,48}$/;
const VIDEO_ID_RE = /^vid_[a-z0-9_]{6,48}$/;
const DEFAULT_GRACE_MS = 10 * 60 * 1000;
const DEFAULT_VIDEO_TTL_MS = 24 * 60 * 60 * 1000;
const MANAGED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
const MANAGED_VIDEO_EXTS = new Set(['.mp4', '.m4v', '.webm', '.mov', '.ogv', '.mkv', '.avi', '.wmv', '.flv', '.mts', '.m2ts', '.3gp']);

function toIdSet(value) {
  if (value instanceof Set) return new Set(Array.from(value).filter(Boolean).map(String));
  if (Array.isArray(value)) return new Set(value.filter(Boolean).map(String));
  return new Set();
}

function parseManagedFile(name, kind) {
  const base = path.basename(String(name || ''));
  const ext = path.extname(base).toLowerCase();
  const id = base.slice(0, base.length - ext.length);
  if (kind === 'image') {
    if (!MANAGED_IMAGE_EXTS.has(ext) || !IMAGE_ID_RE.test(id)) return null;
  } else if (kind === 'video') {
    if (!MANAGED_VIDEO_EXTS.has(ext) || !VIDEO_ID_RE.test(id)) return null;
  } else {
    return null;
  }
  return { id, ext, base };
}

/**
 * 从会话消息附件数组收集引用
 * @param {Array} conversations
 * @returns {{images:Set<string>, videos:Set<string>, frames:Set<string>}}
 */
function collectConversationRefs(conversations) {
  const images = new Set();
  const videos = new Set();
  const frames = new Set();
  const visitAttachment = (att) => {
    if (!att || typeof att !== 'object') return;
    if (att.kind === 'image') {
      if (typeof att.imageId === 'string' && att.imageId) images.add(att.imageId);
      return;
    }
    if (att.kind === 'video') {
      if (typeof att.videoId === 'string' && att.videoId) videos.add(att.videoId);
      const ids = Array.isArray(att.frameIds)
        ? att.frameIds
        : Array.isArray(att.frames)
          ? att.frames.map((f) => (f && (f.imageId || f.id)) || '')
          : [];
      for (const id of ids) {
        if (typeof id === 'string' && id) {
          frames.add(id);
          images.add(id);
        }
      }
      if (typeof att.posterId === 'string' && att.posterId) {
        frames.add(att.posterId);
        images.add(att.posterId);
      }
      return;
    }
  };
  for (const conv of Array.isArray(conversations) ? conversations : []) {
    if (!conv || !Array.isArray(conv.messages)) continue;
    for (const msg of conv.messages) {
      if (!msg || !Array.isArray(msg.attachments)) continue;
      for (const att of msg.attachments) visitAttachment(att);
    }
  }
  return { images, videos, frames };
}

/** 把 renderer 传入的引用/保护集合归一化 */
function normalizeRefs(refs) {
  const r = refs && typeof refs === 'object' ? refs : {};
  const imageIds = toIdSet(r.imageIds);
  const videoIds = toIdSet(r.videoIds);
  const keepImageIds = toIdSet(r.keepImageIds);
  const keepVideoIds = toIdSet(r.keepVideoIds);
  for (const id of keepImageIds) imageIds.add(id);
  for (const id of keepVideoIds) videoIds.add(id);
  return { imageIds, videoIds, keepVideoIds };
}

/**
 * 计算清理计划（不触碰文件系统）
 * @param {{imageFiles?:Array<{name:string,size:number,mtimeMs:number}>, videoFiles?:Array<...>, refs?:object, now?:number, graceMs?:number, videoTtlMs?:number}} opts
 */
function planCleanup(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const now = Number.isFinite(Number(o.now)) ? Number(o.now) : Date.now();
  const graceMs = Number.isFinite(Number(o.graceMs)) ? Number(o.graceMs) : DEFAULT_GRACE_MS;
  const videoTtlMs = Number.isFinite(Number(o.videoTtlMs)) ? Number(o.videoTtlMs) : DEFAULT_VIDEO_TTL_MS;
  const refs = normalizeRefs(o.refs);
  const imageFiles = Array.isArray(o.imageFiles) ? o.imageFiles : [];
  const videoFiles = Array.isArray(o.videoFiles) ? o.videoFiles : [];

  const imageDelete = [];
  const imageKeep = [];
  let imageUnmanaged = 0;
  let imageBytesTotal = 0;
  for (const file of imageFiles) {
    const parsed = parseManagedFile(file && file.name, 'image');
    const size = Math.max(0, Number(file && file.size) || 0);
    imageBytesTotal += size;
    if (!parsed) {
      imageUnmanaged += 1;
      continue;
    }
    const age = now - (Number(file.mtimeMs) || 0);
    const referenced = refs.imageIds.has(parsed.id);
    if (referenced || age < graceMs) imageKeep.push({ name: parsed.base, id: parsed.id, size });
    else imageDelete.push({ name: parsed.base, id: parsed.id, size, reason: 'orphan' });
  }

  const videoDelete = [];
  const videoKeep = [];
  let videoUnmanaged = 0;
  let videoBytesTotal = 0;
  for (const file of videoFiles) {
    const parsed = parseManagedFile(file && file.name, 'video');
    const size = Math.max(0, Number(file && file.size) || 0);
    videoBytesTotal += size;
    if (!parsed) {
      videoUnmanaged += 1;
      continue;
    }
    const age = now - (Number(file.mtimeMs) || 0);
    const referenced = refs.videoIds.has(parsed.id) || refs.keepVideoIds.has(parsed.id);
    const protectedNow = refs.keepVideoIds.has(parsed.id) || age < graceMs;
    let reason = '';
    if (!protectedNow && age >= videoTtlMs) reason = 'expired';
    else if (!referenced && !protectedNow) reason = 'orphan';
    if (reason) videoDelete.push({ name: parsed.base, id: parsed.id, size, reason });
    else videoKeep.push({ name: parsed.base, id: parsed.id, size });
  }

  let imageUnmanagedBytes = 0;
  for (const file of imageFiles) {
    const parsed = parseManagedFile(file && file.name, 'image');
    if (!parsed) imageUnmanagedBytes += Math.max(0, Number(file && file.size) || 0);
  }
  let videoUnmanagedBytes = 0;
  for (const file of videoFiles) {
    const parsed = parseManagedFile(file && file.name, 'video');
    if (!parsed) videoUnmanagedBytes += Math.max(0, Number(file && file.size) || 0);
  }
  const sum = (list) => list.reduce((n, f) => n + (Number(f.size) || 0), 0);
  return {
    now,
    graceMs,
    videoTtlMs,
    imageDelete,
    imageKeep,
    videoDelete,
    videoKeep,
    imageUnmanaged,
    videoUnmanaged,
    summary: {
      images: { count: imageFiles.length - imageUnmanaged, bytes: imageBytesTotal - imageUnmanagedBytes, deleteCount: imageDelete.length, deleteBytes: sum(imageDelete), unmanaged: imageUnmanaged },
      videos: { count: videoFiles.length - videoUnmanaged, bytes: videoBytesTotal - videoUnmanagedBytes, deleteCount: videoDelete.length, deleteBytes: sum(videoDelete), unmanaged: videoUnmanaged },
      deleteCount: imageDelete.length + videoDelete.length,
      deleteBytes: sum(imageDelete) + sum(videoDelete),
      totalBytes: imageBytesTotal + videoBytesTotal
    }
  };
}

module.exports = {
  IMAGE_ID_RE,
  VIDEO_ID_RE,
  DEFAULT_GRACE_MS,
  DEFAULT_VIDEO_TTL_MS,
  parseManagedFile,
  collectConversationRefs,
  normalizeRefs,
  planCleanup
};