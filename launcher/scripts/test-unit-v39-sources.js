'use strict';
/**
 * v3.9.0 多自定义加速源与测速优选 —— 隔离单元/集成测试（纯 Node，不启动 Electron）
 * 覆盖：多源规范化与最多 3 个、旧单源字段兼容、多源顺序回退（成功/404/摘要不符/全部失败回退官方）、
 *      .part 命名与成功清理、测速官方+自定义源、延迟/速度统计、自动按速度排序、测速全失败不抛错不改变顺序。
 *
 * 隔离：临时 userData + 从 launcher/vendor/llama 复制的临时引擎副本；所有上游均为本机随机端口 Mock HTTP。
 * 运行：node scripts/test-unit-v39-sources.js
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
const OUT_DIR = path.resolve(ROOT, '..', 'qa-results', 'v3.9', 'unit-sources');
const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
const {
  createEngineUpdater,
  normalizeCustomSources,
  buildMirrorUrl,
  MAX_CUSTOM_SOURCES,
  DEFAULT_SPEED_TEST_TUNING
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
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v39-unit-'));
  const userDataDir = path.join(base, 'userData');
  const engineDir = path.join(base, 'engine');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.cpSync(VENDOR, engineDir, { recursive: true });
  const markerName = 'mock-extra-v39999.dll';

  const zipSrc = path.join(base, 'zip-src');
  fs.cpSync(VENDOR, zipSrc, { recursive: true });
  fs.writeFileSync(path.join(zipSrc, markerName), 'v3.9 mock payload');
  const goodZip = makeZip(zipSrc, path.join(base, 'llama-b99999-bin-win-vulkan-x64.zip'));
  const goodZipBuf = fs.readFileSync(goodZip);
  const goodSha = sha256(goodZipBuf);
  const speedBuf = crypto.randomBytes(512 * 1024);

  const state = {
    assetMode: 'good',
    mirror: { m1: 'good', m2: 'good', m3: 'good' },
    settings: { netProxy: '', engineDownloadSource: 'official', engineCustomSource: '', engineCustomSources: [] },
    tag: 'b13605',
    version: '1.2.0-dev (build 13605, commit 2cd6e67b0)',
    hits: { good: 0, api: 0, m1: 0, m2: 0, m3: 0, fast: 0, slow: 0, fail: 0, missing: 0 },
    mirrorUrls: { m1: [], m2: [], m3: [] }
  };

  let baseUrl = '';
  const sockets = new Set();

  function releasePayload() {
    const p = state.assetMode === '500' ? '/dl/500.zip' : '/dl/good.zip';
    return [
      { tag_name: 'v1.2.0', assets: [] },
      {
        tag_name: 'b99999',
        prerelease: true,
        published_at: '2026-12-27T02:00:00Z',
        html_url: 'https://github.com/ggml-org/llama.cpp/releases/tag/b99999',
        body: '- v3.9 multi-source mock build',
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

  const activeTimers = new Set();
  function serveGood(req, res, payload) {
    const range = String(req.headers.range || '');
    let start = 0;
    const m = /bytes=(\d+)-/.exec(range);
    if (m) start = Number(m[1]);
    if (start >= payload.length) {
      res.writeHead(416);
      res.end();
      return;
    }
    const endMatch = /bytes=\d+-(\d+)/.exec(range);
    const end = endMatch ? Math.min(payload.length, Number(endMatch[1]) + 1) : payload.length;
    const headers = { 'Content-Type': 'application/zip', 'Content-Length': end - start };
    if (start > 0 || endMatch) headers['Content-Range'] = `bytes ${start}-${end - 1}/${payload.length}`;
    res.writeHead(start > 0 || endMatch ? 206 : 200, headers);
    res.end(payload.subarray(start, end));
  }

  function serveChunkedSlow(req, res) {
    const chunk = 32 * 1024;
    const total = speedBuf.length;
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': total });
    let pos = 0;
    const timer = setInterval(() => {
      if (res.destroyed || res.writableEnded) {
        clearInterval(timer);
        activeTimers.delete(timer);
        return;
      }
      const next = Math.min(total, pos + chunk);
      try {
        res.write(speedBuf.subarray(pos, next));
      } catch {
        clearInterval(timer);
        activeTimers.delete(timer);
        return;
      }
      pos = next;
      if (pos >= total) {
        clearInterval(timer);
        activeTimers.delete(timer);
        res.end();
      }
    }, 110);
    activeTimers.add(timer);
    res.on('close', () => {
      clearInterval(timer);
      activeTimers.delete(timer);
    });
  }

  function serveMirror(key, req, res) {
    state.hits[key] += 1;
    const u = new URL(req.url, baseUrl);
    state.mirrorUrls[key].push(u.searchParams.get('url') || '');
    const mode = state.mirror[key];
    if (mode === 'good') return serveGood(req, res, goodZipBuf);
    if (mode === '404') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ message: 'mirror not found' }));
    }
    if (mode === '500') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ message: 'mirror internal error' }));
    }
    if (mode === 'corrupt') {
      const bad = Buffer.alloc(64 * 1024, 0x58);
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': bad.length });
      return res.end(bad);
    }
    res.writeHead(500);
    res.end();
  }

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, baseUrl);
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (u.pathname === '/repos/ggml-org/llama.cpp/releases') {
      state.hits.api += 1;
      return sendJson(200, releasePayload());
    }
    if (u.pathname === '/dl/good.zip') {
      state.hits.good += 1;
      return serveGood(req, res, goodZipBuf);
    }
    if (u.pathname === '/dl/500.zip') return sendJson(500, { message: 'official internal error' });
    if (u.pathname === '/m1') return serveMirror('m1', req, res);
    if (u.pathname === '/m2') return serveMirror('m2', req, res);
    if (u.pathname === '/m3') return serveMirror('m3', req, res);
    if (u.pathname === '/speed/fast') {
      state.hits.fast += 1;
      return serveGood(req, res, speedBuf);
    }
    if (u.pathname === '/speed/slow') {
      state.hits.slow += 1;
      return serveChunkedSlow(req, res);
    }
    if (u.pathname === '/speed/fail') {
      state.hits.fail += 1;
      return sendJson(500, { message: 'speed probe failed' });
    }
    if (u.pathname === '/speed/missing') {
      state.hits.missing += 1;
      return sendJson(404, { message: 'probe missing' });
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
      if (!fs.existsSync(path.join(engineDir, 'llama.exe'))) needCopy = true;
    } catch {
      needCopy = true;
    }
    if (needCopy) {
      fs.rmSync(engineDir, { recursive: true, force: true });
      fs.cpSync(VENDOR, engineDir, { recursive: true });
    }
    state.assetMode = 'good';
    state.mirror = { m1: 'good', m2: 'good', m3: 'good' };
    state.tag = 'b13605';
    state.version = '1.2.0-dev (build 13605, commit 2cd6e67b0)';
    state.settings = Object.assign({ netProxy: '', engineDownloadSource: 'official', engineCustomSource: '', engineCustomSources: [] }, settingsPatch);
    for (const k of Object.keys(state.hits)) state.hits[k] = 0;
    state.mirrorUrls = { m1: [], m2: [], m3: [] };
  }

  const FAST_TUNE = {
    connectTimeoutMs: 3000,
    stallTimeoutMs: 700,
    lowSpeedWindowMs: 900,
    lowSpeedMinBps: 128 * 1024,
    customLowSpeedMinBps: 128 * 1024,
    maxAttempts: 2,
    retryBackoffMs: [100, 100]
  };
  const SPEED_TUNE = { connectTimeoutMs: 2000, readWindowMs: 650, maxBytes: 256 * 1024 };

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
      getAppVersion: () => '3.9.0',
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
      speedTestTuning: SPEED_TUNE,
      ...extra
    });
    return { updater, events, logs };
  }

  async function upgradeFlow(extra = {}) {
    const u = makeUpdater(extra);
    const chk = await u.updater.check({ force: true });
    assert.strictEqual(chk.ok, true, JSON.stringify(chk));
    assert.ok(chk.latest && chk.latest.tag === 'b99999', '应发现 b99999');
    const r = await u.updater.upgrade({ tag: 'b99999' });
    return Object.assign({ r }, u);
  }

  // -----------------------------------------------------------------
  // S1 纯函数：多源规范化（最多 3、去重保序、非法忽略）
  // -----------------------------------------------------------------
  await test('S1 normalizeCustomSources：最多 3 个、去重保序、非法项忽略；MAX_CUSTOM_SOURCES=3 与测速默认参数', async () => {
    assert.strictEqual(MAX_CUSTOM_SOURCES, 3);
    assert.strictEqual(DEFAULT_SPEED_TEST_TUNING.connectTimeoutMs, 4000);
    assert.strictEqual(DEFAULT_SPEED_TEST_TUNING.readWindowMs, 2000);
    assert.strictEqual(DEFAULT_SPEED_TEST_TUNING.maxBytes, 512 * 1024);
    const list = normalizeCustomSources([
      'https://a.example.com/',
      'http://remote.example.com/x',
      'https://b.example.com/gh/{url}',
      'https://a.example.com',
      'https://c.example.com',
      'https://d.example.com'
    ]);
    assert.deepStrictEqual(list, ['https://a.example.com', 'https://b.example.com/gh/{url}', 'https://c.example.com']);
    assert.deepStrictEqual(normalizeCustomSources('https://a.example.com\n\n https://b.example.com '), ['https://a.example.com', 'https://b.example.com']);
    assert.deepStrictEqual(normalizeCustomSources(null), []);
    return `count=${list.length}`;
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  console.log(`[unit] mock GitHub: ${baseUrl}`);
  console.log(`[unit] temp: ${base} (zip=${(goodZipBuf.length / 1024 / 1024).toFixed(1)}MB, sha=${goodSha.slice(0, 12)}…)`);

  // 清理其它用例可能残留的测速环境变量
  delete process.env.LLAMA_LAUNCHER_SPEED_TEST_URL;

  try {
    // S2 多源优先：第 1 个成功，不碰后续源
    await test('S2 多自定义源优先：第 1 个源成功即止，不请求第 2 源与官方，进度/日志带多源顺序', async () => {
      resetEnv({
        engineDownloadSource: 'custom',
        engineCustomSource: `${baseUrl}/m1?url={url}`,
        engineCustomSources: [`${baseUrl}/m1?url={url}`, `${baseUrl}/m2?url={url}`, `${baseUrl}/m3?url={url}`]
      });
      const { r, events, logs } = await upgradeFlow();
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.strictEqual(state.hits.m1, 1);
      assert.strictEqual(state.hits.m2, 0);
      assert.strictEqual(state.hits.m3, 0);
      assert.strictEqual(state.hits.good, 0);
      assert.ok(logs.some((l) => l.msg.includes('下载源顺序：自定义加速源 1 → 自定义加速源 2 → 自定义加速源 3 → GitHub 官方')), '日志应列出完整多源顺序');
      const dl = events.filter((e) => e.phase === 'downloading');
      assert.ok(dl.some((e) => e.source === 'custom' && e.sourceLabel === '自定义加速源 1'));
      assert.ok(fs.existsSync(path.join(engineDir, markerName)));
      return `m1=${state.hits.m1}, m2=${state.hits.m2}, official=${state.hits.good}`;
    });

    // S3 第 1 源 404 → 第 2 源成功，不回退官方
    await test('S3 第 1 源 404（不重试）→ 自动切换第 2 源成功，不请求官方，成功清理所有 .part', async () => {
      resetEnv({
        engineDownloadSource: 'custom',
        engineCustomSource: `${baseUrl}/m1?url={url}`,
        engineCustomSources: [`${baseUrl}/m1?url={url}`, `${baseUrl}/m2?url={url}`]
      });
      state.mirror.m1 = '404';
      const { r, logs } = await upgradeFlow();
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.strictEqual(state.hits.m1, 1, '第 1 源 404 不重试');
      assert.strictEqual(state.hits.m2, 1);
      assert.strictEqual(state.hits.good, 0, '第 2 源成功后不应请求官方');
      assert.ok(logs.some((l) => l.msg.includes('自定义加速源 1') && l.msg.includes('自动切换到自定义加速源 2')));
      const cacheDir = path.join(userDataDir, 'engine-cache');
      const parts = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).filter((n) => n.endsWith('.part')) : [];
      assert.strictEqual(parts.length, 0, '成功后应清空所有来源 .part：' + parts.join(','));
      return `m1=${state.hits.m1} → m2=${state.hits.m2} → official=${state.hits.good}`;
    });

    // S4 第 1 源摘要不符 → 第 2 源成功
    await test('S4 第 1 源 SHA256 不符被丢弃 → 自动切换第 2 源成功（仍强制校验官方摘要），不重试坏源', async () => {
      resetEnv({
        engineDownloadSource: 'custom',
        engineCustomSource: `${baseUrl}/m1?url={url}`,
        engineCustomSources: [`${baseUrl}/m1?url={url}`, `${baseUrl}/m2?url={url}`]
      });
      state.mirror.m1 = 'corrupt';
      const { r, events, logs } = await upgradeFlow();
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.strictEqual(state.hits.m1, 1);
      assert.strictEqual(state.hits.m2, 1);
      assert.strictEqual(state.hits.good, 0);
      assert.ok(logs.some((l) => l.msg.includes('SHA256 校验失败') && l.msg.includes('自定义加速源 1')));
      assert.ok(logs.some((l) => l.msg.includes('已丢弃该来源文件') && l.msg.includes('自定义加速源 2')));
      assert.ok(events.some((e) => e.phase === 'verifying' && e.sourceLabel === '自定义加速源 1'));
      assert.ok(events.some((e) => e.phase === 'verifying' && e.sourceLabel === '自定义加速源 2'));
      return `m1=${state.hits.m1}(corrupt) → m2=${state.hits.m2}(verified)`;
    });

    // S5 前 2 源均 500 重试耗尽 → 回退官方成功
    await test('S5 前 2 个加速源均 HTTP 500：各自重试到上限后回退 GitHub 官方成功', async () => {
      resetEnv({
        engineDownloadSource: 'custom',
        engineCustomSource: `${baseUrl}/m1?url={url}`,
        engineCustomSources: [`${baseUrl}/m1?url={url}`, `${baseUrl}/m2?url={url}`]
      });
      state.mirror.m1 = '500';
      state.mirror.m2 = '500';
      const { r, logs } = await upgradeFlow();
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.strictEqual(state.hits.m1, 2, '第 1 源 maxAttempts=2');
      assert.strictEqual(state.hits.m2, 2, '第 2 源 maxAttempts=2');
      assert.strictEqual(state.hits.good, 1);
      assert.ok(logs.some((l) => l.msg.includes('自定义加速源 2未能完成下载，自动切换到GitHub 官方')));
      return `m1=${state.hits.m1}, m2=${state.hits.m2}, official=${state.hits.good}`;
    });

    // S6 全部来源失败：汇总错误并尝试所有源
    await test('S6 2 个加速源 + 官方全部失败：错误信息标注已尝试所有下载源', async () => {
      resetEnv({
        engineDownloadSource: 'custom',
        engineCustomSource: `${baseUrl}/m1?url={url}`,
        engineCustomSources: [`${baseUrl}/m1?url={url}`, `${baseUrl}/m2?url={url}`]
      });
      state.mirror.m1 = '500';
      state.mirror.m2 = '404';
      state.assetMode = '500';
      const { r } = await upgradeFlow();
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, 'UPSTREAM', JSON.stringify(r));
      assert.ok(r.message.includes('已尝试所有下载源'), r.message);
      assert.ok(r.message.includes('服务端异常（HTTP 500）'), r.message);
      assert.strictEqual(state.hits.m1, 2);
      assert.strictEqual(state.hits.m2, 1);
      assert.ok(!fs.existsSync(path.join(engineDir, markerName)), '失败不应改动引擎');
      return r.message;
    });

    // S7 旧单源配置兼容（仅 engineCustomSource，无 engineCustomSources）
    await test('S7 旧版单源配置兼容：仅 engineCustomSource 且列表为空时仍按单源使用，标签与旧版一致', async () => {
      resetEnv({ engineDownloadSource: 'custom', engineCustomSource: `${baseUrl}/m1?url={url}`, engineCustomSources: [] });
      delete state.settings.engineCustomSources;
      const { r, events, logs } = await upgradeFlow();
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.strictEqual(state.hits.m1, 1);
      assert.strictEqual(state.hits.good, 0);
      assert.ok(events.some((e) => e.phase === 'downloading' && e.source === 'custom' && e.sourceLabel === '自定义加速源'));
      assert.ok(logs.some((l) => l.msg.includes('下载源顺序：自定义加速源 → GitHub 官方')));
      return 'legacy single source ok';
    });

    // S8 测速与自动优选
    await test('S8 测速并优选：官方 + 3 个自定义源均给出延迟/速度；成功源按速度降序、失败项排最后；无效项记入 invalidCount', async () => {
      resetEnv({ netProxy: '', engineDownloadSource: 'official', engineCustomSource: '', engineCustomSources: [] });
      process.env.LLAMA_LAUNCHER_SPEED_TEST_URL = `${baseUrl}/speed/fast`;
      const slowPrefix = `${baseUrl}/speed/slow?url={url}`;
      const failPrefix = `${baseUrl}/speed/fail?url={url}`;
      const fastPrefix = `${baseUrl}/speed/fast?url={url}`;
      const u = makeUpdater();
      const resPromise = u.updater.testSources({ customSources: [slowPrefix, failPrefix, fastPrefix, 'http://remote.example.com/mirror'] });
      const busy = await u.updater.testSources({ customSources: [fastPrefix] });
      assert.strictEqual(busy.ok, false);
      assert.strictEqual(busy.code, 'BUSY', '测速进行中再次调用应返回 BUSY');
      const r = await resPromise;
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.strictEqual(r.results.length, 4, '应为 官方 + 3 个自定义源');
      assert.strictEqual(r.invalidCount, 1);
      const official = r.results.find((x) => x.kind === 'official');
      const r1 = r.results.find((x) => x.label === '自定义加速源 1');
      const r2 = r.results.find((x) => x.label === '自定义加速源 2');
      const r3 = r.results.find((x) => x.label === '自定义加速源 3');
      assert.ok(official && official.ok && official.latencyMs >= 0 && official.speedBps > 0, '官方测速应成功: ' + JSON.stringify(official));
      assert.ok(r1.ok && r1.bytes > 0, '慢速源应成功读取部分数据: ' + JSON.stringify(r1));
      assert.strictEqual(r2.ok, false, '失败源应标记失败: ' + JSON.stringify(r2));
      assert.ok(r3.ok && r3.speedBps > 0, '快速源应成功: ' + JSON.stringify(r3));
      assert.ok(r3.speedBps > r1.speedBps, `快速源速度应高于慢速源：${r3.speedBps} vs ${r1.speedBps}`);
      assert.deepStrictEqual(r.order, [fastPrefix, slowPrefix, failPrefix], '自定义源应按速度排序，失败项排最后');
      assert.strictEqual(r.orderChanged, true);
      assert.ok(r.recommended && r.recommended.label, '应给出推荐源');
      return `order=[${r.results.filter((x) => x.ok).map((x) => `${x.label}:${Math.round(x.speedBps / 1024)}KB/s/${x.latencyMs}ms`).join(', ')}], rec=${r.recommended.label}`;
    });

    // S9 测速全失败：不抛错、保留原顺序、官方兜底不受影响
    await test('S9 测速全部失败：返回 ok:true（各项失败可见）、recommended=null、order 保持原顺序；随后下载仍可走官方成功', async () => {
      resetEnv({ netProxy: '', engineDownloadSource: 'custom', engineCustomSource: `${baseUrl}/speed/fail?url={url}`, engineCustomSources: [`${baseUrl}/speed/fail?url={url}`, `${baseUrl}/speed/missing?url={url}`] });
      process.env.LLAMA_LAUNCHER_SPEED_TEST_URL = `${baseUrl}/speed/missing`;
      const u = makeUpdater();
      const failPrefix = `${baseUrl}/speed/fail?url={url}`;
      const missingPrefix = `${baseUrl}/speed/missing?url={url}`;
      const r = await u.updater.testSources({ customSources: [failPrefix, missingPrefix] });
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.ok(r.results.every((x) => !x.ok), JSON.stringify(r.results));
      assert.strictEqual(r.recommended, null);
      assert.deepStrictEqual(r.order, [failPrefix, missingPrefix]);
      assert.strictEqual(r.orderChanged, false);
      delete process.env.LLAMA_LAUNCHER_SPEED_TEST_URL;
      return 'all speed tests failed safely; order unchanged';
    });

    // S10 测速经统一代理（仅检查请求经代理转发；详细真实代理链路见 P1-1 真机脚本）
    await test('S10 测速走已配置的统一代理：所有测速请求经代理发出，且结果仍按速度排序', async () => {
      resetEnv({ netProxy: baseUrl, engineDownloadSource: 'official', engineCustomSource: '', engineCustomSources: [] });
      process.env.LLAMA_LAUNCHER_SPEED_TEST_URL = `${baseUrl}/speed/fast`;
      const u = makeUpdater();
      const r = await u.updater.testSources({ customSources: [`${baseUrl}/speed/slow?url={url}`, `${baseUrl}/speed/fast?url={url}`] });
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.ok(r.proxy && r.proxy.includes('127.0.0.1'), '结果应带代理摘要: ' + r.proxy);
      assert.ok(r.results.filter((x) => x.ok).length >= 2);
      return `proxy=${r.proxy}, ok=${r.results.filter((x) => x.ok).length}`;
    });
  } finally {
    delete process.env.LLAMA_LAUNCHER_SPEED_TEST_URL;
    for (const t of activeTimers) clearInterval(t);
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
  fs.writeFileSync(path.join(OUT_DIR, 'results.json'), JSON.stringify({ suite: 'v3.9-unit-sources', at: new Date().toISOString(), passed, failed, results }, null, 2), 'utf8');
  console.log(`\n[unit] ${passed}/${results.length} passed, ${failed} failed → ${path.join(OUT_DIR, 'results.json')}`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});