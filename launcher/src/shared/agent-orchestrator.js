'use strict';

/**
 * Llama 启动台 · agent-orchestrator.js
 * 智能体工具编排运行时（纯 Node，无第三方依赖，可在主进程 / Node 单测中直接复用）
 *
 * 解决什么问题：
 *   现有 executeToolTurn 是 if/else 直接调用工具，失败只 catch 成错误卡片：
 *   没有工具契约、没有审批门禁、没有持久状态机、进程重启即丢失现场、超时后不确定是否已提交。
 *   本模块把一次「工具调用」建模为可审计、可审批、可恢复、可对账的业务操作（operation）：
 *
 *   planned → dispatched → observed → verified
 *             │          │            └─(verify 失败) → handoff
 *             ├─(明确未发送且可重试) → planned（新 attempt）
 *             ├─(明确未发送且不可重试) → failed
 *             └─(超时/断线/未知异常) → ambiguous ─(对账)─→ verified / planned / failed / handoff
 *
 * 关键不变量（对应 ai-agent-engineering / recovery-and-identity）：
 *   1. 先落盘 dispatched，再发请求；进程在 dispatched 中崩溃 → recover() 只能转 ambiguous，绝不自动重发。
 *   2. 业务操作身份 operationId 与尝试身份 attemptId 分离；重试复用 operationId 作幂等键、生成新 attemptId，
 *      并且每次重试都完整记录 planned → dispatched → observed，禁止 planned 直接跳 observed。
 *   3. 写操作必须经审批；审批绑定 operationId + 轮次 round + 参数摘要 argsDigest；
 *      审批决定只接受白名单 'approved' / 'rejected'，其他任何值一律未授权、不执行。
 *   4. 拒绝是终态：同一审批再次 decid 或重入不会复活操作，也不会执行工具。
 *   5. 未知异常（非 ToolError，或 ToolError.sent !== false）一律按「可能已提交」进入 ambiguous，不得当失败重发。
 *   6. 对账 reconcile 必须显式返回 'committed' | 'not_committed' | 'unknown'；'unknown' 保持 ambiguous。
 *   7. 只有提交端（工具提供方）真正具备幂等去重时才能宣称幂等；本模块只负责复用幂等键，不伪造幂等保证。
 *
 * 账本（v4.8.0 P6 / schemaVersion 2）：单个 JSON 文件（默认由调用方传入路径），每次状态转换用「临时文件 + rename」原子替换。
 *   - v1 旧账本只读兼容：加载时内存升级为 v2（数据 version 仍为 1），升级前写 `orchestrator-ledger.v1.bak`，下次写入落 v2；
 *     未知 schemaVersion / 字段白名单外字段 / 损坏 JSON 均抛 LEDGER_CORRUPT fail-closed，绝不静默清空。
 *   - 保留策略（2026-12-31 用户确认 T = 7 天）：仅 verified / failed / rejected 终态且 updatedAt 超过 7 天的操作，
 *     追加写入 ledger-archive/YYYY-MM.jsonl 后再从主账本移除；handoff（待人工）与 ambiguous / awaiting-approval /
 *     planned / dispatched / observed 永不自动清理；归档失败不影响主流程（保留原账本，下次再试）。
 *   - 触发时机：启动 recover() 之后 + operations 数超过阈值（默认 500）时；仍为单进程同步原子写。
 *
 * 工具契约字段：name / risk('read'|'write') / approval('none'|'required'|默认由 risk 推导) / inputSchema（JSON Schema 子集）/
 *   validate(args)（可选，跨字段校验，返回错误字符串或数组）/ timeoutMs / maxAttempts / invoke(args, ctx) /
 *   verify(result, ctx)（可选）/ reconcile(args, ctx)（可选）。只读工具可不提供 verify/reconcile（默认以 invoke 结果摘要为证据）。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const OP_STATUS = Object.freeze({
  PLANNED: 'planned',
  AWAITING_APPROVAL: 'awaiting-approval',
  DISPATCHED: 'dispatched',
  OBSERVED: 'observed',
  AMBIGUOUS: 'ambiguous',
  VERIFIED: 'verified',
  FAILED: 'failed',
  REJECTED: 'rejected',
  HANDOFF: 'handoff'
});

const TERMINAL_STATUSES = new Set([OP_STATUS.VERIFIED, OP_STATUS.FAILED, OP_STATUS.REJECTED, OP_STATUS.HANDOFF]);

// v4.8.0 P6 账本治理（架构设计 §3.5 / ADR-005）
const LEDGER_SCHEMA_VERSION = 2;
const LEDGER_DATA_VERSION = 1;
const LEDGER_RETENTION_DAYS = 7;
const LEDGER_RETENTION_MS = LEDGER_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const LEDGER_ARCHIVE_THRESHOLD = 500;
// §9④ / ADR-005：handoff 虽在状态机里是终态，但属于「待人工」证据，永不自动归档
const ARCHIVABLE_STATUSES = new Set([OP_STATUS.VERIFIED, OP_STATUS.FAILED, OP_STATUS.REJECTED]);
const LEDGER_STATE_FIELDS = new Set(['schemaVersion', 'version', 'operations']);
const LEDGER_V1_STATE_FIELDS = new Set(['version', 'operations']);
const OPERATION_RECORD_FIELDS = new Set([
  'operationId', 'tool', 'args', 'argsDigest', 'risk', 'needsApproval', 'status', 'round',
  'createdAt', 'updatedAt', 'approvals', 'attempts', 'result', 'observation', 'reconciliation',
  'lastError', 'meta'
]);

const ATTEMPT_STATUS = Object.freeze({
  DISPATCHED: 'dispatched',
  OBSERVED: 'observed',
  VERIFIED: 'verified',
  FAILED: 'failed',
  AMBIGUOUS: 'ambiguous'
});

// 合法的 operation 级状态转移（任何未列出的转移都会抛 ILLEGAL_TRANSITION）
const ALLOWED_TRANSITIONS = Object.freeze({
  [OP_STATUS.AWAITING_APPROVAL]: [OP_STATUS.PLANNED, OP_STATUS.REJECTED, OP_STATUS.HANDOFF],
  [OP_STATUS.PLANNED]: [OP_STATUS.DISPATCHED, OP_STATUS.HANDOFF, OP_STATUS.REJECTED],
  [OP_STATUS.DISPATCHED]: [OP_STATUS.OBSERVED, OP_STATUS.PLANNED, OP_STATUS.FAILED, OP_STATUS.AMBIGUOUS],
  [OP_STATUS.OBSERVED]: [OP_STATUS.VERIFIED, OP_STATUS.HANDOFF],
  [OP_STATUS.AMBIGUOUS]: [OP_STATUS.VERIFIED, OP_STATUS.PLANNED, OP_STATUS.FAILED, OP_STATUS.HANDOFF],
  [OP_STATUS.VERIFIED]: [],
  [OP_STATUS.FAILED]: [],
  [OP_STATUS.REJECTED]: [],
  [OP_STATUS.HANDOFF]: []
});

const APPROVAL_DECISIONS = Object.freeze(['approved', 'rejected']);

class OrchestratorError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'OrchestratorError';
    this.code = code;
  }
}

/**
 * 工具层显式抛出的可分类错误。
 *   sent: false      = 确定请求尚未发出 / 确定未提交（可安全重试，前提 retryable）
 *   sent: true       = 请求已发出但结果未知（超时、断线等）
 *   sent: undefined  = 未知（默认按可能已提交处理）
 */
class ToolError extends Error {
  constructor({ code = 'tool-error', message, sent, retryable = false, cause } = {}) {
    super(message || code);
    this.name = 'ToolError';
    this.code = code;
    this.sent = sent;
    this.retryable = !!retryable;
    if (cause) this.cause = cause;
  }
}

function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function stableStringify(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function digestOf(value) {
  return crypto.createHash('sha256').update(stableStringify(value)).digest('hex');
}

function clone(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 归档月份按操作 updatedAt 的 UTC 年月取 `YYYY-MM`（跨时区稳定、可单测） */
function archiveMonthKey(ts) {
  const d = new Date(ts);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

/** v4.8.0 P6：v2 字段白名单 + 操作记录结构校验；返回中文错误原因，合法返回 null */
function describeOperationRecordError(id, rec) {
  if (!isPlainObject(rec)) return `操作记录 ${id} 不是对象`;
  for (const k of Object.keys(rec)) {
    if (!OPERATION_RECORD_FIELDS.has(k)) return `操作记录 ${id} 含未知字段 ${k}`;
  }
  if (typeof rec.operationId !== 'string' || rec.operationId !== id) return `操作记录 ${id} 的 operationId 与键不一致`;
  if (typeof rec.tool !== 'string' || !rec.tool) return `操作记录 ${id} 缺少 tool`;
  if (!Object.values(OP_STATUS).includes(rec.status)) return `操作记录 ${id} 的 status 非法：${rec.status}`;
  if (!Number.isFinite(rec.updatedAt)) return `操作记录 ${id} 的 updatedAt 非法`;
  if (rec.approvals !== undefined && !Array.isArray(rec.approvals)) return `操作记录 ${id} 的 approvals 必须是数组`;
  if (rec.attempts !== undefined && !Array.isArray(rec.attempts)) return `操作记录 ${id} 的 attempts 必须是数组`;
  return null;
}

function describeLedgerShapeError(parsed, { legacy = false } = {}) {
  if (!isPlainObject(parsed)) return '账本顶层必须是对象';
  if (legacy) {
    for (const k of Object.keys(parsed)) {
      if (!LEDGER_V1_STATE_FIELDS.has(k)) return `v1 账本含未知顶层字段 ${k}`;
    }
    if (parsed.version !== LEDGER_DATA_VERSION) return '账本结构不符合 version=1 约定';
  } else {
    for (const k of Object.keys(parsed)) {
      if (!LEDGER_STATE_FIELDS.has(k)) return `v2 账本含未知顶层字段 ${k}`;
    }
    if (parsed.schemaVersion !== LEDGER_SCHEMA_VERSION) return '账本 schemaVersion 不是 2';
    if (parsed.version !== LEDGER_DATA_VERSION) return 'v2 账本的数据 version 必须为 1';
  }
  if (!isPlainObject(parsed.operations)) return 'operations 必须是对象';
  for (const [id, rec] of Object.entries(parsed.operations)) {
    const err = describeOperationRecordError(id, rec);
    if (err) return err;
  }
  return null;
}

function serializeError(err) {
  if (!err) return null;
  if (err instanceof ToolError) {
    return { name: err.name, code: err.code, message: err.message, sent: err.sent, retryable: err.retryable };
  }
  return { name: (err && err.name) || 'Error', code: (err && err.code) || 'unclassified', message: (err && err.message) || String(err), sent: undefined, retryable: false };
}

/**
 * JSON Schema 子集校验（type / required / properties / additionalProperties:false / enum / minLength / pattern / minimum / maximum / minItems）。
 * 仅覆盖工具参数需要的范围，不引入 ajv 等第三方依赖。
 */
function validateSchema(schema, value, pathName = 'args', errors = []) {
  if (!schema) return { ok: errors.length === 0, errors };
  const t = schema.type;
  if (t) {
    let okType = true;
    if (t === 'object') okType = value !== null && typeof value === 'object' && !Array.isArray(value);
    else if (t === 'array') okType = Array.isArray(value);
    else if (t === 'integer') okType = Number.isInteger(value);
    else if (t === 'number') okType = typeof value === 'number' && Number.isFinite(value);
    else if (t === 'string') okType = typeof value === 'string';
    else if (t === 'boolean') okType = typeof value === 'boolean';
    if (!okType) {
      errors.push(`${pathName} 应为 ${t}`);
      return { ok: false, errors };
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${pathName} 必须是 ${schema.enum.join(' / ')} 之一`);
  }
  if (t === 'object' || schema.properties) {
    const obj = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    for (const key of schema.required || []) {
      if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined) errors.push(`${pathName}.${key} 必填`);
    }
    const props = schema.properties || {};
    for (const [k, v] of Object.entries(obj)) {
      if (Object.prototype.hasOwnProperty.call(props, k)) validateSchema(props[k], v, `${pathName}.${k}`, errors);
      else if (schema.additionalProperties === false) errors.push(`${pathName}.${k} 不允许的字段`);
    }
  }
  if (t === 'string' || typeof value === 'string') {
    if (typeof schema.minLength === 'number' && String(value).length < schema.minLength) errors.push(`${pathName} 长度不能小于 ${schema.minLength}`);
    if (schema.pattern && !new RegExp(schema.pattern).test(String(value))) errors.push(`${pathName} 不匹配格式 ${schema.pattern}`);
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) errors.push(`${pathName} 不能小于 ${schema.minimum}`);
    if (typeof schema.maximum === 'number' && value > schema.maximum) errors.push(`${pathName} 不能大于 ${schema.maximum}`);
  }
  if (Array.isArray(value) && typeof schema.minItems === 'number' && value.length < schema.minItems) {
    errors.push(`${pathName} 至少需要 ${schema.minItems} 项`);
  }
  return { ok: errors.length === 0, errors };
}

class Orchestrator {
  /**
   * @param {object} opts
   * @param {string} opts.ledgerPath  账本 JSON 文件绝对路径
   * @param {Array}  [opts.tools]     工具契约列表（也可构造后 registerTool）
   * @param {function} [opts.now]     时钟注入（测试用）
   * @param {function} [opts.eventSink] 事件回调（审计日志；只含摘要，不含 args 原文）
   */
  constructor({ ledgerPath, tools = [], now = () => Date.now(), eventSink = null, retentionMs = LEDGER_RETENTION_MS, archiveThreshold = LEDGER_ARCHIVE_THRESHOLD, archiveDir = null } = {}) {
    if (!ledgerPath) throw new OrchestratorError('LEDGER_REQUIRED', '必须提供 ledgerPath');
    this.ledgerPath = ledgerPath;
    this.now = now;
    this.eventSink = eventSink;
    this.retentionMs = Number.isFinite(retentionMs) && retentionMs >= 0 ? retentionMs : LEDGER_RETENTION_MS;
    this.archiveThreshold = Number.isInteger(archiveThreshold) && archiveThreshold > 0 ? archiveThreshold : LEDGER_ARCHIVE_THRESHOLD;
    this.archiveDir = archiveDir || path.join(path.dirname(ledgerPath), 'ledger-archive');
    this.migratedFromV1 = false;
    this.v1BackupPath = null;
    this.tools = new Map();
    for (const def of tools) this.registerTool(def);
    this.state = { schemaVersion: LEDGER_SCHEMA_VERSION, version: LEDGER_DATA_VERSION, operations: {} };
    // 大结果（例如网页正文）只保留在进程内，不整页写入账本 JSON；最多保留最近 30 条
    this.ephemeralResults = new Map();
    this.maxEphemeralResults = 30;
    this._load();
  }

  _rememberEphemeral(operationId, result) {
    this.ephemeralResults.set(operationId, clone(result === undefined ? null : result));
    while (this.ephemeralResults.size > this.maxEphemeralResults) {
      const oldest = this.ephemeralResults.keys().next().value;
      this.ephemeralResults.delete(oldest);
    }
  }

  /** 取操作结果：优先返回进程内的大结果（如网页正文），否则返回账本内的 rec.result */
  resultOf(operationId) {
    if (this.ephemeralResults.has(operationId)) return clone(this.ephemeralResults.get(operationId));
    const rec = this._get(operationId);
    return clone(rec.result);
  }

  // ---------- 持久化 ----------

  _load() {
    if (!fs.existsSync(this.ledgerPath)) return;
    const corrupt = (reason) => new OrchestratorError('LEDGER_CORRUPT', `账本文件不可用（fail-closed，不静默清空）：${this.ledgerPath} — ${reason}`);
    let raw;
    try {
      raw = fs.readFileSync(this.ledgerPath, 'utf8');
    } catch (err) {
      throw corrupt((err && err.message) || String(err));
    }
    if (!raw.trim()) {
      // 与旧版一致：空白账本视作空账本（不产生 v1 备份）
      this.state = { schemaVersion: LEDGER_SCHEMA_VERSION, version: LEDGER_DATA_VERSION, operations: {} };
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw corrupt((err && err.message) || String(err));
    }
    if (!isPlainObject(parsed)) throw corrupt('账本顶层必须是对象');
    if (parsed.schemaVersion === LEDGER_SCHEMA_VERSION) {
      const reason = describeLedgerShapeError(parsed, { legacy: false });
      if (reason) throw corrupt(reason);
      this.state = { schemaVersion: LEDGER_SCHEMA_VERSION, version: LEDGER_DATA_VERSION, operations: parsed.operations };
      return;
    }
    if (parsed.schemaVersion === undefined && parsed.version === LEDGER_DATA_VERSION) {
      const reason = describeLedgerShapeError(parsed, { legacy: true });
      if (reason) throw corrupt(reason);
      // v1 → 内存升级为 v2；升级前自动备份原文件，下次状态转换写入时才落 v2
      this._backupLegacyV1(raw);
      this.state = { schemaVersion: LEDGER_SCHEMA_VERSION, version: LEDGER_DATA_VERSION, operations: parsed.operations };
      this.migratedFromV1 = true;
      return;
    }
    throw corrupt(`未知账本版本（schemaVersion=${parsed.schemaVersion === undefined ? '无' : JSON.stringify(parsed.schemaVersion)}, version=${JSON.stringify(parsed.version)}）`);
  }

  /**
   * v4.8.0 P7：从磁盘重新加载账本（备份恢复后同步内存态，避免旧内存账本覆盖刚恢复的文件）。
   * 加载失败时恢复原内存态并抛出（调用方按 fail-safe 处理）。
   */
  reloadFromDisk() {
    const prevState = this.state;
    const prevMigrated = this.migratedFromV1;
    const prevBackup = this.v1BackupPath;
    this.state = { schemaVersion: LEDGER_SCHEMA_VERSION, version: LEDGER_DATA_VERSION, operations: {} };
    this.migratedFromV1 = false;
    this.v1BackupPath = null;
    this.ephemeralResults.clear();
    try {
      this._load();
    } catch (err) {
      this.state = prevState;
      this.migratedFromV1 = prevMigrated;
      this.v1BackupPath = prevBackup;
      throw err;
    }
    return { ok: true, operations: Object.keys(this.state.operations).length };
  }

  _backupLegacyV1(raw) {
    const base = /\.json$/i.test(this.ledgerPath) ? this.ledgerPath.replace(/\.json$/i, '') : this.ledgerPath;
    const backupPath = `${base}.v1.bak`;
    this.v1BackupPath = backupPath;
    if (fs.existsSync(backupPath)) {
      try {
        if (fs.statSync(backupPath).isFile()) return backupPath;
      } catch {
        /* 继续走写入并抛出可读错误 */
      }
    }
    try {
      fs.mkdirSync(path.dirname(backupPath), { recursive: true });
      fs.writeFileSync(backupPath, raw, 'utf8');
    } catch (err) {
      throw new OrchestratorError('LEDGER_MIGRATION_FAILED', `v1 账本升级前备份失败（fail-closed，原账本未改动）：${backupPath} — ${(err && err.message) || String(err)}`);
    }
    return backupPath;
  }

  _persist({ skipRetention = false } = {}) {
    const dir = path.dirname(this.ledgerPath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.ledgerPath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, this.ledgerPath);
    // 超过阈值自动归档（默认 500）：applyRetention 内部用 skipRetention 写回，不会递归；失败 fail-safe 不影响主流程
    if (!skipRetention && Object.keys(this.state.operations).length > this.archiveThreshold) {
      try {
        this.applyRetention({ trigger: 'threshold' });
      } catch (err) {
        this._emit({ type: 'ledger.archive_failed', trigger: 'threshold', code: 'ARCHIVE_FAILED', message: (err && err.message) || String(err) });
      }
    }
  }

  /**
   * 账本保留策略（v4.8.0 P6）：把超过 retentionMs（默认 7 天）的终态（verified / failed / rejected）操作
   * 追加写入 ledger-archive/YYYY-MM.jsonl 后从主账本移除。handoff 与所有非终态永不自动清理。
   * fail-safe：归档写失败或主账本写回失败时返回 ok:false 且保留原操作，不影响编排主流程。
   */
  applyRetention({ trigger = 'manual' } = {}) {
    const ts = this.now();
    const ops = this.state.operations;
    const eligible = [];
    for (const id of Object.keys(ops)) {
      const rec = ops[id];
      if (!rec || !ARCHIVABLE_STATUSES.has(rec.status)) continue;
      if (!Number.isFinite(rec.updatedAt)) continue;
      if (ts - rec.updatedAt > this.retentionMs) eligible.push(id);
    }
    if (!eligible.length) return { ok: true, archived: 0, remaining: Object.keys(ops).length, trigger };

    const groups = new Map();
    for (const id of eligible) {
      const rec = ops[id];
      const month = archiveMonthKey(rec.updatedAt);
      if (!groups.has(month)) groups.set(month, []);
      groups.get(month).push(JSON.stringify({
        archiveVersion: 1,
        archivedAt: ts,
        trigger,
        operationId: id,
        status: rec.status,
        updatedAt: rec.updatedAt,
        operation: rec
      }));
    }
    const months = Array.from(groups.keys()).sort();
    try {
      fs.mkdirSync(this.archiveDir, { recursive: true });
      for (const month of months) {
        fs.appendFileSync(path.join(this.archiveDir, `${month}.jsonl`), groups.get(month).join('\n') + '\n', 'utf8');
      }
    } catch (err) {
      const message = (err && err.message) || String(err);
      this._emit({ type: 'ledger.archive_failed', trigger, code: 'ARCHIVE_FAILED', message });
      return { ok: false, archived: 0, remaining: Object.keys(ops).length, trigger, error: { code: 'ARCHIVE_FAILED', message } };
    }
    const removed = eligible.map((id) => [id, ops[id]]);
    for (const [id] of removed) delete ops[id];
    try {
      this._persist({ skipRetention: true });
    } catch (err) {
      for (const [id, rec] of removed) ops[id] = rec;
      const message = (err && err.message) || String(err);
      this._emit({ type: 'ledger.archive_failed', trigger, code: 'LEDGER_PERSIST_FAILED', message });
      return { ok: false, archived: 0, remaining: Object.keys(ops).length, trigger, error: { code: 'LEDGER_PERSIST_FAILED', message } };
    }
    const out = { ok: true, archived: removed.length, months, remaining: Object.keys(ops).length, trigger };
    this._emit({ type: 'ledger.archived', trigger, archived: removed.length, months, remaining: out.remaining });
    return out;
  }

  _emit(event) {
    if (typeof this.eventSink !== 'function') return;
    try {
      this.eventSink({ ts: this.now(), ...event });
    } catch {
      /* 事件消费者异常不影响编排主流程 */
    }
  }

  // ---------- 工具注册 ----------

  registerTool(def) {
    if (!def || typeof def !== 'object') throw new OrchestratorError('INVALID_TOOL', '工具契约必须是对象');
    const { name, invoke } = def;
    if (!name || typeof name !== 'string') throw new OrchestratorError('INVALID_TOOL', '工具必须有 name');
    if (typeof invoke !== 'function') throw new OrchestratorError('INVALID_TOOL', `工具 ${name} 缺少 invoke 函数`);
    if (def.risk !== 'read' && def.risk !== 'write') throw new OrchestratorError('INVALID_TOOL', `工具 ${name} 的 risk 必须是 read 或 write`);
    const approval = def.approval === 'none' || def.approval === 'required' ? def.approval : def.risk === 'write' ? 'required' : 'none';
    const maxAttempts = Number.isInteger(def.maxAttempts) && def.maxAttempts > 0 ? def.maxAttempts : 1;
    const timeoutMs = Number.isFinite(def.timeoutMs) && def.timeoutMs > 0 ? def.timeoutMs : 0;
    this.tools.set(name, { ...def, approval, maxAttempts, timeoutMs });
  }

  getToolNames() {
    return Array.from(this.tools.keys());
  }

  // ---------- 计划与审批 ----------

  plan({ tool, args = {}, operationId, meta = {} } = {}) {
    const def = this.tools.get(tool);
    if (!def) throw new OrchestratorError('UNKNOWN_TOOL', `未注册的工具：${tool}`);
    const validation = validateSchema(def.inputSchema, args);
    if (!validation.ok) {
      throw new OrchestratorError('VALIDATION', `工具 ${tool} 参数校验失败：${validation.errors.join('；')}`);
    }
    // 可选：契约可提供 def.validate(args) 做跨字段约束（JSON Schema 子集表达不了的规则），返回错误字符串或数组
    if (typeof def.validate === 'function') {
      let extra;
      try {
        extra = def.validate(args);
      } catch (err) {
        extra = [(err && err.message) || String(err)];
      }
      const errs = Array.isArray(extra) ? extra.filter(Boolean) : typeof extra === 'string' && extra ? [extra] : [];
      if (errs.length) {
        throw new OrchestratorError('VALIDATION', `工具 ${tool} 参数校验失败：${errs.join('；')}`);
      }
    }
    const opId = operationId || newId('op');
    if (this.state.operations[opId]) throw new OrchestratorError('DUPLICATE_OPERATION', `操作 ${opId} 已存在（同一 business operation 不应重复 plan）`);
    const needsApproval = def.approval === 'required' || def.risk === 'write';
    const digest = digestOf(args);
    const ts = this.now();
    const rec = {
      operationId: opId,
      tool,
      args: clone(args),
      argsDigest: digest,
      risk: def.risk,
      needsApproval,
      status: needsApproval ? OP_STATUS.AWAITING_APPROVAL : OP_STATUS.PLANNED,
      round: 1,
      createdAt: ts,
      updatedAt: ts,
      approvals: [],
      attempts: [],
      result: null,
      observation: null,
      reconciliation: null,
      lastError: null,
      meta: clone(meta) || {}
    };
    this.state.operations[opId] = rec;
    this._persist();
    this._emit({ type: 'operation.planned', operationId: opId, tool, risk: def.risk, argsDigest: digest, status: rec.status });
    return clone(rec);
  }

  requestApproval(operationId) {
    const rec = this._get(operationId);
    if (rec.status !== OP_STATUS.AWAITING_APPROVAL) {
      throw new OrchestratorError('ILLEGAL_STATE', `操作 ${operationId} 当前状态为 ${rec.status}，不能申请审批`);
    }
    const ts = this.now();
    const approval = {
      approvalId: newId('apr'),
      operationId,
      round: rec.round,
      argsDigest: rec.argsDigest,
      status: 'pending',
      requestedAt: ts
    };
    rec.approvals.push(approval);
    rec.updatedAt = ts;
    this._persist();
    this._emit({ type: 'approval.requested', operationId, approvalId: approval.approvalId, round: rec.round, argsDigest: rec.argsDigest });
    return clone(approval);
  }

  /**
   * 只接受白名单 decision: 'approved' | 'rejected'。
   * 其他值（pending / 空 / 拼写错误 / 迟到重复回复 / 绑定失效）都不执行工具。
   */
  decideApproval(approvalId, decision) {
    const found = this._findApproval(approvalId);
    if (!found) throw new OrchestratorError('APPROVAL_NOT_FOUND', `找不到审批 ${approvalId}`);
    const { rec, approval } = found;
    if (approval.status !== 'pending') {
      return { ok: false, reason: 'already-settled', approvalStatus: approval.status, operationStatus: rec.status, operationId: rec.operationId };
    }
    // 审批必须仍然绑定当前轮次与当前参数摘要（且账本参数与自身摘要一致），否则视为失效，绝不沿用
    if (approval.round !== rec.round || approval.argsDigest !== rec.argsDigest || digestOf(rec.args) !== rec.argsDigest || rec.status !== OP_STATUS.AWAITING_APPROVAL) {
      approval.status = 'expired';
      approval.decidedAt = this.now();
      rec.updatedAt = this.now();
      this._persist();
      this._emit({ type: 'approval.expired', operationId: rec.operationId, approvalId, reason: 'binding-mismatch' });
      return { ok: false, reason: 'approval-stale-binding', approvalStatus: approval.status, operationStatus: rec.status, operationId: rec.operationId };
    }
    const ts = this.now();
    if (decision === 'approved') {
      approval.status = 'approved';
      approval.decidedAt = ts;
      this._transition(rec, OP_STATUS.PLANNED);
      rec.updatedAt = ts;
      this._persist();
      this._emit({ type: 'approval.decided', operationId: rec.operationId, approvalId, decision: 'approved', round: rec.round, argsDigest: rec.argsDigest });
      return { ok: true, status: 'approved', operationId: rec.operationId, operationStatus: rec.status };
    }
    if (decision === 'rejected') {
      approval.status = 'rejected';
      approval.decidedAt = ts;
      this._transition(rec, OP_STATUS.REJECTED);
      rec.updatedAt = ts;
      this._persist();
      this._emit({ type: 'approval.decided', operationId: rec.operationId, approvalId, decision: 'rejected', round: rec.round, argsDigest: rec.argsDigest });
      return { ok: true, status: 'rejected', operationId: rec.operationId, operationStatus: rec.status };
    }
    // 非法决定：未授权。不改变操作状态（仍等待一个合法审批），并让该审批失效以免被后续复用
    approval.status = 'unauthorized';
    approval.decidedAt = ts;
    approval.invalidValue = String(decision).slice(0, 40);
    rec.updatedAt = ts;
    this._persist();
    this._emit({ type: 'approval.rejected-invalid', operationId: rec.operationId, approvalId });
    return { ok: false, reason: 'invalid-decision', approvalStatus: 'unauthorized', operationStatus: rec.status, operationId: rec.operationId };
  }

  expireApproval(approvalId) {
    const found = this._findApproval(approvalId);
    if (!found) throw new OrchestratorError('APPROVAL_NOT_FOUND', `找不到审批 ${approvalId}`);
    const { rec, approval } = found;
    if (approval.status !== 'pending') {
      return { ok: false, reason: 'already-settled', approvalStatus: approval.status, operationStatus: rec.status };
    }
    approval.status = 'expired';
    approval.decidedAt = this.now();
    rec.updatedAt = this.now();
    this._persist();
    this._emit({ type: 'approval.expired', operationId: rec.operationId, approvalId, reason: 'timeout' });
    return { ok: true, approvalStatus: 'expired', operationStatus: rec.status };
  }

  // ---------- 执行（派发 attempt） ----------

  async execute(operationId) {
    const rec = this._get(operationId);
    if (rec.status === OP_STATUS.AWAITING_APPROVAL) {
      throw new OrchestratorError('NOT_AUTHORIZED', `操作 ${operationId} 仍在等待审批，不能执行`);
    }
    if (rec.status !== OP_STATUS.PLANNED) {
      throw new OrchestratorError('ILLEGAL_STATE', `操作 ${operationId} 当前状态 ${rec.status} 不可执行`);
    }
    // 双保险：写操作必须存在与当前轮次 + 参数摘要匹配的 approved 审批记录，且账本参数未被替换
    if (rec.needsApproval) {
      const ok = rec.approvals.some((a) => a.status === 'approved' && a.round === rec.round && a.argsDigest === rec.argsDigest);
      if (!ok || digestOf(rec.args) !== rec.argsDigest) throw new OrchestratorError('NOT_AUTHORIZED', `操作 ${operationId} 缺少与当前参数匹配的批准记录`);
    }
    const def = this.tools.get(rec.tool);
    if (!def) throw new OrchestratorError('UNKNOWN_TOOL', `工具 ${rec.tool} 未注册`);
    if (rec.attempts.length >= def.maxAttempts) {
      throw new OrchestratorError('ATTEMPTS_EXHAUSTED', `操作 ${operationId} 已达到最大尝试次数 ${def.maxAttempts}`);
    }

    const ts = this.now();
    const attempt = {
      attemptId: newId('att'),
      n: rec.attempts.length + 1,
      status: ATTEMPT_STATUS.DISPATCHED,
      idempotencyKey: rec.operationId, // 恢复/重试复用同一业务操作身份
      startedAt: ts,
      finishedAt: null,
      error: null
    };
    rec.attempts.push(attempt);
    this._transition(rec, OP_STATUS.DISPATCHED);
    rec.updatedAt = ts;
    // 关键顺序：先落盘 dispatched，再发请求。崩溃在这里之后 → recover() 转 ambiguous，不重发。
    this._persist();
    this._emit({ type: 'attempt.dispatched', operationId: rec.operationId, attemptId: attempt.attemptId, attempt: attempt.n, idempotencyKey: attempt.idempotencyKey });

    const controller = new AbortController();
    const ctx = {
      operationId: rec.operationId,
      attemptId: attempt.attemptId,
      attempt: attempt.n,
      idempotencyKey: rec.operationId,
      signal: controller.signal
    };

    let result;
    let failure = null;
    try {
      result = await this._invokeWithTimeout(def, clone(rec.args), ctx, controller);
    } catch (err) {
      failure = err;
    }

    if (!failure) {
      const ephemeral = def.persistResult === false;
      attempt.status = ATTEMPT_STATUS.OBSERVED;
      attempt.finishedAt = this.now();
      if (ephemeral) {
        const summary = typeof def.ledgerSummary === 'function' ? def.ledgerSummary(result) : { ephemeral: true };
        rec.result = clone(summary === undefined ? null : summary);
        this._rememberEphemeral(rec.operationId, result);
      } else {
        rec.result = clone(result === undefined ? null : result);
      }
      rec.observation = { source: 'invoke', at: this.now(), evidence: { digest: digestOf(rec.result) } };
      this._transition(rec, OP_STATUS.OBSERVED);
      rec.updatedAt = this.now();
      this._persist();
      this._emit({ type: 'attempt.observed', operationId: rec.operationId, attemptId: attempt.attemptId, attempt: attempt.n });
      return this._verifyObserved(rec, attempt, ctx, ephemeral ? result : undefined, ephemeral);
    }

    attempt.finishedAt = this.now();
    attempt.error = serializeError(failure);
    rec.lastError = attempt.error;
    const definitelyNotSent = failure instanceof ToolError && failure.sent === false;

    if (definitelyNotSent) {
      attempt.status = ATTEMPT_STATUS.FAILED;
      const canRetry = failure.retryable === true && rec.attempts.length < def.maxAttempts;
      rec.updatedAt = this.now();
      if (canRetry) {
        this._transition(rec, OP_STATUS.PLANNED);
        this._persist();
        this._emit({ type: 'attempt.failed', operationId: rec.operationId, attemptId: attempt.attemptId, attempt: attempt.n, code: attempt.error.code, retryable: true });
        return { status: rec.status, operationId: rec.operationId, attempt: clone(attempt), operation: clone(rec) };
      }
      this._transition(rec, OP_STATUS.FAILED);
      this._persist();
      this._emit({ type: 'attempt.failed', operationId: rec.operationId, attemptId: attempt.attemptId, attempt: attempt.n, code: attempt.error.code, retryable: false });
      return { status: rec.status, operationId: rec.operationId, attempt: clone(attempt), operation: clone(rec) };
    }

    // 超时 / 断线 / 未知异常：可能已提交，进入 ambiguous，等待对账，绝不自动重发
    attempt.status = ATTEMPT_STATUS.AMBIGUOUS;
    rec.updatedAt = this.now();
    this._transition(rec, OP_STATUS.AMBIGUOUS);
    this._persist();
    this._emit({ type: 'attempt.ambiguous', operationId: rec.operationId, attemptId: attempt.attemptId, attempt: attempt.n, code: attempt.error.code });
    return { status: rec.status, operationId: rec.operationId, attempt: clone(attempt), operation: clone(rec) };
  }

  async _invokeWithTimeout(def, args, ctx, controller) {
    const promise = Promise.resolve().then(() => def.invoke(args, ctx));
    if (!def.timeoutMs) return promise;
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        try {
          controller.abort();
        } catch {
          /* ignore */
        }
        reject(new ToolError({ code: 'timeout', message: `工具 ${def.name} 超时（${def.timeoutMs}ms）`, sent: true }));
      }, def.timeoutMs);
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async _verifyObserved(rec, attempt, ctx, ephemeralResult, hasEphemeralResult) {
    const def = this.tools.get(rec.tool);
    let verdict;
    try {
      const resultForVerify = hasEphemeralResult ? clone(ephemeralResult === undefined ? null : ephemeralResult) : clone(rec.result);
      verdict = typeof def.verify === 'function'
        ? await def.verify(resultForVerify, ctx || { operationId: rec.operationId, attemptId: attempt.attemptId, attempt: attempt.n, idempotencyKey: rec.operationId })
        : { ok: true, evidence: { kind: 'invoke-result', digest: digestOf(resultForVerify) } };
    } catch (err) {
      verdict = { ok: false, error: serializeError(err) };
    }
    const ts = this.now();
    if (verdict && verdict.ok === true) {
      attempt.status = ATTEMPT_STATUS.VERIFIED;
      rec.observation = { source: 'verify', at: ts, evidence: verdict.evidence === undefined ? null : clone(verdict.evidence) };
      this._transition(rec, OP_STATUS.VERIFIED);
      rec.updatedAt = ts;
      this._persist();
      this._emit({ type: 'operation.verified', operationId: rec.operationId, attemptId: attempt.attemptId, source: 'verify' });
      return { status: rec.status, operationId: rec.operationId, operation: clone(rec) };
    }
    rec.lastError = { name: 'VerifyError', code: 'VERIFY_FAILED', message: (verdict && verdict.error && verdict.error.message) || '结果校验未通过', sent: true, retryable: false };
    this._transition(rec, OP_STATUS.HANDOFF);
    rec.updatedAt = ts;
    this._persist();
    this._emit({ type: 'operation.handoff', operationId: rec.operationId, attemptId: attempt.attemptId, reason: 'verify-failed' });
    return { status: rec.status, operationId: rec.operationId, operation: clone(rec) };
  }

  // ---------- 恢复与对账 ----------

  /**
   * 进程重启 / 崩溃后的恢复入口：
   *   - dispatched（崩溃在等待响应期间）→ 强制转 ambiguous，并给出 reconcile 动作；绝不自动重发。
   *   - planned → 给出 execute 动作；observed → resume-verify；ambiguous → reconcile；
   *     awaiting-approval → 提示等待/重新申请审批。
   */
  recover() {
    const actions = [];
    let changed = false;
    const ts = this.now();
    for (const rec of Object.values(this.state.operations)) {
      if (TERMINAL_STATUSES.has(rec.status)) continue;
      if (rec.status === OP_STATUS.DISPATCHED) {
        const att = rec.attempts[rec.attempts.length - 1];
        if (att && att.status === ATTEMPT_STATUS.DISPATCHED) {
          att.status = ATTEMPT_STATUS.AMBIGUOUS;
          att.finishedAt = ts;
        }
        rec.lastError = rec.lastError || { name: 'CrashInFlight', code: 'CRASH_IN_FLIGHT', message: '进程在等待工具响应期间中断，结果未知，需对账', sent: true, retryable: false };
        this._transition(rec, OP_STATUS.AMBIGUOUS);
        rec.updatedAt = ts;
        changed = true;
        actions.push({ operationId: rec.operationId, action: 'reconcile', from: OP_STATUS.DISPATCHED, to: OP_STATUS.AMBIGUOUS });
        continue;
      }
      if (rec.status === OP_STATUS.AMBIGUOUS) {
        actions.push({ operationId: rec.operationId, action: 'reconcile' });
      } else if (rec.status === OP_STATUS.OBSERVED) {
        actions.push({ operationId: rec.operationId, action: 'resume-verify' });
      } else if (rec.status === OP_STATUS.PLANNED) {
        actions.push({ operationId: rec.operationId, action: 'execute' });
      } else if (rec.status === OP_STATUS.AWAITING_APPROVAL) {
        const pending = rec.approvals.find((a) => a.status === 'pending' && a.round === rec.round && a.argsDigest === rec.argsDigest);
        actions.push({ operationId: rec.operationId, action: pending ? 'await-approval' : 'request-approval', approvalId: pending ? pending.approvalId : null });
      } else {
        actions.push({ operationId: rec.operationId, action: 'unknown-status', status: rec.status });
      }
    }
    if (changed) {
      this._persist();
      for (const a of actions) {
        if (a.from === OP_STATUS.DISPATCHED) this._emit({ type: 'operation.recovered', operationId: a.operationId, from: a.from, to: a.to, action: a.action });
      }
    }
    // 启动 recover 之后执行一次保留策略（fail-safe：归档失败不影响恢复结果）
    let retention = { ok: true, archived: 0, remaining: Object.keys(this.state.operations).length, trigger: 'recover' };
    try {
      retention = this.applyRetention({ trigger: 'recover' });
    } catch (err) {
      const message = (err && err.message) || String(err);
      retention = { ok: false, archived: 0, remaining: Object.keys(this.state.operations).length, trigger: 'recover', error: { code: 'ARCHIVE_FAILED', message } };
      this._emit({ type: 'ledger.archive_failed', trigger: 'recover', code: 'ARCHIVE_FAILED', message });
    }
    return { actions, changed, retention };
  }

  async resume(operationId) {
    const rec = this._get(operationId);
    if (TERMINAL_STATUSES.has(rec.status)) {
      return { status: rec.status, operationId, operation: clone(rec) };
    }
    if (rec.status === OP_STATUS.PLANNED) return this.execute(operationId);
    if (rec.status === OP_STATUS.OBSERVED) {
      const att = rec.attempts[rec.attempts.length - 1];
      return this._verifyObserved(rec, att);
    }
    if (rec.status === OP_STATUS.AMBIGUOUS) return this._reconcileAndAdvance(rec);
    if (rec.status === OP_STATUS.DISPATCHED) {
      throw new OrchestratorError('RECOVER_REQUIRED', `操作 ${operationId} 处于 dispatched，需先调用 recover() 转为 ambiguous 再对账`);
    }
    if (rec.status === OP_STATUS.AWAITING_APPROVAL) {
      return { status: rec.status, operationId, operation: clone(rec), awaitingApproval: true };
    }
    return { status: rec.status, operationId, operation: clone(rec) };
  }

  async _reconcileAndAdvance(rec) {
    const def = this.tools.get(rec.tool);
    const ts = this.now();
    if (!def || typeof def.reconcile !== 'function') {
      rec.reconciliation = { at: ts, status: 'unknown', evidence: null, reason: 'no-reconcile-capability' };
      rec.updatedAt = ts;
      this._persist();
      return { status: OP_STATUS.AMBIGUOUS, operationId: rec.operationId, reason: 'no-reconcile-capability', operation: clone(rec) };
    }
    let verdict;
    try {
      verdict = await def.reconcile(clone(rec.args), {
        operationId: rec.operationId,
        attempts: rec.attempts.map((a) => ({ attemptId: a.attemptId, n: a.n, idempotencyKey: a.idempotencyKey }))
      });
    } catch (err) {
      verdict = { status: 'unknown', error: serializeError(err) };
    }
    const status = verdict && verdict.status;
    rec.reconciliation = { at: ts, status: status || 'unknown', evidence: verdict && verdict.evidence !== undefined ? clone(verdict.evidence) : null };
    rec.updatedAt = ts;

    if (status === 'committed') {
      const att = rec.attempts[rec.attempts.length - 1];
      if (att) att.status = ATTEMPT_STATUS.VERIFIED;
      rec.observation = { source: 'reconcile', at: ts, evidence: rec.reconciliation.evidence };
      this._transition(rec, OP_STATUS.VERIFIED);
      this._persist();
      this._emit({ type: 'operation.verified', operationId: rec.operationId, source: 'reconcile' });
      return { status: rec.status, operationId: rec.operationId, reconciliation: clone(rec.reconciliation), operation: clone(rec) };
    }
    if (status === 'not_committed') {
      const canRetry = rec.attempts.length < (def.maxAttempts || 1);
      if (canRetry) {
        this._transition(rec, OP_STATUS.PLANNED);
        this._persist();
        this._emit({ type: 'operation.reconciled', operationId: rec.operationId, status: 'not_committed', next: OP_STATUS.PLANNED });
        return { status: rec.status, operationId: rec.operationId, reconciliation: clone(rec.reconciliation), retryable: true, operation: clone(rec) };
      }
      rec.lastError = { name: 'ReconcileError', code: 'NOT_COMMITTED_ATTEMPTS_EXHAUSTED', message: '对账确认未提交，但尝试次数已用尽', sent: false, retryable: false };
      this._transition(rec, OP_STATUS.FAILED);
      this._persist();
      this._emit({ type: 'operation.failed', operationId: rec.operationId, reason: 'not_committed_attempts_exhausted' });
      return { status: rec.status, operationId: rec.operationId, reconciliation: clone(rec.reconciliation), operation: clone(rec) };
    }
    // unknown：保持 ambiguous，停止写操作，等待人工接管或下一次对账
    this._persist();
    this._emit({ type: 'operation.reconciled', operationId: rec.operationId, status: 'unknown', next: OP_STATUS.AMBIGUOUS });
    return { status: OP_STATUS.AMBIGUOUS, operationId: rec.operationId, reconciliation: clone(rec.reconciliation), operation: clone(rec) };
  }

  escalate(operationId, reason = 'manual-handoff') {
    const rec = this._get(operationId);
    if (TERMINAL_STATUSES.has(rec.status)) return { ok: false, reason: 'already-terminal', status: rec.status };
    this._transition(rec, OP_STATUS.HANDOFF);
    rec.lastError = rec.lastError || { name: 'Handoff', code: 'HANDOFF', message: reason, retryable: false };
    rec.updatedAt = this.now();
    this._persist();
    this._emit({ type: 'operation.handoff', operationId, reason });
    return { ok: true, status: rec.status };
  }

  // ---------- 查询 ----------

  getOperation(operationId) {
    const rec = this.state.operations[operationId];
    return rec ? clone(rec) : null;
  }

  listOperations() {
    return Object.values(this.state.operations).map((r) => clone(r));
  }

  _get(operationId) {
    const rec = this.state.operations[operationId];
    if (!rec) throw new OrchestratorError('OPERATION_NOT_FOUND', `找不到操作 ${operationId}`);
    return rec;
  }

  _findApproval(approvalId) {
    for (const rec of Object.values(this.state.operations)) {
      const approval = rec.approvals.find((a) => a.approvalId === approvalId);
      if (approval) return { rec, approval };
    }
    return null;
  }

  _transition(rec, to) {
    const from = rec.status;
    const allowed = ALLOWED_TRANSITIONS[from] || [];
    if (!allowed.includes(to)) {
      throw new OrchestratorError('ILLEGAL_TRANSITION', `操作 ${rec.operationId} 不允许从 ${from} 转移到 ${to}`);
    }
    rec.status = to;
  }
}

module.exports = {
  Orchestrator,
  OrchestratorError,
  ToolError,
  OP_STATUS,
  ATTEMPT_STATUS,
  TERMINAL_STATUSES,
  ARCHIVABLE_STATUSES,
  LEDGER_SCHEMA_VERSION,
  LEDGER_DATA_VERSION,
  LEDGER_RETENTION_DAYS,
  LEDGER_RETENTION_MS,
  LEDGER_ARCHIVE_THRESHOLD,
  ALLOWED_TRANSITIONS,
  APPROVAL_DECISIONS,
  validateSchema,
  stableStringify,
  digestOf,
  describeLedgerShapeError
};