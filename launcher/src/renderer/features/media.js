(() => {
  'use strict';
  /**
   * v4.8.0 P5 渲染层切片：media.js（无打包器 / 经典脚本 / 零依赖）。
   * 媒体域：图片/视频附件判定与读取、视频抽帧（浏览器 + ffmpeg 兜底）、音轨转写（WAV 编码/切片/whisper 调用与进度 UI）、媒体设置、缓存统计与清理治理。
   * 状态读写经 ctx.state（chat.js 的 live accessor）；共享函数/常量在 init 时从 ctx 解构。
   */
  const LT = window.LT;
  if (!LT) throw new Error('kernel.js 必须在 media.js 之前加载');
  LT.registerFeature('media', (ctx) => {
    const S = ctx.state;
    const { $, api, imageDataUrlCache } = ctx;
    const { toast, renderAttachments, bytesToBase64, fmtBytes, onUpdateSettings } = ctx;

  function isImageAttachment(att) {
    if (!att || typeof att !== 'object') return false;
    return att.kind === 'image' || (!att.kind && !!att.imageId && typeof att.content !== 'string');
  }

  function isVideoAttachment(att) {
    return !!(att && typeof att === 'object' && att.kind === 'video');
  }

  function videoFrameIds(att) {
    if (!att) return [];
    if (Array.isArray(att.frameIds)) return att.frameIds.filter(Boolean);
    if (Array.isArray(att.frames)) return att.frames.map((f) => (f && f.imageId) || '').filter(Boolean);
    return [];
  }

  async function loadImageDataUrl(imageId) {
    const id = String(imageId || '');
    if (!id) return '';
    if (imageDataUrlCache.has(id)) return imageDataUrlCache.get(id);
    if (!api.loadImage) return '';
    try {
      const r = await api.loadImage(id);
      if (r && r.ok && typeof r.dataUrl === 'string' && r.dataUrl) {
        imageDataUrlCache.set(id, r.dataUrl);
        return r.dataUrl;
      }
    } catch {
      /* 读取失败按缺失处理 */
    }
    return '';
  }

  // ------------------------------------------------------------------
  // v4.3 视频识别：主进程落盘视频，渲染层用 <video> + <canvas> 抽关键帧为 JPEG，
  // 帧图片再走图片通道持久化，以多张 image_url 随消息送入视觉模型（不依赖 ffmpeg）
  // ------------------------------------------------------------------
  const VIDEO_FRAME_MAX_EDGE = 768;
  const STORAGE_VIDEO_MODE = 'llamaLauncher.videoSamplingMode.v1';
  const hydratingMedia = new Set();
  const VideoSampling = window.VideoSampling;

  function videoSamplingMode() {
    try {
      return localStorage.getItem(STORAGE_VIDEO_MODE) === 'fine' ? 'fine' : 'adaptive';
    } catch {
      return 'adaptive';
    }
  }

  function throwIfAborted(signal) {
    if (signal && signal.aborted) {
      const err = new Error('已取消');
      err.aborted = true;
      throw err;
    }
  }

  let mediaTaskEl = null;
  let mediaTaskCancelHandler = null;

  /** 视频分析进度条（可取消） */
  function beginMediaTask(initialText) {
    const jobId = `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const controller = new AbortController();
    const box = $('mediaTask');
    const text = $('mediaTaskText');
    const bar = $('mediaTaskBar');
    const cancelBtn = $('btnMediaTaskCancel');
    mediaTaskEl = box;
    if (box) box.hidden = false;
    const update = (percent, label) => {
      if (label && text) text.textContent = label;
      const p = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
      if (bar) bar.style.width = `${p}%`;
      if (box) box.setAttribute('aria-valuenow', String(p));
    };
    update(3, initialText || '正在分析视频画面…');
    if (mediaTaskCancelHandler && cancelBtn) cancelBtn.removeEventListener('click', mediaTaskCancelHandler);
    mediaTaskCancelHandler = () => {
      try { controller.abort(); } catch {}
      if (api.mediaJobCancel) api.mediaJobCancel(jobId).catch(() => {});
      update(100, '正在取消…');
    };
    if (cancelBtn) cancelBtn.addEventListener('click', mediaTaskCancelHandler);
    return {
      jobId,
      signal: controller.signal,
      update,
      close() {
        if (cancelBtn && mediaTaskCancelHandler) cancelBtn.removeEventListener('click', mediaTaskCancelHandler);
        mediaTaskCancelHandler = null;
        if (box && box === mediaTaskEl) box.hidden = true;
        if (mediaTaskEl === box) mediaTaskEl = null;
      }
    };
  }

  function fmtVideoDuration(sec) {
    const n = Number(sec);
    if (!Number.isFinite(n) || n <= 0) return '时长未知';
    if (n < 60) return `${n.toFixed(1)} 秒`;
    const m = Math.floor(n / 60);
    const s = Math.round(n % 60);
    return `${m} 分 ${s} 秒`;
  }

  function videoBlobFromIpc(raw) {
    if (!raw) return null;
    if (raw instanceof Uint8Array) return raw;
    if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
    if (raw.type === 'Buffer' && Array.isArray(raw.data)) return new Uint8Array(raw.data);
    if (Array.isArray(raw)) return new Uint8Array(raw);
    return null;
  }

  function waitVideoFrameReady(video) {
    if (video.readyState >= 2) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        video.removeEventListener('loadeddata', onReady);
        video.removeEventListener('canplay', onReady);
        video.removeEventListener('error', onErr);
        if (err) reject(err);
        else resolve();
      };
      const onReady = () => finish(null);
      const onErr = () => finish(new Error('无法解码该视频（仅支持 H.264 / VP8 / VP9 / AV1 等内建编码）'));
      const timer = setTimeout(() => finish(new Error('读取视频首帧超时')), 8000);
      video.addEventListener('loadeddata', onReady);
      video.addEventListener('canplay', onReady);
      video.addEventListener('error', onErr);
    });
  }

  function seekVideoTo(video, t) {
    return new Promise((resolve, reject) => {
      if (Math.abs((Number(video.currentTime) || 0) - t) < 0.002) {
        // duration 未知或首帧就是 0s 时，浏览器可能不会派发 seeked，等首帧就绪即可
        waitVideoFrameReady(video).then(() => requestAnimationFrame(() => resolve()), reject);
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        video.removeEventListener('seeked', onSeeked);
        reject(new Error('视频跳帧超时'));
      }, 8000);
      const onSeeked = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      video.addEventListener('seeked', onSeeked);
      try {
        video.currentTime = t;
      } catch (err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        video.removeEventListener('seeked', onSeeked);
        reject(err);
      }
    });
  }

  function extractVideoFramesFromSource(srcURL, options) {
    const opts = options && typeof options === 'object' ? options : {};
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
    const signal = opts.signal || null;
    const mode = opts.mode || videoSamplingMode();
    return new Promise((resolve, reject) => {
      const video = document.createElement('video');
      video.preload = 'auto';
      video.muted = true;
      video.playsInline = true;
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        try {
          video.removeAttribute('src');
          video.load();
        } catch {}
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const onAbort = () => {
        const err = new Error('已取消');
        err.aborted = true;
        fail(err);
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      const timer = setTimeout(() => fail(new Error('读取视频超时（视频编码可能不受支持）')), 45000);
      video.addEventListener('error', () => fail(new Error('浏览器无法解码该视频（可能为 HEVC / ProRes / MKV 等格式）')));
      video.addEventListener('loadedmetadata', async () => {
        try {
          throwIfAborted(signal);
          const vw = Number(video.videoWidth) || 0;
          const vh = Number(video.videoHeight) || 0;
          if (!vw || !vh) {
            fail(new Error('无法读取视频画面尺寸'));
            return;
          }
          if (!Number.isFinite(video.duration) || video.duration <= 0) {
            // MediaRecorder / 屏幕录制生成的 WebM 常见 duration=Infinity：先跳到极大时间逼出真实时长
            await new Promise((resolve) => {
              let done = false;
              const finish = () => {
                if (done) return;
                done = true;
                video.removeEventListener('durationchange', onDur);
                clearTimeout(timer);
                resolve();
              };
              const onDur = () => {
                if (Number.isFinite(video.duration) && video.duration > 0) finish();
              };
              const timer = setTimeout(finish, 1600);
              video.addEventListener('durationchange', onDur);
              try {
                video.currentTime = 1e7;
              } catch {
                finish();
              }
            });
          }
          throwIfAborted(signal);
          const rawDur = Number(video.duration);
          const duration = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 0;
          let times = [0];
          let sampling = { mode: 'uniform', budget: 1, probes: 1, sceneCuts: [] };
          if (duration > 0) {
            const pCount = VideoSampling.probeCount(duration);
            const pTimes = VideoSampling.probeTimes(duration, pCount);
            const probeCanvas = document.createElement('canvas');
            probeCanvas.width = 64;
            probeCanvas.height = 36;
            const pctx = probeCanvas.getContext('2d', { willReadFrequently: true });
            const features = [];
            for (let i = 0; i < pTimes.length; i++) {
              throwIfAborted(signal);
              onProgress(5 + Math.round((i / pTimes.length) * 50), `分析画面变化 ${i + 1}/${pTimes.length}`);
              await seekVideoTo(video, pTimes[i]);
              throwIfAborted(signal);
              pctx.drawImage(video, 0, 0, 64, 36);
              const img = pctx.getImageData(0, 0, 64, 36);
              features.push(VideoSampling.extractFeature(img.data, 64, 36));
            }
            throwIfAborted(signal);
            const plan = VideoSampling.planSampling({ duration, probeTimes: pTimes, features, mode });
            times = plan.times;
            sampling = { mode: plan.mode, budget: plan.budget, probes: plan.probes, sceneCuts: plan.sceneCuts };
          }
          const scale = Math.min(1, VIDEO_FRAME_MAX_EDGE / Math.max(vw, vh));
          const cw = Math.max(1, Math.round(vw * scale));
          const ch = Math.max(1, Math.round(vh * scale));
          const canvas = document.createElement('canvas');
          canvas.width = cw;
          canvas.height = ch;
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('无法创建视频抽帧画布');
          const frames = [];
          for (let i = 0; i < times.length; i++) {
            throwIfAborted(signal);
            const t = times[i];
            onProgress(58 + Math.round(((i + 1) / times.length) * 38), `提取关键帧 ${i + 1}/${times.length}`);
            await seekVideoTo(video, t);
            throwIfAborted(signal);
            await new Promise((r) => requestAnimationFrame(r));
            ctx.drawImage(video, 0, 0, cw, ch);
            const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.84));
            if (!blob) throw new Error('视频帧编码失败');
            const bytes = new Uint8Array(await blob.arrayBuffer());
            if (!bytes.length) throw new Error('视频帧内容为空');
            frames.push({ ts: t, bytes, width: cw, height: ch });
          }
          if (settled) return;
          settled = true;
          onProgress(98, '保存关键帧');
          cleanup();
          resolve({ duration, width: vw, height: vh, frames, sampling, engine: 'browser' });
        } catch (err) {
          fail(err);
        }
      });
      try {
        video.src = srcURL;
      } catch (err) {
        fail(err);
      }
    });
  }

  // v4.5：ffmpeg 兜底路径——主进程负责探针/抽帧，渲染层只解码小图计算画面变化并复用同一套采样决策
  async function featuresFromJpegBytes(list) {
    const out = [];
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 36;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    for (const raw of list || []) {
      const bytes = videoBlobFromIpc(raw);
      if (!bytes || !bytes.length) continue;
      const blob = new Blob([bytes], { type: 'image/jpeg' });
      let bmp = null;
      try {
        bmp = await createImageBitmap(blob);
        ctx.drawImage(bmp, 0, 0, 64, 36);
        const img = ctx.getImageData(0, 0, 64, 36);
        out.push(VideoSampling.extractFeature(img.data, 64, 36));
      } catch {
        /* 跳过损坏探针帧 */
      } finally {
        if (bmp && bmp.close) {
          try { bmp.close(); } catch {}
        }
      }
    }
    return out;
  }

  async function extractVideoFramesWithFfmpeg(desc, opts) {
    const o = opts || {};
    const onProgress = typeof o.onProgress === 'function' ? o.onProgress : () => {};
    const signal = o.signal || null;
    if (!api.ffmpegProbeFrames || !api.ffmpegExtractFrames) throw new Error('当前版本不支持 ffmpeg 兜底');
    const mode = o.mode || videoSamplingMode();
    onProgress(4, '浏览器无法解码，切换 ffmpeg 引擎…');
    const meta = await api.ffmpegProbeVideo({ videoId: desc.videoId });
    throwIfAborted(signal);
    if (!meta || !meta.ok) throw new Error((meta && meta.error) || 'ffmpeg 无法读取该视频');
    const duration = Number(meta.duration) || 0;
    let sampling = { mode: 'uniform', budget: 1, probes: 1, sceneCuts: [] };
    let times = [duration > 0 ? duration * 0.2 : 0];
    if (duration > 0) {
      const pCount = Math.min(64, VideoSampling.probeCount(duration));
      const pTimes = VideoSampling.probeTimes(duration, pCount);
      onProgress(10, `ffmpeg 分析画面变化（${pCount} 个采样点）…`);
      const probeRes = await api.ffmpegProbeFrames({
        videoId: desc.videoId,
        duration,
        width: meta.width,
        height: meta.height,
        count: pCount,
        jobId: o.jobId
      });
      throwIfAborted(signal);
      if (!probeRes || !probeRes.ok) {
        if (probeRes && /取消/.test(probeRes.error || '')) {
          const err = new Error('已取消');
          err.aborted = true;
          throw err;
        }
        throw new Error((probeRes && probeRes.error) || 'ffmpeg 探针抽帧失败');
      }
      onProgress(45, '计算镜头切换点…');
      const features = await featuresFromJpegBytes(probeRes.frames || []);
      const plan = VideoSampling.planSampling({ duration, probeTimes: pTimes.slice(0, features.length || pTimes.length), features, mode });
      times = plan.times;
      sampling = { mode: plan.mode, budget: plan.budget, probes: features.length || pTimes.length, sceneCuts: plan.sceneCuts };
    }
    onProgress(55, `ffmpeg 抽取 ${times.length} 帧关键帧…`);
    const frameRes = await api.ffmpegExtractFrames({
      videoId: desc.videoId,
      times,
      maxEdge: VIDEO_FRAME_MAX_EDGE,
      jobId: o.jobId
    });
    throwIfAborted(signal);
    if (!frameRes || !frameRes.ok) {
      if (frameRes && /取消/.test(frameRes.error || '')) {
        const err = new Error('已取消');
        err.aborted = true;
        throw err;
      }
      throw new Error((frameRes && frameRes.error) || 'ffmpeg 抽帧失败');
    }
    const frames = [];
    for (const fr of frameRes.frames || []) {
      const bytes = videoBlobFromIpc(fr.bytes);
      if (!bytes || !bytes.length) continue;
      frames.push({ ts: Number(fr.ts) || 0, bytes });
    }
    if (!frames.length) throw new Error('ffmpeg 未抽取到有效画面');
    onProgress(96, '保存关键帧');
    return {
      duration,
      width: Number(meta.width) || 0,
      height: Number(meta.height) || 0,
      frames,
      sampling,
      engine: 'ffmpeg',
      codec: meta.codec || ''
    };
  }

  async function hydrateVideoAttachment(desc, hooks) {
    if (!desc || desc.kind !== 'video') return desc;
    if (!desc.videoId) throw new Error('视频标识缺失');
    if (!api.loadVideoData) throw new Error('当前版本不支持视频读取');
    if (!api.importImageData) throw new Error('当前版本不支持视频帧保存');
    const h = hooks && typeof hooks === 'object' ? hooks : {};
    const onProgress = typeof h.onProgress === 'function' ? h.onProgress : () => {};
    const signal = h.signal || null;
    hydratingMedia.add(desc.videoId);
    try {
      const loaded = await api.loadVideoData(desc.videoId);
      if (!loaded || !loaded.ok) throw new Error((loaded && loaded.error) || '读取视频失败');
      let srcURL = '';
      let blobURL = '';
      const bytes = videoBlobFromIpc(loaded.bytes);
      if (bytes && bytes.length) {
        const blob = new Blob([bytes], { type: loaded.mime || desc.mime || 'video/mp4' });
        blobURL = URL.createObjectURL(blob);
        srcURL = blobURL;
      } else if (typeof loaded.dataUrl === 'string' && loaded.dataUrl) {
        srcURL = loaded.dataUrl;
      }
      if (!srcURL) throw new Error('视频内容为空');
      let extracted = null;
      let browserError = null;
      onProgress(3, '浏览器解码视频…');
      try {
        extracted = await extractVideoFramesFromSource(srcURL, {
          mode: h.mode || videoSamplingMode(),
          onProgress: (p, txt) => onProgress(Math.round(p * 0.85), txt),
          signal
        });
      } catch (err) {
        if (err && err.aborted) throw err;
        browserError = err;
      } finally {
        if (blobURL) {
          try { URL.revokeObjectURL(blobURL); } catch {}
        }
      }
      if (!extracted) {
        throwIfAborted(signal);
        try {
          extracted = await extractVideoFramesWithFfmpeg(desc, {
            mode: h.mode || videoSamplingMode(),
            onProgress: (p, txt) => onProgress(Math.max(60, Math.round(p * 0.92)), txt),
            signal,
            jobId: h.jobId
          });
        } catch (err) {
          if (err && err.aborted) throw err;
          const base = (browserError && browserError.message) || '浏览器解码失败';
          throw new Error(`${base}；ffmpeg 兜底也失败：${(err && err.message) || err}。请在「设置 → 媒体与缓存」配置 ffmpeg`);
        }
      }
      throwIfAborted(signal);
      const baseName = String(desc.name || '视频').replace(/\.[^.]+$/, '');
      const frames = [];
      for (let i = 0; i < extracted.frames.length; i++) {
        throwIfAborted(signal);
        const fr = extracted.frames[i];
        onProgress(88 + Math.round(((i + 1) / extracted.frames.length) * 10), `保存关键帧 ${i + 1}/${extracted.frames.length}`);
        const imported = await api.importImageData({
          name: `${baseName}-frame${i + 1}.jpg`,
          dataBase64: bytesToBase64(fr.bytes)
        });
        if (!imported || !imported.ok || !imported.file) throw new Error((imported && imported.error) || '视频帧保存失败');
        frames.push({
          imageId: imported.file.imageId,
          dataUrl: imported.file.dataUrl,
          ts: Number(Number(fr.ts || 0).toFixed(2))
        });
      }
      return {
        ...desc,
        kind: 'video',
        duration: extracted.duration,
        width: extracted.width,
        height: extracted.height,
        frames,
        sampling: extracted.sampling,
        engine: extracted.engine || 'browser'
      };
    } finally {
      hydratingMedia.delete(desc.videoId);
    }
  }

  async function prepareIncomingFiles(files, rejected) {
    const list = Array.isArray(files) ? files : [];
    const rejectedList = Array.isArray(rejected) ? rejected.filter(Boolean).map(String) : [];
    const ready = [];
    for (const f of list) {
      if (f && f.kind === 'video') {
        const task = beginMediaTask(`正在分析视频「${f.name || '视频'}」…`);
        try {
          ready.push(await hydrateVideoAttachment(f, {
            signal: task.signal,
            jobId: task.jobId,
            onProgress: (p, txt) => task.update(p, txt)
          }));
        } catch (err) {
          const aborted = task.signal.aborted || /已取消/.test((err && err.message) || '');
          rejectedList.push(`${(f && f.name) || '视频'}：${aborted ? '已取消' : (err && err.message) || err}`);
          if (aborted) {
            task.close();
            scheduleMediaCleanup(2000);
            break;
          }
          scheduleMediaCleanup(2000);
        } finally {
          task.close();
        }
      } else {
        ready.push(f);
      }
    }
    if (rejectedList.length) scheduleMediaCleanup(2000);
    return { files: ready, rejected: rejectedList };
  }

  // ==================================================================
  // v4.6 本地音轨转写（WebAudio 解码 / 16k PCM16 / 5 分钟切片 / whisper-cli）
  // ==================================================================

  const TRANSCRIBE_CHUNK_SEC = 300;
  const TRANSCRIBE_OVERLAP_SEC = 1;
  const TRANSCRIBE_MAX_SEC = 1800;
  const TRANSCRIPT_MAX_CHARS = 6000;
  let transcribeRunning = false;
  let transcribeDownloadProgress = null;
  let whisperDownloadBusy = false;

  function encodeWavPcm16(pcm, sampleRate) {
    const sr = sampleRate || 16000;
    const n = pcm.length;
    const out = new Uint8Array(44 + n * 2);
    const dv = new DataView(out.buffer);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) out[off + i] = s.charCodeAt(i); };
    writeStr(0, 'RIFF');
    dv.setUint32(4, 36 + n * 2, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true);
    dv.setUint16(22, 1, true);
    dv.setUint32(24, sr, true);
    dv.setUint32(28, sr * 2, true);
    dv.setUint16(32, 2, true);
    dv.setUint16(34, 16, true);
    writeStr(36, 'data');
    dv.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) {
      const s = Math.max(-1, Math.min(1, pcm[i]));
      dv.setInt16(44 + i * 2, s < 0 ? Math.round(s * 32768) : Math.round(s * 32767), true);
    }
    return out;
  }

  function parseWavPcm16Bytes(u8) {
    if (!u8 || u8.length < 44) return { ok: false, error: 'WAV 数据为空' };
    const tag = String.fromCharCode(u8[0], u8[1], u8[2], u8[3]);
    if (tag !== 'RIFF') return { ok: false, error: '不是有效的 WAV 数据' };
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let pos = 12;
    let channels = 0;
    let sr = 0;
    let bits = 0;
    let dataOff = -1;
    let dataLen = 0;
    while (pos + 8 <= u8.length) {
      const id = String.fromCharCode(u8[pos], u8[pos + 1], u8[pos + 2], u8[pos + 3]);
      const size = dv.getUint32(pos + 4, true);
      const body = pos + 8;
      if (id === 'fmt ') {
        channels = dv.getUint16(body + 2, true);
        sr = dv.getUint32(body + 4, true);
        bits = dv.getUint16(body + 14, true);
      } else if (id === 'data') {
        dataOff = body;
        dataLen = Math.min(size, u8.length - body);
        break;
      }
      pos = body + size + (size % 2);
    }
    if (dataOff < 0 || channels !== 1 || sr !== 16000 || bits !== 16) {
      return { ok: false, error: `音频格式不受支持（${sr || '?'}Hz / ${channels || '?'} 声道 / ${bits || '?'}bit）` };
    }
    const n = Math.floor(dataLen / 2);
    const pcm = new Float32Array(n);
    for (let i = 0; i < n; i++) pcm[i] = dv.getInt16(dataOff + i * 2, true) / 32768;
    return { ok: true, pcm, duration: n / 16000 };
  }

  function slicePcmForTranscription(pcm, sr) {
    const total = pcm.length;
    const maxSamples = Math.min(total, TRANSCRIBE_MAX_SEC * sr);
    const truncated = total > maxSamples;
    const chunkSamples = TRANSCRIBE_CHUNK_SEC * sr;
    const overlapSamples = TRANSCRIBE_OVERLAP_SEC * sr;
    if (maxSamples <= chunkSamples + overlapSamples) {
      return { chunks: [{ index: 0, startSec: 0, endSec: maxSamples / sr, pcm: pcm.subarray(0, maxSamples) }], truncated, duration: total / sr };
    }
    const chunks = [];
    let start = 0;
    let index = 0;
    while (start < maxSamples) {
      const end = Math.min(maxSamples, start + chunkSamples);
      chunks.push({ index, startSec: start / sr, endSec: end / sr, pcm: pcm.subarray(start, end) });
      index += 1;
      if (end >= maxSamples) break;
      start = end - overlapSamples;
    }
    return { chunks, truncated, duration: total / sr };
  }

  function mergeTranscriptChunks(chunks) {
    const list = (Array.isArray(chunks) ? chunks : []).filter((c) => c && c.ok !== false).sort((a, b) => Number(a.startSec) - Number(b.startSec));
    let text = '';
    const segments = [];
    let language = '';
    let truncated = false;
    for (const c of list) {
      if (!language && c.language && c.language !== 'auto') language = String(c.language);
      const base = Number(c.startSec) || 0;
      const segs = Array.isArray(c.segments) ? c.segments : [];
      for (const seg of segs) {
        const start = Number(seg.start);
        const end = Number(seg.end);
        const t = String(seg.text || '').replace(/\s+/g, ' ').trim();
        if (!t || !Number.isFinite(start) || !Number.isFinite(end)) continue;
        if (segments.length && start < segments[segments.length - 1].end - 0.05) continue;
        if (text.length >= TRANSCRIPT_MAX_CHARS) { truncated = true; break; }
        let add = t;
        if (text.length + add.length > TRANSCRIPT_MAX_CHARS) {
          add = add.slice(0, Math.max(0, TRANSCRIPT_MAX_CHARS - text.length));
          truncated = true;
        }
        segments.push({ start: Math.round((base + start) * 1000) / 1000, end: Math.round((base + end) * 1000) / 1000, text: add });
        text += (text && !/[\u3000-\u9fff]$/.test(text) ? ' ' : '') + add;
        if (truncated) break;
      }
      if (truncated) break;
    }
    return { language: language || 'auto', text: text.trim(), segments, truncated };
  }

  async function decodeAudioFromVideo(videoBytes, mime, videoId, task) {
    try {
      const ab = videoBytes.buffer.slice(videoBytes.byteOffset, videoBytes.byteOffset + videoBytes.byteLength);
      const AC = window.AudioContext || window.webkitAudioContext;
      const actx = new AC();
      let audioBuf;
      try {
        audioBuf = await actx.decodeAudioData(ab);
      } finally {
        try { await actx.close(); } catch {}
      }
      if (!audioBuf || !audioBuf.numberOfChannels || !audioBuf.length) return { hasAudio: false };
      const frames = Math.max(1, Math.ceil(audioBuf.duration * 16000));
      const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      const off = new OfflineCtx(1, frames, 16000);
      const src = off.createBufferSource();
      src.buffer = audioBuf;
      src.connect(off.destination);
      src.start(0);
      const rendered = await off.startRendering();
      return { hasAudio: true, pcm: rendered.getChannelData(0), duration: audioBuf.duration };
    } catch (err) {
      if (!api.extractAudioWav) throw err;
      task.update(30, '浏览器音轨解码失败，改用 ffmpeg 提取音轨…');
      const r = await api.extractAudioWav({ videoId, jobId: task.jobId });
      if (!r || !r.ok) {
        if (r && r.aborted) { const e = new Error('已取消'); e.aborted = true; throw e; }
        const msg = (r && r.error) || '';
        if (/没有可提取的音轨|does not contain any stream|matches no streams|no audio/i.test(msg)) return { hasAudio: false };
        throw new Error(`音轨提取失败：${msg || (err && err.message) || err}`);
      }
      const wavBytes = videoBlobFromIpc(r.bytes);
      const parsed = parseWavPcm16Bytes(wavBytes);
      if (!parsed.ok) throw new Error(parsed.error);
      return { hasAudio: true, pcm: parsed.pcm, duration: parsed.duration };
    }
  }

  async function ensureWhisperModelForTask(model, task) {
    const st = await api.whisperStatus();
    const info = st && st.models && st.models[model];
    if (info && info.exists && info.valid) return;
    if (!st || !st.engine || !st.engine.available) {
      throw new Error('未找到本地转写引擎 whisper-cli.exe，请重新安装客户端或配置路径');
    }
    task.update(6, `下载转写模型 ${model}（${fmtBytes((info && info.expectedBytes) || 0)}）…`);
    transcribeDownloadProgress = { task, model };
    try {
      const r = await api.whisperDownloadModel({ model });
      if (!r || !r.ok) {
        if (r && r.canceled) { const e = new Error('已取消'); e.aborted = true; throw e; }
        throw new Error((r && r.error) || '转写模型下载失败');
      }
    } finally {
      transcribeDownloadProgress = null;
      refreshWhisperStatus();
    }
  }

  async function runTranscriptionForAttachment(index) {
    const att = S.pendingAttachments[index];
    if (!att || !isVideoAttachment(att) || !att.videoId) return;
    if (transcribeRunning) {
      toast('已有视频正在转写台词，请稍候');
      return;
    }
    if (S.stream || S.toolRunning) {
      toast('当前有任务运行中，请等待结束或先停止');
      return;
    }
    if (!api.transcribeAudio || !api.whisperStatus) {
      toast('本地音轨转写不可用：请更新客户端', true);
      return;
    }
    transcribeRunning = true;
    const task = beginMediaTask(`准备转写「${att.name || '视频'}」台词…`);
    task.signal.addEventListener('abort', () => {
      if (api.whisperCancelDownload) api.whisperCancelDownload().catch(() => {});
    });
    try {
      const st = await api.whisperStatus();
      const model = (st && st.selected) || (S.info && S.info.settings && S.info.settings.whisperModel) || 'base-q5_1';
      if (!st || !st.engine || !st.engine.available) {
        throw new Error('未找到本地转写引擎 whisper-cli.exe，请重新安装客户端或配置路径');
      }
      throwIfAborted(task.signal);
      await ensureWhisperModelForTask(model, task);
      throwIfAborted(task.signal);
      task.update(27, '读取视频音轨…');
      const loaded = await api.loadVideoData(att.videoId);
      if (!loaded || !loaded.ok) throw new Error((loaded && loaded.error) || '视频文件已不存在');
      const bytes = videoBlobFromIpc(loaded.bytes);
      if (!bytes) throw new Error('读取视频数据失败');
      const audio = await decodeAudioFromVideo(bytes, loaded.mime || att.mime, att.videoId, task);
      throwIfAborted(task.signal);
      if (!audio.hasAudio) {
        att.audio = { hasAudio: false, duration: Number(att.duration) || 0 };
        att.transcript = null;
        renderAttachments();
        toast('未检测到音轨，将仅发送视频画面');
        return;
      }
      const sliced = slicePcmForTranscription(audio.pcm, 16000);
      const total = sliced.chunks.length;
      task.update(34, `本地转写音轨（${Math.ceil(audio.duration)} 秒，共 ${total} 段）…`);
      const results = [];
      for (let i = 0; i < total; i++) {
        throwIfAborted(task.signal);
        const c = sliced.chunks[i];
        task.update(36 + Math.round((i / total) * 54), `本地转写 ${i + 1}/${total} 段…`);
        const wav = encodeWavPcm16(c.pcm, 16000);
        const wavBase64 = bytesToBase64(wav);
        const r = await api.transcribeAudio({ wavBase64, language: 'auto', model, jobId: task.jobId });
        throwIfAborted(task.signal);
        if (!r || !r.ok) {
          if (r && r.aborted) { const e = new Error('已取消'); e.aborted = true; throw e; }
          if (r && r.code === 'MODEL_MISSING') throw new Error('转写模型尚未就绪，请在「设置 → 媒体与缓存」下载模型后重试');
          throw new Error((r && r.error) || '音轨转写失败');
        }
        results.push({ index: c.index, startSec: c.startSec, ok: true, language: r.language, segments: r.segments });
      }
      throwIfAborted(task.signal);
      task.update(93, '合并转写结果…');
      const merged = mergeTranscriptChunks(results);
      att.transcript = {
        language: merged.language,
        model,
        text: merged.text,
        segments: merged.segments,
        truncated: !!(merged.truncated || sliced.truncated)
      };
      att.audio = { hasAudio: true, duration: Math.round(audio.duration * 100) / 100 };
      if (S.pendingAttachments.includes(att)) renderAttachments();
      task.update(100, '台词转写完成');
      toast(merged.text
        ? `台词转写完成：${merged.segments.length} 段 · ${merged.text.length} 字${att.transcript.truncated ? '（已截断）' : ''}`
        : '已分析音轨，但未识别到清晰台词');
      refreshMediaStats(false);
    } catch (err) {
      const aborted = task.signal.aborted || (err && err.aborted) || /已取消/.test((err && err.message) || '');
      if (aborted) toast('已取消台词转写');
      else toast(`台词转写失败：${(err && err.message) || err}`, true);
    } finally {
      try { task.close(); } catch {}
      transcribeRunning = false;
    }
  }

  // ==================================================================
  // v4.4 聊天媒体缓存治理 + 媒体设置（v4.5/v4.6 扩展）
  // ==================================================================

  let mediaCleanupTimer = 0;
  let mediaCleanupArmed = false;
  let mediaCleanupArmTimer = 0;
  let mediaCleanupBusy = false;

  function collectLiveMediaRefs() {
    const imageIds = new Set();
    const videoIds = new Set();
    const keepImageIds = new Set();
    const keepVideoIds = new Set();
    const addVideoFrames = (att, target) => {
      const ids = Array.isArray(att.frameIds) ? att.frameIds : Array.isArray(att.frames) ? att.frames.map((f) => (f && f.imageId) || '') : [];
      for (const id of ids) if (id) target.add(String(id));
      if (att.posterId) target.add(String(att.posterId));
    };
    for (const conv of S.conversations || []) {
      if (!conv || !Array.isArray(conv.messages)) continue;
      for (const msg of conv.messages) {
        if (!msg || !Array.isArray(msg.attachments)) continue;
        for (const att of msg.attachments) {
          if (!att || typeof att !== 'object') continue;
          if (att.kind === 'image' && att.imageId) imageIds.add(String(att.imageId));
          else if (att.kind === 'video') {
            if (att.videoId) videoIds.add(String(att.videoId));
            addVideoFrames(att, imageIds);
          }
        }
      }
    }
    for (const f of S.pendingAttachments || []) {
      if (!f || typeof f !== 'object') continue;
      if (f.kind === 'image' && f.imageId) keepImageIds.add(String(f.imageId));
      else if (f.kind === 'video') {
        if (f.videoId) keepVideoIds.add(String(f.videoId));
        const frames = Array.isArray(f.frames) ? f.frames : [];
        for (const fr of frames) if (fr && fr.imageId) keepImageIds.add(String(fr.imageId));
      }
    }
    for (const id of hydratingMedia) {
      if (/^vid_/i.test(id)) keepVideoIds.add(String(id));
      else keepImageIds.add(String(id));
    }
    return {
      imageIds: Array.from(imageIds),
      videoIds: Array.from(videoIds),
      keepImageIds: Array.from(keepImageIds),
      keepVideoIds: Array.from(keepVideoIds)
    };
  }

  function setChip(node, text, cls) {
    if (!node) return;
    node.textContent = text;
    node.className = `chip ${cls || ''}`.trim();
  }

  async function refreshMediaStats(silent) {
    if (!api.chatMediaStats) return null;
    const box = $('mediaStorageStats');
    const refs = collectLiveMediaRefs();
    let st = null;
    try {
      st = await api.chatMediaStats({ refs });
    } catch (err) {
      if (box) box.textContent = `统计失败：${(err && err.message) || err}`;
      return null;
    }
    if (!st || !st.ok) {
      if (box) box.textContent = '暂时无法读取媒体存储统计';
      return null;
    }
    const img = st.images || { count: 0, bytes: 0 };
    const vid = st.videos || { count: 0, bytes: 0 };
    if (box) {
      box.textContent = `图片与关键帧 ${img.count} 个 · ${fmtBytes(img.bytes)}　｜　原视频 ${vid.count} 个 · ${fmtBytes(vid.bytes)}　｜　可自动清理 ${st.pendingImages + st.pendingVideos} 个（${fmtBytes(st.pendingBytes)}）`;
    }
    const ff = st.ffmpeg || {};
    const ffChip = $('mediaFfmpegChip');
    const ffStatus = $('mediaFfmpegStatus');
    if (ff.available) {
      setChip(ffChip, '可用', 'is-ok');
      if (ffStatus) ffStatus.textContent = `已检测到 ffmpeg（来源：${{ custom: '手动指定', env: '环境变量', bundled: '内置目录', path: '系统 PATH' }[ff.source] || ff.source || '自动'}）· ${ff.version || ''}`;
    } else {
      setChip(ffChip, '未配置', 'is-warn');
      if (ffStatus) ffStatus.textContent = '未检测到 ffmpeg：浏览器不支持的格式（HEVC / ProRes / MKV 等）暂无法兜底，请选择 ffmpeg.exe 或加入 PATH。';
    }
    if (!silent && typeof refreshWhisperStatus === 'function') refreshWhisperStatus(st);
    return st;
  }

  async function runAutoMediaCleanup() {
    if (!api.cleanupChatMedia) return;
    if (S.stream || S.toolRunning || hydratingMedia.size) return;
    const refs = collectLiveMediaRefs();
    try {
      const r = await api.cleanupChatMedia({ refs, auto: true });
      if (r && r.ok && (r.deletedImages || r.deletedVideos)) {
        refreshMediaStats(true).catch(() => {});
      }
    } catch {
      /* 自动清理失败不打扰用户，仅保留日志 */
    }
  }

  function scheduleMediaCleanup(delay) {
    if (!api || !api.cleanupChatMedia) return;
    if (mediaCleanupTimer) clearTimeout(mediaCleanupTimer);
    mediaCleanupTimer = setTimeout(() => {
      mediaCleanupTimer = 0;
      runAutoMediaCleanup().catch(() => {});
    }, Math.max(500, Number(delay) || 2000));
  }

  function disarmMediaCleanup() {
    mediaCleanupArmed = false;
    if (mediaCleanupArmTimer) clearTimeout(mediaCleanupArmTimer);
    mediaCleanupArmTimer = 0;
    const btn = $('btnMediaCleanup');
    if (btn) btn.textContent = '清理孤儿文件';
  }

  async function manualMediaCleanup() {
    if (mediaCleanupBusy || !api.cleanupChatMedia) return;
    const btn = $('btnMediaCleanup');
    const result = $('mediaCleanupResult');
    const refs = collectLiveMediaRefs();
    if (!mediaCleanupArmed) {
      const st = await refreshMediaStats(true);
      if (!st) return;
      const pending = Number(st.pendingImages || 0) + Number(st.pendingVideos || 0);
      if (!pending) {
        if (result) {
          result.hidden = false;
          result.textContent = '没有可清理的孤儿文件（被历史消息引用的图片/关键帧和 10 分钟内新文件会自动保留）。';
        }
        return;
      }
      if (S.stream || S.toolRunning || hydratingMedia.size) {
        toast('正在生成回复或处理视频，请稍后再清理聊天媒体', true);
        return;
      }
      mediaCleanupArmed = true;
      if (btn) btn.textContent = `确认清理 ${pending} 个`;
      if (result) {
        result.hidden = false;
        result.textContent = `将清理 ${st.pendingImages} 张未被引用的图片与 ${st.pendingVideos} 个原视频，预计释放 ${fmtBytes(st.pendingBytes)}；历史消息中已保存的关键帧不受影响。再次点击按钮确认。`;
      }
      mediaCleanupArmTimer = setTimeout(disarmMediaCleanup, 8000);
      return;
    }
    mediaCleanupBusy = true;
    if (btn) btn.disabled = true;
    try {
      const r = await api.cleanupChatMedia({ refs, auto: false });
      if (result) {
        result.hidden = false;
        result.textContent = r && r.ok
          ? `已清理 ${r.deletedImages} 张图片、${r.deletedVideos} 个原视频，释放 ${fmtBytes(r.freedBytes)}。${(r.errors || []).length ? ` ${r.errors.length} 个文件删除失败。` : ''}`
          : `清理失败：${(r && r.error) || '未知错误'}`;
      }
      if (r && r.ok) toast(`已清理 ${r.deletedImages + r.deletedVideos} 个聊天媒体文件，释放 ${fmtBytes(r.freedBytes)}`);
    } catch (err) {
      if (result) {
        result.hidden = false;
        result.textContent = `清理失败：${(err && err.message) || err}`;
      }
      toast(`清理失败：${(err && err.message) || err}`, true);
    } finally {
      mediaCleanupBusy = false;
      if (btn) btn.disabled = false;
      disarmMediaCleanup();
      await refreshMediaStats(true);
    }
  }

  let whisperStatusCache = null;

  function updateWhisperProgressUI(evt) {
    const wrap = $('mediaWhisperProgress');
    const bar = $('mediaWhisperBar');
    const txt = $('mediaWhisperProgressText');
    if (!wrap || !evt) return;
    if (evt.status === 'done') {
      wrap.hidden = false;
      wrap.dataset.model = evt.model || '';
      if (bar) bar.style.width = '100%';
      if (txt) txt.textContent = `模型 ${evt.model || ''} 下载完成并通过 SHA256 校验`;
      setTimeout(() => {
        const w = $('mediaWhisperProgress');
        if (w && w.dataset.model === (evt.model || '')) w.hidden = true;
      }, 4000);
      return;
    }
    if (evt.status === 'canceled' || evt.status === 'error') {
      wrap.hidden = false;
      if (bar) bar.style.width = '0%';
      if (txt) txt.textContent = evt.status === 'canceled' ? '已取消下载' : `下载失败：${evt.error || '未知错误'}`;
      return;
    }
    wrap.hidden = false;
    wrap.dataset.model = evt.model || '';
    const pct = Math.max(0, Math.min(100, Number(evt.percent) || 0));
    if (bar) bar.style.width = `${pct}%`;
    if (txt) txt.textContent = `正在下载 ${evt.model || ''} 模型… ${pct}%（${fmtBytes(evt.received || 0)} / ${fmtBytes(evt.total || 0)}）`;
    if (transcribeDownloadProgress && transcribeDownloadProgress.model === evt.model && transcribeDownloadProgress.task) {
      transcribeDownloadProgress.task.update(6 + Math.round(pct * 0.19), `下载转写模型 ${evt.model}… ${pct}%（${fmtBytes(evt.received || 0)}）`);
    }
  }

  async function refreshWhisperStatus(preStats) {
    if (!api.whisperStatus) return null;
    let w = preStats && preStats.whisper ? preStats.whisper : null;
    if (!w) {
      try {
        w = await api.whisperStatus();
      } catch {
        return null;
      }
    }
    whisperStatusCache = w;
    const chip = $('mediaWhisperChip');
    const status = $('mediaWhisperStatus');
    const dl = $('btnWhisperDownload');
    const rm = $('btnWhisperRemove');
    const sel = $('selectWhisperModel');
    const eng = w.engine || {};
    const m = w.selectedModel || {};
    const srcText = { bundled: '内置组件', custom: '手动指定', path: '系统 PATH' }[eng.source] || eng.source || '自动';
    if (sel && document.activeElement !== sel) sel.value = w.selected || 'base-q5_1';
    if (!eng.available) {
      setChip(chip, '引擎缺失', 'is-bad');
      if (status) status.textContent = '未找到 whisper-cli.exe：请重新安装客户端，或在下方指定自定义路径后保存。';
    } else if (m.exists && m.valid) {
      setChip(chip, '就绪', 'is-ok');
      if (status) status.textContent = `转写引擎可用（来源：${srcText}）· 当前模型 ${w.selected}（${m.file}）已就绪 · ${fmtBytes(m.bytes)}`;
    } else {
      setChip(chip, '需下载模型', 'is-warn');
      if (status) status.textContent = `转写引擎可用（来源：${srcText}）；模型 ${w.selected}（${m.file}）尚未下载（约 ${fmtBytes(m.expectedBytes || 0)}），点击下方下载或首次转写时自动获取并校验 SHA256。`;
    }
    if (dl) {
      dl.disabled = !!whisperDownloadBusy || !eng.available;
      dl.textContent = whisperDownloadBusy
        ? '正在下载…'
        : (m.exists && m.valid ? '重新下载当前模型' : `下载 ${w.selected || ''} 模型（${fmtBytes(m.expectedBytes || 0)}）`);
    }
    if (rm) rm.disabled = !(m.exists && m.valid) || !!whisperDownloadBusy;
    return w;
  }

  async function downloadWhisperModelFlow(model) {
    if (whisperDownloadBusy) {
      toast('已有模型正在下载，请稍候');
      return;
    }
    if (!api.whisperDownloadModel) {
      toast('当前版本不支持下载转写模型', true);
      return;
    }
    const sel = $('selectWhisperModel');
    const chosen = model || (sel && sel.value) || 'base-q5_1';
    if (S.info && S.info.settings && S.info.settings.whisperModel !== chosen) {
      await onUpdateSettings({ whisperModel: chosen });
    }
    whisperDownloadBusy = true;
    const wrap = $('mediaWhisperProgress');
    if (wrap) wrap.hidden = false;
    await refreshWhisperStatus();
    try {
      const r = await api.whisperDownloadModel({ model: chosen });
      if (r && r.canceled) toast('已取消模型下载');
      else if (!r || !r.ok) toast(`模型下载失败：${(r && r.error) || '未知错误'}`, true);
      else if (!r.alreadyExists) toast(`转写模型 ${chosen} 下载完成并通过校验`);
      else toast(`转写模型 ${chosen} 已存在且校验通过`);
    } catch (err) {
      toast(`模型下载失败：${(err && err.message) || err}`, true);
    } finally {
      whisperDownloadBusy = false;
      await refreshWhisperStatus();
      refreshMediaStats(true).catch(() => {});
    }
  }

  function syncMediaSettingsUI() {
    const s = (S.info && S.info.settings) || {};
    const ff = $('inputFfmpegPath');
    const wh = $('inputWhisperExe');
    const sel = $('selectWhisperModel');
    const fine = $('toggleVideoFineMode');
    if (ff && document.activeElement !== ff) ff.value = s.ffmpegPath || '';
    if (wh && document.activeElement !== wh) wh.value = s.whisperExe || '';
    if (sel && document.activeElement !== sel) sel.value = s.whisperModel || 'base-q5_1';
    if (fine) fine.checked = videoSamplingMode() === 'fine';
    refreshMediaStats(false).catch(() => {});
  }

  function initMediaMaintenance() {
    const saveBtn = $('btnMediaSave');
    const pickFf = $('btnPickFfmpeg');
    const cleanBtn = $('btnMediaCleanup');
    const downloadBtn = $('btnWhisperDownload');
    const removeBtn = $('btnWhisperRemove');
    const fineToggle = $('toggleVideoFineMode');
    if (api.onWhisperProgress) {
      api.onWhisperProgress((evt) => updateWhisperProgressUI(evt));
    }
    if (fineToggle) {
      fineToggle.checked = videoSamplingMode() === 'fine';
      fineToggle.addEventListener('change', () => {
        try {
          localStorage.setItem(STORAGE_VIDEO_MODE, fineToggle.checked ? 'fine' : 'adaptive');
        } catch {}
        toast(fineToggle.checked ? '已开启长视频精细抽帧（最多 16 帧）' : '已切回自适应抽帧（最多 12 帧）');
      });
    }
    if (downloadBtn) downloadBtn.addEventListener('click', () => { downloadWhisperModelFlow().catch(() => {}); });
    if (removeBtn) {
      removeBtn.addEventListener('click', async () => {
        if (removeBtn.dataset.armed !== '1') {
          removeBtn.dataset.armed = '1';
          removeBtn.textContent = '再次点击确认删除';
          setTimeout(() => {
            removeBtn.dataset.armed = '';
            refreshWhisperStatus().catch(() => {});
          }, 6000);
          return;
        }
        removeBtn.dataset.armed = '';
        const r = await api.whisperRemoveModel({ model: (whisperStatusCache && whisperStatusCache.selected) || 'base-q5_1' });
        if (r && r.ok) toast('已删除本地转写模型');
        else toast(`删除失败：${(r && r.error) || '未知错误'}`, true);
        await refreshWhisperStatus();
        refreshMediaStats(true).catch(() => {});
      });
    }
    if (pickFf) {
      pickFf.addEventListener('click', async () => {
        if (!api.pickFfmpeg) return;
        const r = await api.pickFfmpeg();
        if (!r || !r.ok) {
          if (r && r.error) toast(`ffmpeg 不可用：${r.error}`, true);
          return;
        }
        const input = $('inputFfmpegPath');
        if (input) input.value = r.path;
        await onUpdateSettings({ ffmpegPath: r.path });
        await refreshMediaStats(true);
        toast('已保存 ffmpeg 路径');
      });
    }
    if (saveBtn) {
      saveBtn.addEventListener('click', async () => {
        const patch = {};
        const ff = $('inputFfmpegPath');
        const wh = $('inputWhisperExe');
        const sel = $('selectWhisperModel');
        if (ff) patch.ffmpegPath = ff.value.trim();
        if (wh) patch.whisperExe = wh.value.trim();
        if (sel) patch.whisperModel = sel.value;
        const r = await onUpdateSettings(patch);
        if (r && r.ok === false) return;
        await refreshMediaStats(false);
        toast('媒体设置已保存');
      });
    }
    if (cleanBtn) cleanBtn.addEventListener('click', () => { manualMediaCleanup().catch(() => {}); });
    scheduleMediaCleanup(15000);
    setInterval(() => {
      if (document.hidden || S.stream || S.toolRunning || hydratingMedia.size) return;
      runAutoMediaCleanup().catch(() => {});
    }, 6 * 60 * 60 * 1000);
  }
    return { isTranscribing: () => transcribeRunning, isImageAttachment, isVideoAttachment, videoFrameIds, loadImageDataUrl, videoSamplingMode, throwIfAborted, beginMediaTask, fmtVideoDuration, videoBlobFromIpc, waitVideoFrameReady, seekVideoTo, extractVideoFramesFromSource, featuresFromJpegBytes, extractVideoFramesWithFfmpeg, hydrateVideoAttachment, prepareIncomingFiles, encodeWavPcm16, parseWavPcm16Bytes, slicePcmForTranscription, mergeTranscriptChunks, decodeAudioFromVideo, ensureWhisperModelForTask, runTranscriptionForAttachment, collectLiveMediaRefs, setChip, refreshMediaStats, runAutoMediaCleanup, scheduleMediaCleanup, disarmMediaCleanup, manualMediaCleanup, updateWhisperProgressUI, refreshWhisperStatus, downloadWhisperModelFlow, syncMediaSettingsUI, initMediaMaintenance };
  });
})();
