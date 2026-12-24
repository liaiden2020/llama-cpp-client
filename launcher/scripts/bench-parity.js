'use strict';
/**
 * v3.2 T0-5 性能对等基准（H6）
 *
 * 四组矩阵：
 *   E0 llama-bench 引擎上限（-p 512 -n 128 -r 3）
 *   E1 llama-server.exe 单实例直连
 *   E2 llama.exe serve router + /models/load 直连
 *   E3 Electron 启动台 UI 全链路（隔离 userData，自动接管 E2 的 19931 服务）
 *
 * 固定输入：短问答 / 长历史多轮 / 推理题；max_tokens=512、temperature=0、stream=true、cache_prompt=true，
 * 统一 thinkingMode=off（chat_template_kwargs.enable_thinking=false），与启动台默认请求体一致。
 *
 * 安全边界：只使用隔离端口 19931（必须空闲）与临时 userData，绝不触碰用户 9931 与真实 settings.json。
 * 用法：
 *   node launcher/scripts/bench-parity.js [--groups=E0,E1,E2,E3] [--out=<file>]
 * 输出：
 *   qa-results/bench/parity-<YYYY-MM-DD>.json + 控制台摘要表
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { spawn, spawnSync, execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');           // launcher/
const PROJ = path.resolve(ROOT, '..');                // project root
const MODEL_DIR = process.env.BENCH_MODEL_DIR || 'D:\\AISHEN\\Model';
const MODEL_NAME = 'Q4_K_M';
const PORT = 19931;
const ENGINE = path.join(PROJ, 'llama.exe');
const BENCH_EXE = path.join(PROJ, 'llama-bench.exe');
const SERVER_EXE = path.join(PROJ, 'llama-server.exe');
const ELECTRON = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const OUT_DIR = path.join(PROJ, 'qa-results', 'bench');

function localDateStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
const STAMP = localDateStamp();
const DEFAULT_OUT = path.join(OUT_DIR, `parity-${STAMP}.json`);

function parseArgs(argv) {
  const out = { groups: ['E0', 'E1', 'E2', 'E3'], out: DEFAULT_OUT };
  for (const a of argv.slice(2)) {
    if (a.startsWith('--groups=')) out.groups = a.slice('--groups='.length).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
    else if (a.startsWith('--out=')) out.out = path.resolve(a.slice('--out='.length));
  }
  return out;
}
const ARGS = parseArgs(process.argv);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const round = (n, d = 3) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : n);
function median(arr) {
  const a = arr.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
function range(arr) {
  const a = arr.filter((x) => typeof x === 'number' && Number.isFinite(x));
  if (!a.length) return null;
  return { min: round(Math.min(...a)), max: round(Math.max(...a)), median: round(median(a), 3) };
}

function findModel() {
  const dir = path.join(MODEL_DIR, MODEL_NAME);
  if (!fs.existsSync(dir)) throw new Error(`模型目录不存在: ${dir}`);
  const files = fs.readdirSync(dir).filter((f) => /\.gguf$/i.test(f)).sort();
  if (!files.length) throw new Error(`模型目录无 GGUF: ${dir}`);
  const first = files.find((f) => /-00001-of-\d+\.gguf$/i.test(f)) || files[0];
  const totalSize = files.reduce((s, f) => s + fs.statSync(path.join(dir, f)).size, 0);
  return { dir, files, firstPath: path.join(dir, first), totalSize };
}

function getEnvInfo() {
  const info = {
    platform: process.platform, release: os.release(), arch: process.arch,
    cpu: (os.cpus()[0] && os.cpus()[0].model) || 'unknown',
    cpuCount: os.cpus().length,
    totalMemGB: round(os.totalmem() / 1024 ** 3, 2),
    freeMemGB: round(os.freemem() / 1024 ** 3, 2),
    gpu: null,
    node: process.version
  };
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-Command',
      'Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion,AdapterRAM | ConvertTo-Json -Compress'
    ], { encoding: 'utf8', timeout: 15000 });
    const j = JSON.parse(String(out || '[]').trim() || '[]');
    info.gpu = Array.isArray(j) ? j : [j];
  } catch (e) { info.gpuError = String(e.message || e); }
  try {
    const out = execFileSync(ENGINE, ['--version'], { encoding: 'utf8', timeout: 10000, cwd: PROJ });
    info.engineVersion = String(out || '').split(/\r?\n/).filter((x) => x.includes('version:') || x.includes('built with')).join(' | ');
  } catch {}
  return info;
}

function isPortOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port }, () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
    s.setTimeout(1000, () => { s.destroy(); resolve(false); });
  });
}
function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}
function killTree(pid) {
  if (!pid) return;
  try { spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 15000 }); } catch {}
}
function httpJson(url, { method = 'GET', body, timeoutMs = 15000 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const u = new URL(url);
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request({
      method, hostname: u.hostname, port: u.port, path: u.pathname + u.search,
      headers: { Accept: 'application/json', ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}) },
      timeout: timeoutMs
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch {}
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, ms: Date.now() - started, text, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error(`timeout after ${timeoutMs}ms`)));
    req.on('error', (e) => resolve({ ok: false, status: 0, ms: Date.now() - started, error: String(e.message || e), text: '', json: null }));
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitHealth(port, { timeoutMs = 300000, wantOk = true } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = await httpJson(`http://127.0.0.1:${port}/health`, { timeoutMs: 1500 });
    if (r.ok && (!wantOk || r.status === 200)) return { ok: true, ms: Date.now() - start, status: r.status, text: r.text };
    await sleep(500);
  }
  return { ok: false, ms: Date.now() - start };
}

function runProcess(exe, args, { timeoutMs = 300000, cwd = PROJ } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(exe, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', timedOut = false;
    child.stdout.on('data', (b) => { stdout += b.toString('utf8'); });
    child.stderr.on('data', (b) => { stderr += b.toString('utf8'); });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: stderr + '\n' + e.message, ms: Date.now() - started, timedOut }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, ms: Date.now() - started, timedOut }); });
  });
}

// ---------------- SSE 请求采集（与客户端同口径） ----------------
async function streamChat(baseUrl, body, { timeoutMs = 300000 } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const t0 = Date.now();
  const r = {
    ok: false, status: null, error: null, wallMs: null,
    firstByteMs: null, firstReasoningMs: null, firstContentMs: null,
    chunkCount: 0, reasoningChars: 0, contentChars: 0, finishReason: null,
    timings: null, usage: null, contentPreview: '', reasoningPreview: ''
  };
  let reasoning = '', content = '', buf = '';
  try {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body), signal: ac.signal
    });
    r.status = res.status;
    if (!res.ok) { r.error = (await res.text().catch(() => '')).slice(0, 800); return r; }
    r.ok = true;
    const reader = res.body.getReader();
    const dec = new TextDecoder('utf-8');
    const handle = (part, at) => {
      for (const line of part.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let obj; try { obj = JSON.parse(payload); } catch { continue; }
        r.chunkCount++;
        const choice = (obj.choices || [])[0] || {};
        const delta = choice.delta || {};
        if (delta.reasoning_content) { if (r.firstReasoningMs == null) r.firstReasoningMs = at; reasoning += delta.reasoning_content; }
        if (delta.content) { if (r.firstContentMs == null) r.firstContentMs = at; content += delta.content; }
        if (choice.finish_reason) r.finishReason = choice.finish_reason;
        if (obj.timings) r.timings = obj.timings;
        if (obj.usage) r.usage = obj.usage;
      }
    };
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (r.firstByteMs == null) r.firstByteMs = Date.now() - t0;
      const text = dec.decode(value, { stream: true });
      buf += text;
      const parts = buf.split(/\r?\n\r?\n/);
      buf = parts.pop() || '';
      const at = Date.now() - t0;
      for (const p of parts) handle(p, at);
    }
    if (buf.trim()) handle(buf, Date.now() - t0);
    r.wallMs = Date.now() - t0;
  } catch (e) {
    r.error = e.name === 'AbortError' ? `timeout after ${timeoutMs}ms` : String(e.message || e);
    r.wallMs = Date.now() - t0;
  } finally { clearTimeout(timer); }
  r.reasoningChars = reasoning.length;
  r.contentChars = content.length;
  r.contentPreview = content.slice(0, 180);
  r.reasoningPreview = reasoning.slice(0, 120);
  r.predictedTps = r.timings ? r.timings.predicted_per_second : null;
  r.ttftMs = r.firstContentMs != null ? r.firstContentMs : (r.firstReasoningMs != null ? r.firstReasoningMs : r.firstByteMs);
  return r;
}

// ---------------- 固定 prompt 集 ----------------
const LONG_MESSAGES = [
  { role: 'system', content: '你是一个严谨的本地大模型技术顾问，回答中文，简洁准确。' },
  { role: 'user', content: '我们准备在 Windows 上用 llama.cpp 的 Vulkan 后端部署一个本地聊天客户端，模型是 Qwen4 MoE 量化版，启动参数固定为 -c 16384 -np 1 -fa on --no-reasoning-preserve。请先说明 router 模式和单实例模式的区别。' },
  { role: 'assistant', content: 'router 模式由主进程监听一个固定端口，按需加载模型并转发 /v1/chat/completions；单实例模式由 llama-server 直接加载指定模型文件，只服务一个模型。router 更利于多模型切换，单实例少一层转发。' },
  { role: 'user', content: '如果使用 router 模式，客户端要正确显示上下文占用和实时速度，需要关注哪些接口和字段？请分别说明上限、计数和时序。' },
  { role: 'assistant', content: '上限优先看 /props 的 default_generation_settings.n_ctx；在 router 模式下 /props 可能返回路由自身的 0，此时看 /v1/models 的 meta.n_ctx。计数在流末尾用 stream_options.include_usage 的 usage 校准，并与 timings.prompt_n 加 cache_n 对齐。实时速度可用 timings_per_token 的 predicted_per_second，首 chunk 可能还没有有效值，需要客户端滑窗兜底。' },
  { role: 'user', content: '流式渲染时为什么建议做节流？节流间隔过大或过小分别有什么问题？' },
  { role: 'assistant', content: '每个 SSE chunk 都触发完整 Markdown 重排会占用主线程，掉帧且拖慢读取；节流间隔过大则首字和打字机效果显得卡顿。常见做法是首字立即显示，后续约 80 ms 合并一次预览更新，流结束后再做一次完整 Markdown 渲染。' },
  { role: 'user', content: '请结合前面的约定，用三句话总结 router 模式的三个注意点。' }
];
const PROMPTS = [
  { id: 'short', label: '短问答', kind: 'single', text: '用一句话解释什么是 KV cache。' },
  { id: 'long_history', label: '长历史多轮', kind: 'messages', messages: LONG_MESSAGES },
  { id: 'reasoning', label: '推理题', kind: 'single', text: '一个水池有甲、乙、丙三根水管。甲单独注满需 6 小时，乙单独注满需 8 小时，丙单独排空满池需 12 小时。三管同时打开，注满水池需要多少小时？请逐步推理并给出最终答案。' }
];
function buildBody(modelId, prompt, maxTokens = 512) {
  const messages = prompt.messages ? prompt.messages : [{ role: 'user', content: prompt.text }];
  return {
    model: modelId, messages, stream: true, temperature: 0,
    top_p: 0.95, top_k: 20, repeat_penalty: 1.05,
    max_tokens: maxTokens, cache_prompt: true,
    chat_template_kwargs: { enable_thinking: false }
  };
}

async function runPromptMatrix(baseUrl, modelId, groupName, options = {}) {
  const prompts = options.prompts || PROMPTS;
  const repeats = options.repeats || 3;
  const runs = [];
  for (const prompt of prompts) {
    console.log(`[${groupName}] prompt=${prompt.id} (${prompt.label}) x${repeats}`);
    for (let rep = 1; rep <= repeats; rep++) {
      const body = buildBody(modelId, prompt);
      const r = await streamChat(baseUrl, body, { timeoutMs: options.timeoutMs || 300000 });
      const item = {
        group: groupName, promptId: prompt.id, promptLabel: prompt.label, rep,
        requestBody: options.saveBody === false ? undefined : body,
        ok: r.ok, status: r.status, error: r.error,
        wallMs: r.wallMs, firstByteMs: r.firstByteMs, ttftMs: r.ttftMs,
        firstReasoningMs: r.firstReasoningMs, firstContentMs: r.firstContentMs,
        predictedTps: r.predictedTps, predictedN: r.timings ? r.timings.predicted_n : null,
        promptN: r.timings ? r.timings.prompt_n : null, cacheN: r.timings ? r.timings.cache_n : null,
        promptMs: r.timings ? r.timings.prompt_ms : null,
        promptPerSecond: r.timings ? r.timings.prompt_per_second : null,
        finishReason: r.finishReason, chunkCount: r.chunkCount,
        reasoningChars: r.reasoningChars, contentChars: r.contentChars,
        contentPreview: r.contentPreview
      };
      runs.push(item);
      console.log(`[${groupName}] ${prompt.id}#${rep}: ok=${r.ok} wall=${r.wallMs}ms ttft=${r.ttftMs}ms tps=${r.predictedTps != null ? round(r.predictedTps) : 'n/a'} promptN=${item.promptN} cacheN=${item.cacheN} predN=${item.predictedN} chars=${r.contentChars}`);
    }
  }
  const summary = { perPrompt: {}, overall: {}, runs };
  for (const prompt of prompts) {
    const rs = runs.filter((x) => x.promptId === prompt.id);
    const ok = rs.filter((x) => x.ok);
    const cold = rs[0];
    const warm = rs.slice(1);
    summary.perPrompt[prompt.id] = {
      label: prompt.label,
      okCount: ok.length,
      decodeTps: rs.map((x) => x.predictedTps),
      decodeTpsRange: range(ok.map((x) => x.predictedTps)),
      ttftMs: rs.map((x) => x.ttftMs),
      coldTtftMs: cold ? cold.ttftMs : null,
      warmTtftMedianMs: median(warm.map((x) => x.ttftMs)),
      wallMsRange: range(ok.map((x) => x.wallMs)),
      promptTokens: rs.map((x) => (x.promptN || 0) + (x.cacheN || 0)),
      cacheN: rs.map((x) => x.cacheN)
    };
  }
  const allOk = runs.filter((x) => x.ok);
  summary.overall = {
    okCount: allOk.length, totalRuns: runs.length,
    decodeTps: range(allOk.map((x) => x.predictedTps)),
    ttftMsRange: range(allOk.map((x) => x.ttftMs))
  };
  return summary;
}

// ---------------- E0 llama-bench ----------------
async function runE0(model) {
  console.log('[E0] llama-bench ...');
  // b13605 的 llama-bench 不接受 -ngl auto（invalid range format）；先按调研命令实跑留证，失败后用 -ngl 99（全部层 offload）重试。
  const baseArgs = ['-fa', 'on', '-p', '512', '-n', '128', '-r', '3', '-o', 'json'];
  const attempts = [];
  let r = null;
  let argsUsed = null;
  for (const ngl of ['auto', '99']) {
    const args = ['-m', model.firstPath, '-ngl', ngl, ...baseArgs];
    argsUsed = args;
    const attempt = await runProcess(BENCH_EXE, args, { timeoutMs: 600000 });
    const rawLog = path.join(OUT_DIR, `e0-llama-bench-${STAMP}${ngl === '99' ? '-ngl99' : ''}.txt`);
    fs.writeFileSync(rawLog, `$ ${BENCH_EXE} ${args.join(' ')}\n\n--- STDOUT ---\n${attempt.stdout}\n\n--- STDERR ---\n${attempt.stderr}\n`, 'utf8');
    attempts.push({ ngl, args, exitCode: attempt.code, timedOut: attempt.timedOut, ms: attempt.ms, rawLog: path.relative(PROJ, rawLog).replace(/\\/g, '/') });
    if (attempt.code === 0) { r = attempt; break; }
    console.log(`[E0] -ngl ${ngl} failed (code=${attempt.code}): ${(attempt.stderr || attempt.stdout).trim().split(/\r?\n/).slice(-3).join(' | ')}`);
  }
  let parsed = null;
  if (r) {
    try {
      const s = r.stdout.indexOf('[');
      const e = r.stdout.lastIndexOf(']');
      if (s >= 0 && e > s) parsed = JSON.parse(r.stdout.slice(s, e + 1));
    } catch (e) { console.log('[E0] JSON parse error:', e.message); }
  }
  const table = {};
  if (Array.isArray(parsed)) {
    for (const row of parsed) {
      const key = row.n_prompt ? `pp${row.n_prompt}` : `tg${row.n_gen}`;
      table[key] = {
        avg_ts: row.avg_ts, stddev_ts: row.stddev_ts,
        avg_ns: row.avg_ns, stddev_ns: row.stddev_ns,
        n_prompt: row.n_prompt, n_gen: row.n_gen,
        n_gpu_layers: row.n_gpu_layers, flash_attn: row.flash_attn,
        backends: row.backends, model_size: row.model_size, model_type: row.model_type
      };
    }
  }
  return {
    command: `${BENCH_EXE} ${argsUsed.join(' ')}`, exitCode: r ? r.code : attempts[attempts.length - 1].exitCode,
    timedOut: r ? r.timedOut : false, ms: r ? r.ms : attempts.reduce((s, a) => s + a.ms, 0),
    rawLog: attempts[attempts.length - 1].rawLog, attempts, parsed, table,
    stderrTail: r ? r.stderr.slice(-1000) : ''
  };
}

// ---------------- E1 single instance ----------------
async function runE1(model) {
  const port = await getFreePort();
  const logFile = path.join(OUT_DIR, `e1-server-${STAMP}-${port}.log`);
  const args = ['-m', model.firstPath, '-c', '16384', '-np', '1', '-fa', 'on', '--no-reasoning-preserve', '--host', '127.0.0.1', '--port', String(port)];
  console.log(`[E1] spawn llama-server port=${port} ...`);
  const t0 = Date.now();
  const proc = spawn(SERVER_EXE, args, { cwd: PROJ, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.on('data', (b) => { log += b.toString('utf8'); });
  proc.stderr.on('data', (b) => { log += b.toString('utf8'); });
  let out = { command: `${SERVER_EXE} ${args.join(' ')}`, port, ready: false };
  try {
    const h = await waitHealth(port, { timeoutMs: 300000 });
    out.routerProcessReadyMs = null;
    out.readyMs = Date.now() - t0;
    out.ready = h.ok;
    if (!h.ok) throw new Error(`single instance not ready in 300s; tail=${log.slice(-800)}`);
    const models = await httpJson(`http://127.0.0.1:${port}/v1/models`, { timeoutMs: 10000 });
    const m = models.json && models.json.data && models.json.data[0];
    out.modelId = m ? m.id : MODEL_NAME;
    out.v1ModelsMeta = m ? { id: m.id, meta: m.meta, status: m.status } : null;
    out.startupToReadyMs = out.readyMs;
    out.matrix = await runPromptMatrix(`http://127.0.0.1:${port}`, out.modelId, 'E1');
  } catch (e) {
    out.error = String(e.message || e);
    console.error('[E1] failed:', out.error);
  } finally {
    killTree(proc.pid);
    fs.writeFileSync(logFile, log, 'utf8');
    out.rawLog = path.relative(PROJ, logFile).replace(/\\/g, '/');
    await sleep(800);
  }
  return out;
}

// ---------------- E2 router ----------------
async function runE2(model) {
  if (await isPortOpen(PORT)) throw new Error(`隔离端口 ${PORT} 已被占用，拒绝启动 E2（绝不触碰其他端口）`);
  const logFile = path.join(OUT_DIR, `e2-router-${STAMP}.log`);
  const args = ['serve', '--host', '127.0.0.1', '--port', String(PORT), '--models-dir', MODEL_DIR, '-c', '16384', '-np', '1', '-fa', 'on', '--no-reasoning-preserve'];
  console.log(`[E2] spawn router port=${PORT} ...`);
  const t0 = Date.now();
  const proc = spawn(ENGINE, args, { cwd: PROJ, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.on('data', (b) => { log += b.toString('utf8'); });
  proc.stderr.on('data', (b) => { log += b.toString('utf8'); });
  const out = {
    command: `${ENGINE} ${args.join(' ')}`, port: PORT, ready: false,
    routerProcessReadyMs: null, modelLoadMs: null, totalToReadyMs: null, matrix: null, _proc: proc, _logFile: logFile
  };
  try {
    const h = await waitHealth(PORT, { timeoutMs: 60000 });
    if (!h.ok) throw new Error('router /health 未就绪');
    out.routerProcessReadyMs = Date.now() - t0;
    const loadStart = Date.now();
    const loadResp = await httpJson(`http://127.0.0.1:${PORT}/models/load`, { method: 'POST', body: { model: MODEL_NAME }, timeoutMs: 60000 });
    out.loadResponse = { status: loadResp.status, ms: loadResp.ms, body: (loadResp.text || '').slice(0, 500) };
    let loaded = false;
    while (Date.now() - loadStart < 300000) {
      await sleep(1000);
      const r = await httpJson(`http://127.0.0.1:${PORT}/v1/models`, { timeoutMs: 8000 });
      const m = r.json && (r.json.data || []).find((x) => x.id === MODEL_NAME);
      const st = m && m.status && m.status.value;
      if (st === 'loaded') { loaded = true; out.loadedModel = { id: m.id, meta: m.meta, status: m.status }; break; }
      if (st === 'failed') throw new Error('router model load failed: ' + JSON.stringify(m.status));
    }
    if (!loaded) throw new Error('router model load timeout');
    out.modelLoadMs = Date.now() - loadStart;
    out.totalToReadyMs = Date.now() - t0;
    console.log(`[E2] loaded: routerReady=${out.routerProcessReadyMs}ms load=${out.modelLoadMs}ms total=${out.totalToReadyMs}ms`);
    out.matrix = await runPromptMatrix(`http://127.0.0.1:${PORT}`, MODEL_NAME, 'E2');
    out.ready = true;
  } catch (e) {
    out.error = String(e.message || e);
    console.error('[E2] failed:', out.error);
  }
  return out;
}

// ---------------- 极简 CDP 客户端（用于 E3） ----------------
class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0; this.pending = new Map(); this.closed = false;
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', (e) => reject(e));
    });
    this.ws.addEventListener('close', () => { this.closed = true; for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('CDP closed')); } this.pending.clear(); });
    this.ws.addEventListener('message', (ev) => {
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id); this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
      }
    });
  }
  send(method, params = {}, timeoutMs = 25000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      if (this.closed || this.ws.readyState !== 1) return reject(new Error('CDP unavailable'));
      const timer = setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP timeout ${method}`)); } }, timeoutMs);
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); }, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`page eval error: ${(r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text}`);
    return r.result ? r.result.value : undefined;
  }
  async waitFor(expression, { timeout = 20000, interval = 120, label = '' } = {}) {
    const start = Date.now(); let lastErr = null;
    while (Date.now() - start < timeout) {
      try { const v = await this.eval(expression); if (v) return v; } catch (e) { lastErr = e; }
      await sleep(interval);
    }
    throw new Error(`waitFor timeout ${timeout}ms ${label || expression} ${lastErr ? lastErr.message : ''}`);
  }
  close() { try { this.ws.close(); } catch {} }
}

function writeE3Settings(userData) {
  const settings = {
    port: PORT, modelsDir: MODEL_DIR, llamaExe: '', ctxSize: 16384, gpuLayers: 'auto', parallelSlots: 1,
    flashAttn: 'on', kvCacheType: 'f16', threads: -1, threadsBatch: 0, batchSize: 2048, ubatchSize: 512,
    reasoningPreserve: false, temperature: 0, topP: 0.95, topK: 20, repeatPenalty: 1.05,
    maxTokens: 512, thinkingMode: 'off', reasoningBudget: -1, systemPrompt: '', autoStart: true,
    closeToTray: false, hfRoute: 'custom', hfCustomMirror: 'http://127.0.0.1:9', hfProxy: '', hfToken: ''
  };
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify(settings, null, 2), 'utf8');
}

async function runE3() {
  console.log('[E3] launching Electron with isolated userData...');
  const userData = path.join(os.tmpdir(), `llama-bench-e3-${Date.now()}`, 'userData');
  const shotDir = path.join(OUT_DIR, `e3-${STAMP}`);
  fs.mkdirSync(shotDir, { recursive: true });
  writeE3Settings(userData);
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELECTRON, [ROOT, `--user-data-dir=${userData}`, '--remote-debugging-port=0', '--no-first-run'], {
    cwd: ROOT, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  proc.stderr.on('data', (b) => { stderr += b.toString('utf8'); });
  proc.stdout.on('data', () => {});
  let cdp = null;
  const out = { userData, promptRuns: [], startup: {}, ready: false, electronArgs: [ROOT, `--user-data-dir=${userData}`] };
  try {
    const portFile = path.join(userData, 'DevToolsActivePort');
    const start = Date.now(); let wsUrl = '';
    while (Date.now() - start < 40000) {
      if (proc.exitCode !== null) throw new Error(`Electron exited early code=${proc.exitCode} ${stderr.slice(-1200)}`);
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
    if (!wsUrl) throw new Error(`Electron debug target not found\n${stderr.slice(-1200)}`);
    cdp = new CdpClient(wsUrl);
    await cdp.ready;
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.waitFor('!!window.launcher && !!document.getElementById("navChat")', { timeout: 25000, label: 'app ready' });
    await sleep(600);
    await cdp.eval(`(() => { const b = document.getElementById('btnUpdateLater'); if (b) b.click(); return true; })()`);
    // Ensure service running externally (adopt 19931 if not already)
    const info0 = await cdp.eval(`(async () => {
      const s = await window.launcher.info();
      if (s.state.status !== 'running') { try { await window.launcher.start(); } catch(e) {} }
      return true;
    })()`);
    await cdp.waitFor('document.body.dataset.service === "running"', { timeout: 30000, label: 'service running' });
    const info = await cdp.eval('window.launcher.info()');
    out.startup = {
      serviceStatus: info.state.status, external: info.state.external, pid: info.state.pid,
      url: info.state.url || `http://127.0.0.1:${info.state.port}`,
      settings: { port: info.settings.port, ctxSize: info.settings.ctxSize, parallelSlots: info.settings.parallelSlots, flashAttn: info.settings.flashAttn, thinkingMode: info.settings.thinkingMode, temperature: info.settings.temperature, maxTokens: info.settings.maxTokens }
    };
    if (info.state.pid != null) out.startup.adoptedExternal = false;

    // Go to chat, general agent, select Q4_K_M
    await cdp.eval(`(() => { const b=document.getElementById('navChat'); b && b.click(); return true; })()`);
    await cdp.waitFor('document.body.dataset.view === "chat"', { timeout: 10000, label: 'chat view' });
    await cdp.eval(`localStorage.setItem('llamaLauncher.agent.v3', 'general'), true`);
    await cdp.eval(`(() => { const b=document.getElementById('btnAgentChip'); if (b) b.click(); const it=document.querySelector('#agentMenu .am-item[data-agent="general"]'); if (it) it.click(); return true; })()`);
    await cdp.eval(`(() => { const b=document.getElementById('btnModelPicker'); if (b) b.click(); return true; })()`);
    await cdp.waitFor('!document.getElementById("modelMenu").hidden', { timeout: 8000, label: 'model menu open' });
    const picked = await cdp.eval(`(() => {
      const btns = Array.from(document.querySelectorAll('#modelMenu button'));
      const t = btns.find(b => b.textContent.includes('Q4_K_M'));
      if (!t) return { ok:false, menu: document.getElementById('modelMenu').textContent.slice(0,300) };
      t.click(); return { ok:true };
    })()`);
    if (!picked.ok) throw new Error('Q4_K_M not found in model menu: ' + picked.menu);
    await sleep(500);

    const prompts = [PROMPTS[0], PROMPTS[2]]; // short + reasoning（长历史多轮由 E1/E2 覆盖；UI 不便注入历史）
    for (const prompt of prompts) {
      for (let rep = 1; rep <= 3; rep++) {
        await cdp.eval(`(() => { document.getElementById('btnNewChat').click(); return true; })()`);
        await sleep(180);
        await cdp.eval(`(() => { localStorage.setItem('llamaLauncher.agent.v3', 'general'); const b=document.getElementById('btnAgentChip'); if(b) b.click(); const it=document.querySelector('#agentMenu .am-item[data-agent="general"]'); if(it) it.click(); return true; })()`);
        await sleep(150);
        const inject = `(() => {
          const input = document.getElementById('input');
          input.value = ${JSON.stringify(prompt.text)};
          input.dispatchEvent(new Event('input', { bubbles: true }));
          window.__bench = { start: performance.now(), firstVisible: null, firstContent: null, updates: [], done: false };
          const streamEl = document.getElementById('msgStream');
          const hasText = (el) => !!(el && el.textContent && el.textContent.trim().length > 0);
          const finish = () => {
            const rows = streamEl.querySelectorAll('.msg-assistant');
            const last = rows[rows.length - 1];
            if (!last) return;
            const rc = last.querySelector('.reasoning');
            const cc = last.querySelector('.msg-content');
            const now = performance.now();
            if (hasText(rc) || hasText(cc)) {
              if (window.__bench.firstVisible == null) window.__bench.firstVisible = now - window.__bench.start;
            }
            if (hasText(cc)) {
              if (window.__bench.firstContent == null) window.__bench.firstContent = now - window.__bench.start;
              const prev = window.__bench.updates;
              if (!prev.length || now - prev[prev.length - 1] >= 5) prev.push(now - window.__bench.start);
            }
            const idle = !last.classList.contains('is-streaming') && !document.querySelector('.msg.is-pending');
            const ended = hasText(cc) || last.querySelector('.msg-error') || last.querySelector('[data-continue]');
            if (idle && ended && window.__bench.firstVisible != null) window.__bench.done = true;
          };
          const obs = new MutationObserver(finish);
          obs.observe(streamEl, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class'] });
          window.__benchObs = obs;
          document.getElementById('btnSend').click();
          return true;
        })()`;
        const t0 = Date.now();
        await cdp.eval(inject);
        await cdp.waitFor('window.__bench && window.__bench.done === true', { timeout: 240000, interval: 60, label: `UI stream done ${prompt.id}#${rep}` });
        const uiMs = Date.now() - t0;
        const ui = await cdp.eval(`(() => {
          if (window.__benchObs) window.__benchObs.disconnect();
          const rows = document.querySelectorAll('#msgStream .msg-assistant');
          const last = rows[rows.length - 1];
          const content = last ? (last.querySelector('.msg-content') || {}).textContent || '' : '';
          const perf = last ? (last.querySelector('.msg-perf') || {}).textContent || '' : '';
          const errEl = last ? last.querySelector('.msg-error') : null;
          const times = window.__bench.updates || [];
          const intervals = [];
          for (let i = 1; i < times.length; i++) { const d = times[i] - times[i-1]; if (d > 0) intervals.push(d); }
          intervals.sort((a,b)=>a-b);
          const med = intervals.length ? (intervals.length % 2 ? intervals[(intervals.length-1)/2] : (intervals[intervals.length/2-1]+intervals[intervals.length/2])/2) : null;
          return {
            firstVisibleMs: window.__bench.firstVisible,
            firstContentMs: window.__bench.firstContent,
            previewUpdates: times.length,
            previewIntervalMedianMs: med,
            perfText: perf.trim(),
            contentChars: content.trim().length,
            contentPreview: content.trim().slice(0, 160),
            hasError: !!errEl,
            errorText: errEl ? errEl.textContent.trim().slice(0, 300) : ''
          };
        })()`);
        const run = { group: 'E3', promptId: prompt.id, promptLabel: prompt.label, rep, prompt: prompt.text, uiMs, ...ui };
        out.promptRuns.push(run);
        console.log(`[E3] ${prompt.id}#${rep}: firstVisible=${ui.firstVisibleMs != null ? Math.round(ui.firstVisibleMs) : 'n/a'}ms firstContent=${ui.firstContentMs != null ? Math.round(ui.firstContentMs) : 'n/a'}ms updates=${ui.previewUpdates} intervalMed=${ui.previewIntervalMedianMs != null ? Math.round(ui.previewIntervalMedianMs) : 'n/a'}ms perf="${ui.perfText}" chars=${ui.contentChars}`);
        if (rep === 1 || rep === 3) {
          try {
            const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
            fs.writeFileSync(path.join(shotDir, `${prompt.id}-r${rep}.png`), Buffer.from(shot.data, 'base64'));
          } catch {}
        }
      }
    }
    out.summary = summarizeE3(out.promptRuns);
    out.ready = true;
  } catch (e) {
    out.error = String(e.message || e);
    console.error('[E3] failed:', out.error);
  } finally {
    if (cdp) { try { await cdp.eval('window.launcher.win.close(), true'); } catch {} cdp.close(); }
    await sleep(800);
    killTree(proc.pid);
    out.screenshotDir = path.relative(PROJ, shotDir).replace(/\\/g, '/');
  }
  return out;
}

function summarizeE3(runs) {
  const perPrompt = {};
  for (const id of ['short', 'reasoning']) {
    const rs = runs.filter((x) => x.promptId === id);
    if (!rs.length) continue;
    const first = (r) => r.firstContentMs != null ? r.firstContentMs : r.firstVisibleMs;
    perPrompt[id] = {
      firstVisibleMs: rs.map((r) => r.firstVisibleMs),
      firstContentMs: rs.map((r) => r.firstContentMs),
      firstVisibleMedianMs: median(rs.map((r) => r.firstVisibleMs)),
      firstContentMedianMs: median(rs.map((r) => first(r))),
      coldFirstContentMs: rs[0] ? first(rs[0]) : null,
      warmFirstContentMedianMs: median(rs.slice(1).map(first)),
      previewUpdates: rs.map((r) => r.previewUpdates),
      previewIntervalMedianMs: median(rs.map((r) => r.previewIntervalMedianMs)),
      perfTexts: rs.map((r) => r.perfText),
      contentChars: rs.map((r) => r.contentChars),
      errors: rs.filter((r) => r.hasError || r.errorText).map((r) => ({ rep: r.rep, errorText: r.errorText }))
    };
  }
  return { perPrompt };
}

function buildH6Summary(e1, e2, e3) {
  const out = { decode: {}, load: {}, ui: {}, pass: {} };
  const prompts = ['short', 'long_history', 'reasoning'];
  if (e1 && e2 && e1.matrix && e2.matrix) {
    for (const p of prompts) {
      const a = e1.matrix.perPrompt[p] && e1.matrix.perPrompt[p].decodeTpsRange;
      const b = e2.matrix.perPrompt[p] && e2.matrix.perPrompt[p].decodeTpsRange;
      if (a && b && a.median && b.median) {
        const diffPct = ((b.median - a.median) / a.median) * 100;
        out.decode[p] = { e1Median: a.median, e2Median: b.median, diffPct: round(diffPct, 2), within3Pct: Math.abs(diffPct) <= 3 };
      }
    }
    const aAll = e1.matrix.overall.decodeTps.median;
    const bAll = e2.matrix.overall.decodeTps.median;
    if (aAll && bAll) {
      const diffPct = ((bAll - aAll) / aAll) * 100;
      out.decode.overall = { e1Median: aAll, e2Median: bAll, diffPct: round(diffPct, 2), within3Pct: Math.abs(diffPct) <= 3 };
    }
    out.pass.decodeWithin3Pct = Object.keys(out.decode).every((k) => out.decode[k].within3Pct);
  }
  if (e1 && e2 && e1.startupToReadyMs && e2.totalToReadyMs) {
    const diffMs = e2.totalToReadyMs - e1.startupToReadyMs;
    const allowedMs = Math.max(e1.startupToReadyMs * 0.05, 2000);
    out.load = {
      e1StartupToReadyMs: e1.startupToReadyMs,
      e2RouterReadyMs: e2.routerProcessReadyMs,
      e2ModelLoadMs: e2.modelLoadMs,
      e2TotalToReadyMs: e2.totalToReadyMs,
      diffMs,
      diffPctOfE1: round((diffMs / e1.startupToReadyMs) * 100, 2),
      allowedMs: Math.round(allowedMs),
      cacheNote: '加载差按同轮组序测量（E0→E1→E2 或 E1→E2），受前序进程 OS 页缓存影响；冷/热口径见 PoC 记录',
      withinAllowed: Math.abs(diffMs) <= allowedMs
    };
    out.pass.loadWithinAllowed = out.load.withinAllowed;
  }
  if (e3 && e3.ready && e2 && e2.matrix) {
    const e2short = e2.matrix.perPrompt.short;
    const e3short = e3.summary && e3.summary.perPrompt.short;
    if (e2short && e3short) {
      const e2Warm = e2short.warmTtftMedianMs;
      const e3Warm = e3short.warmFirstContentMedianMs;
      const e2Cold = e2short.coldTtftMs;
      const e3Cold = e3short.coldFirstContentMs;
      out.ui = {
        prompt: 'short（短问答）',
        e2DirectWarmFirstContentMs: e2Warm,
        e3UiWarmFirstVisibleContentMs: e3Warm,
        warmDiffMs: (e2Warm != null && e3Warm != null) ? round(e3Warm - e2Warm, 1) : null,
        e2DirectColdFirstContentMs: e2Cold,
        e3UiColdFirstVisibleContentMs: e3Cold,
        coldDiffMs: (e2Cold != null && e3Cold != null) ? round(e3Cold - e2Cold, 1) : null,
        previewUpdatesMedian: e3short.previewUpdates,
        previewIntervalMedianMs: e3short.previewIntervalMedianMs,
        uiPerfTexts: e3short.perfTexts,
        within150msWarm: (e2Warm != null && e3Warm != null) ? (e3Warm - e2Warm) <= 150 : null,
        within150msCold: (e2Cold != null && e3Cold != null) ? (e3Cold - e2Cold) <= 150 : null
      };
      out.pass.uiWithin150ms = out.ui.within150msWarm;
    }
  }
  out.h6Pass = Object.values(out.pass).length >= 2 && Object.values(out.pass).every(Boolean);
  return out;
}

(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const model = findModel();
  const groups = ARGS.groups;
  const report = {
    date: nowIso(), localDate: STAMP, purpose: 'v3.2 T0-5 H6 performance parity baseline',
    groups, engine: 'llama.cpp 1.2.0-dev (build 13605, commit 2cd6e67b0) Windows Vulkan x64',
    model: { name: MODEL_NAME, files: model.files, totalBytes: model.totalSize, firstPath: model.firstPath },
    environment: getEnvInfo(),
    prompts: PROMPTS.map((p) => ({ id: p.id, label: p.label, kind: p.kind, text: p.text, messages: p.messages || undefined })),
    requestDefaults: { max_tokens: 512, temperature: 0, stream: true, cache_prompt: true, top_p: 0.95, top_k: 20, repeat_penalty: 1.05, chat_template_kwargs: { enable_thinking: false } },
    results: {}
  };
  let routerProc = null;
  try {
    // 顺序：E1 → E2 → E3 → E0。E0（llama-bench）单独加载模型并压满 GPU，若放最前会让紧随其后的 E1 出现首载/降频偏差；
    // E0 是独立工具参照，放到最后不污染 E1/E2/E3 的对等比较（首次运行 E0-first 的对照留档见 qa-results/bench/*-run2-e0-first.json）。
    if (groups.includes('E1')) report.results.e1 = await runE1(model);
    if (groups.includes('E2')) {
      const e2 = await runE2(model);
      routerProc = e2._proc;
      delete e2._proc;
      report.results.e2 = e2;
    }
    if (groups.includes('E3')) {
      if (!routerProc && !(await isPortOpen(PORT))) throw new Error('E3 需要 E2 的 19931 router 在线；请在 groups 中包含 E2 或先启动 E2');
      report.results.e3 = await runE3();
    }
    if (groups.includes('E0')) report.results.e0 = await runE0(model);
    report.summary = buildH6Summary(report.results.e1, report.results.e2, report.results.e3);
    report.finishedAt = nowIso();
    fs.writeFileSync(ARGS.out, JSON.stringify(report, null, 2), 'utf8');
    console.log('\n===== H6 SUMMARY =====');
    console.log(JSON.stringify(report.summary, null, 2));
    console.log('saved:', ARGS.out);
  } catch (e) {
    report.error = String(e.stack || e);
    report.finishedAt = nowIso();
    fs.writeFileSync(ARGS.out, JSON.stringify(report, null, 2), 'utf8');
    console.error('BENCH_FATAL', e);
    process.exitCode = 1;
  } finally {
    if (routerProc && routerProc.pid) {
      killTree(routerProc.pid);
      await sleep(1000);
    }
  }
})();