'use strict';
/**
 * v3.6.0 回归第 4 步：TC-SKILL-007 旧版 skills.json 升级兼容与数据保护（真实 Electron E2E）
 * 1) 从 git 9f01610（v3.5.0）提取 skill-store / skill-pack / catalog，用 v3.5 代码真实生成旧版 userData/skills.json
 *    （{version:1, imported:[2 个外部导入技能]}，分类 office / ops）。
 * 2) 在隔离 userData 上启动 v3.6.0 Electron，验证 内置 30 + 外部 2 = 32、名称/分类/指令保留、技能库弹窗展示与指令预览。
 * 3) 把 skills.json 改成截断 JSON `{"skills":[` 后重启 v3.6.0，验证不崩溃、回退内置 30、原文件字节与 mtime 不变。
 * 另做 store 级探针：把真实旧技能放进 {"skills":[...]}（旧用例设计的旧形态）时 v3.6 读取结果，用于核对旧版实际存储格式。
 * 不触碰真实 userData / 真实 skills.json。
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const REPO = path.resolve(ROOT, '..');
const QAROOT = path.resolve(ROOT, '..', 'qa-results', 'v3.6.0', 'skill-upgrade');
const SHOTS = path.join(QAROOT, 'shots');
const OUT = path.join(QAROOT, 'tc-skill-007-e2e.json');
const ELECTRON_BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const V35_COMMIT = '9f01610';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const startedAt = new Date().toISOString();

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.exceptions = [];
    this.consoleErrors = [];
    this.closed = false;
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', (e) => reject(e));
    });
    const onDead = (why) => {
      this.closed = true;
      for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('CDP WebSocket 已断开: ' + why)); }
      this.pending.clear();
    };
    this.ws.addEventListener('close', () => onDead('close'));
    this.ws.addEventListener('error', () => onDead('error'));
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message}: ${msg.error.data || ''}`));
        else resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails || {};
        this.exceptions.push(d.exception && d.exception.description ? d.exception.description : d.text || 'unknown exception');
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        const txt = (msg.params.args || []).map((a) => a.value || a.description || '').join(' ');
        if (!/Failed to load resource|ERR_CONNECTION_REFUSED|net::ERR_|Failed to fetch/i.test(txt)) this.consoleErrors.push(txt);
      }
    });
  }
  send(method, params = {}, timeoutMs = 30000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      if (this.closed || this.ws.readyState !== 1) { reject(new Error(`CDP 连接不可用 (readyState=${this.ws.readyState})`)); return; }
      const timer = setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP 命令超时 (${timeoutMs}ms): ${method}`)); } }, timeoutMs);
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); }, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`页面执行异常: ${(d.exception && d.exception.description) || d.text}\n表达式: ${expression.slice(0, 200)}`);
    }
    return r.result ? r.result.value : undefined;
  }
  async waitFor(expression, { timeout = 15000, interval = 100, label = '' } = {}) {
    const start = Date.now();
    let lastErr = null;
    while (Date.now() - start < timeout) {
      try { const v = await this.eval(expression); if (v) return v; } catch (e) {
        if (/CDP WebSocket 已断开|CDP 连接不可用/.test(e.message || '')) throw e;
        lastErr = e;
      }
      await sleep(interval);
    }
    throw new Error(`等待超时 (${timeout}ms): ${label || expression}${lastErr ? ` | lastErr=${lastErr.message}` : ''}`);
  }
  async shot(filePath) {
    await sleep(220);
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(r.data, 'base64'));
    return filePath;
  }
  close() { try { this.ws.close(); } catch {} }
}

async function launchApp(userData, tag) {
  const portFile = path.join(userData, 'DevToolsActivePort');
  try { if (fs.existsSync(portFile)) fs.unlinkSync(portFile); } catch {}
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELECTRON_BIN, [ROOT, `--user-data-dir=${userData}`, '--remote-debugging-port=0', '--no-first-run'], {
    cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  proc.stderr.on('data', (b) => { stderr += b.toString('utf8'); });
  proc.stdout.on('data', () => {});
  const start = Date.now();
  let wsUrl = '';
  while (Date.now() - start < 35000) {
    if (proc.exitCode !== null) throw new Error(`Electron 提前退出 code=${proc.exitCode}\n${stderr.slice(-1500)}`);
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
  if (!wsUrl) throw new Error(`35 秒内未找到 Electron 调试目标\n${stderr.slice(-1200)}`);
  const cdp = new CdpClient(wsUrl);
  await cdp.ready;
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.waitFor('!!window.launcher && !!document.getElementById("navAgents")', { timeout: 20000, label: `${tag} 首屏就绪` });
  await sleep(600);
  await cdp.eval(`(() => { const b = document.getElementById('btnUpdateLater'); if (b) b.click(); return true; })()`);
  return { proc, cdp, stderr: () => stderr, pid: proc.pid };
}

async function closeApp(ctx) {
  if (!ctx) return;
  try { await ctx.cdp.eval('window.launcher.win.close(), true'); } catch {}
  try { ctx.cdp.close(); } catch {}
  if (ctx.proc && ctx.proc.exitCode === null) {
    await sleep(900);
    try { execFileSync('taskkill', ['/pid', String(ctx.proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
    await sleep(500);
  }
}

function extractV35(dir) {
  for (const rel of ['shared/skill-pack.js', 'main/skill-store.js', 'skills/catalog.js']) {
    const src = execFileSync('git', ['show', `${V35_COMMIT}:launcher/src/${rel}`], { cwd: REPO, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
    const dest = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, src, 'utf8');
  }
}

const checks = [];
const observations = {};
async function check(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    checks.push({ name, status: 'passed', durationMs: Date.now() - t0, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
    console.log(`  ok  ${name}${detail ? ' — ' + (typeof detail === 'string' ? detail.slice(0, 300) : JSON.stringify(detail).slice(0, 300)) : ''}`);
  } catch (e) {
    checks.push({ name, status: 'failed', durationMs: Date.now() - t0, detail: e.message || String(e) });
    console.error(`  FAIL ${name}\n       ${e.message || e}`);
    process.exitCode = 1;
  }
}

const SNAPSHOT = `(() => {
  const cards = [...document.querySelectorAll('#skillList .skill-card')].map((c) => ({
    id: c.dataset.skillId,
    name: (c.querySelector('.skill-card-name') || {}).textContent || '',
    badge: (c.querySelector('.skill-card-badge') || {}).textContent || '',
    badgeImported: !!c.querySelector('.skill-card-badge.is-imported'),
    cat: (c.querySelector('.skill-card-cat') || {}).textContent || '',
    desc: (c.querySelector('.skill-card-desc') || {}).textContent || ''
  }));
  return {
    modalOpen: !document.getElementById('skillModal').hidden,
    summary: (document.getElementById('skillSummary') || {}).textContent || '',
    catTabs: [...document.querySelectorAll('#skillCats .skill-cat')].map((b) => (b.textContent || '').replace(/\\s+/g, ' ').trim()),
    cards,
    cardCount: cards.length,
    importedBadgeCount: cards.filter((c) => c.badgeImported).length
  };
})()`;

(async () => {
  console.log(`v3.6.0 TC-SKILL-007 skill upgrade E2E (node ${process.version}, v3.5 commit ${V35_COMMIT})`);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-v36-skill-upgrade-'));
  const userData = path.join(base, 'userData');
  const modelsDir = path.join(base, 'models');
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(modelsDir, { recursive: true });
  const storeFile = path.join(userData, 'skills.json');
  let ctx = null;
  try {
    // ---------- 0. 用 v3.5 真实代码生成旧版 skills.json ----------
    const v35Dir = path.join(base, 'v35');
    extractV35(v35Dir);
    const v35StoreMod = require(path.join(v35Dir, 'main', 'skill-store.js'));
    const v35 = v35StoreMod.createSkillStore({ userDataDir: userData });
    const oldA = `---\nname: 旧版办公技能\ndescription: v3.5 导入的办公类技能\nlicense: MIT\n---\n# 旧版办公技能\n\n旧版办公技能原始指令：先梳理会议纪要要点，再输出待办清单与负责人，最后检查遗漏项。\n`;
    const oldB = `---\nname: 旧版工具技能\ndescription: v3.5 导入的模型工具类技能\n---\n# 旧版工具技能\n\n旧版工具技能原始指令：先确认模型文件与显存容量，再给出量化建议与验证步骤，最后列出风险点。\n`;
    const ra = v35.installFromText(oldA, { category: 'office' });
    const rb = v35.installFromText(oldB, { category: 'ops' });
    assert.equal(ra.ok, true, ra.error);
    assert.equal(rb.ok, true, rb.error);
    const oldRaw = fs.readFileSync(storeFile);
    const oldParsed = JSON.parse(oldRaw.toString('utf8'));
    assert.deepEqual(Object.keys(oldParsed), ['version', 'imported']);
    assert.equal(oldParsed.version, 1);
    assert.equal(oldParsed.imported.length, 2);
    const oldIds = oldParsed.imported.map((s) => s.id);
    const oldNames = oldParsed.imported.map((s) => s.name);
    const oldCats = oldParsed.imported.map((s) => s.category);
    observations.legacyFile = {
      generator: 'git ' + V35_COMMIT + ' skill-store.createSkillStore().installFromText ×2',
      keys: Object.keys(oldParsed), version: oldParsed.version, importedCount: oldParsed.imported.length,
      names: oldNames, categories: oldCats, ids: oldIds, bytes: oldRaw.length, sha256: sha256(oldRaw),
      oldCatalogCount: require(path.join(v35Dir, 'skills', 'catalog.js')).CATALOG.length,
    };
    console.log(`  prep v3.5 skills.json: keys=${Object.keys(oldParsed)} imported=${oldParsed.imported.length} cats=${oldCats} oldCatalog=22`);

    // ---------- 0b. 探针：旧用例设计的 {"skills":[...]} 形态（非 v3.5 实际写入格式） ----------
    const probeDir = path.join(base, 'probeUserData');
    fs.mkdirSync(probeDir, { recursive: true });
    fs.writeFileSync(path.join(probeDir, 'skills.json'), JSON.stringify({ skills: oldParsed.imported }, null, 2), 'utf8');
    const v36StoreMod = require('../src/main/skill-store');
    const probe = v36StoreMod.createSkillStore({ userDataDir: probeDir }).listSkills();
    observations.skillsKeyProbe = {
      input: '{"skills":[2 个真实 v3.5 导入技能]}（旧用例测试数据所写形态）',
      bundledCount: probe.bundledCount, importedCount: probe.importedCount, totalSkills: probe.skills.length,
      note: 'v3.5 与 v3.6 skill-store 均读写 {version:1, imported:[...]}；{"skills":[...]} 不是 v3.5 会生成的文件形态，读取为 0 条外部技能且不覆盖原文件',
    };
    console.log(`  probe {"skills":[...]}: bundled=${probe.bundledCount} imported=${probe.importedCount}`);

    // ---------- 写 settings.json ----------
    const settings = {
      port: await getFreePort(), modelsDir, autoStart: false, closeToTray: false,
      temperature: 0.7, topP: 0.95, topK: 20, repeatPenalty: 1.05, maxTokens: 256, ctxSize: 16384,
      parallelSlots: 1, flashAttn: 'on', kvCacheType: 'f16', threads: -1, thinkingLevel: 'off',
      systemPrompt: '', hfRoute: 'custom', hfCustomMirror: 'http://127.0.0.1:9'
    };
    fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify(settings, null, 2), 'utf8');

    // ---------- Session 1：v3.6.0 读取 v3.5 skills.json ----------
    console.log('\n=== Session 1：旧版 skills.json → v3.6.0 启动与技能库 ===');
    ctx = await launchApp(userData, 'S1');
    const listS1 = await ctx.cdp.eval(`(async () => {
      const l = await window.launcher.skills.list();
      return {
        ok: l.ok, bundledCount: l.bundledCount, importedCount: l.importedCount, total: l.skills.length,
        imported: l.skills.filter(s => s.imported).map(s => ({ id: s.id, name: s.name, category: s.category, desc: s.desc, prompt: s.prompt, imported: s.imported }))
      };
    })()`);
    observations.session1List = {
      ok: listS1.ok, bundledCount: listS1.bundledCount, importedCount: listS1.importedCount, total: listS1.total,
      imported: listS1.imported.map((s) => ({ id: s.id, name: s.name, category: s.category, promptChars: s.prompt.length, desc: s.desc })),
    };

    await check('S007-01 升级启动：内置 30 + 外部 2 = 32，旧技能 id/名称/分类（office、ops）与指令原文保留', async () => {
      assert.equal(listS1.ok, true);
      assert.equal(listS1.bundledCount, 30);
      assert.equal(listS1.importedCount, 2);
      assert.equal(listS1.total, 32);
      assert.deepEqual(listS1.imported.map((s) => s.name).sort(), ['旧版办公技能', '旧版工具技能'].sort());
      const byName = Object.fromEntries(listS1.imported.map((s) => [s.name, s]));
      assert.equal(byName['旧版办公技能'].category, 'office');
      assert.equal(byName['旧版工具技能'].category, 'ops');
      assert.deepEqual(listS1.imported.map((s) => s.id).sort(), oldIds.slice().sort());
      const oldByName = Object.fromEntries(oldParsed.imported.map((s) => [s.name, s]));
      for (const nm of ['旧版办公技能', '旧版工具技能']) {
        assert.equal(byName[nm].prompt, oldByName[nm].prompt, `${nm} 指令应逐字保留`);
        assert.ok(byName[nm].prompt.includes('原始指令'), `${nm} 指令正文应保留`);
      }
      return { bundledCount: 30, importedCount: 2, total: 32, categories: ['office', 'ops'], idsPreserved: true, promptChars: listS1.imported.map((s) => s.prompt.length) };
    });

    // 打开技能库弹窗
    await ctx.cdp.eval(`(() => { document.getElementById('navAgents').click(); return true; })()`);
    await sleep(350);
    await ctx.cdp.eval(`(() => { document.getElementById('btnOpenSkills').click(); return true; })()`);
    await ctx.cdp.waitFor(`!document.getElementById('skillModal').hidden`, { timeout: 8000, label: '技能库弹窗打开' });
    await sleep(450);
    const uiS1 = await ctx.cdp.eval(SNAPSHOT);
    observations.session1Ui = {
      modalOpen: uiS1.modalOpen, summary: uiS1.summary, catTabs: uiS1.catTabs,
      cardCount: uiS1.cardCount, importedBadgeCount: uiS1.importedBadgeCount,
      importedCards: uiS1.cards.filter((c) => c.badgeImported),
    };
    await ctx.cdp.shot(path.join(SHOTS, '01-upgrade-skill-modal-32.png'));

    await check('S007-02 技能库界面：摘要显示已安装 32（内置 30 + 导入 2），卡片 32 张、2 张导入徽标，旧技能名称与分类标签正确', async () => {
      assert.equal(uiS1.modalOpen, true);
      assert.ok(uiS1.summary.includes('已安装 32 个聊天技能'), uiS1.summary);
      assert.ok(uiS1.summary.includes('内置精选 30 个'), uiS1.summary);
      assert.ok(uiS1.summary.includes('你导入的 2 个'), uiS1.summary);
      assert.equal(uiS1.cardCount, 32);
      assert.equal(uiS1.importedBadgeCount, 2);
      const imp = uiS1.cards.filter((c) => c.badgeImported);
      const a = imp.find((c) => c.name === '旧版办公技能');
      const b = imp.find((c) => c.name === '旧版工具技能');
      assert.ok(a && b, '导入卡片应包含旧版办公技能与旧版工具技能');
      assert.equal(a.cat, '文档与办公');
      assert.equal(b.cat, '模型与工具');
      assert.equal(a.badge, '导入');
      assert.equal(b.badge, '导入');
      return { summary: uiS1.summary, cardCount: 32, importedBadgeCount: 2, importedCards: [{ name: a.name, cat: a.cat }, { name: b.name, cat: b.cat }], catTabs: uiS1.catTabs };
    });

    // 查看导入技能指令预览
    const firstId = listS1.imported.find((s) => s.name === '旧版办公技能').id;
    await ctx.cdp.eval(`(() => { const btn = document.querySelector('[data-skill-preview="${firstId}"]'); if (!btn) return 'missing'; btn.click(); return 'ok'; })()`);
    await ctx.cdp.waitFor(`!!document.querySelector('.skill-prompt-preview')`, { timeout: 5000, label: '指令预览出现' });
    await ctx.cdp.eval(`(() => { const el = document.querySelector('.skill-prompt-preview'); if (el) el.scrollIntoView({ block: 'center' }); return !!el; })()`);
    await sleep(500);
    await ctx.cdp.waitFor(`!!document.querySelector('.skill-prompt-body')`, { timeout: 5000, label: '指令预览正文可读' });
    const preview = await ctx.cdp.eval(`(() => { const b = document.querySelector('.skill-prompt-body'); const f = document.querySelector('.skill-prompt-foot'); return { body: b ? b.textContent : '', foot: f ? f.textContent : '' }; })()`);
    observations.session1Preview = { bodyChars: preview.body.length, bodyHead: preview.body.slice(0, 80), foot: preview.foot };
    await ctx.cdp.shot(path.join(SHOTS, '02-upgrade-imported-preview.png'));

    await check('S007-03 查看指令预览：正文为旧版技能原始指令原文（含「原始指令」），页脚标明用户导入来源', async () => {
      assert.ok(preview.body.includes('旧版办公技能原始指令'), preview.body.slice(0, 120));
      assert.ok(preview.body.includes('先梳理会议纪要要点'), preview.body.slice(0, 120));
      assert.ok(preview.foot.includes('来源'), preview.foot);
      assert.equal(ctx.cdp.exceptions.length, 0, ctx.cdp.exceptions.join(' | '));
      assert.equal(ctx.cdp.consoleErrors.length, 0, ctx.cdp.consoleErrors.join(' | '));
      return { bodyChars: preview.body.length, bodyHead: preview.body.slice(0, 60), foot: preview.foot, exceptions: 0, consoleErrors: 0 };
    });

    await closeApp(ctx);
    ctx = null;
    await sleep(500);

    // ---------- Session 2：损坏 JSON 后重启 ----------
    console.log('\n=== Session 2：截断 JSON `{"skills":[` → 重启 v3.6.0 ===');
    const corruptRaw = Buffer.from('{"skills":[', 'utf8');
    fs.writeFileSync(storeFile, corruptRaw);
    const corruptSha = sha256(corruptRaw);
    const corruptMtime = fs.statSync(storeFile).mtimeMs;

    ctx = await launchApp(userData, 'S2');
    const alive = ctx.proc.exitCode === null;
    const listS2 = await ctx.cdp.eval(`(async () => {
      const l = await window.launcher.skills.list();
      return { ok: l.ok, bundledCount: l.bundledCount, importedCount: l.importedCount, total: l.skills.length, allBuiltin: l.skills.every(s => !s.imported) };
    })()`);
    const afterRaw = fs.readFileSync(storeFile);
    const fileUnchanged = sha256(afterRaw) === corruptSha;
    const mtimeUnchanged = fs.statSync(storeFile).mtimeMs === corruptMtime;

    await ctx.cdp.eval(`(() => { document.getElementById('navAgents').click(); return true; })()`);
    await sleep(350);
    await ctx.cdp.eval(`(() => { document.getElementById('btnOpenSkills').click(); return true; })()`);
    await ctx.cdp.waitFor(`!document.getElementById('skillModal').hidden`, { timeout: 8000, label: '技能库弹窗打开（损坏回退）' });
    await sleep(450);
    const uiS2 = await ctx.cdp.eval(SNAPSHOT);
    observations.session2 = {
      processAlive: alive, list: listS2, fileUnchanged, mtimeUnchanged,
      corruptBytes: corruptRaw.length, corruptSha256: corruptSha,
      summary: uiS2.summary, cardCount: uiS2.cardCount, importedBadgeCount: uiS2.importedBadgeCount,
    };
    await ctx.cdp.shot(path.join(SHOTS, '03-corrupt-fallback-30.png'));

    await check('S007-04 损坏 JSON 重启不崩溃：回退内置 30、importedCount=0、界面 30 张卡且 0 个导入徽标', async () => {
      assert.equal(alive, true, 'Electron 进程应保持运行');
      assert.equal(listS2.ok, true);
      assert.equal(listS2.bundledCount, 30);
      assert.equal(listS2.importedCount, 0);
      assert.equal(listS2.total, 30);
      assert.equal(listS2.allBuiltin, true);
      assert.equal(uiS2.modalOpen, true);
      assert.ok(uiS2.summary.includes('已安装 30 个聊天技能'), uiS2.summary);
      assert.ok(uiS2.summary.includes('你导入的 0 个'), uiS2.summary);
      assert.equal(uiS2.cardCount, 30);
      assert.equal(uiS2.importedBadgeCount, 0);
      return { processAlive: true, bundledCount: 30, importedCount: 0, cardCount: 30, importedBadgeCount: 0, summary: uiS2.summary };
    });

    await check('S007-05 损坏的 skills.json 原文件未被覆盖（字节 sha256 与 mtime 均不变）', async () => {
      assert.equal(fileUnchanged, true, '损坏文件内容被改写');
      assert.equal(mtimeUnchanged, true, '损坏文件 mtime 发生变化');
      assert.equal(afterRaw.toString('utf8'), '{"skills":[');
      return { bytes: afterRaw.length, sha256: corruptSha, mtimeUnchanged, fileUnchanged };
    });

    await check('S007-06 损坏回退会话无页面异常、无控制台错误', async () => {
      assert.equal(ctx.cdp.exceptions.length, 0, ctx.cdp.exceptions.join(' | '));
      assert.equal(ctx.cdp.consoleErrors.length, 0, ctx.cdp.consoleErrors.join(' | '));
      return { exceptions: 0, consoleErrors: 0 };
    });
  } catch (e) {
    console.error('UNEXPECTED', e && e.stack || e);
    checks.push({ name: 'unexpected', status: 'failed', durationMs: 0, detail: String(e && e.message || e) });
    process.exitCode = 1;
  } finally {
    await closeApp(ctx);
    await sleep(300);
    try { fs.rmSync(base, { recursive: true, force: true }); } catch {}
  }

  const passed = checks.filter((c) => c.status === 'passed').length;
  const failed = checks.filter((c) => c.status === 'failed').length;
  const result = {
    script: 'test-e2e-v36-skill-upgrade.js',
    case_id: 'TC-SKILL-007',
    v35Commit: V35_COMMIT,
    startedAt,
    finishedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    host: { cpus: os.cpus().length, totalmem: os.totalmem() },
    passed, failed, checks, observations,
  };
  fs.mkdirSync(QAROOT, { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(result, null, 2), 'utf8');
  console.log(`\nTC-SKILL-007 skill upgrade E2E: ${passed} passed / ${failed} failed → ${OUT}`);
  await sleep(150);
})();