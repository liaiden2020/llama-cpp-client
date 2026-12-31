'use strict';

/**
 * v4.8.0 P3 —— 共享 net 层单测：downloader + github-client（纯 Node，无 Electron）
 *
 * 覆盖：
 *  D1 断点续传：已有 .part 从本地偏移发 Range，206 追加写并补齐
 *  D2 服务端忽略 Range 返回 200：从头覆盖写
 *  D3 416：引擎语义丢弃 .part 后从头上传重下（restartOn416 默认 true）
 *  D4 429：可重试状态自动退避重试后成功
 *  D5 停滞：DOWNLOAD_STALLED，保留 .part 进度
 *  D6 持续低速：LOW_SPEED，保留 .part 进度
 *  D7 断流：DOWNLOAD_ABORTED 自动重试并 Range 续传
 *  D8 SHA256：匹配通过并返回摘要；不符抛 DIGEST_MISMATCH 且丢弃 .part
 *  D9 取消：CANCELLED 且保留 .part
 *  D10 校验钩子 verify + onActiveStream 句柄登记/清理
 *  G1 github-client：releases 路径/请求头/JSON 解析；403 rate limit → RATE_LIMITED
 *  G2 系统代理不可用 → 记录日志并回退直连重试；手动代理失败不回退
 *
 * 隔离：仅本机 127.0.0.1 随机端口 Mock，不访问外网、不触碰用户数据。
 * 运行：node scripts/test-net-downloader.js
 */

const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const downloader = require('../src/main/net/downloader');
const { createGithubClient } = require('../src/main/net/github-client');

const results = [];
async function test(name, fn) {
  try {
    const info = await fn();
    results.push({ name, ok: true });
    console.log(`  ok - ${name}${info ? ` — ${info}` : ''}`);
  } catch (e) {
    results.push({ name, ok: false, error: e });
    console.log(`  FAIL - ${name}\n    ${(e && e.stack) || e}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function makePayload(size) {
  const b = Buffer.alloc(size);
  for (let i = 0; i < size; i++) b[i] = (i * 31 + 7) & 0xff;
  return b;
}

function startServer(handler) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handler);
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      resolve({ server: srv, port, base: `http://127.0.0.1:${port}` });
    });
  });
}
function stopServer(srv) {
  return new Promise((resolve) => {
    try {
      srv.close(() => resolve());
      if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    } catch {
      resolve();
    }
  });
}

function parseRange(req) {
  const h = req.headers.range;
  if (!h) return null;
  const m = /^bytes=(\d+)-$/.exec(String(h));
  return m ? Number(m[1]) : null;
}

function serveWithRange(req, res, payload) {
  const start = parseRange(req);
  if (start === null) {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': payload.length });
    res.end(payload);
    return;
  }
  if (start >= payload.length) {
    res.writeHead(416, { 'Content-Range': `bytes */${payload.length}` });
    res.end();
    return;
  }
  res.writeHead(206, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': payload.length - start,
    'Content-Range': `bytes ${start}-${payload.length - 1}/${payload.length}`
  });
  res.end(payload.subarray(start));
}

async function main() {
  console.log('=== v4.8.0 P3 net/downloader + net/github-client unit ===');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-netdl-'));
  const work = (name) => path.join(tmpRoot, name);

  // -----------------------------------------------------------------
  // D1 断点续传
  // -----------------------------------------------------------------
  await test('D1 断点续传：从已有 .part 偏移发 Range，206 追加写并补齐', async () => {
    const payload = makePayload(128 * 1024);
    const ranges = [];
    const srv = await startServer((req, res) => {
      ranges.push(req.headers.range || '');
      serveWithRange(req, res, payload);
    });
    try {
      const dest = work('d1/out.zip');
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, payload.subarray(0, 30000));
      const progresses = [];
      const r = await downloader.downloadFile({
        url: `${srv.base}/file`,
        dest,
        expectedTotal: payload.length,
        tuning: { pollIntervalMs: 60 },
        onProgress: (p) => progresses.push(p)
      });
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.bytes, payload.length);
      assert.strictEqual(r.resumed, true);
      assert.ok(fs.readFileSync(dest).equals(payload), '拼接后的文件应与原文件一致');
      assert.deepStrictEqual(ranges, ['bytes=30000-']);
      assert.ok(progresses.some((p) => p.percent === 100), '应上报 100% 进度');
      return `range=${ranges[0]} bytes=${r.bytes}`;
    } finally {
      await stopServer(srv.server);
    }
  });

  // -----------------------------------------------------------------
  // D2 服务端忽略 Range 返回 200
  // -----------------------------------------------------------------
  await test('D2 服务端忽略 Range 返回 200：从头覆盖写，不残留旧字节', async () => {
    const payload = makePayload(64 * 1024);
    const srv = await startServer((req, res) => {
      res.writeHead(200, { 'Content-Length': payload.length });
      res.end(payload);
    });
    try {
      const dest = work('d2/out.zip');
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, Buffer.alloc(20000, 9));
      const r = await downloader.downloadFile({ url: `${srv.base}/file`, dest, expectedTotal: payload.length });
      assert.strictEqual(r.resumed, false);
      assert.strictEqual(r.bytes, payload.length);
      assert.ok(fs.readFileSync(dest).equals(payload));
      return 'overwrite ok';
    } finally {
      await stopServer(srv.server);
    }
  });

  // -----------------------------------------------------------------
  // D3 416 丢弃重下
  // -----------------------------------------------------------------
  await test('D3 416：本地 .part 越界时丢弃并从头重下（restartOn416 默认）', async () => {
    const payload = makePayload(48 * 1024);
    const seen = [];
    const srv = await startServer((req, res) => {
      const range = req.headers.range || '';
      seen.push(range);
      serveWithRange(req, res, payload);
    });
    try {
      const dest = work('d3/out.zip');
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, Buffer.alloc(payload.length + 4096, 5));
      const r = await downloader.downloadFile({ url: `${srv.base}/file`, dest, expectedTotal: 0 });
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.bytes, payload.length);
      assert.deepStrictEqual(seen, [`bytes=${payload.length + 4096}-`, '']);
      assert.ok(fs.readFileSync(dest).equals(payload));
      return '416 → 重下成功';
    } finally {
      await stopServer(srv.server);
    }
  });

  // -----------------------------------------------------------------
  // D4 429 重试
  // -----------------------------------------------------------------
  await test('D4 429：可重试状态自动退避重试，第三次成功', async () => {
    const payload = makePayload(32 * 1024);
    let hits = 0;
    const srv = await startServer((req, res) => {
      hits += 1;
      if (hits <= 2) {
        res.writeHead(429, { 'Content-Type': 'text/plain' });
        res.end('slow down');
        return;
      }
      serveWithRange(req, res, payload);
    });
    try {
      const dest = work('d4/out.zip');
      const attemptErrors = [];
      const r = await downloader.downloadFile({
        url: `${srv.base}/file`,
        dest,
        expectedTotal: payload.length,
        tuning: { maxAttempts: 3, retryBackoffMs: [60, 80] },
        httpError: (status, body) => {
          const err = new Error(`下载引擎包失败（HTTP ${status}）：${String(body).trim()}`);
          err.code = 'HTTP_ERROR';
          err.status = status;
          return err;
        },
        onAttemptError: (info) => attemptErrors.push(info)
      });
      assert.strictEqual(r.ok, true);
      assert.strictEqual(hits, 3);
      assert.strictEqual(r.attempts, 3);
      assert.strictEqual(attemptErrors.length, 2);
      assert.ok(attemptErrors.every((x) => x.willRetry === true && x.error.status === 429));
      assert.ok(fs.readFileSync(dest).equals(payload));
      return '429×2 → 第 3 次成功';
    } finally {
      await stopServer(srv.server);
    }
  });

  // -----------------------------------------------------------------
  // D5 停滞
  // -----------------------------------------------------------------
  await test('D5 停滞：DOWNLOAD_STALLED 且保留 .part 进度', async () => {
    const srv = await startServer((req, res) => {
      res.writeHead(200, { 'Content-Length': 10 * 1024 * 1024 });
      res.write(Buffer.alloc(8192, 3));
      // 之后不再发送任何数据
    });
    try {
      const dest = work('d5/out.zip');
      let err = null;
      try {
        await downloader.downloadFile({
          url: `${srv.base}/file`,
          dest,
          tuning: { maxAttempts: 1, stallTimeoutMs: 350, lowSpeedWindowMs: 0, pollIntervalMs: 60 }
        });
      } catch (e) {
        err = e;
      }
      assert.ok(err, '应超时失败');
      assert.strictEqual(err.code, 'DOWNLOAD_STALLED');
      assert.ok(/下载停滞/.test(err.message) && /已保留/.test(err.message), err.message);
      assert.ok(fs.existsSync(dest) && fs.statSync(dest).size >= 8192, '.part 应保留已收字节');
      return `${err.code}，保留 ${fs.statSync(dest).size}B`;
    } finally {
      await stopServer(srv.server);
    }
  });

  // -----------------------------------------------------------------
  // D6 低速
  // -----------------------------------------------------------------
  await test('D6 持续低速：LOW_SPEED 且保留 .part 进度', async () => {
    const srv = await startServer((req, res) => {
      res.writeHead(200, { 'Content-Length': 4 * 1024 * 1024 });
      const chunk = Buffer.alloc(1024, 1);
      let sent = 0;
      const timer = setInterval(() => {
        if (res.destroyed || sent >= 4 * 1024 * 1024) {
          clearInterval(timer);
          if (!res.destroyed) res.end();
          return;
        }
        res.write(chunk);
        sent += chunk.length;
      }, 60);
      res.on('close', () => clearInterval(timer));
    });
    try {
      const dest = work('d6/out.zip');
      let err = null;
      try {
        await downloader.downloadFile({
          url: `${srv.base}/file`,
          dest,
          tuning: { maxAttempts: 1, stallTimeoutMs: 5000, lowSpeedWindowMs: 500, lowSpeedMinBps: 20 * 1024, pollIntervalMs: 80 }
        });
      } catch (e) {
        err = e;
      }
      assert.ok(err, '应低速失败');
      assert.strictEqual(err.code, 'LOW_SPEED');
      assert.ok(/下载速度过低/.test(err.message) && /已保留/.test(err.message), err.message);
      assert.ok(fs.existsSync(dest) && fs.statSync(dest).size > 0, '.part 应保留已收字节');
      return `${err.code}，保留 ${fs.statSync(dest).size}B`;
    } finally {
      await stopServer(srv.server);
    }
  });

  // -----------------------------------------------------------------
  // D7 断流重试续传
  // -----------------------------------------------------------------
  await test('D7 断流：DOWNLOAD_ABORTED 后自动重试并从已收字节 Range 续传', async () => {
    const payload = makePayload(160 * 1024);
    const ranges = [];
    let drops = 0;
    const srv = await startServer((req, res) => {
      const range = parseRange(req);
      ranges.push(range === null ? 0 : range);
      if (drops === 0) {
        drops += 1;
        res.writeHead(200, { 'Content-Length': payload.length });
        res.write(payload.subarray(0, 40000), () => {
          setTimeout(() => {
            try {
              res.socket.destroy();
            } catch {
              /* 忽略 */
            }
          }, 30);
        });
        return;
      }
      serveWithRange(req, res, payload);
    });
    try {
      const dest = work('d7/out.zip');
      const errs = [];
      const r = await downloader.downloadFile({
        url: `${srv.base}/file`,
        dest,
        expectedTotal: payload.length,
        tuning: { maxAttempts: 2, retryBackoffMs: [60], pollIntervalMs: 60 },
        onAttemptError: (info) => errs.push(info)
      });
      assert.strictEqual(r.ok, true);
      assert.strictEqual(errs.length, 1);
      assert.strictEqual(errs[0].error.code, 'DOWNLOAD_ABORTED');
      assert.strictEqual(errs[0].willRetry, true);
      assert.ok(ranges.length >= 2 && ranges[1] > 0, `第二次应带 Range 续传，实际 ${JSON.stringify(ranges)}`);
      assert.ok(fs.readFileSync(dest).equals(payload), '续传拼接后应与原文件一致');
      return `ranges=${JSON.stringify(ranges)}`;
    } finally {
      await stopServer(srv.server);
    }
  });

  // -----------------------------------------------------------------
  // D8 SHA256 匹配 / 不匹配
  // -----------------------------------------------------------------
  await test('D8 SHA256：匹配通过返回摘要；不匹配抛 DIGEST_MISMATCH 且丢弃 .part', async () => {
    const payload = makePayload(50 * 1024);
    const srv = await startServer((req, res) => serveWithRange(req, res, payload));
    try {
      const goodDest = work('d8/good.zip');
      const good = await downloader.downloadFile({
        url: `${srv.base}/file`,
        dest: goodDest,
        expectedTotal: payload.length,
        expectedSha256: sha256(payload).toUpperCase(),
        digestLabel: '自定义加速源',
        digestExpectedLabel: 'GitHub 官方'
      });
      assert.strictEqual(good.ok, true);
      assert.strictEqual(good.sha256, sha256(payload));
      assert.ok(fs.existsSync(goodDest));

      const badDest = work('d8/bad.zip');
      let verifyStarted = false;
      let err = null;
      try {
        await downloader.downloadFile({
          url: `${srv.base}/file`,
          dest: badDest,
          expectedTotal: payload.length,
          expectedSha256: 'deadbeef'.repeat(8),
          digestLabel: '自定义加速源',
          digestExpectedLabel: 'GitHub 官方',
          tuning: { maxAttempts: 3, retryBackoffMs: [30] },
          onVerifyStart: () => {
            verifyStarted = true;
          }
        });
      } catch (e) {
        err = e;
      }
      assert.ok(err, '摘要不符应失败');
      assert.strictEqual(err.code, 'DIGEST_MISMATCH');
      assert.ok(/SHA256 校验失败/.test(err.message) && /GitHub 官方摘要/.test(err.message), err.message);
      assert.strictEqual(verifyStarted, true);
      assert.ok(!fs.existsSync(badDest), '摘要不符应删除 .part 文件');
      return `ok=${good.sha256.slice(0, 12)}… / bad=${err.code}`;
    } finally {
      await stopServer(srv.server);
    }
  });

  // -----------------------------------------------------------------
  // D9 取消
  // -----------------------------------------------------------------
  await test('D9 取消：signal 触发后抛 CANCELLED，保留 .part', async () => {
    const srv = await startServer((req, res) => {
      res.writeHead(200, { 'Content-Length': 8 * 1024 * 1024 });
      const chunk = Buffer.alloc(4096, 2);
      let sent = 0;
      const timer = setInterval(() => {
        if (res.destroyed || sent >= 8 * 1024 * 1024) {
          clearInterval(timer);
          if (!res.destroyed) res.end();
          return;
        }
        res.write(chunk);
        sent += chunk.length;
      }, 40);
      res.on('close', () => clearInterval(timer));
    });
    try {
      const dest = work('d9/out.zip');
      let cancelled = false;
      setTimeout(() => {
        cancelled = true;
      }, 180);
      let err = null;
      const t0 = Date.now();
      try {
        await downloader.downloadFile({
          url: `${srv.base}/file`,
          dest,
          signal: () => cancelled,
          tuning: { maxAttempts: 3, stallTimeoutMs: 0, lowSpeedWindowMs: 0, pollIntervalMs: 60 }
        });
      } catch (e) {
        err = e;
      }
      const elapsed = Date.now() - t0;
      assert.ok(err, '取消应抛错');
      assert.strictEqual(err.code, 'CANCELLED');
      assert.strictEqual(err.cancelled, true);
      assert.ok(elapsed < 2000, `取消应及时返回，实际 ${elapsed}ms`);
      assert.ok(fs.existsSync(dest), '取消后应保留 .part');
      return `${err.code}，耗时 ${elapsed}ms，保留 ${fs.statSync(dest).size}B`;
    } finally {
      await stopServer(srv.server);
    }
  });

  // -----------------------------------------------------------------
  // D10 校验钩子与活动句柄
  // -----------------------------------------------------------------
  await test('D10 verify 钩子与 onActiveStream：传输后调用 verify，句柄登记并清理', async () => {
    const payload = makePayload(24 * 1024);
    const srv = await startServer((req, res) => serveWithRange(req, res, payload));
    try {
      const dest = work('d10/out.part');
      const finalPath = work('d10/out.gguf');
      const seenHandles = [];
      let verifyArgs = null;
      const r = await downloader.downloadFile({
        url: `${srv.base}/file`,
        dest,
        expectedTotal: payload.length,
        onActiveStream: (h) => seenHandles.push(h),
        verify: ({ dest: p, bytes }) => {
          verifyArgs = { p, bytes };
          fs.renameSync(p, finalPath);
        }
      });
      assert.strictEqual(r.ok, true);
      assert.ok(verifyArgs && verifyArgs.bytes === payload.length && verifyArgs.p === dest);
      assert.ok(!fs.existsSync(dest) && fs.existsSync(finalPath), 'verify 改名后 .part 不应存在');
      assert.ok(seenHandles.length >= 2 && seenHandles[0] && typeof seenHandles[0].writeStream === 'object');
      assert.strictEqual(seenHandles[seenHandles.length - 1], null);
      assert.ok(fs.readFileSync(finalPath).equals(payload));
      return 'verify/active 句柄正常';
    } finally {
      await stopServer(srv.server);
    }
  });

  // -----------------------------------------------------------------
  // G1 github-client 基础请求与错误映射
  // -----------------------------------------------------------------
  await test('G1 github-client：releases 路径 / 请求头 / JSON 解析；403 rate limit → RATE_LIMITED', async () => {
    const seen = [];
    const srv = await startServer((req, res) => {
      seen.push({ url: req.url, accept: req.headers.accept, ver: req.headers['x-github-api-version'] });
      if (req.url.includes('/releases/latest')) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ tag_name: 'b13800' }]));
    });
    try {
      const gh = createGithubClient({
        apiBase: srv.base,
        getProxySelection: () => ({ url: '', source: 'none' })
      });
      const data = await gh.fetchReleases('ggml-org/llama.cpp', { perPage: 30, timeoutMs: 5000 });
      assert.deepStrictEqual(data, [{ tag_name: 'b13800' }]);
      assert.strictEqual(seen[0].url, '/repos/ggml-org/llama.cpp/releases?per_page=30');
      assert.strictEqual(seen[0].accept, 'application/vnd.github+json');
      assert.strictEqual(seen[0].ver, '2022-11-28');
      let err = null;
      try {
        await gh.fetchLatestRelease('liaiden2020/llama-cpp-client', { timeoutMs: 5000 });
      } catch (e) {
        err = e;
      }
      assert.ok(err, '403 应抛错');
      assert.strictEqual(err.code, 'RATE_LIMITED');
      assert.ok(/限流/.test(err.message), err.message);
      return `releases 解析 + ${err.code}`;
    } finally {
      await stopServer(srv.server);
    }
  });

  // -----------------------------------------------------------------
  // G2 系统代理回退直连 / 手动代理不回退
  // -----------------------------------------------------------------
  await test('G2 系统代理不可用回退直连重试并记日志；手动代理失败不回退', async () => {
    const srv = await startServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ tag_name: 'b13800' }]));
    });
    try {
      // 127.0.0.1:1 预期拒绝连接
      const logs = [];
      const ghSystem = createGithubClient({
        apiBase: srv.base,
        getProxySelection: () => ({ url: 'http://127.0.0.1:1', source: 'system' }),
        log: (msg, level) => logs.push({ msg, level }),
        logPrefix: '[引擎更新]'
      });
      const data = await ghSystem.fetchReleases('ggml-org/llama.cpp', { timeoutMs: 5000 });
      assert.ok(Array.isArray(data) && data[0].tag_name === 'b13800');
      assert.ok(logs.some((l) => l.msg.includes('自动检测到的系统代理') && l.msg.includes('已回退直连重试')), JSON.stringify(logs));

      const ghManual = createGithubClient({
        apiBase: srv.base,
        getProxySelection: () => ({ url: 'http://127.0.0.1:1', source: 'manual' })
      });
      let err = null;
      try {
        await ghManual.fetchReleases('ggml-org/llama.cpp', { timeoutMs: 5000 });
      } catch (e) {
        err = e;
      }
      assert.ok(err, '手动代理失败应直接抛错');
      return '系统代理回退成功 / 手动代理不回退';
    } finally {
      await stopServer(srv.server);
    }
  });

  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* 忽略 */
  }

  const passed = results.filter((r) => r.ok).length;
  console.log(`\n=== v4.8.0 P3 net/downloader + github-client unit: ${passed}/${results.length} PASS ===`);
  if (passed !== results.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
