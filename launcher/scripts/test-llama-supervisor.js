'use strict';

/**
 * v4.8.0 架构 P2a · llama-supervisor 单元测试（纯 Node，假子进程 + 假 /health + 假计时器）
 *
 * 覆盖 src/main/llama-supervisor.js：
 *   A. 纯函数：classifyLlamaLine / attachLineReader（ANSI 与 \r\n/\r 分行）/ buildTag
 *   B. exe 定位：llamaCandidates / resolveLlama（custom → 环境变量 → 内置；开发版与打包版路径）/ probeLlamaVersion
 *   C. 参数拼装：resolveEffectiveCtxSize（ctxSize=0 → 最大模型组 nativeCtx → 回退 16384）/ buildServeArgs
 *   D. 状态机与生命周期：找不到 exe / 接管外部服务 / 端口被占用 / 正常 spawn → starting → running / 进程意外退出 / 停止（taskkill + 6s 兜底）/ 重启 / killChildSync
 *   E. 健康轮询：starting → running 转正；外部服务连续 4 次失败回收；mlock 回退提示只触发一次且日志分类正确
 *   F. waitForServerHealthy：ok / error 立即失败 / 超时
 */

const assert = require('assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

const ROOT = path.resolve(__dirname, '..');
const mod = require(path.join(ROOT, 'src', 'main', 'llama-supervisor.js'));
const { createLlamaSupervisor, classifyLlamaLine, attachLineReader, buildTag, stripAnsi, LOCK_FALLBACK_RE, LOCK_FALLBACK_HINT } = mod;

let passed = 0;
let failed = 0;
const results = [];
function test(name, fn) {
  try {
    fn();
    passed += 1;
    results.push({ name, ok: true });
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed += 1;
    results.push({ name, ok: false, error: (err && err.message) || String(err) });
    console.error(`  FAIL ${name} — ${(err && err.message) || err}`);
  }
}
async function testAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    results.push({ name, ok: true });
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed += 1;
    results.push({ name, ok: false, error: (err && err.message) || String(err) });
    console.error(`  FAIL ${name} — ${(err && err.message) || err}`);
  }
}

// ---------------------------------------------------------------------------
// 测试替身
// ---------------------------------------------------------------------------

function makeFakeTimers() {
  let now = 0;
  let seq = 1;
  const tasks = new Map();
  const timers = {
    setInterval: (fn, ms) => {
      const id = seq++;
      tasks.set(id, { fn, ms, next: now + ms, repeat: true });
      return id;
    },
    clearInterval: (id) => tasks.delete(id),
    setTimeout: (fn, ms) => {
      const id = seq++;
      tasks.set(id, { fn, ms, next: now + ms, repeat: false });
      return id;
    },
    clearTimeout: (id) => tasks.delete(id),
    now: () => now
  };
  async function flush() {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  }
  async function advance(ms) {
    const target = now + ms;
    for (;;) {
      let nextId = null;
      let nextAt = Infinity;
      for (const [id, t] of tasks) {
        if (t.next <= target && t.next < nextAt) {
          nextAt = t.next;
          nextId = id;
        }
      }
      if (nextId === null) break;
      const t = tasks.get(nextId);
      now = t.next;
      if (t.repeat) t.next = now + t.ms;
      else tasks.delete(nextId);
      t.fn();
      await flush();
    }
    now = target;
    await flush();
  }
  return { timers, advance, tasks };
}

function makeFakeProc(pid) {
  const proc = new EventEmitter();
  proc.pid = pid;
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = false;
  proc.kill = () => {
    proc.killed = true;
  };
  return proc;
}

function makeFakeHttp() {
  let responder = () => ({ code: 200, body: { status: 'ok' } });
  const requested = [];
  const http = {
    get: (opts, cb) => {
      requested.push({ host: opts.host, port: opts.port, path: opts.path });
      const req = {
        _timeout: null,
        _error: null,
        destroyed: false,
        on(ev, fn) {
          if (ev === 'timeout') req._timeout = fn;
          if (ev === 'error') req._error = fn;
          return req;
        },
        destroy() {
          req.destroyed = true;
        }
      };
      setImmediate(() => {
        const r = responder(opts.port);
        if (r === 'timeout') {
          if (req._timeout) req._timeout();
          return;
        }
        if (r === 'down') {
          if (req._error) req._error(new Error('ECONNREFUSED'));
          return;
        }
        const res = new EventEmitter();
        res.statusCode = r.code;
        res.setEncoding = () => {};
        cb(res);
        setImmediate(() => {
          res.emit('data', JSON.stringify(r.body || {}));
          res.emit('end');
        });
      });
      return req;
    }
  };
  return { http, requested, setResponder: (fn) => (responder = fn) };
}

const BASE_SETTINGS = {
  port: 19931,
  llamaExe: '',
  modelsDir: 'C:\\mock-models',
  ctxSize: 16384,
  parallelSlots: 1,
  gpuLayers: 'auto',
  flashAttn: 'on',
  kvCacheType: 'f16',
  loadMode: 'auto',
  threads: -1,
  threadsBatch: 0,
  batchSize: 2048,
  ubatchSize: 512,
  reasoningPreserve: false
};

/** 构造一套完整替身环境 + supervisor */
function setup(over = {}) {
  const ft = makeFakeTimers();
  const fakeHttp = makeFakeHttp();
  const logs = [];
  const states = [];
  const lockFallbacks = [];
  const spawnCalls = [];
  const execCalls = [];
  const execSyncCalls = [];
  const settings = { ...BASE_SETTINGS, ...(over.settings || {}) };
  let spawnImpl = over.spawnImpl;
  let procCount = 0;
  const deps = {
    fs: over.fs || { existsSync: () => true },
    path,
    http: fakeHttp.http,
    timers: ft.timers,
    HOST: '127.0.0.1',
    DEFAULT_PORT: 9931,
    baseDir: over.baseDir || '/app/launcher/src',
    env: over.env || {},
    isPackaged: over.isPackaged || false,
    resourcesPath: over.resourcesPath || '',
    getSettings: () => settings,
    scanModels: over.scanModels || (() => ({ groups: [] })),
    getUserDataDir: () => over.userDataDir || os.tmpdir(),
    pushLog: (line, level) => logs.push({ line, level }),
    onStateChange: () => states.push({ ...sup.currentState() }),
    onLockFallback: (p) => lockFallbacks.push(p),
    spawn: (exe, args, opts) => {
      spawnCalls.push({ exe, args, opts });
      if (spawnImpl) return spawnImpl(exe, args, opts);
      procCount += 1;
      return makeFakeProc(4000 + procCount);
    },
    execFile: (file, args, opts, cb) => {
      execCalls.push({ file, args, opts });
    },
    execFileSync: (file, args, opts) => {
      execSyncCalls.push({ file, args, opts });
      return '';
    }
  };
  const sup = createLlamaSupervisor(deps);
  return { sup, ft, fakeHttp, logs, states, lockFallbacks, spawnCalls, execCalls, execSyncCalls, settings, setSpawn: (fn) => (spawnImpl = fn) };
}

async function main() {
  // -------------------------------------------------------------------------
  // A. 纯函数
  // -------------------------------------------------------------------------
  test('classifyLlamaLine：错误 / 警告 / 普通行分级', () => {
    assert.strictEqual(classifyLlamaLine('llama_model_load: error loading model'), 'error');
    assert.strictEqual(classifyLlamaLine('srv  E srv_params: fatal'), 'error');
    assert.strictEqual(classifyLlamaLine('failed to VirtualLock 1024-byte buffer'), 'error');
    assert.strictEqual(classifyLlamaLine('srv  W llama_context: n_ctx limits'), 'warn');
    assert.strictEqual(classifyLlamaLine('warning: something'), 'warn');
    assert.strictEqual(classifyLlamaLine('main: server is listening on http://127.0.0.1:9931'), 'info');
  });

  await testAsync('stripAnsi / attachLineReader：剥离 ANSI、兼容 \\r\\n 与 \\r 进度行、超长残行截断、结束冲刷尾行', async () => {
    assert.strictEqual(stripAnsi('\x1b[32mok\x1b[0m'), 'ok');
    const out = [];
    const s = new PassThrough();
    attachLineReader(s, (l) => out.push(l));
    s.write('\x1b[31mline-1\x1b[0m\r\nline-2\nprog 10%\rprog 20%\r');
    s.write('tail-without-newline');
    s.end();
    await new Promise((res) => setImmediate(res));
    assert.deepStrictEqual(out, ['line-1', 'line-2', 'prog 10%', 'prog 20%', 'tail-without-newline']);

    // 单段无换行超过 16KB 时截断冲刷，不无限累积
    const big = [];
    const s2 = new PassThrough();
    attachLineReader(s2, (l) => big.push(l));
    s2.write('x'.repeat(20000));
    assert.strictEqual(big.length, 1);
    assert.strictEqual(big[0].length, 2000);
    assert.strictEqual(attachLineReader(null, () => {}), undefined);
  });

  test('buildTag：优先取 build 编号，否则取版本首词', () => {
    assert.strictEqual(buildTag('version: 1.2.0-dev (build 13800)'), 'b13800');
    assert.strictEqual(buildTag('build 4700'), 'b4700');
    assert.strictEqual(buildTag('c66e7d1-3234'), 'c66e7d1-3234');
    assert.strictEqual(buildTag(''), '');
    assert.strictEqual(buildTag(null), '');
  });

  // -------------------------------------------------------------------------
  // B. exe 定位
  // -------------------------------------------------------------------------
  test('llamaCandidates：custom → LLAMA_LAUNCHER_ENGINE_DIR → 开发版内置（vendor/llama 与项目根）；打包版走 resources/llama', () => {
    let r = setup({ settings: { llamaExe: '/custom/llama.exe' }, env: { LLAMA_LAUNCHER_ENGINE_DIR: '/envdir' }, baseDir: '/app/launcher/src' });
    const dev = r.sup.llamaCandidates().map((c) => `${c.source}:${c.exe}`);
    assert.deepStrictEqual(dev, [
      'custom:/custom/llama.exe',
      `bundled:${path.join('/envdir', 'llama.exe')}`,
      `bundled:${path.join('/app/launcher/src', '..', 'vendor', 'llama', 'llama.exe')}`,
      `bundled:${path.join('/app/launcher/src', '..', '..', 'llama.exe')}`
    ]);

    r = setup({ isPackaged: true, resourcesPath: '/Program/Resources', baseDir: '/whatever' });
    assert.deepStrictEqual(r.sup.llamaCandidates().map((c) => c.exe), [path.join('/Program/Resources', 'llama', 'llama.exe')]);
  });

  test('resolveLlama：按候选顺序取第一个存在的；都不存在返回 null', () => {
    const want = path.join('/app/launcher/src', '..', 'vendor', 'llama', 'llama.exe');
    const existing = new Set([want]);
    let r = setup({ fs: { existsSync: (p) => existing.has(String(p)) }, baseDir: '/app/launcher/src' });
    assert.deepStrictEqual(r.sup.resolveLlama(), { exe: want, source: 'bundled' });

    r = setup({ fs: { existsSync: () => false } });
    assert.strictEqual(r.sup.resolveLlama(), null);
  });

  await testAsync('probeLlamaVersion：解析 "version:" 行；非零退出或无匹配返回空串', async () => {
    let cbArgs = [null, 'version: 1.2.0-dev (build 13800)\n', ''];
    let r = setup();
    // 用模块工厂的 execFile 注入：重建一个带自定义 execFile 的实例
    const mk = (args) =>
      createLlamaSupervisor({
        execFile: (file, a, o, cb) => cb(...args),
        getSettings: () => BASE_SETTINGS
      });
    r = mk(cbArgs);
    assert.strictEqual(await r.probeLlamaVersion('/x/llama.exe'), '1.2.0-dev (build 13800)');
    assert.strictEqual(await mk([Object.assign(new Error('exit 1'), { code: 1 }), 'version: 9.9 (build 1)', '']).probeLlamaVersion('/x'), '');
    assert.strictEqual(await mk([null, 'no version here', '']).probeLlamaVersion('/x'), '');
    // stderr 里带 version 也算
    assert.strictEqual(await mk([null, '', 'version: 0.1\n']).probeLlamaVersion('/x'), '0.1');
  });

  // -------------------------------------------------------------------------
  // C. 参数拼装
  // -------------------------------------------------------------------------
  test('resolveEffectiveCtxSize：正整数直接用；0 → 最大模型组 nativeCtx；无有效 nativeCtx 回退 16384', () => {
    let r = setup({ settings: { ctxSize: 4096 } });
    assert.strictEqual(r.sup.resolveEffectiveCtxSize(), 4096);

    r = setup({
      settings: { ctxSize: 0 },
      scanModels: () => ({ groups: [{ size: 100, nativeCtx: 8192 }, { size: 300, nativeCtx: 32768 }, { size: 50, nativeCtx: 512 }] })
    });
    assert.strictEqual(r.sup.resolveEffectiveCtxSize(), 32768);
    assert.strictEqual(r.settings.ctxSize, 0, '解析不得篡改用户 settings.ctxSize=0');

    r = setup({ settings: { ctxSize: 0 }, scanModels: () => ({ groups: [{ size: 300, nativeCtx: 512 }] }) });
    assert.strictEqual(r.sup.resolveEffectiveCtxSize(), 16384);

    r = setup({ settings: { ctxSize: 0 }, scanModels: () => { throw new Error('scan boom'); } });
    assert.strictEqual(r.sup.resolveEffectiveCtxSize(), 16384);
  });

  test('buildServeArgs：默认参数 / -c 生效值 / 非默认项才追加 / 目录与 preset 不存在不传', () => {
    let r = setup({ fs: { existsSync: () => true } });
    const base = r.sup.buildServeArgs(19931);
    assert.deepStrictEqual(base, ['serve', '--host', '127.0.0.1', '--port', '19931', '--models-dir', 'C:\\mock-models', '-c', '16384', '-np', '1', '-fa', 'on', '--no-reasoning-preserve']);

    r = setup({
      fs: { existsSync: () => false },
      settings: {
        ctxSize: 0,
        parallelSlots: 2,
        gpuLayers: '35',
        flashAttn: 'off',
        kvCacheType: 'q8_0',
        loadMode: 'mmap',
        threads: 8,
        threadsBatch: 4,
        batchSize: 4096,
        ubatchSize: 1024,
        reasoningPreserve: true
      },
      scanModels: () => ({ groups: [{ size: 10, nativeCtx: 12288 }] })
    });
    const args = r.sup.buildServeArgs(19931, 'C:\\u\\preset.ini');
    assert.deepStrictEqual(args, [
      'serve', '--host', '127.0.0.1', '--port', '19931',
      '-c', '12288', '-np', '2', '-ngl', '35', '-fa', 'off', '-ctk', 'q8_0', '-ctv', 'q8_0', '-lm', 'mmap',
      '-t', '8', '-tb', '4', '-b', '4096', '-ub', '1024', '--reasoning-preserve'
    ]);
    assert.ok(!args.includes('--models-dir') && !args.includes('--models-preset'));

    // preset 存在才传 --models-preset
    r = setup({ fs: { existsSync: (p) => String(p).endsWith('preset.ini') || p === 'C:\\mock-models' } });
    const withPreset = r.sup.buildServeArgs(19931, 'C:\\u\\preset.ini');
    assert.ok(withPreset.includes('--models-preset'));
  });

  // -------------------------------------------------------------------------
  // D. 生命周期
  // -------------------------------------------------------------------------
  await testAsync('startServer：找不到 llama.exe → status=error，不 spawn', async () => {
    const r = setup({ fs: { existsSync: () => false } });
    const st = await r.sup.startServer();
    assert.strictEqual(st.status, 'error');
    assert.strictEqual(st.message, '未找到 llama.exe，请到设置里指定路径');
    assert.strictEqual(r.spawnCalls.length, 0);
    assert.ok(r.logs.some((l) => l.level === 'error' && l.line.includes('未找到 llama.exe')));
  });

  await testAsync('startServer：端口已有健康服务（非本客户端启动）→ 直接接管 external，不 spawn，canStop=false', async () => {
    const r = setup({ fs: { existsSync: () => true } });
    r.fakeHttp.setResponder(() => ({ code: 200, body: { status: 'ok' } }));
    const st = await r.sup.startServer();
    assert.strictEqual(st.status, 'running');
    assert.strictEqual(st.external, true);
    assert.strictEqual(st.canStop, false);
    assert.strictEqual(st.port, 19931);
    assert.strictEqual(st.url, 'http://127.0.0.1:19931');
    assert.ok(st.message.includes('已直接接管'));
    assert.strictEqual(r.spawnCalls.length, 0);
    assert.ok(r.ft.tasks.size >= 1, '应启动健康轮询定时器');
  });

  await testAsync('startServer：端口返回 loading 也视为已有 llama 服务接管', async () => {
    const r = setup({ fs: { existsSync: () => true } });
    r.fakeHttp.setResponder(() => ({ code: 503, body: { status: 'loading model' } }));
    const st = await r.sup.startServer();
    assert.strictEqual(st.status, 'running');
    assert.strictEqual(st.external, true);
  });

  await testAsync('startServer：端口被其他程序占用（HTTP 非 llama）→ status=error 并提示换端口', async () => {
    const r = setup({ fs: { existsSync: () => true } });
    r.fakeHttp.setResponder(() => ({ code: 200, body: { hello: 'nginx' } }));
    const st = await r.sup.startServer();
    assert.strictEqual(st.status, 'error');
    assert.strictEqual(st.message, '端口 19931 被其他程序占用');
    const errLogs = r.logs.filter((l) => l.level === 'error').map((l) => l.line).join('\n');
    assert.ok(errLogs.includes('HTTP 200'));
    assert.strictEqual(r.spawnCalls.length, 0);
  });

  await testAsync('startServer：正常 spawn → starting + pid；stdout 行分类进日志；mlock 回退只提示一次', async () => {
    const r = setup({
      fs: { existsSync: (p) => p === 'C:\\mock-models' || String(p).endsWith('llama.exe') },
      settings: { llamaExe: 'C:\\llama\\llama.exe' }
    });
    r.fakeHttp.setResponder(() => 'down');
    const st = await r.sup.startServer();
    assert.strictEqual(st.status, 'starting');
    assert.strictEqual(st.pid, 4001);
    assert.strictEqual(st.canStop, true);
    assert.strictEqual(r.spawnCalls.length, 1);
    assert.strictEqual(r.spawnCalls[0].exe, 'C:\\llama\\llama.exe');
    assert.strictEqual(r.spawnCalls[0].opts.stdio[0], 'ignore');
    assert.ok(r.spawnCalls[0].opts.windowsHide === true);
    const proc = r.sup.child;
    assert.ok(proc && proc.pid === 4001);

    proc.stdout.write('warning: failed to VirtualLock 65536-byte buffer\n');
    proc.stderr.write('llama_model_load: error loading model\n');
    proc.stderr.write('main: server is listening on http://127.0.0.1:19931\n');
    await new Promise((res) => setTimeout(res, 20));
    assert.strictEqual(r.lockFallbacks.length, 1);
    assert.strictEqual(r.lockFallbacks[0].text, LOCK_FALLBACK_HINT);
    assert.ok(LOCK_FALLBACK_RE.test('GetProcessWorkingSetSize failed: err'));
    assert.ok(r.logs.some((l) => l.level === 'warn' && l.line === LOCK_FALLBACK_HINT));
    assert.ok(r.logs.some((l) => l.level === 'error' && l.line.includes('error loading model')));
    assert.ok(r.logs.some((l) => l.level === 'info' && l.line.includes('server is listening')));

    // 第二条 mlock 相关行不再重复提示
    proc.stdout.write('warning: SetProcessWorkingSetSize failed: 5\n');
    await new Promise((res) => setTimeout(res, 20));
    assert.strictEqual(r.lockFallbacks.length, 1);
  });

  await testAsync('startServer：spawn 同步抛错 → startingLock 释放，status=error「无法创建 llama 进程」', async () => {
    const r = setup({ fs: { existsSync: (p) => p === 'C:\\mock-models' || String(p).endsWith('llama.exe') }, settings: { llamaExe: 'C:\\llama\\llama.exe' } });
    r.fakeHttp.setResponder(() => 'down');
    r.setSpawn(() => {
      throw new Error('EACCES');
    });
    const st = await r.sup.startServer();
    assert.strictEqual(st.status, 'error');
    assert.strictEqual(st.message, '无法创建 llama 进程');
    assert.ok(r.logs.some((l) => l.level === 'error' && l.line.includes('EACCES')));
    // startingLock 已释放：再次 startServer 不会被锁住（仍会走到 spawn）
    r.setSpawn(() => makeFakeProc(4555));
    const st2 = await r.sup.startServer();
    assert.strictEqual(st2.status, 'starting');
    assert.strictEqual(st2.pid, 4555);
  });

  await testAsync('startServer：healthTick 在 starting 且 /health ok → running「服务已就绪」', async () => {
    const r = setup({ fs: { existsSync: (p) => p === 'C:\\mock-models' || String(p).endsWith('llama.exe') }, settings: { llamaExe: 'C:\\llama\\llama.exe' } });
    r.fakeHttp.setResponder(() => 'down');
    await r.sup.startServer();
    assert.strictEqual(r.sup.currentState().status, 'starting');
    r.fakeHttp.setResponder(() => ({ code: 200, body: { status: 'ok' } }));
    await r.ft.advance(5); // 推进假时钟，startedAt > 0 可断言
    await r.sup.healthTick();
    const st = r.sup.currentState();
    assert.strictEqual(st.status, 'running');
    assert.strictEqual(st.message, '服务已就绪');
    assert.strictEqual(st.url, 'http://127.0.0.1:19931');
    assert.ok(st.startedAt > 0);
    assert.ok(r.logs.some((l) => l.level === 'ok' && l.line.includes('服务已就绪')));
  });

  await testAsync('子进程 exit：starting/running 中意外退出 → status=error 并带退出码；stopping 中退出 → stopped', async () => {
    const r = setup({ fs: { existsSync: (p) => p === 'C:\\mock-models' || String(p).endsWith('llama.exe') }, settings: { llamaExe: 'C:\\llama\\llama.exe' } });
    r.fakeHttp.setResponder(() => 'down');
    await r.sup.startServer();
    const proc = r.sup.child;
    proc.emit('exit', 3, null);
    let st = r.sup.currentState();
    assert.strictEqual(st.status, 'error');
    assert.strictEqual(st.message, '服务意外退出（退出码 3）');
    assert.strictEqual(st.canStop, false);
    assert.strictEqual(r.sup.child, null);
    assert.strictEqual(r.ft.tasks.size, 0, '退出后健康轮询应停止');

    // 再起一次 → 进入 stopping 后进程退出 → stopped
    await r.sup.startServer();
    const proc2 = r.sup.child;
    r.sup.stopServer();
    assert.strictEqual(r.sup.currentState().status, 'stopping');
    proc2.emit('exit', null, 'SIGTERM');
    st = r.sup.currentState();
    assert.strictEqual(st.status, 'stopped');
    assert.strictEqual(st.message, '');
    assert.ok(r.logs.some((l) => l.line === '服务已停止。'));
  });

  await testAsync('stopServer：无子进程时——external 仅提示；error/stopped 归一为 stopped；有子进程 → taskkill /T /F + 6s 兜底', async () => {
    const r = setup({ fs: { existsSync: (p) => p === 'C:\\mock-models' || String(p).endsWith('llama.exe') }, settings: { llamaExe: 'C:\\llama\\llama.exe' } });

    // external 无子进程
    r.fakeHttp.setResponder(() => ({ code: 200, body: { status: 'ok' } }));
    await r.sup.startServer();
    let st = r.sup.stopServer();
    assert.strictEqual(st.status, 'running');
    assert.ok(r.logs.some((l) => l.level === 'warn' && l.line.includes('外部 llama 服务')));

    // 重新来一个普通子进程
    const r2 = setup({ fs: { existsSync: (p) => p === 'C:\\mock-models' || String(p).endsWith('llama.exe') }, settings: { llamaExe: 'C:\\llama\\llama.exe' } });
    r2.fakeHttp.setResponder(() => 'down');
    await r2.sup.startServer();
    const proc = r2.sup.child;
    const st2 = r2.sup.stopServer();
    assert.strictEqual(st2.status, 'stopping');
    assert.strictEqual(st2.message, '正在停止服务…');
    assert.strictEqual(r2.execCalls.length, 1);
    assert.strictEqual(r2.execCalls[0].file, 'taskkill');
    assert.deepStrictEqual(r2.execCalls[0].args, ['/pid', String(proc.pid), '/T', '/F']);

    // 6s 兜底：exit 事件没来 → 强制 kill 并归位 stopped
    await r2.ft.advance(6000);
    assert.strictEqual(proc.killed, true);
    st = r2.sup.currentState();
    assert.strictEqual(st.status, 'stopped');
    assert.strictEqual(st.pid, null);
    assert.strictEqual(r2.sup.child, null);
  });

  await testAsync('stopServer：taskkill 同步抛错 → 回退 child.kill()', async () => {
    const r = setup({ fs: { existsSync: (p) => p === 'C:\\mock-models' || String(p).endsWith('llama.exe') }, settings: { llamaExe: 'C:\\llama\\llama.exe' } });
    r.fakeHttp.setResponder(() => 'down');
    await r.sup.startServer();
    const proc = r.sup.child;
    // 覆写 execFile 抛错
    const sup2 = createLlamaSupervisor({
      fs: { existsSync: (p) => p === 'C:\\mock-models' || String(p).endsWith('llama.exe') },
      getSettings: () => ({ ...BASE_SETTINGS, llamaExe: 'C:\\llama\\llama.exe' }),
      http: r.fakeHttp.http,
      timers: r.ft.timers,
      execFile: () => {
        throw new Error('taskkill missing');
      },
      spawn: () => makeFakeProc(4777)
    });
    await sup2.startServer();
    const p2 = sup2.child;
    sup2.stopServer();
    assert.strictEqual(p2.killed, true);
    await r.ft.advance(6000); // 清掉 sup2 的 6s 兜底定时器，避免真实计时器挂起进程
    assert.strictEqual(sup2.currentState().status, 'stopped');
    assert.ok(proc);
  });

  await testAsync('restartServer：先 stop（等 stopped）再 start', async () => {
    const r = setup({ fs: { existsSync: (p) => p === 'C:\\mock-models' || String(p).endsWith('llama.exe') }, settings: { llamaExe: 'C:\\llama\\llama.exe' } });
    r.fakeHttp.setResponder(() => 'down');
    await r.sup.startServer();
    const first = r.sup.child;
    const p = r.sup.restartServer();
    first.emit('exit', 0, null); // 模拟 taskkill 生效
    await r.ft.advance(200);
    const st = await p;
    assert.strictEqual(r.spawnCalls.length, 2);
    assert.strictEqual(st.status, 'starting');
    assert.strictEqual(r.sup.child.pid, 4002);
  });

  await testAsync('killChildSync：taskkill /pid <pid> /T /F 同步调用并清空 child', async () => {
    const r = setup({ fs: { existsSync: (p) => p === 'C:\\mock-models' || String(p).endsWith('llama.exe') }, settings: { llamaExe: 'C:\\llama\\llama.exe' } });
    r.fakeHttp.setResponder(() => 'down');
    await r.sup.startServer();
    r.sup.killChildSync();
    assert.strictEqual(r.execSyncCalls.length, 1);
    assert.deepStrictEqual(r.execSyncCalls[0].args, ['/pid', String(r.spawnCalls.length ? 4001 : 0), '/T', '/F']);
    assert.strictEqual(r.sup.child, null);
    // 无子进程时是 no-op
    r.sup.killChildSync();
    assert.strictEqual(r.execSyncCalls.length, 1);
  });

  // -------------------------------------------------------------------------
  // E. 健康轮询
  // -------------------------------------------------------------------------
  await testAsync('外部服务接管后连续失败：前 3 次仍 running，第 4 次回收为 stopped 并停止轮询', async () => {
    const r = setup({ fs: { existsSync: () => true } });
    r.fakeHttp.setResponder(() => ({ code: 200, body: { status: 'ok' } }));
    await r.sup.startServer();
    assert.strictEqual(r.sup.currentState().external, true);
    r.fakeHttp.setResponder(() => 'down');
    await r.sup.healthTick();
    await r.sup.healthTick();
    await r.sup.healthTick();
    assert.strictEqual(r.sup.currentState().status, 'running');
    assert.strictEqual(r.sup.currentState().external, true);
    await r.sup.healthTick();
    const st = r.sup.currentState();
    assert.strictEqual(st.status, 'stopped');
    assert.strictEqual(st.external, false);
    assert.strictEqual(st.url, '');
    assert.strictEqual(r.ft.tasks.size, 0);
    assert.ok(r.logs.some((l) => l.level === 'warn' && l.line.includes('外部 llama 服务已失去响应')));
  });

  await testAsync('自启动服务（非 external）健康失败不回收；healthTick 在 stopped 状态下自停', async () => {
    const r = setup({ fs: { existsSync: (p) => p === 'C:\\mock-models' || String(p).endsWith('llama.exe') }, settings: { llamaExe: 'C:\\llama\\llama.exe' } });
    r.fakeHttp.setResponder(() => 'down');
    await r.sup.startServer();
    r.sup.setState({ status: 'running', message: '服务已就绪' });
    for (let i = 0; i < 6; i++) await r.sup.healthTick();
    assert.strictEqual(r.sup.currentState().status, 'running', '自有子进程的健康失败由进程 exit 事件兜底，不在轮询里回收');

    r.sup.setState({ status: 'stopped' });
    await r.sup.healthTick();
    assert.strictEqual(r.ft.tasks.size, 0);
  });

  // -------------------------------------------------------------------------
  // F. waitForServerHealthy
  // -------------------------------------------------------------------------
  await testAsync('waitForServerHealthy：/health ok → {ok:true}；status=error 立即失败带 message', async () => {
    const r = setup();
    r.fakeHttp.setResponder(() => ({ code: 200, body: { status: 'ok' } }));
    assert.deepStrictEqual(await r.sup.waitForServerHealthy(2000), { ok: true });

    const r2 = setup();
    r2.sup.setState({ status: 'error', message: '端口被占用' });
    const res = await r2.sup.waitForServerHealthy(2000);
    assert.deepStrictEqual(res, { ok: false, message: '端口被占用' });
    assert.strictEqual(r2.fakeHttp.requested.length, 0, 'error 状态不应再探活');
  });

  await testAsync('waitForServerHealthy：一直不 ok 且未 error → 超时报错文案', async () => {
    // 该路径内部用 timers.setTimeout 做 400ms 轮询间隔，这里用真实计时器（约 0.8s）驱动完整超时分支
    const fakeHttp = makeFakeHttp();
    fakeHttp.setResponder(() => 'down');
    const sup = createLlamaSupervisor({
      fs: { existsSync: () => true },
      http: fakeHttp.http,
      getSettings: () => ({ ...BASE_SETTINGS }),
      spawn: () => makeFakeProc(4999)
    });
    const t0 = Date.now();
    const res = await sup.waitForServerHealthy(750);
    assert.strictEqual(res.ok, false);
    assert.ok(res.message.includes('超时'), res.message);
    assert.ok(Date.now() - t0 >= 700, '应至少等待一个超时窗口');
    assert.ok(fakeHttp.requested.length >= 1, '超时前应真实发起过 /health 探测');
    sup.stopHealthLoop();
  });

  // 写出结果（可选）
  const outArg = process.argv.find((a) => a.startsWith('--out='));
  if (outArg) {
    const outFile = outArg.slice('--out='.length);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify({ at: new Date().toISOString(), passed, failed, results }, null, 2) + '\n');
  }
  console.log(`\nllama-supervisor unit tests: ${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((err) => {
  console.error('llama-supervisor test crashed:', err);
  process.exit(1);
});
