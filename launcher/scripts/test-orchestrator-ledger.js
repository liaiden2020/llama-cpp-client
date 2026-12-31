'use strict';
/**
 * v4.8.0 P6 编排账本治理 · 单元测试（纯 Node，无 Electron 依赖）
 *
 * 覆盖：
 *   A. schemaVersion 2 写入、v1 兼容读/内存升级/自动备份 .v1.bak/下次写入落 v2、空账本、字段白名单与损坏 fail-closed
 *   B. 7 天保留策略（仅 verified/failed/rejected；handoff/ambiguous/awaiting-approval/planned/dispatched/observed 永不清理；
 *      按月分片 YYYY-MM.jsonl、只追加不重写、归档失败与写回失败 fail-safe）
 *   C. 触发时机（启动 recover 之后 + operations 数超过阈值默认 500）与服务层集成
 *
 * 用法：node scripts/test-orchestrator-ledger.js [--out=../qa-results/v4.8.0/arch-p6/ledger-unit.json]
 */
const assert = require('assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  Orchestrator,
  OrchestratorError,
  OP_STATUS,
  LEDGER_SCHEMA_VERSION,
  LEDGER_DATA_VERSION,
  LEDGER_RETENTION_DAYS,
  LEDGER_RETENTION_MS,
  LEDGER_ARCHIVE_THRESHOLD,
  digestOf
} = require('../src/shared/agent-orchestrator.js');
const { createOrchestratorService } = require('../src/main/orchestrator-service.js');

const argOut = process.argv.find((a) => a.startsWith('--out='));
const OUT_FILE = argOut ? path.resolve(argOut.slice('--out='.length)) : '';
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-31T12:00:00.000Z');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-ledger-p6-'));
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

let seq = 0;
function freshLedger(name) {
  seq += 1;
  const dir = path.join(tmpRoot, `${String(seq).padStart(2, '0')}-${name.replace(/[^a-zA-Z0-9_-]/g, '_')}`);
  fs.mkdirSync(dir, { recursive: true });
  return { dir, ledgerPath: path.join(dir, 'orchestrator-ledger.json') };
}

const readTool = {
  name: 'demo-read',
  risk: 'read',
  approval: 'none',
  inputSchema: { type: 'object', properties: { q: { type: 'string' } }, additionalProperties: false },
  invoke: async (args) => ({ ok: true, q: args.q })
};

function makeRecord(id, status, updatedAt, extra = {}) {
  return {
    operationId: id,
    tool: 'demo-read',
    args: { q: id },
    argsDigest: digestOf({ q: id }),
    risk: 'read',
    needsApproval: false,
    status,
    round: 1,
    createdAt: updatedAt,
    updatedAt,
    approvals: [],
    attempts: [],
    result: null,
    observation: null,
    reconciliation: null,
    lastError: null,
    meta: {},
    ...extra
  };
}

function writeLegacyV1(ledgerPath, operations) {
  const raw = JSON.stringify({ version: 1, operations }, null, 2);
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.writeFileSync(ledgerPath, raw, 'utf8');
  return raw;
}

function writeV2(ledgerPath, operations) {
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.writeFileSync(ledgerPath, JSON.stringify({ schemaVersion: 2, version: 1, operations }, null, 2), 'utf8');
}

function readLedger(ledgerPath) {
  return JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
}

function readArchiveLines(archiveDir, month) {
  const file = path.join(archiveDir, `${month}.jsonl`);
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function backupPathOf(ledgerPath) {
  return ledgerPath.replace(/\.json$/i, '') + '.v1.bak';
}

(async () => {
  // =====================================================================
  suite('A. schemaVersion 2 写入、v1 迁移与字段白名单');
  // =====================================================================

  await test('A1 新账本首次写入即 schemaVersion=2、version=1，不产生 v1 备份', async () => {
    const { dir, ledgerPath } = freshLedger('a1');
    const orch = new Orchestrator({ ledgerPath, tools: [readTool], now: () => NOW });
    orch.plan({ tool: 'demo-read', args: { q: 'hello' } });
    const raw = readLedger(ledgerPath);
    assert.strictEqual(raw.schemaVersion, LEDGER_SCHEMA_VERSION);
    assert.strictEqual(raw.schemaVersion, 2);
    assert.strictEqual(raw.version, LEDGER_DATA_VERSION);
    assert.strictEqual(raw.version, 1);
    assert.deepStrictEqual(Object.keys(raw).sort(), ['operations', 'schemaVersion', 'version']);
    assert.strictEqual(fs.existsSync(path.join(dir, 'orchestrator-ledger.v1.bak')), false);
    assert.strictEqual(orch.migratedFromV1, false);
    return 'schemaVersion=2 / version=1';
  });

  await test('A2 v1 账本只读兼容：内存升级、原文件不改、自动备份 .v1.bak、下次写入落 v2', async () => {
    const { ledgerPath } = freshLedger('a2');
    const v1Raw = writeLegacyV1(ledgerPath, { op_v1: makeRecord('op_v1', OP_STATUS.VERIFIED, NOW - 1000, { result: { ok: true } }) });
    const backup = backupPathOf(ledgerPath);
    const orch = new Orchestrator({ ledgerPath, tools: [readTool], now: () => NOW });
    assert.strictEqual(orch.migratedFromV1, true);
    assert.strictEqual(orch.v1BackupPath, backup);
    assert.strictEqual(fs.readFileSync(ledgerPath, 'utf8'), v1Raw, '加载 v1 不应改写原文件');
    assert.strictEqual(fs.readFileSync(backup, 'utf8'), v1Raw, 'v1 备份必须与升级前原文逐字节一致');
    assert.deepStrictEqual(orch.getOperation('op_v1').result, { ok: true });

    orch.plan({ tool: 'demo-read', args: { q: 'new' } });
    const raw = readLedger(ledgerPath);
    assert.strictEqual(raw.schemaVersion, 2);
    assert.strictEqual(raw.version, 1);
    assert(Object.keys(raw.operations).includes('op_v1'), '升级后原有操作必须保留');
    assert.strictEqual(Object.keys(raw.operations).length, 2);
    assert.strictEqual(fs.readFileSync(backup, 'utf8'), v1Raw, '备份保持升级前原文，不被 v2 覆盖');

    const orch2 = new Orchestrator({ ledgerPath, tools: [readTool], now: () => NOW });
    assert.strictEqual(orch2.migratedFromV1, false);
    assert.strictEqual(orch2.getOperation('op_v1').operationId, 'op_v1');
    return 'v1→v2 升级 + 备份 + 再次加载';
  });

  await test('A3 v1 已有备份文件时保留原备份（不覆盖），仍完成内存升级', async () => {
    const { ledgerPath } = freshLedger('a3');
    writeLegacyV1(ledgerPath, { op_a: makeRecord('op_a', OP_STATUS.PLANNED, NOW - 500) });
    const backup = backupPathOf(ledgerPath);
    fs.writeFileSync(backup, 'SENTINEL-OLD-BACKUP', 'utf8');
    const orch = new Orchestrator({ ledgerPath, tools: [readTool], now: () => NOW });
    assert.strictEqual(orch.migratedFromV1, true);
    assert.strictEqual(fs.readFileSync(backup, 'utf8'), 'SENTINEL-OLD-BACKUP');
    assert.strictEqual(orch.getOperation('op_a').status, OP_STATUS.PLANNED);
    return '既有备份不覆盖';
  });

  await test('A4 v1 升级前备份失败 → LEDGER_MIGRATION_FAILED fail-closed，原账本字节不变', async () => {
    const { ledgerPath } = freshLedger('a4');
    const v1Raw = writeLegacyV1(ledgerPath, { op_a: makeRecord('op_a', OP_STATUS.VERIFIED, NOW - 500) });
    const backup = backupPathOf(ledgerPath);
    fs.mkdirSync(backup, { recursive: true }); // 备份路径被目录占用，写备份必然失败
    let threw = null;
    try {
      new Orchestrator({ ledgerPath, tools: [readTool], now: () => NOW });
    } catch (err) {
      threw = err;
    }
    assert(threw instanceof OrchestratorError);
    assert.strictEqual(threw.code, 'LEDGER_MIGRATION_FAILED');
    assert.strictEqual(fs.readFileSync(ledgerPath, 'utf8'), v1Raw, '迁移失败不得改动原账本');
    return '备份失败 fail-closed';
  });

  await test('A5 空白账本文件按空账本加载（schemaVersion=2），不产生 v1 备份', async () => {
    const { dir, ledgerPath } = freshLedger('a5');
    fs.writeFileSync(ledgerPath, '   \n', 'utf8');
    const orch = new Orchestrator({ ledgerPath, tools: [readTool], now: () => NOW });
    assert.strictEqual(orch.migratedFromV1, false);
    assert.strictEqual(fs.existsSync(path.join(dir, 'orchestrator-ledger.v1.bak')), false);
    orch.plan({ tool: 'demo-read', args: { q: 'x' } });
    assert.strictEqual(readLedger(ledgerPath).schemaVersion, 2);
    return '空白文件 → 空 v2';
  });

  await test('A6 v2 未知顶层字段 / 操作未知字段 / 未知版本均 LEDGER_CORRUPT 且原文件不变', async () => {
    const cases = [
      { name: 'top-extra', state: { schemaVersion: 2, version: 1, operations: {}, extra: 1 } },
      { name: 'op-extra', state: { schemaVersion: 2, version: 1, operations: { op_x: { ...makeRecord('op_x', OP_STATUS.PLANNED, NOW - 1), extraField: 'x' } } } },
      { name: 'schema-3', state: { schemaVersion: 3, version: 1, operations: {} } },
      { name: 'version-2', state: { schemaVersion: 2, version: 2, operations: {} } },
      { name: 'legacy-version-2', state: { version: 2, operations: {} } },
      { name: 'bad-status', state: { schemaVersion: 2, version: 1, operations: { op_x: makeRecord('op_x', 'mystery-state', NOW - 1) } } },
      { name: 'bad-opid', state: { schemaVersion: 2, version: 1, operations: { op_x: makeRecord('op_y', OP_STATUS.PLANNED, NOW - 1) } } }
    ];
    for (const c of cases) {
      const { ledgerPath } = freshLedger('a6-' + c.name);
      const raw = JSON.stringify(c.state, null, 2);
      fs.writeFileSync(ledgerPath, raw, 'utf8');
      let threw = null;
      try {
        new Orchestrator({ ledgerPath, tools: [readTool], now: () => NOW });
      } catch (err) {
        threw = err;
      }
      assert(threw instanceof OrchestratorError, `${c.name} 应抛 OrchestratorError`);
      assert.strictEqual(threw.code, 'LEDGER_CORRUPT', `${c.name} 应为 LEDGER_CORRUPT，实际 ${threw.code}`);
      assert.strictEqual(fs.readFileSync(ledgerPath, 'utf8'), raw, `${c.name} 原文件不得被覆盖或清空`);
      assert.strictEqual(fs.existsSync(backupPathOf(ledgerPath)), false, `${c.name} 不应生成 v1 备份`);
    }
    return `${cases.length} 个非法结构用例`;
  });

  await test('A7 损坏 JSON 仍按 LEDGER_CORRUPT fail-closed，原字节不变', async () => {
    const { ledgerPath } = freshLedger('a7');
    const corrupt = '{"schemaVersion":2,"version":1,"operations":{BROKEN';
    fs.writeFileSync(ledgerPath, corrupt, 'utf8');
    let threw = null;
    try {
      new Orchestrator({ ledgerPath, tools: [readTool], now: () => NOW });
    } catch (err) {
      threw = err;
    }
    assert(threw instanceof OrchestratorError);
    assert.strictEqual(threw.code, 'LEDGER_CORRUPT');
    assert.strictEqual(fs.readFileSync(ledgerPath, 'utf8'), corrupt);
    return 'JSON 损坏 fail-closed';
  });

  // =====================================================================
  suite('B. 7 天保留策略与归档 fail-safe');
  // =====================================================================

  await test('B1 保留期常量与边界：超过 7 天（严格 >）才归档，恰好 7 天与 6 天保留', async () => {
    assert.strictEqual(LEDGER_RETENTION_DAYS, 7);
    assert.strictEqual(LEDGER_RETENTION_MS, 7 * DAY);
    assert.strictEqual(LEDGER_ARCHIVE_THRESHOLD, 500);
    const { dir, ledgerPath } = freshLedger('b1');
    writeV2(ledgerPath, {
      old: makeRecord('old', OP_STATUS.VERIFIED, NOW - 7 * DAY - 1),
      exact: makeRecord('exact', OP_STATUS.VERIFIED, NOW - 7 * DAY),
      recent: makeRecord('recent', OP_STATUS.VERIFIED, NOW - 6 * DAY)
    });
    const orch = new Orchestrator({ ledgerPath, tools: [readTool], now: () => NOW });
    const res = orch.applyRetention();
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.archived, 1);
    assert.strictEqual(res.trigger, 'manual');
    assert.strictEqual(orch.getOperation('old'), null);
    assert(orch.getOperation('exact'));
    assert(orch.getOperation('recent'));
    const raw = readLedger(ledgerPath);
    assert.deepStrictEqual(Object.keys(raw.operations).sort(), ['exact', 'recent']);
    assert.strictEqual(raw.schemaVersion, 2);
    const lines = readArchiveLines(path.join(dir, 'ledger-archive'), '2026-12');
    assert.strictEqual(lines.length, 1);
    assert.strictEqual(lines[0].operationId, 'old');
    return '7d-1ms 归档；7d 整保留';
  });

  await test('B2 仅 verified/failed/rejected 可归档；handoff 与全部非终态 30 天也不清理', async () => {
    const { dir, ledgerPath } = freshLedger('b2');
    const oldTs = NOW - 30 * DAY;
    const ops = {
      v: makeRecord('v', OP_STATUS.VERIFIED, oldTs),
      f: makeRecord('f', OP_STATUS.FAILED, oldTs),
      r: makeRecord('r', OP_STATUS.REJECTED, oldTs),
      h: makeRecord('h', OP_STATUS.HANDOFF, oldTs),
      a: makeRecord('a', OP_STATUS.AWAITING_APPROVAL, oldTs),
      p: makeRecord('p', OP_STATUS.PLANNED, oldTs),
      d: makeRecord('d', OP_STATUS.DISPATCHED, oldTs),
      o: makeRecord('o', OP_STATUS.OBSERVED, oldTs),
      u: makeRecord('u', OP_STATUS.AMBIGUOUS, oldTs)
    };
    writeV2(ledgerPath, ops);
    const orch = new Orchestrator({ ledgerPath, tools: [readTool], now: () => NOW });
    const res = orch.applyRetention();
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.archived, 3);
    const remain = Object.keys(readLedger(ledgerPath).operations).sort();
    assert.deepStrictEqual(remain, ['a', 'd', 'h', 'o', 'p', 'u']);
    const lines = readArchiveLines(path.join(dir, 'ledger-archive'), '2026-12');
    assert.deepStrictEqual(lines.map((l) => l.operationId).sort(), ['f', 'r', 'v']);
    return '归档 3；保留 handoff + 5 个非终态';
  });

  await test('B3 归档按月分片 YYYY-MM.jsonl、只追加不重写、行结构完整', async () => {
    const { dir, ledgerPath } = freshLedger('b3');
    const tOct = Date.parse('2026-10-15T03:00:00.000Z');
    const tNov = Date.parse('2026-11-02T03:00:00.000Z');
    writeV2(ledgerPath, {
      oct: makeRecord('oct', OP_STATUS.VERIFIED, tOct, { result: { value: 10 }, args: { q: 'oct' } }),
      nov: makeRecord('nov', OP_STATUS.FAILED, tNov),
      dec: makeRecord('dec', OP_STATUS.REJECTED, NOW - 8 * DAY)
    });
    const orch = new Orchestrator({ ledgerPath, tools: [readTool], now: () => NOW });
    const r1 = orch.applyRetention();
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.archived, 3);
    assert.deepStrictEqual(r1.months, ['2026-10', '2026-11', '2026-12']);
    const archiveDir = path.join(dir, 'ledger-archive');
    assert.strictEqual(readArchiveLines(archiveDir, '2026-10').length, 1);
    assert.strictEqual(readArchiveLines(archiveDir, '2026-11').length, 1);
    assert.strictEqual(readArchiveLines(archiveDir, '2026-12').length, 1);
    const line = readArchiveLines(archiveDir, '2026-10')[0];
    assert.strictEqual(line.archiveVersion, 1);
    assert.strictEqual(line.archivedAt, NOW);
    assert.strictEqual(line.trigger, 'manual');
    assert.strictEqual(line.operationId, 'oct');
    assert.strictEqual(line.status, 'verified');
    assert.strictEqual(line.updatedAt, tOct);
    assert.deepStrictEqual(line.operation.args, { q: 'oct' });
    assert.deepStrictEqual(line.operation.result, { value: 10 });

    const beforeNovRaw = fs.readFileSync(path.join(archiveDir, '2026-11.jsonl'), 'utf8');
    // 再追加一条 2026-11 的过期待归档操作；主账本当前为空，直接走 seed 后重新加载再归档
    const state = readLedger(ledgerPath);
    state.operations.nov2 = makeRecord('nov2', OP_STATUS.VERIFIED, Date.parse('2026-11-20T00:00:00.000Z'));
    fs.writeFileSync(ledgerPath, JSON.stringify(state, null, 2), 'utf8');
    const orch2 = new Orchestrator({ ledgerPath, tools: [readTool], now: () => NOW });
    const r2 = orch2.applyRetention();
    assert.strictEqual(r2.archived, 1);
    const afterNovRaw = fs.readFileSync(path.join(archiveDir, '2026-11.jsonl'), 'utf8');
    assert(afterNovRaw.startsWith(beforeNovRaw), '归档文件只允许追加，既有内容逐字节不变');
    const lines = readArchiveLines(archiveDir, '2026-11');
    assert.strictEqual(lines.length, 2);
    assert.strictEqual(lines[0].operationId, 'nov');
    assert.strictEqual(lines[1].operationId, 'nov2');
    return '按 updatedAt 月份分片 + 追加不重写';
  });

  await test('B4 无符合条件记录时不写盘、不创建归档目录', async () => {
    const { dir, ledgerPath } = freshLedger('b4');
    writeV2(ledgerPath, {
      recent: makeRecord('recent', OP_STATUS.VERIFIED, NOW - DAY),
      handoff: makeRecord('handoff', OP_STATUS.HANDOFF, NOW - 30 * DAY),
      ambiguous: makeRecord('ambiguous', OP_STATUS.AMBIGUOUS, NOW - 30 * DAY)
    });
    const beforeHash = sha256(ledgerPath);
    const orch = new Orchestrator({ ledgerPath, tools: [readTool], now: () => NOW });
    const res = orch.applyRetention();
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.archived, 0);
    assert.strictEqual(sha256(ledgerPath), beforeHash);
    assert.strictEqual(fs.existsSync(path.join(dir, 'ledger-archive')), false);
    return '无操作 → 零写入';
  });

  await test('B5 归档写入失败 fail-safe：返回 ok:false、主账本与记录保留、下次重试成功', async () => {
    const { dir, ledgerPath } = freshLedger('b5');
    writeV2(ledgerPath, { old: makeRecord('old', OP_STATUS.VERIFIED, NOW - 8 * DAY) });
    const beforeHash = sha256(ledgerPath);
    const archiveDir = path.join(dir, 'ledger-archive');
    fs.writeFileSync(archiveDir, 'blocking-file', 'utf8'); // 归档目录被普通文件占用，mkdir 必然失败
    const events = [];
    const orch = new Orchestrator({ ledgerPath, tools: [readTool], now: () => NOW, eventSink: (e) => events.push(e) });
    const res = orch.applyRetention();
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.archived, 0);
    assert.strictEqual(res.error.code, 'ARCHIVE_FAILED');
    assert(orch.getOperation('old'), '归档失败不得删除主账本记录');
    assert.strictEqual(sha256(ledgerPath), beforeHash, '归档失败不得改写主账本');
    assert(events.some((e) => e.type === 'ledger.archive_failed' && e.code === 'ARCHIVE_FAILED'));

    fs.unlinkSync(archiveDir);
    const res2 = orch.applyRetention();
    assert.strictEqual(res2.ok, true);
    assert.strictEqual(res2.archived, 1);
    assert.strictEqual(orch.getOperation('old'), null);
    assert.strictEqual(readArchiveLines(archiveDir, '2026-12').length, 1);
    return 'ARCHIVE_FAILED 保留记录；重试成功';
  });

  await test('B6 归档后主账本写回失败 fail-safe：内存回滚记录、原账本不变、返回 LEDGER_PERSIST_FAILED', async () => {
    const { dir, ledgerPath } = freshLedger('b6');
    writeV2(ledgerPath, { old: makeRecord('old', OP_STATUS.VERIFIED, NOW - 8 * DAY), keep: makeRecord('keep', OP_STATUS.VERIFIED, NOW - DAY) });
    const beforeHash = sha256(ledgerPath);
    const events = [];
    const orch = new Orchestrator({ ledgerPath, tools: [readTool], now: () => NOW, eventSink: (e) => events.push(e) });
    const origPersist = orch._persist.bind(orch);
    orch._persist = () => { throw new Error('磁盘写入失败 EIO'); };
    const res = orch.applyRetention();
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.error.code, 'LEDGER_PERSIST_FAILED');
    assert(orch.getOperation('old'), '写回失败必须回滚内存状态，记录仍可查询');
    assert(orch.getOperation('keep'));
    assert.strictEqual(sha256(ledgerPath), beforeHash, '原账本文件保持不变');
    assert(events.some((e) => e.type === 'ledger.archive_failed' && e.code === 'LEDGER_PERSIST_FAILED'));
    // 归档文件已追加（只追加不重写）；恢复写盘后重试会再次追加一行，但主账本正确收敛
    orch._persist = origPersist;
    const res2 = orch.applyRetention();
    assert.strictEqual(res2.ok, true);
    assert.strictEqual(res2.archived, 1);
    assert.strictEqual(orch.getOperation('old'), null);
    assert.deepStrictEqual(Object.keys(readLedger(ledgerPath).operations), ['keep']);
    assert(readArchiveLines(path.join(dir, 'ledger-archive'), '2026-12').length >= 1);
    return '写回失败回滚内存 + 重试收敛';
  });

  // =====================================================================
  suite('C. 触发时机（recover 之后 / 超过阈值）与服务集成');
  // =====================================================================

  await test('C1 启动 recover() 之后自动归档过期待终态，同时完成 dispatched→ambiguous 恢复', async () => {
    const { dir, ledgerPath } = freshLedger('c1');
    writeV2(ledgerPath, {
      old: makeRecord('old', OP_STATUS.VERIFIED, NOW - 8 * DAY),
      inflight: makeRecord('inflight', OP_STATUS.DISPATCHED, NOW - 1000, {
        attempts: [{ attemptId: 'att_1', n: 1, status: 'dispatched', idempotencyKey: 'inflight', startedAt: NOW - 1000 }]
      }),
      wait: makeRecord('wait', OP_STATUS.AMBIGUOUS, NOW - 30 * DAY)
    });
    const orch = new Orchestrator({ ledgerPath, tools: [readTool], now: () => NOW });
    const rec = orch.recover();
    assert.strictEqual(rec.changed, true);
    assert(rec.actions.some((a) => a.operationId === 'inflight' && a.action === 'reconcile' && a.from === 'dispatched' && a.to === 'ambiguous'));
    assert.strictEqual(rec.retention.ok, true);
    assert.strictEqual(rec.retention.trigger, 'recover');
    assert.strictEqual(rec.retention.archived, 1);
    assert.strictEqual(orch.getOperation('old'), null);
    assert.strictEqual(orch.getOperation('inflight').status, OP_STATUS.AMBIGUOUS);
    assert(orch.getOperation('wait'), 'ambiguous 永不自动清理');
    const raw = readLedger(ledgerPath);
    assert.strictEqual(raw.schemaVersion, 2);
    assert.deepStrictEqual(Object.keys(raw.operations).sort(), ['inflight', 'wait']);
    assert.strictEqual(readArchiveLines(path.join(dir, 'ledger-archive'), '2026-12').length, 1);
    return 'recover 恢复 + 归档 1 条';
  });

  await test('C2 recover() 无待恢复且无过期记录时不改写账本、不创建归档目录', async () => {
    const { dir, ledgerPath } = freshLedger('c2');
    writeV2(ledgerPath, {
      fresh: makeRecord('fresh', OP_STATUS.VERIFIED, NOW - DAY),
      handoff: makeRecord('handoff', OP_STATUS.HANDOFF, NOW - 30 * DAY)
    });
    const beforeHash = sha256(ledgerPath);
    const orch = new Orchestrator({ ledgerPath, tools: [readTool], now: () => NOW });
    const rec = orch.recover();
    assert.deepStrictEqual(rec.actions, []);
    assert.strictEqual(rec.changed, false);
    assert.strictEqual(rec.retention.ok, true);
    assert.strictEqual(rec.retention.archived, 0);
    assert.strictEqual(sha256(ledgerPath), beforeHash);
    assert.strictEqual(fs.existsSync(path.join(dir, 'ledger-archive')), false);
    return '无变化 → 零写入';
  });

  await test('C3 operations 数超过阈值时在持久化后自动归档（自定义阈值 2）', async () => {
    const { dir, ledgerPath } = freshLedger('c3');
    writeV2(ledgerPath, { old: makeRecord('old', OP_STATUS.VERIFIED, NOW - 8 * DAY) });
    const events = [];
    const orch = new Orchestrator({ ledgerPath, tools: [readTool], now: () => NOW, archiveThreshold: 2, eventSink: (e) => events.push(e) });
    orch.plan({ tool: 'demo-read', args: { q: 'n1' } }); // 2 条：未超过 2
    assert(orch.getOperation('old'), '达到阈值但未超过时不归档');
    orch.plan({ tool: 'demo-read', args: { q: 'n2' } }); // 3 条：超过阈值 → 归档 old
    assert.strictEqual(orch.getOperation('old'), null);
    const raw = readLedger(ledgerPath);
    assert.strictEqual(Object.keys(raw.operations).length, 2);
    assert.strictEqual(raw.schemaVersion, 2);
    const lines = readArchiveLines(path.join(dir, 'ledger-archive'), '2026-12');
    assert.strictEqual(lines.length, 1);
    assert.strictEqual(lines[0].operationId, 'old');
    assert.strictEqual(lines[0].trigger, 'threshold');
    assert(events.some((e) => e.type === 'ledger.archived' && e.trigger === 'threshold' && e.archived === 1));
    return '阈值 2 → 第 3 条写入时归档';
  });

  await test('C4 阈值触发归档失败 fail-safe：plan 不抛错、新操作正常落账、记录仍保留', async () => {
    const { dir, ledgerPath } = freshLedger('c4');
    writeV2(ledgerPath, { old: makeRecord('old', OP_STATUS.VERIFIED, NOW - 8 * DAY) });
    const archiveDir = path.join(dir, 'ledger-archive');
    fs.writeFileSync(archiveDir, 'blocking-file', 'utf8');
    const events = [];
    const orch = new Orchestrator({ ledgerPath, tools: [readTool], now: () => NOW, archiveThreshold: 1, eventSink: (e) => events.push(e) });
    const p1 = orch.plan({ tool: 'demo-read', args: { q: 'n1' } }); // 2 条 > 1 → 触发归档但失败
    assert(p1 && p1.operationId);
    assert(orch.getOperation('old'), '归档失败保留 old');
    assert(orch.getOperation(p1.operationId));
    assert.strictEqual(Object.keys(readLedger(ledgerPath).operations).length, 2);
    assert(events.some((e) => e.type === 'ledger.archive_failed' && e.trigger === 'threshold'));
    fs.unlinkSync(archiveDir);
    const p2 = orch.plan({ tool: 'demo-read', args: { q: 'n2' } }); // 3 条 > 1 → 重试成功归档 old
    assert(p2 && p2.operationId);
    assert.strictEqual(orch.getOperation('old'), null);
    assert.strictEqual(Object.keys(readLedger(ledgerPath).operations).length, 2);
    return '阈值归档失败不影响主流程；下次写入收敛';
  });

  await test('C5 服务层 recover 集成：自动归档过期待终态并写入 lastRecover.retention', async () => {
    const { dir, ledgerPath } = freshLedger('c5');
    writeV2(ledgerPath, {
      old: makeRecord('old', OP_STATUS.VERIFIED, NOW - 8 * DAY),
      stay: makeRecord('stay', OP_STATUS.HANDOFF, NOW - 30 * DAY)
    });
    const svc = createOrchestratorService({ ledgerPath, deps: {}, now: () => NOW });
    const rec = svc.recover();
    assert.strictEqual(rec.retention.ok, true);
    assert.strictEqual(rec.retention.archived, 1);
    assert.strictEqual(rec.retention.trigger, 'recover');
    const st = svc.getStatus();
    assert.strictEqual(st.lastRecover.retention.archived, 1);
    assert.strictEqual(st.operations.total, 1);
    assert.strictEqual(st.operations.byStatus[OP_STATUS.HANDOFF], 1);
    assert.strictEqual(readArchiveLines(path.join(dir, 'ledger-archive'), '2026-12').length, 1);
    svc.dispose();
    return 'service.recover().retention.archived=1';
  });

  await test('C6 v1 旧账本启动 recover：过期终态归档时写入 v2，未过期/非终态保留且备份仍在', async () => {
    const { ledgerPath } = freshLedger('c6');
    const v1Raw = writeLegacyV1(ledgerPath, {
      old: makeRecord('old', OP_STATUS.VERIFIED, NOW - 9 * DAY),
      recent: makeRecord('recent', OP_STATUS.VERIFIED, NOW - 2 * DAY),
      amb: makeRecord('amb', OP_STATUS.AMBIGUOUS, NOW - 40 * DAY)
    });
    const backup = backupPathOf(ledgerPath);
    const orch = new Orchestrator({ ledgerPath, tools: [readTool], now: () => NOW });
    assert.strictEqual(orch.migratedFromV1, true);
    const rec = orch.recover();
    assert.strictEqual(rec.retention.archived, 1);
    const raw = readLedger(ledgerPath);
    assert.strictEqual(raw.schemaVersion, 2);
    assert.deepStrictEqual(Object.keys(raw.operations).sort(), ['amb', 'recent']);
    assert.strictEqual(fs.readFileSync(backup, 'utf8'), v1Raw);
    return 'v1 recover 归档并落 v2，备份保留 v1 原文';
  });

  // =====================================================================
  // 汇总
  // =====================================================================
  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.length - passed;
  console.log(`\n[orchestrator-ledger P6] passed=${passed} failed=${failed} total=${results.length}`);
  if (OUT_FILE) {
    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ suite: 'orchestrator-ledger-p6', generatedAt: new Date().toISOString(), node: process.version, tmpRoot, total: results.length, passed, failed, results }, null, 2), 'utf8');
  }
  if (failed > 0) process.exit(1);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
