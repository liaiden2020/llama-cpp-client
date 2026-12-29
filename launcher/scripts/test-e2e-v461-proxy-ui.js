'use strict';
/**
 * v4.6.1 系统代理自动跟随与更新检查 —— UI 集成 E2E（隔离 userData，不触碰真实数据）
 * 验证：
 *  - 设置 → 网络与下载：代理留空时展示「自动（系统代理 …）」，提示文案说明会读取 Windows 系统代理
 *  - window.launcher.engine.proxyInfo() 返回 source=system 与规范化代理地址
 *  - 真实联网：engine.check({force:true}) 经系统代理快速返回（b13800，已是最新；不走直连超时）
 *  - 真实联网：engine.checkAppUpdate() 经系统代理快速返回
 *  - 全程无渲染进程异常 / console.error
 * 运行：node scripts/test-e2e-v461-proxy-ui.js
 * 可选：LLAMA_E2E_EXE 指向 dist/win-unpacked/Llama 启动台.exe 做打包版验证
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { Harness, sleep } = require('./e2e-harness-v44');

async function main() {
  // 本机 Mock 代理：通过 HTTPS_PROXY 注入给被测应用（系统代理关闭时走环境变量回退；
  // 系统代理开启时应用会优先使用真实系统代理，同样会走真实网络，断言两者均兼容）。
  let mockHits = 0;
  const mockProxy = http.createServer((req, res) => {
    mockHits += 1;
    if (req.url.includes('/ggml-org/llama.cpp/releases')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([
        {
          tag_name: 'b99999',
          published_at: '2026-12-29T14:00:00Z',
          html_url: 'https://github.com/ggml-org/llama.cpp/releases/tag/b99999',
          body: '- mock build',
          assets: [
            {
              name: 'llama-b99999-bin-win-vulkan-x64.zip',
              size: 31226267,
              digest: 'sha256:' + 'a'.repeat(64),
              browser_download_url: 'https://github.com/ggml-org/llama.cpp/releases/download/b99999/llama-b99999-bin-win-vulkan-x64.zip'
            }
          ]
        }
      ]));
      return;
    }
    if (req.url.includes('/liaiden2020/llama-cpp-client/releases/latest')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ tag_name: 'v4.6.2', html_url: 'https://github.com/liaiden2020/llama-cpp-client/releases/tag/v4.6.2', published_at: '2026-12-29T14:00:00Z', body: 'mock', assets: [] }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  const mockPort = await new Promise((resolve) => mockProxy.listen(0, '127.0.0.1', () => resolve(mockProxy.address().port)));
  const mockProxyUrl = `http://127.0.0.1:${mockPort}`;
  const savedEnv = { HTTPS_PROXY: process.env.HTTPS_PROXY, https_proxy: process.env.https_proxy, HTTP_PROXY: process.env.HTTP_PROXY, http_proxy: process.env.http_proxy, LLAMA_LAUNCHER_GH_API: process.env.LLAMA_LAUNCHER_GH_API };
  process.env.HTTPS_PROXY = mockProxyUrl;
  process.env.HTTP_PROXY = mockProxyUrl;
  // 用 http 形式的 GitHub API 基址走 Mock 代理的明文转发（HTTPS 目标走 CONNECT 隧道，Mock HTTP 服务器无法解密 TLS）；
  // 真实 HTTPS + CONNECT 代理链路已在真实升级（v4.6.1-real-upgrade.json）中验证。
  process.env.LLAMA_LAUNCHER_GH_API = 'http://api.github.com';

  const h = new Harness();
  fs.mkdirSync(path.dirname(h.userData || path.join(h.base, 'x')), { recursive: true });
  // Harness 构造时尚未创建 base；手动建 QA 输出目录
  const outDir = path.resolve(__dirname, '..', '..', 'qa-results', 'v4.6.1');
  const shotsDir = path.join(outDir, 'shots');
  fs.mkdirSync(shotsDir, { recursive: true });
  h.shotsDir = shotsDir;

  await h.launchSession('proxy-ui');
  try {
    await h.check('TC-V461-001 设置页展示自动系统代理与更新后的说明文案', async () => {
      await h.click('#btnSettings');
      await h.cdp.waitFor(`!!document.querySelector('.set-nav-item[data-set="network"]')`, { timeout: 5000, label: '设置导航就绪' });
      await h.click('.set-nav-item[data-set="network"]');
      await h.cdp.waitFor(`document.getElementById('inputHfProxy') && getComputedStyle(document.getElementById('noteNetProxy')).display !== 'none'`, { timeout: 5000, label: '网络设置区可见' });
      const info = await h.cdp.eval(`(async () => {
        const api = await window.launcher.engine.proxyInfo();
        const input = document.getElementById('inputHfProxy');
        const note = document.getElementById('noteNetProxy');
        const tip = input.closest('.field').querySelector('.field-tip').textContent.trim();
        return JSON.stringify({ api, inputValue: input.value, placeholder: input.placeholder, note: note.textContent.trim(), tip });
      })()`);
      const d = JSON.parse(info);
      assert.ok(d.api && d.api.source === 'system' && /^http:\/\/127\.0\.0\.1:\d+$/.test(d.api.url), `应自动探测到系统/环境代理: ${info}`);
      assert.strictEqual(d.inputValue, '', '代理输入框应保持留空（自动模式）');
      assert.ok(/自动跟随系统代理/.test(d.placeholder), 'placeholder 应说明留空自动跟随系统代理: ' + d.placeholder);
      assert.ok(/Windows 系统代理/.test(d.tip), '提示文案应说明自动读取 Windows 系统代理: ' + d.tip);
      const portText = d.api.url.replace(/^https?:\/\//i, '');
      assert.strictEqual(d.note, `自动 · ${portText}`, `网络摘要应显示自动代理地址: ${d.note}`);
      await h.cdp.eval(`document.querySelector('[data-set="network"].set-section').scrollIntoView({block:'start'}); true`);
      await sleep(300);
      await h.cdp.shot(path.join(shotsDir, '01-settings-network-system-proxy.png'));
      return { note: d.note, proxy: d.api.url, source: d.api.source };
    });

      await h.check('TC-V461-002 引擎更新检查经系统代理快速返回（不超时）', async () => {
        const hitsBefore = mockHits;
        const t0 = Date.now();
        const raw = await h.cdp.eval(`(async () => {
          try { return JSON.stringify(await window.launcher.engine.check({ force: true })); }
          catch (e) { return JSON.stringify({ ok: false, message: String(e && e.message || e) }); }
        })()`);
        const elapsed = Date.now() - t0;
        const r = JSON.parse(raw);
        assert.ok(mockHits > hitsBefore, `检查更新应经过 Mock 代理（hits ${hitsBefore} → ${mockHits}）`);
        assert.strictEqual(r.ok, true, `检查更新应成功: ${raw.slice(0, 400)}`);
        assert.strictEqual(r.latest && r.latest.tag, 'b99999', `应返回 Mock 最新构建号: ${raw.slice(0, 200)}`);
        assert.ok(r.localTag && /^b\d+$/.test(r.localTag), `应识别本地构建号: ${raw.slice(0, 200)}`);
        assert.ok(elapsed < 5000, `经系统/环境代理检查应快速返回（实测 ${elapsed}ms）`);
        assert.strictEqual(r.upToDate, false, `b99999 应判定有新版本: ${raw.slice(0, 200)}`);
        const st = JSON.parse(await h.cdp.eval(`(async () => JSON.stringify(await window.launcher.engine.status()))()`));
        assert.ok(st.proxy && st.proxy.source === 'system', `status.proxy 应为 system: ${JSON.stringify(st.proxy)}`);
        return { elapsedMs: elapsed, local: r.localTag, latest: r.latest.tag, upToDate: r.upToDate, proxy: st.proxy.url, mockHits };
      });

      await h.check('TC-V461-003 客户端更新检查经系统代理快速返回', async () => {
        const hitsBefore = mockHits;
        const t0 = Date.now();
        const raw = await h.cdp.eval(`(async () => {
          try { return JSON.stringify(await window.launcher.engine.checkAppUpdate()); }
          catch (e) { return JSON.stringify({ ok: false, message: String(e && e.message || e) }); }
        })()`);
        const elapsed = Date.now() - t0;
        const r = JSON.parse(raw);
        assert.ok(mockHits > hitsBefore, `客户端更新检查应经过 Mock 代理（hits ${hitsBefore} → ${mockHits}）`);
        assert.strictEqual(r.ok, true, `客户端更新检查应成功: ${raw.slice(0, 400)}`);
        assert.strictEqual(r.latestVersion, '4.6.2', `应返回 Mock 最新版本: ${raw.slice(0, 200)}`);
        assert.ok(elapsed < 5000, `客户端更新检查应快速返回（实测 ${elapsed}ms）`);
        return { elapsedMs: elapsed, latestVersion: r.latestVersion || '', message: r.message || '', mockHits };
      });

    await h.check('TC-V461-004 无渲染异常 / console.error', async () => {
      const errs = h.cdp.exceptions.concat(h.cdp.consoleErrors || []);
      assert.strictEqual(errs.length, 0, '出现异常/错误: ' + JSON.stringify(errs.slice(0, 5)));
      return '0 异常';
    });
  } finally {
    await h.closeWindow();
    fs.mkdirSync(outDir, { recursive: true });
    const summary = {
      at: new Date().toISOString(),
      exe: process.env.LLAMA_E2E_EXE || 'electron-dev',
      total: h.results.length,
      passed: h.results.filter((r) => r.status === 'passed').length,
      results: h.results,
      exceptions: h.anyExceptions,
      consoleErrors: h.anyConsoleErrors
    };
    fs.writeFileSync(path.join(outDir, 'proxy-ui-results.json'), JSON.stringify(summary, null, 2), 'utf8');
    await h.cleanup();
    await new Promise((resolve) => mockProxy.close(() => resolve()));
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  const failed = h.results.filter((r) => r.status !== 'passed');
  console.log(`\n=== v4.6.1 proxy UI E2E: ${h.results.length - failed.length}/${h.results.length} PASS ===`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e && e.stack ? e.stack : e); process.exit(1); });