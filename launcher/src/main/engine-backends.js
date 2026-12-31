'use strict';

/**
 * Llama 启动台 · engine-backends.js（v4.8.0 P8）
 *
 * 引擎后端描述符：把「当前只支持 Windows x64 · Vulkan」这一事实集中到一处，
 * 让 engine-updater / llama-supervisor / 打包脚本都从描述符取「必需文件 / 资产名 / 可执行文件名 / 内置文件清单」。
 * 以后要适配其他 llama.cpp 后端（例如 win-cpu-x64、linux-vulkan-x64），只需在这里增加描述符并让 getActiveBackend 选择。
 *
 * 纯数据 + 纯函数，不依赖 Electron，可被主进程与 scripts/build.js 直接 require。
 */

const path = require('node:path');

/** 当前唯一启用的后端：Windows x64 · Vulkan */
const WIN_VULKAN_X64 = Object.freeze({
  id: 'win-vulkan-x64',
  label: 'Windows x64 · Vulkan',
  platform: 'win-x64',
  exeName: 'llama.exe',
  serverExeName: 'llama-server.exe',
  requiredFiles: Object.freeze(['llama.exe', 'llama-server.exe']),
  assetPattern: 'llama-{tag}-bin-win-vulkan-x64.zip',
  // v3.7 起版本探测统一走 `--version`；serve 参数主线仍由 llama-supervisor 统一构造，这里仅声明后端差异预留位
  versionProbeArgs: Object.freeze(['--version']),
  serveArgsHints: Object.freeze([]),
  env: Object.freeze({}),
  // 打包同步 vendor/llama 时的内置文件清单（从项目根目录筛选）
  bundleFilePattern: String.raw`\.(exe|dll)$`,
  bundleLicenseFiles: Object.freeze(['LICENSE-LLVM-OpenMP']),
  // 安装器 NSIS 载荷里需要改名暂存的系统 DLL
  systemDlls: Object.freeze(['d3dcompiler_47.dll', 'vulkan-1.dll'])
});

const BACKENDS = Object.freeze({ [WIN_VULKAN_X64.id]: WIN_VULKAN_X64 });

/**
 * 当前生效的后端。
 * 现阶段始终返回 win-vulkan-x64；保留 env 参数只是为了后续扩展与测试注入，不读取未公开的环境变量。
 */
function getActiveBackend() {
  return WIN_VULKAN_X64;
}

function getBackendById(id) {
  return BACKENDS[String(id || '')] || null;
}

/** 某构建 tag 对应的官方资产文件名，例如 b13605 → llama-b13605-bin-win-vulkan-x64.zip */
function assetNameForTag(tag, backend) {
  const b = backend || getActiveBackend();
  return String(b.assetPattern || '').replace('{tag}', String(tag || ''));
}

/** 给 model-capabilities 缓存做 key 的引擎版本标识（版本为空时退回后端 id，避免空字符串导致跨引擎误命中） */
function engineCacheTag(version, backend) {
  const b = backend || getActiveBackend();
  const v = String(version || '').trim();
  return v ? `${b.id}@${v}` : `${b.id}@unknown`;
}

/** 打包同步 vendor/llama 时，某文件名是否属于当前后端的内置清单 */
function isBundledEngineFile(name, backend) {
  const b = backend || getActiveBackend();
  const n = String(name || '');
  if (!n) return false;
  if (Array.isArray(b.bundleLicenseFiles) && b.bundleLicenseFiles.includes(n)) return true;
  try {
    if (new RegExp(b.bundleFilePattern || '$^').test(n)) return true;
  } catch {
    /* 非法正则视为不匹配 */
  }
  return false;
}

/**
 * 解析某后端内置 llama.exe 的候选位置（按优先级）。
 * 自定义设置路径由 llama-supervisor 单独处理；这里只描述内置布局。
 */
function bundledExeCandidates({ backend, env, isPackaged, resourcesPath, baseDir } = {}) {
  const b = backend || getActiveBackend();
  const e = env || {};
  const exeName = b.exeName || 'llama.exe';
  const list = [];
  if (e.LLAMA_LAUNCHER_ENGINE_DIR) {
    list.push({ exe: path.join(e.LLAMA_LAUNCHER_ENGINE_DIR, exeName), source: 'bundled' });
  }
  if (isPackaged) {
    if (resourcesPath) list.push({ exe: path.join(resourcesPath, 'llama', exeName), source: 'bundled' });
  } else if (baseDir) {
    list.push({ exe: path.join(baseDir, '..', 'vendor', 'llama', exeName), source: 'bundled' });
    list.push({ exe: path.join(baseDir, '..', '..', exeName), source: 'bundled' });
  }
  return list;
}

module.exports = {
  WIN_VULKAN_X64,
  BACKENDS,
  getActiveBackend,
  getBackendById,
  assetNameForTag,
  engineCacheTag,
  isBundledEngineFile,
  bundledExeCandidates
};
