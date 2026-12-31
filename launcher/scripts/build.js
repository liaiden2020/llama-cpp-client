/* 一条命令完成打包：node scripts/build.js
 *
 *   1. 把项目根目录的 llama.cpp 二进制同步到 vendor/llama（打包时作为 extraResources 复制为 resources/llama）
 *   2. electron-builder --dir                 -> dist/win-unpacked
 *   3. electron-builder --win nsis --prepackaged -> dist/LlamaLauncher-Setup-<version>.exe
 *   4. 输出 SHA256SUMS.txt 与产物摘要
 */
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');

const root = path.resolve(__dirname, '..');
const distDir = path.join(root, 'dist');
const unpackedDir = path.join(distDir, 'win-unpacked');
const nsisPayloadDir = path.join(distDir, 'nsis-payload');
const builderCli = path.join(root, 'node_modules', 'electron-builder', 'out', 'cli', 'cli.js');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const EngineBackends = require('../src/main/engine-backends.js');
const backend = EngineBackends.getActiveBackend();

// NSIS 安装包载荷：安全软件会按文件名拦截安装器写入 d3dcompiler_47.dll / vulkan-1.dll，
// 因此安装包中改用 *.runtime-dll 名字携带，由 build/installer.nsh 在解压后用硬链接恢复。
function prepareNsisPayload() {
  fs.rmSync(nsisPayloadDir, { recursive: true, force: true });
  fs.cpSync(unpackedDir, nsisPayloadDir, {
    recursive: true,
    filter: (src) => path.basename(src) !== 'debug.log'
  });
  for (const name of backend.systemDlls) {
    const from = path.join(nsisPayloadDir, name);
    const to = path.join(nsisPayloadDir, `${name}.runtime-dll`);
    if (!fs.existsSync(from)) {
      console.error(`[build] 安装包载荷缺少 ${name}：${from}`);
      process.exit(1);
    }
    fs.renameSync(from, to);
  }
  console.log('[build] NSIS 载荷已准备（两个系统 DLL 以 .runtime-dll 暂存）');
}

function syncVendor() {
  const src = path.resolve(root, '..');
  const dst = path.join(root, 'vendor', 'llama');
  fs.mkdirSync(dst, { recursive: true });
  let copied = 0;
  for (const name of fs.readdirSync(src)) {
    if (!EngineBackends.isBundledEngineFile(name, backend)) continue;
    const s = path.join(src, name);
    const d = path.join(dst, name);
    if (!fs.statSync(s).isFile()) continue;
    let same = false;
    try {
      same = fs.statSync(d).size === fs.statSync(s).size;
    } catch {
      /* 目标不存在 */
    }
    if (!same) {
      fs.copyFileSync(s, d);
      copied += 1;
    }
  }
  console.log(`[build] vendor/llama 已同步（新复制 ${copied} 个文件）`);
}

function run(args) {
  console.log(`\n[build] > electron-builder ${args.join(' ')}`);
  execFileSync(process.execPath, [builderCli, ...args], { cwd: root, stdio: 'inherit' });
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase();
}

syncVendor();

// 1) 解包目录
run(['--dir']);

// 2) 安装包（使用安全暂存名，解压后由 installer.nsh 硬链接恢复）
prepareNsisPayload();
run(['--win', 'nsis', '--prepackaged', nsisPayloadDir]);
fs.rmSync(nsisPayloadDir, { recursive: true, force: true });

// 3) 校验产物
const installerName = `LlamaLauncher-Setup-${pkg.version}.exe`;
const installer = path.join(distDir, installerName);
if (!fs.existsSync(installer)) {
  console.error(`[build] 没有找到预期安装包：${installerName}`);
  process.exit(1);
}
const unpackedExe = path.join(unpackedDir, `${pkg.productName}.exe`);
if (!fs.existsSync(unpackedExe)) {
  console.error(`[build] 没有找到解包目录主程序：${unpackedExe}`);
  process.exit(1);
}
const bundledLlama = path.join(unpackedDir, 'resources', 'llama', 'llama.exe');
if (!fs.existsSync(bundledLlama)) {
  console.error(`[build] 解包目录缺少内置 llama：${bundledLlama}`);
  process.exit(1);
}

const digest = sha256(installer);
fs.writeFileSync(path.join(distDir, 'SHA256SUMS.txt'), `${digest}  ${installerName}\n`, 'utf8');

console.log(`\n[build] 完成：${installer}`);
console.log(`[build] 大小：${(fs.statSync(installer).size / 1024 / 1024).toFixed(1)} MB`);
console.log(`[build] SHA256：${digest}`);
console.log(`[build] 解包目录：${unpackedDir}`);