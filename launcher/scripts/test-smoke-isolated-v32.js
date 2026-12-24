'use strict';
/**
 * 隔离冒烟（随 package.json 版本号自动适配，自 v3.4.0 起复用）：以 `electron . --smoke-test` 跑真实主进程生命周期，
 * 但强制使用临时 `--user-data-dir`、临时空模型目录与随机空闲端口，
 * 不读写真实 `%APPDATA%\Llama 启动台\settings.json`、不触碰 9931、不加载用户模型。
 *
 * 运行：node scripts/test-smoke-isolated-v32.js
 * 产出：qa-results/v<版本>/packaging/smoke-isolated.json 与 smoke/ 下截图 + report.txt
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const REPO = path.resolve(ROOT, '..');
const EXPECTED_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const OUT = path.join(REPO, 'qa-results', `v${EXPECTED_VERSION}`, 'packaging');
const SMOKE_DIR = path.join(OUT, 'smoke');
const ELECTRON = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const TASKKILL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
const REAL_SETTINGS = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Llama 启动台', 'settings.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    s.setTimeout(500);
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false));
    s.once('error', () => done(false));
  });
}
function fingerprint(fp) {
  if (!fs.existsSync(fp)) return { exists: false };
  const st = fs.statSync(fp);
  const hash = crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex').toUpperCase();
  return { exists: true, size: st.size, mtimeMs: Math.round(st.mtimeMs), sha256: hash };
}
function killTree(pid) {
  if (!pid) return;
  try { execFileSync(TASKKILL, ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
}

async function main() {
  fs.mkdirSync(SMOKE_DIR, { recursive: true });
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v32-smoke-'));
  const userData = path.join(base, 'userData');
  const modelsDir = path.join(base, 'models');
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(modelsDir, { recursive: true });
  const port = await getFreePort();
  const before = fingerprint(REAL_SETTINGS);
  const settings = {
    port,
    modelsDir,
    llamaExe: '',
    autoStart: false,
    closeToTray: false,
    ctxSize: 8192,
    parallelSlots: 1,
    flashAttn: 'on',
    kvCacheType: 'f16',
    gpuLayers: 'auto',
    threads: -1,
    batchSize: 2048,
    ubatchSize: 512,
    temperature: 0.7,
    topP: 0.95,
    topK: 20,
    repeatPenalty: 1.05,
    maxTokens: 512,
    thinkingLevel: 'auto',
    systemPrompt: '',
    hfRoute: 'custom',
    hfCustomMirror: 'http://127.0.0.1:9'
  };
  fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify(settings, null, 2));
  const shotBase = path.join(SMOKE_DIR, 'smoke.png');
  const reportFile = path.join(SMOKE_DIR, 'smoke.report.txt');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const started = Date.now();
  const child = spawn(ELECTRON, [ROOT, '--smoke-test', `--user-data-dir=${userData}`, `--smoke-shot=${shotBase}`], {
    cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
  child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; killTree(child.pid); }, 120000);
  const exit = await new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', (e) => resolve({ code: -1, signal: String(e && e.message) }));
  });
  clearTimeout(timer);
  if (timedOut || (child.exitCode === null && child.pid)) { await sleep(800); killTree(child.pid); }
  await sleep(700);
  const after = fingerprint(REAL_SETTINGS);
  const portStillOpen = await portOpen(port);
  const report = fs.existsSync(reportFile) ? fs.readFileSync(reportFile, 'utf8') : '';
  const outputLines = stdout.split(/\r?\n/).filter(Boolean);
  const pass = exit.code === 0 && !timedOut && /QUIT_WITH_RUNNING/.test(stdout) && report.includes('QUIT_WITH_RUNNING') && !portStillOpen && JSON.stringify(before) === JSON.stringify(after);
  const result = {
    generatedAt: new Date().toISOString(),
    script: 'scripts/test-smoke-isolated-v32.js',
    isolated: true,
    port,
    tempBaseRemoved: false,
    durationMs: Date.now() - started,
    exit,
    timedOut,
    quitWithRunning: /QUIT_WITH_RUNNING/.test(stdout) && report.includes('QUIT_WITH_RUNNING'),
    ownPortReachableAfter: portStillOpen,
    realSettingsBefore: before,
    realSettingsAfter: after,
    realSettingsUnchanged: JSON.stringify(before) === JSON.stringify(after),
    stdoutLines: outputLines,
    stderrTail: stderr.slice(-3000),
    report,
    pass
  };
  try { fs.rmSync(base, { recursive: true, force: true }); result.tempBaseRemoved = !fs.existsSync(base); } catch {}
  fs.writeFileSync(path.join(OUT, 'smoke-isolated.json'), JSON.stringify(result, null, 2));
  console.log(`ISOLATED_SMOKE: ${pass ? 'PASS' : 'FAIL'} exit=${exit.code} port=${port} portAfter=${portStillOpen} realSettingsUnchanged=${result.realSettingsUnchanged} tempRemoved=${result.tempBaseRemoved}`);
  if (!pass) {
    console.error('--- smoke stdout ---\n' + outputLines.slice(-30).join('\n'));
    console.error('--- stderr tail ---\n' + result.stderrTail);
  }
  process.exit(pass ? 0 : 1);
}

main().catch((e) => { console.error(e.stack || e); process.exit(1); });