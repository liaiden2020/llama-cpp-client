'use strict';
/**
 * v3.6.0 回归第 4 步：TC-SKILL-005 技能导入边界与拒绝（Node 级正式验证）
 * 直接加载生产模块 src/main/skill-store.js 与 src/shared/skill-pack.js，
 * 使用真实 localhost HTTP 服务 + Node 22 全局 fetch（15s 超时实测等待 15 秒）。
 * 全部写入隔离临时 userData，不触碰真实 userData / skills.json。
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const OUTDIR = path.resolve(ROOT, '..', 'qa-results', 'v3.6.0', 'skill-import');
const OUT = path.join(OUTDIR, 'tc-skill-005-unit.json');
const { createSkillStore } = require('../src/main/skill-store');
const { MAX_IMPORT_BYTES, MAX_PROMPT_CHARS } = require('../src/shared/skill-pack');
const MAX_NAME_CHARS = 24;
const MAX_DESC_CHARS = 80;

const startedAt = new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const NOTICE = '\n\n（原文过长，已截断；完整原文见来源链接。）';

const cleanupDirs = [];
const checks = [];
const observations = {};
async function check(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    checks.push({ name, status: 'passed', durationMs: Date.now() - t0, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
    console.log(`  ok  ${name}${detail ? ' — ' + (typeof detail === 'string' ? detail.slice(0, 260) : JSON.stringify(detail).slice(0, 260)) : ''}`);
  } catch (e) {
    checks.push({ name, status: 'failed', durationMs: Date.now() - t0, detail: e.message || String(e) });
    console.error(`  FAIL ${name}\n       ${e.message || e}`);
    process.exitCode = 1;
  }
}

function mkUserData(tag) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `llama-v36-skill-${tag}-`));
  cleanupDirs.push(base);
  const userData = path.join(base, 'userData');
  fs.mkdirSync(userData, { recursive: true });
  return { base, userData, storeFile: path.join(userData, 'skills.json') };
}

const okSample = `---\nname: 重复导入技能\ndescription: 用于验证同名同源去重\n---\n# 重复导入技能\n\n这是一段足够长的聊天技能指令正文，用于验证同一来源同名技能重复导入只保留一条记录。\n`;
const htmlSample = '<!DOCTYPE html><html><body>Not Found</body></html>';

function startSkillServer() {
  const hanging = new Set();
  const hits = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    hits.push(u.pathname);
    if (u.pathname === '/404/SKILL.md') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    if (u.pathname === '/html/SKILL.md') {
      const b = Buffer.from(htmlSample, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': String(b.length) });
      res.end(b);
      return;
    }
    if (u.pathname === '/huge-cl/SKILL.md') {
      const b = Buffer.alloc(210 * 1024, 0x61); // 210KB ASCII
      res.writeHead(200, { 'Content-Type': 'text/markdown', 'Content-Length': String(b.length) });
      res.end(b);
      return;
    }
    if (u.pathname === '/huge-chunked/SKILL.md') {
      res.writeHead(200, { 'Content-Type': 'text/markdown' }); // 不设置 Content-Length → chunked
      const chunk = Buffer.alloc(30 * 1024, 0x61);
      for (let i = 0; i < 7; i++) res.write(chunk);
      res.end();
      return;
    }
    if (u.pathname === '/hang/SKILL.md') {
      hanging.add(res);
      res.on('close', () => hanging.delete(res));
      return; // 永不响应
    }
    if (u.pathname === '/ok/SKILL.md') {
      const b = Buffer.from(okSample, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Length': String(b.length) });
      res.end(b);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, hanging, hits }));
  });
}

(async () => {
  console.log(`v3.6.0 TC-SKILL-005 skill import boundary tests (node ${process.version})`);
  console.log(`constants: MAX_IMPORT_BYTES=${MAX_IMPORT_BYTES} MAX_NAME_CHARS=${MAX_NAME_CHARS} MAX_DESC_CHARS=${MAX_DESC_CHARS} MAX_PROMPT_CHARS=${MAX_PROMPT_CHARS}`);
  const srv = await startSkillServer();
  const base = `http://127.0.0.1:${srv.port}`;
  const A = mkUserData('reject');
  const storeA = createSkillStore({ userDataDir: A.userData });

  try {
    // ---------- 1. 非法协议 ----------
    await check('S005-01 非法协议（file://、javascript:、非 URL）被拒绝并提示 http(s) 链接，skills.json 无新增', async () => {
      const r1 = await storeA.installFromUrl('file:///C:/Windows/win.ini', { category: 'dev' });
      assert.equal(r1.ok, false);
      assert.ok(/http\(s\)/.test(r1.error), r1.error);
      const r2 = await storeA.installFromUrl('javascript:alert(1)', { category: 'dev' });
      assert.equal(r2.ok, false);
      const r3 = await storeA.installFromUrl('not a url', { category: 'dev' });
      assert.equal(r3.ok, false);
      assert.equal(fs.existsSync(A.storeFile), false, 'skills.json 不应被创建');
      assert.equal(storeA.listSkills().importedCount, 0);
      observations.illegalProtocol = { file: r1.error, javascript: r2.error, notUrl: r3.error };
      return { file: r1.error, javascript: r2.error, notUrl: r3.error, storeFileExists: false, importedCount: 0 };
    });

    // ---------- 2. 404 ----------
    await check('S005-02 404 URL：中文报错「下载 SKILL.md 失败：HTTP 404」，skills.json 无新增', async () => {
      const r = await storeA.installFromUrl(`${base}/404/SKILL.md`, { category: 'dev' });
      assert.equal(r.ok, false);
      assert.equal(r.error, '下载 SKILL.md 失败：HTTP 404');
      assert.equal(fs.existsSync(A.storeFile), false);
      assert.equal(storeA.listSkills().importedCount, 0);
      return { ok: r.ok, error: r.error };
    });

    // ---------- 3. HTML ----------
    await check('S005-03 返回 HTML 网页：拒绝并提示「网页而不是 SKILL.md」，skills.json 无新增', async () => {
      const r = await storeA.installFromUrl(`${base}/html/SKILL.md`, { category: 'dev' });
      assert.equal(r.ok, false);
      assert.ok(r.error.includes('网页而不是 SKILL.md'), r.error);
      assert.equal(fs.existsSync(A.storeFile), false);
      return { ok: r.ok, error: r.error };
    });

    // ---------- 4. 超大（Content-Length 头） ----------
    await check('S005-04 响应 210KB 且带 Content-Length 头：按上限 200KB 拒绝，skills.json 无新增', async () => {
      const r = await storeA.installFromUrl(`${base}/huge-cl/SKILL.md`, { category: 'dev' });
      assert.equal(r.ok, false);
      assert.ok(r.error.includes('超过 200KB') && r.error.includes('拒绝导入'), r.error);
      assert.equal(fs.existsSync(A.storeFile), false);
      return { ok: r.ok, error: r.error, payloadBytes: 210 * 1024, limitBytes: MAX_IMPORT_BYTES };
    });

    // ---------- 5. 超大（无 Content-Length 分块） ----------
    await check('S005-05 响应 210KB 且无 Content-Length（chunked）：读取后按文本长度拒绝，skills.json 无新增', async () => {
      const r = await storeA.installFromUrl(`${base}/huge-chunked/SKILL.md`, { category: 'dev' });
      assert.equal(r.ok, false);
      assert.ok(r.error.includes('超过 200KB'), r.error);
      assert.equal(fs.existsSync(A.storeFile), false);
      return { ok: r.ok, error: r.error, payloadBytes: 210 * 1024, limitBytes: MAX_IMPORT_BYTES };
    });

    // ---------- 6. 挂起 15s 超时（实测等待） ----------
    await check('S005-06 挂起 >15s：AbortController 15 秒中止并返回中文超时原因（v3.6.3 起不再出现英文 This operation was aborted），无新增', async () => {
      const t0 = Date.now();
      const r = await storeA.installFromUrl(`${base}/hang/SKILL.md`, { category: 'dev' });
      const elapsedMs = Date.now() - t0;
      assert.equal(r.ok, false);
      assert.equal(r.error, '下载 SKILL.md 失败：下载超时（15 秒未响应），请检查网络或链接后重试');
      assert(!/aborted|This operation/i.test(String(r.error)), `错误文案不应含英文原生原因: ${r.error}`);
      assert.ok(elapsedMs >= 14500 && elapsedMs <= 18500, `耗时异常 ${elapsedMs}ms`);
      assert.equal(fs.existsSync(A.storeFile), false);
      assert.equal(storeA.listSkills().importedCount, 0);
      for (const res of srv.hanging) { try { res.destroy(); } catch {} }
      observations.timeout = { elapsedMs, error: r.error };
      return { ok: r.ok, error: r.error, elapsedMs, timeoutMs: 15000 };
    });

    // ---------- 7. 字段上限截断 ----------
    const B = mkUserData('limits');
    const storeB = createSkillStore({ userDataDir: B.userData });
    await check('S005-07 越界字段（name 30 字 / description 100 字 / 正文 10000 字）：name→24、desc→80、正文截 8000 字并追加截断提示后落盘', async () => {
      const rawName = '长'.repeat(30);
      const rawDesc = '简'.repeat(100);
      const bodyText = '# 超限技能\n\n' + '步'.repeat(10000);
      const md = `---\nname: ${rawName}\ndescription: ${rawDesc}\n---\n${bodyText}`;
      const r = await storeB.installFromText(md, { category: 'study' });
      assert.equal(r.ok, true, r.error);
      const s = r.skill;
      assert.equal(Array.from(s.name).length, 24, 'name 应截断到 24 字');
      assert.equal(s.name, '长'.repeat(24));
      assert.equal(Array.from(s.desc).length, 80, 'desc 应截断到 80 字');
      assert.equal(s.desc, '简'.repeat(80));
      assert.ok(s.prompt.endsWith(NOTICE), '正文应带截断提示');
      assert.equal(s.prompt.length, MAX_PROMPT_CHARS + NOTICE.length, `存储 prompt 长度 = ${MAX_PROMPT_CHARS} + 提示`);
      assert.ok(s.prompt.startsWith(bodyText.slice(0, MAX_PROMPT_CHARS)), `正文前 ${MAX_PROMPT_CHARS} 字段落保留`);
      assert.ok(s.prompt.includes('已截断'));
      // 落盘值
      const disk = JSON.parse(fs.readFileSync(B.storeFile, 'utf8'));
      assert.equal(disk.imported.length, 1);
      const got = disk.imported[0];
      assert.equal(got.name, s.name);
      assert.equal(got.desc, s.desc);
      assert.equal(got.prompt.length, s.prompt.length);
      const detail = {
        raw: { nameChars: 30, descChars: 100, bodyChars: bodyText.length },
        stored: { nameChars: Array.from(s.name).length, descChars: Array.from(s.desc).length, promptChars: s.prompt.length },
        promptBreakdown: { bodyTruncatedChars: MAX_PROMPT_CHARS, noticeChars: NOTICE.length },
        notice: NOTICE.trim(),
        persisted: true,
      };
      observations.fieldLimits = detail;
      return detail;
    });

    // ---------- 8. 同名同源重复导入 ----------
    const C = mkUserData('dedup');
    const storeC = createSkillStore({ userDataDir: C.userData });
    await check('S005-08 同名同源重复导入：第二次覆盖不产生第二条（importedCount=1、落盘 1 条、id 相同）', async () => {
      const u = `${base}/ok/SKILL.md`;
      const a = await storeC.installFromUrl(u, { category: 'study' });
      assert.equal(a.ok, true, a.error);
      const b = await storeC.installFromUrl(u, { category: 'study' });
      assert.equal(b.ok, true, b.error);
      assert.equal(a.skill.id, b.skill.id);
      const listed = storeC.listSkills();
      assert.equal(listed.importedCount, 1);
      assert.equal(listed.skills.length, 31);
      const disk = JSON.parse(fs.readFileSync(C.storeFile, 'utf8'));
      assert.equal(disk.imported.length, 1);
      assert.equal(disk.imported[0].id, a.skill.id);
      assert.equal(disk.imported[0].name, '重复导入技能');
      const detail = { id: a.skill.id, name: a.skill.name, importedCount: listed.importedCount, totalSkills: listed.skills.length, diskImported: disk.imported.length };
      observations.dedup = detail;
      return detail;
    });

    // ---------- 9. 损坏 JSON 回退 ----------
    const D = mkUserData('corrupt');
    const storeD = createSkillStore({ userDataDir: D.userData });
    await check('S005-09 损坏 JSON（`{"skills":[`）：listSkills 回退内置 30、importedCount=0，原文件字节与 mtime 不变', async () => {
      const raw = Buffer.from('{"skills":[', 'utf8');
      fs.writeFileSync(D.storeFile, raw);
      const beforeSha = sha256(raw);
      const beforeMtime = fs.statSync(D.storeFile).mtimeMs;
      await sleep(30);
      const listed = storeD.listSkills();
      assert.equal(listed.ok, true);
      assert.equal(listed.bundledCount, 30);
      assert.equal(listed.importedCount, 0);
      assert.equal(listed.skills.length, 30);
      assert.ok(listed.skills.every((s) => s.imported === false));
      const after = fs.readFileSync(D.storeFile);
      assert.equal(sha256(after), beforeSha, '原文件不应被改写');
      assert.equal(fs.statSync(D.storeFile).mtimeMs, beforeMtime, '原文件 mtime 不应变化');
      const detail = { bundledCount: listed.bundledCount, importedCount: listed.importedCount, totalSkills: listed.skills.length, originalBytes: raw.length, originalSha256: beforeSha, fileUnchanged: true, mtimeUnchanged: true };
      observations.corruptJson = detail;
      return detail;
    });
  } finally {
    await sleep(100);
    await new Promise((resolve) => srv.server.close(resolve));
    for (const d of cleanupDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
  }

  const passed = checks.filter((c) => c.status === 'passed').length;
  const failed = checks.filter((c) => c.status === 'failed').length;
  const result = {
    script: 'test-unit-v36-skill-import.js',
    case_id: 'TC-SKILL-005',
    startedAt,
    finishedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    host: { cpus: os.cpus().length, totalmem: os.totalmem() },
    constants: { MAX_IMPORT_BYTES, MAX_NAME_CHARS, MAX_DESC_CHARS, MAX_PROMPT_CHARS, noticeChars: NOTICE.length, timeoutMs: 15000 },
    passed,
    failed,
    checks,
    observations,
  };
  fs.mkdirSync(OUTDIR, { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(result, null, 2), 'utf8');
  console.log(`\nTC-SKILL-005 skill import boundary: ${passed} passed / ${failed} failed → ${OUT}`);
  await sleep(150);
})();