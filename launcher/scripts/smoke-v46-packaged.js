'use strict';
/** v4.6.0 打包版冒烟：用 LLAMA_E2E_EXE 指向 dist/win-unpacked/Llama 启动台.exe（隔离 userData） */
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const { ROOT, sleep, getFreePort, startMockServer, startMockHfServer, Harness } = require('./e2e-harness-v44.js');

(async () => {
  const exe = process.env.LLAMA_E2E_EXE || path.join(ROOT, 'dist', 'win-unpacked', 'Llama 启动台.exe');
  if (!fs.existsSync(exe)) throw new Error(`缺少打包版可执行文件: ${exe}`);
  process.env.LLAMA_E2E_EXE = exe;
  const h = new Harness();
  const shots = path.resolve(ROOT, '..', 'qa-results', 'v4.4.0', 'features', 'shots');
  fs.mkdirSync(shots, { recursive: true });
  let server = null, hf = null;
  try {
    h.hfPort = await getFreePort();
    hf = await startMockHfServer(h.hfPort, []);
    const origLaunch = h.launchSession.bind(h);
    // 复用 Harness.launchSession，但给一个普通名字
    await origLaunch('packaged');
    server = await startMockServer(h.llamaPort, h.mockState);
    await h.cdp.eval('window.launcher.start()');
    await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '打包版接管 Mock 服务' });
    await sleep(400);
    const info = await h.cdp.eval(`(async () => { const i = await window.launcher.info(); return { appVersion: i.appVersion, packaged: i.packaged, isPackaged: i.isPackaged, version: i.version, whisperExe: i.whisperExe, resources: location.href }; })()`);
    const about = await h.cdp.eval(`({ v1: document.getElementById('aboutVersion')?.textContent.trim(), v2: document.getElementById('aboutVersion2')?.textContent.trim() })`);
    assert.strictEqual(info.appVersion, '4.6.0', `打包版版本应为 4.6.0: ${JSON.stringify(info)}`);
    assert.strictEqual(about.v1, 'v4.6.0');
    assert.strictEqual(about.v2, 'v4.6.0');
    assert(/^file:/.test(info.resources) && /app\.asar/.test(decodeURIComponent(info.resources)), `应从 app.asar 加载: ${info.resources}`);
    // 进入设置 → 媒体与缓存
    await h.click('#btnSettings');
    await sleep(350);
    await h.click('#setNavMedia');
    await h.cdp.waitFor(`!document.querySelector('section[data-set="media"]').hidden`, { timeout: 4000, label: '媒体设置区显示' });
    await sleep(600);
    const media = await h.cdp.eval(`(() => ({ whChip: document.getElementById('mediaWhisperChip')?.textContent.trim(), whStatus: document.getElementById('mediaWhisperStatus')?.textContent.trim(), ffChip: document.getElementById('mediaFfmpegChip')?.textContent.trim(), ffStatus: document.getElementById('mediaFfmpegStatus')?.textContent.trim() }))()`);
    assert.equal(media.whChip, '需下载模型', `打包版未带模型时应提示需下载: ${JSON.stringify(media)}`);
    assert(/内置组件/.test(media.whStatus), `打包版应自动探测到 resources/whisper/whisper-cli.exe: ${JSON.stringify(media)}`);
    assert(/ffmpeg/.test(media.ffStatus) || media.ffChip === '未配置' || media.ffChip === '可用', `ffmpeg 探测状态异常: ${JSON.stringify(media)}`);
    await h.cdp.shot(path.join(shots, '08-packaged-settings.png'));
    const out = { ok: true, exe, info, about, media };
    fs.writeFileSync(path.resolve(ROOT, '..', 'qa-results', 'v4.4.0', 'packaged-smoke.json'), JSON.stringify(out, null, 2));
    console.log('PACKAGED SMOKE PASS', JSON.stringify(out));
  } finally {
    if (server) try { server.close(); } catch {}
    if (hf) try { hf.close(); } catch {}
    await h.cleanup();
  }
})().catch((e) => { console.error('PACKAGED SMOKE FAIL', e && e.stack ? e.stack : e); process.exitCode = 1; });