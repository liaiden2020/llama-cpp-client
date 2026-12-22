'use strict';

/**
 * v3.0.0 端到端验证（Mock llama-server + 真实 Electron 渲染层，通过 CDP 驱动）
 *
 *   node scripts/test-e2e-mock.js
 *
 * 覆盖：
 *   - 外部服务接管（端口已有 mock 服务 → 自动接管，按钮禁用；改端口被拒绝并 toast）
 *   - 模型工作区：发现 / 加载中 → 已加载 / 卸载 / 加载失败 → 重试 / 「用它对话」
 *   - 智能体工作区：内置卡片（无删除、可复制）/ 新建校验（空名称报错）/ 新建成功 /
 *     复制为我的 / 编辑 / 两步删除确认
 *   - 用智能体对话：请求体里的 system（智能体提示词 + 全局提示词）与 temperature（覆盖全局）
 *   - 通用助手跟随全局温度（设置里改温度后生效）
 *   - 错误分支（HTTP 500 → .msg-error）、慢速流中途停止（.msg-stopped）、流式中禁止切换智能体
 *   - 导出 Markdown（LLAMA_SAVE_TEXT_PATH 直写，校验文件内容）
 *   - 会话记住智能体（切换会话恢复 chip / genParams）
 *   - 关闭后无 llama.exe 残留、清理 localStorage、还原 settings.json
 *
 * 说明：Mock 服务监听 9931，界面里的「启动服务」会把它当作外部 llama 服务直接接管。
 */

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');

const LAUNCHER_DIR = path.join(__dirname, '..');
const USER_DATA = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Llama 启动台');
const SETTINGS_FILE = path.join(USER_DATA, 'settings.json');
const SHOT_DIR = path.join(LAUNCHER_DIR, 'dist', 'smoke');
const SHOT = path.join(SHOT_DIR, 'v3-mock.png');
const CDP_PORT = 9333;
const MOCK_PORT = 9931;
const MODELS_DIR = path.join(os.tmpdir(), 'llama-v3-mock-models');
const EXPORT_FILE = path.join(os.tmpdir(), 'llama-v3-export.md');
const GLOBAL_PROMPT = '全局补充：回答尽量简洁。';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(msg) {
  console.log(`[e2e-mock] ${msg}`);
}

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

// ---------------------------------------------------------------------------
// Mock llama-server（router 模式：/v1/models、/models/load、/models/unload、/v1/chat/completions）
// ---------------------------------------------------------------------------

function createMockServer() {
  const mock = {
    models: [
      { id: 'mock-alpha', status: 'unloaded' },
      { id: 'mock-beta', status: 'unloaded' },
      { id: 'mock-fail', status: 'unloaded' }
    ],
    timers: new Map(),
    requests: [], // chat completions 请求体
    loadLog: [], // { model, ok, at }
    unloadLog: []
  };

  const json = (res, code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(obj));
  };

  const sendSse = (res, chunk) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  };

  const server = http.createServer((req, res) => {
    const url = (req.url || '').split('?')[0];
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
      });
      res.end();
      return;
    }

    if (req.method === 'GET' && url === '/health') {
      json(res, 200, { status: 'ok' });
      return;
    }

    if (req.method === 'GET' && (url === '/v1/models' || url === '/models')) {
      json(res, 200, {
        object: 'list',
        data: mock.models.map((m, i) => ({
          id: m.id,
          object: 'model',
          owned_by: 'llama.cpp',
          status: {
            value: m.status,
            args: m.status === 'loaded' ? ['--port', String(9960 + i), '--host', '127.0.0.1'] : []
          }
        }))
      });
      return;
    }

    if (req.method === 'POST' && (url === '/models/load' || url === '/models/unload')) {
      let raw = '';
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', () => {
        let body = {};
        try {
          body = JSON.parse(raw || '{}');
        } catch {
          body = {};
        }
        const id = String(body.model || '');
        const m = mock.models.find((x) => x.id === id);
        const isLoad = url === '/models/load';
        if (isLoad) {
          mock.loadLog.push({ model: id, ok: !!m, at: Date.now() });
          if (!m) {
            json(res, 404, { error: { message: 'File Not Found', type: 'not_found_error', code: 404 } });
            return;
          }
          if (m.status !== 'loaded') {
            m.status = 'loading';
            if (mock.timers.has(id)) clearTimeout(mock.timers.get(id));
            mock.timers.set(
              id,
              setTimeout(() => {
                mock.timers.delete(id);
                m.status = id === 'mock-fail' ? 'failed' : 'loaded';
              }, 600)
            );
          }
          json(res, 200, { success: true });
          return;
        }
        // unload
        mock.unloadLog.push({ model: id, ok: !!m, at: Date.now() });
        if (!m) {
          json(res, 400, { error: { code: 400, message: 'model is not found', type: 'invalid_request_error' } });
          return;
        }
        if (mock.timers.has(id)) {
          clearTimeout(mock.timers.get(id));
          mock.timers.delete(id);
        }
        m.status = 'unloaded';
        json(res, 200, { success: true });
      });
      return;
    }

    if (req.method === 'POST' && url === '/v1/chat/completions') {
      let raw = '';
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', () => {
        let body = {};
        try {
          body = JSON.parse(raw || '{}');
        } catch {
          body = {};
        }
        mock.requests.push(body);
        const modelId = String(body.model || '');
        if (!mock.models.some((m) => m.id === modelId)) {
          json(res, 404, { error: { message: `model not found: ${modelId}`, type: 'not_found_error', code: 404 } });
          return;
        }
        const msgs = Array.isArray(body.messages) ? body.messages : [];
        const sysMsg = msgs.find((m) => m && m.role === 'system');
        const sysText = sysMsg ? String(sysMsg.content || '') : '';
        const lastUser = [...msgs].reverse().find((m) => m && m.role === 'user');
        const userText = lastUser ? String(lastUser.content || '') : '';
        const temp = typeof body.temperature === 'number' ? body.temperature : NaN;

        if (userText.includes('触发错误')) {
          json(res, 500, { error: { message: '模拟推理失败：上游引擎报错', type: 'server_error', code: 500 } });
          return;
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'Access-Control-Allow-Origin': '*'
        });

        const head =
          `这是来自 ${modelId} 的模拟回复（temperature=${temp}，system 含全局=${sysText.includes('全局补充') ? '是' : '否'}，` +
          `system 含周报编辑=${sysText.includes('周报编辑') ? '是' : '否'}）。`;
        const slow = userText.includes('慢速');
        const pieces = slow
          ? Array.from({ length: 24 }, (_, i) => `慢速数据块${i + 1}。`)
          : [head, ' 第二段：', '**流式输出**', '正常完成。'];

        let closed = false;
        res.on('close', () => {
          closed = true;
        });
        const send = (content) => {
          if (closed) return;
          sendSse(res, { id: 'mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content }, finish_reason: null }] });
        };
        const finish = () => {
          if (closed) return;
          if (slow) sendSse(res, { id: 'mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: null }], timings: { predicted_per_second: 18.4 } });
          else {
            sendSse(res, { id: 'mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], timings: { predicted_per_second: 42.5 } });
            sendSse(res, { id: 'mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
          }
          if (!closed) res.write('data: [DONE]\n\n');
          if (!closed) res.end();
        };

        const gap = slow ? 140 : 30;
        let i = 0;
        const tick = () => {
          if (closed) return;
          if (i >= pieces.length) {
            finish();
            return;
          }
          send(pieces[i]);
          i += 1;
          setTimeout(tick, gap);
        };
        tick();
      });
      return;
    }

    json(res, 404, { error: { message: `mock: unknown route ${req.method} ${url}`, type: 'not_found_error', code: 404 } });
  });

  return {
    mock,
    start: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(MOCK_PORT, '127.0.0.1', () => resolve());
      }),
    close: () =>
      new Promise((resolve) => {
        for (const t of mock.timers.values()) clearTimeout(t);
        mock.timers.clear();
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      })
  };
}

// ---------------------------------------------------------------------------
// 极简 CDP 客户端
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

function prepareModelsDir() {
  fs.mkdirSync(MODELS_DIR, { recursive: true });
  const sizes = { 'mock-alpha.gguf': 3 * 1024 * 1024, 'mock-beta.gguf': 1024 * 1024, 'mock-fail.gguf': 512 * 1024 };
  for (const [name, size] of Object.entries(sizes)) {
    const p = path.join(MODELS_DIR, name);
    if (!fs.existsSync(p)) fs.writeFileSync(p, Buffer.alloc(size, 0));
  }
}

function cleanupArtifacts() {
  try {
    fs.rmSync(MODELS_DIR, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  try {
    if (fs.existsSync(EXPORT_FILE)) fs.unlinkSync(EXPORT_FILE);
  } catch {
    /* ignore */
  }
}

async function main() {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  prepareModelsDir();
  if (fs.existsSync(EXPORT_FILE)) fs.unlinkSync(EXPORT_FILE);

  const { mock, start, close } = createMockServer();
  await start();
  note(`mock llama-server listening on :${MOCK_PORT}`);

  // 备份并写入测试设置
  const hadSettings = fs.existsSync(SETTINGS_FILE);
  const backup = hadSettings ? fs.readFileSync(SETTINGS_FILE, 'utf8') : null;
  fs.mkdirSync(USER_DATA, { recursive: true });
  fs.writeFileSync(
    SETTINGS_FILE,
    JSON.stringify(
      {
        port: MOCK_PORT,
        modelsDir: MODELS_DIR,
        llamaExe: '',
        ctxSize: 0,
        gpuLayers: 'auto',
        temperature: 0.7,
        systemPrompt: GLOBAL_PROMPT,
        autoStart: true
      },
      null,
      2
    ),
    'utf8'
  );

  const electronPath = require('electron');
  const child = spawn(electronPath, ['.', `--remote-debugging-port=${CDP_PORT}`], {
    cwd: LAUNCHER_DIR,
    env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: 'true', LLAMA_SAVE_TEXT_PATH: EXPORT_FILE },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let childStderr = '';
  child.stderr.on('data', (d) => {
    childStderr += String(d);
    if (childStderr.length > 8000) childStderr = childStderr.slice(-8000);
  });

  let cdp = null;
  let failed = null;
  const jsVal = (v) => JSON.stringify(v);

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

    // ---------------------------------------------------------------- 1. 接管 mock 服务
    const boot = await waitFor(async () => {
      const s = await cdp.evaluate(`(() => ({
        service: document.body.dataset.service,
        models: Number(document.body.dataset.models || 0),
        modelName: document.getElementById('modelName').textContent,
        toggleDisabled: document.getElementById('btnSvcToggle').disabled,
        toggleTitle: document.getElementById('btnSvcToggle').title,
        bannerHidden: document.getElementById('chatBanner').hidden
      }))()`);
      if (s && s.service === 'error') throw new Error(`service error: ${s}`);
      return s && s.service === 'running' && s.models === 3 ? s : null;
    }, 60000, 400, 'adopt mock server + discover models');
    note(`boot: ${JSON.stringify(boot)}`);
    assert(boot.models === 3, '应发现 3 个 mock 模型');
    assert(boot.toggleDisabled === true && /接管/.test(boot.toggleTitle), '外部接管时停止按钮应禁用并提示');
    assert(boot.bannerHidden === true, '有模型时提示条应隐藏');
    assert(/mock-alpha/.test(boot.modelName), `模型选择器应默认选中 mock-alpha，实际 ${boot.modelName}`);

    // ---------------------------------------------------------------- 2. 模型工作区
    await cdp.evaluate(`document.getElementById('navModels').click(); true`);
    await sleep(350);
    const mv = await cdp.evaluate(`(() => {
      const cards = Array.from(document.querySelectorAll('.model-card'));
      return {
        view: document.body.dataset.view,
        cards: cards.length,
        statTotal: document.getElementById('statTotal').textContent,
        statLoaded: document.getElementById('statLoaded').textContent,
        dir: document.getElementById('statDir').textContent,
        alphaFile: (cards.find((c) => c.dataset.id === 'mock-alpha') || {}).textContent || '',
        alphaStatus: (cards.find((c) => c.dataset.id === 'mock-alpha') || { dataset: {} }).dataset.status
      };
    })()`);
    note(`models view: ${JSON.stringify({ ...mv, alphaFile: mv.alphaFile.replace(/\s+/g, ' ').slice(0, 80) })}`);
    assert(mv.view === 'models' && mv.cards === 3, '模型工作区应显示 3 张模型卡片');
    assert(mv.statTotal === '3' && mv.statLoaded === '0', '统计条应为 3 个模型 / 0 个已加载');
    assert(/3\.0 MB/.test(mv.alphaFile) && /mock-alpha\.gguf/.test(mv.alphaFile), '模型卡片应显示文件名与磁盘大小');
    await cdp.screenshot(SHOT.replace(/\.png$/, '-models.png'));

    // 2.1 加载 mock-alpha：请求中 → 加载中 → 已加载
    await cdp.evaluate(`document.querySelector('.model-card[data-id="mock-alpha"] [data-act="load"]').click(); true`);
    await waitFor(async () => cdp.evaluate(`document.querySelector('.model-card[data-id="mock-alpha"]').dataset.status === 'loading'`), 4000, 60, 'mock-alpha loading');
    note('mock-alpha -> loading seen');
    await waitFor(async () => cdp.evaluate(`document.querySelector('.model-card[data-id="mock-alpha"]').dataset.status === 'loaded'`), 8000, 120, 'mock-alpha loaded');
    const loadedUi = await cdp.evaluate(`(() => {
      const c = document.querySelector('.model-card[data-id="mock-alpha"]');
      return { chip: c.querySelector('.mc-chip').textContent, meta: c.querySelector('.mc-meta').textContent, acts: Array.from(c.querySelectorAll('[data-act]')).map((b) => b.dataset.act + ':' + b.textContent) };
    })()`);
    note(`mock-alpha loaded: ${JSON.stringify(loadedUi)}`);
    assert(loadedUi.chip === '已加载', 'chip 应显示 已加载');
    assert(/实例端口/.test(loadedUi.meta), '已加载模型应显示实例端口');
    assert(loadedUi.acts.some((x) => x.startsWith('unload:')) && loadedUi.acts.some((x) => x.startsWith('use:')), '已加载模型应提供 卸载 / 用它对话');
    assert((await cdp.evaluate(`document.getElementById('statLoaded').textContent`)) === '1', 'statLoaded 应为 1');
    await cdp.screenshot(SHOT.replace(/\.png$/, '-models-loaded.png'));

    // 2.2 卸载 mock-alpha
    await cdp.evaluate(`document.querySelector('.model-card[data-id="mock-alpha"] [data-act="unload"]').click(); true`);
    await waitFor(async () => cdp.evaluate(`document.querySelector('.model-card[data-id="mock-alpha"]').dataset.status === 'unloaded'`), 6000, 120, 'mock-alpha unloaded');
    assert((await cdp.evaluate(`document.getElementById('statLoaded').textContent`)) === '0', '卸载后 statLoaded 应为 0');
    assert(mock.models.find((m) => m.id === 'mock-alpha').status === 'unloaded', 'mock 端 alpha 状态应为 unloaded');
    note('mock-alpha unloaded ok');

    // 2.3 加载 mock-fail → failed → 重试 → failed
    await cdp.evaluate(`document.querySelector('.model-card[data-id="mock-fail"] [data-act="load"]').click(); true`);
    await waitFor(async () => cdp.evaluate(`document.querySelector('.model-card[data-id="mock-fail"]').dataset.status === 'failed'`), 8000, 120, 'mock-fail failed');
    const failedUi = await cdp.evaluate(`(() => {
      const c = document.querySelector('.model-card[data-id="mock-fail"]');
      return { chip: c.querySelector('.mc-chip').textContent, acts: Array.from(c.querySelectorAll('[data-act]')).map((b) => b.dataset.act + ':' + b.textContent), toast: document.getElementById('toast').textContent };
    })()`);
    note(`mock-fail failed: ${JSON.stringify(failedUi)}`);
    assert(failedUi.chip === '加载失败', 'chip 应显示 加载失败');
    assert(failedUi.acts.some((x) => x === 'load:重试加载'), '失败卡片应提供 重试加载');
    await cdp.screenshot(SHOT.replace(/\.png$/, '-models-failed.png'));
    const failLoadsBefore = mock.loadLog.filter((x) => x.model === 'mock-fail').length;
    await cdp.evaluate(`document.querySelector('.model-card[data-id="mock-fail"] [data-act="load"]').click(); true`);
    await waitFor(async () => mock.loadLog.filter((x) => x.model === 'mock-fail').length > failLoadsBefore, 4000, 80, 'mock-fail retry request');
    await waitFor(async () => cdp.evaluate(`document.querySelector('.model-card[data-id="mock-fail"]').dataset.status === 'failed'`), 8000, 120, 'mock-fail failed again');
    note(`mock-fail retry -> failed again (loads=${mock.loadLog.filter((x) => x.model === 'mock-fail').length})`);

    // 2.4 「用它对话」切到 mock-beta
    await cdp.evaluate(`document.querySelector('.model-card[data-id="mock-beta"] [data-act="use"]').click(); true`);
    await sleep(320);
    const usedUi = await cdp.evaluate(`({
      view: document.body.dataset.view,
      picker: document.getElementById('modelName').textContent,
      toast: document.getElementById('toast').textContent
    })`);
    note(`use mock-beta: ${JSON.stringify(usedUi)}`);
    assert(usedUi.view === 'chat' && usedUi.picker === 'mock-beta', '「用它对话」应切回对话并选中 mock-beta');

    // ---------------------------------------------------------------- 3. 智能体工作区
    await cdp.evaluate(`document.getElementById('navAgents').click(); true`);
    await sleep(320);
    const av = await cdp.evaluate(`(() => {
      const cards = Array.from(document.querySelectorAll('.agent-card'));
      const gen = document.querySelector('.agent-card[data-id="general"]');
      const coder = document.querySelector('.agent-card[data-id="coder"]');
      return {
        view: document.body.dataset.view,
        cards: cards.length,
        generalActs: Array.from(gen.querySelectorAll('[data-act]')).map((b) => b.dataset.act),
        generalCustomBadge: !!gen.querySelector('.ac-badge.is-custom'),
        generalActive: gen.classList.contains('is-active'),
        coderTemp: coder.querySelector('.ac-meta').textContent,
        sidebar: document.querySelectorAll('.agent-list-item').length,
        sidebarTags: Array.from(document.querySelectorAll('.agent-list-item')).map((x) => x.querySelector('.ali-tag').textContent)
      };
    })()`);
    note(`agents view: ${JSON.stringify(av)}`);
    assert(av.view === 'agents' && av.cards === 6 && av.sidebar === 6, '智能体工作区应有 6 个内置智能体');
    assert(av.generalActs.length === 2 && av.generalActs.includes('copy') && !av.generalActs.includes('delete'), '内置智能体只应提供 开始对话 / 复制为我的');
    assert(av.generalCustomBadge === false, '内置智能体不应显示「自定义」徽标');
    assert(av.generalActive === true, '默认当前智能体应为通用助手');
    assert(/0\.30/.test(av.coderTemp), '代码搭子温度应为 0.30');
    assert(av.sidebarTags.filter((t) => t === '内置').length === 5 && av.sidebarTags.filter((t) => t === '当前').length === 1, '侧栏标签应为 5 内置 + 1 当前');

    // 3.1 新建校验：空名称报错
    await cdp.evaluate(`document.getElementById('btnNewAgent2').click(); true`);
    await sleep(260);
    await cdp.evaluate(`document.getElementById('btnAgentSave').click(); true`);
    await sleep(160);
    const blankErr = await cdp.evaluate(`(() => {
      const err = document.getElementById('agentFormError');
      return { open: !document.getElementById('agentModal').hidden, hidden: err.hidden, text: err.textContent, focus: document.activeElement && document.activeElement.id };
    })()`);
    note(`blank save: ${JSON.stringify(blankErr)}`);
    assert(blankErr.open === true && blankErr.hidden === false && /名称/.test(blankErr.text), '空名称应停留在弹窗并提示');
    assert(blankErr.focus === 'inputAgentName', '校验失败应聚焦名称输入框');

    // 3.2 新建自定义智能体
    await cdp.evaluate(`(() => {
      document.getElementById('inputAgentName').value = '周报小助手';
      document.getElementById('inputAgentDesc').value = '把流水账整理成周报';
      document.getElementById('inputAgentPrompt').value = '你是一名周报编辑，把用户的工作记录整理成「本周完成 / 下周计划 / 风险与求助」三部分。';
      const t = document.getElementById('inputAgentTemp');
      t.value = '0.35';
      t.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('inputAgentSuggest').value = '帮我整理这周的周报\\n把这段流水账改写成周报';
      document.querySelector('#agentIconRow .icon-opt[data-icon="summary"]').click();
      return true;
    })()`);
    await sleep(150);
    const draftUi = await cdp.evaluate(`({
      tempLabel: document.getElementById('agentTempVal').textContent,
      selectedIcon: (document.querySelector('#agentIconRow .icon-opt.is-selected') || { dataset: {} }).dataset.icon
    })`);
    assert(draftUi.tempLabel === '0.35' && draftUi.selectedIcon === 'summary', `弹窗草稿状态异常：${JSON.stringify(draftUi)}`);
    await cdp.screenshot(SHOT.replace(/\.png$/, '-agent-modal.png'));
    await cdp.evaluate(`document.getElementById('btnAgentSave').click(); true`);
    await sleep(350);
    const created = await cdp.evaluate(`(() => {
      const list = JSON.parse(localStorage.getItem('llamaLauncher.agents.v3') || '[]');
      const a = list[0] || {};
      return {
        modalHidden: document.getElementById('agentModal').hidden,
        count: list.length,
        id: a.id,
        name: a.name,
        icon: a.icon,
        temp: a.temperature,
        suggestions: a.suggestions,
        cards: document.querySelectorAll('.agent-card').length,
        chip: document.getElementById('agentChipName').textContent,
        toast: document.getElementById('toast').textContent,
        activeCards: Array.from(document.querySelectorAll('.agent-card.is-active')).map((c) => c.dataset.id)
      };
    })()`);
    note(`created: ${JSON.stringify(created)}`);
    assert(created.modalHidden === true && created.count === 1, '保存后弹窗关闭并写入 1 个自定义智能体');
    assert(created.name === '周报小助手' && created.icon === 'summary' && created.temp === 0.35, '自定义智能体字段应保存正确');
    assert(Array.isArray(created.suggestions) && created.suggestions.length === 2, '建议开场应有 2 条');
    assert(created.cards === 7 && created.chip === '周报小助手', '新智能体应成为当前智能体并显示在 chip');
    assert(created.activeCards.length === 1 && created.activeCards[0] === created.id, '新智能体卡片应标记为当前');
    const weeklyId = created.id;

    // 3.3 复制内置智能体 → 编辑 → 两步删除
    await cdp.evaluate(`document.querySelector('.agent-card[data-id="coder"] [data-act="copy"]').click(); true`);
    await sleep(260);
    const copyModal = await cdp.evaluate(`({
      title: document.getElementById('agentModalTitle').textContent,
      name: document.getElementById('inputAgentName').value,
      temp: document.getElementById('inputAgentTemp').value,
      icon: (document.querySelector('#agentIconRow .icon-opt.is-selected') || { dataset: {} }).dataset.icon
    })`);
    note(`copy modal: ${JSON.stringify(copyModal)}`);
    assert(copyModal.title === '复制为我的智能体' && /代码搭子/.test(copyModal.name) && copyModal.icon === 'code', '复制内置智能体应预填名称/图标/提示词');
    await cdp.evaluate(`(() => { document.getElementById('inputAgentName').value = '测试代码助手'; document.getElementById('btnAgentSave').click(); return true; })()`);
    await sleep(350);
    const afterCopy = await cdp.evaluate(`(() => {
      const list = JSON.parse(localStorage.getItem('llamaLauncher.agents.v3') || '[]');
      const a = list.find((x) => x.name === '测试代码助手');
      return { count: list.length, id: a ? a.id : '', temp: a ? a.temperature : null, cards: document.querySelectorAll('.agent-card').length };
    })()`);
    note(`after copy: ${JSON.stringify(afterCopy)}`);
    assert(afterCopy.count === 2 && afterCopy.id && afterCopy.temp === 0.3 && afterCopy.cards === 8, '复制后应有 2 个自定义智能体');
    const copyId = afterCopy.id;

    await cdp.evaluate(`document.querySelector('.agent-card[data-id="${copyId}"] [data-act="edit"]').click(); true`);
    await sleep(260);
    const editModal = await cdp.evaluate(`({
      title: document.getElementById('agentModalTitle').textContent,
      name: document.getElementById('inputAgentName').value,
      temp: document.getElementById('inputAgentTemp').value
    })`);
    assert(editModal.title === '编辑智能体' && editModal.name === '测试代码助手' && editModal.temp === '0.3', `编辑弹窗预填异常：${JSON.stringify(editModal)}`);
    await cdp.evaluate(`(() => {
      document.getElementById('inputAgentName').value = '测试代码助手2';
      const t = document.getElementById('inputAgentTemp');
      t.value = '0.5';
      t.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btnAgentSave').click();
      return true;
    })()`);
    await sleep(350);
    const afterEdit = await cdp.evaluate(`(() => {
      const list = JSON.parse(localStorage.getItem('llamaLauncher.agents.v3') || '[]');
      const a = list.find((x) => x.id === ${jsVal(copyId)});
      return { name: a ? a.name : '', temp: a ? a.temperature : null, count: list.length };
    })()`);
    note(`after edit: ${JSON.stringify(afterEdit)}`);
    assert(afterEdit.name === '测试代码助手2' && afterEdit.temp === 0.5 && afterEdit.count === 2, '编辑应更新名称与温度且不新增条目');

    // 两步删除
    await cdp.evaluate(`document.querySelector('.agent-card[data-id="${copyId}"] [data-act="delete"]').click(); true`);
    await sleep(200);
    const del1 = await cdp.evaluate(`(() => {
      const c = document.querySelector('.agent-card[data-id="${copyId}"]');
      return { exists: !!c, text: c ? c.querySelector('[data-act="delete"]').textContent : '', count: JSON.parse(localStorage.getItem('llamaLauncher.agents.v3') || '[]').length };
    })()`);
    note(`delete first click: ${JSON.stringify(del1)}`);
    assert(del1.exists && del1.text === '再点一次确认' && del1.count === 2, '第一次点击删除应进入确认态，不立即删除');
    await cdp.evaluate(`document.querySelector('.agent-card[data-id="${copyId}"] [data-act="delete"]').click(); true`);
    await sleep(280);
    const del2 = await cdp.evaluate(`(() => {
      const list = JSON.parse(localStorage.getItem('llamaLauncher.agents.v3') || '[]');
      return { exists: !!document.querySelector('.agent-card[data-id="${copyId}"]'), count: list.length, cards: document.querySelectorAll('.agent-card').length, toast: document.getElementById('toast').textContent };
    })()`);
    note(`delete second click: ${JSON.stringify(del2)}`);
    assert(del2.exists === false && del2.count === 1 && del2.cards === 7, '第二次点击应删除自定义智能体');
    await cdp.screenshot(SHOT.replace(/\.png$/, '-agents.png'));

    // ---------------------------------------------------------------- 4. 用自定义智能体对话
    await cdp.evaluate(`document.querySelector('.agent-card[data-id="${weeklyId}"] [data-act="start"]').click(); true`);
    await sleep(360);
    const chatReady = await cdp.evaluate(`({
      view: document.body.dataset.view,
      chip: document.getElementById('agentChipName').textContent,
      title: document.getElementById('emptyTitle').textContent,
      sub: document.getElementById('emptySub').textContent,
      suggestions: Array.from(document.querySelectorAll('.suggest-card')).map((c) => c.dataset.prompt),
      gen: document.getElementById('genParams').textContent,
      emptyHidden: document.getElementById('emptyState').hidden
    })`);
    note(`chat with agent: ${JSON.stringify(chatReady)}`);
    assert(chatReady.view === 'chat' && chatReady.emptyHidden === false, '开始对话应回到对话欢迎页');
    assert(chatReady.chip === '周报小助手' && chatReady.title === '和「周报小助手」聊聊吧', '欢迎页标题与 chip 应随智能体变化');
    assert(chatReady.suggestions.length === 2 && chatReady.suggestions[0] === '帮我整理这周的周报', '建议卡应来自自定义智能体');
    assert(/温度 0\.35/.test(chatReady.gen) && /智能体 周报小助手/.test(chatReady.gen), `底部参数应显示智能体温度 0.35，实际 ${chatReady.gen}`);
    await cdp.screenshot(SHOT.replace(/\.png$/, '-chat-welcome.png'));

    const reqBase = mock.requests.length;
    await cdp.evaluate(`document.querySelector('.suggest-card').click(); true`);
    await waitFor(async () => mock.requests.length > reqBase, 6000, 100, 'chat request received');
    const turn1 = await waitFor(async () => {
      const s = await cdp.evaluate(`(() => {
        const rows = document.querySelectorAll('.msg-assistant');
        if (!rows.length) return null;
        const last = rows[rows.length - 1];
        if (last.classList.contains('is-streaming')) return null;
        return {
          content: (last.querySelector('.msg-content') || {}).textContent || '',
          error: (last.querySelector('.msg-error') || {}).textContent || '',
          meta: (last.querySelector('.msg-meta') || {}).textContent || '',
          actions: !!last.querySelector('.msg-actions'),
          agentId: (JSON.parse(localStorage.getItem('llamaLauncher.conversations.v2') || '[]')[0] || {}).agentId,
          convGlyph: document.querySelectorAll('.conv-item .conv-agent').length
        };
      })()`);
      return s || null;
    }, 15000, 150, 'first mock reply');
    note(`turn1: ${JSON.stringify(turn1)}`);
    const req1 = mock.requests[reqBase];
    const sys1 = (req1.messages.find((m) => m.role === 'system') || {}).content || '';
    note(`req1: model=${req1.model} temp=${req1.temperature} systemLen=${sys1.length}`);
    assert(/temperature=0\.35/.test(turn1.content) && /含全局=是/.test(turn1.content) && /含周报编辑=是/.test(turn1.content), `回复应反映请求参数：${turn1.content}`);
    assert(/42\.5 tok\/s/.test(turn1.meta.replace(/\s+/g, ' ')), '回复 meta 应显示 tok/s');
    assert(req1.model === 'mock-beta' && req1.temperature === 0.35 && req1.stream === true, '请求体 model / temperature / stream 不正确');
    assert(sys1.startsWith('你是一名周报编辑') && sys1.endsWith(GLOBAL_PROMPT), '系统提示词应为 智能体提示词 + 全局提示词');
    assert(turn1.agentId === weeklyId && turn1.convGlyph === 1, '会话应记住 agentId，侧栏应显示智能体标记');
    await sleep(300);
    await cdp.screenshot(SHOT.replace(/\.png$/, '-chat-agent.png'));

    // ---------------------------------------------------------------- 5. 错误分支
    await cdp.evaluate(`(() => { const i = document.getElementById('input'); i.value = '请触发错误'; i.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('btnSend').click(); return true; })()`);
    const errTurn = await waitFor(async () => {
      const s = await cdp.evaluate(`(() => {
        const rows = document.querySelectorAll('.msg-assistant');
        const last = rows[rows.length - 1];
        if (!last || last.classList.contains('is-streaming')) return null;
        const errEl = last.querySelector('.msg-error');
        return {
          error: errEl ? errEl.textContent : '',
          rows: rows.length,
          toast: document.getElementById('toast').textContent,
          toastError: document.getElementById('toast').classList.contains('is-error'),
          sendStop: document.getElementById('btnSend').classList.contains('is-stop')
        };
      })()`);
      return s && s.error ? s : null;
    }, 12000, 150, 'error branch');
    note(`error turn: ${JSON.stringify(errTurn)}`);
    assert(errTurn.error === '模拟推理失败：上游引擎报错', `错误文案应来自 error.message，实际 ${errTurn.error}`);
    assert(/生成失败/.test(errTurn.toast) && errTurn.toastError === true, '生成失败应有错误 toast');
    assert(errTurn.sendStop === false, '失败后发送按钮应恢复');
    const iconErr = await cdp.evaluate(`Array.from(document.querySelectorAll('.suggest-card')).every((b) => !b.disabled)`);
    assert(iconErr === true, '失败后建议卡应恢复可点击');
    await sleep(250);
    await cdp.screenshot(SHOT.replace(/\.png$/, '-chat-error.png'));

    // ---------------------------------------------------------------- 6. 慢速流 + 中途停止 + 流式中禁止切换智能体
    await cdp.evaluate(`(() => { const i = document.getElementById('input'); i.value = '慢速输出一下'; i.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('btnSend').click(); return true; })()`);
    await waitFor(async () => cdp.evaluate(`!!document.querySelector('.msg-assistant.is-streaming') && document.getElementById('btnSend').classList.contains('is-stop')`), 6000, 80, 'slow stream start');
    await waitFor(async () => cdp.evaluate(`(document.querySelector('.msg-assistant.is-streaming .msg-content') || {}).textContent.includes('慢速数据块')`), 5000, 100, 'slow chunk received');
    await cdp.evaluate(`document.querySelector('.agent-list-item[data-id="general"]').click(); true`);
    await sleep(220);
    const duringStream = await cdp.evaluate(`({
      view: document.body.dataset.view,
      toast: document.getElementById('toast').textContent,
      chip: document.getElementById('agentChipName').textContent,
      streaming: !!document.querySelector('.msg-assistant.is-streaming')
    })`);
    note(`during stream agent switch: ${JSON.stringify(duringStream)}`);
    assert(duringStream.view === 'chat' && duringStream.streaming === true && duringStream.chip === '周报小助手', '流式中应禁止切换智能体');
    assert(/正在生成回复/.test(duringStream.toast), '流式中切换智能体应给出提示');
    await cdp.evaluate(`document.getElementById('btnSend').click(); true`);
    const stopTurn = await waitFor(async () => {
      const s = await cdp.evaluate(`(() => {
        const rows = document.querySelectorAll('.msg-assistant');
        const last = rows[rows.length - 1];
        if (!last || last.classList.contains('is-streaming')) return null;
        return {
          stopped: !!last.querySelector('.msg-stopped'),
          error: (last.querySelector('.msg-error') || {}).textContent || '',
          len: ((last.querySelector('.msg-content') || {}).textContent || '').length,
          sendStop: document.getElementById('btnSend').classList.contains('is-stop'),
          rows: rows.length
        };
      })()`);
      return s || null;
    }, 8000, 120, 'stopped reply');
    note(`stopped turn: ${JSON.stringify(stopTurn)}`);
    assert(stopTurn.rows === 3 && stopTurn.stopped === true && !stopTurn.error && stopTurn.sendStop === false, '中途停止应显示已停止生成且无错误');
    await sleep(220);
    await cdp.screenshot(SHOT.replace(/\.png$/, '-chat-stopped.png'));

    // ---------------------------------------------------------------- 7. 导出 Markdown
    await cdp.evaluate(`document.getElementById('btnExportChat').click(); true`);
    await waitFor(async () => fs.existsSync(EXPORT_FILE), 5000, 100, 'export file');
    const md = fs.readFileSync(EXPORT_FILE, 'utf8');
    note(`export: ${md.length} chars, head=${JSON.stringify(md.split('\n').slice(0, 6).join(' | '))}`);
    assert(/^# 帮我整理这周的周报/m.test(md), '导出应以会话标题作为一级标题');
    assert(md.includes('- 模型：mock-beta') && md.includes('- 智能体：周报小助手'), '导出应包含模型与智能体');
    assert(md.includes('## 用户\n\n请触发错误') && md.includes('> 生成失败：模拟推理失败：上游引擎报错'), '导出应包含错误消息');
    assert(md.includes('（已停止生成）'), '导出应标记已停止生成');
    assert((md.match(/^## 助手/gm) || []).length === 3, '导出应包含 3 条助手消息');

    // ---------------------------------------------------------------- 8. 设置抽屉：外部服务改端口被拒 + 全局温度（固定温度智能体不受影响）
    await cdp.evaluate(`document.getElementById('btnSettings').click(); true`);
    await sleep(420);
    const drawer = await cdp.evaluate(`({
      open: document.body.dataset.drawer === 'open',
      port: document.getElementById('inputPort').value,
      temp: document.getElementById('inputTemp').value,
      system: document.getElementById('inputSystem').value
    })`);
    note(`drawer: ${JSON.stringify(drawer)}`);
    assert(drawer.open && drawer.port === String(MOCK_PORT) && drawer.temp === '0.7' && drawer.system === GLOBAL_PROMPT, '设置抽屉应回显当前设置');
    await cdp.evaluate(`(() => {
      const p = document.getElementById('inputPort');
      p.value = '9999';
      p.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btnPortSave').click();
      return true;
    })()`);
    const portRejected = await waitFor(async () => {
      const s = await cdp.evaluate(`({ toast: document.getElementById('toast').textContent, err: document.getElementById('toast').classList.contains('is-error') })`);
      return /外部/.test(s.toast) ? s : null;
    }, 5000, 120, 'external port rejection toast');
    note(`port rejected: ${JSON.stringify(portRejected)}`);
    assert(portRejected.err === true, '外部服务改端口被拒应为错误 toast');
    const savedSettings = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    assert(savedSettings.port === MOCK_PORT, 'settings.json 端口不应被改动');

    await cdp.evaluate(`(() => {
      const t = document.getElementById('inputTemp');
      t.value = '0.9';
      t.dispatchEvent(new Event('input', { bubbles: true }));
      t.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    await waitFor(async () => cdp.evaluate(`document.getElementById('tempVal').textContent === '0.90' && document.getElementById('toast').textContent.includes('0.90')`), 6000, 120, 'global temperature saved');
    const genFixed = await cdp.evaluate(`document.getElementById('genParams').textContent`);
    note(`gen after global temp 0.90 (fixed-temp agent): ${genFixed}`);
    assert(/温度 0\.35/.test(genFixed), '固定温度智能体的底部参数不应被全局温度覆盖');
    await cdp.evaluate(`document.getElementById('btnCloseDrawer').click(); true`);
    await sleep(320);

    // ---------------------------------------------------------------- 9. 新建会话切回「通用助手」：跟随全局温度 0.90，会话切换恢复智能体
    await cdp.evaluate(`document.getElementById('navAgents').click(); true`);
    await sleep(300);
    await cdp.evaluate(`document.querySelector('.agent-card[data-id="general"] [data-act="start"]').click(); true`);
    await sleep(340);
    const generalChat = await cdp.evaluate(`({
      view: document.body.dataset.view,
      title: document.getElementById('emptyTitle').textContent,
      chip: document.getElementById('agentChipName').textContent,
      gen: document.getElementById('genParams').textContent,
      suggestions: document.querySelectorAll('.suggest-card').length,
      convs: document.querySelectorAll('.conv-item').length
    })`);
    note(`general chat: ${JSON.stringify(generalChat)}`);
    assert(generalChat.view === 'chat' && generalChat.title === '今天想聊点什么？' && generalChat.chip === '通用助手', '应切回通用助手欢迎页');
    assert(/温度 0\.90/.test(generalChat.gen), `通用助手应跟随全局温度 0.90，实际 ${generalChat.gen}`);

    const reqBase2 = mock.requests.length;
    await cdp.evaluate(`(() => { const i = document.getElementById('input'); i.value = '你好呀'; i.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('btnSend').click(); return true; })()`);
    await waitFor(async () => mock.requests.length > reqBase2, 6000, 100, 'general chat request');
    await waitFor(async () => {
      return cdp.evaluate(`document.querySelectorAll('.msg-assistant').length >= 1 && !document.querySelector('.msg-assistant.is-streaming')`);
    }, 12000, 150, 'general reply');
    const req2 = mock.requests[reqBase2];
    const sys2 = (req2.messages.find((m) => m.role === 'system') || {}).content || '';
    const generalPrompt = await cdp.evaluate(`document.querySelector('.agent-card[data-id="general"] .ac-prompt').textContent`);
    const generalSysExpected = `${generalPrompt}\n\n${GLOBAL_PROMPT}`;
    const sysMatch = sys2 === generalSysExpected;
    note(`req2: model=${req2.model} temp=${req2.temperature} sysMatch=${sysMatch} sysLen=${sys2.length}`);
    assert(req2.temperature === 0.9, '通用助手请求 temperature 应为 0.90');
    assert(sysMatch, '通用助手系统提示词应为 内置提示词 + 全局提示词');
    await sleep(300);

    // 切回第一条会话（周报小助手）
    const convSwitch = await cdp.evaluate(`(() => {
      const items = Array.from(document.querySelectorAll('.conv-item'));
      const target = items.find((el) => el.textContent.includes('帮我整理这周的周报'));
      if (!target) return { found: false, titles: items.map((x) => x.textContent) };
      target.click();
      return { found: true, total: items.length };
    })()`);
    note(`switch to weekly conv: ${JSON.stringify(convSwitch)}`);
    assert(convSwitch.found === true && convSwitch.total === 2, '会话列表应有 2 个会话');
    await sleep(380);
    const restored = await cdp.evaluate(`({
      chip: document.getElementById('agentChipName').textContent,
      gen: document.getElementById('genParams').textContent,
      rows: document.querySelectorAll('.msg').length,
      emptyHidden: document.getElementById('emptyState').hidden,
      activeAgentTag: (document.querySelector('.agent-list-item.is-active .ali-name') || {}).textContent || ''
    })`);
    note(`restored weekly conv: ${JSON.stringify(restored)}`);
    assert(restored.chip === '周报小助手' && /温度 0\.35/.test(restored.gen), '切回旧会话应恢复其智能体与温度');
    assert(restored.rows === 6 && restored.emptyHidden === true, '切回旧会话应恢复 3 轮共 6 条消息');

    // ---------------------------------------------------------------- 10. 清理 & 关闭
    await cdp.evaluate(`(() => {
      ['llamaLauncher.conversations.v2', 'llamaLauncher.model.v2', 'llamaLauncher.agents.v3', 'llamaLauncher.agent.v3'].forEach((k) => localStorage.removeItem(k));
      return true;
    })()`);
    note('localStorage cleared');
    const closeResult = await cdp.evaluate(`(async () => {
      const r = await window.launcher.saveText({ defaultName: 'x.md', content: 'probe' });
      return r;
    })()`);
    note(`saveText probe: ${JSON.stringify(closeResult)}`);
    assert(closeResult && closeResult.saved === true && closeResult.path === EXPORT_FILE, 'saveText 应直写到 LLAMA_SAVE_TEXT_PATH');

    await cdp.evaluate(`window.launcher.win.close(); true`);
    cdp.close();
    cdp = null;
    await waitFor(async () => child.exitCode !== null || child.killed, 15000, 200, 'app exit');
    note(`app exited (code=${child.exitCode})`);
    await sleep(700);
    const tl = execFileSync('tasklist', ['/FI', 'IMAGENAME eq llama.exe', '/NH'], { encoding: 'utf8', windowsHide: true });
    const leftover = /llama\.exe/i.test(tl);
    note(`leftover llama.exe=${leftover}`);
    assert(!leftover, '关闭客户端后不应残留 llama.exe');
    note('E2E-MOCK PASS');
  } catch (err) {
    failed = err;
    log(`E2E-MOCK FAIL: ${err.message}`);
    if (childStderr.trim()) log(`stderr tail:\n${childStderr.trim().slice(-1500)}`);
    try {
      if (cdp) {
        await cdp.evaluate(`['llamaLauncher.conversations.v2', 'llamaLauncher.model.v2', 'llamaLauncher.agents.v3', 'llamaLauncher.agent.v3'].forEach((k) => localStorage.removeItem(k)); true`);
        await cdp.evaluate(`window.launcher.win.close(); true`);
      }
    } catch {
      /* ignore */
    }
    await sleep(1000);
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
      await close();
    } catch {
      /* ignore */
    }
    try {
      if (hadSettings) fs.writeFileSync(SETTINGS_FILE, backup, 'utf8');
      else if (fs.existsSync(SETTINGS_FILE)) fs.unlinkSync(SETTINGS_FILE);
    } catch (err) {
      log(`restore settings failed: ${err.message}`);
    }
    cleanupArtifacts();
    try {
      fs.writeFileSync(SHOT.replace(/\.png$/, '.report.txt'), `${report.join('\n')}\n${failed ? 'E2E_MOCK_FAIL ' + failed.message : 'E2E_MOCK_PASS'}\n`, 'utf8');
    } catch {
      /* ignore */
    }
  }
  if (failed) process.exitCode = 1;
}

main().catch((err) => {
  console.error('[e2e-mock] fatal:', err);
  process.exitCode = 1;
});