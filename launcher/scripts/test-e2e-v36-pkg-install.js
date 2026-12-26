'use strict';
/**
 * v3.6.0 回归第 5 步：TC-PKG-004 干净安装/卸载（360 安全软件在位）与 TC-PKG-005 覆盖升级（v3.5.0 → v3.6.0）
 *
 * TC-PKG-004：
 *   1) 记录安全软件在位情况（360tray / ZhuDongFangYu、Defender 状态）。
 *   2) 用 dist\LlamaLauncher-Setup-3.6.0.exe 静默安装到全新目录（/S /D=）。
 *   3) 等 65 秒（360 主动防御扫描窗口）后确认主程序与文件完整（未被隔离/删除）。
 *   4) 启动安装版（隔离 userData）读 appVersion / isPackaged / 内置 llama 路径，截图，正常退出。
 *   5) 静默卸载（Uninstall Llama 启动台.exe /S），确认安装目录、卸载注册表项、桌面快捷方式均清除。
 *   6) 确认用户数据目录按设计保留（deleteAppDataOnUninstall=false）。
 *
 * TC-PKG-005：
 *   1) 静默安装 v3.5.0 到全新目录，读 version 文件并用安装版启动确认 3.5.0 可运行。
 *   2) 用 git 9f01610（v3.5.0）真实代码生成旧版 skills.json（2 条外部导入技能），并写入定制 settings.json 与 models-preset.ini。
 *   3) 安装版 v3.5.0 读同一 userData，确认基线：22 内置 + 2 导入 = 24，设置值生效。
 *   4) 用 3.6.0 安装包覆盖安装到同一目录，等 65 秒，确认 version 文件与注册表升到 3.6.0、主程序存活。
 *   5) 安装版 v3.6.0 读同一 userData，确认：appVersion 3.6.0、技能 30 内置 + 2 导入且 id/指令保留、设置值保留、模型预设保留。
 *   6) 卸载后确认安装目录与注册表清除，但 userData 内数据不被卸载删除。
 *
 * 全程不触碰真实 settings.json 语义写入：仅在安装器自动拉起应用时先备份再比对，必要时还原。
 * 运行：node scripts/test-e2e-v36-pkg-install.js
 * 产出：qa-results\v3.6.0\packaging\pkg\{tc-pkg-004-005.json, run.log, shots\*.png}
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const REPO = path.resolve(ROOT, '..');
const DIST = path.join(ROOT, 'dist');
const SETUP36 = path.join(DIST, 'LlamaLauncher-Setup-3.6.0.exe');
const SETUP35 = path.join(DIST, 'LlamaLauncher-Setup-3.5.0.exe');
const QAROOT = path.join(REPO, 'qa-results', 'v3.6.0', 'packaging', 'pkg');
const SHOTS = path.join(QAROOT, 'shots');
const OUT = path.join(QAROOT, 'tc-pkg-004-005.json');
const WORK = 'D:\\AISHEN\\pkg-qa';
const DIR004 = path.join(WORK, 'pkg004');
const DIR005 = path.join(WORK, 'pkg005');
const APP_EXE_NAME = 'Llama 启动台.exe';
const V35_COMMIT = '9f01610';
const REAL_USERDATA = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Llama 启动台');
const REAL_SETTINGS = path.join(REAL_USERDATA, 'settings.json');
const REAL_PRESET = path.join(REAL_USERDATA, 'models-preset.ini');
const DESKTOP_LNK = path.join(process.env.USERPROFILE || os.homedir(), 'Desktop', 'Llama 启动台.lnk');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const checks = [];
const observations = {};
const startedAt = new Date().toISOString();

function log(...args) {
  const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  console.log(line);
  try { fs.appendFileSync(path.join(QAROOT, 'run.log'), line + '\n', 'utf8'); } catch {}
}
async function check(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    checks.push({ name, status: 'passed', durationMs: Date.now() - t0, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
    log(`  ok  ${name}${detail ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 320) : ''}`);
  } catch (e) {
    checks.push({ name, status: 'failed', durationMs: Date.now() - t0, detail: e.message || String(e) });
    log(`  FAIL ${name}\n       ${e.message || e}`);
    process.exitCode = 1;
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    const done = (v) => { try { s.destroy(); } catch {} resolve(v); };
    s.setTimeout(600);
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false));
    s.once('error', () => done(false));
  });
}
function runExe(file, args, { timeoutMs = 240000, cwd } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(file, args, { cwd: cwd || path.dirname(file), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    const timer = setTimeout(() => {
      try { execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      resolve({ timedOut: true, code: null, durationMs: Date.now() - t0, out, err });
    }, timeoutMs);
    child.once('exit', (code) => { clearTimeout(timer); resolve({ timedOut: false, code, durationMs: Date.now() - t0, out, err }); });
    child.once('error', (e) => { clearTimeout(timer); resolve({ timedOut: false, code: -1, durationMs: Date.now() - t0, out, err: String(e && e.message) }); });
  });
}
function killAppExe() {
  try { execFileSync('taskkill', ['/IM', APP_EXE_NAME, '/T', '/F'], { stdio: 'ignore' }); } catch {}
}
function listAppPids() {
  try {
    const out = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${APP_EXE_NAME}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
    return out.split(/\r?\n/).filter((l) => l.includes(APP_EXE_NAME)).length;
  } catch { return 0; }
}
function readVersionFile(dir) {
  const f = path.join(dir, 'version');
  if (!fs.existsSync(f)) return null;
  return fs.readFileSync(f, 'utf8').trim();
}
function exeStats(dir) {
  const f = path.join(dir, APP_EXE_NAME);
  if (!fs.existsSync(f)) return { exists: false };
  const st = fs.statSync(f);
  return { exists: true, size: st.size, mtimeMs: Math.round(st.mtimeMs) };
}
function dirSummary(dir) {
  if (!fs.existsSync(dir)) return { exists: false };
  const items = fs.readdirSync(dir, { withFileTypes: true });
  let bytes = 0;
  let files = 0;
  const walk = (d) => {
    for (const it of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, it.name);
      if (it.isDirectory()) walk(p);
      else { files += 1; try { bytes += fs.statSync(p).size; } catch {} }
    }
  };
  walk(dir);
  return { exists: true, entries: items.length, files, bytes };
}
function fp(file) {
  if (!fs.existsSync(file)) return { exists: false };
  const st = fs.statSync(file);
  return { exists: true, size: st.size, mtimeMs: Math.round(st.mtimeMs), sha256: sha256(fs.readFileSync(file)) };
}
function securitySoftware() {
  const names = [];
  try {
    const out = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    for (const line of out.split(/\r?\n/)) {
      if (/^"(360tray|ZhuDongFangYu|QQPCMgr|QQPCTray|HipsTray|HipsDaemon|kxetray|MsMpEng)\.exe"/i.test(line)) names.push(line.split('","')[0].replace(/^"/, ''));
    }
  } catch {}
  return Array.from(new Set(names));
}
function uninstallEntries() {
  const ps = 'Get-ChildItem "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall" -ErrorAction SilentlyContinue | ForEach-Object { $p = Get-ItemProperty $_.PSPath; if ($p.DisplayName -match "Llama") { "$($_.PSChildName)|$($p.DisplayName)|$($p.DisplayVersion)|$($p.InstallLocation)" } }';
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' });
    return out.split(/\r?\n/).filter(Boolean);
  } catch { return []; }
}
async function waitFor(fn, { timeout = 60000, interval = 500, label = '' } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await fn()) return true;
    await sleep(interval);
  }
  throw new Error(`等待超时 ${timeout}ms: ${label}`);
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.exceptions = [];
    this.consoleErrors = [];
    this.closed = false;
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', (e) => reject(e));
    });
    const onDead = (why) => {
      this.closed = true;
      for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('CDP 已断开: ' + why)); }
      this.pending.clear();
    };
    this.ws.addEventListener('close', () => onDead('close'));
    this.ws.addEventListener('error', () => onDead('error'));
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message}: ${msg.error.data || ''}`));
        else resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails || {};
        this.exceptions.push((d.exception && d.exception.description) || d.text || 'unknown');
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        const txt = (msg.params.args || []).map((a) => a.value || a.description || '').join(' ');
        if (!/Failed to load resource|ERR_CONNECTION_REFUSED|net::ERR_|Failed to fetch/i.test(txt)) this.consoleErrors.push(txt);
      }
    });
  }
  send(method, params = {}, timeoutMs = 30000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      if (this.closed || this.ws.readyState !== 1) { reject(new Error(`CDP 不可用 (${this.ws.readyState})`)); return; }
      const timer = setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP 超时 ${timeoutMs}ms: ${method}`)); } }, timeoutMs);
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); }, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`页面执行异常: ${(d.exception && d.exception.description) || d.text}`);
    }
    return r.result ? r.result.value : undefined;
  }
  async waitFor(expression, { timeout = 20000, interval = 150, label = '' } = {}) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      try { const v = await this.eval(expression); if (v) return v; } catch {}
      await sleep(interval);
    }
    throw new Error(`等待超时 ${timeout}ms: ${label || expression}`);
  }
  async shot(filePath) {
    await sleep(250);
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(r.data, 'base64'));
    return filePath;
  }
  close() { try { this.ws.close(); } catch {} }
}

async function launchInstalled(exePath, userData, tag, extraArgs = []) {
  fs.mkdirSync(userData, { recursive: true });
  const portFile = path.join(userData, 'DevToolsActivePort');
  try { if (fs.existsSync(portFile)) fs.unlinkSync(portFile); } catch {}
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(exePath, [`--user-data-dir=${userData}`, '--remote-debugging-port=0', '--no-first-run', ...extraArgs], {
    cwd: path.dirname(exePath), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  proc.stderr.on('data', (b) => { stderr += b.toString('utf8'); });
  proc.stdout.on('data', () => {});
  let wsUrl = '';
  const start = Date.now();
  while (Date.now() - start < 45000) {
    if (proc.exitCode !== null) throw new Error(`${tag} 安装版提前退出 code=${proc.exitCode}\n${stderr.slice(-1200)}`);
    if (fs.existsSync(portFile)) {
      try {
        const lines = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
        if (lines[0] && Number(lines[0]) > 0) {
          const res = await fetch(`http://127.0.0.1:${lines[0]}/json/list`, { signal: AbortSignal.timeout(1500) });
          const list = await res.json();
          const page = list.find((t) => t.type === 'page' && /index\.html/.test(t.url));
          if (page && page.webSocketDebuggerUrl) { wsUrl = page.webSocketDebuggerUrl; break; }
        }
      } catch {}
    }
    await sleep(200);
  }
  if (!wsUrl) throw new Error(`${tag} 45 秒内未找到调试目标\n${stderr.slice(-1200)}`);
  const cdp = new CdpClient(wsUrl);
  await cdp.ready;
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.waitFor('!!window.launcher && !!document.getElementById("navAgents")', { timeout: 25000, label: `${tag} 首屏就绪` });
  await sleep(500);
  return { proc, cdp, stderr: () => stderr };
}
async function closeInstalled(ctx) {
  if (!ctx) return;
  try { await ctx.cdp.eval('window.launcher.win.close(), true'); } catch {}
  try { ctx.cdp.close(); } catch {}
  await sleep(1200);
  if (ctx.proc && ctx.proc.exitCode === null) {
    try { execFileSync('taskkill', ['/pid', String(ctx.proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
    await sleep(400);
  }
}

function extractV35(dir) {
  for (const rel of ['shared/skill-pack.js', 'main/skill-store.js', 'skills/catalog.js']) {
    const src = execFileSync('git', ['show', `${V35_COMMIT}:launcher/src/${rel}`], { cwd: REPO, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
    const dest = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, src, 'utf8');
  }
}

function save() {
  fs.mkdirSync(QAROOT, { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  const passed = checks.filter((c) => c.status === 'passed').length;
  const failed = checks.filter((c) => c.status === 'failed').length;
  fs.writeFileSync(OUT, JSON.stringify({
    script: 'scripts/test-e2e-v36-pkg-install.js',
    cases: ['TC-PKG-004', 'TC-PKG-005'],
    startedAt, updatedAt: new Date().toISOString(),
    node: process.version, platform: process.platform,
    host: { cpus: os.cpus().length, totalmem: os.totalmem() },
    setup36: fp(SETUP36), setup35: fp(SETUP35),
    passed, failed, checks, observations
  }, null, 2), 'utf8');
}

(async () => {
  log(`v3.6.0 TC-PKG-004/005 packaging E2E (node ${process.version}, ${new Date().toISOString()})`);
  fs.mkdirSync(QAROOT, { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  fs.writeFileSync(path.join(QAROOT, 'run.log'), '');
  for (const f of [SETUP36, SETUP35]) assert.ok(fs.existsSync(f), '安装包缺失: ' + f);

  // 真实 userData 备份（安装器静默安装完成可能自动拉起应用，需保证不破坏真实数据）
  const realSettingsBefore = fp(REAL_SETTINGS);
  const realBackup = fs.existsSync(REAL_SETTINGS) ? fs.readFileSync(REAL_SETTINGS) : null;

  killAppExe();
  await sleep(600);
  observations.startState = {
    appPidCount: listAppPids(),
    securitySoftware: securitySoftware(),
    realSettings: realSettingsBefore,
    realPreset: fp(REAL_PRESET),
    uninstallEntries: uninstallEntries(),
    desktopShortcutExists: fs.existsSync(DESKTOP_LNK),
    existingDir004: dirSummary(DIR004).exists,
    existingDir005: dirSummary(DIR005).exists
  };
  log('  start ' + JSON.stringify({ sec: observations.startState.securitySoftware, pids: observations.startState.appPidCount, uninstall: observations.startState.uninstallEntries }));

  // ============ TC-PKG-004 ============
  log('\n=== TC-PKG-004 干净安装 / 卸载（360 在位） ===');
  for (const d of [DIR004]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
  fs.mkdirSync(WORK, { recursive: true });

  await check('P004-01 安全软件在位：360 主动防御进程运行、系统 Defender 实时防护由 360 接管（安装环境前提）', async () => {
    const sec = observations.startState.securitySoftware;
    assert.ok(sec.some((n) => /^360tray/i.test(n)), '未检测到 360tray：' + JSON.stringify(sec));
    assert.ok(sec.some((n) => /^ZhuDongFangYu/i.test(n)), '未检测到 360 主动防御：' + JSON.stringify(sec));
    return { securitySoftware: sec };
  });

  let inst36 = null;
  await check('P004-02 全新目录静默安装成功：安装目录建立、主程序与内置 llama 资源齐全', async () => {
    inst36 = await runExe(SETUP36, ['/S', `/D=${DIR004}`], { timeoutMs: 300000 });
    assert.equal(inst36.timedOut, false, '安装器超时');
    await waitFor(() => fs.existsSync(path.join(DIR004, APP_EXE_NAME)), { timeout: 90000, label: '主程序落盘' });
    killAppExe();
    await sleep(1500);
    const summary = dirSummary(DIR004);
    const st = exeStats(DIR004);
    assert.ok(summary.exists && summary.files > 10, '安装目录文件不足: ' + JSON.stringify(summary));
    assert.equal(st.exists, true);
    assert.ok(fs.existsSync(path.join(DIR004, 'resources', 'llama', 'llama.exe')), '内置 llama 缺失');
    const vf = readVersionFile(DIR004);
    observations.install36 = { exit: inst36.code, durationMs: inst36.durationMs, summary, exe: st, electronVersionFile: vf, uninstallEntries: uninstallEntries(), desktopShortcut: fs.existsSync(DESKTOP_LNK) };
    assert.ok(uninstallEntries().some((l) => l.includes('3.6.0')), '卸载注册表项应为 3.6.0: ' + JSON.stringify(uninstallEntries()));
    return { dir: DIR004, files: summary.files, bytes: summary.bytes, exeSize: st.size, electronVersionFile: vf, installMs: inst36.durationMs };
  });

  await check('P004-03 安装后 65 秒（360 主动防御扫描窗口）主程序与资源未被隔离/删除', async () => {
    const before = exeStats(DIR004);
    const filesBefore = dirSummary(DIR004).files;
    await sleep(65000);
    const after = exeStats(DIR004);
    const filesAfter = dirSummary(DIR004).files;
    observations.scan360 = { before, after, filesBefore, filesAfter, pidsAfterWait: listAppPids() };
    assert.equal(after.exists, true, '主程序被删除');
    assert.equal(after.size, before.size, '主程序体积变化');
    assert.ok(filesAfter >= filesBefore, `文件数减少 ${filesBefore}→${filesAfter}`);
    return { filesBefore, filesAfter, exeSize: after.size, unchanged: after.size === before.size };
  });

  let ctx36 = null;
  await check('P004-04 安装版启动正常：appVersion 3.6.0、isPackaged true、内置 llama 来自安装目录、界面就绪、退出后端口释放', async () => {
    const isoUserData = path.join(WORK, 'pkg004-userData');
    fs.rmSync(isoUserData, { recursive: true, force: true });
    const llamaPort = await getFreePort();
    fs.mkdirSync(isoUserData, { recursive: true });
    fs.writeFileSync(path.join(isoUserData, 'settings.json'), JSON.stringify({
      port: llamaPort, modelsDir: path.join(WORK, 'pkg004-models'), llamaExe: '', autoStart: false,
      ctxSize: 16384, parallelSlots: 1, flashAttn: 'on', kvCacheType: 'f16', gpuLayers: 'auto', threads: -1,
      batchSize: 2048, ubatchSize: 512, temperature: 0.7, topP: 0.95, topK: 20, repeatPenalty: 1.05,
      maxTokens: 2048, thinkingLevel: 'auto', systemPrompt: '', hfRoute: 'custom', hfCustomMirror: 'http://127.0.0.1:9'
    }, null, 2), 'utf8');
    ctx36 = await launchInstalled(path.join(DIR004, APP_EXE_NAME), isoUserData, 'PKG004');
    const probe = await ctx36.cdp.eval(`(async () => {
      const i = await window.launcher.info();
      return {
        appVersion: i.appVersion, isPackaged: i.isPackaged,
        llamaExe: i.llama && i.llama.exe, llamaSource: i.llama && i.llama.source, llamaTag: i.llama && i.llama.tag,
        state: i.state && i.state.status,
        navTabs: document.querySelectorAll('.nav-tab, [data-view]').length,
        about: (document.getElementById('aboutVersion') || {}).textContent || ''
      };
    })()`);
    await ctx36.cdp.shot(path.join(SHOTS, '01-pkg004-installed-3.6.0.png'));
    observations.install36Probe = probe;
    assert.equal(probe.appVersion, '3.6.0');
    assert.equal(probe.isPackaged, true);
    assert.ok(String(probe.llamaExe).toLowerCase().includes('pkg004'), '内置 llama 应位于安装目录: ' + probe.llamaExe);
    assert.equal(probe.state, 'stopped');
    await closeInstalled(ctx36);
    ctx36 = null;
    const leftPids = listAppPids();
    const llamaPortLeft = await portOpen(llamaPort);
    assert.equal(leftPids, 0, '退出后仍有残留进程 ' + leftPids);
    assert.equal(llamaPortLeft, false, 'llama 端口仍被占用');
    return { appVersion: probe.appVersion, isPackaged: probe.isPackaged, llamaSource: probe.llamaSource, llamaTag: probe.llamaTag, state: probe.state, pidsAfterQuit: leftPids };
  });

  await check('P004-05 静默卸载干净：安装目录移除、卸载注册表项消失、桌面快捷方式移除', async () => {
    const unins = path.join(DIR004, 'Uninstall Llama 启动台.exe');
    assert.ok(fs.existsSync(unins), '卸载器缺失');
    const r = await runExe(unins, ['/S'], { timeoutMs: 180000 });
    await waitFor(() => !fs.existsSync(path.join(DIR004, APP_EXE_NAME)), { timeout: 120000, interval: 800, label: '主程序被卸载' });
    await waitFor(() => uninstallEntries().length === 0, { timeout: 60000, interval: 800, label: '注册表项移除' });
    await sleep(2500);
    const summary = dirSummary(DIR004);
    const entries = uninstallEntries();
    const lnk = fs.existsSync(DESKTOP_LNK);
    observations.uninstall36 = { exit: r.code, timedOut: r.timedOut, durationMs: r.durationMs, dirAfter: summary, uninstallEntries: entries, desktopShortcut: lnk };
    assert.equal(summary.exists, false, '安装目录仍存在: ' + JSON.stringify(summary));
    assert.equal(entries.length, 0, '卸载注册表项残留: ' + JSON.stringify(entries));
    assert.equal(lnk, false, '桌面快捷方式残留');
    return { exit: r.code, dirRemoved: true, registryCleared: true, shortcutRemoved: true, uninstallMs: r.durationMs };
  });

  await check('P004-06 卸载按设计保留用户数据（deleteAppDataOnUninstall=false）：真实 userData 目录与设置仍在', async () => {
    const dirExists = fs.existsSync(REAL_USERDATA);
    let settings = fp(REAL_SETTINGS);
    if (realBackup && settings.exists) {
      const now = fs.readFileSync(REAL_SETTINGS);
      if (sha256(now) !== sha256(realBackup)) {
        fs.writeFileSync(REAL_SETTINGS, realBackup);
        observations.realSettingsRestored = true;
        settings = fp(REAL_SETTINGS);
      }
    }
    observations.realSettingsAfter = settings;
    assert.equal(dirExists, true, '用户数据目录被删除');
    assert.equal(settings.exists, true, 'settings.json 被删除');
    assert.equal(settings.sha256, realSettingsBefore.sha256, 'settings.json 内容被改写');
    return { userDataKept: dirExists, settingsUnchanged: settings.sha256 === realSettingsBefore.sha256, restored: !!observations.realSettingsRestored };
  });
  save();

  // ============ TC-PKG-005 ============
  log('\n=== TC-PKG-005 覆盖升级 v3.5.0 → v3.6.0 ===');
  try { fs.rmSync(DIR005, { recursive: true, force: true }); } catch {}
  killAppExe();

  const sharedUserData = path.join(WORK, 'pkg005-userData');
  const sharedModels = path.join(WORK, 'pkg005-models');
  fs.rmSync(sharedUserData, { recursive: true, force: true });
  fs.rmSync(sharedModels, { recursive: true, force: true });
  fs.mkdirSync(sharedUserData, { recursive: true });
  fs.mkdirSync(sharedModels, { recursive: true });

  await check('P005-01 安装 v3.5.0 到全新目录：version 文件 3.5.0、安装版可正常启动读回 3.5.0', async () => {
    const r = await runExe(SETUP35, ['/S', `/D=${DIR005}`], { timeoutMs: 300000 });
    assert.equal(r.timedOut, false, '安装器超时');
    await waitFor(() => fs.existsSync(path.join(DIR005, APP_EXE_NAME)), { timeout: 90000, label: '3.5.0 主程序落盘' });
    killAppExe();
    await sleep(1200);
    const vf = readVersionFile(DIR005);
    const st = exeStats(DIR005);
    observations.install35 = { exit: r.code, durationMs: r.durationMs, electronVersionFile: vf, exe: st, uninstallEntries: uninstallEntries() };
    assert.ok(uninstallEntries().some((l) => l.includes('3.5.0')), '卸载注册表项应为 3.5.0: ' + JSON.stringify(uninstallEntries()));
    const isoUserData = path.join(WORK, 'pkg005-probe-userData');
    fs.rmSync(isoUserData, { recursive: true, force: true });
    const ctx = await launchInstalled(path.join(DIR005, APP_EXE_NAME), isoUserData, 'PKG005-v35');
    const probe = await ctx.cdp.eval('(async () => { const i = await window.launcher.info(); return { appVersion: i.appVersion, isPackaged: i.isPackaged }; })()');
    await closeInstalled(ctx);
    observations.install35Probe = probe;
    assert.equal(probe.appVersion, '3.5.0');
    assert.equal(probe.isPackaged, true);
    return { appVersion: probe.appVersion, installMs: r.durationMs, exeSize: st.size, registry: observations.install35.uninstallEntries };
  });

  const settingsSeed = {
    port: await getFreePort(), modelsDir: sharedModels, llamaExe: '', autoStart: false,
    ctxSize: 32768, parallelSlots: 2, flashAttn: 'on', kvCacheType: 'q8_0', gpuLayers: 99, threads: 4,
    batchSize: 2048, ubatchSize: 512, temperature: 0.66, topP: 0.9, topK: 30, repeatPenalty: 1.08,
    maxTokens: 3072, thinkingLevel: 'high', systemPrompt: 'v3.5 升级保留校验：这是升级前写入的系统提示词。',
    hfRoute: 'custom', hfCustomMirror: 'http://127.0.0.1:9'
  };
  let legacy = null;
  await check('P005-02 造升级前用户数据：v3.5 真实代码写 skills.json（2 条导入技能）+ 定制 settings.json + 模型预设', async () => {
    const v35Dir = path.join(WORK, 'v35-code');
    fs.rmSync(v35Dir, { recursive: true, force: true });
    extractV35(v35Dir);
    const v35 = require(path.join(v35Dir, 'main', 'skill-store.js')).createSkillStore({ userDataDir: sharedUserData });
    const oldA = '---\nname: 旧版办公技能\ndescription: v3.5 导入的办公类技能\nlicense: MIT\n---\n# 旧版办公技能\n\n旧版办公技能原始指令：先梳理会议纪要要点，再输出待办清单与负责人，最后检查遗漏项。\n';
    const oldB = '---\nname: 旧版工具技能\ndescription: v3.5 导入的模型工具类技能\n---\n# 旧版工具技能\n\n旧版工具技能原始指令：先确认模型文件与显存容量，再给出量化建议与验证步骤，最后列出风险点。\n';
    const ra = v35.installFromText(oldA, { category: 'office' });
    const rb = v35.installFromText(oldB, { category: 'ops' });
    assert.equal(ra.ok, true, ra.error);
    assert.equal(rb.ok, true, rb.error);
    const storeFile = path.join(sharedUserData, 'skills.json');
    const raw = fs.readFileSync(storeFile);
    const parsed = JSON.parse(raw.toString('utf8'));
    assert.deepEqual(Object.keys(parsed), ['version', 'imported']);
    assert.equal(parsed.imported.length, 2);
    fs.writeFileSync(path.join(sharedUserData, 'settings.json'), JSON.stringify(settingsSeed, null, 2), 'utf8');
    if (fs.existsSync(REAL_PRESET)) fs.copyFileSync(REAL_PRESET, path.join(sharedUserData, 'models-preset.ini'));
    else fs.writeFileSync(path.join(sharedUserData, 'models-preset.ini'), '[last-used]\nmodel=\n', 'utf8');
    legacy = {
      ids: parsed.imported.map((s) => s.id), names: parsed.imported.map((s) => s.name),
      categories: parsed.imported.map((s) => s.category), prompts: parsed.imported.map((s) => s.prompt),
      bytes: raw.length, sha256: sha256(raw), oldCatalogCount: require(path.join(v35Dir, 'skills', 'catalog.js')).CATALOG.length
    };
    observations.legacyUserData = {
      legacySkills: { keys: Object.keys(parsed), version: parsed.version, importedCount: parsed.imported.length, ids: legacy.ids, names: legacy.names, categories: legacy.categories, bytes: legacy.bytes, sha256: legacy.sha256, oldCatalogCount: legacy.oldCatalogCount },
      settings: fp(path.join(sharedUserData, 'settings.json')),
      preset: fp(path.join(sharedUserData, 'models-preset.ini'))
    };
    return { oldCatalogCount: legacy.oldCatalogCount, importedCount: legacy.ids.length, settingsKeys: Object.keys(settingsSeed).length, presetBytes: observations.legacyUserData.preset.size };
  });

  await check('P005-03 升级前基线：安装版 v3.5.0 读同一 userData，内置 22 + 导入 2 = 24，设置值生效', async () => {
    const ctx = await launchInstalled(path.join(DIR005, APP_EXE_NAME), sharedUserData, 'PKG005-v35-base');
    const probe = await ctx.cdp.eval(`(async () => {
      const i = await window.launcher.info();
      let list = null;
      try { list = await window.launcher.skills.list(); } catch (e) { list = { error: String(e) }; }
      return {
        appVersion: i.appVersion, isPackaged: i.isPackaged,
        bundledCount: list && list.bundledCount, importedCount: list && list.importedCount,
        total: list && list.skills ? list.skills.length : null,
        importedIds: list && list.skills ? list.skills.filter((s) => s.imported).map((s) => s.id) : null,
        temperature: i.settings && i.settings.temperature, ctxSize: i.settings && i.settings.ctxSize
      };
    })()`);
    try {
      await ctx.cdp.eval(`(() => { const nb = document.getElementById('navAgents'); if (nb) nb.click(); return true; })()`);
      await sleep(400);
      await ctx.cdp.eval(`(() => { const b = document.getElementById('btnOpenSkills'); if (b) b.click(); return true; })()`);
      await ctx.cdp.waitFor(`!document.getElementById('skillModal').hidden`, { timeout: 8000, label: 'v3.5 技能库弹窗' });
      await sleep(400);
      await ctx.cdp.shot(path.join(SHOTS, '02-pkg005-before-upgrade-3.5.0-skills.png'));
    } catch (e) {
      log('  warn v3.5 技能库截图跳过: ' + (e.message || e));
    }
    await closeInstalled(ctx);
    observations.v35Baseline = probe;
    assert.equal(probe.appVersion, '3.5.0');
    assert.equal(probe.bundledCount, 22);
    assert.equal(probe.importedCount, 2);
    assert.equal(probe.total, 24);
    assert.deepEqual((probe.importedIds || []).slice().sort(), legacy.ids.slice().sort());
    assert.equal(probe.temperature, 0.66);
    assert.equal(probe.ctxSize, 32768);
    return { appVersion: probe.appVersion, bundled: probe.bundledCount, imported: probe.importedCount, total: probe.total, temperature: probe.temperature, ctxSize: probe.ctxSize };
  });

  await check('P005-04 覆盖安装 3.6.0 到同一目录：安装包版本与卸载注册表项升到 3.6.0，主程序更新', async () => {
    const exeBefore = exeStats(DIR005);
    const r = await runExe(SETUP36, ['/S', `/D=${DIR005}`], { timeoutMs: 300000 });
    assert.equal(r.timedOut, false, '安装器超时');
    killAppExe();
    await waitFor(() => uninstallEntries().some((l) => l.includes('3.6.0')), { timeout: 90000, interval: 800, label: '注册表升到 3.6.0' });
    await sleep(1200);
    const exeAfter = exeStats(DIR005);
    const entries = uninstallEntries();
    observations.upgrade36 = { exit: r.code, durationMs: r.durationMs, electronVersionFile: readVersionFile(DIR005), exeBefore, exeAfter, uninstallEntries: entries, dir: dirSummary(DIR005) };
    assert.notEqual(exeAfter.mtimeMs, exeBefore.mtimeMs, '主程序时间戳未更新');
    assert.ok(entries.some((l) => l.includes('3.6.0')), '注册表版本未升到 3.6.0: ' + JSON.stringify(entries));
    return { exeBeforeSize: exeBefore.size, exeAfterSize: exeAfter.size, registry: entries, upgradeMs: r.durationMs };
  });

  await check('P005-05 升级后 65 秒（360 扫描窗口）主程序存活且文件完整', async () => {
    const before = exeStats(DIR005);
    const filesBefore = dirSummary(DIR005).files;
    await sleep(65000);
    const after = exeStats(DIR005);
    const filesAfter = dirSummary(DIR005).files;
    observations.scan360Upgrade = { before, after, filesBefore, filesAfter };
    assert.equal(after.exists, true, '主程序被删除');
    assert.equal(after.size, before.size);
    assert.ok(filesAfter >= filesBefore);
    return { filesBefore, filesAfter, exeSize: after.size };
  });

  await check('P005-06 升级后首启：appVersion 3.6.0、技能 30 内置 + 2 导入且 id/指令保留、设置值保留、模型预设保留、界面正常', async () => {
    const presetBefore = fp(path.join(sharedUserData, 'models-preset.ini'));
    const ctx = await launchInstalled(path.join(DIR005, APP_EXE_NAME), sharedUserData, 'PKG005-v36');
    const probe = await ctx.cdp.eval(`(async () => {
      const i = await window.launcher.info();
      const l = await window.launcher.skills.list();
      return {
        appVersion: i.appVersion, isPackaged: i.isPackaged,
        bundledCount: l.bundledCount, importedCount: l.importedCount, total: l.skills.length,
        imported: l.skills.filter((s) => s.imported).map((s) => ({ id: s.id, name: s.name, category: s.category, prompt: s.prompt })),
        settings: { temperature: i.settings && i.settings.temperature, ctxSize: i.settings && i.settings.ctxSize, threads: i.settings && i.settings.threads, maxTokens: i.settings && i.settings.maxTokens, topK: i.settings && i.settings.topK, parallelSlots: i.settings && i.settings.parallelSlots, kvCacheType: i.settings && i.settings.kvCacheType, thinkingLevel: i.settings && i.settings.thinkingLevel, autoStart: i.settings && i.settings.autoStart, systemPrompt: i.settings && i.settings.systemPrompt },
        navTabs: document.querySelectorAll('.nav-tab').length
      };
    })()`);
    await ctx.cdp.eval(`(() => { const nb = document.getElementById('navAgents'); if (nb) nb.click(); return true; })()`);
    await sleep(400);
    await ctx.cdp.eval(`(() => { const b = document.getElementById('btnOpenSkills'); if (b) b.click(); return true; })()`);
    await ctx.cdp.waitFor(`!document.getElementById('skillModal').hidden`, { timeout: 8000, label: 'v3.6 技能库弹窗' });
    await sleep(450);
    const ui = await ctx.cdp.eval(`(() => {
      const cards = [...document.querySelectorAll('#skillList .skill-card')];
      return {
        modalOpen: !document.getElementById('skillModal').hidden,
        summary: (document.getElementById('skillSummary') || {}).textContent || '',
        cardCount: cards.length,
        importedBadgeCount: cards.filter((c) => c.querySelector('.skill-card-badge.is-imported')).length,
        catTabs: [...document.querySelectorAll('#skillCats .skill-cat')].map((b) => (b.textContent || '').replace(/\\s+/g, ' ').trim())
      };
    })()`);
    await ctx.cdp.shot(path.join(SHOTS, '03-pkg005-after-upgrade-3.6.0-skills.png'));
    const exceptions = ctx.cdp.exceptions.slice();
    const consoleErrors = ctx.cdp.consoleErrors.slice();
    await closeInstalled(ctx);

    const presetAfter = fp(path.join(sharedUserData, 'models-preset.ini'));
    const settingsAfter = fp(path.join(sharedUserData, 'settings.json'));
    const skillsFileAfter = fp(path.join(sharedUserData, 'skills.json'));
    const settingsNow = JSON.parse(fs.readFileSync(path.join(sharedUserData, 'settings.json'), 'utf8'));
    observations.upgradeFirstRun = {
      probe: { ...probe, imported: probe.imported.map((s) => ({ id: s.id, name: s.name, category: s.category, promptChars: s.prompt.length })) },
      ui, exceptions, consoleErrors, presetBefore, presetAfter, settingsAfter, skillsFileAfter,
      settingsKeysAfter: Object.keys(settingsNow)
    };
    assert.equal(probe.appVersion, '3.6.0');
    assert.equal(probe.isPackaged, true);
    assert.equal(probe.bundledCount, 30);
    assert.equal(probe.importedCount, 2);
    assert.equal(probe.total, 32);
    assert.deepEqual(probe.imported.map((s) => s.id).sort(), legacy.ids.slice().sort());
    const oldByName = Object.fromEntries(probe.imported.map((s) => [s.name, s.prompt]));
    assert.deepEqual(probe.imported.map((s) => s.name).sort(), ['旧版办公技能', '旧版工具技能'].sort());
    for (const nm of Object.keys(oldByName)) assert.ok(oldByName[nm].includes('原始指令'), nm + ' 指令正文未保留');
    assert.equal(probe.settings.temperature, 0.66);
    assert.equal(probe.settings.ctxSize, 32768);
    assert.equal(probe.settings.threads, 4);
    assert.equal(probe.settings.maxTokens, 3072);
    assert.equal(probe.settings.topK, 30);
    assert.equal(probe.settings.parallelSlots, 2);
    assert.equal(probe.settings.kvCacheType, 'q8_0');
    assert.equal(probe.settings.thinkingLevel, 'high');
    assert.equal(probe.settings.autoStart, false);
    assert.ok(String(probe.settings.systemPrompt).includes('v3.5 升级保留校验'));
    assert.equal(presetAfter.sha256, presetBefore.sha256, '模型预设被改写');
    assert.equal(ui.cardCount, 32);
    assert.equal(ui.importedBadgeCount, 2);
    assert.ok(ui.summary.includes('已安装 32 个聊天技能'), ui.summary);
    assert.equal(exceptions.length, 0, '渲染进程异常: ' + exceptions.join(';'));
    assert.equal(consoleErrors.length, 0, '控制台错误: ' + consoleErrors.join(';'));
    return { appVersion: probe.appVersion, bundled: probe.bundledCount, imported: probe.importedCount, total: probe.total, settingsPreserved: [0.66, 32768, 4, 3072], presetUnchanged: true, cards: ui.cardCount, importedBadges: ui.importedBadgeCount, catTabs: ui.catTabs, exceptions: 0, consoleErrors: 0 };
  });

  await check('P005-07 升级后卸载：安装目录与注册表清除，userData 内技能与设置文件不被卸载删除', async () => {
    const skillsBefore = fp(path.join(sharedUserData, 'skills.json'));
    const settingsBefore = fp(path.join(sharedUserData, 'settings.json'));
    const unins = path.join(DIR005, 'Uninstall Llama 启动台.exe');
    assert.ok(fs.existsSync(unins), '卸载器缺失');
    const r = await runExe(unins, ['/S'], { timeoutMs: 180000 });
    await waitFor(() => !fs.existsSync(path.join(DIR005, APP_EXE_NAME)), { timeout: 120000, interval: 800, label: '主程序被卸载' });
    await waitFor(() => uninstallEntries().length === 0, { timeout: 60000, interval: 800, label: '注册表项移除' });
    await sleep(2500);
    const dirAfter = dirSummary(DIR005);
    const skillsAfter = fp(path.join(sharedUserData, 'skills.json'));
    const settingsAfter = fp(path.join(sharedUserData, 'settings.json'));
    observations.uninstallAfterUpgrade = { exit: r.code, dirAfter, skillsBefore, skillsAfter, settingsBefore, settingsAfter, uninstallEntries: uninstallEntries() };
    assert.equal(dirAfter.exists, false, '安装目录残留: ' + JSON.stringify(dirAfter));
    assert.equal(uninstallEntries().length, 0, '注册表残留');
    assert.equal(skillsAfter.sha256, skillsBefore.sha256, '卸载改动了 skills.json');
    assert.equal(settingsAfter.exists, true, '卸载删除了 settings.json');
    return { exit: r.code, dirRemoved: true, registryCleared: true, skillsKept: true, settingsKept: true };
  });

  save();
  const passed = checks.filter((c) => c.status === 'passed').length;
  const failed = checks.filter((c) => c.status === 'failed').length;
  log(`\nPKG-004/005 RESULT: ${failed === 0 ? 'PASS' : 'FAIL'} passed=${passed} failed=${failed}`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((e) => {
  log('FATAL ' + (e && e.stack || e));
  observations.fatal = String(e && e.stack || e);
  try { save(); } catch {}
  process.exit(1);
});
