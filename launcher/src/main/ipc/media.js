'use strict';

/**
 * 媒体 IPC 适配层（v4.8.0 架构 P1b，自 main.js registerIpc 纯搬移）
 *   - 聊天图片/视频附件落盘与读回、占用统计与孤儿清理
 *   - ffmpeg 双引擎兜底（探测 / 抽帧 / 任务取消）
 *   - whisper 本地音轨转写（按需模型下载 / 取消 / 转写）
 *   - 剪贴板 / 拖拽的无路径 File 字节流落盘
 */

function registerMediaIpc(ctx) {
  const { ipcMain, dialog } = ctx;
  const {
    mediaTools, mediaJobs,
    ffmpegStatus, whisperStatusPayload, requireFfmpeg, findChatVideoPath, runFfmpegJob,
    downloadWhisperModel, removeWhisperModel, transcribeAudioChunk, extractAudioFromVideo,
    loadChatVideoData, chatMediaStats, cleanupChatMedia, loadChatImage,
    importImageBuffer, persistChatVideo, sniffVideoMime, clipboardImageStamp,
    IMAGE_MAX_BYTES, VIDEO_MAX_BYTES, VIDEO_EXT_FOR_MIME, IMAGE_EXTS
  } = ctx;

  // v4.3：视频附件按需读回 data URL（渲染层 <video> 拆帧，不依赖 ffmpeg）
  ipcMain.handle('app:loadVideoData', (_e, videoId) => loadChatVideoData(videoId));

  // v4.4：聊天媒体占用统计与孤儿清理
  ipcMain.handle('app:chatMediaStats', (_e, payload) => chatMediaStats(payload));
  ipcMain.handle('app:cleanupChatMedia', (_e, payload) => cleanupChatMedia(payload));

  // v4.5：视频兼容双引擎（ffmpeg 兜底）
  ipcMain.handle('app:mediaToolsStatus', () => ({ ok: true, ffmpeg: ffmpegStatus(), whisper: whisperStatusPayload() }));
  ipcMain.handle('app:pickFfmpeg', async () => {
    try {
      const res = await dialog.showOpenDialog(ctx.win, {
        title: '选择 ffmpeg 可执行文件',
        properties: ['openFile'],
        filters: [{ name: 'ffmpeg', extensions: process.platform === 'win32' ? ['exe'] : ['*'] }]
      });
      if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
      const p = res.filePaths[0];
      const probed = mediaTools.probeFfmpeg(p);
      if (!probed.ok) return { ok: false, error: probed.error || '该文件不是可运行的 ffmpeg' };
      return { ok: true, path: p, version: probed.version || '' };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });
  ipcMain.handle('app:probeFfmpeg', async (_e, payload) => {
    const p = payload && typeof payload === 'object' ? String(payload.path || '').trim() : '';
    if (p) {
      const probed = mediaTools.probeFfmpeg(p);
      return probed.ok ? { ok: true, path: p, version: probed.version || '', source: 'custom' } : probed;
    }
    return ffmpegStatus();
  });
  ipcMain.handle('app:mediaJobCancel', (_e, jobId) => {
    const key = String(jobId || '').slice(0, 80);
    const c = mediaJobs.get(key);
    if (c) {
      try { c.abort(); } catch {}
      return { ok: true };
    }
    return { ok: false };
  });
  ipcMain.handle('app:ffmpegProbeVideo', async (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    try {
      const ff = requireFfmpeg();
      if (!ff.ok) return ff;
      const filePath = findChatVideoPath(p.videoId);
      if (!filePath) return { ok: false, error: '视频文件已不存在' };
      const info = await mediaTools.probeVideo(ff.path, filePath);
      if (!info.ok) return info;
      return { ok: true, ...info, engine: 'ffmpeg', ffmpegPath: ff.path };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });
  ipcMain.handle('app:ffmpegProbeFrames', async (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    try {
      const ff = requireFfmpeg();
      if (!ff.ok) return ff;
      const filePath = findChatVideoPath(p.videoId);
      if (!filePath) return { ok: false, error: '视频文件已不存在' };
      return await runFfmpegJob(p.jobId, async (signal) => {
        let duration = Number(p.duration) || 0;
        let width = Number(p.width) || 0;
        let height = Number(p.height) || 0;
        let codec = '';
        if (!(duration > 0)) {
          const info = await mediaTools.probeVideo(ff.path, filePath);
          if (!info.ok) return info;
          duration = info.duration;
          width = info.width;
          height = info.height;
          codec = info.codec;
        }
        const r = await mediaTools.probeFrames(ff.path, filePath, duration, Number(p.count) || 48, { signal });
        if (!r.ok) return r;
        return { ok: true, duration, width, height, codec, frames: r.frames, engine: 'ffmpeg' };
      });
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });
  ipcMain.handle('app:ffmpegExtractFrames', async (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    try {
      const ff = requireFfmpeg();
      if (!ff.ok) return ff;
      const filePath = findChatVideoPath(p.videoId);
      if (!filePath) return { ok: false, error: '视频文件已不存在' };
      const times = (Array.isArray(p.times) ? p.times : []).slice(0, 24).map((t) => Math.max(0, Number(t) || 0));
      if (!times.length) return { ok: false, error: '未指定抽帧时间点' };
      return await runFfmpegJob(p.jobId, async (signal) => {
        const r = await mediaTools.extractFramesAt(ff.path, filePath, times, {
          maxEdge: Number(p.maxEdge) || 768,
          signal
        });
        if (!r.ok) return r;
        return { ok: true, frames: r.frames, engine: 'ffmpeg' };
      });
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });

  // v4.6：本地音轨转写（whisper-cli + 按需模型下载）
  ipcMain.handle('app:whisperStatus', () => whisperStatusPayload());
  ipcMain.handle('app:whisperDownloadModel', async (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    return downloadWhisperModel(p.model || ctx.settings.whisperModel);
  });
  ipcMain.handle('app:whisperCancelDownload', () => {
    const job = ctx.whisperDownloadJob;
    if (job) {
      try { job.controller.abort(); } catch {}
      return { ok: true };
    }
    return { ok: false };
  });
  ipcMain.handle('app:whisperRemoveModel', (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    return removeWhisperModel(p.model || ctx.settings.whisperModel);
  });
  ipcMain.handle('app:transcribeAudio', (_e, payload) => transcribeAudioChunk(payload));
  ipcMain.handle('app:extractAudioWav', (_e, payload) => extractAudioFromVideo(payload));

  // v4.1：浏览器拖拽 / Ctrl+V 得到的无本地路径图片 File → 字节流落盘
  ipcMain.handle('app:importImageData', (_e, payload) => {
    try {
      const p = payload && typeof payload === 'object' ? payload : {};
      const b64 = typeof p.dataBase64 === 'string' ? p.dataBase64.replace(/^data:[^;]+;base64,/i, '') : '';
      if (!b64) return { ok: false, error: '图片内容为空' };
      if (b64.length > Math.ceil((IMAGE_MAX_BYTES * 4) / 3) + 16) return { ok: false, error: `图片超过 ${Math.round(IMAGE_MAX_BYTES / 1024 / 1024)} MB 上限` };
      const buf = Buffer.from(b64, 'base64');
      const ext = ctx.path.extname(String(p.name || '')).slice(1).toLowerCase();
      const fallbackName = `粘贴图片-${clipboardImageStamp()}.${IMAGE_EXTS.includes(ext) ? ext : 'png'}`;
      const file = importImageBuffer(buf, String(p.name || '').trim() || fallbackName);
      return { ok: true, file };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });

  // v4.3：浏览器拖拽 / Ctrl+V 得到的无本地路径视频 File → 校验后落盘，返回视频描述（拆帧由渲染层完成）
  ipcMain.handle('app:importVideoData', (_e, payload) => {
    try {
      const p = payload && typeof payload === 'object' ? payload : {};
      const b64 = typeof p.dataBase64 === 'string' ? p.dataBase64.replace(/^data:[^;]+;base64,/i, '') : '';
      if (!b64) return { ok: false, error: '视频内容为空' };
      if (b64.length > Math.ceil((VIDEO_MAX_BYTES * 4) / 3) + 16) return { ok: false, error: `视频超过 ${Math.round(VIDEO_MAX_BYTES / 1024 / 1024)} MB 上限` };
      const buf = Buffer.from(b64, 'base64');
      const mime = sniffVideoMime(buf);
      if (!mime) return { ok: false, error: '视频格式无效或不受支持（仅支持 MP4 / M4V / WebM / MOV / OGV）' };
      const saved = persistChatVideo(buf, mime);
      const rawName = String(p.name || '').trim();
      const ext = VIDEO_EXT_FOR_MIME[mime] || 'mp4';
      const name = rawName || `粘贴视频-${clipboardImageStamp()}.${ext}`;
      return { ok: true, file: { kind: 'video', videoId: saved.id, name, size: buf.length, mime } };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });

  ipcMain.handle('app:loadImage', (_e, imageId) => loadChatImage(imageId));
}

module.exports = { registerMediaIpc };
