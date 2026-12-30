'use strict';
/**
 * v4.7.0 P0-① 只读工具接账本 · Electron 端到端验证（真实主进程 + 真实 preload + 真实渲染层 + Mock HF）
 *
 * 隔离：临时 userData/modelsDir + 随机端口 + 本地 Mock HF 服务；不触碰真实 %APPDATA%\Llama 启动台。
 * 覆盖：
 *   1. 首屏 orchestrator.status()：三只读工具注册、ledgerPath 位于隔离 userData
 *   2. 直调编排 IPC：hf-search detail / model-doctor diagnose 经真实 hf-service / model-doctor 走 verified 落账
 *   3. 参数校验拒绝（VALIDATION / UNKNOWN_TOOL）且不写账本
 *   4. UI 模型猎手详情：executeToolTurn → 编排层 → 工具卡渲染 + 账本 verified（tool=hf-search action=detail）
 *   5. UI 模型医生全库体检：executeToolTurn → 编排层 → 体检卡渲染 + 账本 verified（tool=model-doctor action=scan）
 *   6. 重启：同一 userData 再启动 → 账本原样可读、recover 无动作不写盘、不产生新的 HF 请求
 *   7. 崩溃在 dispatched：慢速 HF 详情请求在途时强杀进程 → 重启后账本 ambiguous、不重发（HF 命中数不增）、新调用仍可用
 *
 * 用法：node scripts/test-e2e-orchestrator-readtools.js [--out=../qa-results/v4.7.0/p0-readtools/e2e.json] [--shots=...]
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const H = require('./e2e-harness-v44.js');

const ROOT = path.resolve(__dirname, '..');
const argOut = process.argv.find((a) => a.startsWith('--out='));
const argShots = process.argv.find((a) => a.startsWith('--shots='));
const OUT_FILE = argOut ? path.resolve(argOut.slice('--out='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.7.0', 'p0-readtools', 'e2e.json');
const SHOTS = argShots ? path.resolve(argShots.slice('--shots='.length)) : path.resolve(path.dirname(OUT_FILE), 'shots');

const { sleep, getFreePort, startMockHfServer, Harness, switchAgentViaMenu, resetComposer, assistantCount } = H;

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function ledgerPathOf(userData) {
  return path.join(userData, 'orchestrator-ledger.json');
}
function readLedger(lp) {
  return JSON.parse(fs.readFileSync(lp, 'utf8'));
}
async function waitForNode(predicate, timeout = 8000, label = '条件成立') {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const v = await predicate();
      if (v) return v;
    } catch {
      /* 轮询期间忽略瞬时错误 */
    }
    await sleep(90);
  }
  throw new Error(`等待超时 (${timeout}ms): ${label}`);
}
async function sendToolTurn(h, text, { timeout = 30000 } = {}) {
  await resetComposer(h);
  const prev = await assistantCount(h);
  await h.setInput('#input', text);
  await h.click('#btnSend');
  await h.cdp.waitFor(`document.querySelectorAll('#msgStream .msg-assistant').length > ${prev} && !document.querySelector('.tool-card.is-pending') && !document.querySelector('#msgStream .msg-assistant.is-streaming')`, { timeout, interval: 120, label: `工具回合完成: ${text}` });
  await sleep(300);
}

async function main() {
  const h = new Harness();
  const results = [];
  fs.mkdirSync(SHOTS, { recursive: true });
  console.log('P0-① orchestrator read-tools E2E (Electron + Mock HF)');
  console.log(`tmp=${h.base}`);
  const lp = () => ledgerPathOf(h.userData);

  let hfServer = null;
  async function check(name, fn) {
    const t0 = Date.now();
    try {
      const detail = await fn();
      results.push({ name, status: 'passed', durationMs: Date.now() - t0, detail: detail === undefined ? '' : (typeof detail === 'string' ? detail : JSON.stringify(detail)) });
      console.log(`  ok  ${name}${detail !== undefined ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 260) : ''}`);
    } catch (e) {
      const msg = (e && e.message) || String(e);
      results.push({ name, status: 'failed', durationMs: Date.now() - t0, detail: (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n       ') : msg) });
      console.error(`  FAIL ${name}\n       ${msg}`);
      try {
        const shot = path.join(SHOTS, `fail-${results.filter((r) => r.status === 'failed').length}.png`);
        if (h.cdp) await h.cdp.shot(shot);
      } catch {
        /* 截图失败不影响结果 */
      }
    }
  }

  try {
    h.hfPort = await getFreePort();
    hfServer = await startMockHfServer(h.hfPort, h.hfHits);
    await h.launchSession('main');
    await h.click('#navChat');
    await sleep(250);
    await H.waitToastGone(h);

    // ---------------------------------------------------------------
    await check('E1 首屏 orchestrator.status()：三只读工具注册且账本落在隔离 userData', async () => {
      const st = await h.cdp.eval('window.launcher.orchestrator.status()');
      assert.strictEqual(st.ok, true, `status 应 ok：${JSON.stringify(st).slice(0, 200)}`);
      assert.deepStrictEqual(st.tools.map((t) => t.name).sort(), ['browser-find', 'browser-observe', 'browser-open', 'browser-read', 'hf-search', 'model-doctor', 'prompt-studio', 'web-search']);
      for (const t of st.tools) {
        assert.strictEqual(t.risk, 'read');
        assert.strictEqual(t.approval, 'none');
      }
      assert.strictEqual(path.resolve(st.ledgerPath).toLowerCase(), path.resolve(h.userData, 'orchestrator-ledger.json').toLowerCase(), '账本必须位于本次隔离 userData');
      assert.strictEqual(st.operations.total, 0, '全新隔离环境账本应为空');
      return { ledgerPath: st.ledgerPath, tools: st.tools.map((t) => t.name).join(',') };
    });

    // ---------------------------------------------------------------
    await check('E2 直调编排 IPC：hf-search detail 经真实 hf-service 走 verified 落账', async () => {
      const r = await h.cdp.eval(`window.launcher.orchestrator.runRead({ tool: 'hf-search', args: { action: 'detail', repoId: 'MockLab/Qwen4-Visual-GGUF' } })`);
      assert.strictEqual(r.ok, true, `应 verified：${JSON.stringify(r).slice(0, 240)}`);
      assert.strictEqual(r.status, 'verified');
      assert.strictEqual(r.result.repo.id, 'MockLab/Qwen4-Visual-GGUF');
      assert(Array.isArray(r.result.groups) && r.result.groups.length >= 1, '应返回量化分组');
      const op = readLedger(lp()).operations[r.operationId];
      assert(op && op.status === 'verified');
      assert.strictEqual(op.tool, 'hf-search');
      assert.strictEqual(op.risk, 'read');
      assert.strictEqual(op.needsApproval, false);
      assert.strictEqual(op.args.action, 'detail');
      assert.strictEqual(op.args.repoId, 'MockLab/Qwen4-Visual-GGUF');
      assert.strictEqual(op.observation.evidence.kind, 'hf-detail');
      assert.strictEqual(op.attempts.length, 1);
      assert(h.hfHits.some((x) => x.includes('/api/models/MockLab/Qwen4-Visual-GGUF')), '真实 hf-service 应请求 Mock HF');
      return { operationId: r.operationId, groups: r.result.groups.length };
    });

    // ---------------------------------------------------------------
    await check('E3 直调编排 IPC：model-doctor diagnose 经真实 model-doctor 走 verified 落账', async () => {
      const fp = path.join(h.modelsDir, 'VisModel.gguf');
      const r = await h.cdp.eval(`window.launcher.orchestrator.runRead({ tool: 'model-doctor', args: { action: 'diagnose', modelId: 'VisModel', filePath: ${JSON.stringify(fp)}, modelStatus: 'failed' } })`);
      assert.strictEqual(r.ok, true, `应 verified：${JSON.stringify(r).slice(0, 240)}`);
      assert.strictEqual(r.status, 'verified');
      assert.strictEqual(typeof r.result.verdict, 'string');
      assert.strictEqual(typeof r.result.severity, 'string');
      assert.strictEqual(r.result.modelId, 'VisModel');
      const op = readLedger(lp()).operations[r.operationId];
      assert.strictEqual(op.status, 'verified');
      assert.strictEqual(op.tool, 'model-doctor');
      assert.strictEqual(op.observation.evidence.kind, 'model-diagnosis');
      assert.strictEqual(op.args.modelStatus, 'failed');
      return { operationId: r.operationId, severity: r.result.severity, verdict: r.result.verdict };
    });

    // ---------------------------------------------------------------
    await check('E4 参数校验拒绝（VALIDATION / UNKNOWN_TOOL）不写账本、不改状态', async () => {
      const before = Object.keys(readLedger(lp()).operations).length;
      const bad1 = await h.cdp.eval(`window.launcher.orchestrator.runRead({ tool: 'hf-search', args: { action: 'search', query: 'qwen', repoId: 'a/b' } })`);
      assert.strictEqual(bad1.ok, false);
      assert.strictEqual(bad1.code, 'VALIDATION');
      assert.strictEqual(bad1.status, 'rejected');
      const bad2 = await h.cdp.eval(`window.launcher.orchestrator.runRead({ tool: 'no-such-tool', args: {} })`);
      assert.strictEqual(bad2.ok, false);
      assert.strictEqual(bad2.code, 'UNKNOWN_TOOL');
      const bad3 = await h.cdp.eval(`window.launcher.orchestrator.runRead({ tool: 'model-doctor', args: { action: 'diagnose' } })`);
      assert.strictEqual(bad3.ok, false);
      assert.strictEqual(bad3.code, 'VALIDATION');
      const after = Object.keys(readLedger(lp()).operations).length;
      assert.strictEqual(after, before, '被拒绝的调用不应写入账本');
      return { before, after, codes: [bad1.code, bad2.code, bad3.code] };
    });

    // ---------------------------------------------------------------
    await check('E5 UI 模型猎手详情：executeToolTurn → 编排层 → 卡片渲染 + 账本 verified', async () => {
      await switchAgentViaMenu(h, 'model-scout');
      await sendToolTurn(h, '帮我看看 MockLab/Qwen4-Visual-GGUF 详情');
      const cardText = await h.cdp.eval(`(() => { const els = document.querySelectorAll('#msgStream .tool-response'); return els.length ? els[els.length - 1].textContent : ''; })()`);
      assert(cardText.includes('MockLab/Qwen4-Visual-GGUF'), `工具卡应渲染仓库详情，实际：${cardText.slice(0, 160)}`);
      const op = await waitForNode(() => {
        const ops = Object.values(readLedger(lp()).operations);
        return ops.find((o) => o.tool === 'hf-search' && o.args.action === 'detail' && o.args.repoId === 'MockLab/Qwen4-Visual-GGUF' && o.meta && o.meta.source === 'executeToolTurn');
      }, 5000, 'UI 详情操作落账');
      assert.strictEqual(op.status, 'verified');
      assert.strictEqual(op.observation.evidence.kind, 'hf-detail');
      await h.cdp.shot(path.join(SHOTS, '01-model-scout-detail.png'));
      return { operationId: op.operationId, status: op.status };
    });

    // ---------------------------------------------------------------
    await check('E6 UI 模型医生全库体检：executeToolTurn → 编排层 → 体检卡渲染 + 账本 verified', async () => {
      await switchAgentViaMenu(h, 'model-doctor');
      const cardsBefore = await h.cdp.eval(`document.querySelectorAll('#msgStream .tool-response').length`);
      await sendToolTurn(h, '帮我体检整个模型目录', { timeout: 40000 });
      const cardText = await h.cdp.eval(`(() => { const els = document.querySelectorAll('#msgStream .tool-response'); return els.length ? els[els.length - 1].textContent : ''; })()`);
      const cardsAfter = await h.cdp.eval(`document.querySelectorAll('#msgStream .tool-response').length`);
      assert(cardsAfter > cardsBefore, `应新增体检工具卡（${cardsBefore} → ${cardsAfter}）`);
      assert(cardText.includes('VisModel') || cardText.includes('体检'), `工具卡应渲染体检结果，实际：${cardText.slice(0, 160)}`);
      const op = await waitForNode(() => {
        const ops = Object.values(readLedger(lp()).operations);
        return ops.find((o) => o.tool === 'model-doctor' && o.args.action === 'scan' && o.meta && o.meta.source === 'executeToolTurn');
      }, 5000, 'UI 体检操作落账');
      assert.strictEqual(op.status, 'verified');
      assert.strictEqual(op.observation.evidence.kind, 'model-scan');
      assert(op.result.total >= 2, `隔离模型目录应至少体检到 2 个模型，实际 ${op.result.total}`);
      await h.cdp.shot(path.join(SHOTS, '02-model-doctor-scan.png'));
      return { operationId: op.operationId, total: op.result.total };
    });

    // ---------------------------------------------------------------
    await check('E7 重启：账本原样可读、recover 无动作不写盘、不产生新的 HF 请求', async () => {
      const beforeHash = sha256(fs.readFileSync(lp()));
      const beforeOps = Object.keys(readLedger(lp()).operations).length;
      const hitsBefore = h.hfHits.length;
      await h.closeWindow();
      await h.launchSession('main');
      const st = await h.cdp.eval('window.launcher.orchestrator.status()');
      assert.strictEqual(st.ok, true, '重启后编排服务应可用');
      assert.strictEqual(st.operations.total, beforeOps, '账本条数应保持不变');
      assert.strictEqual(st.operations.byStatus.verified, beforeOps, '重启前所有操作应仍为 verified');
      assert(st.lastRecover && Array.isArray(st.lastRecover.actions) && st.lastRecover.actions.length === 0, `重启 recover 不应有未完成动作：${JSON.stringify(st.lastRecover)}`);
      assert.strictEqual(sha256(fs.readFileSync(lp())), beforeHash, '无未完成操作时 recover 不应改写账本文件');
      assert.strictEqual(h.hfHits.length, hitsBefore, '重启不应触发新的 HF 请求');
      return { operations: beforeOps, lastRecover: st.lastRecover };
    });

    // ---------------------------------------------------------------
    await check('E8 崩溃在 dispatched：强杀进程 → 重启账本 ambiguous、不重发、新调用可用', async () => {
      const hitsBefore = h.hfHits.length;
      await h.cdp.eval(`(() => { window.__slowPromise = window.launcher.orchestrator.runRead({ tool: 'hf-search', args: { action: 'detail', repoId: 'SlowLab/SlowRepo-GGUF' } }).then((r) => { window.__slowResult = r; }); return true; })()`);
      const dispatchedOp = await waitForNode(() => {
        try {
          const ops = Object.values(readLedger(lp()).operations);
          return ops.find((o) => o.tool === 'hf-search' && o.args.repoId === 'SlowLab/SlowRepo-GGUF' && o.status === 'dispatched');
        } catch {
          return null;
        }
      }, 4000, '账本进入 dispatched');
      assert.strictEqual(dispatchedOp.attempts.length, 1);

      // 模拟进程崩溃：直接 taskkill /F，不走优雅关闭
      try {
        execFileSync('taskkill', ['/pid', String(h.proc.pid), '/T', '/F'], { stdio: 'ignore' });
      } catch {
        /* 进程可能已退出 */
      }
      await sleep(600);
      try {
        if (h.cdp) h.cdp.close();
      } catch {
        /* ignore */
      }
      h.cdp = null;
      const hitsAtKill = h.hfHits.length;

      await h.launchSession('main');
      const st = await h.cdp.eval('window.launcher.orchestrator.status()');
      assert.strictEqual(st.ok, true);
      const recActions = (st.lastRecover && st.lastRecover.actions) || [];
      assert(recActions.some((a) => a.operationId === dispatchedOp.operationId && a.action === 'reconcile' && a.from === 'dispatched' && a.to === 'ambiguous'), `启动 recover 应把在途操作转 ambiguous：${JSON.stringify(recActions)}`);
      const op = readLedger(lp()).operations[dispatchedOp.operationId];
      assert.strictEqual(op.status, 'ambiguous', '崩溃在途操作应转 ambiguous');
      assert.strictEqual(op.attempts.length, 1, '不得追加新 attempt');
      assert.strictEqual(op.attempts[0].status, 'ambiguous');
      assert.strictEqual(op.lastError.code, 'CRASH_IN_FLIGHT');

      // 静置 1.5s：确认重启后没有任何自动重发（Mock HF 命中数不再增长）
      await sleep(1500);
      assert.strictEqual(h.hfHits.length, hitsAtKill, `重启后不得自动重发（HF 命中 ${hitsAtKill} → ${h.hfHits.length}）`);

      // 恢复后新调用仍可用且落 verified；旧 ambiguous 记录保持不动
      const r = await h.cdp.eval(`window.launcher.orchestrator.runRead({ tool: 'prompt-studio', args: { userText: '帮我写一段城市夜归人的短文案' } })`);
      assert.strictEqual(r.ok, true, `崩溃恢复后新调用应正常：${JSON.stringify(r).slice(0, 200)}`);
      assert.strictEqual(r.status, 'verified');
      assert.strictEqual(readLedger(lp()).operations[dispatchedOp.operationId].status, 'ambiguous');
      await h.cdp.shot(path.join(SHOTS, '03-after-crash-recover.png'));
      return { crashedOp: dispatchedOp.operationId, status: op.status, hitsAtKill, hitsAfter: h.hfHits.length, newOp: r.operationId };
    });
  } finally {
    try {
      await h.cleanup();
    } catch {
      /* ignore */
    }
    try {
      if (hfServer) hfServer.close();
    } catch {
      /* ignore */
    }
  }

  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.filter((r) => r.status === 'failed').length;
  console.log(`\n结果：通过 ${passed}，失败 ${failed}（共 ${results.length}）`);
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify({ suite: 'orchestrator read-tools E2E (Electron)', at: new Date().toISOString(), electron: H.ELECTRON_BIN, passed, failed, total: results.length, shotsDir: SHOTS, tests: results }, null, 2), 'utf8');
  console.log(`结果已写入 ${OUT_FILE}`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('E2E 脚本异常：', err);
  process.exit(1);
});