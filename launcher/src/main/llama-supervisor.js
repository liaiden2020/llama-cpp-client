'use strict';

/**
 * llama 服务进程监控（v4.8.0 架构 P2a，自 main.js 纯搬移）
 *
 * 负责：llama.exe 定位 / 版本探测 / serve 参数与 models-preset / 状态机 / `/health` 轮询 /
 *       启动·停止·重启 / 进程树清理 / 子进程日志行分类与 mlock 回退识别。
 * 纯 Node 模块：不 require electron，全部环境相关依赖由 deps 注入（单测可传假子进程 + 假 /health + 假计时器）。
 *
 * deps：
 *   fs / path / http / spawn / execFile / execFileSync   可注入（默认 node 内置）
 *   HOST / DEFAULT_PORT                                  默认 '127.0.0.1' / 9931
 *   isPackaged / resourcesPath / baseDir / env           exe 候选路径上下文（baseDir 默认 src/，与 main.js 的 __dirname 一致）
 *   getSettings()                                        实时读取设置对象
 *   scanModels()                                         供 resolveEffectiveCtxSize / models-preset 使用
 *   getUserDataDir()                                     models-preset.ini 落盘目录
 *   pushLog(line, level)                                 写入主进程日志缓冲/推送渲染层
 *   onStateChange()                                      每次 setState 后回调（main.js 用来 broadcastState）
 *   onLockFallback(payload)                              mlock 回退提示（main.js 用来推 llama:lock-fallback）
 *   timers                                               { setInterval, clearInterval, setTimeout, clearTimeout, now }
 */

const nodeFs = require('node:fs');
const nodePath = require('node:path');
const nodeHttp = require('node:http');
const nodeCp = require('node:child_process');
const { discoverMmprojFiles, buildModelsPresetIni } = require('./models-preset');

// ---------------------------------------------------------------------------
// 日志行处理（自 main.js 原样搬移）
// ---------------------------------------------------------------------------

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const stripAnsi = (s) => String(s).replace(ANSI_RE, '');

// v3.6.3：mmap+mlock 内存不足时 llama.cpp（src/llama-mmap.cpp raw_lock/grow_to）会锁定失败并置 failed_already，自动退回普通 mmap，不中断服务。
// 真实日志有三种形态：① 第 2 次 VirtualLock 仍失败 →「warning: failed to VirtualLock N-byte buffer …」；
// ② 首次 VirtualLock 失败后调大工作集也失败 →「warning: SetProcessWorkingSetSize failed: …」（真机复现于内存被占用 16GB 时）；
// ③「warning: GetProcessWorkingSetSize failed: …」。三者都表示 mlock 未生效，统一识别。
// 每个服务进程只提示一次：补一条中文警告日志 + 通知渲染层弹一次提示（不打断对话）。
const LOCK_FALLBACK_RE = /failed to VirtualLock|(?:Get|Set)ProcessWorkingSetSize failed/i;
const LOCK_FALLBACK_HINT =
  '⚠ 内存不足：模型未能全部锁定在物理内存（mmap+mlock 已自动回退为普通 mmap，服务不会中断），生成速度可能下降。建议关闭占用内存的大程序后重启服务，或在「运行参数 → 模型载入方式」临时改用「仅内存映射（mmap）」以消除该警告。';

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

function buildTag(versionText) {
  const m = /build\s*(\d+)/i.exec(versionText || '');
  if (m) return `b${m[1]}`;
  return versionText ? versionText.split(/\s+/)[0] : '';
}

// ---------------------------------------------------------------------------

function createLlamaSupervisor(deps = {}) {
  const fs = deps.fs || nodeFs;
  const path = deps.path || nodePath;
  const http = deps.http || nodeHttp;
  const spawn = deps.spawn || nodeCp.spawn;
  const execFile = deps.execFile || nodeCp.execFile;
  const execFileSync = deps.execFileSync || nodeCp.execFileSync;
  const HOST = deps.HOST || '127.0.0.1';
  const DEFAULT_PORT = deps.DEFAULT_PORT || 9931;
  const baseDir = deps.baseDir || path.resolve(__dirname, '..'); // 等价于 main.js 的 __dirname（src/）
  const env = deps.env || process.env;
  const timers = deps.timers || {
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (t) => clearInterval(t),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (t) => clearTimeout(t),
    now: () => Date.now()
  };
  const getSettings = deps.getSettings || (() => ({}));
  const scanModels = deps.scanModels || (() => ({ groups: [] }));
  const getUserDataDir = deps.getUserDataDir || (() => require('node:os').tmpdir());
  const pushLog = deps.pushLog || (() => {});
  const onStateChange = deps.onStateChange || (() => {});
  const onLockFallback = deps.onLockFallback || (() => {});
  const isPackaged = () => !!(typeof deps.isPackaged === 'function' ? deps.isPackaged() : deps.isPackaged);
  const resourcesPath = () => (typeof deps.resourcesPath === 'function' ? deps.resourcesPath() : deps.resourcesPath) || '';

  // -------------------------------------------------------------------------
  // 运行状态（state 对象对外暴露且原地修改，main.js 持有同一引用）
  // -------------------------------------------------------------------------
  const state = {
    status: 'stopped', // stopped | starting | running | stopping | error
    port: DEFAULT_PORT,
    pid: null,
    external: false,
    url: '',
    message: '',
    startedAt: 0
  };

  let child = null;
  let healthTimer = null;
  let healthFails = 0;
  let startingLock = false;
  let llamaVersion = '';
  let lockFallbackNotified = false;

  const baseUrl = (port) => `http://${HOST}:${port}`;

  function currentState() {
    return { ...state, canStop: !!child, llamaVersion };
  }

  function setState(patch) {
    Object.assign(state, patch);
    onStateChange();
  }

  // -------------------------------------------------------------------------
  // llama.exe 定位 / 版本
  // -------------------------------------------------------------------------

  function llamaCandidates() {
    const s = getSettings() || {};
    const list = [];
    if (s.llamaExe) list.push({ exe: s.llamaExe, source: 'custom' });
    // v3.7：可通过环境变量指定内置引擎目录（便携部署 / 自动化测试隔离用），优先于默认内置路径
    if (env.LLAMA_LAUNCHER_ENGINE_DIR) {
      list.push({ exe: path.join(env.LLAMA_LAUNCHER_ENGINE_DIR, 'llama.exe'), source: 'bundled' });
    }
    if (isPackaged()) {
      list.push({ exe: path.join(resourcesPath(), 'llama', 'llama.exe'), source: 'bundled' });
    } else {
      list.push({ exe: path.join(baseDir, '..', 'vendor', 'llama', 'llama.exe'), source: 'bundled' });
      list.push({ exe: path.join(baseDir, '..', '..', 'llama.exe'), source: 'bundled' });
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
          // 非零退出视为探测失败，避免异常 exe 仅凭输出一行文字被当正常引擎
          resolve(m && !err ? m[1].trim() : '');
        });
      } catch {
        resolve('');
      }
    });
  }

  // -------------------------------------------------------------------------
  // 健康检查
  // -------------------------------------------------------------------------

  function checkHealth(port, timeoutMs = 1200) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (v) => {
        if (!settled) {
          settled = true;
          resolve(v);
        }
      };
      try {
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
            done({
              reachable: true,
              code: res.statusCode,
              ok: res.statusCode === 200 && status === 'ok',
              status
            });
          });
        });
        req.on('timeout', () => {
          req.destroy();
          done({ reachable: false, code: 0, ok: false, status: 'timeout' });
        });
        req.on('error', () => done({ reachable: false, code: 0, ok: false, status: 'down' }));
      } catch {
        done({ reachable: false, code: 0, ok: false, status: 'down' });
      }
    });
  }

  function stopHealthLoop() {
    if (healthTimer) {
      timers.clearInterval(healthTimer);
      healthTimer = null;
    }
    healthFails = 0;
  }

  /** 单次轮询（startHealthLoop 每次 tick 调它；抽出来便于单测直接驱动） */
  async function healthTick() {
    if (state.status !== 'starting' && state.status !== 'running') {
      stopHealthLoop();
      return;
    }
    const port = state.port || DEFAULT_PORT;
    const h = await checkHealth(port, 1200);
    if (state.status === 'starting' && h.ok) {
      setState({
        status: 'running',
        startedAt: timers.now(),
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
  }

  function startHealthLoop() {
    stopHealthLoop();
    healthTimer = timers.setInterval(() => {
      Promise.resolve(healthTick()).catch(() => {});
    }, 700);
  }

  // -------------------------------------------------------------------------
  // 启动 / 停止 / 重启
  // -------------------------------------------------------------------------

  /** 解析实际传给 -c 的上下文：正整数直接用；0（模型原生）解析为目录内最大模型组的 GGUF nativeCtx，回退 16384 */
  function resolveEffectiveCtxSize() {
    const s = getSettings() || {};
    if (Number.isInteger(s.ctxSize) && s.ctxSize > 0) return s.ctxSize;
    try {
      const groups = (scanModels().groups || []).slice().sort((a, b) => (b.size || 0) - (a.size || 0));
      for (const g of groups) {
        const nc = Number(g.nativeCtx);
        if (Number.isInteger(nc) && nc >= 1024) return nc;
      }
    } catch {
      /* 扫描失败时走安全回退 */
    }
    return 16384;
  }

  /** 生成 router 的 `--models-preset` 文件：只为无歧义的多模态模型绑定 mmproj；无配对时返回 null（不传该参数） */
  function prepareModelsPreset() {
    const s = getSettings() || {};
    const file = path.join(getUserDataDir(), 'models-preset.ini');
    try {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    } catch {
      /* 清理旧预设失败不阻塞启动 */
    }
    const modelsDir = (s.modelsDir || '').trim();
    if (!modelsDir || !fs.existsSync(modelsDir)) return null;
    try {
      const scan = scanModels();
      const projectors = discoverMmprojFiles(modelsDir);
      const built = buildModelsPresetIni(scan.groups || [], projectors);
      if (!built.sections.length) {
        if (built.skipped.length && projectors.length) {
          pushLog(`发现 ${projectors.length} 个 mmproj，但无法无歧义绑定到主模型（${built.skipped.map((x) => x.id).join('、')}），按纯文本启动。`, 'sys');
        }
        return null;
      }
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, built.ini, 'utf8');
      fs.renameSync(tmp, file);
      pushLog(`已生成视觉模型预设：${built.sections.map((x) => `${x.id} ← ${path.basename(x.mmprojPath)}`).join('；')}`, 'sys');
      if (built.skipped.length) {
        pushLog(`未绑定 mmproj 的模型：${built.skipped.map((x) => `${x.id}（${x.reason}）`).join('、')}`, 'info');
      }
      return file;
    } catch (err) {
      pushLog(`生成视觉模型预设失败：${(err && err.message) || err}（继续按纯文本模型启动）`, 'error');
      return null;
    }
  }

  function buildServeArgs(port, modelsPresetPath = '') {
    const s = getSettings() || {};
    const args = ['serve', '--host', HOST, '--port', String(port)];
    const modelsDir = (s.modelsDir || '').trim();
    if (modelsDir && fs.existsSync(modelsDir)) args.push('--models-dir', modelsDir);
    if (modelsPresetPath && fs.existsSync(modelsPresetPath)) args.push('--models-preset', modelsPresetPath);
    // 始终传明确正整数 -c：杜绝不传 -c 时 router 按默认拆成 n_ctx_slot = 4096
    args.push('-c', String(resolveEffectiveCtxSize()));
    args.push('-np', String(s.parallelSlots != null ? s.parallelSlots : 1));
    if (s.gpuLayers && s.gpuLayers !== 'auto') args.push('-ngl', String(s.gpuLayers));
    args.push('-fa', String(s.flashAttn || 'on'));
    if (s.kvCacheType && s.kvCacheType !== 'f16') {
      args.push('-ctk', String(s.kvCacheType), '-ctv', String(s.kvCacheType));
    }
    // 显存装不下的权重默认走 mmap（按需从硬盘读）；none 整块载入内存，避免页缓存被挤出后逐 token 落盘拖慢（MoE 模型尤甚）
    if (s.loadMode && s.loadMode !== 'auto') {
      args.push('-lm', String(s.loadMode));
    }
    if (s.threads > 0) args.push('-t', String(s.threads));
    if (s.threadsBatch > 0) args.push('-tb', String(s.threadsBatch));
    if (s.batchSize !== 2048) args.push('-b', String(s.batchSize));
    if (s.ubatchSize !== 512) args.push('-ub', String(s.ubatchSize));
    args.push(s.reasoningPreserve ? '--reasoning-preserve' : '--no-reasoning-preserve');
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

    const port = getSettings().port || DEFAULT_PORT;

    // 端口上是否已经有 llama 服务（上次启动的残留或手动起的）
    const probe = await checkHealth(port, 700);
    if (probe.ok || (probe.reachable && /loading/i.test(probe.status || ''))) {
      setState({
        status: 'running',
        external: true,
        port,
        pid: null,
        url: baseUrl(port),
        startedAt: timers.now(),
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

    const presetPath = prepareModelsPreset();
    const args = buildServeArgs(port, presetPath);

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

    lockFallbackNotified = false;
    child = proc;
    setState({ pid: proc.pid });
    pushLog(`已创建进程 PID ${proc.pid}，等待服务就绪…`, 'sys');

    const onLlamaLine = (line) => {
      if (LOCK_FALLBACK_RE.test(line) && !lockFallbackNotified) {
        lockFallbackNotified = true;
        pushLog(LOCK_FALLBACK_HINT, 'warn');
        onLockFallback({ time: timers.now(), text: LOCK_FALLBACK_HINT });
      }
      pushLog(line, classifyLlamaLine(line));
    };
    attachLineReader(proc.stdout, onLlamaLine);
    attachLineReader(proc.stderr, onLlamaLine);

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
    timers.setTimeout(() => {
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
      const t0 = timers.now();
      const timer = timers.setInterval(() => {
        if (state.status === target || timers.now() - t0 > timeoutMs) {
          timers.clearInterval(timer);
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

  // v3.7 引擎更新后探活：轮询 /health 直到 ok，或服务进入 error 立即失败
  async function waitForServerHealthy(timeoutMs = 30000) {
    const t0 = timers.now();
    while (timers.now() - t0 < timeoutMs) {
      if (state.status === 'error') return { ok: false, message: state.message || '服务启动失败' };
      const h = await checkHealth(getSettings().port, 1000);
      if (h.ok) return { ok: true };
      await new Promise((r) => timers.setTimeout(r, 400));
    }
    return { ok: false, message: `服务健康检查超时（${Math.round(timeoutMs / 1000)}s）` };
  }

  return {
    state,
    get child() {
      return child;
    },
    get llamaVersion() {
      return llamaVersion;
    },
    set llamaVersion(v) {
      llamaVersion = v;
    },
    baseUrl,
    currentState,
    setState,
    llamaCandidates,
    resolveLlama,
    probeLlamaVersion,
    buildTag,
    checkHealth,
    healthTick,
    startHealthLoop,
    stopHealthLoop,
    resolveEffectiveCtxSize,
    prepareModelsPreset,
    buildServeArgs,
    startServer,
    stopServer,
    restartServer,
    waitForStatus,
    killChildSync,
    waitForServerHealthy
  };
}

module.exports = {
  createLlamaSupervisor,
  classifyLlamaLine,
  attachLineReader,
  buildTag,
  stripAnsi,
  LOCK_FALLBACK_RE,
  LOCK_FALLBACK_HINT
};
