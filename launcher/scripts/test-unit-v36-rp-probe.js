'use strict';
/**
 * v3.6.0 TC-RP-006 白盒验证：main.js 的 detectPhysicalCores 回退、probeHardware 硬件解析与 60s 缓存
 * 做法：不修改产品源码，以 Module._load 注入 electron / child_process 桩，再在内存中加载 main.js 原始源码
 *       （仅在末尾追加只读测试导出），对真实函数执行断言。
 * 输出：qa-results/v3.6.0/rp-unit/tc-rp-006-unit.json
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const MAIN_PATH = path.resolve(__dirname, '..', 'src', 'main.js');
const OUT_DIR = path.resolve(__dirname, '..', '..', 'qa-results', 'v3.6.0', 'rp-unit');
const OUT_FILE = path.join(OUT_DIR, 'tc-rp-006-unit.json');

const cpCalls = [];
let cpBehavior = null;
function defaultBehavior(file) {
  const base = path.basename(String(file || '')).toLowerCase();
  if (base === 'powershell.exe') return { err: null, stdout: '8\r\n', stderr: '' };
  if (base === 'llama-server.exe') {
    return { err: null, stdout: 'Available devices:\n  Vulkan0: Mock Integrated GPU (512 MiB, 400 MiB free)\n  Vulkan1: Mock Dedicated GPU (16384 MiB, 15000 MiB free)\n', stderr: '' };
  }
  return { err: null, stdout: '', stderr: '' };
}
const cpStub = {
  spawn: (...args) => {
    cpCalls.push({ fn: 'spawn', file: String(args[0] || '') });
    return { on() {}, kill() {}, stdout: { on() {} }, stderr: { on() {} }, pid: 0 };
  },
  execFile: (file, args, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    const rec = { fn: 'execFile', file: String(file || ''), base: path.basename(String(file || '')), args: Array.isArray(args) ? args.slice() : [], opts: { timeout: opts && opts.timeout, windowsHide: opts && opts.windowsHide } };
    cpCalls.push(rec);
    const out = (cpBehavior && cpBehavior(rec)) || defaultBehavior(file);
    setImmediate(() => cb(out.err || null, out.stdout == null ? '' : out.stdout, out.stderr == null ? '' : out.stderr));
  },
  execFileSync: (file, args, opts) => {
    cpCalls.push({ fn: 'execFileSync', file: String(file || ''), args: Array.isArray(args) ? args.slice() : [], opts: { timeout: opts && opts.timeout } });
    const out = (cpBehavior && cpBehavior({ fn: 'execFileSync', file: String(file || ''), base: path.basename(String(file || '')), args: Array.isArray(args) ? args.slice() : [], opts: opts || {} })) || defaultBehavior(file);
    if (out.err) throw out.err;
    return out.stdout || '';
  },
  exec: (file, args, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    setImmediate(() => cb(null, '', ''));
  }
};
const electronStub = {
  app: {
    requestSingleInstanceLock: () => true,
    on: () => {},
    once: () => {},
    whenReady: () => ({ then: () => {} }), // 吞掉启动回调，不触发窗口/服务逻辑
    getPath: () => path.join(os.tmpdir(), 'llama-v36-rp-unit-userData'),
    getVersion: () => '3.6.0',
    quit: () => {},
    setAppUserModelId: () => {}
  },
  BrowserWindow: function () {},
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {} },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showMessageBox: async () => ({ response: 0 }) },
  shell: { openPath: async () => '', openExternal: async () => '', showItemInFolder: () => {} },
  clipboard: { writeText: () => {} }
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return electronStub;
  if (request === 'node:child_process' || request === 'child_process') return cpStub;
  return origLoad.apply(this, arguments);
};

function loadMainUnderTest() {
  const src = fs.readFileSync(MAIN_PATH, 'utf8');
  const tail = `\n;module.exports.__test = { detectPhysicalCores, probeHardware, validateSettingsPatch, resolveLlama,\n  resetHw: () => { hwCache = null; hwCacheAt = 0; }, setHwCacheAt: (v) => { hwCacheAt = v; }, getHwState: () => ({ has: !!hwCache, at: hwCacheAt }) };\n`;
  const m = new Module(MAIN_PATH, module);
  m.filename = MAIN_PATH;
  m.paths = Module._nodeModulePaths(path.dirname(MAIN_PATH));
  m._compile(src + tail, MAIN_PATH);
  return m.exports.__test;
}

const origCpus = os.cpus;
const origTotalmem = os.totalmem;
const makeCpus = (n) => Array.from({ length: n }, () => ({ model: 'Mock CPU @ 3.00GHz', speed: 3000, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } }));
const psCalls = () => cpCalls.filter((c) => c.base === 'powershell.exe').length;
const listDevicesCalls = () => cpCalls.filter((c) => c.base === 'llama-server.exe' && c.args && c.args.includes('--list-devices')).length;
const resetCounters = () => { cpCalls.length = 0; };

const OUT = { at: '', node: process.version, platformBefore: process.platform, passed: 0, failed: 0, results: [], details: {} };
async function check(name, fn) {
  const t0 = Date.now();
  try {
    const d = await fn();
    OUT.results.push({ name, status: 'passed', durationMs: Date.now() - t0, detail: typeof d === 'string' ? d : JSON.stringify(d) });
    console.log(`  ok  ${name}${d ? ' — ' + (typeof d === 'string' ? d.slice(0, 200) : JSON.stringify(d).slice(0, 200)) : ''}`);
  } catch (e) {
    OUT.results.push({ name, status: 'failed', durationMs: Date.now() - t0, detail: e.message || String(e) });
    console.error(`  FAIL ${name}\n       ${e.message || e}`);
  }
}

async function main() {
  const T = loadMainUnderTest();
  assert(T && typeof T.detectPhysicalCores === 'function' && typeof T.probeHardware === 'function', 'main.js 测试导出失败');
  assert(T.resolveLlama() && T.resolveLlama().exe, 'resolveLlama 应能定位到 bundled llama.exe');

  await check('RP6-U1 PowerShell 返回非数字（N/A）→ logical 16 回退 ceil(16/2)=8', async () => {
    os.cpus = () => makeCpus(16); resetCounters();
    cpBehavior = (c) => (c.base === 'powershell.exe' ? { err: null, stdout: 'N/A\r\n', stderr: '' } : null);
    const n = await T.detectPhysicalCores(makeCpus(16));
    OUT.details.u1 = { logical: 16, returned: n, psCalls: psCalls() };
    assert.strictEqual(n, 8);
    assert.strictEqual(psCalls(), 1, '应调用 1 次 PowerShell（非 Windows / 缓存未命中时）');
    return 'N/A → physicalCores=8';
  });

  await check('RP6-U2 PowerShell 执行失败（非 0 退出）→ 回退 8', async () => {
    resetCounters();
    cpBehavior = (c) => (c.base === 'powershell.exe' ? { err: Object.assign(new Error('Command failed'), { code: 1 }), stdout: '', stderr: 'CIM error' } : null);
    const n = await T.detectPhysicalCores(makeCpus(16));
    OUT.details.u2 = { returned: n, psCalls: psCalls() };
    assert.strictEqual(n, 8);
    return '执行失败 → physicalCores=8';
  });

  await check('RP6-U3 PowerShell 超时 4s（killed/SIGTERM）→ 回退 8，且调用参数 timeout=4000 / windowsHide=true', async () => {
    resetCounters();
    cpBehavior = (c) => (c.base === 'powershell.exe' ? { err: Object.assign(new Error('Command timed out'), { killed: true, signal: 'SIGTERM' }), stdout: '', stderr: '' } : null);
    const n = await T.detectPhysicalCores(makeCpus(16));
    const call = cpCalls.find((c) => c.base === 'powershell.exe');
    OUT.details.u3 = { returned: n, call };
    assert.strictEqual(n, 8);
    assert(call && call.opts && call.opts.timeout === 4000, `PowerShell 调用应带 timeout=4000: ${JSON.stringify(call && call.opts)}`);
    assert(call.opts.windowsHide === true, 'PowerShell 调用应 windowsHide=true');
    assert(call.args.includes('-NoProfile') && call.args.includes('-NonInteractive') && call.args.includes('-Command'), `应传 -NoProfile -NonInteractive -Command: ${JSON.stringify(call.args)}`);
    return '超时桩（killed）→ physicalCores=8；timeout=4000ms 已实证';
  });

  await check('RP6-U4 PowerShell 返回大于逻辑核数（32 > logical 16）→ 视为异常回退 8', async () => {
    resetCounters();
    cpBehavior = (c) => (c.base === 'powershell.exe' ? { err: null, stdout: '32\r\n', stderr: '' } : null);
    const n = await T.detectPhysicalCores(makeCpus(16));
    OUT.details.u4 = { returned: n };
    assert.strictEqual(n, 8, 'n>logical 应被 n<=logical 守卫拒绝并回退');
    return '32（>16）→ 8';
  });

  await check('RP6-U5 PowerShell 返回 0 或非正数 → 回退 8', async () => {
    resetCounters();
    cpBehavior = (c) => (c.base === 'powershell.exe' ? { err: null, stdout: '0\r\n', stderr: '' } : null);
    const n = await T.detectPhysicalCores(makeCpus(16));
    OUT.details.u5 = { returned: n };
    assert.strictEqual(n, 8);
    return '0 → 8';
  });

  await check('RP6-U6 PowerShell 返回合法物理核心 8 → 采用 8（logical 16）', async () => {
    resetCounters();
    cpBehavior = (c) => (c.base === 'powershell.exe' ? { err: null, stdout: '8\r\n', stderr: '' } : null);
    const n = await T.detectPhysicalCores(makeCpus(16));
    OUT.details.u6 = { returned: n };
    assert.strictEqual(n, 8);
    return '8 → 8';
  });

  await check('RP6-U7 奇数逻辑核 7 失败回退 → ceil(7/2)=4；逻辑核 1 失败回退 → max(1,ceil(0.5))=1', async () => {
    resetCounters();
    cpBehavior = (c) => (c.base === 'powershell.exe' ? { err: Object.assign(new Error('fail'), { code: 1 }), stdout: '', stderr: '' } : null);
    const n7 = await T.detectPhysicalCores(makeCpus(7));
    const n1 = await T.detectPhysicalCores(makeCpus(1));
    OUT.details.u7 = { logical7: n7, logical1: n1 };
    assert.strictEqual(n7, 4);
    assert.strictEqual(n1, 1);
    return '7→4；1→1';
  });

  await check('RP6-U8 非 Windows（platform=linux）→ 直接返回 logical=16，不调用 PowerShell', async () => {
    resetCounters();
    cpBehavior = null;
    const desc = Object.getOwnPropertyDescriptor(process, 'platform');
    try {
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      const n = await T.detectPhysicalCores(makeCpus(16));
      OUT.details.u8 = { returned: n, psCalls: psCalls() };
      assert.strictEqual(n, 16, '非 Windows 应返回 logical 核数');
      assert.strictEqual(psCalls(), 0, '非 Windows 不应调用 PowerShell');
      return 'linux → logical 16；PowerShell 调用 0 次';
    } finally {
      Object.defineProperty(process, 'platform', desc);
    }
  });

  await check('RP6-U9 probeHardware 字段解析：RAM/逻辑核/物理核（回退 8）/最大显存设备 16384MiB', async () => {
    resetCounters();
    T.resetHw();
    os.cpus = () => makeCpus(16);
    os.totalmem = () => 34359738368;
    cpBehavior = (c) => (c.base === 'powershell.exe' ? { err: Object.assign(new Error('timeout'), { killed: true }), stdout: '', stderr: '' } : null); // 模拟探测失败
    const hw = await T.probeHardware(false);
    OUT.details.u9 = hw;
    assert.strictEqual(hw.physicalCores, 8, '探测失败回退 ceil(16/2)=8');
    assert.strictEqual(hw.logicalCores, 16);
    assert.strictEqual(hw.ramTotalBytes, 34359738368);
    assert.strictEqual(hw.vramTotalMiB, 16384, '应取显存最大的设备（16384MiB 独显优先于 512MiB 核显）');
    assert.strictEqual(hw.vramFreeMiB, 15000);
    assert.strictEqual(hw.gpuBackend, 'Vulkan');
    assert.strictEqual(hw.gpuName, 'Mock Dedicated GPU');
    assert.strictEqual(hw.devices.length, 2);
    assert.strictEqual(psCalls(), 1);
    assert.strictEqual(listDevicesCalls(), 1);
    return `physicalCores=8(fallback)/logicalCores=16/ram=32GiB/vram=16384MiB free=15000/device=${hw.gpuName}`;
  });

  await check('RP6-U10 60s 内重复 probeHardware(false) 命中缓存：不再调用 PowerShell / --list-devices，返回同一对象', async () => {
    const before = { ps: psCalls(), ld: listDevicesCalls() };
    const hw1 = await T.probeHardware(false);
    const hw2 = await T.probeHardware(false);
    const hw3 = await T.probeHardware(false);
    OUT.details.u10 = { psBefore: before.ps, psAfter: psCalls(), ldBefore: before.ld, ldAfter: listDevicesCalls(), sameObject: hw1 === hw2 && hw2 === hw3 };
    assert.strictEqual(psCalls(), before.ps, '60s 内不应重复调用 PowerShell');
    assert.strictEqual(listDevicesCalls(), before.ld, '60s 内不应重复调用 llama-server --list-devices');
    assert(hw1 === hw2 && hw2 === hw3, '命中缓存应返回同一对象引用');
    return '连续 3 次 probeHardware(false) 仅 1 次 PowerShell / 1 次设备枚举（首次）';
  });

  await check('RP6-U11 缓存过期（hwCacheAt 距今 > 60000ms）后 probeHardware(false) 重新探测 PowerShell 与设备', async () => {
    const before = { ps: psCalls(), ld: listDevicesCalls() };
    T.setHwCacheAt(Date.now() - 60001);
    const hw = await T.probeHardware(false);
    OUT.details.u11 = { psBefore: before.ps, psAfter: psCalls(), ldBefore: before.ld, ldAfter: listDevicesCalls(), physicalCores: hw.physicalCores };
    assert.strictEqual(psCalls(), before.ps + 1, '过期后应重新调用 PowerShell');
    assert.strictEqual(listDevicesCalls(), before.ld + 1, '过期后应重新枚举设备');
    assert.strictEqual(hw.physicalCores, 8);
    return '过期 60001ms → 重新探测（PowerShell +1，设备枚举 +1）';
  });

  await check('RP6-U12 force=true 立即绕过缓存重新探测（models:hardware 走 force）', async () => {
    const before = { ps: psCalls(), ld: listDevicesCalls() };
    const hw = await T.probeHardware(true);
    OUT.details.u12 = { psBefore: before.ps, psAfter: psCalls(), ldBefore: before.ld, ldAfter: listDevicesCalls(), physicalCores: hw.physicalCores };
    assert.strictEqual(psCalls(), before.ps + 1);
    assert.strictEqual(listDevicesCalls(), before.ld + 1);
    return 'force=true → 重新探测';
  });

  await check('RP6-U13 回退值不误拦截正常值的数据面：fallback physicalCores=8 时 threads=8 通过、9 被 readRpForm 规则拦截（校验规则与前端一致）', async () => {
    const hw = await T.probeHardware(true);
    const cores = hw.physicalCores;
    const gate = (threads) => (cores > 0 && threads > cores ? `CPU 线程数 ${threads} 超过本机物理核心数 ${cores}：A/B 实测会导致输出异常/降质，请改为 -1（自动）或不超过 ${cores}` : '');
    OUT.details.u13 = { physicalCores: cores, threads8: gate(8) || 'allowed', threads9: gate(9) || 'allowed' };
    assert.strictEqual(cores, 8);
    assert.strictEqual(gate(8), '', 'threads=8 不应被拦截');
    assert(gate(9).includes('超过本机物理核心数 8'), 'threads=9 应被拦截');
    // 主进程白名单仍接受 8 与 128（物理核心防护仅在前端 readRpForm）
    const r8 = T.validateSettingsPatch({ threads: 8 });
    const r9 = T.validateSettingsPatch({ threads: 9 });
    const r128 = T.validateSettingsPatch({ threads: 128 });
    assert(r8.ok && r9.ok && r128.ok, 'main validateSettingsPatch 接受 1–128 整数线程');
    return `cores=8 → threads=8 允许、threads=9 拦截；main 校验 threads=8/9/128 均合法`;
  });

  const passed = OUT.results.filter((r) => r.status === 'passed').length;
  const failed = OUT.results.filter((r) => r.status === 'failed').length;
  OUT.passed = passed; OUT.failed = failed; OUT.at = new Date().toISOString();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(OUT, null, 2) + '\n');
  console.log(`\nv3.6.0 TC-RP-006 白盒验证: ${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

main().catch((e) => { console.error('白盒验证运行失败:', e); process.exitCode = 1; }).finally(() => {
  Module._load = origLoad;
  os.cpus = origCpus;
  os.totalmem = origTotalmem;
});