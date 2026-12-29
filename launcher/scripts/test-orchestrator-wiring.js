'use strict';
/**
 * v4.7.0 P0-① 只读工具接账本 · 接线测试（纯 Node，无 Electron 依赖）
 *
 * 覆盖：
 *   A. 契约与注册（只读三工具、无写入口、未知工具/非只读工具拒绝）
 *   B. 参数校验（JSON Schema 子集 + 跨字段 validate，失败不落账、不调服务）
 *   C. 正常路径 plan → execute → verified（实参透传、账本字段、verify 证据）
 *   D. 失败路径（异常 / 业务失败 → failed 终态；verify 不符 → handoff；不误入 ambiguous）
 *   E. 账本重开、启动 recover() 无副作用动作、崩溃在 dispatched 不重发、损坏账本 fail-closed
 *
 * 用法：node scripts/test-orchestrator-wiring.js [--out=../qa-results/v4.7.0/p0-readtools/wiring.json]
 */

const assert = require('assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { Orchestrator, OrchestratorError, digestOf } = require('../src/shared/agent-orchestrator.js');
const { createOrchestratorService, READ_TOOL_NAMES } = require('../src/main/orchestrator-service.js');

const argOut = process.argv.find((a) => a.startsWith('--out='));
const OUT_FILE = argOut ? path.resolve(argOut.slice('--out='.length)) : '';

const results = [];
let currentSuite = '';
function suite(name) {
  currentSuite = name;
  console.log(`\n[${name}]`);
}
async function test(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ suite: currentSuite, name, status: 'passed', durationMs: Date.now() - started, detail: detail === undefined ? '' : String(detail) });
    console.log(`  ok  ${name}`);
  } catch (err) {
    results.push({ suite: currentSuite, name, status: 'failed', durationMs: Date.now() - started, detail: (err && err.stack) || String(err) });
    console.log(`  FAIL ${name}\n       ${(err && err.message) || err}`);
  }
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function makeDeps(overrides = {}) {
  const calls = { scan: 0, diagnose: [], probe: 0, detail: [], search: [], recommend: [] };
  const deps = {
    scanAllModelsHealth: async () => {
      calls.scan += 1;
      return {
        ok: true,
        dir: 'D:/mock/models',
        exists: true,
        total: 2,
        okCount: 1,
        warnCount: 1,
        errorCount: 0,
        items: [
          { modelId: 'VisModel', severity: 'ok', fileName: 'VisModel.gguf' },
          { modelId: 'WarnModel', severity: 'warning', fileName: 'WarnModel.gguf' }
        ],
        hardware: { gpuName: 'MockGPU' }
      };
    },
    diagnoseModelReport: async (opts) => {
      calls.diagnose.push(opts);
      const id = opts.modelId || 'Unknown';
      return { modelId: id, fileName: `${id}.gguf`, verdict: '体检通过', severity: 'ok', summary: 'mock diagnosis', filePath: opts.filePath || '' };
    },
    probeHardware: async () => {
      calls.probe += 1;
      return { gpuName: 'MockGPU', vramTotalMiB: 8192 };
    },
    getHfService: () => ({
      searchModels: async (p) => {
        calls.search.push(p);
        return { items: [{ id: 'MockLab/Qwen4-Visual-GGUF' }], base: 'mock-base', sort: p.sort, query: p.query };
      },
      getRepoDetail: async (repoId) => {
        calls.detail.push(repoId);
        return {
          repo: { id: repoId, author: repoId.split('/')[0], downloads: 10, likes: 2, lastModified: '2026-12-20T00:00:00Z', isStrataRepo: false },
          groups: [
            {
              key: 'main::Q4_K_M',
              role: 'main',
              label: 'Q4_K_M',
              totalBytes: 4200000000,
              shardCount: 1,
              fit: { level: 'easy', label: '轻松装下' },
              isRecommended: true
            }
          ],
          base: 'mock-base'
        };
      },
      recommendModels: async (p) => {
        calls.recommend.push(p);
        return { intent: p.intent, items: [{ id: 'MockLab/Qwen4-Visual-GGUF', reasons: [], topPick: null }], base: 'mock-base' };
      }
    }),
    ...overrides
  };
  return { deps, calls };
}

function freshLedger(tmpRoot, name) {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'orchestrator-ledger.json');
}

function readLedger(ledgerPath) {
  return JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
}

function listTmpFiles(ledgerPath) {
  const dir = path.dirname(ledgerPath);
  const base = path.basename(ledgerPath);
  return fs.readdirSync(dir).filter((f) => f.startsWith(base + '.tmp-'));
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-orch-wiring-'));
  console.log('orchestrator-service wiring tests');
  console.log(`tmp=${tmpRoot}`);

  // =====================================================================
  suite('A 契约与注册');
  // =====================================================================

  await test('A1 三个只读工具注册齐全：risk=read、approval=none、无写入口暴露', async () => {
    const { deps } = makeDeps();
    const ledgerPath = freshLedger(tmpRoot, 'a1');
    const svc = createOrchestratorService({ ledgerPath, deps });
    const st = svc.getStatus();
    assert.strictEqual(st.ok, true);
    assert.deepStrictEqual(st.tools.map((t) => t.name).sort(), [...READ_TOOL_NAMES].sort());
    for (const t of st.tools) {
      assert.strictEqual(t.risk, 'read', `${t.name} 应为只读`);
      assert.strictEqual(t.approval, 'none', `${t.name} 不应需要审批`);
      assert(t.inputSchema && t.inputSchema.type === 'object', `${t.name} 应有输入 schema`);
    }
    assert.strictEqual(typeof svc.runWriteTool, 'undefined', '服务不应提供写入口');
    assert.strictEqual(typeof svc.plan, 'undefined', '服务不应直接暴露 plan/execute 绕过只读包装');
    assert.strictEqual(st.ledgerPath, ledgerPath);
    return `tools=${st.tools.map((t) => t.name).join(',')}`;
  });

  await test('A2 未知工具被拒绝且不写账本', async () => {
    const { deps, calls } = makeDeps();
    const ledgerPath = freshLedger(tmpRoot, 'a2');
    const svc = createOrchestratorService({ ledgerPath, deps });
    const r = await svc.runReadTool({ tool: 'nope', args: {} });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 'UNKNOWN_TOOL');
    assert.strictEqual(r.status, 'rejected');
    assert.strictEqual(fs.existsSync(ledgerPath), false, '拒绝路径不应创建账本');
    assert.strictEqual(calls.scan + calls.probe + calls.detail.length, 0);
  });

  await test('A3 写入型工具即使注册进编排器也不能走 runReadTool（NOT_A_READ_TOOL，不执行、不落账）', async () => {
    const { deps } = makeDeps();
    const ledgerPath = freshLedger(tmpRoot, 'a3');
    let invoked = 0;
    const writeTool = {
      name: 'mock-write',
      risk: 'write',
      approval: 'required',
      maxAttempts: 1,
      inputSchema: { type: 'object', additionalProperties: false, properties: { x: { type: 'string' } } },
      invoke: async () => {
        invoked += 1;
        return { ok: true };
      }
    };
    const svc = createOrchestratorService({ ledgerPath, deps, extraTools: [writeTool] });
    const r = await svc.runReadTool({ tool: 'mock-write', args: { x: '1' } });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 'NOT_A_READ_TOOL');
    assert.strictEqual(invoked, 0, '写工具 invoke 不应被调用');
    assert.strictEqual(fs.existsSync(ledgerPath), false, '拒绝路径不应创建账本');
    // status 只列出只读工具，不把写工具暴露给渲染层
    assert.strictEqual(svc.getStatus().tools.some((t) => t.name === 'mock-write'), false);
  });

  // =====================================================================
  suite('B 参数校验（fail-closed，校验失败不落账、不调服务）');
  // =====================================================================

  const invalidCases = [
    ['B1 hf-search detail 缺少 repoId', { tool: 'hf-search', args: { action: 'detail' } }, 'repoId'],
    ['B2 hf-search detail repoId 格式非法', { tool: 'hf-search', args: { action: 'detail', repoId: 'bad repo id' } }, 'repoId'],
    ['B3 hf-search search 夹带 repoId（跨字段 validate）', { tool: 'hf-search', args: { action: 'search', query: 'qwen', repoId: 'a/b' } }, 'search 不接受 repoId'],
    ['B4 hf-search recommend 带 sort（跨字段 validate）', { tool: 'hf-search', args: { action: 'recommend', intent: 'qwen', sort: 'downloads' } }, 'recommend 不接受 sort'],
    ['B5 hf-search limit 越界（schema minimum）', { tool: 'hf-search', args: { action: 'search', query: 'qwen', limit: 0 } }, 'limit'],
    ['B6 hf-search 未知 action（schema enum）', { tool: 'hf-search', args: { action: 'download', repoId: 'a/b' } }, 'action'],
    ['B7 hf-search 多余字段（schema additionalProperties）', { tool: 'hf-search', args: { action: 'search', query: 'qwen', evil: 1 } }, 'evil'],
    ['B8 model-doctor diagnose 缺 modelId 与 filePath', { tool: 'model-doctor', args: { action: 'diagnose' } }, 'diagnose'],
    ['B9 model-doctor scan 携带 modelId', { tool: 'model-doctor', args: { action: 'scan', modelId: 'X' } }, 'scan 不接受 modelId'],
    ['B10 prompt-studio userText 为空白', { tool: 'prompt-studio', args: { userText: '   ' } }, 'userText'],
    ['B11 prompt-studio 多余字段', { tool: 'prompt-studio', args: { userText: '做一张海报', extra: true } }, 'extra']
  ];

  for (const [name, payload, expectText] of invalidCases) {
    await test(`${name} → VALIDATION`, async () => {
      const { deps, calls } = makeDeps();
      const ledgerPath = freshLedger(tmpRoot, 'b-' + name.slice(0, 5).replace(/\s/g, '_'));
      const svc = createOrchestratorService({ ledgerPath, deps });
      const r = await svc.runReadTool(payload);
      assert.strictEqual(r.ok, false, '非法参数必须被拒绝');
      assert.strictEqual(r.code, 'VALIDATION', `期望 VALIDATION，实际 ${r.code}`);
      assert.strictEqual(r.status, 'rejected');
      assert(/参数校验失败/.test(r.error.message) && r.error.message.includes(expectText), `错误信息应包含 ${expectText}：${r.error.message}`);
      assert.strictEqual(fs.existsSync(ledgerPath), false, '校验失败不应写账本');
      assert.strictEqual(calls.scan + calls.probe + calls.diagnose.length + calls.detail.length + calls.search.length + calls.recommend.length, 0, '校验失败不应调用任何服务');
    });
  }

  // =====================================================================
  suite('C 正常路径 plan → execute → verified');
  // =====================================================================

  await test('C1 model-doctor scan：verified 落账、证据为 model-scan、结果与账本一致', async () => {
    const { deps, calls } = makeDeps();
    const ledgerPath = freshLedger(tmpRoot, 'c1');
    const svc = createOrchestratorService({ ledgerPath, deps });
    const r = await svc.runReadTool({ tool: 'model-doctor', args: { action: 'scan' } });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.status, 'verified');
    assert.strictEqual(r.tool, 'model-doctor');
    assert.strictEqual(r.result.total, 2);
    assert.strictEqual(r.result.okCount, 1);
    assert.strictEqual(calls.scan, 1);
    const ledger = readLedger(ledgerPath);
    const op = ledger.operations[r.operationId];
    assert(op, '账本应有该操作');
    assert.strictEqual(op.status, 'verified');
    assert.strictEqual(op.tool, 'model-doctor');
    assert.strictEqual(op.risk, 'read');
    assert.strictEqual(op.needsApproval, false);
    assert.strictEqual(op.argsDigest, digestOf({ action: 'scan' }));
    assert.strictEqual(op.attempts.length, 1);
    assert.strictEqual(op.attempts[0].status, 'verified');
    assert.strictEqual(op.attempts[0].idempotencyKey, r.operationId);
    assert.strictEqual(op.observation.source, 'verify');
    assert.strictEqual(op.observation.evidence.kind, 'model-scan');
    assert.strictEqual(op.observation.evidence.total, 2);
    assert.deepStrictEqual(op.result, JSON.parse(JSON.stringify(r.result)));
    assert.deepStrictEqual(listTmpFiles(ledgerPath), [], '不应残留 .tmp 临时文件');
    return `operationId=${r.operationId}`;
  });

  await test('C2 model-doctor diagnose：实参透传、不夹带 undefined 字段、证据为 model-diagnosis', async () => {
    const { deps, calls } = makeDeps();
    const ledgerPath = freshLedger(tmpRoot, 'c2');
    const svc = createOrchestratorService({ ledgerPath, deps });
    const r = await svc.runReadTool({
      tool: 'model-doctor',
      args: { action: 'diagnose', modelId: 'VisModel', filePath: 'D:/mock/models/VisModel.gguf', modelStatus: 'failed' }
    });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.status, 'verified');
    assert.deepStrictEqual(calls.diagnose, [{ modelId: 'VisModel', filePath: 'D:/mock/models/VisModel.gguf', modelStatus: 'failed' }]);
    const op = readLedger(ledgerPath).operations[r.operationId];
    assert.strictEqual(op.observation.evidence.kind, 'model-diagnosis');
    assert.strictEqual(op.observation.evidence.severity, 'ok');
  });

  await test('C3 hf-search detail：repoId 透传、probeHardware 被调用、证据为 hf-detail', async () => {
    const { deps, calls } = makeDeps();
    const ledgerPath = freshLedger(tmpRoot, 'c3');
    const svc = createOrchestratorService({ ledgerPath, deps });
    const r = await svc.runReadTool({ tool: 'hf-search', args: { action: 'detail', repoId: 'MockLab/Qwen4-Visual-GGUF' } });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.status, 'verified');
    assert.strictEqual(r.result.repo.id, 'MockLab/Qwen4-Visual-GGUF');
    assert.strictEqual(r.result.groups.length, 1);
    assert.deepStrictEqual(calls.detail, ['MockLab/Qwen4-Visual-GGUF']);
    assert.strictEqual(calls.probe, 1);
    const op = readLedger(ledgerPath).operations[r.operationId];
    assert.strictEqual(op.observation.evidence.kind, 'hf-detail');
    assert.strictEqual(op.observation.evidence.repoId, 'MockLab/Qwen4-Visual-GGUF');
  });

  await test('C4 hf-search recommend：intent/limit 透传、证据为 hf-list', async () => {
    const { deps, calls } = makeDeps();
    const ledgerPath = freshLedger(tmpRoot, 'c4');
    const svc = createOrchestratorService({ ledgerPath, deps });
    const r = await svc.runReadTool({ tool: 'hf-search', args: { action: 'recommend', intent: '推荐 16G 显卡模型', limit: 6 } });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.status, 'verified');
    assert.deepStrictEqual(calls.recommend, [{ intent: '推荐 16G 显卡模型', limit: 6 }]);
    assert.strictEqual(r.result.items.length, 1);
    const op = readLedger(ledgerPath).operations[r.operationId];
    assert.strictEqual(op.observation.evidence.kind, 'hf-list');
    assert.strictEqual(op.observation.evidence.count, 1);
  });

  await test('C5 hf-search search：query/sort/limit 透传（默认 sort=downloads、limit=12）', async () => {
    const { deps, calls } = makeDeps();
    const ledgerPath = freshLedger(tmpRoot, 'c5');
    const svc = createOrchestratorService({ ledgerPath, deps });
    const r1 = await svc.runReadTool({ tool: 'hf-search', args: { action: 'search', query: 'Qwen4 GGUF' } });
    assert.strictEqual(r1.ok, true);
    assert.deepStrictEqual(calls.search[0], { query: 'Qwen4 GGUF', sort: 'downloads', limit: 12 });
    const r2 = await svc.runReadTool({ tool: 'hf-search', args: { action: 'search', query: 'qwen', sort: 'lastModified', limit: 12 } });
    assert.strictEqual(r2.ok, true);
    assert.deepStrictEqual(calls.search[1], { query: 'qwen', sort: 'lastModified', limit: 12 });
    assert.notStrictEqual(r1.operationId, r2.operationId, '每次只读调用应是独立 operation');
  });

  await test('C6 prompt-studio：离线返回 domain/questions(3)/selections/domainLabel，证据为 prompt-studio', async () => {
    const { deps } = makeDeps();
    const ledgerPath = freshLedger(tmpRoot, 'c6');
    const svc = createOrchestratorService({ ledgerPath, deps });
    const r = await svc.runReadTool({ tool: 'prompt-studio', args: { userText: '我想生成一个雨夜霓虹下的古风侠客画面' } });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.status, 'verified');
    assert.strictEqual(typeof r.result.domain, 'string');
    assert(r.result.domain.length > 0);
    assert.strictEqual(r.result.questions.length, 3);
    assert(r.result.selections && typeof r.result.selections === 'object');
    assert.strictEqual(typeof r.result.domainLabel, 'string');
    const op = readLedger(ledgerPath).operations[r.operationId];
    assert.strictEqual(op.status, 'verified');
    assert.strictEqual(op.observation.evidence.kind, 'prompt-studio');
    assert.strictEqual(op.observation.evidence.questionCount, 3);
  });

  await test('C7 连续调用生成独立操作并全部追加落账（无覆盖、无重复 operationId）', async () => {
    const { deps } = makeDeps();
    const ledgerPath = freshLedger(tmpRoot, 'c7');
    const svc = createOrchestratorService({ ledgerPath, deps });
    const ids = new Set();
    for (let i = 0; i < 3; i += 1) {
      const r = await svc.runReadTool({ tool: 'model-doctor', args: { action: 'scan' } });
      assert.strictEqual(r.ok, true);
      ids.add(r.operationId);
    }
    assert.strictEqual(ids.size, 3);
    const ledger = readLedger(ledgerPath);
    assert.strictEqual(Object.keys(ledger.operations).length, 3);
    assert.strictEqual(ledger.version, 1);
  });

  // =====================================================================
  suite('D 失败路径与终态（只读无副作用，不进入 ambiguous）');
  // =====================================================================

  await test('D1 invoke 抛异常 → failed 终态（不是 ambiguous），错误信息透传给调用方', async () => {
    const { deps } = makeDeps({
      scanAllModelsHealth: async () => {
        throw new Error('磁盘不可读 EIO');
      }
    });
    const ledgerPath = freshLedger(tmpRoot, 'd1');
    const svc = createOrchestratorService({ ledgerPath, deps });
    const r = await svc.runReadTool({ tool: 'model-doctor', args: { action: 'scan' } });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.status, 'failed');
    assert.strictEqual(r.code, 'MODEL_SCAN_FAILED');
    assert(r.error.message.includes('磁盘不可读 EIO'));
    const op = readLedger(ledgerPath).operations[r.operationId];
    assert.strictEqual(op.status, 'failed');
    assert.strictEqual(op.attempts.length, 1);
    assert.strictEqual(op.attempts[0].status, 'failed');
    assert.strictEqual(op.attempts[0].error.code, 'MODEL_SCAN_FAILED');
    assert.strictEqual(op.attempts[0].error.sent, false);
    assert.strictEqual(op.lastError.code, 'MODEL_SCAN_FAILED');
  });

  await test('D2 服务返回 {ok:false,message} → failed 终态并保留业务错误文案', async () => {
    const { deps } = makeDeps({ scanAllModelsHealth: async () => ({ ok: false, message: '模型目录不存在' }) });
    const ledgerPath = freshLedger(tmpRoot, 'd2');
    const svc = createOrchestratorService({ ledgerPath, deps });
    const r = await svc.runReadTool({ tool: 'model-doctor', args: { action: 'scan' } });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.status, 'failed');
    assert.strictEqual(r.error.message, '模型目录不存在');
    assert.strictEqual(readLedger(ledgerPath).operations[r.operationId].status, 'failed');
  });

  await test('D3 hf detail 抛错 → failed，错误码为 HF_DETAIL_FAILED（或原错误 code）', async () => {
    const { deps } = makeDeps({
      getHfService: () => ({
        searchModels: async () => ({ items: [] }),
        getRepoDetail: async () => {
          throw new Error('HTTP 404: Repo not found');
        },
        recommendModels: async () => ({ items: [] })
      })
    });
    const ledgerPath = freshLedger(tmpRoot, 'd3');
    const svc = createOrchestratorService({ ledgerPath, deps });
    const r = await svc.runReadTool({ tool: 'hf-search', args: { action: 'detail', repoId: 'MockLab/Missing-GGUF' } });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.status, 'failed');
    assert.strictEqual(r.code, 'HF_DETAIL_FAILED');
    assert(r.error.message.includes('HTTP 404'));
    const op = readLedger(ledgerPath).operations[r.operationId];
    assert.strictEqual(op.status, 'failed');
  });

  await test('D4 verify 结构不符 → handoff 终态，错误码 VERIFY_FAILED，不误判 verified', async () => {
    const { deps } = makeDeps({ diagnoseModelReport: async () => ({ something: 'unexpected' }) });
    const ledgerPath = freshLedger(tmpRoot, 'd4');
    const svc = createOrchestratorService({ ledgerPath, deps });
    const r = await svc.runReadTool({ tool: 'model-doctor', args: { action: 'diagnose', modelId: 'VisModel' } });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.status, 'handoff');
    assert.strictEqual(r.code, 'VERIFY_FAILED');
    const op = readLedger(ledgerPath).operations[r.operationId];
    assert.strictEqual(op.status, 'handoff');
    assert.strictEqual(op.attempts[0].status, 'observed');
  });

  await test('D5 失败后同一服务继续可用：下一次正常调用仍 verified，旧失败记录不被改写', async () => {
    let failNext = true;
    const { deps } = makeDeps();
    const baseScan = deps.scanAllModelsHealth;
    deps.scanAllModelsHealth = async () => {
      if (failNext) {
        failNext = false;
        throw new Error('模拟一次失败');
      }
      return baseScan();
    };
    const ledgerPath = freshLedger(tmpRoot, 'd5');
    const svc = createOrchestratorService({ ledgerPath, deps });
    const r1 = await svc.runReadTool({ tool: 'model-doctor', args: { action: 'scan' } });
    const r2 = await svc.runReadTool({ tool: 'model-doctor', args: { action: 'scan' } });
    assert.strictEqual(r1.ok, false);
    assert.strictEqual(r1.status, 'failed');
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(r2.status, 'verified');
    const ledger = readLedger(ledgerPath);
    assert.strictEqual(ledger.operations[r1.operationId].status, 'failed');
    assert.strictEqual(ledger.operations[r2.operationId].status, 'verified');
  });

  // =====================================================================
  suite('E 账本重开、启动恢复、崩溃不重发、损坏账本 fail-closed');
  // =====================================================================

  await test('E1 账本重开可读：新实例读到旧记录与结果，构造时不触发任何服务调用', async () => {
    const { deps, calls } = makeDeps();
    const ledgerPath = freshLedger(tmpRoot, 'e1');
    const svc1 = createOrchestratorService({ ledgerPath, deps });
    const r1 = await svc1.runReadTool({ tool: 'model-doctor', args: { action: 'scan' } });
    const r2 = await svc1.runReadTool({ tool: 'hf-search', args: { action: 'detail', repoId: 'MockLab/Qwen4-Visual-GGUF' } });
    const callsAfterFirst = JSON.stringify(calls);

    const svc2 = createOrchestratorService({ ledgerPath, deps });
    const st2 = svc2.getStatus();
    assert.strictEqual(st2.operations.total, 2);
    assert.strictEqual(st2.operations.byStatus.verified, 2);
    assert.strictEqual(svc2.getOperation(r1.operationId).status, 'verified');
    assert.strictEqual(svc2.getOperation(r1.operationId).result.total, 2);
    assert.strictEqual(svc2.getOperation(r2.operationId).result.repo.id, 'MockLab/Qwen4-Visual-GGUF');
    assert.strictEqual(JSON.stringify(calls), callsAfterFirst, '重开账本不应触发任何工具调用');
  });

  await test('E2 重启 recover() 对已终结账本无副作用动作：actions 为空、不写盘、不调服务', async () => {
    const { deps, calls } = makeDeps();
    const ledgerPath = freshLedger(tmpRoot, 'e2');
    const svc1 = createOrchestratorService({ ledgerPath, deps });
    await svc1.runReadTool({ tool: 'model-doctor', args: { action: 'scan' } });
    await svc1.runReadTool({ tool: 'prompt-studio', args: { userText: '写一段城市夜归人文案' } });
    const beforeBytes = fs.readFileSync(ledgerPath);
    const beforeHash = sha256(beforeBytes);
    const callsBefore = JSON.stringify(calls);

    const svc2 = createOrchestratorService({ ledgerPath, deps });
    const rec = svc2.recover();
    assert.deepStrictEqual(rec.actions, []);
    assert.strictEqual(rec.changed, false);
    assert.strictEqual(sha256(fs.readFileSync(ledgerPath)), beforeHash, 'recover 无变化时不应改写账本文件');
    assert.strictEqual(JSON.stringify(calls), callsBefore, 'recover 不应触发任何服务调用');
    assert.deepStrictEqual(svc2.getStatus().lastRecover.actions, []);
  });

  await test('E3 崩溃在 dispatched 的只读操作：重启 recover 转 ambiguous 且不自动重发（服务调用计数为 0）', async () => {
    const ledgerPath = freshLedger(tmpRoot, 'e3');
    // 用同契约名造一个「发出后永不返回」的挂起操作：execute() 在 await invoke 前已同步落盘 dispatched
    const seed = new Orchestrator({
      ledgerPath,
      tools: [{ name: 'model-doctor', risk: 'read', approval: 'none', maxAttempts: 1, invoke: () => new Promise(() => {}) }]
    });
    const planned = seed.plan({ tool: 'model-doctor', args: { action: 'scan' } });
    const pending = seed.execute(planned.operationId).catch(() => null); // 不 await：模拟进程在等响应时被杀
    void pending;
    assert.strictEqual(readLedger(ledgerPath).operations[planned.operationId].status, 'dispatched', '前置：账本应停在 dispatched');

    const { deps, calls } = makeDeps();
    const svc = createOrchestratorService({ ledgerPath, deps });
    const rec = svc.recover();
    assert.strictEqual(rec.changed, true);
    assert.strictEqual(rec.actions.length, 1);
    assert.strictEqual(rec.actions[0].operationId, planned.operationId);
    assert.strictEqual(rec.actions[0].action, 'reconcile');
    assert.strictEqual(rec.actions[0].from, 'dispatched');
    assert.strictEqual(rec.actions[0].to, 'ambiguous');

    const op = readLedger(ledgerPath).operations[planned.operationId];
    assert.strictEqual(op.status, 'ambiguous');
    assert.strictEqual(op.attempts.length, 1, '不得追加新 attempt');
    assert.strictEqual(op.attempts[0].status, 'ambiguous');
    assert.strictEqual(op.lastError.code, 'CRASH_IN_FLIGHT');
    assert.strictEqual(calls.scan, 0, 'recover 绝不可自动重发（scan 调用次数应为 0）');
    assert.strictEqual(calls.probe, 0);

    // 再次 recover：保持 ambiguous、无变化、不写盘
    const bytesAfterFirst = fs.readFileSync(ledgerPath);
    const rec2 = svc.recover();
    assert.strictEqual(rec2.changed, false);
    assert.strictEqual(rec2.actions[0].action, 'reconcile');
    assert.strictEqual(sha256(fs.readFileSync(ledgerPath)), sha256(bytesAfterFirst));
    assert.strictEqual(calls.scan, 0);

    // 恢复后新的只读调用仍正常，旧 ambiguous 记录保持不动
    const r = await svc.runReadTool({ tool: 'model-doctor', args: { action: 'scan' } });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.status, 'verified');
    assert.strictEqual(calls.scan, 1);
    assert.strictEqual(readLedger(ledgerPath).operations[planned.operationId].status, 'ambiguous');
  });

  await test('E4 账本损坏 → 构造抛 LEDGER_CORRUPT（fail-closed），原文件不被覆盖或清空', async () => {
    const ledgerPath = freshLedger(tmpRoot, 'e4');
    const corrupt = '{"version":1,"operations":{BROKEN';
    fs.writeFileSync(ledgerPath, corrupt, 'utf8');
    const { deps } = makeDeps();
    let threw = null;
    try {
      createOrchestratorService({ ledgerPath, deps });
    } catch (err) {
      threw = err;
    }
    assert(threw, '损坏账本必须抛错');
    assert(threw instanceof OrchestratorError);
    assert.strictEqual(threw.code, 'LEDGER_CORRUPT');
    assert.strictEqual(fs.readFileSync(ledgerPath, 'utf8'), corrupt, '损坏账本必须保持原样，不得被重置');
  });

  await test('E5 账本结构不符合 version=1 约定也按 LEDGER_CORRUPT 处理', async () => {
    const ledgerPath = freshLedger(tmpRoot, 'e5');
    const bad = JSON.stringify({ version: 2, operations: {} });
    fs.writeFileSync(ledgerPath, bad, 'utf8');
    const { deps } = makeDeps();
    let threw = null;
    try {
      createOrchestratorService({ ledgerPath, deps });
    } catch (err) {
      threw = err;
    }
    assert(threw && threw.code === 'LEDGER_CORRUPT');
    assert.strictEqual(fs.readFileSync(ledgerPath, 'utf8'), bad);
  });

  await test('E6 缺失 ledgerPath 直接拒绝（LEDGER_REQUIRED）', async () => {
    let threw = null;
    try {
      createOrchestratorService({ deps: makeDeps().deps });
    } catch (err) {
      threw = err;
    }
    assert(threw && threw.code === 'LEDGER_REQUIRED');
  });

  // =====================================================================
  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.filter((r) => r.status === 'failed').length;
  console.log(`\n结果：通过 ${passed}，失败 ${failed}（共 ${results.length}）`);
  if (OUT_FILE) {
    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ suite: 'orchestrator-service wiring (P0 read tools)', at: new Date().toISOString(), node: process.version, passed, failed, total: results.length, tests: results }, null, 2), 'utf8');
    console.log(`结果已写入 ${OUT_FILE}`);
  }
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* 忽略清理失败 */
  }
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('测试脚本异常：', err);
  process.exit(1);
});