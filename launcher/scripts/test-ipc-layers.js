'use strict';

/**
 * v4.8.0 架构 P1b · IPC 适配层契约测试（纯 Node，不启动 Electron）
 *
 * 做法：与 test-unit-v36-rp-probe.js 同一套做法——用 Module._load 注入 electron / child_process 桩，
 *       在内存中加载真实 main.js，再手动调用 registerIpc()，用假 ipcMain 记录注册出来的通道。
 * 断言：
 *   1) 通道清单快照：80 个 handle + 1 个 on(theme:sync) 与重构前（git HEAD 6dcf379）完全一致、无重复
 *   2) 假 ipcMain 调用关键 handler 的返回形状（settings:update / theme:sync / win:* / app:openExternal / import*）
 *   3) 可变状态经 ctx 访问器读写：settings:update 后 main.js 的 settings 绑定同步变化；ctx.win 实时反映 win
 */

const assert = require('assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const MAIN_PATH = path.join(ROOT, 'src', 'main.js');

// 重构前（v4.8.0 发布提交 6dcf379）main.js 注册过的全部通道，顺序与源码一致
const EXPECTED_CHANNELS = [
  'theme:sync', 'app:info', 'skills:list', 'skills:importUrl', 'skills:importText', 'skills:remove',
  'app:copyText', 'app:saveText', 'app:pickFiles', 'app:readFiles', 'app:clipboardInfo', 'app:readClipboardText',
  'app:readClipboardImage', 'app:readClipboardVideo', 'app:loadVideoData', 'app:chatMediaStats', 'app:cleanupChatMedia',
  'app:mediaToolsStatus', 'app:pickFfmpeg', 'app:probeFfmpeg', 'app:mediaJobCancel', 'app:ffmpegProbeVideo',
  'app:ffmpegProbeFrames', 'app:ffmpegExtractFrames', 'app:whisperStatus', 'app:whisperDownloadModel',
  'app:whisperCancelDownload', 'app:whisperRemoveModel', 'app:transcribeAudio', 'app:extractAudioWav',
  'app:importImageData', 'app:importVideoData', 'llama:start', 'app:loadImage', 'llama:stop', 'llama:restart',
  'llama:clearLogs', 'llama:openWebui', 'llama:openModelsDir', 'llama:revealExe', 'llama:scanModels',
  'llama:pickModelsDir', 'llama:pickExe', 'llama:setPort', 'settings:update', 'models:diagnose', 'models:scanHealth',
  'models:hardware', 'models:revealFile', 'app:openExternal', 'hf:testNetwork', 'hf:search', 'hf:detail', 'hf:preflight',
  'hf:startDownload', 'hf:cancelDownload', 'hf:listDownloads', 'hf:recommend', 'orchestrator:runRead', 'orchestrator:status',
  'orchestrator:planWrite', 'orchestrator:decideApproval', 'orchestrator:operationState', 'orchestrator:recoveryList',
  'orchestrator:reconcileOperation', 'orchestrator:handoffOperation', 'win:minimize', 'win:maximize', 'engine:status',
  'engine:proxyInfo', 'engine:testSources', 'engine:check', 'engine:upgrade', 'engine:cancel', 'engine:pickZip',
  'engine:importZip', 'engine:rollback', 'engine:checkAppUpdate', 'engine:openDir', 'engine:openBackupsDir', 'win:close',
  // v4.8.0 P7：一键备份 / 恢复 5 个通道（backup:*，注册于 src/main/ipc/backup.js）
  'backup:pickExportPath', 'backup:pickImportPath', 'backup:export', 'backup:importPreview', 'backup:import',
  // v4.8.0 P8：模型工具调用能力检测 + 编排工具定义（agent-loop 门控与多步循环）
  'models:capabilities', 'orchestrator:listToolDefinitions'
];
const EXPECTED_ONLY_ON = ['theme:sync'];

const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-ipc-layers-'));

const cpStub = {
  spawn: () => ({ on() {}, kill() {}, stdout: { on() {} }, stderr: { on() {} }, pid: 0 }),
  execFile: (file, args, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; }
    setImmediate(() => cb && cb(null, '', ''));
  },
  execFileSync: () => '',
  exec: (file, args, opts, cb) => { if (typeof cb === 'function') setImmediate(() => cb(null, '', '')); }
};

const handleMap = new Map();
const onMap = new Map();
const electronStub = {
  app: {
    requestSingleInstanceLock: () => true,
    on: () => {},
    once: () => {},
    whenReady: () => ({ then: () => {} }),
    getPath: (name) => path.join(tmpUserData, String(name || 'userData')),
    getVersion: () => '4.8.0',
    quit: () => {},
    setAppUserModelId: () => {},
    isPackaged: false
  },
  BrowserWindow: function () {},
  ipcMain: {
    handle: (ch, fn) => {
      if (handleMap.has(ch)) throw new Error('duplicate handle: ' + ch);
      handleMap.set(ch, fn);
    },
    on: (ch, fn) => {
      if (onMap.has(ch)) throw new Error('duplicate on: ' + ch);
      onMap.set(ch, fn);
    },
    removeHandler: () => {}
  },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showMessageBox: async () => ({ response: 0 }), showSaveDialog: async () => ({ canceled: true, filePath: '' }) },
  shell: { openPath: async () => '', openExternal: async () => {}, showItemInFolder: () => {} },
  clipboard: { writeText: () => {}, readText: () => '', has: () => false },
  nativeTheme: { themeSource: 'system', shouldUseDarkColors: false },
  session: { defaultSession: {} },
  net: { request: () => { throw new Error('net not stubbed'); } }
};

const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'electron') return electronStub;
  if (request === 'node:child_process' || request === 'child_process') return cpStub;
  return origLoad.apply(this, arguments);
};

function loadMainUnderTest() {
  const src = fs.readFileSync(MAIN_PATH, 'utf8');
  const tail = `\n;module.exports.__test = { registerIpc, createIpcContext, getSettings: () => settings, getWin: () => win, setWin: (w) => { win = w; } };\n`;
  const m = new Module(MAIN_PATH, module);
  m.filename = MAIN_PATH;
  m.paths = Module._nodeModulePaths(path.dirname(MAIN_PATH));
  m._compile(src + tail, MAIN_PATH);
  return m.exports.__test;
}

let passed = 0;
let failed = 0;
const results = [];
function test(name, fn) {
  try {
    fn();
    passed += 1;
    results.push({ name, ok: true });
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed += 1;
    results.push({ name, ok: false, error: (err && err.message) || String(err) });
    console.error(`  FAIL ${name} — ${(err && err.message) || err}`);
  }
}
function testAsync(name, fn) {
  return fn().then(
    () => { passed += 1; results.push({ name, ok: true }); console.log(`  ok  ${name}`); },
    (err) => { failed += 1; results.push({ name, ok: false, error: (err && err.message) || String(err) }); console.error(`  FAIL ${name} — ${(err && err.message) || err}`); }
  );
}

async function main() {
  const T = loadMainUnderTest();
  T.registerIpc();

  // ---- 1. 通道清单快照 ----
  test('注册出的 handle 通道与快照一致（87 个 handle + theme:sync，含 P7 backup:* 与 P8 能力/工具定义），无重复、无新增、无遗漏', () => {
    const got = Array.from(handleMap.keys()).sort();
    const want = EXPECTED_CHANNELS.filter((c) => !EXPECTED_ONLY_ON.includes(c)).sort();
    assert.strictEqual(got.length, 87);
    assert.deepStrictEqual(got, want);
  });
  test('同步通道仅 theme:sync 一个（ipcMain.on），且在 theme.js 注册', () => {
    assert.deepStrictEqual(Array.from(onMap.keys()), ['theme:sync']);
  });
  test('main.js 源码中不再直接出现 ipcMain.handle / ipcMain.on 注册', () => {
    const src = fs.readFileSync(MAIN_PATH, 'utf8');
    assert.strictEqual((src.match(/ipcMain\.(handle|on)\(/g) || []).length, 0);
  });

  // ---- 2. ctx 访问器 ----
  test('ctx 访问器：settings / win 与 main.js 绑定实时同步（读写双向）', () => {
    const ctx = T.createIpcContext();
    assert.strictEqual(ctx.settings, T.getSettings());
    const fakeWin = { id: 7 };
    T.setWin(fakeWin);
    assert.strictEqual(ctx.win, fakeWin);
    T.setWin(null);
    assert.strictEqual(ctx.win, null);
    assert.deepStrictEqual(Array.from(ctx.logBuffer), []);
    assert.strictEqual(ctx.child, null);
    assert.ok(ctx.state && typeof ctx.state.status === 'string');
    for (const k of ['startServer', 'stopServer', 'restartServer', 'getHfService', 'getOrchestratorService', 'getEngineUpdater', 'createSkillStore', 'probeHardware', 'resolveEffectiveCtxSize', 'validateSettingsPatch']) {
      assert.strictEqual(typeof ctx[k], 'function', `ctx.${k} 应为函数`);
    }
  });

  // ---- 3. handler 行为 ----
  test('theme:sync（同步通道）：写入 event.returnValue = { mode, resolved }', () => {
    const ev = {};
    onMap.get('theme:sync')(ev);
    assert.ok(['light', 'dark'].includes(ev.returnValue.mode) || ev.returnValue.mode === 'system');
    assert.ok(['light', 'dark'].includes(ev.returnValue.resolved));
  });

  test('app:info 返回对象；win:maximize 无窗口时返回 false；win:minimize 无窗口不抛错', () => {
    const info = handleMap.get('app:info')({});
    assert.ok(info && typeof info === 'object');
    assert.strictEqual(handleMap.get('win:maximize')({}), false);
    assert.doesNotThrow(() => handleMap.get('win:minimize')({}));
  });

  await testAsync('app:openExternal 拒绝非白名单来源（file:// 可执行）', async () => {
    const r = await handleMap.get('app:openExternal')({}, 'file:///C:/Windows/System32/calc.exe');
    assert.strictEqual(r.ok, false);
    assert.ok(String(r.message).includes('只允许打开'));
    const r2 = await handleMap.get('app:openExternal')({}, 'https://evil.example.com');
    assert.strictEqual(r2.ok, false);
  });

  await testAsync('app:importImageData / app:importVideoData 空数据 fail-closed', async () => {
    const r1 = await handleMap.get('app:importImageData')({}, {});
    assert.deepStrictEqual(r1, { ok: false, error: '图片内容为空' });
    const r2 = await handleMap.get('app:importVideoData')({}, {});
    assert.deepStrictEqual(r2, { ok: false, error: '视频内容为空' });
  });

  await testAsync('llama:setPort 非法端口拒绝', async () => {
    const r = await handleMap.get('llama:setPort')({}, 'abc');
    assert.strictEqual(r.ok, false);
    assert.ok(r.message.includes('端口'));
    assert.ok(r.info && typeof r.info === 'object');
  });

  await testAsync('settings:update：非法 patch / 非法值拒绝，且不写盘', async () => {
    const r1 = await handleMap.get('settings:update')({}, null);
    assert.deepStrictEqual({ ok: r1.ok, message: r1.message }, { ok: false, message: '无效的设置' });
    const r2 = await handleMap.get('settings:update')({}, { ctxSize: -1 });
    assert.strictEqual(r2.ok, false);
    assert.ok(r2.message.includes('上下文长度'));
    const r3 = await handleMap.get('settings:update')({}, { engineDownloadSource: 'custom' });
    assert.strictEqual(r3.ok, false);
    assert.ok(r3.message.includes('加速源'));
    assert.strictEqual(fs.existsSync(path.join(tmpUserData, 'userData', 'settings.json')), false);
  });

  await testAsync('settings:update：合法 patch → 写回 main.js settings 绑定 + 落盘 settings.json + 文案', async () => {
    const r = await handleMap.get('settings:update')({}, { temperature: 0.55 });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.message, '温度已设为 0.55');
    assert.strictEqual(T.getSettings().temperature, 0.55, 'ctx.settings = next 应通过 setter 写回 main.js 的 settings');
    assert.strictEqual(T.createIpcContext().settings.temperature, 0.55, 'ctx 访问器应读到最新 settings');
    const file = path.join(tmpUserData, 'userData', 'settings.json');
    assert.ok(fs.existsSync(file), 'settings.json 应已落盘');
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).temperature, 0.55);
    // 重复提交相同值 → 无变化提示为空
    const again = await handleMap.get('settings:update')({}, { temperature: 0.55 });
    assert.deepStrictEqual({ ok: again.ok, message: again.message }, { ok: true, message: '' });
  });

  await testAsync('settings:update：theme 变化 → applyNativeTheme 写入 nativeTheme.themeSource + 文案用注入的 themeLabel', async () => {
    const r = await handleMap.get('settings:update')({}, { theme: 'dark' });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.message, '外观已切换为「深色」');
    assert.strictEqual(electronStub.nativeTheme.themeSource, 'dark');
    const back = await handleMap.get('settings:update')({}, { theme: 'light' });
    assert.strictEqual(back.message, '外观已切换为「浅色」');
    assert.strictEqual(electronStub.nativeTheme.themeSource, 'light');
  });

  await testAsync('orchestrator:status / engine:status 不抛错且返回对象', async () => {
    const s = await handleMap.get('orchestrator:status')({});
    assert.ok(s && typeof s === 'object');
    assert.ok('ok' in s || 'status' in s);
    const e = await handleMap.get('engine:status')({});
    assert.ok(e && typeof e === 'object');
  });

  // 写出结果（可选）
  const outArg = process.argv.find((a) => a.startsWith('--out='));
  if (outArg) {
    const outFile = outArg.slice('--out='.length);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify({ at: new Date().toISOString(), passed, failed, handleCount: handleMap.size, onCount: onMap.size, results }, null, 2) + '\n');
  }
  console.log(`\nipc-layers contract tests: ${passed} passed, ${failed} failed`);
  try { fs.rmSync(tmpUserData, { recursive: true, force: true }); } catch {}
  if (failed) process.exit(1);
}

main().catch((err) => {
  console.error('ipc-layers test crashed:', err);
  process.exit(1);
});
