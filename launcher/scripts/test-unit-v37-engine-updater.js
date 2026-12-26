'use strict';
/**
 * v3.7 引擎更新中心 —— 隔离单元/集成测试（纯 Node，不启动 Electron）
 * 覆盖：版本解析、检查更新（缓存/最新/限流/断网）、一键升级全流程、停服/启动/健康检查、
 *      自动回滚（启动失败/健康检查失败）、停服失败中止、SHA256 不匹配、取消与 Range 续传、
 *      预检拦截（自定义/外部/启动中/缺摘要）、手动 zip 导入全部分支、备份上限、客户端更新提示、引擎缺失回滚。
 *
 * 隔离：所有产物在临时目录；引擎目录是从 launcher/vendor/llama 复制的临时副本；
 *      GitHub API 由本机随机端口 Mock HTTP 服务提供（LLAMA_LAUNCHER_GH_API 注入）。
 * 运行：node scripts/test-unit-v37-engine-updater.js
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const zlib = require('node:zlib');
const path = require('path');
const { execFile, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VENDOR = path.join(ROOT, 'vendor', 'llama');
const OUT_DIR = path.resolve(ROOT, '..', 'qa-results', 'v3.7', 'unit-engine-updater');
const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
const { createEngineUpdater, parseLlamaReleases, cmpSemver, MAX_BACKUPS } = require('../src/main/engine-updater');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function probeReal(exe) {
  return new Promise((resolve) => {
    try {
      execFile(exe, ['--version'], { cwd: path.dirname(exe), windowsHide: true, timeout: 15000 }, (err, stdout, stderr) => {
        const text = `${stdout || ''}\n${stderr || ''}`;
        const m = text.match(/version:\s*(.+)/i);
        resolve(m ? m[1].trim() : '');
      });
    } catch {
      resolve('');
    }
  });
}

function makeZip(srcDir, zipPath) {
  fs.rmSync(zipPath, { force: true });
  execFileSync(TAR, ['-a', '-cf', zipPath, '-C', srcDir, '.'], { windowsHide: true, timeout: 180000 });
  return zipPath;
}

function writeFakeBackup(backupsDir, id, createdAt) {
  const dir = path.join(backupsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'llama.exe'), 'fake-backup-exe');
  fs.writeFileSync(
    path.join(dir, 'meta.json'),
    JSON.stringify({ id, tag: 'b00001', version: 'fake', createdAt, files: 1, sizeBytes: 18, kind: 'upgrade' })
  );
}

async function main() {
  if (!fs.existsSync(path.join(VENDOR, 'llama.exe'))) throw new Error(`缺少 vendor 引擎：${VENDOR}`);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v37-unit-'));
  const userDataDir = path.join(base, 'userData');
  const engineDir = path.join(base, 'engine');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.cpSync(VENDOR, engineDir, { recursive: true });
  const vendorFiles = fs.readdirSync(VENDOR).filter((n) => /\.(exe|dll)$/i.test(n) || n === 'LICENSE-LLVM-OpenMP').sort();
  const markerName = 'mock-extra-v99999.dll';

  // 构造升级包（真实引擎副本 + 一个用于断言替换生效的标记 dll）
  const zipSrc = path.join(base, 'zip-src');
  fs.cpSync(VENDOR, zipSrc, { recursive: true });
  fs.writeFileSync(path.join(zipSrc, markerName), 'v3.7 mock payload');
  const goodZip = makeZip(zipSrc, path.join(base, 'llama-b99999-bin-win-vulkan-x64.zip'));
  const goodZipBuf = fs.readFileSync(goodZip);
  const goodSha = sha256(goodZipBuf);

  const badPkgSrc = path.join(base, 'badpkg-src');
  fs.cpSync(VENDOR, badPkgSrc, { recursive: true });
  fs.rmSync(path.join(badPkgSrc, 'llama-server.exe'), { force: true });
  const badPkgZip = makeZip(badPkgSrc, path.join(base, 'badpkg.zip'));
  const junkZip = path.join(base, 'junk.zip');
  fs.writeFileSync(junkZip, 'this is not a zip file');
  const notZip = path.join(base, 'notzip.txt');
  fs.writeFileSync(notZip, 'x');

  const state = {
    releasesMode: 'normal', // normal | rate | corrupt | slow | digestMissing
    appMode: 'normal', // normal | missing
    appLatest: 'v9.9.0',
    appVersion: '3.6.3',
    serverStatus: 'stopped',
    external: false,
    engineSource: 'bundled',
    version: '1.2.0-dev (build 13605, commit 2cd6e67b0)',
    tag: 'b13605',
    failStart: false,
    failStop: false,
    healthy: true,
    stopCalls: 0,
    startCalls: 0,
    rangeHeaders: [],
    dlHits: 0,
    onChanged: []
  };

  function releasePayload() {
    const digest = state.releasesMode === 'digestMissing' ? '' : `sha256:${goodSha}`;
    const dl =
      state.releasesMode === 'corrupt'
        ? `${baseUrl}/dl/corrupt.zip`
        : state.releasesMode === 'slow'
          ? `${baseUrl}/dl/slow.zip`
          : `${baseUrl}/r/good`;
    const asset = { name: 'llama-b99999-bin-win-vulkan-x64.zip', size: goodZipBuf.length, browser_download_url: dl };
    if (digest) asset.digest = digest;
    return [
      { tag_name: 'v1.2.0', assets: [] },
      { tag_name: 'b100001', prerelease: true, assets: [{ name: 'llama-b100001-bin-win-cpu-x64.zip', size: 1, browser_download_url: `${baseUrl}/x` }] },
      {
        tag_name: 'b99999',
        prerelease: true,
        published_at: '2026-12-26T02:00:00Z',
        html_url: 'https://github.com/ggml-org/llama.cpp/releases/tag/b99999',
        body: '## What\'s Changed\n- mock build 99999\n- improve vulkan',
        assets: [asset]
      },
      { tag_name: 'b13605', assets: [] }
    ];
  }

  let baseUrl = '';
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, baseUrl);
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'GET' && u.pathname === '/repos/ggml-org/llama.cpp/releases') {
      state.dlHits += 0;
      state.lastApiQuery = u.search || '';
      state.lastAcceptEncoding = String(req.headers['accept-encoding'] || '');
      if (state.releasesMode === 'rate') return sendJson(403, { message: 'API rate limit exceeded for 127.0.0.1' });
      if (state.releasesMode === 'gzip') {
        const gz = zlib.gzipSync(Buffer.from(JSON.stringify(releasePayload()), 'utf8'));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Content-Length': gz.length });
        res.end(gz);
        return;
      }
      if (state.releasesMode === 'hang') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"partial":');
        return;
      }
      return sendJson(200, releasePayload());
    }
    if (req.method === 'GET' && u.pathname === '/repos/liaiden2020/llama-cpp-client/releases/latest') {
      if (state.appMode === 'missing') return sendJson(404, { message: 'Not Found' });
      return sendJson(200, {
        tag_name: state.appLatest,
        html_url: `https://github.com/liaiden2020/llama-cpp-client/releases/tag/${state.appLatest}`,
        published_at: '2026-12-25T10:00:00Z',
        body: 'mock app release notes',
        assets: [{ name: `LlamaLauncher-Setup-${String(state.appLatest).replace(/^v/, '')}.exe`, size: 123456, browser_download_url: 'https://github.com/liaiden2020/llama-cpp-client/releases/download/x/x.exe' }]
      });
    }
    if (req.method === 'GET' && u.pathname === '/r/good') {
      res.writeHead(302, { Location: '/dl/good.zip' });
      res.end();
      return;
    }
    if (req.method === 'GET' && u.pathname === '/dl/good.zip') {
      state.dlHits += 1;
      state.rangeHeaders.push(String(req.headers.range || ''));
      const range = String(req.headers.range || '');
      if (range) {
        const m = /bytes=(\d+)-/.exec(range);
        const start = m ? Number(m[1]) : 0;
        if (start >= goodZipBuf.length) {
          res.writeHead(416);
          res.end();
          return;
        }
        res.writeHead(206, {
          'Content-Type': 'application/zip',
          'Content-Range': `bytes ${start}-${goodZipBuf.length - 1}/${goodZipBuf.length}`,
          'Content-Length': goodZipBuf.length - start
        });
        res.end(goodZipBuf.subarray(start));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': goodZipBuf.length });
      res.end(goodZipBuf);
      return;
    }
    if (req.method === 'GET' && u.pathname === '/dl/corrupt.zip') {
      const buf = Buffer.from('corrupt-zip-data-0123456789');
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': buf.length });
      res.end(buf);
      return;
    }
    if (req.method === 'GET' && u.pathname === '/dl/slow.zip') {
      state.dlHits += 1;
      state.rangeHeaders.push(String(req.headers.range || ''));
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
      const timer = setInterval(() => {
        if (res.destroyed || res.writableEnded) {
          clearInterval(timer);
          return;
        }
        const next = Math.min(pos + 64 * 1024, goodZipBuf.length);
        try {
          res.write(goodZipBuf.subarray(pos, next));
        } catch {
          clearInterval(timer);
          return;
        }
        pos = next;
        if (pos >= goodZipBuf.length) {
          clearInterval(timer);
          res.end();
        }
      }, 45);
      req.on('close', () => clearInterval(timer));
      return;
    }
    sendJson(404, { message: 'mock route not found' });
  });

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

  function resetEnv() {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.mkdirSync(userDataDir, { recursive: true });
    // 确保引擎目录回到 vendor 基线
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
    Object.assign(state, {
      releasesMode: 'normal',
      appMode: 'normal',
      appLatest: 'v9.9.0',
      appVersion: '3.6.3',
      serverStatus: 'stopped',
      external: false,
      engineSource: 'bundled',
      version: '1.2.0-dev (build 13605, commit 2cd6e67b0)',
      tag: 'b13605',
      failStart: false,
      failStop: false,
      healthy: true,
      stopCalls: 0,
      startCalls: 0,
      rangeHeaders: [],
      dlHits: 0,
      onChanged: []
    });
  }

  function makeUpdater(extra = {}) {
    const events = [];
    const logs = [];
    const updater = createEngineUpdater({
      userDataDir,
      ghApiBase: baseUrl,
      getEngine: () => {
        const exe = path.join(engineDir, 'llama.exe');
        if (!fs.existsSync(exe)) return null;
        return { exe, dir: engineDir, source: state.engineSource, version: state.version, tag: state.tag };
      },
      getBundledDir: () => engineDir,
      getServerState: () => ({ status: state.serverStatus, external: state.external }),
      getSettings: () => ({ hfProxy: '' }),
      getAppVersion: () => state.appVersion,
      probeVersion: (exe) => probeReal(exe),
      stopServerForUpdate: async () => {
        state.stopCalls += 1;
        if (state.failStop) return false;
        state.serverStatus = 'stopped';
        return true;
      },
      startServerForUpdate: async () => {
        state.startCalls += 1;
        if (state.failStart) throw new Error('mock 服务启动失败');
        state.serverStatus = 'running';
        return { status: 'running' };
      },
      waitForHealthy: async () => ({ ok: state.healthy !== false, message: state.healthy === false ? 'mock health timeout' : '' }),
      onEngineChanged: (info) => {
        state.onChanged.push(info);
        if (info.version) state.version = info.version;
        if (info.tag) state.tag = info.tag;
      },
      log: (msg, level) => logs.push({ msg, level }),
      onEvent: (evt) => events.push(evt),
      ...extra
    });
    return { updater, events, logs };
  }

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  console.log(`[unit] mock GitHub: ${baseUrl}`);
  console.log(`[unit] temp: ${base} (zip=${(goodZipBuf.length / 1024 / 1024).toFixed(1)}MB, sha=${goodSha.slice(0, 12)}…)`);

  try {
    // ---------------------------------------------------------------
    await test('U1 parseLlamaReleases：筛选 b* + win-vulkan-x64 资产并取最大构建', async () => {
      assert.strictEqual(typeof MAX_BACKUPS, 'number');
      assert.ok(MAX_BACKUPS >= 1);
      const builds = parseLlamaReleases(releasePayload());
      assert.strictEqual(builds.length, 1, '应跳过 v* 与缺少 vulkan 资产的构建');
      assert.strictEqual(builds[0].tag, 'b99999');
      assert.strictEqual(builds[0].build, 99999);
      assert.strictEqual(builds[0].digest, goodSha);
      assert.ok(/mock build 99999/.test(builds[0].notes));
      const builds2 = parseLlamaReleases(releasePayload().filter((r) => r.tag_name !== 'b99999'));
      assert.strictEqual(builds2.length, 0, '无 vulkan 资产时应为空');
      assert.strictEqual(cmpSemver('v9.9.0', '3.6.3'), 1);
      assert.strictEqual(cmpSemver('3.7.0', '3.7.0'), 0);
      return 'b99999 digest/sha256 解析正确';
    });

    await test('U2 check：发现 b99999，落后 86394，二次调用命中缓存', async () => {
      resetEnv();
      const { updater, events } = makeUpdater();
      const r1 = await updater.check();
      assert.strictEqual(r1.ok, true, JSON.stringify(r1));
      assert.strictEqual(r1.hasUpdate, true);
      assert.strictEqual(r1.behind, 99999 - 13605);
      assert.strictEqual(r1.latest.tag, 'b99999');
      assert.strictEqual(r1.latest.digest, goodSha);
      assert.ok(r1.recent.length <= 5 && r1.recent.length >= 1);
      assert.ok(!r1.cached);
      const r2 = await updater.check();
      assert.strictEqual(r2.ok, true);
      assert.strictEqual(r2.cached, true);
      const r3 = await updater.check({ force: true });
      assert.strictEqual(r3.ok, true);
      assert.ok(!r3.cached);
      const st = updater.getStatus();
      assert.strictEqual(st.hasUpdate, true);
      assert.strictEqual(st.local.tag, 'b13605');
      assert.strictEqual(st.local.canUpdate, true);
      assert.ok(events.some((e) => e.phase === 'checking'));
      assert.ok(events.some((e) => e.phase === 'checked' && e.done));
      // 持久化：新实例可恢复上次检查结果（导航圆点）
      const { updater: u2 } = makeUpdater();
      assert.strictEqual(u2.getStatus().hasUpdate, true);
      return `behind=${r1.behind}, recent=${r1.recent.length}`;
    });

    await test('U3 check：本地已是最新（b100000）→ upToDate', async () => {
      resetEnv();
      state.tag = 'b100000';
      state.version = '1.2.0-dev (build 100000, commit x)';
      const { updater } = makeUpdater();
      const r = await updater.check();
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.hasUpdate, false);
      assert.strictEqual(r.upToDate, true);
      assert.strictEqual(r.behind, 0);
      const st = updater.getStatus();
      assert.strictEqual(st.upToDate, true);
      assert.strictEqual(st.hasUpdate, false);
      return 'upToDate=true';
    });

    await test('U4 check：GitHub 403 限流 → 结构化错误与提示文案', async () => {
      resetEnv();
      state.releasesMode = 'rate';
      const { updater, events } = makeUpdater();
      const r = await updater.check();
      assert.strictEqual(r.ok, false);
      assert.ok(/限流/.test(r.message), r.message);
      assert.ok(/HTTP 403/.test(r.message), r.message);
      assert.ok(updater.getStatus().lastCheckError.includes('限流'));
      assert.ok(events.some((e) => e.phase === 'failed'));
      return r.message;
    });

    await test('U5 check：网络不可达 → 结构化错误（不抛异常）', async () => {
      resetEnv();
      const { updater } = makeUpdater({ ghApiBase: 'http://127.0.0.1:1' });
      const r = await updater.check();
      assert.strictEqual(r.ok, false);
      assert.ok(/连接被拒绝|网络|超时/.test(r.message), r.message);
      return r.message;
    });

    await test('U6 一键升级成功：下载→校验→解压→备份→替换→探活→清理缓存', async () => {
      resetEnv();
      const { updater, events, logs } = makeUpdater();
      const chk = await updater.check();
      assert.strictEqual(chk.ok, true);
      const r = await updater.upgrade({ tag: 'b99999' });
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.strictEqual(r.code, 'UPGRADED');
      assert.strictEqual(r.targetTag, 'b99999');
      assert.strictEqual(r.tag, 'b13605', '以真实 llama.exe --version 探测为准');
      assert.ok(r.backupId, '应生成备份 id');
      assert.ok(fs.existsSync(path.join(engineDir, markerName)), '新引擎标记文件应已安装');
      const afterFiles = fs.readdirSync(engineDir).filter((n) => /\.(exe|dll)$/i.test(n) || n === 'LICENSE-LLVM-OpenMP');
      assert.strictEqual(afterFiles.length, vendorFiles.length + 1);
      const backupDir = path.join(userDataDir, 'engine-backups', r.backupId);
      assert.ok(fs.existsSync(path.join(backupDir, 'llama.exe')), '备份目录应包含 llama.exe');
      assert.ok(fs.existsSync(path.join(backupDir, 'meta.json')));
      assert.ok(!fs.existsSync(path.join(backupDir, markerName)), '备份应是升级前的旧引擎');
      assert.strictEqual(updater.getStatus().backups.length, 1);
      assert.ok(events.some((e) => e.phase === 'downloading'));
      assert.ok(events.some((e) => e.phase === 'verifying'));
      assert.ok(events.some((e) => e.phase === 'extracting'));
      assert.ok(events.some((e) => e.phase === 'validating'));
      assert.ok(events.some((e) => e.phase === 'backing-up'));
      assert.ok(events.some((e) => e.phase === 'replacing'));
      assert.ok(events.some((e) => e.phase === 'smoke'));
      assert.ok(events.some((e) => e.phase === 'done' && e.done));
      const cacheDir = path.join(userDataDir, 'engine-cache');
      const leftovers = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : [];
      assert.ok(!leftovers.some((n) => n.endsWith('.zip') || n.endsWith('.part')), '成功后应清理 zip 缓存：' + leftovers.join(','));
      assert.ok(logs.some((l) => l.msg.includes('升级包校验通过')));
      assert.ok(state.onChanged.length >= 1);
      assert.strictEqual(updater.getStatus().lastResult.code, 'UPGRADED');
      return `ok, backup=${r.backupId}, elapsed=${r.elapsedMs}ms`;
    });

    await test('U7 回滚：恢复升级前引擎并消耗备份', async () => {
      resetEnv();
      const { updater } = makeUpdater();
      await updater.check();
      const up = await updater.upgrade({});
      assert.strictEqual(up.ok, true, JSON.stringify(up));
      assert.ok(fs.existsSync(path.join(engineDir, markerName)));
      const rb = await updater.rollback(up.backupId);
      assert.strictEqual(rb.ok, true, JSON.stringify(rb));
      assert.strictEqual(rb.code, 'ROLLED_BACK');
      assert.ok(!fs.existsSync(path.join(engineDir, markerName)), '回滚后标记文件应消失');
      assert.ok(fs.existsSync(path.join(engineDir, 'llama.exe')));
      assert.strictEqual(rb.tag, 'b13605');
      assert.strictEqual(updater.getStatus().backups.length, 0, '回滚成功后备份应被消耗');
      assert.strictEqual(updater.getStatus().local.files, vendorFiles.length);
      const missing = await updater.rollback('not-exist-id');
      assert.strictEqual(missing.ok, false);
      assert.strictEqual(missing.code, 'NO_BACKUP');
      return `rollback=${rb.tag}`;
    });

    await test('U8 服务运行中升级：停服→替换→启动→/health 通过', async () => {
      resetEnv();
      state.serverStatus = 'running';
      const { updater } = makeUpdater();
      await updater.check();
      const r = await updater.upgrade({});
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.strictEqual(r.restarted, true);
      assert.ok(state.stopCalls >= 1, '应调用停服');
      assert.ok(state.startCalls >= 1, '应重新启动服务');
      assert.strictEqual(state.serverStatus, 'running');
      assert.ok(fs.existsSync(path.join(engineDir, markerName)));
      return `stop=${state.stopCalls}, start=${state.startCalls}`;
    });

    await test('U9 冒烟失败（启动服务报错）：自动回滚旧引擎并移除备份', async () => {
      resetEnv();
      state.serverStatus = 'running';
      state.failStart = true;
      const { updater, events } = makeUpdater();
      await updater.check();
      const r = await updater.upgrade({});
      assert.strictEqual(r.ok, false, JSON.stringify(r));
      assert.strictEqual(r.code, 'SMOKE_FAILED');
      assert.strictEqual(r.rolledBack, true, '应自动回滚成功');
      assert.ok(/已自动回滚/.test(r.message), r.message);
      assert.ok(r.rollback && r.rollback.restored === true);
      assert.ok(!fs.existsSync(path.join(engineDir, markerName)), '回滚后新引擎标记应消失');
      assert.ok(fs.existsSync(path.join(engineDir, 'llama.exe')));
      assert.strictEqual(updater.getStatus().backups.length, 0, '自动回滚成功后不保留重复备份');
      assert.ok(events.some((e) => e.phase === 'rolled-back'));
      assert.ok(state.onChanged.length >= 1, '回滚后应通知引擎变化');
      return r.message;
    });

    await test('U10 冒烟失败（/health 超时）：自动回滚', async () => {
      resetEnv();
      state.serverStatus = 'running';
      state.healthy = false;
      const { updater } = makeUpdater();
      await updater.check();
      const r = await updater.upgrade({});
      assert.strictEqual(r.ok, false, JSON.stringify(r));
      assert.strictEqual(r.code, 'SMOKE_FAILED');
      assert.ok(/健康检查失败/.test(r.message), r.message);
      assert.strictEqual(r.rolledBack, true);
      assert.ok(!fs.existsSync(path.join(engineDir, markerName)));
      assert.ok(fs.existsSync(path.join(engineDir, 'llama.exe')));
      assert.strictEqual(updater.getStatus().backups.length, 0);
      return r.message;
    });

    await test('U11 停服失败：升级中止，不改动引擎文件与备份', async () => {
      resetEnv();
      state.serverStatus = 'running';
      state.failStop = true;
      const { updater } = makeUpdater();
      await updater.check();
      const r = await updater.upgrade({});
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, 'STOP_FAILED');
      assert.ok(/未改动任何引擎文件/.test(r.message), r.message);
      assert.ok(!fs.existsSync(path.join(engineDir, markerName)));
      assert.strictEqual(updater.getStatus().backups.length, 0);
      return r.message;
    });

    await test('U12 SHA256 不匹配：拒绝安装并丢弃损坏的下载文件', async () => {
      resetEnv();
      state.releasesMode = 'corrupt';
      const { updater } = makeUpdater();
      const chk = await updater.check();
      assert.strictEqual(chk.ok, true, JSON.stringify(chk));
      const r = await updater.upgrade({});
      assert.strictEqual(r.ok, false, JSON.stringify(r));
      assert.strictEqual(r.code, 'DIGEST_MISMATCH');
      assert.ok(/SHA256 校验失败/.test(r.message), r.message);
      assert.ok(!fs.existsSync(path.join(engineDir, markerName)));
      assert.strictEqual(updater.getStatus().backups.length, 0);
      const cacheDir = path.join(userDataDir, 'engine-cache');
      const leftovers = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : [];
      assert.ok(!leftovers.some((n) => n.endsWith('.part') || n.endsWith('.zip')), '损坏文件应被丢弃：' + leftovers.join(','));
      return r.message;
    });

    await test('U13 取消下载保留 .part；重试 Range 续传并升级成功', async () => {
      resetEnv();
      state.releasesMode = 'slow';
      const { updater, events } = makeUpdater();
      await updater.check();
      const pending = updater.upgrade({});
      const t0 = Date.now();
      while (Date.now() - t0 < 10000) {
        const dl = events.find((e) => e.phase === 'downloading' && e.received > 0);
        if (dl) break;
        await sleep(30);
      }
      assert.ok(events.some((e) => e.phase === 'downloading' && e.received > 0), '应收到下载进度');
      const c = updater.cancel();
      assert.strictEqual(c.ok, true, JSON.stringify(c));
      const r = await pending;
      assert.strictEqual(r.ok, false, JSON.stringify(r));
      assert.strictEqual(r.code, 'CANCELLED');
      assert.ok(/已取消/.test(r.message));
      const partPath = path.join(userDataDir, 'engine-cache', 'llama-b99999-bin-win-vulkan-x64.zip.part');
      assert.ok(fs.existsSync(partPath), '.part 应保留用于续传');
      const partSize = fs.statSync(partPath).size;
      assert.ok(partSize > 0 && partSize < goodZipBuf.length, `partSize=${partSize}`);
      assert.ok(!fs.existsSync(path.join(engineDir, markerName)), '取消后引擎不应变化');
      assert.strictEqual(updater.getStatus().backups.length, 0);
      // 重试（切回快速源，同文件名 .part 续传）
      state.releasesMode = 'normal';
      await updater.check({ force: true });
      const r2 = await updater.upgrade({});
      assert.strictEqual(r2.ok, true, JSON.stringify(r2));
      assert.ok(
        state.rangeHeaders.some((h) => /^bytes=\d+-$/.test(h) && Number(h.match(/\d+/)[0]) === partSize),
        '重试应携带 Range 从断点续传：' + JSON.stringify(state.rangeHeaders)
      );
      assert.ok(fs.existsSync(path.join(engineDir, markerName)));
      assert.ok(!fs.existsSync(partPath), '成功后续传文件应被清理');
      return `cancelled@${partSize}B → resume ok`;
    });

    await test('U14 预检拦截：自定义引擎 / 外部服务 / 启动中 / 缺 SHA256 摘要', async () => {
      resetEnv();
      const { updater } = makeUpdater();
      await updater.check();
      state.engineSource = 'custom';
      let r = await updater.upgrade({});
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, 'PRECONDITION');
      assert.ok(/自定义/.test(r.message), r.message);
      state.engineSource = 'bundled';
      state.external = true;
      r = await updater.upgrade({});
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, 'PRECONDITION');
      assert.ok(/外部/.test(r.message), r.message);
      state.external = false;
      state.serverStatus = 'starting';
      r = await updater.upgrade({});
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, 'PRECONDITION');
      assert.ok(/启动中|停止中/.test(r.message), r.message);
      state.serverStatus = 'stopped';
      state.releasesMode = 'digestMissing';
      const chk = await updater.check({ force: true });
      assert.strictEqual(chk.ok, true);
      assert.strictEqual(chk.latest.digest, '');
      r = await updater.upgrade({});
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, 'NO_DIGEST');
      assert.ok(/SHA256 摘要/.test(r.message), r.message);
      assert.strictEqual(updater.getStatus().backups.length, 0);
      return '4 类预检均被拦截';
    });

    await test('U15 手动导入 zip：不走网络完成替换；坏包/缺文件/非 zip 被拒绝且不改引擎', async () => {
      resetEnv();
      const { updater } = makeUpdater();
      let r = await updater.importZip({});
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, 'NO_PATH');
      r = await updater.importZip({ path: notZip });
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, 'BAD_ZIP');
      r = await updater.importZip({ path: path.join(base, 'missing-file.zip') });
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, 'NOT_FOUND');
      r = await updater.importZip({ path: junkZip });
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, 'BAD_ZIP');
      r = await updater.importZip({ path: badPkgZip });
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, 'BAD_PACKAGE');
      assert.ok(!fs.existsSync(path.join(engineDir, markerName)), '坏包不应改动引擎');
      assert.strictEqual(updater.getStatus().backups.length, 0, '坏包不应产生备份');
      assert.strictEqual(state.dlHits, 0, '手动导入不应访问下载接口');
      r = await updater.importZip({ path: goodZip });
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.strictEqual(r.source, 'manual');
      assert.strictEqual(r.sourceSha256, goodSha);
      assert.ok(fs.existsSync(path.join(engineDir, markerName)));
      assert.strictEqual(updater.getStatus().backups.length, 1);
      const rb = await updater.rollback(r.backupId);
      assert.strictEqual(rb.ok, true, JSON.stringify(rb));
      assert.ok(!fs.existsSync(path.join(engineDir, markerName)));
      return '4 个拒绝分支 + 成功导入 + 回滚';
    });

    await test('U16 备份上限：最多保留 5 份，清理最旧备份', async () => {
      resetEnv();
      const backupsDir = path.join(userDataDir, 'engine-backups');
      for (let i = 1; i <= 6; i++) writeFakeBackup(backupsDir, `old-${i}`, 1000 + i);
      const { updater } = makeUpdater();
      assert.strictEqual(updater.getStatus().backups.length, 6);
      const r = await updater.importZip({ path: goodZip });
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      const list = updater.getStatus().backups;
      assert.strictEqual(list.length, 5, `实际 ${list.length}`);
      assert.ok(!list.some((b) => b.id === 'old-1' || b.id === 'old-2'), '最旧的两份应被清理');
      assert.ok(list.some((b) => b.id === r.backupId), '新备份应保留');
      return `after=${list.map((b) => b.id).join(',')}`;
    });

    await test('U17 客户端更新检查：发现新版本 / 已是最新 / 无 Release', async () => {
      resetEnv();
      const { updater } = makeUpdater();
      let r = await updater.checkAppUpdate();
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.strictEqual(r.hasUpdate, true);
      assert.strictEqual(r.latestVersion, '9.9.0');
      assert.strictEqual(r.current, '3.6.3');
      assert.ok(r.assets.length === 1 && /Setup-9\.9\.0\.exe$/.test(r.assets[0].name));
      assert.ok(/github\.com\/liaiden2020\/llama-cpp-client\/releases/.test(r.htmlUrl));
      state.appVersion = '9.9.0';
      r = await updater.checkAppUpdate();
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.hasUpdate, false);
      assert.strictEqual(updater.getStatus().appUpdate.hasUpdate, false);
      state.appMode = 'missing';
      r = await updater.checkAppUpdate();
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.message, '仓库暂未发布正式 Release');
      return '9.9.0 可更新 / 同版本最新 / 404 兜底';
    });

    await test('U18 引擎目录缺失时仍可通过备份回滚恢复', async () => {
      resetEnv();
      const { updater } = makeUpdater();
      const up = await updater.importZip({ path: goodZip });
      assert.strictEqual(up.ok, true, JSON.stringify(up));
      fs.rmSync(engineDir, { recursive: true, force: true });
      assert.strictEqual(updater.getStatus().local, null);
      const rb = await updater.rollback(up.backupId);
      assert.strictEqual(rb.ok, true, JSON.stringify(rb));
      assert.ok(fs.existsSync(path.join(engineDir, 'llama.exe')), '应恢复 llama.exe');
      assert.ok(!fs.existsSync(path.join(engineDir, markerName)), '恢复的是旧引擎');
      return '缺失目录 → 备份恢复成功';
    });
    await test('U19 检查更新请求：per_page=30 + Accept-Encoding gzip，并能解压 gzip 响应与清洗说明', async () => {
      resetEnv();
      state.releasesMode = 'gzip';
      const { updater } = makeUpdater();
      const res = await updater.check({ force: true });
      assert.strictEqual(res.ok, true, JSON.stringify(res));
      assert.strictEqual(res.latest.tag, 'b99999', `latest=${res.latest && res.latest.tag}`);
      assert.ok(/[?&]per_page=30(&|$)/.test(state.lastApiQuery), `query=${state.lastApiQuery}`);
      assert.ok(/gzip/i.test(state.lastAcceptEncoding), `accept-encoding=${state.lastAcceptEncoding}`);
      assert.ok(!/#/.test(res.latest.notes) && /mock build 99999/.test(res.latest.notes), `notes=${res.latest.notes}`);
      return `query=${state.lastApiQuery} accept-encoding=${state.lastAcceptEncoding}；notes 已清洗`;
    });

    await test('U20 响应体缓慢/挂起：在总时限内返回结构化超时错误（不无限挂起）', async () => {
      resetEnv();
      state.releasesMode = 'hang';
      const { updater } = makeUpdater();
      const t0 = Date.now();
      const res = await updater.check({ force: true });
      const ms = Date.now() - t0;
      assert.strictEqual(res.ok, false, JSON.stringify(res));
      assert.ok(/超时/.test(res.message || ''), `message=${res.message}`);
      assert.ok(ms >= 18000 && ms < 27000, `超时耗时异常 ${ms}ms`);
      return `约 ${(ms / 1000).toFixed(1)}s 返回：${res.message}`;
    });
  } finally {
    server.close();
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {
      /* 忽略清理失败 */
    }
  }

  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.length - passed;
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(OUT_DIR, 'results.json'),
    JSON.stringify({ suite: 'v3.7 engine-updater unit/integration', ranAt: new Date().toISOString(), passed, failed, total: results.length, results }, null, 2),
    'utf8'
  );
  console.log(`\n[unit] ${passed}/${results.length} passed, ${failed} failed → ${path.join(OUT_DIR, 'results.json')}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});