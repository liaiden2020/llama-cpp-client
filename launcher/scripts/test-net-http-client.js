'use strict';

/**
 * v4.8.0 P3 —— 共享 net 层单测：proxy-resolver + http-client（纯 Node，无 Electron）
 *
 * 覆盖：
 *  R1 代理解析：normalizeProxyUrl / parseWindowsProxyServer / parseProxyDetailed / maskProxyUrl / resolveProxySelection 优先级与表驱动
 *  H1 直连：requestRaw 返回 statusCode/headers/res/req，默认补 Host 与 User-Agent
 *  H2 正向代理：http 目标经绝对 URL + Proxy-Authorization（Basic）转发
 *  H3 重定向：跨 host 剥离 Authorization；mirrorBase 把跳回 huggingface.co 的地址改回镜像 origin
 *  H4 CONNECT 隧道失败：407 → PROXY_TUNNEL_FAILED(statusCode=407)，代理收到 Proxy-Authorization
 *  H5 requestJson/readBodyLimited：gzip 解压、totalTimeoutMs 正文总时限、maxBytes、非 200 回调、allowHttpError、strictJson=false
 *
 * 隔离：仅本机 127.0.0.1 / :: 随机端口 Mock，不访问外网、不触碰用户数据。
 * 运行：node scripts/test-net-http-client.js
 */

const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const {
  normalizeProxyUrl,
  parseWindowsProxyServer,
  parseProxyDetailed,
  parseProxy,
  maskProxyUrl,
  resolveProxySelection,
  resolveProxy,
  isProxyNetFailure
} = require('../src/main/net/proxy-resolver');
const httpClient = require('../src/main/net/http-client');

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

function listen(server, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    if (host) server.listen(0, host, () => resolve(server.address().port));
    else server.listen(0, () => resolve(server.address().port));
  });
}
function closeServer(server) {
  return new Promise((resolve) => {
    try {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    } catch {
      resolve();
    }
  });
}

async function main() {
  console.log('=== v4.8.0 P3 net/http-client + net/proxy-resolver unit ===');

  // -----------------------------------------------------------------
  // R1 代理选择与解析纯函数
  // -----------------------------------------------------------------
  await test('R1 代理规范化 / 解析 / 掩码 / resolveProxySelection 优先级', () => {
    assert.strictEqual(normalizeProxyUrl('127.0.0.1:7892'), 'http://127.0.0.1:7892');
    assert.strictEqual(normalizeProxyUrl('https://proxy.local:8443/'), 'https://proxy.local:8443');
    assert.strictEqual(normalizeProxyUrl('socks5://127.0.0.1:7891'), '');
    assert.strictEqual(parseWindowsProxyServer('http=127.0.0.1:7890;https=127.0.0.1:7892;socks=127.0.0.1:7891'), 'http://127.0.0.1:7892');

    const pd = parseProxyDetailed('user:p%40ss@127.0.0.1:7890');
    assert.strictEqual(pd.ok, true);
    assert.strictEqual(pd.proxy.protocol, 'http:');
    assert.strictEqual(pd.proxy.host, '127.0.0.1');
    assert.strictEqual(pd.proxy.port, 7890);
    assert.strictEqual(pd.proxy.authHeader, `Basic ${Buffer.from('user:p@ss').toString('base64')}`);
    assert.strictEqual(parseProxy('socks5://127.0.0.1:7891'), null);
    assert.strictEqual(parseProxyDetailed('socks5://127.0.0.1:7891').reason, 'protocol');
    assert.strictEqual(parseProxyDetailed('http://').ok, false);
    assert.strictEqual(maskProxyUrl('http://alice:secret@127.0.0.1:7890'), 'http://alice:•••@127.0.0.1:7890');

    // 手动 netProxy 优先于注入的系统代理
    assert.deepStrictEqual(resolveProxySelection({ netProxy: 'http://127.0.0.1:9000' }, { detectSystemProxy: () => 'http://127.0.0.1:7890' }), {
      url: 'http://127.0.0.1:9000',
      source: 'manual'
    });
    // 旧配置只有 hfProxy（无 netProxy 字段）→ 兼容为手动
    assert.deepStrictEqual(resolveProxySelection({ hfProxy: 'http://127.0.0.1:7891' }, { detectSystemProxy: () => 'http://127.0.0.1:7890' }), {
      url: 'http://127.0.0.1:7891',
      source: 'manual'
    });
    // 未手填 → 系统代理
    assert.deepStrictEqual(resolveProxySelection({ netProxy: '' }, { detectSystemProxy: () => 'http://127.0.0.1:7890' }), {
      url: 'http://127.0.0.1:7890',
      source: 'system'
    });
    // 无系统代理 / 探测抛错 → 直连
    assert.deepStrictEqual(resolveProxySelection({}, { detectSystemProxy: () => '' }), { url: '', source: 'none' });
    assert.deepStrictEqual(
      resolveProxySelection(
        {},
        {
          detectSystemProxy: () => {
            throw new Error('boom');
          }
        }
      ),
      { url: '', source: 'none' }
    );
    assert.strictEqual(resolveProxy({ netProxy: 'http://127.0.0.1:9000' }), 'http://127.0.0.1:9000');
    assert.strictEqual(isProxyNetFailure({ code: 'ETIMEDOUT' }), true);
    assert.strictEqual(isProxyNetFailure({ code: 'NOT_FOUND', message: 'HTTP 404' }), false);
    return '规范化/鉴权/优先级均符合预期';
  });

  // -----------------------------------------------------------------
  // Mock 服务器
  // -----------------------------------------------------------------
  const state = { proxyHits: 0, lastAbsUrl: '', lastProxyAuth: '', connectAuth: '', connectTarget: '', connectHits: 0 };

  // 直连目标 A：/echo 回显头；/redir-cross → localhost:B/final；/redir-hf → https://huggingface.co/hf/x；/gzip；/hang
  const serverB = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ server: 'B', path: req.url, auth: req.headers.authorization || '' }));
  });
  const portB = await listen(serverB, '::');

  let portA = 0;
  const serverA = http.createServer((req, res) => {
    if (req.url === '/echo') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ path: req.url, host: req.headers.host, ua: req.headers['user-agent'], auth: req.headers.authorization || '' }));
      return;
    }
    if (req.url === '/redir-cross') {
      res.writeHead(302, { location: `http://localhost:${portB}/final` });
      res.end();
      return;
    }
    if (req.url === '/redir-hf') {
      res.writeHead(302, { location: 'https://huggingface.co/hf/x' });
      res.end();
      return;
    }
    if (req.url === '/gzip') {
      const body = zlib.gzipSync(Buffer.from(JSON.stringify({ ok: true, msg: '压缩内容' }), 'utf8'));
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': body.length });
      res.end(body);
      return;
    }
    if (req.url === '/plain') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('not json');
      return;
    }
    if (req.url === '/status500') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'boom' }));
      return;
    }
    if (req.url === '/big') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(Buffer.alloc(4096, 0x61));
      return;
    }
    if (req.url === '/hang') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"partial":');
      // 故意不结束响应体，等待客户端总时限触发
      return;
    }
    res.writeHead(404);
    res.end('nf');
  });
  portA = await listen(serverA, '127.0.0.1');
  const baseA = `http://127.0.0.1:${portA}`;

  // 正向代理（http 目标）：记录绝对 URL 与 Proxy-Authorization
  const proxy = http.createServer((req, res) => {
    state.proxyHits += 1;
    state.lastAbsUrl = req.url;
    state.lastProxyAuth = req.headers['proxy-authorization'] || '';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ via: 'proxy', absUrl: req.url, host: req.headers.host, auth: req.headers['proxy-authorization'] || '' }));
  });
  // CONNECT 隧道：一律 407（只验证握手与鉴权头，不做真实 TLS）
  proxy.on('connect', (req, socket) => {
    state.connectHits += 1;
    state.connectTarget = req.url;
    state.connectAuth = req.headers['proxy-authorization'] || '';
    socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="mock"\r\n\r\n');
  });
  const proxyPort = await listen(proxy, '127.0.0.1');
  const proxyBase = `http://127.0.0.1:${proxyPort}`;

  try {
    // -----------------------------------------------------------------
    // H1 直连 requestRaw
    // -----------------------------------------------------------------
    await test('H1 直连 requestRaw：返回 statusCode/headers/res/req，自动补 Host 与 User-Agent', async () => {
      const r = await httpClient.requestRaw(`${baseA}/echo`, {
        headers: { Authorization: 'Bearer t0' },
        timeoutMs: 3000,
        userAgent: 'TestAgent/1.0'
      });
      assert.strictEqual(r.statusCode, 200);
      assert.ok(r.req && typeof r.req.destroy === 'function');
      const buf = await httpClient.readBodyLimited(r.res, 1024 * 64);
      const j = JSON.parse(buf.toString('utf8'));
      assert.strictEqual(j.path, '/echo');
      assert.strictEqual(j.host, `127.0.0.1:${portA}`);
      assert.strictEqual(j.ua, 'TestAgent/1.0');
      assert.strictEqual(j.auth, 'Bearer t0');
      return `status=${r.statusCode}`;
    });

    // -----------------------------------------------------------------
    // H2 正向代理
    // -----------------------------------------------------------------
    await test('H2 正向代理：http 目标经绝对 URL 转发，带 Proxy-Authorization（Basic）', async () => {
      state.proxyHits = 0;
      const r = await httpClient.requestJson({
        url: `${baseA}/echo?x=1`,
        proxyUrl: `http://alice:secret@127.0.0.1:${proxyPort}`,
        timeoutMs: 3000,
        invalidProxy: 'error'
      });
      assert.strictEqual(r.statusCode, 200);
      assert.strictEqual(state.proxyHits, 1);
      assert.strictEqual(state.lastAbsUrl, `${baseA}/echo?x=1`);
      assert.strictEqual(state.lastProxyAuth, `Basic ${Buffer.from('alice:secret').toString('base64')}`);
      assert.strictEqual(r.json.via, 'proxy');
      assert.strictEqual(r.json.host, `127.0.0.1:${portA}`);
      return `absUrl=${state.lastAbsUrl}`;
    });

    // -----------------------------------------------------------------
    // H3 重定向：跨 host 剥离 Authorization；mirrorBase 改写
    // -----------------------------------------------------------------
    await test('H3 重定向：跨 host 剥离 Authorization；mirrorBase 把 huggingface.co 改回镜像 origin', async () => {
      const cross = await httpClient.requestJson({
        url: `${baseA}/redir-cross`,
        timeoutMs: 3000,
        headers: { Authorization: 'Bearer secret', Accept: 'application/json' }
      });
      assert.strictEqual(cross.statusCode, 200);
      assert.strictEqual(cross.json.server, 'B');
      assert.strictEqual(cross.json.path, '/final');
      assert.strictEqual(cross.json.auth, '', '跨 host 重定向后不得携带 Authorization');

      const same = await httpClient.requestJson({ url: `${baseA}/echo`, timeoutMs: 3000, headers: { Authorization: 'Bearer keep' } });
      assert.strictEqual(same.json.auth, 'Bearer keep', '非重定向请求应保留 Authorization');

      const mirrored = await httpClient.requestJson({
        url: `${baseA}/redir-hf`,
        timeoutMs: 3000,
        mirrorBase: `http://127.0.0.1:${portB}`,
        headers: { Accept: 'application/json' }
      });
      assert.strictEqual(mirrored.statusCode, 200);
      assert.strictEqual(mirrored.json.server, 'B');
      assert.strictEqual(mirrored.json.path, '/hf/x');
      return '跨域剥离 + mirror 改写 OK';
    });

    // -----------------------------------------------------------------
    // H4 CONNECT 失败
    // -----------------------------------------------------------------
    await test('H4 CONNECT 隧道失败：407 → PROXY_TUNNEL_FAILED，代理收到 Proxy-Authorization 与目标 host:port', async () => {
      state.connectHits = 0;
      let err = null;
      try {
        await httpClient.requestRaw('https://example.invalid/secret', {
          proxyUrl: `http://bob:pw@127.0.0.1:${proxyPort}`,
          timeoutMs: 3000,
          invalidProxy: 'error'
        });
      } catch (e) {
        err = e;
      }
      assert.ok(err, '应抛出隧道错误');
      assert.strictEqual(err.code, 'PROXY_TUNNEL_FAILED');
      assert.strictEqual(err.statusCode, 407);
      assert.strictEqual(state.connectHits, 1);
      assert.strictEqual(state.connectTarget, 'example.invalid:443');
      assert.strictEqual(state.connectAuth, `Basic ${Buffer.from('bob:pw').toString('base64')}`);

      // 非法代理：error 模式抛 PROXY_INVALID，direct 模式按直连处理（真实请求会失败但非 PROXY_INVALID）
      let inv = null;
      try {
        await httpClient.requestRaw(`${baseA}/echo`, { proxyUrl: 'socks5://127.0.0.1:1080', invalidProxy: 'error', timeoutMs: 500 });
      } catch (e) {
        inv = e;
      }
      assert.ok(inv && inv.code === 'PROXY_INVALID' && inv.reason === 'protocol');
      const directFallback = await httpClient.requestJson({ url: `${baseA}/echo`, proxyUrl: 'socks5://127.0.0.1:1080', invalidProxy: 'direct', timeoutMs: 3000 });
      assert.strictEqual(directFallback.statusCode, 200);
      return '407 → PROXY_TUNNEL_FAILED；非法代理两模式 OK';
    });

    // -----------------------------------------------------------------
    // H5 requestJson / readBodyLimited
    // -----------------------------------------------------------------
    await test('H5 requestJson：gzip 解压 / 非 200 状态回调 / allowHttpError / strictJson=false / maxBytes / totalTimeoutMs', async () => {
      const gz = await httpClient.requestJson({ url: `${baseA}/gzip`, timeoutMs: 3000 });
      assert.deepStrictEqual(gz.json, { ok: true, msg: '压缩内容' });

      let statusErr = null;
      try {
        await httpClient.requestJson({
          url: `${baseA}/status500`,
          timeoutMs: 3000,
          what: '测试动作',
          statusError: (status, text, what) => Object.assign(new Error(`${what}失败（HTTP ${status}）：${text}`), { code: 'UPSTREAM', status })
        });
      } catch (e) {
        statusErr = e;
      }
      assert.ok(statusErr && statusErr.code === 'UPSTREAM' && statusErr.status === 500 && statusErr.message.includes('测试动作失败（HTTP 500）'));

      const raw = await httpClient.requestJson({ url: `${baseA}/status500`, timeoutMs: 3000, allowHttpError: true, strictJson: false });
      assert.strictEqual(raw.statusCode, 500);
      assert.strictEqual(raw.hasJson, true);
      assert.deepStrictEqual(raw.json, { message: 'boom' });

      const nonJson = await httpClient.requestJson({ url: `${baseA}/plain`, timeoutMs: 3000, allowHttpError: true, strictJson: false });
      assert.strictEqual(nonJson.statusCode, 200);
      assert.strictEqual(nonJson.hasJson, false);
      assert.strictEqual(nonJson.json, null);

      let badJson = null;
      try {
        await httpClient.requestJson({ url: `${baseA}/plain`, timeoutMs: 3000 });
      } catch (e) {
        badJson = e;
      }
      assert.ok(badJson && badJson.code === 'BAD_JSON');

      const limited = await httpClient.requestRaw(`${baseA}/big`, { timeoutMs: 3000 });
      const part = await httpClient.readBodyLimited(limited.res, 1000);
      assert.strictEqual(part.length, 1000, 'readBodyLimited 应截断到上限');

      const small = await httpClient.requestJson({ url: `${baseA}/big`, timeoutMs: 3000, maxBytes: 512, allowHttpError: true, strictJson: false });
      assert.strictEqual(small.buf.length, 512);

      const t0 = Date.now();
      let timeoutErr = null;
      try {
        await httpClient.requestJson({ url: `${baseA}/hang`, timeoutMs: 3000, totalTimeoutMs: 200, allowHttpError: true, strictJson: false });
      } catch (e) {
        timeoutErr = e;
      }
      const elapsed = Date.now() - t0;
      assert.ok(timeoutErr && timeoutErr.code === 'ETIMEDOUT' && timeoutErr.stage === 'body', `应触发正文总时限: ${timeoutErr && timeoutErr.message}`);
      assert.ok(elapsed < 1500, `总时限应快速触发，实际 ${elapsed}ms`);
      return `gzip/状态/上限/总时限(${elapsed}ms) 均符合预期`;
    });
  } finally {
    await closeServer(serverA);
    await closeServer(serverB);
    await closeServer(proxy);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n=== v4.8.0 P3 net/http-client unit: ${results.length - failed.length}/${results.length} PASS ===`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
