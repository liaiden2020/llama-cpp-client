'use strict';

/**
 * 端到端验证：真实 llama-server + 真实 Electron 渲染层（通过 CDP 驱动）
 *
 *   node scripts/test-e2e-chat.js [modelsDir]
 *   或设置环境变量 LLAMA_E2E_MODELS=<存放 .gguf 的目录>
 *
 * 流程：写入临时设置（modelsDir 指向测试模型）→ 启动开发版客户端 →
 *      等待「自动启动服务」+ 模型列表发现 → 点建议卡发消息 → 等待流式回复完成 →
 *      校验消息 / 会话 / 模型菜单 → 再发一条并中途停止 → 校验停止态 →
 *      清理测试数据（localStorage + settings.json 还原）→ 关闭客户端并确认无 llama.exe 残留
 */

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn, execFileSync } = require('node:child_process');

const LAUNCHER_DIR = path.join(__dirname, '..');
const USER_DATA = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Llama 启动台');
const SETTINGS_FILE = path.join(USER_DATA, 'settings.json');
const SHOT_DIR = path.join(LAUNCHER_DIR, 'dist', 'smoke');
const SHOT = path.join(SHOT_DIR, 'v2-chat.png');
const CDP_PORT = 9333;
const MODELS_DIR = process.argv[2] || process.env.LLAMA_E2E_MODELS || '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(msg) {
  console.log(`[e2e] ${msg}`);
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function listGguf(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => /\.gguf$/i.test(f));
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

// ---------------------------------------------------------------------------
// 极简 CDP 客户端（Node 22 自带全局 WebSocket）
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------

const report = [];
function note(line) {
  report.push(line);
  log(line);
}

async function main() {
  const ggufs = listGguf(MODELS_DIR);
  assert(ggufs.length > 0, `没有找到测试模型：请把 .gguf 放进 ${MODELS_DIR || '(未指定)'}`);
  fs.mkdirSync(SHOT_DIR, { recursive: true });

  // 1) 备份并写入测试设置
  const hadSettings = fs.existsSync(SETTINGS_FILE);
  const backup = hadSettings ? fs.readFileSync(SETTINGS_FILE, 'utf8') : null;
  fs.mkdirSync(USER_DATA, { recursive: true });
  fs.writeFileSync(
    SETTINGS_FILE,
    JSON.stringify(
      {
        port: 9931,
        modelsDir: MODELS_DIR,
        llamaExe: '',
        ctxSize: 0,
        gpuLayers: 'auto',
        temperature: 0.7,
        systemPrompt: '',
        autoStart: true
      },
      null,
      2
    ),
    'utf8'
  );
  note(`modelsDir=${MODELS_DIR} (${ggufs.length} 个 gguf)`);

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

    // 2) 自动启动：等待服务 running 且发现模型
    const boot = await waitFor(async () => {
      const s = await cdp.evaluate(`(() => ({
        service: document.body.dataset.service,
        models: Number(document.body.dataset.models || 0),
        modelName: document.getElementById('modelName').textContent,
        bannerHidden: document.getElementById('chatBanner').hidden
      }))()`);
      if (s && s.service === 'error') throw new Error(`service error: ${s}`);
      return s && s.service === 'running' && s.models > 0 ? s : null;
    }, 90000, 500, 'auto-start + model discovery');
    note(`auto-start ok: service=${boot.service} models=${boot.models} picker="${boot.modelName}"`);
    assert(/qwen/i.test(boot.modelName), `模型选择器应显示已发现的模型，实际为 "${boot.modelName}"`);
    assert(boot.bannerHidden === true, '有模型时顶部提示条应隐藏');
    await sleep(500);
    await cdp.screenshot(SHOT.replace(/\.png$/, '-ready.png'));

    // 3) 模型下拉菜单
    await cdp.evaluate(`document.getElementById('btnModelPicker').click(); true`);
    await sleep(350);
    const menu = await cdp.evaluate(`(() => {
      const m = document.getElementById('modelMenu');
      return { hidden: m.hidden, items: Array.from(m.querySelectorAll('.m-item')).map((el) => el.dataset.model), selected: (m.querySelector('.m-item.is-selected') || {}).dataset ? m.querySelector('.m-item.is-selected').dataset.model : '' };
    })()`);
    note(`model menu: ${JSON.stringify(menu)}`);
    assert(menu.hidden === false && menu.items.length === boot.models, '模型菜单应列出全部模型');
    await cdp.screenshot(SHOT.replace(/\.png$/, '-model-menu.png'));
    await cdp.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`);
    await sleep(250);
    const menuClosed = await cdp.evaluate(`document.getElementById('modelMenu').hidden`);
    assert(menuClosed === true, 'Esc 应关闭模型菜单');

    // 4) 点建议卡发送第一条消息（真实流式对话）
    const suggestionsEnabled = await cdp.evaluate(`Array.from(document.querySelectorAll('.suggest-card')).every((b) => !b.disabled)`);
    assert(suggestionsEnabled === true, '就绪后建议卡应可点击');
    await cdp.evaluate(`document.querySelector('.suggest-card').click(); true`);
    const streamingSeen = await waitFor(async () => {
      const s = await cdp.evaluate(`(() => { const st = !!document.querySelector('.msg-assistant.is-streaming'); const stop = document.getElementById('btnSend').classList.contains('is-stop'); return st || stop ? { st, stop, placeholder: document.getElementById('composerHint').textContent } : null; })()`);
      return s || null;
    }, 20000, 150, 'streaming state');
    note(`streaming: ${JSON.stringify(streamingSeen)}`);

    const turn1 = await waitFor(async () => {
      const s = await cdp.evaluate(`(() => {
        const rows = document.querySelectorAll('.msg-assistant');
        if (!rows.length) return null;
        const last = rows[rows.length - 1];
        const errEl = last.querySelector('.msg-error');
        const connEl = last.querySelector('.msg-content');
        const streaming = last.classList.contains('is-streaming');
        if (streaming) return null;
        return {
          content: connEl ? connEl.textContent : '',
          error: errEl ? errEl.textContent : '',
          stopped: !!last.querySelector('.msg-stopped'),
          meta: (last.querySelector('.msg-meta') || {}).textContent || '',
          actions: !!last.querySelector('.msg-actions'),
          html: connEl ? connEl.innerHTML.slice(0, 200) : ''
        };
      })()`);
      return s || null;
    }, 180000, 500, 'first assistant reply');
    note(`turn1: len=${turn1.content.length} error="${turn1.error}" stopped=${turn1.stopped} actions=${turn1.actions} meta="${turn1.meta.replace(/\s+/g, ' ').trim()}"`);
    assert(!turn1.error, `第一轮回复出错：${turn1.error}`);
    assert(!turn1.stopped, '第一轮不应被停止');
    assert(turn1.content.trim().length >= 4, `第一轮回复内容过短：${JSON.stringify(turn1.content)}`);
    assert(turn1.actions === true, '回复完成后应显示复制按钮');
    note(`reply preview: ${turn1.content.replace(/\s+/g, ' ').slice(0, 120)}`);
    await sleep(400);
    await cdp.screenshot(SHOT);

    // 5) 会话已持久化 + 侧边栏会话项 + 空状态隐藏
    const after1 = await cdp.evaluate(`(() => {
      const convs = JSON.parse(localStorage.getItem('llamaLauncher.conversations.v2') || '[]');
      return {
        convs: convs.length,
        msgs: convs[0] ? convs[0].messages.length : 0,
        title: convs[0] ? convs[0].title : '',
        userText: convs[0] && convs[0].messages[0] ? convs[0].messages[0].content.slice(0, 30) : '',
        sideItems: document.querySelectorAll('.conv-item').length,
        emptyHidden: document.getElementById('emptyState').hidden,
        convCount: document.getElementById('convCount').textContent,
        sendDisabled: document.getElementById('btnSend').disabled,
        genParams: document.getElementById('genParams').textContent
      };
    })()`);
    note(`after turn1: ${JSON.stringify(after1)}`);
    assert(after1.convs === 1 && after1.msgs === 2, '会话应包含 1 条用户消息 + 1 条助手回复');
    assert(after1.sideItems === 1 && after1.emptyHidden === true, '侧边栏应出现会话，空状态应隐藏');
    assert(after1.sendDisabled === true, '输入框为空时发送按钮应禁用');
    assert(/温度 0\.70/.test(after1.genParams), `底部参数应反映温度 0.70，实际 ${after1.genParams}`);

    // 6) 第二轮：发送后中途停止
    const secondPrompt = '请详细介绍一下长城的历史，越详细越好。';
    await cdp.evaluate(`(() => {
      const input = document.getElementById('input');
      input.value = ${JSON.stringify(secondPrompt)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btnSend').click();
      return true;
    })()`);
    await waitFor(async () => cdp.evaluate(`!!document.querySelector('.msg-assistant.is-streaming')`), 20000, 80, 'second stream start');
    await sleep(350);
    await cdp.evaluate(`document.getElementById('btnSend').click(); true`); // 停止生成
    const stopped = await waitFor(async () => {
      const s = await cdp.evaluate(`(() => {
        const rows = document.querySelectorAll('.msg-assistant');
        const last = rows[rows.length - 1];
        if (!last || last.classList.contains('is-streaming')) return null;
        return {
          stopped: !!last.querySelector('.msg-stopped'),
          error: (last.querySelector('.msg-error') || {}).textContent || '',
          len: (last.querySelector('.msg-content') || {}).textContent.length,
          stopBtn: document.getElementById('btnSend').classList.contains('is-stop'),
          rows: rows.length
        };
      })()`);
      return s || null;
    }, 30000, 200, 'stop generation');
    note(`turn2 stop: ${JSON.stringify(stopped)}`);
    assert(stopped.rows === 2, '应有两条助手消息');
    assert(stopped.stopBtn === false, '停止后发送按钮应恢复');
    assert(stopped.stopped === true, '中途停止的回复应显示「已停止生成」');
    assert(!stopped.error, `停止不应产生错误提示：${stopped.error}`);
    await sleep(300);
    await cdp.screenshot(SHOT.replace(/\.png$/, '-stopped-reply.png'));

    // 7) 新对话按钮 → 回到欢迎页，再切回第一条会话
    await cdp.evaluate(`document.getElementById('btnNewChat').click(); true`);
    await sleep(250);
    const afterNew = await cdp.evaluate(`({ emptyHidden: document.getElementById('emptyState').hidden, active: document.querySelectorAll('.conv-item.is-active').length, rows: document.querySelectorAll('.msg').length })`);
    note(`new chat: ${JSON.stringify(afterNew)}`);
    assert(afterNew.emptyHidden === false && afterNew.active === 0, '新对话应回到欢迎页');
    await cdp.evaluate(`document.querySelector('.conv-item').click(); true`);
    await sleep(250);
    const afterSwitch = await cdp.evaluate(`({ rows: document.querySelectorAll('.msg').length, emptyHidden: document.getElementById('emptyState').hidden })`);
    note(`switch back: ${JSON.stringify(afterSwitch)}`);
    assert(afterSwitch.rows === 4 && afterSwitch.emptyHidden === true, '切回会话应恢复 4 条消息');

    // 8) 设置抽屉内推理参数：改温度 → 保存并反映到底部参数
    await cdp.evaluate(`document.getElementById('btnSettings').click(); true`);
    await sleep(420);
    const drawerInfo = await cdp.evaluate(`(() => ({
      open: document.body.dataset.drawer === 'open',
      port: document.getElementById('inputPort').value,
      ctx: document.getElementById('inputCtx').value,
      gpu: document.getElementById('selectGpu').value,
      temp: document.getElementById('inputTemp').value,
      autoStart: document.getElementById('toggleAutoStart').checked,
      modelsDir: document.getElementById('valModelsDir').textContent,
      logCount: document.getElementById('logCount').textContent
    }))()`);
    note(`drawer: ${JSON.stringify(drawerInfo)}`);
    assert(drawerInfo.open, '设置抽屉应打开');
    assert(drawerInfo.port === '9931' && drawerInfo.ctx === '0' && drawerInfo.gpu === 'auto' && drawerInfo.autoStart === true, '设置抽屉字段应与 settings.json 一致');
    await cdp.evaluate(`(() => {
      const t = document.getElementById('inputTemp');
      t.value = '0.9';
      t.dispatchEvent(new Event('input', { bubbles: true }));
      t.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    const tempSaved = await waitFor(async () => {
      const s = await cdp.evaluate(`({ tempVal: document.getElementById('tempVal').textContent, gen: document.getElementById('genParams').textContent, toast: document.getElementById('toast').textContent })`);
      return /0\.90/.test(s.gen) ? s : null;
    }, 8000, 150, 'temperature saved');
    note(`temp saved: ${JSON.stringify(tempSaved)}`);
    assert(/温度 0\.90/.test(tempSaved.gen), '温度修改应保存并更新底部参数');
    await cdp.screenshot(SHOT.replace(/\.png$/, '-settings-chat.png'));
    await cdp.evaluate(`document.getElementById('btnCloseDrawer').click(); true`);
    await sleep(300);

    // 9) 清理测试数据
    await cdp.evaluate(`(() => {
      localStorage.removeItem('llamaLauncher.conversations.v2');
      localStorage.removeItem('llamaLauncher.model.v2');
      return true;
    })()`);
    note('localStorage cleared');

    // 10) 关闭窗口 → 应用退出（before-quit 清理 llama.exe）
    await cdp.evaluate(`window.launcher.win.close(); true`);
    cdp.close();
    cdp = null;
    const exited = await waitFor(async () => child.exitCode !== null || child.killed, 15000, 200, 'app exit');
    note(`app exited (code=${child.exitCode})`);
    await sleep(800);
    const tl = execFileSync('tasklist', ['/FI', 'IMAGENAME eq llama.exe', '/NH'], { encoding: 'utf8', windowsHide: true });
    const leftover = /llama\.exe/i.test(tl);
    note(`leftover llama.exe=${leftover}`);
    assert(!leftover, '关闭客户端后不应残留 llama.exe');
    note('E2E PASS');
  } catch (err) {
    failed = err;
    log(`E2E FAIL: ${err.message}`);
    if (childStderr.trim()) log(`stderr tail:\n${childStderr.trim().slice(-1500)}`);
    try {
      if (cdp) {
        await cdp.evaluate(`localStorage.removeItem('llamaLauncher.conversations.v2'); localStorage.removeItem('llamaLauncher.model.v2'); true`);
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
    // 还原 settings.json
    try {
      if (hadSettings) fs.writeFileSync(SETTINGS_FILE, backup, 'utf8');
      else if (fs.existsSync(SETTINGS_FILE)) fs.unlinkSync(SETTINGS_FILE);
    } catch (err) {
      log(`restore settings failed: ${err.message}`);
    }
    try {
      fs.writeFileSync(SHOT.replace(/\.png$/, '.report.txt'), `${report.join('\n')}\n${failed ? 'E2E_FAIL ' + failed.message : 'E2E_PASS'}\n`, 'utf8');
    } catch {
      /* ignore */
    }
  }
  if (failed) process.exitCode = 1;
}

main().catch((err) => {
  console.error('[e2e] fatal:', err);
  process.exitCode = 1;
});