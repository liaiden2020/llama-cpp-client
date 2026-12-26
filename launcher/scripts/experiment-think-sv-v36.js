'use strict';
/**
 * Q-THINK-001 单变量对照实验（真实 Q4_K_M 模型 + 真实 llama.exe router）
 * 固定：模型 D:/AISHEN/Model 的 Q4_K_M、模板、采样参数（temp 0.7 / top_p 0.95 / top_k 20 / repeat_penalty 1.05 / max_tokens 512）、
 *      系统提示词与两条固定提示、-c 16384 / -np 1 / -fa on / --no-reasoning-preserve / mmap 默认 / lazy auto 默认。
 * 仅切换单一自变量：threads=12（-t 12）、threads=16（-t 16）、fit-target=512（--fit-target 512）。
 * 顺序：baseline-A → threads12 → threads16 → fit512 → baseline-B（末位复测对照，用于判断是否随时间/状态漂移）。
 * 输出：qa-results/v3.6.0/think-sv/<cond>.json、<cond>.stdout.log、<cond>.stderr.log、summary.json
 */
const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const EXE = path.resolve(__dirname, '..', 'vendor', 'llama', 'llama.exe');
const MODELS_DIR = 'D:/AISHEN/Model';
const MODEL_ID = 'Q4_K_M';
const OUT_DIR = path.resolve(__dirname, '..', '..', 'qa-results', 'v3.6.0', 'think-sv');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SYSTEM = '你是一个可靠、真诚、简洁的中文 AI 助手。回答先给结论，再给必要的解释；不确定时直接说明，不要编造。\n\n全局补充：回答尽量简洁。';
const PROMPTS = [
  { key: 'A', text: '写两条春节主题的短文案，每条不超过30字，风格温暖克制。只给文案，不要解释。' },
  { key: 'B', text: '用一句话解释什么是 MoE（混合专家）模型，面向完全不懂 AI 的读者。' }
];
const CONDITIONS = [
  { id: 'baseline-A', label: '默认参数对照（threads=-1 自动，fit 默认，mmap 默认）', extra: [] },
  { id: 'threads12', label: '仅 threads=12（-t 12）', extra: ['-t', '12'] },
  { id: 'threads16', label: '仅 threads=16（-t 16）', extra: ['-t', '16'] },
  { id: 'fit512', label: '仅 fit-target=512（--fit-target 512）', extra: ['--fit-target', '512'] },
  { id: 'baseline-B', label: '默认参数复测对照（位于三个实验条件之后）', extra: [] }
];

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function classify(reasoning, content, httpMs) {
  const r = reasoning || '';
  const c = content || '';
  const slashCount = (r.match(/\//g) || []).length;
  const slashRatio = r.length ? slashCount / r.length : 0;
  if (c.length === 0 && r.length > 0 && slashRatio >= 0.98) return 'slash_wall';
  if (r.length > 0 && slashRatio >= 0.8) return 'slash_mixed';
  if (c.length > 0 && slashRatio < 0.5) return 'normal';
  if (c.length === 0 && r.length === 0) return 'empty';
  return 'other';
}

async function serverHealth(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2500) });
    if (r.status === 200) return 'ok';
    return `http_${r.status}`;
  } catch {
    return '';
  }
}

async function modelsInfo(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(5000) });
    const j = await r.json();
    const m = (j.data || []).find((x) => x && x.id === MODEL_ID);
    if (!m) return { id: '', value: 'missing' };
    const st = m.status && typeof m.status === 'object' ? m.status : {};
    return { id: m.id, value: st.value || 'unloaded', raw: m.status };
  } catch (e) {
    return { id: '', value: '', error: String(e && e.message) };
  }
}

function killTree(pid) {
  try { execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
}

async function runTurn(port, promptText, maxMs = 180000) {
  const body = {
    model: MODEL_ID,
    messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: promptText }],
    stream: true,
    temperature: 0.7,
    top_p: 0.95,
    top_k: 20,
    repeat_penalty: 1.05,
    max_tokens: 512,
    cache_prompt: true,
    stream_options: { include_usage: true },
    timings_per_token: true
  };
  const t0 = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), maxMs);
  let content = '', reasoning = '', finalUsage = null, finalTimings = null, finishReason = '', error = '';
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctrl.signal
    });
    if (!res.ok) {
      error = `HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`;
    } else {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') continue;
          let obj;
          try { obj = JSON.parse(data); } catch { continue; }
          const ch = obj.choices && obj.choices[0];
          const d = (ch && ch.delta) || {};
          if (typeof d.reasoning_content === 'string') reasoning += d.reasoning_content;
          if (typeof d.content === 'string') content += d.content;
          if (ch && ch.finish_reason) finishReason = ch.finish_reason;
          if (obj.usage) finalUsage = obj.usage;
          if (obj.timings) finalTimings = obj.timings;
        }
      }
    }
  } catch (e) {
    error = (e && e.name === 'AbortError') ? `请求超时 (${maxMs}ms)` : String((e && e.message) || e);
  } finally {
    clearTimeout(timer);
  }
  const httpMs = Date.now() - t0;
  const slashCount = (reasoning.match(/\//g) || []).length;
  return {
    httpMs,
    error: error || undefined,
    finishReason,
    contentChars: content.length,
    reasoningChars: reasoning.length,
    slashCount,
    slashRatio: reasoning.length ? Number((slashCount / reasoning.length).toFixed(4)) : 0,
    reasoningOnlySlashes: reasoning.length > 0 && /^\/+$/.test(reasoning),
    verdict: error ? 'error' : classify(reasoning, content, httpMs),
    reasoningHead: reasoning.slice(0, 160),
    reasoningTail: reasoning.slice(-80),
    contentHead: content.slice(0, 200),
    timing: finalTimings ? { prompt_n: finalTimings.prompt_n, prompt_ms: finalTimings.prompt_ms, predicted_n: finalTimings.predicted_n, predicted_ms: finalTimings.predicted_ms, predicted_per_second: finalTimings.predicted_per_second } : null,
    usage: finalUsage ? { prompt_tokens: finalUsage.prompt_tokens, completion_tokens: finalUsage.completion_tokens } : null,
    _contentFull: content,
    _reasoningFull: reasoning
  };
}

async function runCondition(cond, idx, total) {
  const port = await getFreePort();
  const args = ['serve', '--host', '127.0.0.1', '--port', String(port), '--models-dir', MODELS_DIR, '-c', '16384', '-np', '1', '-fa', 'on', ...cond.extra, '--no-reasoning-preserve'];
  const outStream = fs.createWriteStream(path.join(OUT_DIR, `${cond.id}.stdout.log`));
  const errStream = fs.createWriteStream(path.join(OUT_DIR, `${cond.id}.stderr.log`));
  const result = {
    id: cond.id, label: cond.label, extra: cond.extra, port, cmdline: `"${EXE}" ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`,
    startedAt: new Date().toISOString(), turns: []
  };
  const t0 = Date.now();
  let child = null;
  console.log(`\n[${idx + 1}/${total}] ${cond.id}  ${cond.label}`);
  console.log(`  cmd: ${result.cmdline}`);
  try {
    child = spawn(EXE, args, { cwd: path.dirname(EXE), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.pipe(outStream);
    child.stderr.pipe(errStream);
    result.pid = child.pid;
    let exitInfo = null;
    child.on('exit', (code, sig) => { exitInfo = { code, sig }; });
    // 1) 等 router /health
    let healthy = false;
    for (let i = 0; i < 60; i++) {
      if (exitInfo) throw new Error(`llama 进程提前退出 ${JSON.stringify(exitInfo)}`);
      if ((await serverHealth(port)) === 'ok') { healthy = true; break; }
      await sleep(500);
    }
    if (!healthy) throw new Error('router /health 30s 内未 ok');
    result.routerUpMs = Date.now() - t0;
    // 2) 显式加载模型并轮询状态
    const loadT0 = Date.now();
    const lr = await fetch(`http://127.0.0.1:${port}/models/load`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: MODEL_ID }), signal: AbortSignal.timeout(30000)
    });
    let loadBody = null;
    try { loadBody = await lr.json(); } catch {}
    result.loadRequest = { status: lr.status, body: loadBody };
    if (!lr.ok && !(loadBody && /already\s*(loaded|loading)/i.test(JSON.stringify(loadBody)))) throw new Error(`/models/load 失败 HTTP ${lr.status}: ${JSON.stringify(loadBody).slice(0, 300)}`);
    let st = '';
    for (let i = 0; i < 240; i++) {
      if (exitInfo) throw new Error(`模型加载期间 llama 进程退出 ${JSON.stringify(exitInfo)}`);
      const mi = await modelsInfo(port);
      st = mi.value;
      if (st === 'loaded') break;
      await sleep(1500);
    }
    if (st !== 'loaded') throw new Error(`模型 360s 内未 loaded（最后状态 ${st}）`);
    result.loadMs = Date.now() - loadT0;
    result.modelStatusAfterLoad = st;
    console.log(`  模型加载完成：router ${result.routerUpMs}ms，load ${result.loadMs}ms`);
    await sleep(1200);
    // 3) 依次发送两条固定提示（独立单轮，不累积历史）
    let turnIdx = 0;
    for (const p of PROMPTS) {
      turnIdx += 1;
      const r = await runTurn(port, p.text);
      const { _contentFull, _reasoningFull, ...trim } = r;
      const full = { key: p.key, prompt: p.text, ...trim, contentFull: _contentFull, reasoningFull: _reasoningFull };
      result.turns.push(full);
      console.log(`  turn ${p.key}: ${r.verdict}  http=${r.httpMs}ms  content=${r.contentChars}  reasoning=${r.reasoningChars}  slashRatio=${r.slashRatio}${r.error ? '  error=' + r.error : ''}`);
      // 逐轮落盘，避免中断丢数据
      fs.writeFileSync(path.join(OUT_DIR, `${cond.id}.json`), JSON.stringify(result, null, 2) + '\n');
    }
  } catch (e) {
    result.error = String((e && e.stack) || e);
    console.error(`  FAIL ${cond.id}: ${result.error.split('\n')[0]}`);
  } finally {
    if (child) killTree(child.pid);
    result.finishedAt = new Date().toISOString();
    result.totalMs = Date.now() - t0;
    await sleep(1200);
    outStream.end(); errStream.end();
    fs.writeFileSync(path.join(OUT_DIR, `${cond.id}.json`), JSON.stringify(result, null, 2) + '\n');
  }
  return result;
}

function summarize(results) {
  const summarizeCond = (r) => ({
    id: r.id, label: r.label, extra: r.extra, cmdline: r.cmdline, loadMs: r.loadMs || null, totalMs: r.totalMs || null,
    error: r.error || null,
    routerUpMs: r.routerUpMs || null,
    turns: (r.turns || []).map((t) => ({
      key: t.key, verdict: t.verdict, httpMs: t.httpMs, contentChars: t.contentChars, reasoningChars: t.reasoningChars,
      slashRatio: t.slashRatio, reasoningOnlySlashes: t.reasoningOnlySlashes, reasoningHead: t.reasoningHead, contentHead: t.contentHead, error: t.error || null
    }))
  });
  const conds = results.map(summarizeCond);
  const byId = Object.fromEntries(conds.map((c) => [c.id, c]));
  const verdicts = (id) => (byId[id] && byId[id].turns ? byId[id].turns.map((t) => `${t.key}:${t.verdict}`).join(' / ') : 'missing');
  const sameAsBaselineA = (id) => {
    const a = byId['baseline-A']; const b = byId[id];
    if (!a || !b || !a.turns.length || !b.turns.length) return null;
    return a.turns.every((t, i) => b.turns[i] && b.turns[i].verdict === t.verdict);
  };
  return {
    experiment: 'Q-THINK-001 单变量对照实验（仅切换 threads / fit 参数）',
    model: MODEL_ID, modelsDir: MODELS_DIR,
    fixed: { ctx: 16384, np: 1, fa: 'on', loadMode: 'default(auto/mmap)', lazy: 'default(auto)', reasoningPreserve: 'off', temperature: 0.7, top_p: 0.95, top_k: 20, repeat_penalty: 1.05, max_tokens: 512, prompts: PROMPTS.map((p) => ({ key: p.key, text: p.text })) },
    conditions: conds,
    verdictTable: Object.fromEntries(conds.map((c) => [c.id, verdicts(c.id)])),
    sameVerdictAsBaselineA: Object.fromEntries(conds.map((c) => [c.id, sameAsBaselineA(c.id)])),
    at: new Date().toISOString()
  };
}

(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  if (!fs.existsSync(EXE)) throw new Error('找不到 llama.exe: ' + EXE);
  const results = [];
  for (let i = 0; i < CONDITIONS.length; i++) {
    const r = await runCondition(CONDITIONS[i], i, CONDITIONS.length);
    results.push(r);
    fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify(summarize(results), null, 2) + '\n');
  }
  const s = summarize(results);
  console.log('\n===== 汇总 =====');
  for (const c of s.conditions) console.log(`${c.id.padEnd(12)} load=${c.loadMs || '-'}ms  ${s.verdictTable[c.id]}`);
  console.log('sameAsBaselineA:', JSON.stringify(s.sameVerdictAsBaselineA));
  console.log('done at', s.at);
})().catch((e) => { console.error('实验运行失败:', e); process.exitCode = 1; });