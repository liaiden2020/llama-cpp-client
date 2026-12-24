'use strict';
/**
 * 安装版隔离冒烟（随 package.json 版本号自动适配，自 v3.4.0 起复用）：
 * 启动已安装的 `%LOCALAPPDATA%\Programs\llama-launcher\Llama 启动台.exe --smoke-test`，
 * 强制临时 `--user-data-dir`、空临时模型目录、随机 llama 端口与随机 CDP 端口；
 * 不触碰真实 settings.json / 9931 / 用户模型，同时通过 CDP 读取安装版 appVersion 与 isPackaged。
 *
 * 运行：node scripts/test-smoke-installed-v32.js [--exe=<path>]
 * 产出：qa-results/v<版本>/packaging/install/install-smoke.json、installed-*.png、installed.report.txt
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
const OUT = path.join(REPO, 'qa-results', `v${EXPECTED_VERSION}`, 'packaging', 'install');
const DEFAULT_EXE = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'llama-launcher', 'Llama 启动台.exe');
const exeArg = process.argv.find((a) => a.startsWith('--exe='));
const INSTALLED_EXE = exeArg ? exeArg.slice('--exe='.length) : DEFAULT_EXE;
const TASKKILL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
const REAL_SETTINGS = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Llama 启动台', 'settings.json');
const MODELS_DIR = 'D:\\AISHEN\\Model';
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
function fingerprintFile(fp) {
  if (!fs.existsSync(fp)) return { exists: false };
  const st = fs.statSync(fp);
  const hash = crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex').toUpperCase();
  return { exists: true, size: st.size, mtimeMs: Math.round(st.mtimeMs), sha256: hash };
}
function fingerprintModels() {
  if (!fs.existsSync(MODELS_DIR)) return { exists: false };
  const files = fs.readdirSync(MODELS_DIR, { withFileTypes: true }).filter((d) => d.isFile());
  let bytes = 0;
  for (const f of files) bytes += fs.statSync(path.join(MODELS_DIR, f.name)).size;
  return { exists: true, count: files.length, bytes };
}
function killTree(pid) {
  if (!pid) return;
  try { execFileSync(TASKKILL, ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
}

async function cdpProbe(cdpPort, deadlineMs) {
  const sleepLocal = (ms) => new Promise((r) => setTimeout(r, ms));
  while (Date.now() < deadlineMs) {
    let list = null;
    try {
      const r = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
      if (r.ok) list = await r.json();
    } catch {}
    const page = Array.isArray(list) && list.find((x) => x.type === 'page' && x.webSocketDebuggerUrl);
    if (page) {
      try {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
        const expr = `(async () => {
          try {
            const info = await window.launcher.info();
            return {
              appVersion: info && info.appVersion,
              isPackaged: info && info.isPackaged,
              llama: info && info.llama && { exe: info.llama.exe, source: info.llama.source, version: info.llama.version, tag: info.llama.tag },
              state: info && info.state && info.state.status,
              models: info && Array.isArray(info.models) ? info.models.length : null,
              about: (document.getElementById('aboutVersion') || {}).textContent || '',
              about2: (document.getElementById('aboutVersion2') || {}).textContent || ''
            };
          } catch (e) { return { error: String(e && e.stack || e) }; }
        })()`;
        const result = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('CDP eval timeout')), 5000);
          ws.onmessage = (ev) => {
            try {
              const msg = JSON.parse(String(ev.data));
              if (msg.id === 1) { clearTimeout(timer); resolve(msg); }
            } catch {}
          };
          ws.onerror = (e) => { clearTimeout(timer); reject(e); };
          ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true } }));
        });
        try { ws.close(); } catch {}
        const val = result && result.result && result.result.result && result.result.result.value;
        if (val && (val.about || val.appVersion)) return val;
      } catch {}
    }
    await sleepLocal(250);
  }
  return null;
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  if (!fs.existsSync(INSTALLED_EXE)) { console.error('安装版不存在: ' + INSTALLED_EXE); process.exit(2); }
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v32-inst-smoke-'));
  const userData = path.join(base, 'userData');
  const modelsDir = path.join(base, 'models');
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(modelsDir, { recursive: true });
  const llamaPort = await getFreePort();
  const cdpPort = await getFreePort();
  const settingsBefore = fingerprintFile(REAL_SETTINGS);
  const modelsBefore = fingerprintModels();
  const settings = {
    port: llamaPort, modelsDir, llamaExe: '', autoStart: false, closeToTray: false,
    ctxSize: 16384, parallelSlots: 1, flashAttn: 'on', kvCacheType: 'f16', gpuLayers: 'auto',
    threads: -1, batchSize: 2048, ubatchSize: 512, temperature: 0.7, topP: 0.95, topK: 20,
    repeatPenalty: 1.05, maxTokens: 2048, thinkingLevel: 'auto', systemPrompt: '',
    hfRoute: 'custom', hfCustomMirror: 'http://127.0.0.1:9'
  };
  fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify(settings, null, 2));
  const shotBase = path.join(OUT, 'installed.png');
  const reportFile = path.join(OUT, 'installed.report.txt');
  const started = Date.now();
  const child = spawn(INSTALLED_EXE, [
    '--smoke-test', `--user-data-dir=${userData}`, `--smoke-shot=${shotBase}`, `--remote-debugging-port=${cdpPort}`
  ], { cwd: path.dirname(INSTALLED_EXE), env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
  child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
  const probePromise = cdpProbe(cdpPort, Date.now() + 45000);
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; killTree(child.pid); }, 120000);
  const exit = await new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', (e) => resolve({ code: -1, signal: String(e && e.message) }));
  });
  clearTimeout(timer);
  if (timedOut || (child.exitCode === null && child.pid)) { await sleep(800); killTree(child.pid); }
  const cdp = await Promise.race([probePromise, sleep(2000).then(() => null)]);
  await sleep(700);
  const settingsAfter = fingerprintFile(REAL_SETTINGS);
  const modelsAfter = fingerprintModels();
  const llamaPortOpen = await portOpen(llamaPort);
  const cdpPortOpen = await portOpen(cdpPort);
  const report = fs.existsSync(reportFile) ? fs.readFileSync(reportFile, 'utf8') : '';
  const outputLines = stdout.split(/\r?\n/).filter(Boolean);
  const quitWithRunning = /QUIT_WITH_RUNNING/.test(stdout) && report.includes('QUIT_WITH_RUNNING');
  const versionOk = !!(cdp && cdp.appVersion === EXPECTED_VERSION && cdp.isPackaged === true &&
    String(cdp.about).includes(EXPECTED_VERSION) && String(cdp.about2).includes(EXPECTED_VERSION));
  const pass = exit.code === 0 && !timedOut && quitWithRunning && !llamaPortOpen && !cdpPortOpen && versionOk &&
    JSON.stringify(settingsBefore) === JSON.stringify(settingsAfter) &&
    JSON.stringify(modelsBefore) === JSON.stringify(modelsAfter);
  const result = {
    generatedAt: new Date().toISOString(),
    script: 'scripts/test-smoke-installed-v32.js',
    exe: INSTALLED_EXE,
    exeVersionInfo: (() => { try { const st = fs.statSync(INSTALLED_EXE); return { size: st.size, mtimeMs: Math.round(st.mtimeMs) }; } catch { return null; } })(),
    isolated: true,
    llamaPort, cdpPort,
    durationMs: Date.now() - started,
    exit, timedOut,
    quitWithRunning,
    llamaPortReachableAfter: llamaPortOpen,
    cdpPortReachableAfter: cdpPortOpen,
    cdpProbe: cdp,
    versionOk,
    realSettingsBefore: settingsBefore,
    realSettingsAfter: settingsAfter,
    realSettingsUnchanged: JSON.stringify(settingsBefore) === JSON.stringify(settingsAfter),
    modelsBefore, modelsAfter,
    modelsUnchanged: JSON.stringify(modelsBefore) === JSON.stringify(modelsAfter),
    stdoutLines: outputLines,
    stderrTail: stderr.slice(-3000),
    report,
    pass
  };
  try { fs.rmSync(base, { recursive: true, force: true }); result.tempBaseRemoved = !fs.existsSync(base); } catch {}
  if (!pass && result.tempBaseRemoved === undefined) result.tempBaseRemoved = false;
  fs.writeFileSync(path.join(OUT, 'install-smoke.json'), JSON.stringify(result, null, 2));
  console.log(`INSTALLED_SMOKE: ${pass ? 'PASS' : 'FAIL'} exit=${exit.code} version=${cdp && cdp.appVersion} packaged=${cdp && cdp.isPackaged} about=${cdp && cdp.about} portAfter=${llamaPortOpen} realSettingsUnchanged=${result.realSettingsUnchanged} tempRemoved=${result.tempBaseRemoved}`);
  if (!pass) {
    console.error('cdpProbe=' + JSON.stringify(cdp));
    console.error('--- stdout tail ---\n' + outputLines.slice(-25).join('\n'));
    console.error('--- stderr tail ---\n' + result.stderrTail);
  }
  process.exit(pass ? 0 : 1);
}

main().catch((e) => { console.error(e.stack || e); process.exit(1); });