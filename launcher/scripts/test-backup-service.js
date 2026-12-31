'use strict';
/**
 * v4.8.0 P7 一键备份 / 恢复 · 单元测试（纯 Node，无 Electron 依赖）
 *
 * 覆盖：
 *   A. 导出格式、manifest、SHA256、默认剔除 hfToken/代理凭据、显式 includeSecrets 才写入、源数据损坏拒绝
 *   B. 预览只读不改文件；未知 schemaVersion / 校验和不符 / 缺 manifest / 密钥泄漏 / 路径穿越 / 非法结构整包拒绝
 *   C. 导出→清空→导入回环（设置/技能/账本/归档/会话/智能体逐项比对）；无密钥备份保留本机密钥；事务失败不改现有文件
 *   D. 最小 ZIP 读写底层（round-trip、CRC 校验、不安全路径）
 *
 * 用法：node scripts/test-backup-service.js [--out=../qa-results/v4.8.0/arch-p7/backup-unit.json]
 */
const assert = require('assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { createBackupService, _internal, BACKUP_SCHEMA_VERSION, ENTRY } = require('../src/main/backup-service.js');
const { DEFAULT_SETTINGS, validateSettingsPatch } = require('../src/main/settings-store.js');
const { Orchestrator, OP_STATUS, digestOf } = require('../src/shared/agent-orchestrator.js');

const argOut = process.argv.find((a) => a.startsWith('--out='));
const OUT_FILE = argOut ? path.resolve(argOut.slice('--out='.length)) : '';
const NOW = Date.parse('2026-12-31T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-backup-p7-'));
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
function freshDir(name) {
  seq += 1;
  const dir = path.join(tmpRoot, `${String(seq).padStart(2, '0')}-${name.replace(/[^a-zA-Z0-9_-]/g, '_')}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeRecord(id, status, updatedAt) {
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
    meta: {}
  };
}

function sampleSettings(overrides = {}) {
  const proxy = 'http://backup-user:backup-pass@127.0.0.1:7890';
  return {
    ...DEFAULT_SETTINGS,
    port: 9937,
    modelsDir: 'D:\\models-demo',
    llamaExe: 'D:\\llama-demo\\llama-server.exe',
    systemPrompt: '备份测试系统提示',
    theme: 'dark',
    ctxSize: 32768,
    hfToken: 'hf_secret_backup_token_123',
    hfProxy: proxy,
    netProxy: proxy,
    ...overrides
  };
}

const sampleSkill = {
  id: 'skill-backup-1',
  name: '备份测试技能',
  description: '用于 P7 备份单测的技能',
  category: 'study',
  prompt: '这是一段用于备份恢复测试的技能提示词内容。'
};

const sampleRendererData = {
  conversations: [
    { id: 'conv-1', title: '备份回环会话', messages: [{ role: 'user', content: '你好' }], updatedAt: NOW },
    { id: 'conv-2', title: '第二个会话', messages: [], updatedAt: NOW + 1 }
  ],
  agents: [
    { id: 'agent-1', name: '备份测试智能体', prompt: '你是备份测试助手', icon: 'spark' },
    { id: 'agent-2', name: '第二个智能体', prompt: '第二个提示词', icon: 'book' }
  ],
  agentOverrides: { general: { temperature: 0.4 }, writer: { temperature: 0.8, maxTokens: 1024 } }
};

function seedUserData(dir, { settings, skills, ledger, archive } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings || sampleSettings(), null, 2), 'utf8');
  fs.writeFileSync(path.join(dir, 'skills.json'), JSON.stringify(skills || { version: 1, imported: [sampleSkill] }, null, 2), 'utf8');
  if (ledger !== null) {
    const ops = ledger || {
      old: makeRecord('old', OP_STATUS.VERIFIED, NOW - 2 * DAY),
      wait: makeRecord('wait', OP_STATUS.HANDOFF, NOW - DAY)
    };
    fs.writeFileSync(path.join(dir, 'orchestrator-ledger.json'), JSON.stringify({ schemaVersion: 2, version: 1, operations: ops }, null, 2), 'utf8');
  }
  if (archive !== null) {
    const arch = archive || {
      '2026-11.jsonl': `${JSON.stringify({ archiveVersion: 1, archivedAt: NOW - 20 * DAY, trigger: 'recover', operationId: 'arch-1', status: 'verified', updatedAt: NOW - 30 * DAY, operation: makeRecord('arch-1', OP_STATUS.VERIFIED, NOW - 30 * DAY) })}\n`
    };
    const archDir = path.join(dir, 'ledger-archive');
    fs.mkdirSync(archDir, { recursive: true });
    for (const [name, text] of Object.entries(arch)) fs.writeFileSync(path.join(archDir, name), text, 'utf8');
  }
}

function newService(dir, opts = {}) {
  return createBackupService({
    userDataDir: dir,
    appVersion: '4.8.0',
    now: opts.now || (() => NOW),
    getSettings: opts.getSettings
  });
}

function snapshotDir(dir) {
  const out = {};
  if (!fs.existsSync(dir)) return out;
  function walk(rel) {
    const full = rel ? path.join(dir, rel) : dir;
    for (const ent of fs.readdirSync(full, { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      const childFull = path.join(full, ent.name);
      if (ent.isDirectory()) walk(r);
      else if (ent.isFile()) out[r] = sha256(fs.readFileSync(childFull));
    }
  }
  walk('');
  return out;
}

function readEntries(filePath) {
  return _internal.readZip(fs.readFileSync(filePath));
}

function rewriteZip(srcPath, destPath, mutate) {
  const map = _internal.readZip(fs.readFileSync(srcPath));
  mutate(map);
  const entries = Array.from(map.entries()).map(([name, data]) => ({ name, data }));
  fs.writeFileSync(destPath, _internal.buildZip(entries, { now: NOW }));
  return destPath;
}

function parseJson(buf) {
  return JSON.parse(buf.toString('utf8'));
}

function setEntryJson(map, name, value) {
  map.set(name, Buffer.from(JSON.stringify(value, null, 2), 'utf8'));
}

function syncManifestChecksum(map, name) {
  const m = parseJson(map.get(ENTRY.MANIFEST));
  m.files[name] = sha256(map.get(name));
  setEntryJson(map, ENTRY.MANIFEST, m);
}

function makeCustomZip(destPath, { settings, skills, conversations, agents, overrides, ledger, archives, schemaVersion = 1, includeSecrets = false, filesTransform } = {}) {
  const base = {
    [ENTRY.SETTINGS]: settings === undefined ? { theme: 'light' } : settings,
    [ENTRY.SKILLS]: skills === undefined ? { version: 1, imported: [] } : skills,
    [ENTRY.CONVERSATIONS]: conversations === undefined ? [] : conversations,
    [ENTRY.AGENTS]: agents === undefined ? [] : agents,
    [ENTRY.OVERRIDES]: overrides === undefined ? {} : overrides
  };
  if (ledger !== undefined && ledger !== null) base[ENTRY.LEDGER] = ledger;
  if (archives) for (const [n, t] of Object.entries(archives)) base[`ledger-archive/${n}`] = t;
  const map = new Map();
  const files = {};
  for (const [name, value] of Object.entries(base)) {
    const buf = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf8');
    map.set(name, buf);
    files[name] = sha256(buf);
  }
  if (typeof filesTransform === 'function') filesTransform(files, map);
  const manifest = { schemaVersion, appVersion: '4.8.0', createdAt: new Date(NOW).toISOString(), includeSecrets, files };
  const entries = [{ name: ENTRY.MANIFEST, data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') }, ...Array.from(map.entries()).map(([name, data]) => ({ name, data }))];
  fs.writeFileSync(destPath, _internal.buildZip(entries, { now: NOW }));
  return destPath;
}

(async () => {
  // =====================================================================
  suite('A. 导出格式、manifest 与敏感字段');
  // =====================================================================

  await test('A1 默认导出：zip 含 manifest/设置/技能/会话/智能体/账本/归档，且 settings.json 已剔除 hfToken 与代理凭据', async () => {
    const dir = freshDir('a1');
    seedUserData(dir);
    const svc = newService(dir);
    const dest = path.join(dir, 'out', 'backup.zip');
    const res = svc.exportBackup({ destPath: dest, rendererData: sampleRendererData });
    assert.strictEqual(res.ok, true, JSON.stringify(res));
    assert.strictEqual(res.includeSecrets, false);
    assert.ok(fs.existsSync(dest));
    const map = readEntries(dest);
    assert.deepStrictEqual(Array.from(map.keys()).sort(), [
      ENTRY.MANIFEST,
      ENTRY.SETTINGS,
      ENTRY.SKILLS,
      ENTRY.CONVERSATIONS,
      ENTRY.AGENTS,
      ENTRY.OVERRIDES,
      ENTRY.LEDGER,
      'ledger-archive/2026-11.jsonl'
    ].sort());
    const manifest = parseJson(map.get(ENTRY.MANIFEST));
    assert.deepStrictEqual(Object.keys(manifest).sort(), ['appVersion', 'createdAt', 'files', 'includeSecrets', 'schemaVersion']);
    assert.strictEqual(manifest.schemaVersion, BACKUP_SCHEMA_VERSION);
    assert.strictEqual(manifest.appVersion, '4.8.0');
    assert.strictEqual(manifest.createdAt, new Date(NOW).toISOString());
    assert.strictEqual(manifest.includeSecrets, false);
    for (const [name, buf] of map.entries()) {
      if (name === ENTRY.MANIFEST) continue;
      assert.strictEqual(manifest.files[name], sha256(buf), `manifest sha256 ${name}`);
    }
    assert.strictEqual(manifest.files[ENTRY.MANIFEST], undefined);
    const settings = parseJson(map.get(ENTRY.SETTINGS));
    assert.strictEqual('hfToken' in settings, false);
    assert.strictEqual('hfProxy' in settings, false);
    assert.strictEqual('netProxy' in settings, false);
    assert.strictEqual(settings.port, 9937);
    assert.strictEqual(settings.systemPrompt, '备份测试系统提示');
    assert.strictEqual(parseJson(map.get(ENTRY.SKILLS)).imported[0].name, '备份测试技能');
    assert.deepStrictEqual(parseJson(map.get(ENTRY.CONVERSATIONS)), sampleRendererData.conversations);
    assert.deepStrictEqual(parseJson(map.get(ENTRY.AGENTS)), sampleRendererData.agents);
    assert.deepStrictEqual(parseJson(map.get(ENTRY.OVERRIDES)), sampleRendererData.agentOverrides);
    assert.strictEqual(res.counts.conversations, 2);
    assert.strictEqual(res.counts.agents, 2);
    assert.strictEqual(res.counts.agentOverrides, 2);
    assert.strictEqual(res.counts.skills, 1);
    assert.strictEqual(res.counts.ledgerOperations, 2);
    assert.strictEqual(res.counts.archiveFiles, 1);
    assert.strictEqual(res.counts.archiveEntries, 1);
    return '默认剔除密钥，8 个条目校验和全部一致';
  });

  await test('A2 显式 includeSecrets:true 才写入 hfToken/代理，manifest 标注 includeSecrets=true', async () => {
    const dir = freshDir('a2');
    seedUserData(dir);
    const svc = newService(dir);
    const dest = path.join(dir, 'secret-backup.zip');
    const res = svc.exportBackup({ destPath: dest, includeSecrets: true, rendererData: sampleRendererData });
    assert.strictEqual(res.ok, true, JSON.stringify(res));
    assert.strictEqual(res.includeSecrets, true);
    assert.ok(res.warnings.some((w) => w.includes('明文')));
    const map = readEntries(dest);
    const manifest = parseJson(map.get(ENTRY.MANIFEST));
    assert.strictEqual(manifest.includeSecrets, true);
    const settings = parseJson(map.get(ENTRY.SETTINGS));
    assert.strictEqual(settings.hfToken, 'hf_secret_backup_token_123');
    assert.strictEqual(settings.hfProxy, 'http://backup-user:backup-pass@127.0.0.1:7890');
    assert.strictEqual(settings.netProxy, 'http://backup-user:backup-pass@127.0.0.1:7890');
    return 'includeSecrets=true 写入密钥并标注';
  });

  await test('A3 本机技能库 / 账本损坏时拒绝导出，不生成 zip', async () => {
    const d1 = freshDir('a3-skills');
    seedUserData(d1, { skills: { version: 1, imported: [{ id: 'bad', name: '缺提示词' }] } });
    const out1 = path.join(d1, 'nope.zip');
    const r1 = newService(d1).exportBackup({ destPath: out1, rendererData: sampleRendererData });
    assert.strictEqual(r1.ok, false);
    assert.strictEqual(r1.error.code, 'BACKUP_SOURCE_INVALID');
    assert.strictEqual(fs.existsSync(out1), false);

    const d2 = freshDir('a3-ledger');
    seedUserData(d2);
    fs.writeFileSync(path.join(d2, 'orchestrator-ledger.json'), '{broken json', 'utf8');
    const out2 = path.join(d2, 'nope.zip');
    const r2 = newService(d2).exportBackup({ destPath: out2, rendererData: sampleRendererData });
    assert.strictEqual(r2.ok, false);
    assert.strictEqual(r2.error.code, 'BACKUP_SOURCE_INVALID');
    assert.strictEqual(fs.existsSync(out2), false);
    return '源技能/账本损坏 → BACKUP_SOURCE_INVALID 且无产物';
  });

  await test('A4 导出参数校验：缺保存路径 / 相对路径 / 目录 / rendererData 非法', async () => {
    const dir = freshDir('a4');
    seedUserData(dir);
    const svc = newService(dir);
    let r = svc.exportBackup({ rendererData: sampleRendererData });
    assert.strictEqual(r.error.code, 'BACKUP_DEST_REQUIRED');
    r = svc.exportBackup({ destPath: 'relative\\a.zip', rendererData: sampleRendererData });
    assert.strictEqual(r.error.code, 'BACKUP_DEST_INVALID');
    r = svc.exportBackup({ destPath: dir, rendererData: sampleRendererData });
    assert.strictEqual(r.error.code, 'BACKUP_DEST_INVALID');
    const dest = path.join(dir, 'x.zip');
    r = svc.exportBackup({ destPath: dest, rendererData: { conversations: 'not-array', agents: [], agentOverrides: {} } });
    assert.strictEqual(r.error.code, 'BACKUP_RENDERER_DATA_INVALID');
    r = svc.exportBackup({ destPath: dest });
    assert.strictEqual(r.error.code, 'BACKUP_RENDERER_DATA_INVALID');
    assert.strictEqual(fs.existsSync(dest), false);
    return '4 类非法导出参数均被拒绝';
  });

  // =====================================================================
  suite('B. 预览只读与整包拒绝');
  // =====================================================================

  let validBackupPath = '';
  let validUserDir = '';

  await test('B0 准备标准备份包并确认 preview 返回条目/条数/提示且不修改任何文件', async () => {
    validUserDir = freshDir('b0-user');
    seedUserData(validUserDir);
    const svc = newService(validUserDir);
    validBackupPath = path.join(freshDir('b0-pkg'), 'valid.zip');
    const exp = svc.exportBackup({ destPath: validBackupPath, rendererData: sampleRendererData });
    assert.strictEqual(exp.ok, true, JSON.stringify(exp));
    const before = snapshotDir(validUserDir);
    const pv = svc.preview(validBackupPath);
    assert.strictEqual(pv.ok, true, JSON.stringify(pv));
    assert.strictEqual(pv.preview.schemaVersion, 1);
    assert.strictEqual(pv.preview.includeSecrets, false);
    assert.strictEqual(pv.preview.counts.conversations, 2);
    assert.strictEqual(pv.preview.counts.agents, 2);
    assert.strictEqual(pv.preview.counts.agentOverrides, 2);
    assert.strictEqual(pv.preview.counts.skills, 1);
    assert.strictEqual(pv.preview.counts.ledgerOperations, 2);
    assert.strictEqual(pv.preview.counts.archiveFiles, 1);
    const files = pv.preview.items.map((i) => i.file);
    for (const f of [ENTRY.SETTINGS, ENTRY.SKILLS, ENTRY.LEDGER, 'ledger-archive/', ENTRY.CONVERSATIONS, ENTRY.AGENTS, ENTRY.OVERRIDES]) {
      assert.ok(files.includes(f), `preview item ${f}`);
    }
    const settingsItem = pv.preview.items.find((i) => i.file === ENTRY.SETTINGS);
    assert.strictEqual(settingsItem.exists, true);
    assert.ok(settingsItem.detail.includes('不含 HF Token'));
    assert.ok(pv.preview.warnings.some((w) => w.includes('保留本机当前值')));
    assert.deepStrictEqual(snapshotDir(validUserDir), before);
    return 'preview 7 类条目不落盘、不改文件';
  });

  await test('B1 找不到备份文件 → BACKUP_NOT_FOUND；非 zip → BACKUP_NOT_ZIP', async () => {
    const dir = freshDir('b1');
    seedUserData(dir);
    const svc = newService(dir);
    let r = svc.preview(path.join(dir, 'missing.zip'));
    assert.strictEqual(r.error.code, 'BACKUP_NOT_FOUND');
    const txt = path.join(dir, 'not-zip.zip');
    fs.writeFileSync(txt, 'hello not zip', 'utf8');
    r = svc.preview(txt);
    assert.strictEqual(r.error.code, 'BACKUP_NOT_ZIP');
    r = svc.importBackup(txt);
    assert.strictEqual(r.error.code, 'BACKUP_NOT_ZIP');
    return '缺失/非 zip 拒绝';
  });

  await test('B2 未知 schemaVersion → BACKUP_SCHEMA_UNSUPPORTED，import 不改任何文件', async () => {
    const dir = freshDir('b2');
    seedUserData(dir);
    const svc = newService(dir);
    const bad = path.join(dir, 'future.zip');
    rewriteZip(validBackupPath, bad, (map) => {
      const m = parseJson(map.get(ENTRY.MANIFEST));
      m.schemaVersion = 999;
      setEntryJson(map, ENTRY.MANIFEST, m);
    });
    const before = snapshotDir(dir);
    let r = svc.preview(bad);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error.code, 'BACKUP_SCHEMA_UNSUPPORTED');
    r = svc.importBackup(bad);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error.code, 'BACKUP_SCHEMA_UNSUPPORTED');
    assert.deepStrictEqual(snapshotDir(dir), before);
    return 'schemaVersion=999 整包拒绝，文件逐字节不变';
  });

  await test('B3 校验和不符（篡改 settings.json 内容但 manifest 未更新）→ BACKUP_CHECKSUM_MISMATCH，整包拒绝', async () => {
    const dir = freshDir('b3');
    seedUserData(dir);
    const svc = newService(dir);
    const bad = path.join(dir, 'tampered.zip');
    rewriteZip(validBackupPath, bad, (map) => {
      const s = parseJson(map.get(ENTRY.SETTINGS));
      s.theme = 'light';
      setEntryJson(map, ENTRY.SETTINGS, s);
    });
    const before = snapshotDir(dir);
    let r = svc.preview(bad);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error.code, 'BACKUP_CHECKSUM_MISMATCH');
    assert.ok(r.error.message.includes('settings.json'));
    r = svc.importBackup(bad);
    assert.strictEqual(r.error.code, 'BACKUP_CHECKSUM_MISMATCH');
    assert.deepStrictEqual(snapshotDir(dir), before);
    return '校验和不符 → BACKUP_CHECKSUM_MISMATCH，无写入';
  });

  await test('B4 缺少 manifest.json / 缺少必需条目 / 含未登记条目 → 拒绝', async () => {
    const dir = freshDir('b4');
    seedUserData(dir);
    const svc = newService(dir);
    const before = snapshotDir(dir);

    const noManifest = path.join(freshDir('b4-pkgs'), 'no-manifest.zip');
    rewriteZip(validBackupPath, noManifest, (map) => map.delete(ENTRY.MANIFEST));
    let r = svc.preview(noManifest);
    assert.strictEqual(r.error.code, 'BACKUP_MANIFEST_MISSING');

    const missingCore = path.join(freshDir('b4-pkgs'), 'missing-core.zip');
    rewriteZip(validBackupPath, missingCore, (map) => {
      map.delete(ENTRY.CONVERSATIONS);
      const m = parseJson(map.get(ENTRY.MANIFEST));
      delete m.files[ENTRY.CONVERSATIONS];
      setEntryJson(map, ENTRY.MANIFEST, m);
    });
    r = svc.preview(missingCore);
    assert.strictEqual(r.error.code, 'BACKUP_CORRUPT');
    assert.ok(r.error.message.includes('conversations.json'));

    const extra = path.join(freshDir('b4-pkgs'), 'extra.zip');
    rewriteZip(validBackupPath, extra, (map) => {
      map.set('evil.txt', Buffer.from('evil', 'utf8'));
      syncManifestChecksum(map, 'evil.txt');
    });
    r = svc.preview(extra);
    assert.strictEqual(r.error.code, 'BACKUP_UNEXPECTED_ENTRY');
    assert.deepStrictEqual(snapshotDir(dir), before);
    return '缺 manifest / 缺核心条目 / 未登记条目均拒绝';
  });

  await test('B5 manifest 声明 includeSecrets:false 但 settings 实际含 hfToken（即使校验和匹配）→ BACKUP_MANIFEST_INVALID', async () => {
    const dir = freshDir('b5');
    seedUserData(dir);
    const svc = newService(dir);
    const bad = path.join(dir, 'leak.zip');
    rewriteZip(validBackupPath, bad, (map) => {
      const s = parseJson(map.get(ENTRY.SETTINGS));
      s.hfToken = 'hf_leaked';
      setEntryJson(map, ENTRY.SETTINGS, s);
      syncManifestChecksum(map, ENTRY.SETTINGS);
    });
    const before = snapshotDir(dir);
    const r = svc.importBackup(bad);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error.code, 'BACKUP_MANIFEST_INVALID');
    assert.ok(r.error.message.includes('hfToken'));
    assert.deepStrictEqual(snapshotDir(dir), before);
    return 'manifest 与敏感字段矛盾时拒绝';
  });

  await test('B6 路径穿越条目 → 打包/读取均拒绝 BACKUP_UNSAFE_ENTRY', async () => {
    assert.throws(() => _internal.buildZip([{ name: '../evil.json', data: Buffer.from('x') }]), (e) => e.code === 'BACKUP_UNSAFE_ENTRY');
    assert.throws(() => _internal.buildZip([{ name: '/abs.json', data: Buffer.from('x') }]), (e) => e.code === 'BACKUP_UNSAFE_ENTRY');
    assert.throws(() => _internal.buildZip([{ name: 'C:\\evil.json', data: Buffer.from('x') }]), (e) => e.code === 'BACKUP_UNSAFE_ENTRY');
    // 将有效包里归档条目的名字原地替换为等长 `../aaa...`，验证读取阶段也会拦截
    const dir = freshDir('b6');
    seedUserData(dir);
    const svc = newService(dir);
    const raw = fs.readFileSync(validBackupPath);
    const oldName = Buffer.from('ledger-archive/2026-11.jsonl', 'utf8');
    const newName = Buffer.from(`../${'a'.repeat(oldName.length - 3)}`, 'utf8');
    assert.strictEqual(newName.length, oldName.length);
    const badBuf = Buffer.from(raw);
    let idx = 0;
    let replaced = 0;
    while ((idx = badBuf.indexOf(oldName, idx)) !== -1) {
      newName.copy(badBuf, idx);
      replaced += 1;
      idx += oldName.length;
    }
    assert.ok(replaced >= 2, 'local + central 两处文件名');
    const badPath = path.join(dir, 'traversal.zip');
    fs.writeFileSync(badPath, badBuf);
    const r = svc.preview(badPath);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error.code, 'BACKUP_UNSAFE_ENTRY');
    return 'buildZip 与 readZip 双层拒绝不安全路径';
  });

  await test('B7 非法设置（端口越界 / 未知字段 / 空自定义加速源）与非法技能/账本/归档/会话结构 → BACKUP_CORRUPT', async () => {
    const dir = freshDir('b7');
    seedUserData(dir);
    const svc = newService(dir);
    const before = snapshotDir(dir);
    const pkgs = freshDir('b7-pkgs');
    const cases = [];
    const badPort = path.join(pkgs, 'bad-port.zip');
    rewriteZip(validBackupPath, badPort, (map) => {
      const s = parseJson(map.get(ENTRY.SETTINGS));
      s.port = 80;
      setEntryJson(map, ENTRY.SETTINGS, s);
      syncManifestChecksum(map, ENTRY.SETTINGS);
    });
    cases.push([badPort, '端口']);
    const unknownKey = path.join(pkgs, 'unknown-key.zip');
    rewriteZip(validBackupPath, unknownKey, (map) => {
      const s = parseJson(map.get(ENTRY.SETTINGS));
      s.evilSetting = true;
      setEntryJson(map, ENTRY.SETTINGS, s);
      syncManifestChecksum(map, ENTRY.SETTINGS);
    });
    cases.push([unknownKey, '未知设置项']);
    const emptyCustom = path.join(pkgs, 'empty-custom.zip');
    rewriteZip(validBackupPath, emptyCustom, (map) => {
      const s = parseJson(map.get(ENTRY.SETTINGS));
      s.engineDownloadSource = 'custom';
      s.engineCustomSources = [];
      s.engineCustomSource = '';
      setEntryJson(map, ENTRY.SETTINGS, s);
      syncManifestChecksum(map, ENTRY.SETTINGS);
    });
    cases.push([emptyCustom, '自定义加速源']);
    const badSkill = path.join(pkgs, 'bad-skill.zip');
    rewriteZip(validBackupPath, badSkill, (map) => {
      setEntryJson(map, ENTRY.SKILLS, { version: 1, imported: [{ id: 'x', name: '坏技能', prompt: '短' }] });
      syncManifestChecksum(map, ENTRY.SKILLS);
    });
    cases.push([badSkill, '技能']);
    const badLedger = path.join(pkgs, 'bad-ledger.zip');
    rewriteZip(validBackupPath, badLedger, (map) => {
      setEntryJson(map, ENTRY.LEDGER, { schemaVersion: 2, version: 1, operations: { x: { operationId: 'x' } } });
      syncManifestChecksum(map, ENTRY.LEDGER);
    });
    cases.push([badLedger, '账本']);
    const badLedgerVersion = path.join(pkgs, 'bad-ledger-version.zip');
    rewriteZip(validBackupPath, badLedgerVersion, (map) => {
      setEntryJson(map, ENTRY.LEDGER, { schemaVersion: 3, version: 1, operations: {} });
      syncManifestChecksum(map, ENTRY.LEDGER);
    });
    cases.push([badLedgerVersion, '账本版本']);
    const badArchive = path.join(pkgs, 'bad-archive.zip');
    rewriteZip(validBackupPath, badArchive, (map) => {
      map.set('ledger-archive/2026-11.jsonl', Buffer.from('{not json}\n', 'utf8'));
      syncManifestChecksum(map, 'ledger-archive/2026-11.jsonl');
    });
    cases.push([badArchive, '归档']);
    const badConv = path.join(pkgs, 'bad-conv.zip');
    rewriteZip(validBackupPath, badConv, (map) => {
      setEntryJson(map, ENTRY.CONVERSATIONS, { not: 'array' });
      syncManifestChecksum(map, ENTRY.CONVERSATIONS);
    });
    cases.push([badConv, 'conversations']);
    const badAgents = path.join(pkgs, 'bad-agents.zip');
    rewriteZip(validBackupPath, badAgents, (map) => {
      setEntryJson(map, ENTRY.AGENTS, 'oops');
      syncManifestChecksum(map, ENTRY.AGENTS);
    });
    cases.push([badAgents, 'agents']);
    const badOverrides = path.join(pkgs, 'bad-overrides.zip');
    rewriteZip(validBackupPath, badOverrides, (map) => {
      setEntryJson(map, ENTRY.OVERRIDES, []);
      syncManifestChecksum(map, ENTRY.OVERRIDES);
    });
    cases.push([badOverrides, 'agentOverrides']);
    for (const [p, label] of cases) {
      const r = svc.importBackup(p);
      assert.strictEqual(r.ok, false, `${label} 应被拒绝`);
      assert.strictEqual(r.error.code, 'BACKUP_CORRUPT', `${label} code=${r.error.code} ${r.error.message}`);
    }
    assert.deepStrictEqual(snapshotDir(dir), before);
    return `${cases.length} 类非法结构全部 BACKUP_CORRUPT，未改任何文件`;
  });

  await test('B8 旧版账本（v1 兼容格式）可作为备份条目通过校验，但结构非法字段仍拒绝', async () => {
    const dir = freshDir('b8');
    seedUserData(dir);
    const svc = newService(dir);
    const legacyLedger = { version: 1, operations: { old: makeRecord('old', OP_STATUS.VERIFIED, NOW - DAY) } };
    const p = makeCustomZip(path.join(dir, 'legacy-ledger.zip'), { settings: { theme: 'light' }, ledger: legacyLedger, includeSecrets: false });
    const pv = svc.preview(p);
    assert.strictEqual(pv.ok, true, JSON.stringify(pv));
    assert.strictEqual(pv.preview.counts.ledgerOperations, 1);
    assert.ok(pv.preview.items.find((i) => i.file === ENTRY.LEDGER).detail.includes('schema v1'));
    const r = svc.importBackup(p);
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'orchestrator-ledger.json'), 'utf8'));
    assert.strictEqual(saved.version, 1);
    assert.strictEqual(saved.schemaVersion, undefined);
    return 'v1 兼容账本可预览/导入，原样写回由加载器迁移';
  });

  // =====================================================================
  suite('C. 导入回写、敏感字段与事务');
  // =====================================================================

  await test('C1 导出→清空→导入完整回环：设置/技能/账本/归档逐项恢复，rendererData 原样返回', async () => {
    const dir = freshDir('c1');
    seedUserData(dir);
    const svc = newService(dir);
    const pkg = path.join(dir, 'roundtrip.zip');
    const exp = svc.exportBackup({ destPath: pkg, rendererData: sampleRendererData });
    assert.strictEqual(exp.ok, true, JSON.stringify(exp));

    // 清空：设置换默认、技能清空、账本删除、归档删除、写入其他本地归档验证不被删除
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ ...DEFAULT_SETTINGS, port: 9999, theme: 'light' }, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, 'skills.json'), JSON.stringify({ version: 1, imported: [] }, null, 2), 'utf8');
    fs.rmSync(path.join(dir, 'orchestrator-ledger.json'));
    fs.rmSync(path.join(dir, 'ledger-archive'), { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, 'ledger-archive'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'ledger-archive', '2026-10.jsonl'), '{"archiveVersion":1,"keep":true}\n', 'utf8');

    const pv = svc.preview(pkg);
    assert.strictEqual(pv.ok, true, JSON.stringify(pv));
    const beforeImport = snapshotDir(dir);
    assert.ok(beforeImport['settings.json']);

    const res = svc.importBackup(pkg);
    assert.strictEqual(res.ok, true, JSON.stringify(res));
    assert.strictEqual(res.settingsRestored, true);
    assert.strictEqual(res.skillsRestored, true);
    assert.strictEqual(res.ledgerRestored, true);
    assert.strictEqual(res.archiveRestored, 1);
    const restoredSettings = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
    assert.strictEqual(restoredSettings.port, 9937);
    assert.strictEqual(restoredSettings.theme, 'dark');
    assert.strictEqual(restoredSettings.systemPrompt, '备份测试系统提示');
    assert.strictEqual(restoredSettings.ctxSize, 32768);
    // 默认备份不含密钥：恢复保留本机当前值（清空后本机为默认空串）
    assert.strictEqual(restoredSettings.hfToken, '');
    assert.strictEqual(restoredSettings.netProxy, '');
    const restoredSkills = JSON.parse(fs.readFileSync(path.join(dir, 'skills.json'), 'utf8'));
    assert.strictEqual(restoredSkills.version, 1);
    assert.strictEqual(restoredSkills.imported.length, 1);
    assert.strictEqual(restoredSkills.imported[0].id, 'skill-backup-1');
    assert.strictEqual(restoredSkills.imported[0].name, '备份测试技能');
    const restoredLedger = JSON.parse(fs.readFileSync(path.join(dir, 'orchestrator-ledger.json'), 'utf8'));
    assert.strictEqual(restoredLedger.schemaVersion, 2);
    assert.deepStrictEqual(Object.keys(restoredLedger.operations).sort(), ['old', 'wait']);
    const arch = fs.readFileSync(path.join(dir, 'ledger-archive', '2026-11.jsonl'), 'utf8');
    assert.ok(arch.includes('arch-1'));
    // 备份未提及的本机额外归档文件不被删除
    assert.strictEqual(fs.existsSync(path.join(dir, 'ledger-archive', '2026-10.jsonl')), true);
    assert.deepStrictEqual(res.rendererData, sampleRendererData);
    assert.strictEqual(res.summary.conversations, 2);
    assert.strictEqual(res.summary.agents, 2);
    assert.strictEqual(res.summary.ledgerOperations, 2);
    // 恢复后的账本可被 Orchestrator 加载
    const orch = new Orchestrator({ ledgerPath: path.join(dir, 'orchestrator-ledger.json'), tools: [], now: () => NOW });
    assert.deepStrictEqual(Object.keys(orch.state.operations).sort(), ['old', 'wait']);
    return '回环：设置/技能/账本/归档/会话/智能体逐项恢复正常';
  });

  await test('C2 默认备份（不含密钥）恢复时保留本机当前 hfToken / hfProxy / netProxy', async () => {
    const exporterDir = freshDir('c2-exporter');
    seedUserData(exporterDir);
    const backup = path.join(freshDir('c2-pkg'), 'nonsecret.zip');
    assert.strictEqual(newService(exporterDir).exportBackup({ destPath: backup, rendererData: sampleRendererData }).ok, true);

    const targetDir = freshDir('c2-target');
    const localProxy = 'http://local-user:local-pass@127.0.0.1:7891';
    seedUserData(targetDir, { settings: sampleSettings({ hfToken: 'hf_local_only', hfProxy: localProxy, netProxy: localProxy, port: 9990 }) });
    const res = newService(targetDir).importBackup(backup);
    assert.strictEqual(res.ok, true, JSON.stringify(res));
    const s = JSON.parse(fs.readFileSync(path.join(targetDir, 'settings.json'), 'utf8'));
    assert.strictEqual(s.hfToken, 'hf_local_only');
    assert.strictEqual(s.hfProxy, localProxy);
    assert.strictEqual(s.netProxy, localProxy);
    assert.strictEqual(s.port, 9937);
    assert.ok(res.warnings.some((w) => w.includes('保留本机当前值')));
    return '无密钥恢复保留本机密钥，其余设置覆盖';
  });

  await test('C3 含密钥备份恢复时覆盖本机密钥为备份值', async () => {
    const exporterDir = freshDir('c3-exporter');
    seedUserData(exporterDir);
    const backup = path.join(freshDir('c3-pkg'), 'secret.zip');
    assert.strictEqual(newService(exporterDir).exportBackup({ destPath: backup, includeSecrets: true, rendererData: sampleRendererData }).ok, true);

    const targetDir = freshDir('c3-target');
    seedUserData(targetDir, { settings: sampleSettings({ hfToken: 'hf_old_local', hfProxy: '', netProxy: '' }) });
    const res = newService(targetDir).importBackup(backup);
    assert.strictEqual(res.ok, true, JSON.stringify(res));
    const s = JSON.parse(fs.readFileSync(path.join(targetDir, 'settings.json'), 'utf8'));
    assert.strictEqual(s.hfToken, 'hf_secret_backup_token_123');
    assert.strictEqual(s.netProxy, 'http://backup-user:backup-pass@127.0.0.1:7890');
    return '含密钥备份覆盖本机密钥';
  });

  await test('C4 备份不含账本/归档（导出时本机没有）：恢复不删除本机现有账本与归档，且提示', async () => {
    const exporterDir = freshDir('c4-exporter');
    seedUserData(exporterDir, { ledger: null, archive: null });
    const backup = path.join(freshDir('c4-pkg'), 'noledger.zip');
    const exp = newService(exporterDir).exportBackup({ destPath: backup, rendererData: sampleRendererData });
    assert.strictEqual(exp.ok, true, JSON.stringify(exp));
    const map = readEntries(backup);
    assert.strictEqual(map.has(ENTRY.LEDGER), false);
    assert.strictEqual(Array.from(map.keys()).some((k) => k.startsWith('ledger-archive/')), false);

    const targetDir = freshDir('c4-target');
    seedUserData(targetDir);
    const ledgerBefore = fs.readFileSync(path.join(targetDir, 'orchestrator-ledger.json'), 'utf8');
    const archBefore = fs.readFileSync(path.join(targetDir, 'ledger-archive', '2026-11.jsonl'), 'utf8');
    const svc = newService(targetDir);
    const pv = svc.preview(backup);
    assert.strictEqual(pv.ok, true, JSON.stringify(pv));
    assert.ok(pv.preview.warnings.some((w) => w.includes('不含编排账本')));
    const res = svc.importBackup(backup);
    assert.strictEqual(res.ok, true, JSON.stringify(res));
    assert.strictEqual(res.ledgerRestored, false);
    assert.strictEqual(fs.readFileSync(path.join(targetDir, 'orchestrator-ledger.json'), 'utf8'), ledgerBefore);
    assert.strictEqual(fs.readFileSync(path.join(targetDir, 'ledger-archive', '2026-11.jsonl'), 'utf8'), archBefore);
    return '无账本备份保留本机账本与归档';
  });

  await test('C5 导入写入失败时不改动任何现有文件（staging 失败 BACKUP_WRITE_FAILED）', async () => {
    const dir = freshDir('c5');
    seedUserData(dir);
    const svc = newService(dir);
    const pkg = path.join(dir, 'for-c5.zip');
    assert.strictEqual(svc.exportBackup({ destPath: pkg, rendererData: sampleRendererData }).ok, true);
    // 破坏归档写入路径：把 ledger-archive 目录换成普通文件，staging mkdir 失败
    fs.rmSync(path.join(dir, 'ledger-archive'), { recursive: true, force: true });
    fs.writeFileSync(path.join(dir, 'ledger-archive'), 'not a directory', 'utf8');
    const before = snapshotDir(dir);
    const res = svc.importBackup(pkg);
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.error.code, 'BACKUP_WRITE_FAILED');
    assert.deepStrictEqual(snapshotDir(dir), before);
    // 无残留临时文件
    assert.strictEqual(fs.readdirSync(dir).some((n) => n.includes('.backup-')), false);
    return 'staging 失败 BACKUP_WRITE_FAILED，现有设置/技能/账本逐字节不变';
  });

  await test('C6 恢复账本后 Orchestrator.reloadFromDisk 可热加载到恢复后的操作集合', async () => {
    const dir = freshDir('c6');
    seedUserData(dir, { ledger: { only: makeRecord('only', OP_STATUS.VERIFIED, NOW - DAY) } });
    const svc = newService(dir);
    const pkg = path.join(dir, 'c6.zip');
    assert.strictEqual(svc.exportBackup({ destPath: pkg, rendererData: sampleRendererData }).ok, true);
    const ledgerPath = path.join(dir, 'orchestrator-ledger.json');
    const orch = new Orchestrator({ ledgerPath, tools: [], now: () => NOW });
    assert.deepStrictEqual(Object.keys(orch.state.operations), ['only']);
    // 切到另一份账本再导入回来
    fs.writeFileSync(ledgerPath, JSON.stringify({ schemaVersion: 2, version: 1, operations: { other: makeRecord('other', OP_STATUS.HANDOFF, NOW - DAY) } }, null, 2), 'utf8');
    orch.reloadFromDisk();
    assert.deepStrictEqual(Object.keys(orch.state.operations), ['other']);
    const res = svc.importBackup(pkg);
    assert.strictEqual(res.ok, true, JSON.stringify(res));
    orch.reloadFromDisk();
    assert.deepStrictEqual(Object.keys(orch.state.operations), ['only']);
    return 'reloadFromDisk 加载恢复后的账本';
  });

  // =====================================================================
  suite('D. 最小 ZIP 读写底层');
  // =====================================================================

  await test('D1 buildZip/readZip 往返（含中文与二进制数据），且能处理 store(method 0)? 至少 deflate 往返正确', async () => {
    const entries = [
      { name: 'a.txt', data: Buffer.from('hello 世界 ' + 'x'.repeat(500), 'utf8') },
      { name: 'dir/中文-数据.json', data: Buffer.from(JSON.stringify({ a: 1, b: '备份' }), 'utf8') },
      { name: 'empty.bin', data: Buffer.alloc(0) }
    ];
    const zip = _internal.buildZip(entries, { now: NOW });
    const map = _internal.readZip(zip);
    assert.strictEqual(map.size, 3);
    for (const e of entries) assert.deepStrictEqual(map.get(e.name), e.data);
    return '3 条目（含中文名/空文件）往返一致';
  });

  await test('D2 CRC 被篡改 → readZip 抛 BACKUP_CORRUPT', async () => {
    const zip = _internal.buildZip([{ name: 'a.txt', data: Buffer.from('abcdefg', 'utf8') }], { now: NOW });
    const bad = Buffer.from(zip);
    // 中央目录 CRC 字段：找到 EOCD → cdOffset → 第一条中央目录记录偏移 +16；改一个字节
    const eocd = bad.length - 22;
    assert.strictEqual(bad.readUInt32LE(eocd), 0x06054b50);
    const cdOffset = bad.readUInt32LE(eocd + 16);
    assert.strictEqual(bad.readUInt32LE(cdOffset), 0x02014b50);
    const origCrc = bad.readUInt32LE(cdOffset + 16);
    bad.writeUInt32LE((origCrc ^ 0x000000ff) >>> 0, cdOffset + 16);
    assert.throws(() => _internal.readZip(bad), (e) => e.code === 'BACKUP_CORRUPT' && e.message.includes('CRC'));
    return 'CRC 不符被拒绝';
  });

  await test('D3 重复条目名 → buildZip 拒绝；空文件/非法路径拒绝', async () => {
    assert.throws(() => _internal.buildZip([{ name: 'a.txt', data: Buffer.from('1') }, { name: 'a.txt', data: Buffer.from('2') }]), (e) => e.code === 'BACKUP_ZIP_FAILED');
    assert.throws(() => _internal.buildZip([{ name: '', data: Buffer.from('1') }]), (e) => e.code === 'BACKUP_UNSAFE_ENTRY');
    assert.throws(() => _internal.buildZip([{ name: 'a//b.txt', data: Buffer.from('1') }]), (e) => e.code === 'BACKUP_UNSAFE_ENTRY');
    assert.throws(() => _internal.buildZip([]), (e) => e.code === 'BACKUP_ZIP_FAILED');
    return '重复/空名/空段/空包均拒绝';
  });

  // =====================================================================
  // 汇总
  // =====================================================================
  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.length - passed;
  console.log(`\n[backup-service P7] passed=${passed} failed=${failed} total=${results.length}`);
  if (OUT_FILE) {
    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ suite: 'backup-service-p7', generatedAt: new Date().toISOString(), node: process.version, tmpRoot, total: results.length, passed, failed, results }, null, 2), 'utf8');
  }
  if (failed > 0) process.exit(1);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
