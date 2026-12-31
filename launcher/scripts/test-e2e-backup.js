'use strict';
/**
 * v4.8.0 P7 一键备份 / 恢复 · Electron 端到端验证（真实主进程 + preload + 渲染层）
 *
 * 隔离：临时 userData/modelsDir + 随机端口（autoStart=false，不启动 llama 服务）。
 * 覆盖：
 *   T1 设置 → 通用「一键备份与恢复」入口可见
 *   T2 种子数据：设置（含 hfToken / 代理 / systemPrompt / ctxSize / theme）、导入技能、真实编排只读操作（账本）、归档文件、localStorage 会话/智能体/调优
 *   T3 通过 UI 默认导出：manifest 完整、settings 剔除密钥、含账本/归档/会话/智能体
 *   T4 清空现场（设置改动、技能移除、删除账本/归档、清空 localStorage 并刷新页面）
 *   T5 校验拒绝：缺 confirm → BACKUP_CONFIRM_REQUIRED；篡改包 → BACKUP_CHECKSUM_MISMATCH，本机文件不变
 *   T6 通过 UI 选择备份 → 预览条目/条数 → 取消不改 → 确认恢复：设置/技能/账本/归档/localStorage/UI 全部恢复，且无密钥备份保留本机当前密钥
 *   T7 含密钥备份：勾选后导出包含密钥明文，恢复覆盖本机密钥
 *   T8 恢复后编排账本已热重载（status 与操作状态一致）
 *
 * 用法：node scripts/test-e2e-backup.js [--out=...] [--shots=...]
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const H = require('./e2e-harness-v44.js');
const { _internal, ENTRY } = require('../src/main/backup-service.js');

const ROOT = path.resolve(__dirname, '..');
const argOut = process.argv.find((a) => a.startsWith('--out='));
const argShots = process.argv.find((a) => a.startsWith('--shots='));
const OUT_FILE = argOut ? path.resolve(argOut.slice('--out='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.8.0', 'arch-p7', 'e2e-backup.json');
const SHOTS = argShots ? path.resolve(argShots.slice('--shots='.length)) : path.resolve(path.dirname(OUT_FILE), 'shots');

const { sleep, Harness } = H;

const CONV_KEY = 'llamaLauncher.conversations.v2';
const AGENTS_KEY = 'llamaLauncher.agents.v3';
const OVERRIDES_KEY = 'llamaLauncher.agentOverrides.v1';
const SECRET_TOKEN = 'hf_e2e_secret_token_123';
const LOCAL_TOKEN = 'hf_local_keep_token_456';
const BACKUP_PROXY = 'http://e2e-user:e2e-pass@127.0.0.1:7890';
const LOCAL_PROXY = 'http://local-user:local-pass@127.0.0.1:7891';

const EXPORT_ZIP = path.join(path.dirname(OUT_FILE), 'p7-export.zip');
process.env.LLAMA_BACKUP_EXPORT_PATH = EXPORT_ZIP;
process.env.LLAMA_BACKUP_IMPORT_PATH = EXPORT_ZIP;

function sha256File(fp) {
  return require('crypto').createHash('sha256').update(fs.readFileSync(fp)).digest('hex');
}
function readJson(fp) {
  return JSON.parse(fs.readFileSync(fp, 'utf8'));
}
function zipEntries(fp) {
  return _internal.readZip(fs.readFileSync(fp));
}

const conversationsSeed = [
  {
    id: 'conv-e2e-1',
    title: 'E2E 备份会话',
    agentId: 'general',
    messages: [
      { id: 'm1', role: 'user', content: '你好，这是 E2E 备份测试', ts: Date.now() - 2000 },
      { id: 'm2', role: 'assistant', content: '已收到 E2E 备份测试', ts: Date.now() - 1000 }
    ],
    createdAt: Date.now() - 2000,
    updatedAt: Date.now() - 1000
  }
];
const agentsSeed = [
  { id: 'u_e2eagent1', name: 'E2E备份智能体', icon: 'spark', desc: '用于 P7 备份回环验证', prompt: '你是 E2E 备份测试智能体，请简洁回答。', temperature: 0.6, category: 'study', tools: [], suggestions: [], createdAt: Date.now() - 5000 }
];
const overridesSeed = { general: { temperature: 0.35 } };

(async () => {
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  for (const p of [EXPORT_ZIP]) {
    try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch {}
  }

  const h = new Harness();
  let exitCode = 0;
  try {
    await h.launchSession('p7');
    const userData = h.userData;
    const settingsFile = path.join(userData, 'settings.json');
    const skillsFile = path.join(userData, 'skills.json');
    const ledgerFile = path.join(userData, 'orchestrator-ledger.json');
    const archiveDir = path.join(userData, 'ledger-archive');
    let skillId = '';
    let opId = '';
    let importedOnce = false;

    const openBackupPanel = async () => {
      await h.click('#btnSettings');
      await sleep(450);
      const clicked = await h.cdp.eval(`(() => { const b = document.querySelector('.set-nav-item[data-set="general"]'); if (!b) return false; b.click(); return true; })()`);
      assert.strictEqual(clicked, true, '找不到 设置 → 通用 导航');
      await h.cdp.waitFor(`(() => { const f = document.getElementById('backupField'); const sec = document.querySelector('.set-section[data-set="general"]'); return !!f && !!sec && !sec.hidden; })()`, { timeout: 6000, label: '通用设置里的备份入口可见' });
    };
    const waitBackupStatus = async (pred, timeout = 15000) => {
      await h.cdp.waitFor(`(() => { const el = document.getElementById('backupStatus'); if (!el || el.hidden) return false; const t = el.textContent || ''; return (${pred})(t); })()`, { timeout, label: '备份状态栏满足条件' });
      return h.cdp.eval(`(document.getElementById('backupStatus').textContent || '').trim()`);
    };

    await h.check('T1 设置 → 通用「一键备份与恢复」入口可见（按钮/密钥开关/预览区初始化）', async () => {
      await openBackupPanel();
      const ui = await h.cdp.eval(`(() => ({
        title: (document.querySelector('#backupField .field-label') || {}).textContent || '',
        exportText: (document.getElementById('btnBackupExport') || {}).textContent || '',
        importText: (document.getElementById('btnBackupImport') || {}).textContent || '',
        hasSecretsToggle: !!document.getElementById('toggleBackupSecrets'),
        secretsDefaultChecked: !!(document.getElementById('toggleBackupSecrets') || {}).checked,
        previewHidden: !!(document.getElementById('backupPreview') || {}).hidden,
        tip: (document.querySelector('#backupField .field-tip') || {}).textContent || ''
      }))()`);
      assert.ok(ui.title.includes('一键备份与恢复'), JSON.stringify(ui));
      assert.strictEqual(ui.secretsDefaultChecked, false, '默认不包含密钥');
      assert.strictEqual(ui.previewHidden, true, '预览区默认隐藏');
      assert.ok(ui.tip.includes('不含模型文件'));
      assert.ok(ui.tip.includes('编排账本'));
      await h.cdp.eval(`(() => { const f = document.getElementById('backupField'); if (f) f.scrollIntoView({ block: 'center' }); return true; })()`);
      await sleep(250);
      await h.cdp.shot(path.join(SHOTS, 'p7-01-backup-entry.png'));
      return '入口/说明/默认不含密钥开关存在，预览区默认隐藏';
    });

    await h.check('T2 种子数据：设置 + 技能 + 编排只读操作（账本）+ 归档 + localStorage', async () => {
      const upd = await h.cdp.eval(`window.launcher.updateSettings(${JSON.stringify({
        hfToken: SECRET_TOKEN,
        hfProxy: BACKUP_PROXY,
        netProxy: BACKUP_PROXY,
        systemPrompt: 'P7 E2E 系统提示',
        ctxSize: 32768,
        temperature: 0.55,
        theme: 'dark'
      })})`);
      assert.strictEqual(upd && upd.ok, true, JSON.stringify(upd));
      const skillMd = `---\nname: 备份E2E技能\ndescription: 用于 P7 备份回环端到端验证的技能\n---\n\n你是一位专门用于备份恢复测试的技能助手，回答要简洁清晰。`;
      const sk = await h.cdp.eval(`window.launcher.skills.importText(${JSON.stringify({ text: skillMd, category: 'study' })})`);
      assert.strictEqual(sk && sk.ok, true, JSON.stringify(sk));
      skillId = sk.skill && sk.skill.id;
      assert.ok(skillId, '技能应生成 id');

      const rr = await h.cdp.eval(`window.launcher.orchestrator.runRead({ tool: 'model-doctor', args: { action: 'scan' } })`);
      assert.strictEqual(rr && rr.ok, true, `runRead 失败: ${JSON.stringify(rr)}`);
      assert.strictEqual(rr.status, 'verified', JSON.stringify(rr));
      opId = rr.operationId;
      assert.ok(opId, '应生成 operationId');
      const led = readJson(ledgerFile);
      assert.strictEqual(led.schemaVersion, 2);
      assert.ok(led.operations[opId], '账本应包含刚完成的 verify 操作');

      fs.mkdirSync(archiveDir, { recursive: true });
      const archiveLine = {
        archiveVersion: 1,
        archivedAt: Date.now(),
        trigger: 'recover',
        operationId: 'arch-e2e',
        status: 'verified',
        updatedAt: Date.now() - 20 * 86400000,
        operation: { ...led.operations[opId], operationId: 'arch-e2e' }
      };
      fs.writeFileSync(path.join(archiveDir, '2026-10.jsonl'), `${JSON.stringify(archiveLine)}\n`, 'utf8');

      await h.cdp.eval(`(() => {
        localStorage.setItem(${JSON.stringify(CONV_KEY)}, ${JSON.stringify(JSON.stringify(conversationsSeed))});
        localStorage.setItem(${JSON.stringify(AGENTS_KEY)}, ${JSON.stringify(JSON.stringify(agentsSeed))});
        localStorage.setItem(${JSON.stringify(OVERRIDES_KEY)}, ${JSON.stringify(JSON.stringify(overridesSeed))});
        return true;
      })()`);
      const s = readJson(settingsFile);
      assert.strictEqual(s.hfToken, SECRET_TOKEN);
      assert.strictEqual(s.netProxy, BACKUP_PROXY);
      assert.strictEqual(s.systemPrompt, 'P7 E2E 系统提示');
      const stored = readJson(skillsFile);
      assert.ok(stored.imported.some((x) => x.id === skillId), 'skills.json 应含导入技能');
      return `技能 ${skillId} / 操作 ${opId} / 归档 1 个 / 会话 1 个 / 智能体 1 个`;
    });

    await h.check('T3 通过 UI 默认导出：zip 含 manifest，settings 剔除密钥，账本/归档/会话/智能体齐全', async () => {
      await openBackupPanel();
      await h.cdp.eval(`document.getElementById('btnBackupExport').click(), true`);
      const status = await waitBackupStatus(`t => t.includes('已导出') || t.includes('导出失败')`);
      assert.ok(status.includes('已导出'), status);
      assert.ok(status.includes('不含密钥'), status);
      assert.ok(fs.existsSync(EXPORT_ZIP), '导出 zip 应存在');
      const map = zipEntries(EXPORT_ZIP);
      const manifest = JSON.parse(map.get(ENTRY.MANIFEST).toString('utf8'));
      assert.strictEqual(manifest.schemaVersion, 1);
      assert.strictEqual(manifest.appVersion, '4.8.0');
      assert.strictEqual(manifest.includeSecrets, false);
      const settings = JSON.parse(map.get(ENTRY.SETTINGS).toString('utf8'));
      assert.strictEqual('hfToken' in settings, false);
      assert.strictEqual('hfProxy' in settings, false);
      assert.strictEqual('netProxy' in settings, false);
      assert.strictEqual(settings.systemPrompt, 'P7 E2E 系统提示');
      assert.strictEqual(settings.ctxSize, 32768);
      assert.strictEqual(settings.temperature, 0.55);
      assert.strictEqual(settings.theme, 'dark');
      const convs = JSON.parse(map.get(ENTRY.CONVERSATIONS).toString('utf8'));
      assert.deepStrictEqual(convs, conversationsSeed);
      assert.deepStrictEqual(JSON.parse(map.get(ENTRY.AGENTS).toString('utf8')), agentsSeed);
      assert.deepStrictEqual(JSON.parse(map.get(ENTRY.OVERRIDES).toString('utf8')), overridesSeed);
      const skills = JSON.parse(map.get(ENTRY.SKILLS).toString('utf8'));
      assert.ok(skills.imported.some((x) => x.id === skillId));
      const ledger = JSON.parse(map.get(ENTRY.LEDGER).toString('utf8'));
      assert.ok(ledger.operations[opId], '导出账本应含真实操作');
      assert.ok(map.has('ledger-archive/2026-10.jsonl'), '导出应含归档文件');
      assert.ok(manifest.files['ledger-archive/2026-10.jsonl']);
      await h.cdp.shot(path.join(SHOTS, 'p7-02-exported.png'));
      return `zip ${fs.statSync(EXPORT_ZIP).size} B，${Object.keys(manifest.files).length} 个条目`;
    });

    await h.check('T4 清空现场：设置改掉、技能移除、删除账本与归档、清空 localStorage 并刷新页面', async () => {
      const upd = await h.cdp.eval(`window.launcher.updateSettings(${JSON.stringify({
        hfToken: LOCAL_TOKEN,
        hfProxy: LOCAL_PROXY,
        netProxy: LOCAL_PROXY,
        systemPrompt: '已被清空',
        ctxSize: 8192,
        temperature: 0.9,
        theme: 'light'
      })})`);
      assert.strictEqual(upd && upd.ok, true, JSON.stringify(upd));
      const rm = await h.cdp.eval(`window.launcher.skills.remove(${JSON.stringify(skillId)})`);
      assert.strictEqual(rm && rm.ok, true, JSON.stringify(rm));
      const listAfterRemove = await h.cdp.eval(`window.launcher.skills.list()`);
      const importedAfter = (listAfterRemove && (listAfterRemove.imported || listAfterRemove.skills || [])) || [];
      assert.strictEqual(importedAfter.some((x) => x.id === skillId), false, '技能应已移除');
      for (const p of [ledgerFile, path.join(archiveDir, '2026-10.jsonl')]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
      await h.cdp.eval(`(() => {
        localStorage.removeItem(${JSON.stringify(CONV_KEY)});
        localStorage.removeItem(${JSON.stringify(AGENTS_KEY)});
        localStorage.removeItem(${JSON.stringify(OVERRIDES_KEY)});
        return true;
      })()`);
      // 刷新页面，让渲染层从清空后的 localStorage 重新加载
      await h.cdp.eval(`location.reload(), true`);
      await sleep(600);
      for (let i = 0; i < 120; i++) {
        try {
          const ok = await h.cdp.eval(`!!window.launcher && !!document.getElementById('navChat')`);
          if (ok) break;
        } catch {}
        await sleep(200);
      }
      await h.cdp.waitFor(`!!window.launcher && !!document.getElementById('navChat')`, { timeout: 20000, label: '刷新后首屏就绪' });
      await sleep(800);
      const state = await h.cdp.eval(`(() => {
        const s = JSON.parse(localStorage.getItem('llamaLauncher.settings.ui') || 'null');
        const convs = JSON.parse(localStorage.getItem(${JSON.stringify(CONV_KEY)}) || '[]');
        const convText = Array.from(document.querySelectorAll('.conv-item')).map((x) => x.textContent || '').join('|');
        return { convs: convs.length, hasSeedConv: convText.includes('E2E 备份会话'), settings: ${JSON.stringify(readJson(settingsFile))} };
      })()`);
      assert.strictEqual(state.convs, 0);
      assert.strictEqual(state.hasSeedConv, false, '刷新后会话列表不应再有 E2E 会话');
      assert.strictEqual(state.settings.systemPrompt, '已被清空');
      assert.strictEqual(state.settings.hfToken, LOCAL_TOKEN);
      assert.strictEqual(fs.existsSync(ledgerFile), false);
      assert.strictEqual(fs.existsSync(path.join(archiveDir, '2026-10.jsonl')), false);
      return '设置/技能/账本/归档/localStorage 均已清空或改动';
    });

    await h.check('T5 校验路径：缺 confirm → BACKUP_CONFIRM_REQUIRED；篡改包 → BACKUP_CHECKSUM_MISMATCH，本机文件不变', async () => {
      const noConfirm = await h.cdp.eval(`window.launcher.backup.import(${JSON.stringify(EXPORT_ZIP)}, {})`);
      assert.strictEqual(noConfirm && noConfirm.ok, false);
      assert.strictEqual(noConfirm.error.code, 'BACKUP_CONFIRM_REQUIRED');

      const map = _internal.readZip(fs.readFileSync(EXPORT_ZIP));
      const s = JSON.parse(map.get(ENTRY.SETTINGS).toString('utf8'));
      s.systemPrompt = '被篡改的提示';
      map.set(ENTRY.SETTINGS, Buffer.from(JSON.stringify(s, null, 2), 'utf8'));
      const tampered = path.join(path.dirname(OUT_FILE), 'p7-tampered.zip');
      fs.writeFileSync(tampered, _internal.buildZip(Array.from(map.entries()).map(([name, data]) => ({ name, data }))));
      const before = { settings: sha256File(settingsFile), skills: sha256File(skillsFile), ledgerExists: fs.existsSync(ledgerFile), archiveExists: fs.existsSync(path.join(archiveDir, '2026-10.jsonl')) };
      const pv = await h.cdp.eval(`window.launcher.backup.importPreview(${JSON.stringify(tampered)})`);
      assert.strictEqual(pv && pv.ok, false);
      assert.strictEqual(pv.error.code, 'BACKUP_CHECKSUM_MISMATCH');
      const imp = await h.cdp.eval(`window.launcher.backup.import(${JSON.stringify(tampered)}, { confirm: true })`);
      assert.strictEqual(imp && imp.ok, false);
      assert.strictEqual(imp.error.code, 'BACKUP_CHECKSUM_MISMATCH');
      assert.strictEqual(sha256File(settingsFile), before.settings);
      assert.strictEqual(sha256File(skillsFile), before.skills);
      assert.strictEqual(fs.existsSync(ledgerFile), before.ledgerExists);
      assert.strictEqual(fs.existsSync(path.join(archiveDir, '2026-10.jsonl')), before.archiveExists);
      return '缺确认与篡改包均拒绝，本机文件逐字节不变';
    });

    await h.check('T6 UI 选择备份 → 预览 → 取消不改 → 确认恢复：设置/技能/账本/归档/会话/智能体全部回环', async () => {
      await openBackupPanel();
      // 第一次：预览后取消，确认不改任何文件
      await h.cdp.eval(`document.getElementById('btnBackupImport').click(), true`);
      await h.cdp.waitFor(`(() => { const p = document.getElementById('backupPreview'); return !!p && !p.hidden; })()`, { timeout: 12000, label: '备份预览出现' });
      const preview = await h.cdp.eval(`(() => ({
        title: (document.getElementById('backupPreviewTitle') || {}).textContent || '',
        meta: (document.getElementById('backupPreviewMeta') || {}).textContent || '',
        rows: Array.from(document.querySelectorAll('#backupPreviewList .about-row')).map((r) => ({ file: r.dataset.backupItem || '', text: (r.textContent || '').replace(/\\s+/g, ' ').trim() })),
        warnings: Array.from(document.querySelectorAll('#backupPreviewList [data-backup-warning]')).map((x) => (x.textContent || '').trim()),
        confirmVisible: !!document.getElementById('btnBackupConfirm')
      }))()`);
      assert.ok(preview.title.includes('备份预览'), preview.title);
      assert.ok(preview.meta.includes('不含 HF Token / 代理设置'), preview.meta);
      assert.ok(preview.confirmVisible);
      const rowFiles = preview.rows.map((r) => r.file);
      for (const f of ['settings.json', 'skills.json', 'orchestrator-ledger.json', 'ledger-archive/', 'conversations.json', 'agents.json', 'agentOverrides.json']) {
        assert.ok(rowFiles.includes(f), `预览缺条目 ${f}: ${JSON.stringify(rowFiles)}`);
      }
      const convRow = preview.rows.find((r) => r.file === 'conversations.json');
      assert.ok(convRow.text.includes('会话 1 个'), convRow.text);
      const agentRow = preview.rows.find((r) => r.file === 'agents.json');
      assert.ok(agentRow.text.includes('自定义智能体 1 个'), agentRow.text);
      assert.ok(preview.warnings.some((w) => w.includes('保留本机当前值')), JSON.stringify(preview.warnings));
      await sleep(200);
      await h.cdp.shot(path.join(SHOTS, 'p7-03-preview.png'));

      await h.cdp.eval(`document.getElementById('btnBackupCancel').click(), true`);
      await h.cdp.waitFor(`(document.getElementById('backupPreview') || {}).hidden === true`, { timeout: 3000, label: '取消后预览关闭' });
      assert.strictEqual(readJson(settingsFile).systemPrompt, '已被清空', '取消后设置不应变化');
      assert.strictEqual(fs.existsSync(ledgerFile), false, '取消后账本不应出现');

      // 第二次：确认恢复
      await h.cdp.eval(`document.getElementById('btnBackupImport').click(), true`);
      await h.cdp.waitFor(`(() => { const p = document.getElementById('backupPreview'); return !!p && !p.hidden; })()`, { timeout: 12000, label: '备份预览再次出现' });
      await h.cdp.eval(`document.getElementById('btnBackupConfirm').click(), true`);
      const status = await waitBackupStatus(`t => t.includes('恢复完成') || t.includes('恢复失败')`, 20000);
      assert.ok(status.includes('恢复完成'), status);
      await sleep(900);
      importedOnce = true;

      // 主进程文件
      const s = readJson(settingsFile);
      assert.strictEqual(s.systemPrompt, 'P7 E2E 系统提示');
      assert.strictEqual(s.ctxSize, 32768);
      assert.strictEqual(s.temperature, 0.55);
      assert.strictEqual(s.theme, 'dark');
      // 默认备份不含密钥 → 恢复保留本机当前密钥
      assert.strictEqual(s.hfToken, LOCAL_TOKEN, '无密钥备份恢复不应清空本机 hfToken');
      assert.strictEqual(s.hfProxy, LOCAL_PROXY, '无密钥备份恢复不应清空本机代理');
      assert.strictEqual(s.netProxy, LOCAL_PROXY);
      const led = readJson(ledgerFile);
      assert.strictEqual(led.schemaVersion, 2);
      assert.ok(led.operations[opId], '恢复后的账本应包含原操作');
      const arch = fs.readFileSync(path.join(archiveDir, '2026-10.jsonl'), 'utf8');
      assert.ok(arch.includes('arch-e2e'));

      // 技能（真实 IPC 读取恢复后的 skills.json）
      const list = await h.cdp.eval(`window.launcher.skills.list()`);
      const imported = (list && (list.imported || list.skills || [])) || [];
      assert.ok(imported.some((x) => x.id === skillId), `技能列表应恢复 ${skillId}`);

      // 渲染层 localStorage 与界面
      const ui = await h.cdp.eval(`(() => {
        const rd = (k) => JSON.parse(localStorage.getItem(k) || 'null');
        const convText = Array.from(document.querySelectorAll('.conv-item')).map((x) => x.textContent || '').join('|');
        const info = window.launcher.info ? null : null;
        return {
          convs: rd(${JSON.stringify(CONV_KEY)}),
          agents: rd(${JSON.stringify(AGENTS_KEY)}),
          overrides: rd(${JSON.stringify(OVERRIDES_KEY)}),
          convText,
          theme: document.documentElement.dataset.theme || '',
          sysInput: (document.getElementById('inputSystem') || {}).value || '',
          statusText: (document.getElementById('backupStatus') || {}).textContent || ''
        };
      })()`);
      assert.deepStrictEqual(ui.convs, conversationsSeed);
      assert.deepStrictEqual(ui.agents, agentsSeed);
      assert.deepStrictEqual(ui.overrides, overridesSeed);
      assert.ok(ui.convText.includes('E2E 备份会话'), `会话列表应显示恢复的会话：${ui.convText}`);
      assert.strictEqual(ui.sysInput, 'P7 E2E 系统提示');
      assert.ok(ui.statusText.includes('恢复完成'), ui.statusText);
      // 主题：恢复为 dark 并应用到 html[data-theme]
      assert.strictEqual(ui.theme, 'dark', `期望 dark，实际 ${ui.theme}`);
      await h.cdp.shot(path.join(SHOTS, 'p7-04-restored.png'));
      return status.slice(0, 160);
    });

    await h.check('T7 含密钥备份：勾选后导出含明文密钥；恢复覆盖本机当前密钥为备份值', async () => {
      await openBackupPanel();
      await h.cdp.eval(`(() => { const t = document.getElementById('toggleBackupSecrets'); t.checked = true; t.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
      await h.cdp.eval(`document.getElementById('btnBackupExport').click(), true`);
      const status = await waitBackupStatus(`t => t.includes('已导出') || t.includes('导出失败')`);
      assert.ok(status.includes('已导出'), status);
      assert.ok(status.includes('含密钥明文'), status);
      const map = zipEntries(EXPORT_ZIP);
      const manifest = JSON.parse(map.get(ENTRY.MANIFEST).toString('utf8'));
      assert.strictEqual(manifest.includeSecrets, true);
      const settings = JSON.parse(map.get(ENTRY.SETTINGS).toString('utf8'));
      assert.strictEqual(settings.hfToken, LOCAL_TOKEN, '含密钥导出的是当前本机密钥');
      assert.strictEqual(settings.netProxy, LOCAL_PROXY);

      // 修改本机密钥，再用含密钥备份恢复
      const upd = await h.cdp.eval(`window.launcher.updateSettings(${JSON.stringify({ hfToken: 'hf_changed_later', hfProxy: '', netProxy: '' })})`);
      assert.strictEqual(upd && upd.ok, true, JSON.stringify(upd));
      await openBackupPanel();
      await h.cdp.eval(`document.getElementById('btnBackupImport').click(), true`);
      await h.cdp.waitFor(`(() => { const p = document.getElementById('backupPreview'); return !!p && !p.hidden; })()`, { timeout: 12000, label: '含密钥备份预览出现' });
      const meta = await h.cdp.eval(`(document.getElementById('backupPreviewMeta') || {}).textContent || ''`);
      assert.ok(meta.includes('包含 HF Token / 代理设置明文'), meta);
      await h.cdp.eval(`document.getElementById('btnBackupConfirm').click(), true`);
      const status2 = await waitBackupStatus(`t => t.includes('恢复完成') || t.includes('恢复失败')`, 20000);
      assert.ok(status2.includes('恢复完成'), status2);
      await sleep(400);
      const s = readJson(settingsFile);
      assert.strictEqual(s.hfToken, LOCAL_TOKEN, '含密钥备份应覆盖本机密钥');
      assert.strictEqual(s.hfProxy, LOCAL_PROXY);
      assert.strictEqual(s.netProxy, LOCAL_PROXY);
      const info = await h.cdp.eval(`window.launcher.info()`);
      assert.strictEqual(info.settings.hfToken, LOCAL_TOKEN, '主进程内存设置应同步为恢复后的密钥');
      return 'includeSecrets 导出/恢复覆盖密钥成功';
    });

    await h.check('T8 恢复后编排账本已热重载（status total=1，操作状态 verified 可查询）', async () => {
      const st = await h.cdp.eval(`window.launcher.orchestrator.status()`);
      assert.strictEqual(st && st.ok, true, JSON.stringify(st));
      assert.strictEqual(st.operations.total, 1, JSON.stringify(st.operations));
      const op = await h.cdp.eval(`window.launcher.orchestrator.operationState(${JSON.stringify(opId)})`);
      const status = op && (op.status || (op.operation && op.operation.status));
      assert.strictEqual(status, 'verified', JSON.stringify(op));
      return `账本 total=1，${opId}=${status}`;
    });

    await h.check('T9 全程无未捕获页面异常 / 控制台错误（忽略网络资源类）', async () => {
      const all = [
        ...(h.cdp.exceptions || []),
        ...h.anyExceptions || [],
        ...(h.cdp.consoleErrors || []),
        ...h.anyConsoleErrors || []
      ];
      assert.strictEqual(all.length, 0, all.slice(0, 5).join('\n'));
      return '0 exception / 0 console error';
    });
  } catch (err) {
    exitCode = 1;
    h.results.push({ name: 'E2E 运行异常', status: 'failed', durationMs: 0, detail: (err && err.stack) || String(err) });
    console.error(err);
  } finally {
    try { await h.closeWindow(); } catch {}
    try { fs.rmSync(h.base, { recursive: true, force: true }); } catch {}
    // 清理注入环境变量，避免影响同进程后续脚本
    delete process.env.LLAMA_BACKUP_EXPORT_PATH;
    delete process.env.LLAMA_BACKUP_IMPORT_PATH;
  }

  const passed = h.results.filter((r) => r.status === 'passed').length;
  const failed = h.results.length - passed;
  const out = {
    suite: 'backup-e2e-p7',
    generatedAt: new Date().toISOString(),
    electron: 'dev',
    appVersion: '4.8.0',
    total: h.results.length,
    passed,
    failed,
    results: h.results,
    exportZip: EXPORT_ZIP,
    exportZipSha256: fs.existsSync(EXPORT_ZIP) ? sha256File(EXPORT_ZIP) : ''
  };
  fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2), 'utf8');
  console.log(`\n[backup E2E P7] passed=${passed} failed=${failed} total=${h.results.length}`);
  if (failed > 0 || exitCode) process.exit(1);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
