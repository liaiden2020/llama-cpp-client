'use strict';

/**
 * v4.8.0 P7 · 一键备份 / 恢复（纯 Node，零运行时依赖，可脱离 Electron 单测）
 *
 * 备份包格式（zip，无压缩库依赖：Node 内置 zlib 实现 raw deflate + CRC32）：
 *   manifest.json
 *   settings.json
 *   skills.json
 *   conversations.json
 *   agents.json
 *   agentOverrides.json
 *   orchestrator-ledger.json          （存在时）
 *   ledger-archive/YYYY-MM.jsonl      （存在时，可多个）
 *
 * manifest：
 *   { schemaVersion: 1, appVersion, createdAt, includeSecrets, files: { name: sha256 } }
 *
 * 安全不变量：
 *   - 默认（includeSecrets:false）settings.json 中直接删除 hfToken / hfProxy / netProxy；
 *     仅当显式 includeSecrets:true 才写入并在 manifest 标注
 *   - 预览 / 导入两阶段都会独立重新校验 manifest、schemaVersion、白名单条目、SHA256 与各文件结构；
 *     未知 schemaVersion 或任一校验和不符 → 整包拒绝，不改任何文件
 *   - 写入采用“先全部校验 → 全部写临时文件 → 逐个备份旧文件并替换 → 失败回滚”的事务式流程
 *   - 不碰模型文件、聊天媒体、引擎备份、日志与缓存；不改变 localStorage 日常存储位置
 *   - 备份不含某些条目（例如尚无账本）时，恢复不会删除本机对应现有文件
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { DEFAULT_SETTINGS, validateSettingsPatch } = require('./settings-store');
const { normalizeSkill } = require('../shared/skill-pack');
const { describeLedgerShapeError, LEDGER_SCHEMA_VERSION, LEDGER_DATA_VERSION } = require('../shared/agent-orchestrator');

const BACKUP_SCHEMA_VERSION = 1;
const SECRET_SETTING_KEYS = ['hfToken', 'hfProxy', 'netProxy'];
const ENTRY = {
  MANIFEST: 'manifest.json',
  SETTINGS: 'settings.json',
  SKILLS: 'skills.json',
  CONVERSATIONS: 'conversations.json',
  AGENTS: 'agents.json',
  OVERRIDES: 'agentOverrides.json',
  LEDGER: 'orchestrator-ledger.json'
};
const CORE_ENTRIES = [ENTRY.SETTINGS, ENTRY.SKILLS, ENTRY.CONVERSATIONS, ENTRY.AGENTS, ENTRY.OVERRIDES];
const ARCHIVE_RE = /^ledger-archive\/(\d{4}-(?:0[1-9]|1[0-2]))\.jsonl$/;

const MAX_ZIP_BYTES = 64 * 1024 * 1024;
const MAX_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_ENTRIES = 256;

class BackupError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'BackupError';
    this.code = code;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function failure(err) {
  if (err instanceof BackupError) return { ok: false, error: { code: err.code, message: err.message } };
  return { ok: false, error: { code: 'BACKUP_INTERNAL_ERROR', message: (err && err.message) || String(err) } };
}

// ---------------------------------------------------------------------------
// 最小 ZIP 读写（method 8 = raw deflate；读取兼容 method 0/8；防 zip-slip / zip-bomb）
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function dosDateTime(ts) {
  const d = new Date(Number.isFinite(ts) ? ts : Date.now());
  const year = Math.max(1980, d.getFullYear());
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

function buildZip(entries, { now = Date.now() } = {}) {
  if (!Array.isArray(entries) || !entries.length) throw new BackupError('BACKUP_ZIP_FAILED', '备份内容为空');
  if (entries.length > MAX_ENTRIES) throw new BackupError('BACKUP_TOO_LARGE', `备份条目过多（最多 ${MAX_ENTRIES} 个）`);
  const { time, date } = dosDateTime(now);
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  let totalUncompressed = 0;
  const seen = new Set();
  for (const ent of entries) {
    const name = String(ent && ent.name ? ent.name : '');
    validateEntryName(name);
    if (seen.has(name)) throw new BackupError('BACKUP_ZIP_FAILED', `重复的备份条目：${name}`);
    seen.add(name);
    const raw = Buffer.isBuffer(ent.data) ? ent.data : Buffer.from(String(ent.data == null ? '' : ent.data), 'utf8');
    if (raw.length > MAX_ENTRY_BYTES) throw new BackupError('BACKUP_TOO_LARGE', `条目 ${name} 超过大小上限`);
    totalUncompressed += raw.length;
    if (totalUncompressed > MAX_TOTAL_BYTES) throw new BackupError('BACKUP_TOO_LARGE', '备份总大小超过上限');
    const nameBuf = Buffer.from(name, 'utf8');
    if (nameBuf.length > 0xffff) throw new BackupError('BACKUP_ZIP_FAILED', '备份条目名过长');
    const comp = zlib.deflateRawSync(raw);
    if (raw.length > 0xffffffff || comp.length > 0xffffffff) throw new BackupError('BACKUP_TOO_LARGE', '条目过大，暂不支持 ZIP64');
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, comp);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + comp.length;
  }
  const centralSize = centralParts.reduce((n, b) => n + b.length, 0);
  if (offset > 0xffffffff || centralSize > 0xffffffff) throw new BackupError('BACKUP_TOO_LARGE', '备份包过大，暂不支持 ZIP64');
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function validateEntryName(name) {
  if (!name || typeof name !== 'string' || name.length > 240) {
    throw new BackupError('BACKUP_UNSAFE_ENTRY', '备份包含空或过长的文件名');
  }
  if (/[\0\\]/.test(name) || name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw new BackupError('BACKUP_UNSAFE_ENTRY', `备份包含不安全路径：${name}`);
  }
  const parts = name.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    throw new BackupError('BACKUP_UNSAFE_ENTRY', `备份包含不安全路径：${name}`);
  }
}

function readZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new BackupError('BACKUP_NOT_ZIP', '文件不是有效的 zip 备份包');
  let eocd = -1;
  const min = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new BackupError('BACKUP_NOT_ZIP', '文件不是有效的 zip 备份包');
  const disk = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  const nDisk = buf.readUInt16LE(eocd + 8);
  const nTotal = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (disk !== 0 || cdDisk !== 0 || nDisk !== nTotal) throw new BackupError('BACKUP_CORRUPT', '不支持分卷 zip 备份包');
  if (nTotal < 1 || nTotal > MAX_ENTRIES) throw new BackupError('BACKUP_CORRUPT', `备份条目数量无效（${nTotal}）`);
  if (cdOffset > eocd || cdOffset + cdSize > buf.length) throw new BackupError('BACKUP_CORRUPT', 'zip 中央目录越界');

  const entries = new Map();
  let pos = cdOffset;
  let total = 0;
  for (let i = 0; i < nTotal; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new BackupError('BACKUP_CORRUPT', 'zip 中央目录损坏');
    }
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const crc = buf.readUInt32LE(pos + 16);
    const csize = buf.readUInt32LE(pos + 20);
    const usize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOff = buf.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen + extraLen + commentLen > buf.length) throw new BackupError('BACKUP_CORRUPT', 'zip 中央目录条目越界');
    if (flags & 0x0001) throw new BackupError('BACKUP_CORRUPT', '不支持加密的 zip 条目');
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    validateEntryName(name);
    if (entries.has(name)) throw new BackupError('BACKUP_CORRUPT', `备份包含重复条目：${name}`);
    if (usize > MAX_ENTRY_BYTES || csize > MAX_ENTRY_BYTES) throw new BackupError('BACKUP_TOO_LARGE', `条目 ${name} 超过大小上限`);
    total += usize;
    if (total > MAX_TOTAL_BYTES) throw new BackupError('BACKUP_TOO_LARGE', '备份解压后总大小超过上限');
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) {
      throw new BackupError('BACKUP_CORRUPT', `条目 ${name} 的本地头损坏`);
    }
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + csize;
    if (dataEnd > buf.length) throw new BackupError('BACKUP_CORRUPT', `条目 ${name} 数据越界`);
    const compBuf = buf.subarray(dataStart, dataEnd);
    let raw;
    if (method === 0) {
      raw = compBuf;
    } else if (method === 8) {
      try {
        raw = zlib.inflateRawSync(compBuf, { maxOutputLength: MAX_ENTRY_BYTES });
      } catch (err) {
        throw new BackupError('BACKUP_CORRUPT', `条目 ${name} 解压失败：${(err && err.message) || err}`);
      }
    } else {
      throw new BackupError('BACKUP_CORRUPT', `条目 ${name} 使用了不支持的压缩方式（${method}）`);
    }
    if (raw.length !== usize) throw new BackupError('BACKUP_CORRUPT', `条目 ${name} 解压后长度不符`);
    if (crc32(raw) !== crc) throw new BackupError('BACKUP_CORRUPT', `条目 ${name} CRC 校验失败`);
    entries.set(name, Buffer.from(raw));
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

// ---------------------------------------------------------------------------
// 校验：manifest / 设置 / 技能 / 账本 / 归档 / 渲染层数据
// ---------------------------------------------------------------------------

function parseManifest(buf) {
  let m;
  try {
    m = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new BackupError('BACKUP_MANIFEST_INVALID', 'manifest.json 不是合法 JSON');
  }
  if (!isPlainObject(m)) throw new BackupError('BACKUP_MANIFEST_INVALID', 'manifest.json 必须是对象');
  const allowedKeys = ['schemaVersion', 'appVersion', 'createdAt', 'includeSecrets', 'files'];
  for (const k of Object.keys(m)) {
    if (!allowedKeys.includes(k)) throw new BackupError('BACKUP_MANIFEST_INVALID', `manifest 含未知字段：${k}`);
  }
  if (m.schemaVersion !== BACKUP_SCHEMA_VERSION) {
    throw new BackupError(
      'BACKUP_SCHEMA_UNSUPPORTED',
      `不支持的备份版本（schemaVersion=${m.schemaVersion === undefined ? '无' : JSON.stringify(m.schemaVersion)}，当前仅支持 ${BACKUP_SCHEMA_VERSION}）`
    );
  }
  if (typeof m.appVersion !== 'string' || !m.appVersion.trim()) throw new BackupError('BACKUP_MANIFEST_INVALID', 'manifest.appVersion 无效');
  if (typeof m.createdAt !== 'string' || Number.isNaN(Date.parse(m.createdAt))) throw new BackupError('BACKUP_MANIFEST_INVALID', 'manifest.createdAt 无效');
  if (typeof m.includeSecrets !== 'boolean') throw new BackupError('BACKUP_MANIFEST_INVALID', 'manifest.includeSecrets 必须是布尔值');
  if (!isPlainObject(m.files)) throw new BackupError('BACKUP_MANIFEST_INVALID', 'manifest.files 必须是对象');
  return m;
}

function isAllowedEntryName(name) {
  return CORE_ENTRIES.includes(name) || name === ENTRY.LEDGER || ARCHIVE_RE.test(name);
}

function parseJsonEntry(entries, name) {
  try {
    return JSON.parse(entries.get(name).toString('utf8'));
  } catch {
    throw new BackupError('BACKUP_CORRUPT', `${name} 不是合法 JSON`);
  }
}

function normalizeSkillsBackup(raw, code = 'BACKUP_CORRUPT') {
  if (!isPlainObject(raw) || raw.version !== 1 || !Array.isArray(raw.imported)) {
    throw new BackupError(code, 'skills.json 结构无效（需要 { version: 1, imported: [...] }）');
  }
  if (raw.imported.length > 100) throw new BackupError(code, 'skills.json 技能数量超过上限（最多 100 个）');
  const imported = [];
  for (let i = 0; i < raw.imported.length; i++) {
    const normalized = normalizeSkill(raw.imported[i], { imported: true, categoryFallback: 'study' });
    if (!normalized || !normalized.id || !normalized.name) {
      throw new BackupError(code, `skills.json 第 ${i + 1} 个技能条目无效`);
    }
    imported.push(normalized);
  }
  return { version: 1, imported };
}

function validateLedgerText(text, code = 'BACKUP_CORRUPT') {
  const src = String(text == null ? '' : text);
  if (!src.trim()) {
    const empty = { schemaVersion: LEDGER_SCHEMA_VERSION, version: LEDGER_DATA_VERSION, operations: {} };
    return { text: JSON.stringify(empty, null, 2), schemaVersion: LEDGER_SCHEMA_VERSION, operations: 0 };
  }
  let parsed;
  try {
    parsed = JSON.parse(src);
  } catch {
    throw new BackupError(code, '编排账本不是合法 JSON');
  }
  if (!isPlainObject(parsed)) throw new BackupError(code, '编排账本顶层必须是对象');
  let legacy = false;
  if (parsed.schemaVersion === LEDGER_SCHEMA_VERSION) {
    if (parsed.version !== LEDGER_DATA_VERSION) throw new BackupError(code, '编排账本 version 必须为 1');
  } else if (parsed.schemaVersion === undefined && parsed.version === LEDGER_DATA_VERSION) {
    legacy = true;
  } else {
    throw new BackupError(code, `编排账本版本不受支持（schemaVersion=${parsed.schemaVersion === undefined ? '无' : JSON.stringify(parsed.schemaVersion)}）`);
  }
  const shapeErr = describeLedgerShapeError(parsed, { legacy });
  if (shapeErr) throw new BackupError(code, `编排账本结构无效：${shapeErr}`);
  return {
    text: src,
    schemaVersion: legacy ? 1 : LEDGER_SCHEMA_VERSION,
    operations: Object.keys(parsed.operations).length
  };
}

function validateArchiveText(name, text, code = 'BACKUP_CORRUPT') {
  const src = String(text == null ? '' : text);
  const lines = src.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (!lines.length) throw new BackupError(code, `${name} 为空归档文件`);
  for (let i = 0; i < lines.length; i++) {
    let row;
    try {
      row = JSON.parse(lines[i]);
    } catch {
      throw new BackupError(code, `${name} 第 ${i + 1} 行不是合法 JSON`);
    }
    if (!isPlainObject(row)) throw new BackupError(code, `${name} 第 ${i + 1} 行必须是对象`);
  }
  return { name, text: src, entries: lines.length };
}

function normalizeRendererData(raw, code = 'BACKUP_CORRUPT') {
  if (!isPlainObject(raw)) throw new BackupError(code, '备份包缺少会话 / 智能体数据');
  const { conversations, agents, agentOverrides } = raw;
  if (!Array.isArray(conversations)) throw new BackupError(code, 'conversations.json 必须是数组');
  if (!Array.isArray(agents)) throw new BackupError(code, 'agents.json 必须是数组');
  if (!isPlainObject(agentOverrides)) throw new BackupError(code, 'agentOverrides.json 必须是对象');
  return { conversations, agents, agentOverrides };
}

function validateRestoredSettings(raw, { includeSecrets, currentSettings }) {
  if (!isPlainObject(raw)) throw new BackupError('BACKUP_CORRUPT', 'settings.json 必须是对象');
  const allowed = new Set(Object.keys(DEFAULT_SETTINGS));
  for (const k of Object.keys(raw)) {
    if (!allowed.has(k)) throw new BackupError('BACKUP_CORRUPT', `settings.json 含未知设置项：${k}`);
  }
  if (!includeSecrets) {
    for (const k of SECRET_SETTING_KEYS) {
      if (hasOwn(raw, k)) {
        throw new BackupError('BACKUP_MANIFEST_INVALID', `manifest 声明不含密钥，但 settings.json 含有敏感字段：${k}`);
      }
    }
  }
  const current = isPlainObject(currentSettings) ? currentSettings : {};
  const candidate = { ...DEFAULT_SETTINGS, ...raw };
  if (!includeSecrets) {
    // 不含密钥的备份恢复时保留本机当前 HF Token / 代理设置，不因恢复而被清空
    for (const k of SECRET_SETTING_KEYS) {
      if (!hasOwn(raw, k)) candidate[k] = typeof current[k] === 'string' ? current[k] : DEFAULT_SETTINGS[k];
    }
  }
  const port = Number(candidate.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new BackupError('BACKUP_CORRUPT', 'settings.json 端口需为 1024–65535 的整数');
  for (const key of ['modelsDir', 'llamaExe']) {
    const v = candidate[key];
    if (typeof v !== 'string' || v.length > 4096 || /[\r\n]/.test(v)) throw new BackupError('BACKUP_CORRUPT', `settings.json 字段 ${key} 无效`);
  }
  const patch = { ...candidate };
  delete patch.port;
  delete patch.modelsDir;
  delete patch.llamaExe;
  const validated = validateSettingsPatch(patch);
  if (!validated.ok) throw new BackupError('BACKUP_CORRUPT', `settings.json 校验失败：${validated.message}`);
  if (validated.value.engineDownloadSource === 'custom' && !(validated.value.engineCustomSources && validated.value.engineCustomSources.length)) {
    throw new BackupError('BACKUP_CORRUPT', 'settings.json 开启了自定义加速源但列表为空');
  }
  return {
    ...DEFAULT_SETTINGS,
    ...validated.value,
    port,
    modelsDir: candidate.modelsDir,
    llamaExe: candidate.llamaExe
  };
}

// ---------------------------------------------------------------------------
// 服务工厂
// ---------------------------------------------------------------------------

function createBackupService({ userDataDir, appVersion = '0.0.0', getSettings = null, now = () => Date.now() } = {}) {
  if (!userDataDir) throw new Error('backup-service: userDataDir required');
  const settingsFile = path.join(userDataDir, 'settings.json');
  const skillsFile = path.join(userDataDir, 'skills.json');
  const ledgerFile = path.join(userDataDir, 'orchestrator-ledger.json');
  const archiveDir = path.join(userDataDir, 'ledger-archive');

  function currentSettings() {
    try {
      if (typeof getSettings === 'function') {
        const s = getSettings();
        if (isPlainObject(s)) return s;
      }
      const parsed = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      return isPlainObject(parsed) ? parsed : { ...DEFAULT_SETTINGS };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  function projectSettingsForExport(src) {
    const out = {};
    for (const k of Object.keys(DEFAULT_SETTINGS)) {
      if (isPlainObject(src) && hasOwn(src, k)) out[k] = src[k];
      else out[k] = DEFAULT_SETTINGS[k];
    }
    return out;
  }

  function loadLocalSkills() {
    if (!fs.existsSync(skillsFile)) return { version: 1, imported: [] };
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(skillsFile, 'utf8'));
    } catch (err) {
      throw new BackupError('BACKUP_SOURCE_INVALID', `本机技能库文件损坏，未导出：${(err && err.message) || err}`);
    }
    try {
      return normalizeSkillsBackup(raw, 'BACKUP_SOURCE_INVALID');
    } catch (err) {
      throw new BackupError('BACKUP_SOURCE_INVALID', `本机技能库不可用，未导出：${err.message}`);
    }
  }

  function loadLocalLedger() {
    if (!fs.existsSync(ledgerFile)) return null;
    let text;
    try {
      text = fs.readFileSync(ledgerFile, 'utf8');
    } catch (err) {
      throw new BackupError('BACKUP_SOURCE_INVALID', `读取本机编排账本失败：${(err && err.message) || err}`);
    }
    try {
      return validateLedgerText(text, 'BACKUP_SOURCE_INVALID');
    } catch (err) {
      throw new BackupError('BACKUP_SOURCE_INVALID', `本机编排账本不可用，未导出：${err.message}`);
    }
  }

  function loadLocalArchive() {
    if (!fs.existsSync(archiveDir)) return [];
    let names;
    try {
      names = fs.readdirSync(archiveDir).filter((n) => ARCHIVE_RE.test(`ledger-archive/${n}`));
    } catch (err) {
      throw new BackupError('BACKUP_SOURCE_INVALID', `读取账本归档目录失败：${(err && err.message) || err}`);
    }
    names.sort();
    const out = [];
    for (const name of names) {
      const full = path.join(archiveDir, name);
      let st;
      try {
        st = fs.statSync(full);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      if (st.size > MAX_ENTRY_BYTES) throw new BackupError('BACKUP_TOO_LARGE', `账本归档文件过大：${name}`);
      const text = fs.readFileSync(full, 'utf8');
      out.push(validateArchiveText(`ledger-archive/${name}`, text, 'BACKUP_SOURCE_INVALID'));
    }
    return out;
  }

  function buildManifest(entries, { includeSecrets }) {
    const files = {};
    for (const ent of entries) files[ent.name] = sha256(ent.data);
    return {
      schemaVersion: BACKUP_SCHEMA_VERSION,
      appVersion: String(appVersion || '0.0.0'),
      createdAt: new Date(now()).toISOString(),
      includeSecrets: !!includeSecrets,
      files
    };
  }

  function summaryCounts(pkg) {
    return {
      settings: 1,
      skills: pkg.skills.imported.length,
      conversations: pkg.rendererData.conversations.length,
      agents: pkg.rendererData.agents.length,
      agentOverrides: Object.keys(pkg.rendererData.agentOverrides).length,
      ledgerOperations: pkg.ledger ? pkg.ledger.operations : 0,
      archiveFiles: pkg.archive ? pkg.archive.length : 0,
      archiveEntries: pkg.archive ? pkg.archive.reduce((n, a) => n + a.entries, 0) : 0
    };
  }

  function buildWarnings(pkg) {
    const warnings = [];
    if (!pkg.manifest.includeSecrets) warnings.push('该备份未包含 HF Token 与代理设置，恢复时会保留本机当前值');
    if (pkg.manifest.includeSecrets) warnings.push('该备份包含 HF Token / 代理设置（明文），请妥善保管备份文件');
    if (!pkg.ledger) warnings.push('该备份不含编排账本，恢复时会保留本机现有账本与归档');
    return warnings;
  }

  // ---------- 导出 ----------

  function exportBackup(payload = {}) {
    try {
      const rawDest = payload && typeof payload.destPath === 'string' ? payload.destPath.trim() : '';
      if (!rawDest) throw new BackupError('BACKUP_DEST_REQUIRED', '请选择备份保存位置');
      if (!path.isAbsolute(rawDest)) throw new BackupError('BACKUP_DEST_INVALID', '备份保存路径必须是绝对路径');
      const destPath = path.resolve(rawDest);
      if (fs.existsSync(destPath)) {
        let st;
        try {
          st = fs.statSync(destPath);
        } catch {
          st = null;
        }
        if (st && st.isDirectory()) throw new BackupError('BACKUP_DEST_INVALID', '备份保存路径是一个目录，请指定 .zip 文件');
      }
      const includeSecrets = payload.includeSecrets === true;
      const rendererData = normalizeRendererData(payload.rendererData, 'BACKUP_RENDERER_DATA_INVALID');

      const settingsObj = projectSettingsForExport(currentSettings());
      if (!includeSecrets) {
        for (const k of SECRET_SETTING_KEYS) delete settingsObj[k];
      }
      // 导出前用同一套校验规则自检，避免产出无法恢复的包
      validateRestoredSettings(settingsObj, { includeSecrets, currentSettings: currentSettings() });
      const skills = loadLocalSkills();
      const ledger = loadLocalLedger();
      const archive = loadLocalArchive();

      const entries = [];
      entries.push({ name: ENTRY.SETTINGS, data: Buffer.from(JSON.stringify(settingsObj, null, 2), 'utf8') });
      entries.push({ name: ENTRY.SKILLS, data: Buffer.from(JSON.stringify(skills, null, 2), 'utf8') });
      entries.push({ name: ENTRY.CONVERSATIONS, data: Buffer.from(JSON.stringify(rendererData.conversations, null, 2), 'utf8') });
      entries.push({ name: ENTRY.AGENTS, data: Buffer.from(JSON.stringify(rendererData.agents, null, 2), 'utf8') });
      entries.push({ name: ENTRY.OVERRIDES, data: Buffer.from(JSON.stringify(rendererData.agentOverrides, null, 2), 'utf8') });
      if (ledger) entries.push({ name: ENTRY.LEDGER, data: Buffer.from(ledger.text, 'utf8') });
      for (const a of archive) entries.push({ name: a.name, data: Buffer.from(a.text, 'utf8') });

      const manifest = buildManifest(entries, { includeSecrets });
      const zip = buildZip(
        [{ name: ENTRY.MANIFEST, data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') }, ...entries],
        { now: now() }
      );

      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      const tmp = `${destPath}.tmp-${process.pid}-${Date.now()}`;
      try {
        fs.writeFileSync(tmp, zip);
        fs.renameSync(tmp, destPath);
      } catch (err) {
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* 忽略清理失败 */ }
        throw new BackupError('BACKUP_WRITE_FAILED', `写入备份文件失败：${(err && err.message) || err}`);
      }
      const counts = summaryCounts({ skills, rendererData, ledger, archive });
      const warnings = [];
      if (includeSecrets) warnings.push('备份包已包含 HF Token / 代理设置明文，请妥善保管');
      return {
        ok: true,
        path: destPath,
        size: zip.length,
        includeSecrets,
        createdAt: manifest.createdAt,
        counts,
        files: Object.keys(manifest.files).length,
        warnings
      };
    } catch (err) {
      return failure(err);
    }
  }

  // ---------- 读取并整包校验（预览与导入共用，互不信任） ----------

  function loadAndValidate(filePath) {
    const rawPath = typeof filePath === 'string' ? filePath.trim() : '';
    if (!rawPath) throw new BackupError('BACKUP_PATH_REQUIRED', '请选择备份文件');
    const full = path.resolve(rawPath);
    let st;
    try {
      st = fs.statSync(full);
    } catch {
      throw new BackupError('BACKUP_NOT_FOUND', '找不到备份文件');
    }
    if (!st.isFile()) throw new BackupError('BACKUP_NOT_FOUND', '备份路径不是文件');
    if (st.size > MAX_ZIP_BYTES) throw new BackupError('BACKUP_TOO_LARGE', '备份文件超过 64MB 上限');
    let buf;
    try {
      buf = fs.readFileSync(full);
    } catch (err) {
      throw new BackupError('BACKUP_READ_FAILED', `读取备份文件失败：${(err && err.message) || err}`);
    }
    const entries = readZip(buf);
    const manifestBuf = entries.get(ENTRY.MANIFEST);
    if (!manifestBuf) throw new BackupError('BACKUP_MANIFEST_MISSING', '备份包缺少 manifest.json');
    const manifest = parseManifest(manifestBuf);

    const contentEntries = new Map();
    for (const [name, data] of entries) {
      if (name === ENTRY.MANIFEST) continue;
      if (!isAllowedEntryName(name)) throw new BackupError('BACKUP_UNEXPECTED_ENTRY', `备份包含不允许的条目：${name}`);
      contentEntries.set(name, data);
    }
    const listed = Object.keys(manifest.files);
    for (const name of listed) {
      if (name === ENTRY.MANIFEST || !isAllowedEntryName(name)) throw new BackupError('BACKUP_MANIFEST_INVALID', `manifest.files 含非法条目：${name}`);
      const expected = manifest.files[name];
      if (typeof expected !== 'string' || !/^[0-9a-f]{64}$/i.test(expected)) {
        throw new BackupError('BACKUP_MANIFEST_INVALID', `manifest.files 中 ${name} 的校验和格式无效`);
      }
      if (!contentEntries.has(name)) throw new BackupError('BACKUP_CHECKSUM_MISMATCH', `备份缺少条目：${name}`);
      const actual = sha256(contentEntries.get(name));
      if (actual !== expected.toLowerCase()) throw new BackupError('BACKUP_CHECKSUM_MISMATCH', `条目 ${name} 校验和不符（备份可能被修改或损坏）`);
    }
    for (const name of contentEntries.keys()) {
      if (!hasOwn(manifest.files, name)) throw new BackupError('BACKUP_MANIFEST_INVALID', `备份含未在 manifest 中登记的条目：${name}`);
    }
    for (const name of CORE_ENTRIES) {
      if (!contentEntries.has(name)) throw new BackupError('BACKUP_CORRUPT', `备份缺少必需条目：${name}`);
    }

    const settings = validateRestoredSettings(parseJsonEntry(contentEntries, ENTRY.SETTINGS), {
      includeSecrets: manifest.includeSecrets,
      currentSettings: currentSettings()
    });
    const skills = normalizeSkillsBackup(parseJsonEntry(contentEntries, ENTRY.SKILLS), 'BACKUP_CORRUPT');
    const rendererData = normalizeRendererData(
      {
        conversations: parseJsonEntry(contentEntries, ENTRY.CONVERSATIONS),
        agents: parseJsonEntry(contentEntries, ENTRY.AGENTS),
        agentOverrides: parseJsonEntry(contentEntries, ENTRY.OVERRIDES)
      },
      'BACKUP_CORRUPT'
    );
    let ledger = null;
    if (contentEntries.has(ENTRY.LEDGER)) {
      ledger = validateLedgerText(contentEntries.get(ENTRY.LEDGER).toString('utf8'), 'BACKUP_CORRUPT');
    }
    const archive = [];
    for (const name of Array.from(contentEntries.keys()).filter((n) => ARCHIVE_RE.test(n)).sort()) {
      archive.push(validateArchiveText(name, contentEntries.get(name).toString('utf8'), 'BACKUP_CORRUPT'));
    }
    return {
      filePath: full,
      manifest,
      settings,
      skills,
      rendererData,
      ledger,
      archive
    };
  }

  function buildPreview(pkg) {
    const counts = summaryCounts(pkg);
    const items = [];
    items.push({
      file: ENTRY.SETTINGS,
      label: '设置',
      count: 1,
      detail: pkg.manifest.includeSecrets ? '完整设置（含密钥明文）' : '完整设置（不含 HF Token / 代理）',
      target: settingsFile,
      exists: fs.existsSync(settingsFile)
    });
    items.push({
      file: ENTRY.SKILLS,
      label: '技能库',
      count: counts.skills,
      detail: `已导入技能 ${counts.skills} 个`,
      target: skillsFile,
      exists: fs.existsSync(skillsFile)
    });
    if (pkg.ledger) {
      items.push({
        file: ENTRY.LEDGER,
        label: '编排账本',
        count: counts.ledgerOperations,
        detail: `操作记录 ${counts.ledgerOperations} 条（账本 schema v${pkg.ledger.schemaVersion}）`,
        target: ledgerFile,
        exists: fs.existsSync(ledgerFile)
      });
    }
    if (pkg.archive.length) {
      items.push({
        file: 'ledger-archive/',
        label: '账本归档',
        count: counts.archiveFiles,
        detail: `归档文件 ${counts.archiveFiles} 个 / 记录 ${counts.archiveEntries} 条`,
        target: archiveDir,
        exists: fs.existsSync(archiveDir)
      });
    }
    items.push({ file: ENTRY.CONVERSATIONS, label: '会话', count: counts.conversations, detail: `会话 ${counts.conversations} 个（写入 localStorage）` });
    items.push({ file: ENTRY.AGENTS, label: '自定义智能体', count: counts.agents, detail: `自定义智能体 ${counts.agents} 个（写入 localStorage）` });
    items.push({ file: ENTRY.OVERRIDES, label: '内置智能体调优', count: counts.agentOverrides, detail: `调优 ${counts.agentOverrides} 项（写入 localStorage）` });

    return {
      schemaVersion: pkg.manifest.schemaVersion,
      appVersion: pkg.manifest.appVersion,
      createdAt: pkg.manifest.createdAt,
      includeSecrets: pkg.manifest.includeSecrets,
      fileName: path.basename(pkg.filePath),
      items,
      counts,
      warnings: buildWarnings(pkg)
    };
  }

  // ---------- 事务式写回（设置 / 技能 / 账本 / 归档） ----------

  function writeFilesTransactional(writes) {
    if (!writes.length) return;
    const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const staged = [];
    try {
      for (const w of writes) {
        fs.mkdirSync(path.dirname(w.target), { recursive: true });
        const tmp = `${w.target}.backup-${stamp}.tmp`;
        fs.writeFileSync(tmp, w.data);
        staged.push({ target: w.target, tmp, backup: `${w.target}.backup-${stamp}.bak`, movedOld: false, committed: false });
      }
    } catch (err) {
      for (const s of staged) {
        try { if (fs.existsSync(s.tmp)) fs.unlinkSync(s.tmp); } catch { /* 忽略 */ }
      }
      throw new BackupError('BACKUP_WRITE_FAILED', `写入恢复临时文件失败，未改动任何现有文件：${(err && err.message) || err}`);
    }

    const done = [];
    try {
      for (const s of staged) {
        if (fs.existsSync(s.target)) {
          fs.renameSync(s.target, s.backup);
          s.movedOld = true;
        }
        fs.renameSync(s.tmp, s.target);
        s.committed = true;
        done.push(s);
      }
    } catch (err) {
      // 回滚所有已替换文件与已挪走的旧文件（逆序）
      for (let i = done.length - 1; i >= 0; i--) {
        const s = done[i];
        try { if (s.committed && fs.existsSync(s.target)) fs.unlinkSync(s.target); } catch { /* 忽略 */ }
        try { if (s.movedOld && fs.existsSync(s.backup)) fs.renameSync(s.backup, s.target); } catch { /* 忽略 */ }
      }
      for (const s of staged) {
        if (!done.includes(s) && s.movedOld && fs.existsSync(s.backup)) {
          try { fs.renameSync(s.backup, s.target); } catch { /* 忽略 */ }
        }
      }
      for (const s of staged) {
        try { if (fs.existsSync(s.tmp)) fs.unlinkSync(s.tmp); } catch { /* 忽略 */ }
      }
      throw new BackupError('BACKUP_WRITE_FAILED', `写入恢复文件失败，已回滚：${(err && err.message) || err}`);
    }
    for (const s of staged) {
      try { if (s.movedOld && fs.existsSync(s.backup)) fs.unlinkSync(s.backup); } catch { /* 忽略 */ }
    }
  }

  function preview(filePath) {
    try {
      const pkg = loadAndValidate(filePath);
      return { ok: true, preview: buildPreview(pkg) };
    } catch (err) {
      return failure(err);
    }
  }

  function importBackup(filePath) {
    try {
      const pkg = loadAndValidate(filePath);
      const previewInfo = buildPreview(pkg);
      const writes = [];
      writes.push({ target: settingsFile, data: Buffer.from(JSON.stringify(pkg.settings, null, 2), 'utf8') });
      writes.push({ target: skillsFile, data: Buffer.from(JSON.stringify(pkg.skills, null, 2), 'utf8') });
      if (pkg.ledger) writes.push({ target: ledgerFile, data: Buffer.from(pkg.ledger.text, 'utf8') });
      for (const a of pkg.archive) {
        const month = ARCHIVE_RE.exec(a.name)[1];
        writes.push({ target: path.join(archiveDir, `${month}.jsonl`), data: Buffer.from(a.text, 'utf8') });
      }
      writeFilesTransactional(writes);
      return {
        ok: true,
        schemaVersion: pkg.manifest.schemaVersion,
        appVersion: pkg.manifest.appVersion,
        createdAt: pkg.manifest.createdAt,
        includeSecrets: pkg.manifest.includeSecrets,
        settings: pkg.settings,
        rendererData: pkg.rendererData,
        settingsRestored: true,
        skillsRestored: true,
        ledgerRestored: !!pkg.ledger,
        archiveRestored: pkg.archive.length,
        summary: previewInfo.counts,
        items: previewInfo.items,
        warnings: previewInfo.warnings
      };
    } catch (err) {
      return failure(err);
    }
  }

  return {
    userDataDir,
    settingsFile,
    skillsFile,
    ledgerFile,
    archiveDir,
    exportBackup,
    preview,
    importBackup
  };
}

module.exports = {
  createBackupService,
  BackupError,
  BACKUP_SCHEMA_VERSION,
  SECRET_SETTING_KEYS,
  ENTRY,
  // 测试可复用的底层工具
  _internal: { crc32, buildZip, readZip, parseManifest, validateRestoredSettings, validateLedgerText, validateArchiveText, normalizeSkillsBackup, normalizeRendererData }
};
