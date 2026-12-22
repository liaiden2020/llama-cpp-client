'use strict';

/**
 * Llama 启动台 —— 主进程
 * 负责：窗口 / 设置 / llama.exe serve 子进程生命周期 / 健康检查 / 日志 / IPC
 */

const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { spawn, execFile, execFileSync } = require('node:child_process');

const APP_NAME = 'Llama 启动台';
const HOST = '127.0.0.1';
const DEFAULT_PORT = 9931;
const MAX_LOG_LINES = 1500;
const IS_SMOKE = process.argv.includes('--smoke-test');

let win = null;
let child = null;
let healthTimer = null;
let healthFails = 0;
let startingLock = false;
let llamaVersion = '';
let logBuffer = [];
let logFile = '';

// ---------------------------------------------------------------------------
// 设置
// ---------------------------------------------------------------------------

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
let settings = { port: DEFAULT_PORT, modelsDir: '', llamaExe: '' };

function loadSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    const port = Number(raw.port);
    settings = {
      port: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : DEFAULT_PORT,
      modelsDir: typeof raw.modelsDir === 'string' ? raw.modelsDir : '',
      llamaExe: typeof raw.llamaExe === 'string' ? raw.llamaExe : ''
    };
  } catch {
    /* 首次运行没有设置文件 */
  }
}

function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2), 'utf8');
  } catch (err) {
    pushLog(`保存设置失败：${err.message}`, 'warn');
  }
}

// ---------------------------------------------------------------------------
// 运行状态
// ---------------------------------------------------------------------------

const state = {
  status: 'stopped', // stopped | starting | running | stopping | error
  port: DEFAULT_PORT,
  pid: null,
  external: false,
  url: '',
  message: '',
  startedAt: 0
};

function currentState() {
  return { ...state, canStop: !!child, llamaVersion };
}

function broadcastState() {
  if (win && !win.isDestroyed()) win.webContents.send('llama:state', currentState());
}

function setState(patch) {
  Object.assign(state, patch);
  broadcastState();
}

const baseUrl = (port) => `http://${HOST}:${port}`;

// ---------------------------------------------------------------------------
// 日志
// ---------------------------------------------------------------------------

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const stripAnsi = (s) => String(s).replace(ANSI_RE, '');

function ensureLogFile() {
  if (logFile) return;
  try {
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    logFile = path.join(dir, 'llama-server.log');
    try {
      if (fs.statSync(logFile).size > 4 * 1024 * 1024) fs.renameSync(logFile, `${logFile}.old`);
    } catch {
      /* 文件还不存在 */
    }
  } catch {
    /* 写不了日志文件也不影响主流程 */
  }
}

function pushLog(line, level = 'info') {
  const entry = { time: Date.now(), line: String(line), level };
  logBuffer.push(entry);
  if (logBuffer.length > MAX_LOG_LINES) logBuffer.splice(0, logBuffer.length - MAX_LOG_LINES);
  if (win && !win.isDestroyed()) win.webContents.send('llama:log', entry);
  ensureLogFile();
  if (logFile) {
    try {
      const t = new Date(entry.time).toLocaleTimeString('zh-CN', { hour12: false });
      fs.appendFileSync(logFile, `[${t}] ${entry.line}\n`, 'utf8');
    } catch {
      /* 忽略 */
    }
  }
}

function classifyLlamaLine(line) {
  if (/\sE\s|\berror\b|\bfailed\b|\bfatal\b|exception/i.test(line)) return 'error';
  if (/\sW\s|\bwarn(ing)?\b/i.test(line)) return 'warn';
  return 'info';
}

/** 把可读流按行切开（兼容 \r\n、\n、\r 进度行） */
function attachLineReader(stream, onLine) {
  if (!stream) return;
  let rest = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    rest += chunk;
    let m;
    while ((m = /\r\n|\n|\r/.exec(rest)) !== null) {
      const line = stripAnsi(rest.slice(0, m.index)).replace(/\s+$/, '');
      rest = rest.slice(m.index + m[0].length);
      if (line) onLine(line);
    }
    if (rest.length > 16384) {
      onLine(stripAnsi(rest).slice(0, 2000));
      rest = '';
    }
  });
  stream.on('end', () => {
    const tail = stripAnsi(rest).trim();
    if (tail) onLine(tail);
    rest = '';
  });
}

// ---------------------------------------------------------------------------
// llama.exe 定位 / 版本
// ---------------------------------------------------------------------------

function llamaCandidates() {
  const list = [];
  if (settings.llamaExe) list.push({ exe: settings.llamaExe, source: 'custom' });
  if (app.isPackaged) {
    list.push({ exe: path.join(process.resourcesPath, 'llama', 'llama.exe'), source: 'bundled' });
  } else {
    list.push({ exe: path.join(__dirname, '..', 'vendor', 'llama', 'llama.exe'), source: 'bundled' });
    list.push({ exe: path.join(__dirname, '..', '..', 'llama.exe'), source: 'bundled' });
  }
  return list;
}

function resolveLlama() {
  for (const c of llamaCandidates()) {
    try {
      if (c.exe && fs.existsSync(c.exe)) return c;
    } catch {
      /* 忽略无效路径 */
    }
  }
  return null;
}

function probeLlamaVersion(exe) {
  return new Promise((resolve) => {
    try {
      execFile(exe, ['--version'], { cwd: path.dirname(exe), windowsHide: true, timeout: 8000 }, (err, stdout, stderr) => {
        const text = `${stdout || ''}\n${stderr || ''}`;
        const m = text.match(/version:\s*(.+)/i);
        resolve(m ? m[1].trim() : '');
      });
    } catch {
      resolve('');
    }
  });
}

function buildTag(versionText) {
  const m = /build\s*(\d+)/i.exec(versionText || '');
  if (m) return `b${m[1]}`;
  return versionText ? versionText.split(/\s+/)[0] : '';
}

// ---------------------------------------------------------------------------
// 模型目录
// ---------------------------------------------------------------------------

function scanModels() {
  const dir = (settings.modelsDir || '').trim();
  if (!dir) return { dir: '', exists: false, files: [] };
  if (!fs.existsSync(dir)) return { dir, exists: false, files: [] };
  let files = [];
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    files = entries
      .filter((e) => e.isFile() && /\.gguf$/i.test(e.name))
      .map((e) => {
        let size = 0;
        try {
          size = fs.statSync(path.join(dir, e.name)).size;
        } catch {
          /* 忽略 */
        }
        return { name: e.name, size };
      })
      .sort((a, b) => b.size - a.size);
  } catch {
    /* 目录不可读 */
  }
  return { dir, exists: true, files };
}

// ---------------------------------------------------------------------------
// 健康检查
// ---------------------------------------------------------------------------

function checkHealth(port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const req = http.get({ host: HOST, port, path: '/health', timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        if (body.length < 2048) body += c;
      });
      res.on('end', () => {
        let status = '';
        try {
          status = JSON.parse(body).status || '';
        } catch {
          /* 非 JSON */
        }
        resolve({
          reachable: true,
          code: res.statusCode,
          ok: res.statusCode === 200 && status === 'ok',
          status
        });
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ reachable: false, code: 0, ok: false, status: 'timeout' });
    });
    req.on('error', () => resolve({ reachable: false, code: 0, ok: false, status: 'down' }));
  });
}

function stopHealthLoop() {
  if (healthTimer) {
    clearInterval(healthTimer);
    healthTimer = null;
  }
  healthFails = 0;
}

function startHealthLoop() {
  stopHealthLoop();
  healthTimer = setInterval(async () => {
    if (state.status !== 'starting' && state.status !== 'running') {
      stopHealthLoop();
      return;
    }
    const port = state.port || DEFAULT_PORT;
    const h = await checkHealth(port, 1200);
    if (state.status === 'starting' && h.ok) {
      setState({
        status: 'running',
        startedAt: Date.now(),
        message: state.external ? state.message : '服务已就绪',
        url: baseUrl(port)
      });
      pushLog(`服务已就绪 · ${baseUrl(port)} · 点击「打开 WebUI」开始使用`, 'ok');
      healthFails = 0;
    } else if (state.status === 'running') {
      if (h.ok) {
        healthFails = 0;
      } else {
        healthFails += 1;
        if (healthFails >= 4 && state.external) {
          stopHealthLoop();
          pushLog('外部 llama 服务已失去响应，状态恢复为待机。', 'warn');
          setState({ status: 'stopped', external: false, url: '', message: '', pid: null, startedAt: 0 });
        }
      }
    }
  }, 700);
}

// ---------------------------------------------------------------------------
// 启动 / 停止 / 重启
// ---------------------------------------------------------------------------

async function startServer() {
  if (startingLock) return currentState();
  if (state.status === 'running' || state.status === 'starting' || state.status === 'stopping') return currentState();

  const resolved = resolveLlama();
  if (!resolved) {
    pushLog('未找到 llama.exe：请点击「更换…」指定 llama.exe 的位置。', 'error');
    setState({ status: 'error', message: '未找到 llama.exe，请指定路径', url: '', pid: null });
    return currentState();
  }

  const port = settings.port || DEFAULT_PORT;

  // 端口上是否已经有 llama 服务（上次启动的残留或手动起的）
  const probe = await checkHealth(port, 700);
  if (probe.ok || (probe.reachable && /loading/i.test(probe.status || ''))) {
    setState({
      status: 'running',
      external: true,
      port,
      pid: null,
      url: baseUrl(port),
      startedAt: Date.now(),
      message: `检测到 ${port} 端口已有 llama 服务，已直接接管`
    });
    pushLog(`检测到 ${baseUrl(port)} 已有 llama 服务在运行（非本客户端启动），直接接管。`, 'info');
    startHealthLoop();
    return currentState();
  }
  if (probe.reachable) {
    pushLog(`端口 ${port} 已被其他程序占用（HTTP ${probe.code}），请在「服务配置」里换一个端口。`, 'error');
    setState({ status: 'error', port, pid: null, url: '', message: `端口 ${port} 被其他程序占用`, startedAt: 0 });
    return currentState();
  }

  const args = ['serve', '--host', HOST, '--port', String(port)];
  const modelsDir = (settings.modelsDir || '').trim();
  if (modelsDir && fs.existsSync(modelsDir)) args.push('--models-dir', modelsDir);

  startingLock = true;
  setState({
    status: 'starting',
    external: false,
    port,
    pid: null,
    url: baseUrl(port),
    message: '正在拉起 llama 服务…',
    startedAt: 0
  });
  pushLog(`$ "${resolved.exe}" ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`, 'cmd');

  let proc;
  try {
    proc = spawn(resolved.exe, args, {
      cwd: path.dirname(resolved.exe),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (err) {
    startingLock = false;
    pushLog(`启动失败：${err.message}`, 'error');
    setState({ status: 'error', message: '无法创建 llama 进程', url: '', pid: null });
    return currentState();
  }

  child = proc;
  setState({ pid: proc.pid });
  pushLog(`已创建进程 PID ${proc.pid}，等待服务就绪…`, 'sys');

  attachLineReader(proc.stdout, (line) => pushLog(line, classifyLlamaLine(line)));
  attachLineReader(proc.stderr, (line) => pushLog(line, classifyLlamaLine(line)));

  proc.on('error', (err) => {
    pushLog(`进程错误：${err.message}`, 'error');
  });

  proc.on('exit', (code, signal) => {
    startingLock = false;
    if (child === proc) child = null;
    stopHealthLoop();
    if (state.status === 'stopping') {
      pushLog('服务已停止。', 'sys');
      setState({ status: 'stopped', pid: null, external: false, url: '', message: '', startedAt: 0 });
    } else if (state.status === 'starting' || state.status === 'running') {
      const why = code !== null && code !== undefined ? `退出码 ${code}` : signal ? `信号 ${signal}` : '未知原因';
      pushLog(`llama 进程意外退出（${why}）。`, 'error');
      setState({
        status: 'error',
        pid: null,
        url: '',
        message: `服务意外退出（${why}）`,
        startedAt: 0
      });
    }
  });

  startHealthLoop();
  return currentState();
}

function stopServer() {
  if (!child) {
    if (state.external) {
      pushLog('当前运行的是外部 llama 服务，本客户端不负责停止它。', 'warn');
    } else if (state.status === 'error' || state.status === 'stopped') {
      setState({ status: 'stopped', message: '', url: '', pid: null, external: false, startedAt: 0 });
    }
    return currentState();
  }
  if (state.status === 'stopping') return currentState();

  const pid = child.pid;
  setState({ status: 'stopping', message: '正在停止服务…' });
  pushLog(`正在停止服务（PID ${pid}）…`, 'sys');

  try {
    execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
  } catch {
    try {
      child.kill();
    } catch {
      /* 忽略 */
    }
  }

  // 兜底：万一 exit 事件没有到达
  setTimeout(() => {
    if (state.status === 'stopping') {
      if (child) {
        try {
          child.kill();
        } catch {
          /* 忽略 */
        }
        child = null;
      }
      stopHealthLoop();
      setState({ status: 'stopped', pid: null, external: false, url: '', message: '', startedAt: 0 });
    }
  }, 6000);

  return currentState();
}

function waitForStatus(target, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const timer = setInterval(() => {
      if (state.status === target || Date.now() - t0 > timeoutMs) {
        clearInterval(timer);
        resolve(state.status === target);
      }
    }, 120);
  });
}

async function restartServer() {
  if (child) {
    stopServer();
    await waitForStatus('stopped', 8000);
  }
  return startServer();
}

function killChildSync() {
  if (!child) return;
  try {
    execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } catch {
    /* 进程可能已退出 */
  }
  child = null;
}

// ---------------------------------------------------------------------------
// 汇总信息
// ---------------------------------------------------------------------------

function buildInfo() {
  const r = resolveLlama();
  return {
    appName: APP_NAME,
    appVersion: app.getVersion(),
    isPackaged: app.isPackaged,
    settings: { ...settings },
    state: currentState(),
    llama: r ? { exe: r.exe, dir: path.dirname(r.exe), source: r.source, version: llamaVersion, tag: buildTag(llamaVersion) } : null,
    models: scanModels(),
    logs: logBuffer
  };
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

function registerIpc() {
  ipcMain.handle('app:info', () => buildInfo());
  ipcMain.handle('llama:start', () => startServer());
  ipcMain.handle('llama:stop', () => stopServer());
  ipcMain.handle('llama:restart', () => restartServer());

  ipcMain.handle('llama:clearLogs', () => {
    logBuffer = [];
    if (win && !win.isDestroyed()) win.webContents.send('llama:logs-cleared');
    return true;
  });

  ipcMain.handle('llama:openWebui', () => {
    const url = state.status === 'running' && state.url ? state.url : baseUrl(settings.port);
    shell.openExternal(url);
    return url;
  });

  ipcMain.handle('llama:openModelsDir', () => {
    let dir = (settings.modelsDir || '').trim();
    if (!dir) dir = path.join(app.getPath('documents'), 'LlamaModels');
    try {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    } catch {
      /* 忽略 */
    }
    shell.openPath(dir);
    return dir;
  });

  ipcMain.handle('llama:revealExe', () => {
    const r = resolveLlama();
    if (r) shell.showItemInFolder(r.exe);
    return !!r;
  });

  ipcMain.handle('llama:scanModels', () => scanModels());

  ipcMain.handle('llama:pickModelsDir', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: '选择模型目录（存放 .gguf 模型文件）',
      defaultPath: settings.modelsDir || app.getPath('documents'),
      properties: ['openDirectory', 'createDirectory']
    });
    if (res.canceled || !res.filePaths.length) return null;
    settings.modelsDir = res.filePaths[0];
    saveSettings();
    pushLog(`模型目录已设为：${settings.modelsDir}`, 'sys');
    if (child) {
      pushLog('正在重启服务以应用新的模型目录…', 'sys');
      restartServer();
    }
    return { info: buildInfo() };
  });

  ipcMain.handle('llama:pickExe', async () => {
    const r = resolveLlama();
    const res = await dialog.showOpenDialog(win, {
      title: '选择 llama.exe',
      defaultPath: r ? path.dirname(r.exe) : app.getPath('documents'),
      properties: ['openFile'],
      filters: [{ name: 'llama.cpp 启动程序', extensions: ['exe'] }]
    });
    if (res.canceled || !res.filePaths.length) return null;
    settings.llamaExe = res.filePaths[0];
    saveSettings();
    llamaVersion = await probeLlamaVersion(settings.llamaExe);
    pushLog(`llama.exe 已设为：${settings.llamaExe}`, 'sys');
    if (child) {
      pushLog('正在重启服务以应用新的 llama.exe…', 'sys');
      restartServer();
    }
    return { info: buildInfo() };
  });

  ipcMain.handle('llama:setPort', (e, value) => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1024 || n > 65535) {
      return { ok: false, message: '端口需为 1024–65535 之间的整数', info: buildInfo() };
    }
    if (n === settings.port) return { ok: true, message: '', info: buildInfo() };
    if (state.status === 'running' || state.status === 'starting' || state.status === 'stopping') {
      return { ok: false, message: '服务运行中，请先停止服务再修改端口', info: buildInfo() };
    }
    settings.port = n;
    saveSettings();
    state.port = n;
    pushLog(`服务端口已设为 ${n}`, 'sys');
    broadcastState();
    return { ok: true, message: '端口已保存', info: buildInfo() };
  });

  // 窗口控制
  ipcMain.handle('win:minimize', () => win && win.minimize());
  ipcMain.handle('win:maximize', () => {
    if (!win) return false;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
    return win.isMaximized();
  });
  ipcMain.handle('win:close', () => win && win.close());
}

// ---------------------------------------------------------------------------
// 窗口
// ---------------------------------------------------------------------------

function createWindow() {
  const iconPath = path.join(__dirname, 'assets', 'icon.ico');
  win = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 1020,
    minHeight: 700,
    show: false,
    frame: false,
    backgroundColor: '#0c0f12',
    title: APP_NAME,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });
  win.setMenu(null);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  win.once('ready-to-show', () => {
    win.show();
    if (IS_SMOKE) runSmokeTest();
  });
  win.on('closed', () => {
    win = null;
  });
  win.on('maximize', () => win && win.webContents.send('win:maximized', true));
  win.on('unmaximize', () => win && win.webContents.send('win:maximized', false));

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) {
      e.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    }
  });
}

// ---------------------------------------------------------------------------
// 冒烟测试：electron . --smoke-test [--smoke-shot=<png>]
// ---------------------------------------------------------------------------

async function runSmokeTest() {
  const shotArg = process.argv.find((a) => a.startsWith('--smoke-shot='));
  const shotPath = shotArg ? shotArg.slice('--smoke-shot='.length) : '';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const report = [];
  const log = (m) => {
    report.push(m);
    console.log('[smoke]', m);
  };
  const shoot = async (suffix) => {
    if (!shotPath) return;
    try {
      const img = await win.webContents.capturePage();
      fs.writeFileSync(shotPath.replace(/\.png$/i, `${suffix}.png`), img.toPNG());
      log(`captured ${suffix}`);
    } catch (err) {
      log(`capture failed: ${err.message}`);
    }
  };

  try {
    await sleep(1200);
    const ui = await win.webContents.executeJavaScript(`(() => {
      const img = document.querySelector('.brand-logo');
      const hero = document.getElementById('heroPanel');
      return {
        logo: !!(img && img.complete && img.naturalWidth > 0),
        status: hero ? hero.dataset.status : '',
        title: (document.getElementById('heroTitle') || {}).textContent || ''
      };
    })()`);
    log(`ui=${JSON.stringify(ui)}`);
    if (!ui.logo) throw new Error('brand logo failed to load');
    if (ui.status !== 'stopped' || !ui.title) throw new Error('renderer did not initialise');
    await shoot('-idle');
    log(`initial status=${state.status}`);

    await startServer();
    log(`start requested -> ${state.status}`);
    const t0 = Date.now();
    while (Date.now() - t0 < 30000 && state.status !== 'running' && state.status !== 'error') await sleep(200);
    log(`waited ${Date.now() - t0}ms -> status=${state.status}${state.message ? ` (${state.message})` : ''}`);
    if (state.status !== 'running') throw new Error(`service did not reach running: ${state.message}`);

    const h = await checkHealth(state.port, 2000);
    log(`health=${JSON.stringify(h)}`);
    if (!h.ok) throw new Error('health not ok');

    await sleep(900);
    await shoot('-running');

    stopServer();
    const t1 = Date.now();
    while (Date.now() - t1 < 12000 && state.status !== 'stopped') await sleep(150);
    log(`stop waited ${Date.now() - t1}ms -> status=${state.status}`);
    if (state.status !== 'stopped') throw new Error('stop failed');
    await sleep(400);
    await shoot('-stopped');

    const leftover = execFileSync('tasklist', ['/FI', 'IMAGENAME eq llama.exe', '/NH'], { encoding: 'utf8', windowsHide: true });
    const hasLeftover = /llama\.exe/i.test(leftover);
    log(`leftover llama.exe=${hasLeftover}`);
    if (hasLeftover) throw new Error('llama.exe still alive after stop');

    // 再启动一次，然后「服务运行中直接退出」：before-quit 必须清理子进程
    await startServer();
    const t2 = Date.now();
    while (Date.now() - t2 < 30000 && state.status !== 'running' && state.status !== 'error') await sleep(200);
    log(`quit-test restart -> status=${state.status}`);
    if (state.status !== 'running') throw new Error('restart for quit-test failed');

    if (shotPath) fs.writeFileSync(shotPath.replace(/\.png$/i, '.report.txt'), `${report.join('\n')}\nQUIT_WITH_RUNNING\n`, 'utf8');
    log('QUIT_WITH_RUNNING');
    app.quit();
  } catch (err) {
    log(`SMOKE_FAIL ${err.message}`);
    if (shotPath) {
      try {
        await shoot('-fail');
        fs.writeFileSync(shotPath.replace(/\.png$/i, '.report.txt'), `${report.join('\n')}\n`, 'utf8');
      } catch {
        /* 忽略 */
      }
    }
    killChildSync();
    app.exit(1);
  }
}

// ---------------------------------------------------------------------------
// 应用生命周期
// ---------------------------------------------------------------------------

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });

  app.whenReady().then(async () => {
    loadSettings();
    state.port = settings.port;
    const r = resolveLlama();
    if (r) llamaVersion = await probeLlamaVersion(r.exe);
    registerIpc();
    createWindow();
  });

  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => killChildSync());
}