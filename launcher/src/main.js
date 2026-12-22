'use strict';

/**
 * Llama 启动台 v2 —— 主进程
 * 负责：窗口 / 设置 / llama.exe serve 子进程生命周期 / 健康检查 / 日志 / IPC
 * 界面层（renderer）负责：聊天客户端、会话、设置抽屉；直接通过 HTTP 访问本机 llama-server
 */

const { app, BrowserWindow, ipcMain, dialog, shell, clipboard } = require('electron');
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

const DEFAULT_SETTINGS = {
  port: DEFAULT_PORT,
  modelsDir: '',
  llamaExe: '',
  ctxSize: 0, // 0 = 跟随模型默认上下文
  gpuLayers: 'auto', // auto | all | 数字
  temperature: 0.8, // 每次请求的采样温度
  systemPrompt: '',
  autoStart: true // 客户端启动时自动拉起 llama 服务
};

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
let settings = { ...DEFAULT_SETTINGS };

function sanitizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = { ...DEFAULT_SETTINGS };
  const port = Number(src.port);
  if (Number.isInteger(port) && port >= 1024 && port <= 65535) out.port = port;
  if (typeof src.modelsDir === 'string') out.modelsDir = src.modelsDir;
  if (typeof src.llamaExe === 'string') out.llamaExe = src.llamaExe;
  const ctx = Number(src.ctxSize);
  if (Number.isInteger(ctx) && ctx >= 0 && ctx <= 1048576) out.ctxSize = ctx;
  if (typeof src.gpuLayers === 'string' || typeof src.gpuLayers === 'number') {
    const g = String(src.gpuLayers).trim().toLowerCase();
    if (/^(auto|all|\d{1,4})$/.test(g)) out.gpuLayers = g;
  }
  const temp = Number(src.temperature);
  if (Number.isFinite(temp) && temp >= 0 && temp <= 2) out.temperature = Math.round(temp * 100) / 100;
  if (typeof src.systemPrompt === 'string') out.systemPrompt = src.systemPrompt.slice(0, 8000);
  if (typeof src.autoStart === 'boolean') out.autoStart = src.autoStart;
  return out;
}

function loadSettings() {
  try {
    settings = sanitizeSettings(JSON.parse(fs.readFileSync(settingsFile(), 'utf8')));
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
      pushLog(`服务已就绪 · ${baseUrl(port)}`, 'ok');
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

function buildServeArgs(port) {
  const args = ['serve', '--host', HOST, '--port', String(port)];
  const modelsDir = (settings.modelsDir || '').trim();
  if (modelsDir && fs.existsSync(modelsDir)) args.push('--models-dir', modelsDir);
  if (settings.ctxSize > 0) args.push('-c', String(settings.ctxSize));
  if (settings.gpuLayers && settings.gpuLayers !== 'auto') args.push('-ngl', String(settings.gpuLayers));
  return args;
}

async function startServer() {
  if (startingLock) return currentState();
  if (state.status === 'running' || state.status === 'starting' || state.status === 'stopping') return currentState();

  const resolved = resolveLlama();
  if (!resolved) {
    pushLog('未找到 llama.exe：请到「设置」里指定 llama.exe 的位置。', 'error');
    setState({ status: 'error', message: '未找到 llama.exe，请到设置里指定路径', url: '', pid: null });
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
    pushLog(`端口 ${port} 已被其他程序占用（HTTP ${probe.code}），请在「设置」里换一个端口。`, 'error');
    setState({ status: 'error', port, pid: null, url: '', message: `端口 ${port} 被其他程序占用`, startedAt: 0 });
    return currentState();
  }

  const args = buildServeArgs(port);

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

// 附件读取：仅接受纯文本 / 代码类文件，限制大小，避免把二进制塞进上下文
const ATTACH_MAX_FILES = 12;
const ATTACH_MAX_BYTES = 256 * 1024;
const ATTACH_EXTS = [
  'txt', 'md', 'markdown', 'json', 'csv', 'tsv', 'log', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx',
  'py', 'java', 'c', 'h', 'cpp', 'hpp', 'cs', 'go', 'rs', 'rb', 'php', 'html', 'css', 'scss',
  'xml', 'yaml', 'yml', 'ini', 'toml', 'sh', 'bat', 'ps1', 'sql'
];

function readAttachmentFile(filePath) {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error('不是文件');
  if (stat.size > ATTACH_MAX_BYTES) throw new Error(`文件超过 ${Math.round(ATTACH_MAX_BYTES / 1024)} KB 上限`);
  const buf = fs.readFileSync(filePath);
  const probe = buf.subarray(0, Math.min(buf.length, 4096));
  if (probe.includes(0)) throw new Error('仅支持纯文本文件');
  const content = buf.toString('utf8').replace(/^\uFEFF/, '');
  return { name: path.basename(filePath), size: stat.size, content };
}

function registerIpc() {
  ipcMain.handle('app:info', () => buildInfo());
  ipcMain.handle('app:copyText', (_e, text) => {
    clipboard.writeText(String(text == null ? '' : text));
    return true;
  });

  // 导出文本（对话 Markdown）：LLAMA_SAVE_TEXT_PATH 存在时直接写入用于自动化测试，否则弹系统保存框
  ipcMain.handle('app:saveText', async (_e, payload) => {
    const content = String((payload && payload.content) || '');
    const rawName = String((payload && payload.defaultName) || '对话.md');
    const safeName = rawName.replace(/[\\/:*?"<>|\r\n]/g, ' ').trim() || '对话.md';
    const forced = process.env.LLAMA_SAVE_TEXT_PATH;
    if (forced) {
      try {
        fs.writeFileSync(forced, content, 'utf8');
        return { saved: true, path: forced };
      } catch (err) {
        return { saved: false, error: err.message };
      }
    }
    try {
      const res = await dialog.showSaveDialog(win, {
        title: '导出对话为 Markdown',
        defaultPath: path.join(app.getPath('documents'), safeName),
        filters: [{ name: 'Markdown', extensions: ['md'] }]
      });
      if (res.canceled || !res.filePath) return { saved: false, canceled: true };
      fs.writeFileSync(res.filePath, content, 'utf8');
      return { saved: true, path: res.filePath };
    } catch (err) {
      return { saved: false, error: err.message };
    }
  });
  // 附件：读取本地文本 / 代码文件作为对话上下文（LLAMA_PICK_FILES 用于自动化测试注入路径列表）
  ipcMain.handle('app:pickFiles', async () => {
    try {
      let paths = [];
      const forced = process.env.LLAMA_PICK_FILES;
      if (forced) {
        try {
          const parsed = JSON.parse(forced);
          paths = Array.isArray(parsed) ? parsed : [parsed];
        } catch {
          paths = [forced];
        }
        paths = paths.map(String).filter(Boolean);
      } else {
        const res = await dialog.showOpenDialog(win, {
          title: '添加文件作为上下文',
          defaultPath: app.getPath('documents'),
          properties: ['openFile', 'multiSelections'],
          filters: [
            { name: '文本与代码', extensions: ATTACH_EXTS },
            { name: '所有文件', extensions: ['*'] }
          ]
        });
        if (res.canceled || !res.filePaths.length) return { canceled: true, files: [] };
        paths = res.filePaths;
      }
      if (!paths.length) return { canceled: true, files: [] };
      const files = [];
      const errors = [];
      for (const p of paths.slice(0, ATTACH_MAX_FILES)) {
        try {
          files.push(readAttachmentFile(p));
        } catch (err) {
          errors.push(`${path.basename(p)}：${(err && err.message) || err}`);
        }
      }
      if (!files.length && errors.length) {
        return { canceled: false, files: [], error: errors[0] };
      }
      if (files.length) {
        pushLog(`已读取 ${files.length} 个附件作为上下文：${files.map((f) => f.name).join('、')}`, 'sys');
      }
      return { canceled: false, files, errors };
    } catch (err) {
      return { canceled: false, files: [], error: (err && err.message) || String(err) };
    }
  });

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

  ipcMain.handle('llama:setPort', async (_e, value) => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1024 || n > 65535) {
      return { ok: false, message: '端口需为 1024–65535 之间的整数', info: buildInfo() };
    }
    if (n === settings.port) return { ok: true, message: '', info: buildInfo() };
    if (state.status === 'stopping') return { ok: false, message: '服务正在停止，请稍候再试', info: buildInfo() };
    if (state.external) return { ok: false, message: '当前接管的是外部 llama 服务，无法自动切换端口', info: buildInfo() };

    const wasActive = !!child && (state.status === 'running' || state.status === 'starting');
    settings.port = n;
    saveSettings();
    pushLog(`服务端口已设为 ${n}`, 'sys');
    if (wasActive) {
      pushLog('正在重启服务以应用新的端口…', 'sys');
      await restartServer();
      return { ok: true, message: `端口已改为 ${n}，服务正在重启`, info: buildInfo() };
    }
    state.port = n;
    broadcastState();
    return { ok: true, message: '端口已保存', info: buildInfo() };
  });

  // 设置抽屉里的推理参数 / 偏好：校验 → 保存 → 必要时重启服务
  ipcMain.handle('settings:update', async (_e, patch) => {
    if (!patch || typeof patch !== 'object') return { ok: false, message: '无效的设置', info: buildInfo() };
    const prev = { ...settings };
    const next = { ...settings };
    let message = '已保存';

    if ('ctxSize' in patch) {
      const n = Number(patch.ctxSize);
      if (!Number.isInteger(n) || n < 0 || n > 1048576) {
        return { ok: false, message: '上下文长度需为 0–1048576 的整数（0 = 跟随模型默认）', info: buildInfo() };
      }
      next.ctxSize = n;
      message = n > 0 ? `上下文长度已设为 ${n}` : '上下文长度已设为跟随模型默认';
    }
    if ('gpuLayers' in patch) {
      const g = String(patch.gpuLayers == null ? '' : patch.gpuLayers).trim().toLowerCase();
      if (!/^(auto|all|\d{1,4})$/.test(g)) return { ok: false, message: 'GPU 层数取值无效', info: buildInfo() };
      next.gpuLayers = g;
      message = g === 'auto' ? 'GPU 层数已设为：自动' : g === 'all' ? 'GPU 层数已设为：全部' : g === '0' ? 'GPU 层数已设为 0（纯 CPU）' : `GPU 层数已设为 ${g}`;
    }
    if ('temperature' in patch) {
      const t = Number(patch.temperature);
      if (!Number.isFinite(t) || t < 0 || t > 2) return { ok: false, message: '温度需在 0–2 之间', info: buildInfo() };
      next.temperature = Math.round(t * 100) / 100;
      message = `温度已设为 ${next.temperature.toFixed(2)}`;
    }
    if ('systemPrompt' in patch) {
      if (typeof patch.systemPrompt !== 'string') return { ok: false, message: '系统提示词格式无效', info: buildInfo() };
      if (patch.systemPrompt.length > 8000) return { ok: false, message: '系统提示词过长（最多 8000 字）', info: buildInfo() };
      next.systemPrompt = patch.systemPrompt;
      message = '系统提示词已保存';
    }
    if ('autoStart' in patch) {
      next.autoStart = !!patch.autoStart;
      message = next.autoStart ? '已开启：启动客户端时自动启动服务' : '已关闭：启动客户端时不自动启动服务';
    }

    const changed = ['ctxSize', 'gpuLayers', 'temperature', 'systemPrompt', 'autoStart'].filter((k) => next[k] !== prev[k]);
    if (!changed.length) return { ok: true, message: '', info: buildInfo() };

    const serverChanged = next.ctxSize !== prev.ctxSize || next.gpuLayers !== prev.gpuLayers;
    settings = next;
    saveSettings();
    if (serverChanged) pushLog(`推理参数已更新：ctx=${settings.ctxSize || '默认'}，GPU 层数=${settings.gpuLayers}`, 'sys');
    if (serverChanged && child) {
      pushLog('正在重启服务以应用新的推理参数…', 'sys');
      message += ' · 服务重启中';
      restartServer();
    }
    broadcastState();
    return { ok: true, message, info: buildInfo() };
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
    width: 1280,
    height: 820,
    minWidth: 1080,
    minHeight: 720,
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
// 流程：待机界面 → 打开/关闭设置抽屉 → 启动服务 → 界面反映运行中 + 模型接口可达
//      → 停止服务 → 无 llama 残留 → 再启动并在运行中退出（验证 before-quit 清理）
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
  const js = (code) => win.webContents.executeJavaScript(code);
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
    const ui = await js(`(() => {
      const img = document.querySelector('.brand-logo');
      return {
        logo: !!(img && img.complete && img.naturalWidth > 0),
        service: document.body.dataset.service || '',
        view: document.body.dataset.view || '',
        navTabs: ['navChat', 'navModels', 'navAgents'].filter((id) => !!document.getElementById(id)).length,
        hasChat: !!document.getElementById('messages'),
        hasComposer: !!document.getElementById('input'),
        hasSettings: !!document.getElementById('settingsDrawer'),
        hasEmpty: !!document.getElementById('emptyState')
      };
    })()`);
    log(`ui=${JSON.stringify(ui)}`);
    if (!ui.logo) throw new Error('brand logo failed to load');
    if (ui.service !== 'stopped' || !ui.hasChat || !ui.hasComposer || !ui.hasSettings) {
      throw new Error('renderer did not initialise');
    }
    if (ui.view !== 'chat' || ui.navTabs !== 3) throw new Error('v3 navigation not initialised');
    await shoot('-idle');
    log(`initial status=${state.status}`);

    // v3 工作区：模型
    await js(`document.getElementById('navModels').click()`);
    await sleep(320);
    const modelsView = await js(`({
      view: document.body.dataset.view,
      shown: !document.getElementById('viewModels').hidden,
      chatHidden: document.getElementById('viewChat').hidden,
      hasEmpty: !!document.getElementById('modelsEmpty'),
      hasStats: ['statDir', 'statTotal', 'statLoaded'].every((id) => !!document.getElementById(id))
    })`);
    log(`modelsView=${JSON.stringify(modelsView)}`);
    if (modelsView.view !== 'models' || !modelsView.shown || !modelsView.chatHidden || !modelsView.hasEmpty || !modelsView.hasStats) {
      throw new Error('models workspace failed to render');
    }
    await shoot('-models');

    // v3 工作区：智能体（6 个内置 + 新建弹窗开合）
    await js(`document.getElementById('navAgents').click()`);
    await sleep(320);
    const agentsView = await js(`({
      view: document.body.dataset.view,
      shown: !document.getElementById('viewAgents').hidden,
      cards: document.querySelectorAll('.agent-card').length,
      sidebarItems: document.querySelectorAll('.agent-list-item').length
    })`);
    log(`agentsView=${JSON.stringify(agentsView)}`);
    if (agentsView.view !== 'agents' || !agentsView.shown || agentsView.cards < 6 || agentsView.sidebarItems < 6) {
      throw new Error('agents workspace failed to render');
    }
    await shoot('-agents');

    await js(`document.getElementById('btnNewAgent2').click()`);
    await sleep(300);
    const modalOpen = await js(`({
      open: !document.getElementById('agentModal').hidden,
      title: document.getElementById('agentModalTitle').textContent,
      icons: document.querySelectorAll('#agentIconRow .icon-opt').length,
      focused: document.activeElement && document.activeElement.id
    })`);
    log(`agentModal=${JSON.stringify(modalOpen)}`);
    if (!modalOpen.open || modalOpen.icons < 6) throw new Error('agent modal failed to open');
    await shoot('-agent-modal');
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(260);
    const modalClosed = await js(`document.getElementById('agentModal').hidden`);
    log(`agent modal closed=${modalClosed}`);
    if (!modalClosed) throw new Error('agent modal did not close on Escape');

    // 回到对话工作区
    await js(`document.getElementById('navChat').click()`);
    await sleep(300);
    const backChat = await js(`({
      view: document.body.dataset.view,
      shown: !document.getElementById('viewChat').hidden,
      agentChip: document.getElementById('agentChipName').textContent,
      suggestions: document.querySelectorAll('.suggest-card').length
    })`);
    log(`backChat=${JSON.stringify(backChat)}`);
    if (backChat.view !== 'chat' || !backChat.shown || !backChat.agentChip || backChat.suggestions < 1) {
      throw new Error('failed to return to chat workspace');
    }

    // 设置抽屉：打开 → 字段齐全 → 截图 → Esc 关闭
    await js(`document.getElementById('btnSettings').click()`);
    await sleep(450);
    const drawer = await js(`({
      open: document.body.dataset.drawer === 'open',
      visible: document.getElementById('settingsDrawer').classList.contains('is-open'),
      fields: ['inputPort', 'valModelsDir', 'valExe', 'inputCtx', 'selectGpu', 'inputTemp', 'inputSystem', 'toggleAutoStart', 'logView'].every((id) => !!document.getElementById(id))
    })`);
    log(`drawer=${JSON.stringify(drawer)}`);
    if (!drawer.open || !drawer.visible || !drawer.fields) throw new Error('settings drawer failed to open');
    await shoot('-settings');
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(400);
    const drawerClosed = await js(`document.body.dataset.drawer !== 'open'`);
    log(`drawer closed=${drawerClosed}`);
    if (!drawerClosed) throw new Error('settings drawer did not close');

    await startServer();
    log(`start requested -> ${state.status}`);
    const t0 = Date.now();
    while (Date.now() - t0 < 30000 && state.status !== 'running' && state.status !== 'error') await sleep(200);
    log(`waited ${Date.now() - t0}ms -> status=${state.status}${state.message ? ` (${state.message})` : ''}`);
    if (state.status !== 'running') throw new Error(`service did not reach running: ${state.message}`);

    const h = await checkHealth(state.port, 2000);
    log(`health=${JSON.stringify(h)}`);
    if (!h.ok) throw new Error('health not ok');

    await sleep(1300);
    const runningUi = await js(`({
      service: document.body.dataset.service,
      models: document.body.dataset.models,
      banner: !document.getElementById('chatBanner').hidden,
      composerReady: !document.getElementById('btnSend').disabled || !!document.getElementById('input').value
    })`);
    log(`runningUi=${JSON.stringify(runningUi)}`);
    if (runningUi.service !== 'running') throw new Error('renderer not reflecting running state');

    // 渲染进程直接访问 llama-server（验证 CSP/CORS 与模型列表拉取）
    const fetchInfo = await js(`fetch('http://127.0.0.1:${state.port}/v1/models').then((r) => r.json()).then((j) => ({ ok: true, count: (j.data || []).length })).catch((e) => ({ ok: false, error: String(e) }))`);
    log(`renderer fetch /v1/models=${JSON.stringify(fetchInfo)}`);
    if (!fetchInfo.ok) throw new Error(`renderer fetch blocked: ${fetchInfo.error}`);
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

    // 启动即拉起服务（冒烟测试下由测试脚本显式控制）
    if (settings.autoStart && !IS_SMOKE) {
      setTimeout(() => {
        startServer().catch(() => {});
      }, 250);
    }
  });

  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => killChildSync());
}