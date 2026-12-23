/* v3.1.3 性能 A/B 真机基准测试（隔离端口、串行两场景、直接 spawn llama.exe，不碰用户配置与日志）
 * 用法：node scripts/bench-perf-v313.js
 * 只读使用 D:\AISHEN\Model 下的 Q4_K_M；进程日志写到 %TEMP%\llama-v313-bench-*.log；结束清理整棵进程树。
 */
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const LLAMA_EXE = path.join(ROOT, 'llama.exe');
const MODELS_DIR = 'D:\\AISHEN\\Model';
const MODEL_ID = 'Q4_K_M';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

async function waitHealth(port, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.status === 200) return true;
    } catch {}
    await sleep(500);
  }
  return false;
}

async function loadModelAndWait(port, timeoutMs) {
  const t0 = Date.now();
  await fetch(`http://127.0.0.1:${port}/models/load`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL_ID })
  }).catch(() => {});
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/v1/models`);
      if (r.ok) {
        const j = await r.json();
        const m = (j.data || []).find((x) => x.id === MODEL_ID);
        const st = m && m.status && m.status.value;
        if (st === 'loaded') return { ok: true, loadMs: Date.now() - t0 };
        if (st === 'failed') return { ok: false, error: JSON.stringify(m.status), loadMs: Date.now() - t0 };
      }
    } catch {}
    await sleep(1000);
  }
  return { ok: false, error: '加载模型超时', loadMs: Date.now() - t0 };
}

async function runChat(port, messages, extraBody, maxWallMs) {
  const body = { model: MODEL_ID, messages, stream: true, temperature: 0.7, ...extraBody };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), maxWallMs);
  const t0 = Date.now();
  let firstChunkMs = null;
  let firstReasoningMs = null;
  let firstContentMs = null;
  let content = '';
  let reasoning = '';
  let timings = null;
  let finishReason = null;
  let abortedByBench = false;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ac.signal
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      return { ok: false, status: res.status, error: txt.slice(0, 400), wallMs: Date.now() - t0 };
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder('utf-8');
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (firstChunkMs == null) firstChunkMs = Date.now() - t0;
      buf += dec.decode(value, { stream: true });
      const parts = buf.split(/\r?\n\r?\n/);
      buf = parts.pop() || '';
      for (const part of parts) {
        for (const line of part.split(/\r?\n/)) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          try {
            const j = JSON.parse(data);
            const choice = (j.choices && j.choices[0]) || {};
            const delta = choice.delta || {};
            if (choice.finish_reason) finishReason = choice.finish_reason;
            if (delta.reasoning_content) {
              if (firstReasoningMs == null) firstReasoningMs = Date.now() - t0;
              reasoning += delta.reasoning_content;
            }
            if (delta.content) {
              if (firstContentMs == null) firstContentMs = Date.now() - t0;
              content += delta.content;
            }
            if (j.timings) timings = j.timings;
          } catch {}
        }
      }
    }
  } catch (e) {
    if (e.name === 'AbortError') abortedByBench = true;
    else return { ok: false, error: String(e.message || e), wallMs: Date.now() - t0, content, reasoning };
  } finally {
    clearTimeout(timer);
  }
  return {
    ok: true,
    abortedByBench,
    wallMs: Date.now() - t0,
    firstChunkMs,
    firstReasoningMs,
    firstContentMs,
    contentChars: content.length,
    reasoningChars: reasoning.length,
    finishReason,
    timings: timings
      ? {
          prompt_n: timings.prompt_n,
          prompt_per_second: timings.prompt_per_second && Math.round(timings.prompt_per_second * 10) / 10,
          predicted_n: timings.predicted_n,
          predicted_per_second: timings.predicted_per_second && Math.round(timings.predicted_per_second * 10) / 10
        }
      : null,
    contentSample: content.slice(0, 120)
  };
}

async function runScenario(tag, serverExtraArgs, builder) {
  const port = await getFreePort();
  const logFile = path.join(os.tmpdir(), `llama-v313-bench-${tag}.log`);
  const logStream = fs.createWriteStream(logFile, { encoding: 'utf8' });
  const args = ['serve', '--host', '127.0.0.1', '--port', String(port), '--models-dir', MODELS_DIR, ...serverExtraArgs];
  console.log(`[${tag}] 启动: llama.exe ${args.join(' ')}`);
  const proc = spawn(LLAMA_EXE, args, { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.on('data', (d) => logStream.write(d));
  proc.stderr.on('data', (d) => logStream.write(d));
  const out = { tag, port, args, logFile };
  try {
    out.healthOk = await waitHealth(port, 30000);
    if (!out.healthOk) throw new Error('llama 服务 30s 未就绪');
    out.modelLoad = await loadModelAndWait(port, 240000);
    console.log(`[${tag}] 模型加载: ${JSON.stringify(out.modelLoad)}`);
    if (!out.modelLoad.ok) throw new Error('模型加载失败: ' + out.modelLoad.error);
    await sleep(2000);
    out.tests = await builder(port);
    logStream.end();
    await sleep(500);
    const logText = fs.readFileSync(logFile, 'utf8');
    out.nCtxLines = (logText.match(/n_ctx[^\r\n]{0,120}|kv_unified[^\r\n]{0,100}|graph reallocs[^\r\n]{0,80}/g) || []).slice(0, 12);
  } finally {
    try { execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
    logStream.end();
    await sleep(4000);
  }
  return out;
}

async function main() {
  const shortMsgs = [
    { role: 'system', content: '你是通用助手，乐于帮助用户。\n\n全局补充：回答尽量简洁。' },
    { role: 'user', content: '给我讲一个冷笑话。' }
  ];
  const longHistoryText =
    '我们在讨论一个本地部署的大语言模型启动台项目，它基于 llama.cpp 的 Vulkan 后端，主要包含模型加载、上下文管理、KV 缓存复用、智能体提示词、会话记录和模型下载等功能。';
  const longMsgs = [
    { role: 'system', content: '你是一个资深软件架构顾问。\n\n全局补充：回答尽量简洁。' }
  ];
  for (let i = 0; i < 3; i++) {
    longMsgs.push({ role: 'user', content: longHistoryText + ` 这是第 ${i + 1} 段补充背景，请谈谈你对架构第 ${i + 1} 部分的看法。` });
    longMsgs.push({ role: 'assistant', content: `关于第 ${i + 1} 部分，我的看法是模块解耦与缓存生命周期最重要。` + '详细设计包括接口边界、错误恢复、状态同步和资源回收策略。'.repeat(18) });
  }
  longMsgs.push({ role: 'user', content: '基于以上讨论，总结三个最重要的优化建议，每条不超过 40 字。' });

  // 场景 A：完全复刻 v3.1.2 客户端现状（不传 -c/-np，请求只带 model/messages/stream/temperature）
  const scenarioA = await runScenario('A-current', [], async (port) => {
    const r1 = await runChat(port, shortMsgs, {}, 120000);
    console.log(`[A-current] 短问题冷笑话:`, JSON.stringify(r1));
    const r2 = await runChat(port, longMsgs, {}, 120000);
    console.log(`[A-current] 多轮长历史:`, JSON.stringify(r2));
    return { shortJoke: r1, longHistory: r2 };
  });

  // 场景 B：v3.1.3 优化参数与请求体
  const scenarioB = await runScenario(
    'B-optimized',
    ['-c', '16384', '-np', '1', '-fa', 'on', '--no-reasoning-preserve'],
    async (port) => {
      const fastBody = {
        top_p: 0.95, top_k: 20, repeat_penalty: 1.05, max_tokens: 1024, cache_prompt: true,
        chat_template_kwargs: { enable_thinking: false }
      };
      const r1 = await runChat(port, shortMsgs, fastBody, 120000);
      console.log(`[B-optimized] 短问题冷笑话(关思考):`, JSON.stringify(r1));
      const r2 = await runChat(port, longMsgs, fastBody, 120000);
      console.log(`[B-optimized] 多轮长历史(关思考):`, JSON.stringify(r2));
      return { shortJoke: r1, longHistory: r2 };
    }
  );

  const outFile = path.join(os.tmpdir(), 'llama-v313-perf-ab-result.json');
  fs.writeFileSync(outFile, JSON.stringify({ createdAt: new Date().toISOString(), scenarioA, scenarioB }, null, 2), 'utf8');
  console.log('BENCH_RESULT_FILE=' + outFile);
  console.log('BENCH_DONE');
}

main().catch((e) => {
  console.error('BENCH_FATAL:', e);
  process.exit(1);
});
