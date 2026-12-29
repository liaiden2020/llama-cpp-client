'use strict';
/**
 * v4.6.1 系统代理自动探测与更新检查回退 —— 隔离单元/集成测试（纯 Node，不启动 Electron）
 * 覆盖：
 *  - 纯函数：代理地址规范化、ProxyServer 单值/分协议、reg query 输出解析、环境变量回退
 *  - 引擎更新检查：未手填代理时自动走系统代理；手填代理优先；无系统代理时直连
 *  - 自动系统代理不可用时自动回退直连重试
 *  - 客户端更新检查同样走自动系统代理
 *
 * 隔离：临时 userData + 临时假引擎目录 + 本机随机端口 Mock API / Mock 代理，不触碰真实数据。
 * 运行：node scripts/test-unit-v461-system-proxy.js
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { createEngineUpdater } = require('../src/main/engine-updater');
const {
  normalizeProxyUrl,
  parseWindowsProxyServer,
  parseRegQueryOutput,
  detectEnvProxy,
  detectSystemProxy,
  clearSystemProxyCache
} = require('../src/main/system-proxy');

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (e) {
    results.push({ name, ok: false, error: e });
    console.log(`FAIL ${name}\n  ${e && e.stack ? e.stack : e}`);
  }
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}
function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v461-proxy-'));
  const userDataDir = path.join(temp, 'userData');
  const engineDir = path.join(temp, 'engine');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(engineDir, { recursive: true });
  fs.writeFileSync(path.join(engineDir, 'llama.exe'), 'fake');
  fs.writeFileSync(path.join(engineDir, 'llama-server.exe'), 'fake');

  const state = { settings: {}, systemProxy: '', proxyHits: 0, apiHits: 0, appApiHits: 0, logs: [] };
  const llamaPayload = [
    {
      tag_name: 'b13800',
      published_at: '2026-12-29T12:18:43Z',
      html_url: 'https://github.com/ggml-org/llama.cpp/releases/tag/b13800',
      body: '- mock b13800',
      assets: [
        {
          name: 'llama-b13800-bin-win-vulkan-x64.zip',
          size: 31226267,
          digest: 'sha256:cecb2f90529c985f5b77e02c87a3a676648b4389340748d8db9008f9fba46b12',
          browser_download_url: 'https://github.com/ggml-org/llama.cpp/releases/download/b13800/llama-b13800-bin-win-vulkan-x64.zip'
        }
      ]
    }
  ];
  const appPayload = { tag_name: 'v4.6.1', html_url: 'https://github.com/liaiden2020/llama-cpp-client/releases/tag/v4.6.1', published_at: '2026-12-29T13:00:00Z', body: 'mock', assets: [] };

  // 上游 Mock API（直连路径）
  const apiServer = http.createServer((req, res) => {
    if (req.url.includes('/ggml-org/llama.cpp/releases')) {
      state.apiHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(llamaPayload));
      return;
    }
    if (req.url.includes('/liaiden2020/llama-cpp-client/releases/latest')) {
      state.appApiHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(appPayload));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  const apiPort = await listen(apiServer);
  const apiBase = `http://127.0.0.1:${apiPort}`;

  // Mock HTTP 代理：直接返回 API 响应，用于证明请求确实走了代理
  const proxyServer = http.createServer((req, res) => {
    state.proxyHits += 1;
    if (req.url.includes('/ggml-org/llama.cpp/releases')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(llamaPayload));
      return;
    }
    if (req.url.includes('/liaiden2020/llama-cpp-client/releases/latest')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(appPayload));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  const proxyPort = await listen(proxyServer);
  const proxyUrl = `http://127.0.0.1:${proxyPort}`;

  // 获取一个确定无人监听的端口（用于验证自动代理不可用时回退直连）
  const deadServer = http.createServer(() => {});
  const deadPort = await listen(deadServer);
  await closeServer(deadServer);

  function makeUpdater(settings, systemProxy) {
    state.settings = settings;
    state.systemProxy = systemProxy;
    state.logs = [];
    return createEngineUpdater({
      userDataDir,
      ghApiBase: apiBase,
      getEngine: () => ({ exe: path.join(engineDir, 'llama.exe'), dir: engineDir, source: 'bundled', version: '1.2.0-dev (build 13605, commit x)', tag: 'b13605' }),
      getBundledDir: () => engineDir,
      getServerState: () => ({ status: 'stopped', external: false }),
      getSettings: () => state.settings,
      detectSystemProxy: () => state.systemProxy,
      getAppVersion: () => '4.6.0',
      log: (msg) => state.logs.push(String(msg))
    });
  }

  // -----------------------------------------------------------------
  // U1 纯函数
  // -----------------------------------------------------------------
  await test('U1 代理地址规范化：裸 host:port / 带协议 / 非法协议 / 空值', async () => {
    assert.strictEqual(normalizeProxyUrl('127.0.0.1:7892'), 'http://127.0.0.1:7892');
    assert.strictEqual(normalizeProxyUrl('http://127.0.0.1:7892/'), 'http://127.0.0.1:7892');
    assert.strictEqual(normalizeProxyUrl('  https://proxy.local:8443 '), 'https://proxy.local:8443');
    assert.strictEqual(normalizeProxyUrl('socks5://127.0.0.1:7891'), '');
    assert.strictEqual(normalizeProxyUrl(''), '');
    assert.strictEqual(normalizeProxyUrl('not a url'), '');
  });

  await test('U2 Windows ProxyServer 分协议解析：优先 https → http，纯 socks 忽略', async () => {
    assert.strictEqual(parseWindowsProxyServer('127.0.0.1:7892'), 'http://127.0.0.1:7892');
    assert.strictEqual(parseWindowsProxyServer('http=127.0.0.1:7890;https=127.0.0.1:7892;socks=127.0.0.1:7891'), 'http://127.0.0.1:7892');
    assert.strictEqual(parseWindowsProxyServer('http=127.0.0.1:7890;socks=127.0.0.1:7891'), 'http://127.0.0.1:7890');
    assert.strictEqual(parseWindowsProxyServer('socks=127.0.0.1:7891'), '');
    assert.strictEqual(parseWindowsProxyServer(''), '');
  });

  await test('U3 reg query 输出解析：启用/禁用/缺失 ProxyServer', async () => {
    const enabled = `HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\r\n    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:7892\r\n`;
    assert.strictEqual(parseRegQueryOutput(enabled), 'http://127.0.0.1:7892');
    const disabled = `    ProxyEnable    REG_DWORD    0x0\r\n    ProxyServer    REG_SZ    127.0.0.1:7892\r\n`;
    assert.strictEqual(parseRegQueryOutput(disabled), '');
    const noServer = `    ProxyEnable    REG_DWORD    0x1\r\n`;
    assert.strictEqual(parseRegQueryOutput(noServer), '');
  });

  await test('U4 环境变量回退与 detectSystemProxy 优先级/缓存/无代理', async () => {
    clearSystemProxyCache();
    assert.strictEqual(detectEnvProxy({ HTTPS_PROXY: 'http://127.0.0.1:7899' }), 'http://127.0.0.1:7899');
    assert.strictEqual(detectEnvProxy({ http_proxy: '127.0.0.1:7898' }), 'http://127.0.0.1:7898');
    assert.strictEqual(detectEnvProxy({ ALL_PROXY: 'socks5://127.0.0.1:7897' }), '');
    clearSystemProxyCache();
    const regEnabled = `ProxyEnable    REG_DWORD    0x1\r\nProxyServer    REG_SZ    127.0.0.1:7892\r\n`;
    assert.strictEqual(detectSystemProxy({ platform: 'win32', registryText: regEnabled, env: {}, cacheTtlMs: 0 }), 'http://127.0.0.1:7892');
    assert.strictEqual(detectSystemProxy({ platform: 'win32', registryText: 'ProxyEnable    REG_DWORD    0x0\r\n', env: {}, cacheTtlMs: 0 }), '');
    assert.strictEqual(
      detectSystemProxy({ platform: 'win32', registryText: 'ProxyEnable    REG_DWORD    0x0\r\n', env: { HTTPS_PROXY: 'http://127.0.0.1:7899' }, cacheTtlMs: 0 }),
      'http://127.0.0.1:7899'
    );
    clearSystemProxyCache();
    const live = detectSystemProxy({ noCache: true });
    if (process.platform === 'win32') {
      assert.ok(live === '' || normalizeProxyUrl(live) === live, `live proxy 应为规范 URL 或空串: ${live}`);
      console.log(`  [live] 当前系统代理 = ${live || '（未启用/未检测到）'}`);
    }
  });

  // -----------------------------------------------------------------
  // I1 引擎更新检查：留空自动走系统代理
  // -----------------------------------------------------------------
  await test('I1 未手填代理 + 系统代理开启 → check 走系统代理并发现 b13800（直连 0 次）', async () => {
    state.proxyHits = 0;
    state.apiHits = 0;
    state.appApiHits = 0;
    const u = makeUpdater({ netProxy: '', hfProxy: '' }, proxyUrl);
    const info = u.getProxyInfo();
    assert.strictEqual(info.source, 'system');
    assert.strictEqual(info.url, proxyUrl);
    const r = await u.check({ force: true });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.latest.tag, 'b13800');
    assert.strictEqual(r.hasUpdate, true);
    assert.strictEqual(r.behind, 195);
    assert.strictEqual(state.proxyHits, 1);
    assert.strictEqual(state.apiHits, 0);
    assert.ok(state.logs.some((l) => l.includes('经系统代理')), '日志应标明经系统代理: ' + state.logs.join(' | '));
  });

  // -----------------------------------------------------------------
  // I2 手填代理优先于系统代理
  // -----------------------------------------------------------------
  await test('I2 手填 netProxy 优先于系统代理（source=manual）', async () => {
    state.proxyHits = 0;
    state.apiHits = 0;
    const u = makeUpdater({ netProxy: 'http://127.0.0.1:9000' }, proxyUrl);
    const info = u.getProxyInfo();
    assert.strictEqual(info.source, 'manual');
    assert.strictEqual(info.url, 'http://127.0.0.1:9000');
    const r = await u.check({ force: true });
    // 手填的 9000 端口不可用，不得回退直连，也不得改用系统代理
    assert.strictEqual(r.ok, false);
    assert.strictEqual(state.apiHits, 0);
    assert.strictEqual(state.proxyHits, 0);
    assert.ok(/手动填写的代理/.test(r.message), '应提示手动代理: ' + r.message);
  });

  // -----------------------------------------------------------------
  // I3 自动系统代理不可用时回退直连重试
  // -----------------------------------------------------------------
  await test('I3 自动系统代理端口不可用 → 回退直连重试成功并写日志', async () => {
    state.proxyHits = 0;
    state.apiHits = 0;
    const u = makeUpdater({}, `http://127.0.0.1:${deadPort}`);
    const r = await u.check({ force: true });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.latest.tag, 'b13800');
    assert.strictEqual(state.apiHits, 1);
    assert.ok(state.logs.some((l) => l.includes('回退直连重试')), '应记录回退直连: ' + state.logs.join(' | '));
    assert.strictEqual(u.getProxyInfo().source, 'system');
  });

  // -----------------------------------------------------------------
  // I4 无系统代理直连
  // -----------------------------------------------------------------
  await test('I4 未手填且无系统代理 → check 直连', async () => {
    state.apiHits = 0;
    state.proxyHits = 0;
    const u = makeUpdater({}, '');
    const info = u.getProxyInfo();
    assert.strictEqual(info.source, 'none');
    assert.strictEqual(info.url, '');
    const r = await u.check({ force: true });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(state.apiHits, 1);
    assert.strictEqual(state.proxyHits, 0);
  });

  // -----------------------------------------------------------------
  // I5 客户端更新检查同样走系统代理
  // -----------------------------------------------------------------
  await test('I5 checkAppUpdate 未手填代理 → 走系统代理并比较版本', async () => {
    state.proxyHits = 0;
    state.apiHits = 0;
    state.appApiHits = 0;
    const u = makeUpdater({}, proxyUrl);
    const r = await u.checkAppUpdate();
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.latestVersion, '4.6.1');
    assert.strictEqual(r.hasUpdate, true);
    assert.strictEqual(state.proxyHits, 1);
    assert.strictEqual(state.appApiHits, 0);
  });

  // -----------------------------------------------------------------
  // I6 getStatus 暴露 proxy 信息
  // -----------------------------------------------------------------
  await test('I6 getStatus 返回 proxy 摘要供设置页展示', async () => {
    const u = makeUpdater({}, proxyUrl);
    const st = u.getStatus();
    assert.ok(st.proxy && st.proxy.source === 'system' && st.proxy.masked === proxyUrl, JSON.stringify(st.proxy));
  });

  await closeServer(apiServer);
  await closeServer(proxyServer);
  fs.rmSync(temp, { recursive: true, force: true });

  const failed = results.filter((x) => !x.ok);
  console.log(`\n=== v4.6.1 system-proxy unit: ${results.length - failed.length}/${results.length} PASS ===`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});