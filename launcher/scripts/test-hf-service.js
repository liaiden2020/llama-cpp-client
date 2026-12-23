'use strict';

/**
 * hf-service 离线确定性测试（使用本地模拟 HTTP 仓库 + CDN 重定向 + 429 限流模拟）
 *   node scripts/test-hf-service.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const {
  createHfService,
  parseModelIntent,
  extractQuantTag,
  classifyGgufFile,
  assessFit
} = require('../src/main/hf-service');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeGgufBuffer(arch, name = 'TestModel', padBytes = 512 * 1024) {
  const str = (s) => {
    const b = Buffer.from(s);
    const l = Buffer.alloc(8);
    l.writeBigUInt64LE(BigInt(b.length));
    return Buffer.concat([l, b]);
  };
  const key1 = str('general.architecture');
  const t1 = Buffer.from([8, 0, 0, 0]);
  const val1 = str(arch);
  const key2 = str('general.name');
  const t2 = Buffer.from([8, 0, 0, 0]);
  const val2 = str(name);
  const header = Buffer.alloc(24);
  header.write('GGUF', 0, 'ascii');
  header.writeUInt32LE(3, 4);
  header.writeBigUInt64LE(10n, 8);
  header.writeBigUInt64LE(2n, 16);
  return Buffer.concat([header, key1, t1, val1, key2, t2, val2, Buffer.alloc(padBytes, 7)]);
}

async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

function stopServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    if (server.closeAllConnections) server.closeAllConnections();
  });
}

function json(res, code, obj, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(obj));
}

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok - ${name}`);
  } catch (err) {
    console.error(`  FAIL - ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

(async () => {
  // 纯函数测试
  await test('量化标签提取与文件角色分类', () => {
    assert.equal(extractQuantTag('Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf'), 'UD-IQ4_XS');
    assert.equal(extractQuantTag('Q4_K_M/model-00001-of-00003.gguf'), 'Q4_K_M');
    assert.equal(extractQuantTag('model-bf16.gguf'), 'BF16');
    assert.equal(classifyGgufFile('a/b', 'mmproj-F16.gguf'), 'mmproj');
    assert.equal(classifyGgufFile('a/b', 'Model-PLE-Q4.gguf'), 'ple');
    assert.equal(classifyGgufFile('a/b', 'Model-MTP-Q4_K_M.gguf'), 'draft');
    assert.equal(classifyGgufFile('a/b', 'Qwen3-8B-Q4_K_M.gguf'), 'main');
    assert.equal(assessFit(5 * 1073741824, { vramTotalMiB: 16258, ramTotalBytes: 32 * 1073741824 }).level, 'easy');
  });

  await test('parseModelIntent：中文自然语言解析家族、规模、排序与领域', () => {
    const a = parseModelIntent('帮我找一个 Qwen 8B 的最新开源模型');
    assert.equal(a.family, 'qwen');
    assert.equal(a.sizeB, 8);
    assert.equal(a.sort, 'lastModified');
    assert.ok(a.query.includes('Qwen') && a.query.includes('8B'));

    const b = parseModelIntent('16G 显存能跑什么 DeepSeek 代码模型');
    assert.equal(b.family, 'deepseek');
    assert.ok(b.query.toLowerCase().includes('deepseek'));

    const c = parseModelIntent('推荐一些小模型');
    assert.equal(c.smallPreferred, true);
  });

  // 模拟官方源（线路 B）与镜像源（线路 A）
  function makeExactGguf(arch, name, totalBytes) {
    const buf = makeGgufBuffer(arch, name, Math.max(0, totalBytes - 1024));
    const out = Buffer.alloc(totalBytes);
    buf.copy(out, 0, 0, Math.min(buf.length, totalBytes));
    return out;
  }
  const goodGguf = makeExactGguf('qwen3', 'MockQwen3', 300 * 1024);
  const pleGguf = makeExactGguf('strata-ple', 'MockPLE', 90000);
  const shardSizes = [220 * 1024, 260 * 1024, 280 * 1024];
  const shardBufs = shardSizes.map((sz, idx) => makeExactGguf('qwen3', `Shard${idx + 1}`, sz));

  const stats = { aTreeCount: 0, aApi429Mode: false, bSearchCount: 0, resolveHits: [], rangeRequests: [], midDropOnce: true };

  // 线路 A：镜像仓库（API 可模拟 429；下载走重定向到 cdn 路径）
  const srvA = await startServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname.startsWith('/api/') && stats.aApi429Mode) {
      json(res, 429, { error: 'rate limited by test' }, { 'Retry-After': '2' });
      return;
    }
    if (u.pathname === '/api/models') {
      const q = u.searchParams.get('search') || '';
      const items = [
        { id: 'Qwen/MockQwen3-8B-GGUF', author: 'Qwen', tags: ['gguf', 'qwen3'], downloads: 2500000, likes: 1800, lastModified: new Date(Date.now() - 5 * 86400000).toISOString(), createdAt: '2026-01-01T00:00:00Z' },
        { id: 'other/SomeModel-GGUF', author: 'other', tags: ['gguf'], downloads: 12000, likes: 30, lastModified: new Date(Date.now() - 200 * 86400000).toISOString() }
      ].filter((m) => !q || m.id.toLowerCase().includes(q.split(' ')[0].toLowerCase()));
      json(res, 200, items);
      return;
    }
    if (u.pathname === '/api/models/Qwen/MockQwen3-8B-GGUF') {
      json(res, 200, { id: 'Qwen/MockQwen3-8B-GGUF', author: 'Qwen', tags: ['gguf', 'qwen3'], downloads: 2500000, likes: 1800, lastModified: new Date(Date.now() - 5 * 86400000).toISOString() });
      return;
    }
    if (u.pathname === '/api/models/Qwen/MockQwen3-8B-GGUF/tree/main') {
      stats.aTreeCount += 1;
      json(res, 200, [
        // 故意把 size 写小、lfs.size 写真实大小，验证 lfs.size 优先
        { type: 'file', path: 'Qwen3-8B-Q4_K_M-00001-of-00003.gguf', size: 100, lfs: { size: shardSizes[0] } },
        { type: 'file', path: 'Qwen3-8B-Q4_K_M-00002-of-00003.gguf', size: 100, lfs: { size: shardSizes[1] } },
        { type: 'file', path: 'Qwen3-8B-Q4_K_M-00003-of-00003.gguf', size: 100, lfs: { size: shardSizes[2] } },
        { type: 'file', path: 'Qwen3-8B-IQ2_XXS.gguf', size: 150000, lfs: { size: 150000 } },
        { type: 'file', path: 'mmproj-F16.gguf', size: 50000, lfs: { size: 50000 } },
        { type: 'file', path: 'Qwen3-8B-MTP-Q4_K_M.gguf', size: 60000, lfs: { size: 60000 } },
        { type: 'file', path: 'Qwen3-PLE-Q4.gguf', size: 90000, lfs: { size: 90000 } },
        { type: 'file', path: 'README.md', size: 2000 }
      ]);
      return;
    }
    if (u.pathname.includes('/resolve/main/')) {
      // 302 重定向到同 host 的 /cdn/ 路径（真实 HF 为 /{repo}/resolve/main/{file}）
      const rel = decodeURIComponent(u.pathname.slice(u.pathname.indexOf('/resolve/main/') + '/resolve/main/'.length));
      res.writeHead(302, { Location: `/cdn/${encodeURIComponent(rel)}` });
      res.end();
      return;
    }
    if (u.pathname.startsWith('/cdn/')) {
      const rel = decodeURIComponent(u.pathname.slice('/cdn/'.length));
      stats.resolveHits.push(rel);
      let buf = goodGguf;
      if (rel.includes('PLE')) buf = pleGguf;
      const sm = rel.match(/-(\d{5})-of-00003\.gguf$/);
      if (sm) buf = shardBufs[Number(sm[1]) - 1];

      const range = req.headers.range;
      stats.rangeRequests.push({ file: rel, range: range || '', at: Date.now() });
      if (range) {
        const m = /bytes=(\d+)-(\d*)/.exec(range);
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), buf.length - 1) : buf.length - 1;
        if (start >= buf.length) {
          res.writeHead(416, { 'Content-Range': `bytes */${buf.length}` });
          res.end();
          return;
        }
        const slice = buf.subarray(start, end + 1);
        res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${buf.length}`, 'Content-Length': slice.length });
        // 模拟中途断流一次（只在续传请求 start=30720 时触发：只发前 16KB 后立刻掐断，绝不发剩余数据）
        if (rel.includes('IQ2_XXS') && start === 30720 && stats.midDropOnce) {
          stats.midDropOnce = false;
          res.write(slice.subarray(0, 16384), () => {
            setImmediate(() => res.destroy());
          });
          return;
        }
        res.end(slice);
        return;
      }
      res.writeHead(200, { 'Content-Length': buf.length });
      res.end(buf);
      return;
    }
    json(res, 404, { error: 'not found' });
  });

  // 线路 B：模拟官方仓库（A 限流 429 时可回退）
  const srvB = await startServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname === '/api/models') {
      stats.bSearchCount += 1;
      json(res, 200, [{ id: 'Fallback/OfficialModel-GGUF', author: 'Fallback', tags: ['gguf'], downloads: 900000, likes: 900, lastModified: new Date().toISOString() }]);
      return;
    }
    json(res, 200, []);
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hf-svc-test-'));
  try {
    let settings = { hfRoute: 'auto', hfCustomMirror: '', hfProxy: '', hfToken: '' };
    const progressEvents = [];
    const downloadedCallbacks = [];
    const logs = [];
    const svc = createHfService({
      mirrorBase: srvA.base,
      officialBase: srvB.base,
      getSettings: () => settings,
      getModelsDir: () => dir,
      getHardware: () => ({ gpuName: 'Mock Arc 16GB', vramTotalMiB: 16258, vramFreeMiB: 15000, ramTotalBytes: 32 * 1073741824 }),
      isArchSupported: (arch) => ['qwen3', 'llama', 'qwen2'].includes(arch),
      log: (m, l) => logs.push({ m, l }),
      onProgress: (t) => progressEvents.push(t),
      onFileDownloaded: (p) => downloadedCallbacks.push(p)
    });

    await test('线路测试 testNetwork：同时探测镜像与官方并给出延迟', async () => {
      const r = await svc.testNetwork();
      assert.equal(r.ok, true);
      assert.equal(r.routes.length, 2);
      assert.equal(r.routes[0].ok, true);
      assert.equal(r.routes[1].ok, true);
    });

    await test('检索 searchModels：按 gguf 过滤并返回格式化热度信息', async () => {
      const r = await svc.searchModels({ query: 'Qwen', sort: 'downloads' });
      assert.ok(r.items.length >= 1);
      assert.equal(r.items[0].id, 'Qwen/MockQwen3-8B-GGUF');
      assert.equal(r.items[0].downloads, 2500000);
    });

    await test('仓库文件分组 getRepoDetail：聚合分片 lfs.size、区分主模型/视觉/MTP/PLE、推荐量化与显存适配', async () => {
      const r = await svc.getRepoDetail('Qwen/MockQwen3-8B-GGUF');
      const mainQ4 = r.groups.find((g) => g.role === 'main' && g.quant === 'Q4_K_M');
      assert.ok(mainQ4, '应有 Q4_K_M 主模型组');
      assert.equal(mainQ4.shardCount, 3);
      assert.equal(mainQ4.totalBytes, shardSizes[0] + shardSizes[1] + shardSizes[2], '应取 lfs.size 累加分片大小');
      assert.equal(mainQ4.fit.level, 'easy');
      assert.equal(mainQ4.isRecommended, true, '小体积 Q4_K_M 应被推荐');
      assert.ok(r.groups.some((g) => g.role === 'mmproj'));
      assert.ok(r.groups.some((g) => g.role === 'draft'));
      assert.ok(r.groups.some((g) => g.role === 'ple'));
    });

    await test('限流回退：镜像 API 返回 429 时，auto 模式自动切换官方线路完成搜索', async () => {
      settings = { ...settings, hfRoute: 'auto' };
      // 新建一个独立 service 避免 preferredBase 缓存干扰
      const svc2 = createHfService({
        mirrorBase: srvA.base,
        officialBase: srvB.base,
        getSettings: () => settings,
        getModelsDir: () => dir
      });
      stats.aApi429Mode = true;
      const r = await svc2.searchModels({ query: 'Official', sort: 'downloads' });
      stats.aApi429Mode = false;
      assert.equal(r.items[0].id, 'Fallback/OfficialModel-GGUF');
      assert.ok(stats.bSearchCount >= 1);
    });

    await test('下载前预检 preflightRemoteFile：支持架构放行、strata-ple 拦截', async () => {
      const okPf = await svc.preflightRemoteFile({ repoId: 'Qwen/MockQwen3-8B-GGUF', filePath: 'Qwen3-8B-Q4_K_M-00001-of-00003.gguf' });
      assert.equal(okPf.checked, true);
      assert.equal(okPf.isGguf, true);
      assert.equal(okPf.architecture, 'qwen3');
      assert.equal(okPf.supported, true);

      const badPf = await svc.preflightRemoteFile({ repoId: 'Qwen/MockQwen3-8B-GGUF', filePath: 'Qwen3-PLE-Q4.gguf' });
      assert.equal(badPf.checked, true);
      assert.equal(badPf.supported, false);
      assert.equal(badPf.architecture, 'strata-ple');
    });

    await test('多分片顺序下载：全部完成后原子改名为 .gguf 并触发回调', async () => {
      const mainQ4Path = 'Qwen3-8B-Q4_K_M-00001-of-00003.gguf';
      const files = [1, 2, 3].map((i) => ({
        path: `Qwen3-8B-Q4_K_M-0000${i}-of-00003.gguf`,
        size: shardSizes[i - 1]
      }));
      void mainQ4Path;
      const s = svc.startDownload({ repoId: 'Qwen/MockQwen3-8B-GGUF', files });
      assert.equal(s.ok, true);
      const taskId = s.task.taskId;
      const end = Date.now() + 15000;
      let final = null;
      while (Date.now() < end) {
        final = svc.getActiveDownloads().find((t) => t.taskId === taskId);
        if (final && final.status !== 'running') break;
        await sleep(150);
      }
      assert.ok(final, '应能查到任务状态');
      assert.equal(final.status, 'done', `任务应成功完成，实际 ${final.status}: ${final.error} (${final.message})`);
      for (let i = 1; i <= 3; i++) {
        const p = path.join(dir, `Qwen3-8B-Q4_K_M-0000${i}-of-00003.gguf`);
        assert.ok(fs.existsSync(p), `分片 ${i} 应已就位`);
        assert.equal(fs.statSync(p).size, shardSizes[i - 1]);
        assert.ok(!fs.existsSync(`${p}.part`), '完成后不应残留 .part');
      }
      assert.ok(downloadedCallbacks.length === 3);
      assert.ok(progressEvents.some((e) => e.speedBps >= 0 && e.status === 'running'), '下载过程应推送 running 进度事件');
    });

    await test('下载前预检自动拦截不可加载的 PLE 文件，避免浪费 90KB 下载', async () => {
      const beforeHits = stats.resolveHits.length;
      const s = svc.startDownload({ repoId: 'Qwen/MockQwen3-8B-GGUF', files: [{ path: 'Qwen3-PLE-Q4.gguf', size: 90000 }] });
      const end = Date.now() + 10000;
      let final = null;
      while (Date.now() < end) {
        final = svc.getActiveDownloads().find((t) => t.taskId === s.task.taskId);
        if (final && final.status !== 'running') break;
        await sleep(100);
      }
      assert.equal(final.status, 'error');
      assert.ok(/预检/.test(final.error) && /strata-ple/.test(final.error), `应给出架构预检拦截原因，实际：${final.error}`);
      // resolveHits 只会增加预检的 1 次 Range 请求（重定向到 /cdn），不会真正下载整个文件流
      assert.ok(!fs.existsSync(path.join(dir, 'Qwen3-PLE-Q4.gguf')), '被拦截文件不应出现在模型库');
      void beforeHits;
    });

    await test('断点续传 + 中途断流自动重试：从 .part 已有字节继续下载并补齐文件', async () => {
      // 预先放一个截断的 .part（前 30KB 正确字节）
      const fname = 'Qwen3-8B-IQ2_XXS.gguf';
      const partPath = path.join(dir, `${fname}.part`);
      fs.writeFileSync(partPath, goodGguf.subarray(0, 30 * 1024));
      stats.midDropOnce = true; // 第一次从 30KB 续传时再断流一次，强制第 2 次重试继续续传

      const s = svc.startDownload({
        repoId: 'Qwen/MockQwen3-8B-GGUF',
        files: [{ path: fname, size: goodGguf.length }],
        preflight: true
      });
      const end = Date.now() + 20000;
      let final = null;
      while (Date.now() < end) {
        final = svc.getActiveDownloads().find((t) => t.taskId === s.task.taskId);
        if (final && final.status !== 'running') break;
        await sleep(120);
      }
      assert.equal(final.status, 'done', `断点续传重试后应成功，实际：${final.status} ${final.error}`);
      const out = fs.readFileSync(path.join(dir, fname));
      assert.ok(out.equals(goodGguf), '续传拼接后的字节必须与原始文件完全一致');
      // 验证发送过 bytes=30720- 的 Range 续传请求
      assert.ok(stats.rangeRequests.some((r) => r.file === fname && r.range === 'bytes=30720-'), `应包含从 30720 续传的 Range 请求，实际：${JSON.stringify(stats.rangeRequests.filter((r) => r.file === fname).map((r) => r.range))}`);
      // 校验含断流请求（第一次 range=bytes=30720- 被中途掐断，第二次重试又从更大的偏移续传）
      const rangesForFile = stats.rangeRequests.filter((r) => r.file === fname).map((r) => r.range);
      assert.ok(rangesForFile.length >= 3, `预检 + 至少 2 次正式请求，实际 ${JSON.stringify(rangesForFile)}`);
    });

    await test('取消下载保留 .part 断点，状态为 cancelled', async () => {
      // 构造一个慢速流服务专测取消：直接调用 streamSingleFile 的外部接口 —— 使用新的慢速 server
      const bigChunk = Buffer.alloc(256 * 1024, 1);
      bigChunk.write('GGUF');
      const slowSrv = await startServer((req, res) => {
        if (req.url.startsWith('/api/')) {
          json(res, 200, []);
          return;
        }
        const total = 20 * 1024 * 1024;
        res.writeHead(200, { 'Content-Length': total });
        let sent = 0;
        const timer = setInterval(() => {
          if (sent >= total || res.destroyed) {
            clearInterval(timer);
            if (!res.destroyed) res.end();
            return;
          }
          // GGUF 头只在最前面写一次即可，这里为测取消速度无需完整合法权重，反正会取消
          res.write(bigChunk);
          sent += bigChunk.length;
        }, 80);
        res.on('close', () => clearInterval(timer));
      });
      try {
        const svcSlow = createHfService({
          mirrorBase: slowSrv.base,
          getSettings: () => ({ hfRoute: 'mirror', hfCustomMirror: slowSrv.base }),
          getModelsDir: () => dir
        });
        const s = svcSlow.startDownload({
          repoId: 'Slow/Big-GGUF',
          files: [{ path: 'slow-big.gguf', size: 20 * 1024 * 1024 }],
          preflight: false
        });
        await sleep(450); // 让它下一部分
        const cr = svcSlow.cancelDownload(s.task.taskId);
        assert.equal(cr.ok, true);
        await sleep(300);
        const t = svcSlow.getActiveDownloads().find((x) => x.taskId === s.task.taskId);
        assert.equal(t.status, 'cancelled');
        assert.ok(fs.existsSync(path.join(dir, 'slow-big.gguf.part')), '取消后应保留 .part 断点文件');
        assert.ok(!fs.existsSync(path.join(dir, 'slow-big.gguf')), '取消后不应生成未校验的成品文件');
      } finally {
        await stopServer(slowSrv.server);
      }
    });

    await test('非 GGUF 响应（如 HTML 拦截页）不会进入模型库', async () => {
      const htmlBody = '<html>login required</html>' + 'x'.repeat(2048);
      const htmlSrv = await startServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(htmlBody);
      });
      try {
        const svcH = createHfService({
          mirrorBase: htmlSrv.base,
          getSettings: () => ({ hfRoute: 'mirror' }),
          getModelsDir: () => dir
        });
        const s = svcH.startDownload({
          repoId: 'Bad/Html',
          files: [{ path: 'bad-html.gguf', size: Buffer.byteLength(htmlBody) }],
          preflight: false
        });
        const end = Date.now() + 10000;
        let t = null;
        while (Date.now() < end) {
          t = svcH.getActiveDownloads().find((x) => x.taskId === s.task.taskId);
          if (t && t.status !== 'running') break;
          await sleep(100);
        }
        assert.equal(t.status, 'error');
        assert.ok(/不是 GGUF/.test(t.error), `应明确提示非 GGUF 文件头，实际：${t.error}`);
        assert.ok(!fs.existsSync(path.join(dir, 'bad-html.gguf')));
      } finally {
        await stopServer(htmlSrv.server);
      }
    });

    await test('智能推荐 recommendModels：按意图打分排序并返回可展示理由', async () => {
      const r = await svc.recommendModels({ intent: '帮我推荐 Qwen 模型，最新的' , limit: 3 });
      assert.ok(r.items.length >= 1);
      assert.equal(r.parsedQuery.includes('Qwen'), true);
      assert.ok(r.items[0].reasons.length >= 1);
      assert.ok(r.items[0].topPick, '应为推荐条目附带合适量化的大小预估');
    });
  } finally {
    await stopServer(srvA.server);
    await stopServer(srvB.server);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log(`\n${passed} passed${process.exitCode ? ' (with failures)' : ''}`);
})();
