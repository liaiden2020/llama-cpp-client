'use strict';

/**
 * Llama 启动台 v4.8.0 —— 共享下载内核（主进程，纯 Node，无外部依赖）
 *
 * 合并自 hf-service.js 的断点续传下载与 engine-updater.js 的 downloadAsset / downloadAndVerifyAsset：
 *  - .part 断点续传：已下载字节作为 Range 起点；服务端忽略 Range 返回 200 时从头覆盖写
 *  - 416：restartOn416=true（引擎）丢弃本地 .part 后从头重下；false（HF）返回后交由 verify 判定
 *  - 看门狗（可经 tuning 关闭）：停滞 DOWNLOAD_STALLED（按无新数据时长）、
 *    持续低速 LOW_SPEED（按滑动窗口平均速度，低于阈值中止并保留进度）
 *  - 断流 DOWNLOAD_ABORTED / 提前结束 DOWNLOAD_INCOMPLETE
 *  - 重试退避：按 tuning.maxAttempts / tuning.retryBackoffMs；可经 isRetryable 覆盖重试分类
 *  - SHA256：expectedSha256 不匹配时删除 .part 并抛 DIGEST_MISMATCH（不重试）
 *  - 校验钩子：verify({dest, bytes}) 供 HF 做 GGUF 头校验 + 原子改名
 *  - 进度事件：onProgress({received, total, percent, speedBps})（默认 180ms 节流）
 *  - 取消：signal 可为函数 / AbortSignal / {isCancelled}；取消后保留 .part 并抛 CANCELLED
 *  - 活动句柄：onActiveStream({res, req, writeStream} | null) 便于外部取消时立即销毁流
 *
 * 低层传输统一走 net/http-client（直连 / 正向代理 / CONNECT 隧道 / 重定向 / 超时）。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const httpClient = require('./http-client');

// v3.8 下载器默认阈值（可被调用方 tuning 覆盖，用于隔离测试）
const DEFAULT_DOWNLOAD_TUNING = {
  connectTimeoutMs: 30000,
  stallTimeoutMs: 20000,
  lowSpeedWindowMs: 12000,
  // 官方直连基线 13–19 KB/s：20 KB/s 可在 12 秒窗口识别慢线并触发回退/提示；
  // 自定义加速源实测会波动到 20–60 KB/s，单独放宽到 8 KB/s，避免接近完成时被误判低速而丢弃进度
  lowSpeedMinBps: 20 * 1024,
  customLowSpeedMinBps: 8 * 1024,
  maxAttempts: 3,
  retryBackoffMs: [1000, 2500]
};

function codedError(code, message, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra && typeof extra === 'object') Object.assign(err, extra);
  return err;
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1024 * 1024 * 1024) return `${(v / 1024 / 1024 / 1024).toFixed(1)} GB`;
  if (v >= 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
  if (v >= 1024) return `${Math.round(v / 1024)} KB`;
  return `${v} B`;
}

function fmtSpeed(bps) {
  const v = Number(bps) || 0;
  if (v >= 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB/s`;
  if (v >= 1024) return `${(v / 1024).toFixed(1)} KB/s`;
  return `${Math.round(v)} B/s`;
}

/** 下载重试分类：只有网络类/临时服务端错误才自动重试，摘要不符与 4xx 明确拒绝不重试 */
function isRetryableDownloadError(e) {
  const code = String((e && e.code) || '');
  if (['LOW_SPEED', 'DOWNLOAD_STALLED', 'DOWNLOAD_ABORTED', 'DOWNLOAD_INCOMPLETE', 'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNRESET', 'EPIPE', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ERR_STREAM_PREMATURE_CLOSE', 'RATE_LIMITED'].includes(code)) return true;
  const status = Number(e && e.status) || 0;
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (c) => hash.update(c));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function makeCancelFn(signal) {
  if (typeof signal === 'function') {
    return () => {
      try {
        return !!signal();
      } catch {
        return false;
      }
    };
  }
  if (signal && typeof signal === 'object') {
    if (typeof signal.isCancelled === 'function') {
      return () => {
        try {
          return !!signal.isCancelled();
        } catch {
          return false;
        }
      };
    }
    if ('aborted' in signal) return () => !!signal.aborted;
  }
  return () => false;
}

function sleepCancelable(ms, isCancelled) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const timer = setInterval(() => {
      if (isCancelled() || Date.now() - t0 >= ms) {
        clearInterval(timer);
        resolve();
      }
    }, 80);
  });
}

/**
 * 下载一个 URL 到本地 .part 文件（含续传、看门狗、重试、可选 SHA256 与校验钩子）。
 * 返回 { ok:true, bytes, resumed, status416, attempt, attempts, sha256? }
 * 取消或失败均抛错（取消错误带 cancelled:true 与 code:'CANCELLED'）。
 */
async function downloadFile(options = {}) {
  const url = String(options.url || '');
  const dest = String(options.dest || '');
  if (!url || !dest) throw codedError('DOWNLOAD_BAD_ARGS', 'downloadFile 需要 url 与 dest');
  fs.mkdirSync(path.dirname(dest), { recursive: true });

  const expectedTotal = Math.max(0, Number(options.expectedTotal) || 0);
  const expectedSha256 = String(options.expectedSha256 || '')
    .trim()
    .toLowerCase();
  const tuning = Object.assign({}, DEFAULT_DOWNLOAD_TUNING, options.tuning || {});
  const connectTimeoutMs = Number(tuning.connectTimeoutMs) || DEFAULT_DOWNLOAD_TUNING.connectTimeoutMs;
  const stallTimeoutMs =
    Number(tuning.stallTimeoutMs) === 0 ? 0 : Math.max(100, Number(tuning.stallTimeoutMs) || DEFAULT_DOWNLOAD_TUNING.stallTimeoutMs);
  const lowSpeedWindowMs =
    Number(tuning.lowSpeedWindowMs) === 0 ? 0 : Math.max(100, Number(tuning.lowSpeedWindowMs) || DEFAULT_DOWNLOAD_TUNING.lowSpeedWindowMs);
  const lowSpeedMinBps =
    options.sourceKind === 'custom'
      ? Math.max(1, Number(tuning.customLowSpeedMinBps) || 8 * 1024)
      : Math.max(1, Number(tuning.lowSpeedMinBps) || 20 * 1024);
  const maxAttempts = Math.max(1, Number(tuning.maxAttempts) || DEFAULT_DOWNLOAD_TUNING.maxAttempts);
  const backoffs =
    Array.isArray(tuning.retryBackoffMs) && tuning.retryBackoffMs.length ? tuning.retryBackoffMs : DEFAULT_DOWNLOAD_TUNING.retryBackoffMs;
  const progressIntervalMs = Math.max(0, Number(tuning.progressIntervalMs === undefined ? 180 : tuning.progressIntervalMs) || 0);
  const pollIntervalMs = Math.max(50, Number(tuning.pollIntervalMs) || 250);
  const isCancelled = makeCancelFn(options.signal);
  const proxy = options.proxy && typeof options.proxy === 'object' ? String(options.proxy.url || '') : String(options.proxy || '');
  const userAgent = options.userAgent || 'LlamaLauncher-Updater/3.7';
  const mapNetErr = typeof options.adaptNetError === 'function' ? options.adaptNetError : (e) => e;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const cancelError = (bytes) => Object.assign(codedError('CANCELLED', '已取消下载'), { cancelled: true, bytes: bytes || 0 });

  function streamToFile(r, offset, attempt) {
    return new Promise((resolve, reject) => {
      const status = r.statusCode || 0;
      const res = r.res;
      const cr = status === 206 ? String(r.headers['content-range'] || '') : '';
      const m = cr ? /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(cr) : null;
      const append = offset > 0 && status === 206 && !(m && Number(m[1]) !== offset);
      const startOffset = append ? offset : 0;
      let total = expectedTotal || 0;
      if (!total) {
        if (m && m[3] && m[3] !== '*') total = Number(m[3]);
        else {
          const cl = Number(r.headers['content-length'] || 0);
          if (cl > 0) total = cl + startOffset;
        }
      }
      const headerTotal = Number(r.headers['content-length'] || 0) + startOffset;
      const writeStream = fs.createWriteStream(dest, { flags: append ? 'a' : 'w', highWaterMark: 256 * 1024 });
      if (typeof options.onActiveStream === 'function') {
        try {
          options.onActiveStream({ res, req: r.req, writeStream });
        } catch {
          /* 忽略 */
        }
      }
      let received = startOffset;
      let settled = false;
      let cancelling = false;
      let lastEmit = 0;
      let cancelTimer = null;
      const dlStart = Date.now();
      let lastDataAt = dlStart;
      let winStartAt = dlStart;
      let winStartBytes = received;
      const emitDl = (force) => {
        if (!onProgress) return;
        const now = Date.now();
        if (!force && now - lastEmit < progressIntervalMs) return;
        lastEmit = now;
        const sec = Math.max(0.2, (now - dlStart) / 1000);
        const speedBps = Math.max(0, Math.round((received - startOffset) / sec));
        onProgress({ received, total, percent: total ? Math.min(100, Math.round((received / total) * 100)) : 0, speedBps });
      };
      const stopTimer = () => {
        if (cancelTimer) {
          clearInterval(cancelTimer);
          cancelTimer = null;
        }
      };
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        stopTimer();
        if (typeof options.onActiveStream === 'function') {
          try {
            options.onActiveStream(null);
          } catch {
            /* 忽略 */
          }
        }
        if (err) {
          try {
            writeStream.destroy();
          } catch {
            /* 忽略 */
          }
          try {
            res.destroy();
          } catch {
            /* 忽略 */
          }
          // 等写流关闭后再 reject：Windows 上避免下一次续传立即打开同一 .part 文件发生冲突
          let rejected = false;
          const rejectNow = () => {
            if (rejected) return;
            rejected = true;
            reject(err);
          };
          try {
            writeStream.once('close', rejectNow);
          } catch {
            rejectNow();
          }
          const fallback = setTimeout(rejectNow, 200);
          if (fallback.unref) fallback.unref();
        } else {
          resolve(val);
        }
      };
      const finishCancelled = () => done(null, { ok: false, cancelled: true, bytes: received, attempt });
      const cancelNow = () => {
        if (settled || cancelling) return;
        cancelling = true;
        stopTimer();
        try {
          res.removeListener('data', onData);
        } catch {
          /* 忽略 */
        }
        try {
          res.unpipe(writeStream);
        } catch {
          /* 忽略 */
        }
        try {
          res.destroy();
        } catch {
          /* 忽略 */
        }
        if (writeStream.destroyed) {
          finishCancelled();
          return;
        }
        try {
          writeStream.end(finishCancelled);
        } catch {
          finishCancelled();
        }
        const fallback = setTimeout(finishCancelled, 120);
        if (fallback.unref) fallback.unref();
      };
      const onData = (chunk) => {
        if (settled || cancelling) return;
        if (isCancelled()) {
          cancelNow();
          return;
        }
        lastDataAt = Date.now();
        received += chunk.length;
        emitDl(false);
      };
      res.on('data', onData);
      res.on('error', (e) => {
        if (cancelling) return;
        if (isCancelled()) {
          cancelNow();
          return;
        }
        done(mapNetErr(e, connectTimeoutMs));
      });
      res.on('aborted', () => {
        if (cancelling) return;
        if (isCancelled()) {
          cancelNow();
          return;
        }
        done(codedError('DOWNLOAD_ABORTED', '下载连接中断，可直接重试（将自动续传已下载部分）'));
      });
      res.on('close', () => {
        if (settled || cancelling) return;
        if (isCancelled()) {
          cancelNow();
          return;
        }
        if (!res.complete) done(codedError('DOWNLOAD_ABORTED', '下载连接中断，可直接重试（将自动续传已下载部分）'));
      });
      writeStream.on('error', (e) => {
        if (cancelling) return;
        if (isCancelled()) {
          cancelNow();
          return;
        }
        done(e);
      });
      writeStream.on('finish', () => {
        if (settled) return;
        if (cancelling || isCancelled()) {
          finishCancelled();
          return;
        }
        emitDl(true);
        if (headerTotal && received < headerTotal) {
          done(codedError('DOWNLOAD_INCOMPLETE', '下载未完成（连接提前结束），已保留进度，可重试续传'));
          return;
        }
        done(null, { ok: true, bytes: received, resumed: append, status416: false, attempt });
      });
      // 轮询：取消检测（始终开启）+ 停滞/低速看门狗（阈值 > 0 时生效）
      cancelTimer = setInterval(() => {
        if (settled) return;
        if (isCancelled()) {
          cancelNow();
          return;
        }
        if (cancelling) return;
        const now = Date.now();
        if (stallTimeoutMs > 0 && now - lastDataAt >= stallTimeoutMs) {
          done(codedError('DOWNLOAD_STALLED', `下载停滞：${Math.round(stallTimeoutMs / 1000)} 秒没有收到新数据（已保留 ${fmtBytes(received)}，可重试续传）`));
          return;
        }
        if (lowSpeedWindowMs > 0) {
          const winElapsed = now - winStartAt;
          if (winElapsed >= lowSpeedWindowMs) {
            const delta = received - winStartBytes;
            const bps = delta / (winElapsed / 1000);
            if (bps < lowSpeedMinBps) {
              const shownKbps = (Math.floor((bps / 1024) * 10) / 10).toFixed(1);
              done(codedError('LOW_SPEED', `下载速度过低：最近 ${(lowSpeedWindowMs / 1000).toFixed(1)} 秒平均 ${shownKbps} KB/s，低于 ${fmtSpeed(lowSpeedMinBps)} 最低要求（已保留 ${fmtBytes(received)}，可重试续传）`));
              return;
            }
            winStartAt = now;
            winStartBytes = received;
          }
        }
      }, pollIntervalMs);
      res.pipe(writeStream);
      emitDl(true);
    });
  }

  async function attemptOnce(attempt) {
    let offset = 0;
    try {
      offset = fs.statSync(dest).size;
    } catch {
      offset = 0;
    }
    if (expectedTotal > 0 && offset > expectedTotal) {
      fs.rmSync(dest, { force: true });
      offset = 0;
    }
    if (typeof options.onAttemptStart === 'function') {
      try {
        options.onAttemptStart({ attempt, maxAttempts, existingBytes: offset, total: expectedTotal });
      } catch {
        /* 忽略 */
      }
    }
    if (expectedTotal > 0 && offset === expectedTotal) {
      if (onProgress) onProgress({ received: offset, total: expectedTotal, percent: 100, speedBps: 0 });
      return { ok: true, bytes: offset, resumed: true, status416: false, attempt };
    }
    let restarts = 0;
    for (;;) {
      if (isCancelled()) throw cancelError(offset);
      const hdrs = Object.assign({ Accept: 'application/octet-stream' }, typeof options.headers === 'function' ? options.headers({ offset }) : options.headers || {});
      if (offset > 0) hdrs.Range = `bytes=${offset}-`;
      let r;
      try {
        r = await httpClient.openResponse(
          url,
          {
            method: 'GET',
            headers: hdrs,
            timeoutMs: connectTimeoutMs,
            proxyUrl: proxy,
            userAgent,
            invalidProxy: options.invalidProxy === 'error' ? 'error' : 'direct',
            mirrorBase: options.mirrorBase || '',
            stripAuthOnCrossHost: options.stripAuthOnCrossHost !== false
          },
          options.maxHops === undefined ? 5 : options.maxHops
        );
      } catch (e) {
        throw mapNetErr(e, connectTimeoutMs);
      }
      const status = r.statusCode || 0;
      if (status === 416) {
        try {
          r.res.resume();
        } catch {
          /* 忽略 */
        }
        if (options.restartOn416 !== false) {
          if (restarts >= 2) {
            if (typeof options.httpError === 'function') throw options.httpError(416, '', { offset });
            throw Object.assign(codedError('HTTP_ERROR', '下载请求失败（HTTP 416）'), { status: 416 });
          }
          restarts += 1;
          fs.rmSync(dest, { force: true });
          offset = 0;
          continue;
        }
        // 交由 verify 阶段按本地 .part 大小/文件头判定（HF 语义）
        return { ok: true, bytes: offset, resumed: false, status416: true, attempt };
      }
      if (status !== 200 && status !== 206) {
        let bodyText = '';
        try {
          const b = await httpClient.readBodyLimited(r.res, 2048);
          bodyText = b.toString('utf8');
        } catch {
          /* 忽略 */
        }
        if (typeof options.httpError === 'function') throw options.httpError(status, bodyText, { offset });
        const err = codedError('HTTP_ERROR', `下载请求失败（HTTP ${status}）`);
        err.status = status;
        throw err;
      }
      return await streamToFile(r, offset, attempt);
    }
  }

  let lastError = null;
  let attempt = 0;
  while (attempt < maxAttempts) {
    if (isCancelled()) throw cancelError(0);
    attempt += 1;
    try {
      const res = await attemptOnce(attempt);
      if (res && res.cancelled) throw cancelError(res.bytes);
      if (typeof options.verify === 'function') {
        await options.verify({ dest, bytes: res.bytes, status416: !!res.status416, attempt });
      }
      if (expectedSha256) {
        if (typeof options.onVerifyStart === 'function') {
          try {
            options.onVerifyStart({ attempt, bytes: res.bytes });
          } catch {
            /* 忽略 */
          }
        }
        const digest = await sha256File(dest);
        if (digest !== expectedSha256) {
          fs.rmSync(dest, { force: true });
          const label = options.digestLabel ? `${options.digestLabel} ` : '';
          const expectedLabel = options.digestExpectedLabel || '期望';
          throw codedError(
            'DIGEST_MISMATCH',
            `SHA256 校验失败：${label}下载文件（${digest.slice(0, 12)}…）与 ${expectedLabel}摘要（${expectedSha256.slice(0, 12)}…）不一致，已丢弃该来源文件`,
            { actual: digest, expected: expectedSha256 }
          );
        }
        res.sha256 = digest;
      }
      res.attempts = attempt;
      return res;
    } catch (e) {
      if (e && (e.cancelled || e.code === 'CANCELLED')) throw e;
      if (isCancelled()) throw cancelError((e && e.bytes) || 0);
      lastError = e || new Error('下载失败');
      const retryable = typeof options.isRetryable === 'function' ? !!options.isRetryable(lastError) : isRetryableDownloadError(lastError);
      const willRetry = retryable && attempt < maxAttempts && !(lastError && lastError.fatal);
      let waitMs = 0;
      if (willRetry) waitMs = Math.max(0, Number(backoffs[Math.min(attempt - 1, backoffs.length - 1)]) || 1000);
      if (typeof options.onAttemptError === 'function') {
        try {
          options.onAttemptError({ attempt, maxAttempts, error: lastError, retryable, willRetry, waitMs });
        } catch {
          /* 忽略 */
        }
      }
      if (!willRetry) break;
      await sleepCancelable(waitMs, isCancelled);
    }
  }
  throw lastError || codedError('DOWNLOAD_FAILED', '下载失败');
}

module.exports = {
  DEFAULT_DOWNLOAD_TUNING,
  codedError,
  fmtBytes,
  fmtSpeed,
  isRetryableDownloadError,
  sha256File,
  makeCancelFn,
  downloadFile
};
