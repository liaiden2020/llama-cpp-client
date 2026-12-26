'use strict';
/**
 * v3.8 引擎下载韧性与升级可靠性 —— 隔离单元/集成测试（纯 Node，不启动 Electron）
 * 覆盖：自定义加速源规范化与 URL 拼接、下载低速/停滞判定、自动重试与 Range 续传、
 *      429/5xx 重试、4xx 不重试、自定义源优先成功/404/摘要不符回退官方、全部来源失败汇总、
 *      取消保留 .part、统一代理 netProxy 与旧 hfProxy 兼容。
 *
 * 隔离：临时 userData + 从 launcher/vendor/llama 复制的临时引擎副本；GitHub API 与下载源由本机随机端口 Mock HTTP 提供。
 * 运行：node scripts/test-unit-v38-engine-network.js
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VENDOR = path.join(ROOT, 'vendor', 'llama');
const OUT_DIR = path.resolve(ROOT, '..', 'qa-results', 'v3.8', 'unit-engine-network');
const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
const {
  createEngineUpdater,
  normalizeCustomSource,
  buildMirrorUrl,
  isRetryableDownloadError,
  DEFAULT_DOWNLOAD_TUNING
} = require('../src/main/engine-updater');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function makeZip(srcDir, zipPath) {
  fs.rmSync(zipPath, { force: true });
  execFileSync(TAR, ['-a', '-cf', zipPath, '-C', srcDir, '.'], { windowsHide: true, timeout: 180000 });
  return zipPath;
}

async function main() {
  if (!fs.existsSync(path.join(VENDOR, 'llama.exe'))) throw new Error(`缺少 vendor 引擎：${VENDOR}`);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v38-unit-'));
  const userDataDir = path.join(base, 'userData');
  const engineDir = path.join(base, 'engine');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.cpSync(VENDOR, engineDir, { recursive: true });
  const vendorFiles = fs.readdirSync(VENDOR).filter((n) => /\.(exe|dll)$/i.test(n) || n === 'LICENSE-LLVM-OpenMP').sort();
  const markerName = 'mock-extra-v38888.dll';

  const zipSrc = path.join(base, 'zip-src');
  fs.cpSync(VENDOR, zipSrc, { recursive: true });
  fs.writeFileSync(path.join(zipSrc, markerName), 'v3.8 mock payload');
  const goodZip = makeZip(zipSrc, path.join(base, 'llama-b99999-bin-win-vulkan-x64.zip'));
  const goodZipBuf = fs.readFileSync(goodZip);
  const goodSha = sha256(goodZipBuf);

  const state = {
    assetMode: 'good', // good | stall-once | slow-once | rate-once | 500 | 404 | always-slow
    mirrorMode: 'good', // good | 404 | corrupt | 500
    settings: { netProxy: '', engineDownloadSource: 'official', engineCustomSource: '' },
    tag: 'b13605',
    version: '1.2.0-dev (build 13605, commit 2cd6e67b0)',
    hits: { good: 0, stallOnce: 0, slowOnce: 0, rateOnce: 0, err500: 0, err404: 0, alwaysSlow: 0, mirror: 0, api: 0, proxy: 0 },
    ranges: [],
    mirrorUrls: []
  };

  let baseUrl = '';
  const sockets = new Set();

  function releasePayload() {
    const p = {
      good: '/dl/good.zip',
      'stall-once': '/dl/stall-once.zip',
      'slow-once': '/dl/slow-once.zip',
      'rate-once': '/dl/rate-once.zip',
      500: '/dl/500.zip',
      404: '/dl/404.zip',
      'always-slow': '/dl/always-slow.zip'
    }[state.assetMode];
    return [
      { tag_name: 'v1.2.0', assets: [] },
      {
        tag_name: 'b99999',
        prerelease: true,
        published_at: '2026-12-26T02:00:00Z',
        html_url: 'https://github.com/ggml-org/llama.cpp/releases/tag/b99999',
        body: '- v3.8 mock build',
        assets: [
          {
            name: 'llama-b99999-bin-win-vulkan-x64.zip',
            size: goodZipBuf.length,
            digest: `sha256:${goodSha}`,
            browser_download_url: `${baseUrl}${p}`
          }
        ]
      },
      { tag_name: 'b13605', assets: [] }
    ];
  }

  function serveGood(req, res) {
    const range = String(req.headers.range || '');
    let start = 0;
    const m = /bytes=(\d+)-/.exec(range);
    if (m) start = Number(m[1]);
    if (start >= goodZipBuf.length) {
      res.writeHead(416);
      res.end();
      return;
    }
    const headers = { 'Content-Type': 'application/zip', 'Content-Length': goodZipBuf.length - start };
    if (start > 0) headers['Content-Range'] = `bytes ${start}-${goodZipBuf.length - 1}/${goodZipBuf.length}`;
    res.writeHead(start > 0 ? 206 : 200, headers);
    res.end(goodZipBuf.subarray(start));
  }

  function trickle(req, res, chunkBytes, intervalMs) {
    const range = String(req.headers.range || '');
    let start = 0;
    const m = /bytes=(\d+)-/.exec(range);
    if (m) start = Number(m[1]);
    if (start >= goodZipBuf.length) {
      res.writeHead(416);
      res.end();
      return;
    }
    const headers = { 'Content-Type': 'application/zip', 'Content-Length': goodZipBuf.length - start };
    if (start > 0) headers['Content-Range'] = `bytes ${start}-${goodZipBuf.length - 1}/${goodZipBuf.length}`;
    res.writeHead(start > 0 ? 206 : 200, headers);
    let pos = start;
    // 先发一小段让响应快速建立，再持续极低速发送
    const first = Math.min(pos + 8192, goodZipBuf.length);
    res.write(goodZipBuf.subarray(pos, first));
    pos = first;
    const timer = setInterval(() => {
      if (res.destroyed || res.writableEnded) {
        clearInterval(timer);
        return;
      }
      const next = Math.min(pos + chunkBytes, goodZipBuf.length);
      try {
        res.write(goodZipBuf.subarray(pos, next));
      } catch {
        clearInterval(timer);
        return;
      }
      pos = next;
    }, intervalMs);
    const stop = () => clearInterval(timer);
    res.on('close', stop);
    req.on('close', stop);
  }

  const server = http.createServer((req, res) => {
    // 作为简易 HTTP 正向代理：req.url 为绝对地址
    if (/^http:\/\//i.test(String(req.url || ''))) {
      state.hits.proxy += 1;
      let target;
      try {
        target = new URL(req.url);
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      const preq = http.request(
        { hostname: target.hostname, port: target.port || 80, path: target.pathname + target.search, method: req.method, headers: Object.assign({}, req.headers, { host: target.host }) },
        (pres) => {
          res.writeHead(pres.statusCode || 502, pres.headers);
          pres.pipe(res);
        }
      );
      preq.on('error', () => {
        try {
          res.writeHead(502);
          res.end();
        } catch {
          /* 忽略 */
        }
      });
      req.pipe(preq);
      return;
    }
    const u = new URL(req.url, baseUrl);
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'GET' && u.pathname === '/repos/ggml-org/llama.cpp/releases') {
      state.hits.api += 1;
      return sendJson(200, releasePayload());
    }
    if (req.method === 'GET' && u.pathname === '/dl/good.zip') {
      state.hits.good += 1;
      state.ranges.push(String(req.headers.range || ''));
      return serveGood(req, res);
    }
    if (req.method === 'GET' && u.pathname === '/dl/stall-once.zip') {
      state.hits.stallOnce += 1;
      state.ranges.push(String(req.headers.range || ''));
      if (state.hits.stallOnce === 1) {
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': goodZipBuf.length });
        res.write(goodZipBuf.subarray(0, 128 * 1024));
        // 之后不再发送数据，等待客户端停滞超时
        return;
      }
      return serveGood(req, res);
    }
    if (req.method === 'GET' && u.pathname === '/dl/slow-once.zip') {
      state.hits.slowOnce += 1;
      state.ranges.push(String(req.headers.range || ''));
      if (state.hits.slowOnce === 1) return trickle(req, res, 512, 250);
      return serveGood(req, res);
    }
    if (req.method === 'GET' && u.pathname === '/dl/always-slow.zip') {
      state.hits.alwaysSlow += 1;
      state.ranges.push(String(req.headers.range || ''));
      return trickle(req, res, 512, 250);
    }
    if (req.method === 'GET' && u.pathname === '/dl/rate-once.zip') {
      state.hits.rateOnce += 1;
      state.ranges.push(String(req.headers.range || ''));
      if (state.hits.rateOnce === 1) return sendJson(429, { message: 'Too Many Requests' });
      return serveGood(req, res);
    }
    if (req.method === 'GET' && u.pathname === '/dl/500.zip') {
      state.hits.err500 += 1;
      state.ranges.push(String(req.headers.range || ''));
      return sendJson(500, { message: 'internal mock error' });
    }
    if (req.method === 'GET' && u.pathname === '/dl/404.zip') {
      state.hits.err404 += 1;
      return sendJson(404, { message: 'not found mock' });
    }
    if (req.method === 'GET' && u.pathname === '/mirror') {
      state.hits.mirror += 1;
      state.mirrorUrls.push(u.searchParams.get('url') || '');
      if (state.mirrorMode === 'good') return serveGood(req, res);
      if (state.mirrorMode === '404') return sendJson(404, { message: 'mirror not found' });
      if (state.mirrorMode === '500') return sendJson(500, { message: 'mirror internal error' });
      if (state.mirrorMode === 'corrupt') {
        const bad = Buffer.alloc(64 * 1024, 0x58);
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': bad.length });
        res.end(bad);
        return;
      }
    }
    sendJson(404, { message: 'mock route not found' });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  server.keepAliveTimeout = 120000;
  server.headersTimeout = 125000;

  const results = [];
  async function test(name, fn) {
    const t0 = Date.now();
    try {
      const detail = await fn();
      results.push({ name, status: 'passed', durationMs: Date.now() - t0, detail: typeof detail === 'string' ? detail : JSON.stringify(detail || '') });
      console.log(`  ok  ${name}${detail ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`);
    } catch (e) {
      results.push({ name, status: 'failed', durationMs: Date.now() - t0, detail: e.stack || e.message || String(e) });
      console.error(`  FAIL ${name}\n       ${e.stack || e.message || e}`);
    }
  }

  function resetEnv(settingsPatch = {}) {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.mkdirSync(userDataDir, { recursive: true });
    let needCopy = false;
    try {
      if (fs.existsSync(path.join(engineDir, markerName))) needCopy = true;
      const now = fs.readdirSync(engineDir).filter((n) => /\.(exe|dll)$/i.test(n) || n === 'LICENSE-LLVM-OpenMP').sort();
      if (now.join('|') !== vendorFiles.join('|')) needCopy = true;
    } catch {
      needCopy = true;
    }
    if (needCopy) {
      fs.rmSync(engineDir, { recursive: true, force: true });
      fs.cpSync(VENDOR, engineDir, { recursive: true });
    }
    state.assetMode = 'good';
    state.mirrorMode = 'good';
    state.tag = 'b13605';
    state.version = '1.2.0-dev (build 13605, commit 2cd6e67b0)';
    state.settings = Object.assign({ netProxy: '', engineDownloadSource: 'official', engineCustomSource: '' }, settingsPatch);
    for (const k of Object.keys(state.hits)) state.hits[k] = 0;
    state.ranges = [];
    state.mirrorUrls = [];
  }

  const FAST_TUNE = {
    connectTimeoutMs: 3000,
    stallTimeoutMs: 700,
    lowSpeedWindowMs: 900,
    lowSpeedMinBps: 128 * 1024,
    customLowSpeedMinBps: 128 * 1024,
    maxAttempts: 2,
    retryBackoffMs: [120, 120]
  };

  function makeUpdater(extra = {}) {
    const events = [];
    const logs = [];
    const updater = createEngineUpdater({
      userDataDir,
      ghApiBase: baseUrl,
      getEngine: () => {
        const exe = path.join(engineDir, 'llama.exe');
        if (!fs.existsSync(exe)) return null;
        return { exe, dir: engineDir, source: 'bundled', version: state.version, tag: state.tag };
      },
      getBundledDir: () => engineDir,
      getServerState: () => ({ status: 'stopped', external: false }),
      getSettings: () => state.settings,
      getAppVersion: () => '3.8.0',
      probeVersion: (exe) => {
        const text = execFileSync(exe, ['--version'], { cwd: path.dirname(exe), windowsHide: true, timeout: 15000, encoding: 'utf8' });
        const m = String(text).match(/version:\s*(.+)/i);
        return m ? m[1].trim() : '';
      },
      stopServerForUpdate: async () => true,
      startServerForUpdate: async () => ({ status: 'running' }),
      waitForHealthy: async () => ({ ok: true }),
      onEngineChanged: (info) => {
        if (info.version) state.version = info.version;
        if (info.tag) state.tag = info.tag;
      },
      log: (msg, level) => logs.push({ msg, level }),
      onEvent: (evt) => events.push(evt),
      downloadTuning: FAST_TUNE,
      ...extra
    });
    return { updater, events, logs };
  }

  async function upgradeFlow(extra = {}) {
    const u = makeUpdater(extra);
    const chk = await u.updater.check({ force: true });
    assert.strictEqual(chk.ok, true, JSON.stringify(chk));
    assert.ok(chk.latest && chk.latest.tag === 'b99999', '应发现 b99999: ' + JSON.stringify(chk.latest));
    const r = await u.updater.upgrade({ tag: 'b99999' });
    return Object.assign({ r }, u);
  }

  // -----------------------------------------------------------------
  // N1 纯函数：规范化 / 镜像 URL / 重试分类 / 默认阈值
  // -----------------------------------------------------------------
  await test('N1 自定义加速源规范化与镜像 URL：https 前缀 / {url} 占位符 / 本机 http / 非法输入拒绝', async () => {
    assert.strictEqual(normalizeCustomSource('https://gh-proxy.com/'), 'https://gh-proxy.com');
    assert.strictEqual(normalizeCustomSource('https://example.com/gh/{url}'), 'https://example.com/gh/{url}');
    assert.strictEqual(normalizeCustomSource('http://127.0.0.1:8080/mirror?url={url}'), 'http://127.0.0.1:8080/mirror?url={url}');
    assert.strictEqual(normalizeCustomSource('http://localhost:8080'), 'http://localhost:8080');
    assert.strictEqual(normalizeCustomSource('http://example.com/'), '', '远程 http 必须拒绝');
    assert.strictEqual(normalizeCustomSource('https://user:pass@example.com/'), '', '禁止携带账号密码');
    assert.strictEqual(normalizeCustomSource('ftp://example.com/'), '');
    assert.strictEqual(normalizeCustomSource('not a url'), '');
    const official = 'https://github.com/ggml-org/llama.cpp/releases/download/b13721/llama-b13721.zip';
    assert.strictEqual(buildMirrorUrl('https://gh-proxy.com', official), `https://gh-proxy.com/${official}`);
    assert.strictEqual(buildMirrorUrl('https://m.example.com/?u={url}', official), `https://m.example.com/?u=${official}`);
    assert.strictEqual(buildMirrorUrl('http://example.com', official), '', '非法前缀不能拼出镜像地址');
    assert.strictEqual(buildMirrorUrl('https://m.example.com', 'http://example.com/x.zip'), '', '远程 http 官方地址不拼镜像');
    assert.strictEqual(buildMirrorUrl('http://127.0.0.1:1234/m?url={url}', 'http://127.0.0.1:9/x.zip'), 'http://127.0.0.1:1234/m?url=http://127.0.0.1:9/x.zip');
    // 重试分类
    for (const code of ['LOW_SPEED', 'DOWNLOAD_STALLED', 'DOWNLOAD_ABORTED', 'DOWNLOAD_INCOMPLETE', 'ECONNRESET', 'ETIMEDOUT', 'RATE_LIMITED']) {
      assert.strictEqual(isRetryableDownloadError({ code }), true, code + ' 应可重试');
    }
    assert.strictEqual(isRetryableDownloadError({ code: 'NOT_FOUND', status: 404 }), false);
    assert.strictEqual(isRetryableDownloadError({ code: 'DIGEST_MISMATCH' }), false);
    assert.strictEqual(isRetryableDownloadError({ code: 'HTTP_ERROR', status: 408 }), true);
    assert.strictEqual(isRetryableDownloadError({ code: 'HTTP_ERROR', status: 429 }), true);
    assert.strictEqual(isRetryableDownloadError({ code: 'UPSTREAM', status: 503 }), true);
    assert.strictEqual(DEFAULT_DOWNLOAD_TUNING.stallTimeoutMs, 20000);
    assert.strictEqual(DEFAULT_DOWNLOAD_TUNING.lowSpeedWindowMs, 12000);
    assert.strictEqual(DEFAULT_DOWNLOAD_TUNING.lowSpeedMinBps, 20 * 1024);
    assert.strictEqual(DEFAULT_DOWNLOAD_TUNING.customLowSpeedMinBps, 8 * 1024);
    assert.strictEqual(DEFAULT_DOWNLOAD_TUNING.maxAttempts, 3);
    return '规范化/URL/重试分类/默认阈值均符合预期';
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  console.log(`[unit] mock GitHub: ${baseUrl}`);
  console.log(`[unit] temp: ${base} (zip=${(goodZipBuf.length / 1024 / 1024).toFixed(1)}MB, sha=${goodSha.slice(0, 12)}…)`);

  try {
    // N2 停滞超时 → 自动重试 + Range 续传成功
    await test('N2 下载停滞 700ms 触发 DOWNLOAD_STALLED：自动第二次重试并从已写入字节 Range 续传成功', async () => {
      resetEnv();
      state.assetMode = 'stall-once';
      const { r, events, logs } = await upgradeFlow();
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.strictEqual(state.hits.stallOnce, 2, '应请求两次（首次停滞 + 续传）');
      assert.ok(/^bytes=\d+-$/.test(state.ranges[1] || ''), '第二次应带 Range 续传头: ' + JSON.stringify(state.ranges));
      assert.ok(Number((/bytes=(\d+)-/.exec(state.ranges[1]) || [])[1]) > 0, '续传起点应大于 0');
      assert.ok(logs.some((l) => l.msg.includes('下载停滞')), '日志应记录下载停滞');
      const dlEvents = events.filter((e) => e.phase === 'downloading');
      assert.ok(dlEvents.some((e) => e.attempt === 1 && e.maxAttempts === 2 && e.sourceLabel === 'GitHub 官方'));
      assert.ok(dlEvents.some((e) => e.attempt === 2 && e.sourceLabel === 'GitHub 官方'));
      assert.ok(fs.existsSync(path.join(engineDir, markerName)), '升级成功应写入新引擎标记文件');
      return `续传起点 ${(/bytes=(\d+)-/.exec(state.ranges[1]) || [])[1]} 字节`;
    });

    // N3 低速超时 → 自动重试 + 续传成功
    await test('N3 持续低速触发 LOW_SPEED（<128KB/s）：自动重试并 Range 续传成功', async () => {
      resetEnv();
      state.assetMode = 'slow-once';
      const { r, events, logs } = await upgradeFlow();
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.strictEqual(state.hits.slowOnce, 2, '应请求两次');
      assert.ok(/^bytes=\d+-$/.test(state.ranges[1] || ''), '第二次应带 Range 续传头: ' + JSON.stringify(state.ranges));
      assert.ok(logs.some((l) => l.msg.includes('下载速度过低')), '日志应记录下载速度过低');
      assert.ok(events.some((e) => e.phase === 'downloading' && typeof e.speedBps === 'number'), '进度事件应带 speedBps');
      assert.ok(events.some((e) => e.phase === 'downloading' && e.attempt === 2 && e.maxAttempts === 2));
      return `第二次 Range=${state.ranges[1]}`;
    });

    // N4 429 限流重试
    await test('N4 HTTP 429：归类为可重试 RATE_LIMITED，自动退避重试后成功', async () => {
      resetEnv();
      state.assetMode = 'rate-once';
      const { r, logs } = await upgradeFlow();
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.strictEqual(state.hits.rateOnce, 2);
      assert.ok(logs.some((l) => l.msg.includes('第 1/2 次') && l.msg.includes('429')), '日志应记录首次 429 重试');
      return '429 → 重试成功';
    });

    // N5 5xx 重试后仍失败：耗尽次数、汇总错误
    await test('N5 HTTP 500：连续 500 重试到上限后失败，保留官方摘要与错误文案', async () => {
      resetEnv();
      state.assetMode = '500';
      const { r, logs } = await upgradeFlow();
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, 'UPSTREAM');
      assert.ok(r.message.includes('服务端异常（HTTP 500）'), r.message);
      assert.strictEqual(state.hits.err500, 2, 'maxAttempts=2 应请求两次');
      assert.ok(!fs.existsSync(path.join(engineDir, markerName)), '失败不应改动引擎');
      assert.ok(logs.some((l) => l.msg.includes('第 2/2 次')), '日志应记录第 2 次失败');
      return r.message;
    });

    // N6 404 不重试
    await test('N6 HTTP 404：明确拒绝不自动重试（仅 1 次请求），立刻失败', async () => {
      resetEnv();
      state.assetMode = '404';
      const { r } = await upgradeFlow();
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, 'NOT_FOUND');
      assert.ok(r.message.includes('HTTP 404'), r.message);
      assert.strictEqual(state.hits.err404, 1, '404 不应重试');
      return r.message;
    });

    // N7 自定义加速源优先成功
    await test('N7 自定义加速源优先：开启 custom 后只走加速源即成功，不再请求官方 CDN，进度带来源/速度信息', async () => {
      resetEnv({ engineDownloadSource: 'custom', engineCustomSource: `${baseUrl}/mirror?url={url}` });
      state.mirrorMode = 'good';
      const { r, events, logs } = await upgradeFlow();
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.strictEqual(state.hits.mirror, 1, '应通过加速源下载一次');
      assert.strictEqual(state.hits.good, 0, '加速源成功后不应再请求官方');
      assert.ok(state.mirrorUrls[0] && state.mirrorUrls[0].endsWith('/dl/good.zip'), '加速源应收到原始官方 URL: ' + state.mirrorUrls[0]);
      const dlEvents = events.filter((e) => e.phase === 'downloading');
      assert.ok(dlEvents.some((e) => e.source === 'custom' && e.sourceLabel === '自定义加速源' && e.attempt === 1 && e.maxAttempts === 2));
      assert.ok(dlEvents.some((e) => e.phase === 'downloading' && typeof e.speedBps === 'number' && e.speedBps > 0), '应有正的速度上报');
      assert.ok(logs.some((l) => l.msg.includes('下载源顺序：自定义加速源 → GitHub 官方')));
      return `mirror=${state.hits.mirror}, official=${state.hits.good}`;
    });

    // N8 加速源 404 → 回退官方
    await test('N8 自定义加速源 404（不重试）→ 自动切换 GitHub 官方并升级成功', async () => {
      resetEnv({ engineDownloadSource: 'custom', engineCustomSource: `${baseUrl}/mirror?url={url}` });
      state.mirrorMode = '404';
      const { r, logs } = await upgradeFlow();
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.strictEqual(state.hits.mirror, 1, '加速源 404 不应重试');
      assert.strictEqual(state.hits.good, 1, '应回退官方下载一次');
      assert.ok(logs.some((l) => l.msg.includes('自动切换到GitHub 官方')), '日志应记录切换官方源');
      assert.ok(fs.existsSync(path.join(engineDir, markerName)));
      return 'mirror 404 → official 成功';
    });

    // N9 加速源摘要不符 → 丢弃并回退官方
    await test('N9 自定义加速源内容不符官方 SHA256：立即丢弃加速源文件并切换官方源成功（不重试加速源）', async () => {
      resetEnv({ engineDownloadSource: 'custom', engineCustomSource: `${baseUrl}/mirror?url={url}` });
      state.mirrorMode = 'corrupt';
      const { r, events, logs } = await upgradeFlow();
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.strictEqual(state.hits.mirror, 1, '摘要不符应直接放弃加速源，不在同源重试');
      assert.strictEqual(state.hits.good, 1, '应回退官方下载一次');
      assert.ok(logs.some((l) => l.msg.includes('SHA256 校验失败')), '日志应记录摘要不一致');
      assert.ok(logs.some((l) => l.msg.includes('切换下一个下载源')), '日志应记录切换下一来源');
      assert.ok(events.some((e) => e.phase === 'verifying' && e.sourceLabel === '自定义加速源'));
      assert.ok(events.some((e) => e.phase === 'verifying' && e.sourceLabel === 'GitHub 官方'));
      // 成功后不残留任何 .part
      const leftovers = fs.readdirSync(path.join(userDataDir, 'engine-cache')).filter((n) => n.endsWith('.part'));
      assert.strictEqual(leftovers.length, 0, '成功后不应残留 .part：' + leftovers.join(','));
      return `mirror=${state.hits.mirror} → official=${state.hits.good}`;
    });

    // N10 全部来源失败：加速源 500 重试耗尽 + 官方 500 重试耗尽
    await test('N10 所有来源均失败：各自重试到上限后返回汇总错误（标注已尝试所有下载源）', async () => {
      resetEnv({ engineDownloadSource: 'custom', engineCustomSource: `${baseUrl}/mirror?url={url}` });
      state.mirrorMode = '500';
      state.assetMode = '500';
      const { r, logs } = await upgradeFlow();
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, 'UPSTREAM');
      assert.ok(r.message.includes('已尝试所有下载源'), r.message);
      assert.ok(r.message.includes('服务端异常（HTTP 500）'), r.message);
      assert.strictEqual(state.hits.mirror, 2, '加速源应重试 2 次');
      assert.strictEqual(state.hits.err500, 2, '官方源应重试 2 次');
      assert.ok(logs.some((l) => l.msg.includes('未能完成下载，自动切换到GitHub 官方')));
      assert.ok(!fs.existsSync(path.join(engineDir, markerName)));
      return r.message;
    });

    // N11 低速重试耗尽：保留 .part 并给出可操作提示
    await test('N11 低速重试耗尽：返回 LOW_SPEED + 配置加速源/重试提示，保留 .part 供续传', async () => {
      resetEnv();
      state.assetMode = 'always-slow';
      const { r, logs } = await upgradeFlow();
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, 'LOW_SPEED', JSON.stringify(r));
      assert.ok(r.message.includes('下载速度过低'), r.message);
      assert.ok(r.message.includes('可点击「一键升级」重试'), r.message);
      assert.ok(r.message.includes('配置加速源'), r.message);
      assert.strictEqual(state.hits.alwaysSlow, 2, '应尝试 2 次');
      const cacheDir = path.join(userDataDir, 'engine-cache');
      const parts = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).filter((n) => n.endsWith('.part')) : [];
      assert.strictEqual(parts.length, 1, '失败应保留下载中的 .part 供下次续传：' + parts.join(','));
      assert.ok(logs.some((l) => l.msg.includes('下载速度过低')));
      return `保留 ${parts[0]}`;
    });

    // N12 取消：保留 .part、不升级
    await test('N12 下载中取消：快速取消返回 CANCELLED、保留 .part、不改动引擎', async () => {
      resetEnv();
      state.assetMode = 'always-slow';
      const { updater, events } = makeUpdater({
        downloadTuning: Object.assign({}, FAST_TUNE, { lowSpeedWindowMs: 8000, stallTimeoutMs: 8000, maxAttempts: 1 })
      });
      const chk = await updater.check({ force: true });
      assert.strictEqual(chk.ok, true, JSON.stringify(chk));
      const p = updater.upgrade({ tag: 'b99999' });
      for (let i = 0; i < 60; i++) {
        if (events.some((e) => e.phase === 'downloading' && e.received > 0)) break;
        await sleep(50);
      }
      await sleep(250);
      const c = updater.cancel();
      assert.strictEqual(c.ok, true, JSON.stringify(c));
      const r = await p;
      assert.strictEqual(r.ok, false, JSON.stringify(r));
      assert.strictEqual(r.code, 'CANCELLED', JSON.stringify(r));
      assert.ok(r.message.includes('已取消下载'), r.message);
      const cacheDir = path.join(userDataDir, 'engine-cache');
      const parts = fs.readdirSync(cacheDir).filter((n) => n.endsWith('.part'));
      assert.strictEqual(parts.length, 1);
      assert.ok(fs.statSync(path.join(cacheDir, parts[0])).size > 0);
      assert.ok(!fs.existsSync(path.join(engineDir, markerName)));
      return `${r.message}, .part=${fs.statSync(path.join(cacheDir, parts[0])).size}B`;
    });

    // N13 统一代理 netProxy 生效
    await test('N13 统一代理 netProxy：检查更新与下载均经代理发出（代理计数 >= 2）', async () => {
      resetEnv({ netProxy: baseUrl });
      state.assetMode = 'good';
      const { r } = await upgradeFlow();
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.ok(state.hits.proxy >= 2, 'API 检查 + 资产下载都应经过代理，实际=' + state.hits.proxy);
      assert.ok(state.hits.good === 1);
      return `proxyHits=${state.hits.proxy}`;
    });

    // N14 旧配置只含 hfProxy 兼容
    await test('N14 旧版仅配置 hfProxy：无 netProxy 时自动兼容，同样走代理完成检查与下载', async () => {
      resetEnv();
      delete state.settings.netProxy;
      state.settings.hfProxy = baseUrl;
      const { r } = await upgradeFlow();
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.ok(state.hits.proxy >= 2, '旧 hfProxy 应继续作为引擎更新代理，实际=' + state.hits.proxy);
      return `proxyHits=${state.hits.proxy}`;
    });

    // N15 自定义源配置非法时回退官方
    await test('N15 自定义源地址非法（远程 http）：忽略加速源并记录告警，官方直连成功', async () => {
      resetEnv({ engineDownloadSource: 'custom', engineCustomSource: 'http://example.com/mirror/{url}' });
      const { r, logs } = await upgradeFlow();
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.strictEqual(state.hits.mirror, 0);
      assert.strictEqual(state.hits.good, 1);
      assert.ok(logs.some((l) => l.msg.includes('自定义加速源地址无效或未配置')), '应记录无效自定义源告警');
      return 'invalid custom → official 成功';
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const s of sockets) {
      try {
        s.destroy();
      } catch {
        /* 忽略 */
      }
    }
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {
      /* 忽略 */
    }
  }

  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.length - passed;
  fs.writeFileSync(path.join(OUT_DIR, 'results.json'), JSON.stringify({ suite: 'v3.8-unit-engine-network', at: new Date().toISOString(), passed, failed, results }, null, 2), 'utf8');
  console.log(`\n[unit] ${passed}/${results.length} passed, ${failed} failed → ${path.join(OUT_DIR, 'results.json')}`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});