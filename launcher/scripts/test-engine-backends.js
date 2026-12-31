'use strict';

/**
 * v4.8.0 P8 单测：引擎后端描述符（当前 Windows x64 Vulkan 行为等价 + 预留字段齐全）
 */

const assert = require('node:assert');
const path = require('node:path');
const EB = require('../src/main/engine-backends');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL ${name} — ${(err && err.message) || err}`);
  }
}

test('当前启用后端为 win-vulkan-x64，描述符字段完整', () => {
  const b = EB.getActiveBackend();
  assert.strictEqual(b.id, 'win-vulkan-x64');
  assert.strictEqual(b.label, 'Windows x64 · Vulkan');
  assert.strictEqual(b.exeName, 'llama.exe');
  assert.strictEqual(b.serverExeName, 'llama-server.exe');
  assert.deepStrictEqual(Array.from(b.requiredFiles), ['llama.exe', 'llama-server.exe']);
  assert.deepStrictEqual(Array.from(b.versionProbeArgs), ['--version']);
  assert.deepStrictEqual(Array.from(b.systemDlls), ['d3dcompiler_47.dll', 'vulkan-1.dll']);
  assert.ok(b.assetPattern.includes('{tag}'));
  assert.strictEqual(EB.getBackendById('win-vulkan-x64'), b);
  assert.strictEqual(EB.getBackendById('linux-vulkan-x64'), null);
});

test('assetNameForTag：与重构前完全一致的官方资产名', () => {
  assert.strictEqual(EB.assetNameForTag('b13605'), 'llama-b13605-bin-win-vulkan-x64.zip');
  assert.strictEqual(EB.assetNameForTag('b20000'), 'llama-b20000-bin-win-vulkan-x64.zip');
});

test('engineCacheTag：版本非空 → 后端 id@版本；空版本 → 后端 id@unknown（不产生空串）', () => {
  assert.strictEqual(EB.engineCacheTag('b13605'), 'win-vulkan-x64@b13605');
  assert.strictEqual(EB.engineCacheTag(''), 'win-vulkan-x64@unknown');
  assert.strictEqual(EB.engineCacheTag('   '), 'win-vulkan-x64@unknown');
});

test('isBundledEngineFile：exe/dll 与许可证纳入，其余文件排除', () => {
  assert.strictEqual(EB.isBundledEngineFile('llama.exe'), true);
  assert.strictEqual(EB.isBundledEngineFile('llama-server.exe'), true);
  assert.strictEqual(EB.isBundledEngineFile('ggml-vulkan.dll'), true);
  assert.strictEqual(EB.isBundledEngineFile('LICENSE-LLVM-OpenMP'), true);
  assert.strictEqual(EB.isBundledEngineFile('README.md'), false);
  assert.strictEqual(EB.isBundledEngineFile(''), false);
});

test('bundledExeCandidates：顺序保持 env 目录 → packaged resources → dev vendor → dev 上级目录', () => {
  const envDir = 'C:\\eng';
  const resourcesPath = 'C:\\app\\resources';
  const baseDir = 'D:\\repo\\launcher\\src\\main';
  const envList = EB.bundledExeCandidates({ env: { LLAMA_LAUNCHER_ENGINE_DIR: envDir }, isPackaged: true, resourcesPath, baseDir });
  assert.deepStrictEqual(
    envList.map((x) => x.exe),
    [path.join(envDir, 'llama.exe'), path.join(resourcesPath, 'llama', 'llama.exe')]
  );
  const devList = EB.bundledExeCandidates({ env: {}, isPackaged: false, resourcesPath, baseDir });
  assert.deepStrictEqual(
    devList.map((x) => x.exe),
    [path.join(baseDir, '..', 'vendor', 'llama', 'llama.exe'), path.join(baseDir, '..', '..', 'llama.exe')]
  );
  assert.strictEqual(devList[0].source, 'bundled');
  assert.strictEqual(EB.bundledExeCandidates({}).length, 0);
});

test('打包清单判断均为纯函数结果（可被 scripts/build.js 复用）', () => {
  const b = EB.getActiveBackend();
  assert.ok(b.bundleFilePattern);
  assert.ok(Array.isArray(b.bundleLicenseFiles));
  assert.ok(Array.isArray(b.serveArgsHints));
  assert.ok(b.env && typeof b.env === 'object');
});

console.log(`\nengine-backends tests: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
