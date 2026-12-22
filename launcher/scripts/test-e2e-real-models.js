'use strict';

/**
 * v3.0.0 真实模型回归（真实 llama-server router + 真实 .gguf + 真实 Electron 渲染层）
 *
 *   node scripts/test-e2e-real-models.js [modelsDir]
 *   或 LLAMA_E2E_MODELS=<存放 .gguf 的目录>
 *
 * 覆盖：模型工作区真实加载（loading → loaded + 实例端口 /health 可达）→「用它对话」发消息
 *      → 返回卸载（实例端口不可达）→ 关闭后无 llama.exe 残留
 */

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn, execFileSync } = require('node:child_process');
const net = require('node:net');

const LAUNCHER_DIR = path.join(__dirname, '..');
const USER_DATA = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Llama 启动台');
const SETTINGS_FILE = path.join(USER_DATA, 'settings.json');
const SHOT_DIR = path.join(LAUNCHER_DIR, 'dist', 'smoke');
const SHOT = path.join(SHOT_DIR, 'v3-real.png');
const CDP_PORT = 9333;
const MODELS_DIR = process.argv[2] || process.env.LLAMA_E2E_MODELS || '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => console.log(`[e2e-real] ${m}`);
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function waitFor(fn, timeoutMs, intervalMs, label) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeoutMs) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = { error: String(err && err.message ? err.message : err) };
    }
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label} (last=${JSON.stringify(last)})`);
}

function countLlama() {
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq llama.exe', '/NH'], { encoding: 'utf8', windowsHide: true });
    return (out.match(/llama\.exe/gi) || []).length;
  } catch {
    return 0;
  }
}

function tcpReachable(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port }, () => {
      sock.destroy();
      resolve(true);
    });
    sock.setTimeout(1200, () => {
      sock.destroy();
      resolve(false);
    });
    sock.on('error', () => resolve(false));
  });
}

async function connectCdp(port) {
  const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
  const page = list.find((t) => t.type === 'page' && /index\.html/.test(t.url)) || list.find((t) => t.type === 'page');
  if (!page) throw new Error(`no page target: ${JSON.stringify(list)}`);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', (e) => reject(new Error(`ws error: ${e.message || 'connect failed'}`)), { once: true });
  });
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    let msg;
    try {
      msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
    } catch {
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(`${msg.error.message || JSON.stringify(msg.error)}`));
      else p.resolve(msg.result);
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r && r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`evaluate threw: ${(d.exception && d.exception.description) || d.text || 'unknown'}`);
    }
    return r && r.result ? r.result.value : undefined;
  };
  const screenshot = async (file) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
  };
  return { send, evaluate, screenshot, close: () => ws.close() };
}

const report = [];
function note(line) {
  report.push(line);
  log(line);
}

async function main() {
  const ggufs = MODELS_DIR && fs.existsSync(MODELS_DIR) ? fs.readdirSync(MODELS_DIR).filter((f) => /\.gguf$/i.test(f)) : [];
  assert(ggufs.length > 0, `没有找到测试模型：请把 .gguf 放进 ${MODELS_DIR || '(未指定)'}`);
  fs.mkdirSync(SHOT_DIR, { recursive: true });

  const hadSettings = fs.existsSync(SETTINGS_FILE);
  const backup = hadSettings ? fs.readFileSync(SETTINGS_FILE, 'utf8') : null;
  fs.mkdirSync(USER_DATA, { recursive: true });
  fs.writeFileSync(
    SETTINGS_FILE,
    JSON.stringify(
      { port: 9931, modelsDir: MODELS_DIR, llamaExe: '', ctxSize: 0, gpuLayers: 'auto', temperature: 0.7, systemPrompt: '', autoStart: true },
      null,
      2
    ),
    'utf8'
  );
  note(`modelsDir=${MODELS_DIR} (${ggufs.join(', ')})`);

  const electronPath = require('electron');
  const child = spawn(electronPath, ['.', `--remote-debugging-port=${CDP_PORT}`], {
    cwd: LAUNCHER_DIR,
    env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: 'true' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let childStderr = '';
  child.stderr.on('data', (d) => {
    childStderr += String(d);
    if (childStderr.length > 8000) childStderr = childStderr.slice(-8000);
  });

  let cdp = null;
  let failed = null;
  try {
    cdp = await waitFor(async () => {
      try {
        return await connectCdp(CDP_PORT);
      } catch {
        return null;
      }
    }, 25000, 400, 'CDP endpoint');
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    // 1) 自动启动 + 模型发现
    const boot = await waitFor(async () => {
      const s = await cdp.evaluate(`(() => ({ service: document.body.dataset.service, models: Number(document.body.dataset.models || 0), picker: document.getElementById('modelName').textContent }))()`);
      if (s && s.service === 'error') throw new Error(`service error: ${s}`);
      return s && s.service === 'running' && s.models >= 1 ? s : null;
    }, 90000, 500, 'auto-start + model discovery');
    note(`boot: ${JSON.stringify(boot)}`);

    // 2) 模型工作区：待加载状态
    await cdp.evaluate(`document.getElementById('navModels').click(); true`);
    await sleep(500);
    const before = await cdp.evaluate(`(() => {
      const c = document.querySelector('.model-card');
      return { cards: document.querySelectorAll('.model-card').length, id: c ? c.dataset.id : '', status: c ? c.dataset.status : '', statLoaded: document.getElementById('statLoaded').textContent, text: c ? c.textContent.replace(/\\s+/g, ' ').slice(0, 120) : '' };
    })()`);
    note(`before load: ${JSON.stringify(before)} llamaProcs=${countLlama()}`);
    assert(before.cards === 1 && before.status === 'unloaded' && before.statLoaded === '0', '初始应为 1 个未加载模型');
    await cdp.screenshot(SHOT.replace(/\.png$/, '-models-idle.png'));

    // 3) 加载（真实 router）：loading → loaded
    const t0 = Date.now();
    await cdp.evaluate(`document.querySelector('.model-card [data-act="load"]').click(); true`);
    const loadingSeen = await waitFor(async () => cdp.evaluate(`document.querySelector('.model-card').dataset.status === 'loading' || document.querySelector('.model-card').dataset.status === 'loaded'`), 6000, 60, 'loading state');
    await waitFor(async () => cdp.evaluate(`document.querySelector('.model-card').dataset.status === 'loaded'`), 120000, 250, 'model loaded');
    const loaded = await cdp.evaluate(`(() => {
      const c = document.querySelector('.model-card');
      const meta = c.querySelector('.mc-meta').textContent;
      const m = /实例端口\\s*(\\d+)/.exec(meta);
      return { chip: c.querySelector('.mc-chip').textContent, meta, port: m ? Number(m[1]) : 0, statLoaded: document.getElementById('statLoaded').textContent, acts: Array.from(c.querySelectorAll('[data-act]')).map((b) => b.dataset.act) };
    })()`);
    note(`loaded in ${Date.now() - t0}ms: ${JSON.stringify(loaded)} llamaProcs=${countLlama()}`);
    assert(loaded.chip === '已加载' && loaded.statLoaded === '1', '加载后应为已加载 / 1');
    assert(loaded.port > 0, '已加载模型应显示实例端口');
    assert(loaded.acts.includes('unload') && loaded.acts.includes('use'), '已加载模型应有卸载 / 用它对话');
    const instHealth = await waitFor(async () => {
      const ok = await tcpReachable(loaded.port).catch(() => false);
      return ok ? true : null;
    }, 15000, 300, 'instance port listening');
    note(`instance :${loaded.port} tcp listening=${instHealth} llamaProcs=${countLlama()}`);
    assert(countLlama() >= 2, '加载后应有 router + 子实例两个 llama.exe 进程');
    await cdp.screenshot(SHOT.replace(/\.png$/, '-models-loaded.png'));

    // 4) 「用它对话」→ 发消息
    await cdp.evaluate(`document.querySelector('.model-card [data-act="use"]').click(); true`);
    await sleep(400);
    const used = await cdp.evaluate(`({ view: document.body.dataset.view, picker: document.getElementById('modelName').textContent, dot: document.getElementById('modelDot').dataset.status, emptyHidden: document.getElementById('emptyState').hidden })`);
    note(`use: ${JSON.stringify(used)}`);
    assert(used.view === 'chat' && /qwen/i.test(used.picker) && used.emptyHidden === false, '「用它对话」应回到对话欢迎页并选中模型');

    await cdp.evaluate(`(() => { const i = document.getElementById('input'); i.value = '用一句话介绍你自己。'; i.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('btnSend').click(); return true; })()`);
    const reply = await waitFor(async () => {
      const s = await cdp.evaluate(`(() => {
        const rows = document.querySelectorAll('.msg-assistant');
        if (!rows.length) return null;
        const last = rows[rows.length - 1];
        if (last.classList.contains('is-streaming')) return null;
        return { content: (last.querySelector('.msg-content') || {}).textContent || '', error: (last.querySelector('.msg-error') || {}).textContent || '', meta: (last.querySelector('.msg-meta') || {}).textContent || '', stopped: !!last.querySelector('.msg-stopped') };
      })()`);
      return s || null;
    }, 180000, 500, 'real reply');
    note(`reply: len=${reply.content.length} error="${reply.error}" meta="${reply.meta.replace(/\s+/g, ' ').trim()}" preview="${reply.content.replace(/\s+/g, ' ').slice(0, 80)}"`);
    assert(!reply.error && !reply.stopped && reply.content.trim().length >= 4, `真实模型回复异常：${JSON.stringify(reply)}`);
    assert(/tok\/s/.test(reply.meta), '回复 meta 应包含 tok/s');
    await sleep(400);
    await cdp.screenshot(SHOT.replace(/\.png$/, '-chat.png'));

    // 5) 卸载
    await cdp.evaluate(`document.getElementById('navModels').click(); true`);
    await sleep(450);
    await cdp.evaluate(`document.querySelector('.model-card [data-act="unload"]').click(); true`);
    await waitFor(async () => cdp.evaluate(`document.querySelector('.model-card').dataset.status === 'unloaded'`), 60000, 250, 'model unloaded');
    const afterUnload = await cdp.evaluate(`({ status: document.querySelector('.model-card').dataset.status, chip: document.querySelector('.model-card .mc-chip').textContent, statLoaded: document.getElementById('statLoaded').textContent })`);
    note(`after unload: ${JSON.stringify(afterUnload)} llamaProcs=${countLlama()}`);
    assert(afterUnload.status === 'unloaded' && afterUnload.statLoaded === '0', '卸载后应回到未加载 / 0');
    const instDown = await waitFor(async () => {
      const up = await tcpReachable(loaded.port).catch(() => false);
      return up ? null : true;
    }, 15000, 400, 'instance port closed');
    note(`instance :${loaded.port} tcp listening=${!instDown} (expect false)`);
    const procsAfterUnload = await waitFor(async () => {
      const n = countLlama();
      return n === 1 ? n : null;
    }, 15000, 300, 'child process exited');
    note(`llamaProcs after unload=${procsAfterUnload} (router only)`);

    // 6) 清理并退出
    await cdp.evaluate(`(() => { ['llamaLauncher.conversations.v2', 'llamaLauncher.model.v2', 'llamaLauncher.agents.v3', 'llamaLauncher.agent.v3'].forEach((k) => localStorage.removeItem(k)); return true; })()`);
    await cdp.evaluate(`window.launcher.win.close(); true`);
    cdp.close();
    cdp = null;
    await waitFor(async () => child.exitCode !== null || child.killed, 15000, 200, 'app exit');
    note(`app exited (code=${child.exitCode})`);
    await sleep(900);
    const leftover = countLlama();
    note(`leftover llama.exe count=${leftover}`);
    assert(leftover === 0, '关闭客户端后不应残留 llama.exe');
    note('E2E-REAL PASS');
  } catch (err) {
    failed = err;
    log(`E2E-REAL FAIL: ${err.message}`);
    if (childStderr.trim()) log(`stderr tail:\n${childStderr.trim().slice(-1500)}`);
    try {
      if (cdp) {
        await cdp.evaluate(`['llamaLauncher.conversations.v2', 'llamaLauncher.model.v2', 'llamaLauncher.agents.v3', 'llamaLauncher.agent.v3'].forEach((k) => localStorage.removeItem(k)); true`);
        await cdp.evaluate(`window.launcher.win.close(); true`);
      }
    } catch {
      /* ignore */
    }
    await sleep(1200);
    try {
      execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      /* already gone */
    }
    try {
      execFileSync('taskkill', ['/IM', 'llama.exe', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      /* none */
    }
  } finally {
    try {
      if (hadSettings) fs.writeFileSync(SETTINGS_FILE, backup, 'utf8');
      else if (fs.existsSync(SETTINGS_FILE)) fs.unlinkSync(SETTINGS_FILE);
    } catch (err) {
      log(`restore settings failed: ${err.message}`);
    }
    try {
      fs.writeFileSync(SHOT.replace(/\.png$/, '.report.txt'), `${report.join('\n')}\n${failed ? 'E2E_REAL_FAIL ' + failed.message : 'E2E_REAL_PASS'}\n`, 'utf8');
    } catch {
      /* ignore */
    }
  }
  if (failed) process.exitCode = 1;
}

main().catch((err) => {
  console.error('[e2e-real] fatal:', err);
  process.exitCode = 1;
});