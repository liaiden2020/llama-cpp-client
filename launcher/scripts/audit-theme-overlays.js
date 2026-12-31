'use strict';
/**
 * 第三轮 B 落地 · L6 深色补测（隔离 Electron，真实产品主题路径）
 *
 * 覆盖审计脚本 11 个常规视图之外的深色盲区：
 *  A. 浮层 / 抽屉 / 弹窗（真实入口打开，逐张截图 + 文本对比扫描）：
 *     #runParamsDrawer、#agentMenu、#inputCtxMenu、#draftOptPopover、#searchPalette、
 *     #agentModal、#skillModal、#repoModal（MockLab HF mock 服务器真实搜索→选择版本）、#diagModal、#recoveryModal
 *  B. 日志六级别文字色（settings:logs；无真实日志行时注入同结构临时节点测计算色，结束即移除）
 *  C. 附件芯片（拖入 PNG → #attachRow .attach-chip）
 *  D. 1180×720 最小窗口深色：chat / settings:general / models 截图 + 对比扫描
 *
 * 用法：node scripts/audit-theme-overlays.js [--out=<json>] [--shots=<dir>]
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { Harness, sleep, startMockHfServer, getFreePort, dragFilesTo } = require('./e2e-harness-v44.js');

const ROOT = path.resolve(__dirname, '..');
const argOut = process.argv.find((a) => a.startsWith('--out='));
const argShots = process.argv.find((a) => a.startsWith('--shots='));
const argTheme = process.argv.find((a) => a.startsWith('--theme='));
const THEME = argTheme && argTheme.slice('--theme='.length) === 'light' ? 'light' : 'dark';
const OUT_FILE = argOut ? path.resolve(argOut.slice('--out='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.7.0', 'ui-polish', 'round3c', 'overlay-audit.json');
const SHOTS = argShots ? path.resolve(argShots.slice('--shots='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.7.0', 'ui-polish', 'round3c', 'dark-overlays');
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });

const PAGE_HELPERS = `
(() => {
  const parse = (c) => { if (!c) return null; const m = String(c).match(/rgba?\\(([^)]+)\\)/); if (!m) return null; const p = m[1].split(/[,\\s/]+/).filter(Boolean).map(Number); if (p.length < 3 || p.some(Number.isNaN)) return null; return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
  const over = (fg, bg) => { const a = fg.a + bg.a * (1 - fg.a); if (a <= 0) return { r: 0, g: 0, b: 0, a: 0 }; return { r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a, g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a, b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a, a }; };
  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
  const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
  const effBg = (el) => { const chain = []; let n = el; while (n && n.nodeType === 1) { chain.push(n); n = n.parentElement; } let out = { r: 18, g: 21, b: 22, a: 1 }; for (let i = chain.length - 1; i >= 0; i--) { const cs = getComputedStyle(chain[i]); const c = parse(cs.backgroundColor); if (c && c.a > 0) out = over(c, out); } return out; };
  const hex = (c) => '#' + [c.r, c.g, c.b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
  const desc = (el) => { let s = el.tagName.toLowerCase(); if (el.id) s += '#' + el.id; const cls = (typeof el.className === 'string' ? el.className : '').trim().split(/\\s+/).filter(Boolean).slice(0, 2); if (cls.length) s += '.' + cls.join('.'); return s; };
  window.__ovAudit = {
    scan(rootSel) {
      const root = document.querySelector(rootSel);
      if (!root) return { missing: true, checked: 0, fails: [], near: [] };
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const seen = new Set(); const fails = []; const near = []; let checked = 0; let node; let disabledSkipped = 0;
      while ((node = walker.nextNode())) {
        const t = (node.nodeValue || '').replace(/\\s+/g, ' ').trim();
        if (!t) continue;
        const el = node.parentElement;
        if (!el || seen.has(el)) continue;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2) continue;
        if (el.closest('[hidden]')) continue;
        seen.add(el);
        // WCAG 1.4.3 豁免：disabled 控件（含 opacity 弱化的 .opt-link-btn:disabled）
        if (el.closest('[disabled]') || el.closest('[aria-disabled="true"]') || el.closest('.is-disabled')) { disabledSkipped++; continue; }
        const col = parse(cs.color); if (!col) continue;
        const bg = effBg(el);
        const fg = over({ ...col, a: col.a * Number(cs.opacity || 1) }, bg);
        const size = parseFloat(cs.fontSize) || 13; const weight = Number(cs.fontWeight) || 400;
        const large = size >= 24 || (size >= 18.66 && weight >= 700);
        const need = large ? 3 : 4.5;
        const r = ratio(fg, bg); checked++;
        const rec = { sel: desc(el), text: t.slice(0, 26), color: hex(fg), bg: hex(bg), ratio: Math.round(r * 100) / 100, need };
        if (r < need) fails.push(rec); else if (r < need + 0.4) near.push(rec);
      }
      return { checked, fails, near, disabledSkipped };
    },
    probe(sel) {
      const el = document.querySelector(sel);
      if (!el) return null;
      const cs = getComputedStyle(el);
      return { bg: cs.backgroundColor, color: cs.color, border: cs.borderColor, display: cs.display };
    }
  };
  return true;
})()`;

async function evalJson(h, expr) {
  return JSON.parse(await h.cdp.eval(`JSON.stringify(${expr})`));
}
async function scan(h, rootSel) {
  return evalJson(h, `window.__ovAudit.scan(${JSON.stringify(rootSel)})`);
}
async function esc(h, times = 1) {
  for (let i = 0; i < times; i++) {
    await h.cdp.eval(`(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true })); return true; })()`);
    await sleep(160);
  }
}
async function setInputValue(h, sel, value) {
  await h.cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return 'MISSING'; const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return 'OK'; })()`);
}

(async () => {
  const h = new Harness();
  const report = { suite: 'overlays-' + THEME, theme: THEME, at: new Date().toISOString(), overlays: [], logLevels: null, attach: null, minWindow: [], errors: [] };
  let hfServer = null;
  try {
    h.hfPort = await getFreePort();
    hfServer = await startMockHfServer(h.hfPort, h.hfHits);
    await h.launchSession('dark-overlays');
    await h.cdp.eval(PAGE_HELPERS);
    // 走产品入口切到目标主题
    await h.cdp.eval(`(() => { const b = document.querySelector('#themeSeg button[data-theme-opt="${THEME}"]'); if (!b) return 'MISSING'; b.click(); return 'OK'; })()`);
    await h.cdp.waitFor(`document.documentElement.dataset.theme === '${THEME}'`, { timeout: 3000, label: '切换主题 ' + THEME });
    await sleep(400);

    async function record(name, rootSel, shotName, extra = {}) {
      const r = await scan(h, rootSel);
      await h.cdp.shot(path.join(SHOTS, `${shotName}.png`));
      report.overlays.push({ name, root: rootSel, checked: r.checked || 0, fails: r.fails || [], near: r.near || [], missing: !!r.missing, disabledSkipped: r.disabledSkipped || 0, ...extra });
      console.log(`[ov] ${name}: checked=${r.checked || 0} fails=${(r.fails || []).length} near=${(r.near || []).length} disabledSkipped=${r.disabledSkipped || 0}`);
    }

    // ---------- 1. #runParamsDrawer ----------
    try {
      const opened = await h.cdp.eval(`(() => { const b = document.getElementById('btnRunParams'); if (!b) return 'MISSING'; b.click(); return 'OK'; })()`);
      await sleep(700);
      const vis = await h.cdp.eval(`(() => { const d = document.getElementById('runParamsDrawer'); return !!(d && !d.hidden && d.getBoundingClientRect().width > 100); })()`);
      if (opened === 'OK' && vis) {
        await record('runParamsDrawer', '#runParamsDrawer', 'a01-runParamsDrawer');
        await h.cdp.eval(`(() => { const b = document.getElementById('btnRpClose'); if (b) b.click(); return true; })()`);
        await esc(h, 1);
      } else {
        report.overlays.push({ name: 'runParamsDrawer', opened: false, note: 'open failed: ' + opened + ' vis=' + vis });
      }
    } catch (e) { report.overlays.push({ name: 'runParamsDrawer', error: String(e && e.message || e) }); }

    // ---------- 2. #agentMenu ----------
    try {
      await h.cdp.eval(`(() => { document.getElementById('navChat').click(); const b = document.getElementById('btnAgentChip'); if (b) b.click(); return true; })()`);
      await h.cdp.waitFor(`!document.getElementById('agentMenu').hidden`, { timeout: 3000, label: 'agentMenu open' });
      await sleep(320);
      await record('agentMenu', '#agentMenu', 'a02-agentMenu');
      await esc(h, 2);
    } catch (e) { report.overlays.push({ name: 'agentMenu', error: String(e && e.message || e) }); }

    // ---------- 3. #inputCtxMenu（真实 contextmenu 事件） ----------
    try {
      await h.cdp.eval(`(() => { const i = document.getElementById('input'); i.focus(); i.setSelectionRange(0, 4); const r = i.getBoundingClientRect(); i.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 24, clientY: r.top + 20, button: 2 })); return true; })()`);
      await h.cdp.waitFor(`(() => { const m = document.getElementById('inputCtxMenu'); return !!(m && !m.hidden && m.getBoundingClientRect().width > 0); })()`, { timeout: 3000, label: 'inputCtxMenu open' });
      await sleep(260);
      await record('inputCtxMenu', '#inputCtxMenu', 'a03-inputCtxMenu');
      await esc(h, 2);
    } catch (e) { report.overlays.push({ name: 'inputCtxMenu', error: String(e && e.message || e) }); }

    // ---------- 4. #draftOptPopover ----------
    try {
      await setInputValue(h, '#input', '这是一段用来测试草稿优化浮层在深色主题下配色的示例草稿文字，包含若干不够精炼的表达。');
      await sleep(250);
      const r = await h.cdp.eval(`(() => { const b = document.getElementById('btnOptimizeDraft'); if (!b) return 'MISSING'; if (b.disabled) return 'DISABLED'; b.click(); return 'OK'; })()`);
      await h.cdp.waitFor(`!document.getElementById('draftOptPopover').hidden`, { timeout: 4000, label: 'draftOptPopover open' });
      await sleep(360);
      await record('draftOptPopover', '#draftOptPopover', 'a04-draftOptPopover', { btn: r });
      await h.cdp.eval(`(() => { const b = document.getElementById('btnDraftOptClose'); if (b) b.click(); return true; })()`);
      await sleep(220);
      await setInputValue(h, '#input', '');
    } catch (e) { report.overlays.push({ name: 'draftOptPopover', error: String(e && e.message || e) }); await esc(h, 2); }

    // ---------- 5. #searchPalette ----------
    try {
      await h.cdp.eval(`(() => { document.getElementById('globalSearchBtn').click(); return true; })()`);
      await h.cdp.waitFor(`!document.getElementById('searchPalette').hidden`, { timeout: 3000, label: 'searchPalette open' });
      await sleep(320);
      await record('searchPalette', '#searchPalette', 'a05-searchPalette');
      await esc(h, 2);
    } catch (e) { report.overlays.push({ name: 'searchPalette', error: String(e && e.message || e) }); }

    // ---------- 6. #agentModal ----------
    try {
      await h.cdp.eval(`(() => { document.getElementById('navAgents').click(); return true; })()`);
      await sleep(420);
      const r = await h.cdp.eval(`(() => { const b = document.getElementById('btnNewAgent2') || document.getElementById('btnNewAgent'); if (!b) return 'MISSING'; b.click(); return 'OK'; })()`);
      await h.cdp.waitFor(`!document.getElementById('agentModal').hidden`, { timeout: 3000, label: 'agentModal open' });
      await sleep(420);
      await record('agentModal', '#agentModal', 'a06-agentModal', { opener: r });
      await h.cdp.eval(`(() => { const b = document.getElementById('btnAgentCancel'); if (b) b.click(); return true; })()`);
      await sleep(250);
      if (!(await h.cdp.eval(`document.getElementById('agentModal').hidden`))) await esc(h, 1);
    } catch (e) { report.overlays.push({ name: 'agentModal', error: String(e && e.message || e) }); await esc(h, 1); }

    // ---------- 7. #skillModal ----------
    try {
      await h.cdp.eval(`(() => { document.querySelectorAll('#agentModalCloseX, #btnAgentCancelX').forEach((b) => b.click()); const b = document.getElementById('btnOpenSkills'); if (!b) return 'MISSING'; b.click(); return 'OK'; })()`);
      await h.cdp.waitFor(`!document.getElementById('skillModal').hidden`, { timeout: 3000, label: 'skillModal open' });
      await sleep(420);
      await record('skillModal', '#skillModal', 'a07-skillModal');
      await h.cdp.eval(`(() => { const b = document.getElementById('btnSkillModalDone'); if (b) b.click(); return true; })()`);
      await sleep(250);
      if (!(await h.cdp.eval(`document.getElementById('skillModal').hidden`))) await esc(h, 1);
    } catch (e) { report.overlays.push({ name: 'skillModal', error: String(e && e.message || e) }); await esc(h, 1); }

    // ---------- 8. #repoModal（Mock HF：在线寻模 → 搜索 → 选择版本） ----------
    try {
      await h.cdp.eval(`(() => { document.getElementById('navModels').click(); return true; })()`);
      await sleep(420);
      await h.cdp.eval(`(() => { const t = document.getElementById('tabOnlineModels'); if (t) t.click(); return true; })()`);
      await sleep(420);
      await setInputValue(h, '#hfSearchInput', 'Qwen');
      await h.cdp.eval(`(() => { const b = document.getElementById('btnHfSearch'); if (b) b.click(); return true; })()`);
      await h.cdp.waitFor(`!!document.querySelector('#hfResults [data-hf-act="detail"]')`, { timeout: 8000, label: 'HF 搜索结果出现' });
      await sleep(300);
      await h.cdp.eval(`(() => { const b = document.querySelector('#hfResults [data-hf-act="detail"]'); if (b) b.click(); return true; })()`);
      await h.cdp.waitFor(`(() => { const m = document.getElementById('repoModal'); return m && !m.hidden && (document.getElementById('repoModalBody') || {}).children.length > 0; })()`, { timeout: 10000, label: 'repoModal 打开且有内容' });
      await sleep(500);
      await record('repoModal', '#repoModal', 'a08-repoModal', { hfHits: h.hfHits.slice(0, 6) });
      await h.cdp.eval(`(() => { const b = document.getElementById('btnRepoCloseX'); if (b) b.click(); return true; })()`);
      await sleep(300);
      if (!(await h.cdp.eval(`document.getElementById('repoModal').hidden`))) await esc(h, 1);
    } catch (e) { report.overlays.push({ name: 'repoModal', error: String(e && e.message || e) }); await esc(h, 1); }

    // ---------- 9. #diagModal（模型列表 → 体检，真实 IPC + 真实报告） ----------
    try {
      await h.cdp.eval(`(() => { const back = document.getElementById('tabLocalModels'); if (back) back.click(); return true; })()`);
      await sleep(480);
      const clicked = await h.cdp.eval(`(() => { const b = Array.from(document.querySelectorAll('.mc-actions button')).find((x) => /检查文件格式/.test(x.getAttribute('title') || '')); if (!b) return 'MISSING'; b.click(); return 'OK'; })()`);
      if (clicked === 'OK') {
        await h.cdp.waitFor(`(() => { const m = document.getElementById('diagModal'); return !!(m && !m.hidden); })()`, { timeout: 15000, interval: 120, label: 'diagModal open' });
        await sleep(650);
        await record('diagModal', '#diagModal', 'a09-diagModal');
        await h.cdp.eval(`(() => { const b = document.getElementById('btnDiagClose'); if (b) b.click(); return true; })()`);
        await sleep(280);
        if (!(await h.cdp.eval(`document.getElementById('diagModal').hidden`))) await esc(h, 1);
      } else {
        report.overlays.push({ name: 'diagModal', opened: false, note: 'no diagnose button' });
      }
    } catch (e) { report.overlays.push({ name: 'diagModal', error: String(e && e.message || e) }); await esc(h, 1); }

    // ---------- 10. #recoveryModal（#rvEntry 默认因账本为空隐藏：显隐后走真实 click → openRecoveryModal） ----------
    try {
      await sleep(250);
      await h.cdp.eval(`(() => { const e = document.getElementById('rvEntry'); if (!e) return 'MISSING'; e.hidden = false; e.click(); return 'OK'; })()`);
      await sleep(520);
      const vis = await h.cdp.eval(`(() => { const m = document.getElementById('recoveryModal'); return !!(m && !m.hidden); })()`);
      if (vis) {
        await record('recoveryModal', '#recoveryModal', 'a10-recoveryModal', { entryUnhidden: true });
        await h.cdp.eval(`(() => { const b = document.getElementById('btnRecoveryClose'); if (b) b.click(); return true; })()`);
        await sleep(250);
        if (!(await h.cdp.eval(`document.getElementById('recoveryModal').hidden`))) await esc(h, 1);
      } else {
        report.overlays.push({ name: 'recoveryModal', opened: false });
      }
    } catch (e) { report.overlays.push({ name: 'recoveryModal', error: String(e && e.message || e) }); await esc(h, 1); }

    // ---------- B. 日志六级别文字色 ----------
    await h.cdp.eval(`(() => { document.getElementById('btnSettings').click(); return true; })()`);
    await sleep(320);
    await h.cdp.eval(`(() => { const b = document.querySelector('.set-nav-item[data-set="logs"]'); if (b) b.click(); return true; })()`);
    await sleep(420);
    report.logLevels = await evalJson(h, `(() => {
      const view = document.getElementById('logView');
      const levels = { info: null, sys: null, ok: null, warn: null, error: null, cmd: null };
      const real = {};
      view.querySelectorAll('.log-line').forEach((r) => { const m = /level-(\\w+)/.exec(r.className); if (m && !real[m[1]]) { const t = r.querySelector('.log-text'); const tm = r.querySelector('.log-time'); real[m[1]] = { text: getComputedStyle(t).color, time: tm ? getComputedStyle(tm).color : null, sample: (t.textContent || '').slice(0, 14) }; } });
      // 缺失的级别用同结构临时节点测计算色（不写产品代码；测完移除）
      const tmp = [];
      const mk = (lv) => { const row = document.createElement('div'); row.className = 'log-line level-' + lv; const tm = document.createElement('span'); tm.className = 'log-time'; tm.textContent = '12:00:00'; const tx = document.createElement('span'); tx.className = 'log-text'; tx.textContent = '级别 ' + lv + ' 示例文本'; row.append(tm, tx); view.append(row); tmp.push(row); return { text: getComputedStyle(tx).color, time: getComputedStyle(tm).color }; };
      Object.keys(levels).forEach((lv) => { levels[lv] = real[lv] || { ...mk(lv), synthetic: true }; });
      const viewBg = getComputedStyle(view).backgroundColor;
      tmp.forEach((r) => r.remove());
      return { viewBg, levels };
    })()`);
    await h.cdp.shot(path.join(SHOTS, 'b01-settings-logs-dark.png'));

    // ---------- C. 附件芯片 ----------
    await h.cdp.eval(`(() => { document.getElementById('navChat').click(); return true; })()`);
    await sleep(420);
    try {
      const comp = await evalJson(h, `(() => { const c = document.querySelector('.b-composer'); const r = c.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      await dragFilesTo(h, [h.files.png], comp.x, comp.y);
      await h.cdp.waitFor(`document.querySelectorAll('#attachRow .attach-chip').length === 1`, { timeout: 6000, interval: 80, label: '附件 chip 出现' });
      await sleep(300);
      await record('attachChip', '#attachRow', 'c01-attach-chip');
      await h.cdp.eval(`(() => { const b = document.querySelector('#attachRow .attach-x'); if (b) b.click(); return true; })()`);
      await sleep(250);
    } catch (e) { report.overlays.push({ name: 'attachChip', error: String(e && e.message || e) }); }

    // ---------- D. 1180×720 深色 ----------
    await h.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1180, height: 720, deviceScaleFactor: 1, mobile: false });
    await sleep(420);
    for (const [key, view] of [['chat', 'chat'], ['settings-general', 'settings:general'], ['models', 'models']]) {
      if (view === 'chat') await h.cdp.eval(`(() => { document.getElementById('navChat').click(); return true; })()`);
      else if (view === 'models') await h.cdp.eval(`(() => { document.getElementById('navModels').click(); return true; })()`);
      else {
        await h.cdp.eval(`(() => { document.getElementById('btnSettings').click(); return true; })()`);
        await sleep(300);
        await h.cdp.eval(`(() => { const b = document.querySelector('.set-nav-item[data-set="general"]'); if (b) b.click(); return true; })()`);
      }
      await sleep(520);
      const r = await scan(h, 'body');
      const f = path.join(SHOTS, `d-1180x720-${key}.png`);
      await h.cdp.shot(f);
      report.minWindow.push({ view: key, file: f, checked: r.checked, fails: r.fails, near: r.near });
      console.log(`[ov] 1180x720 ${key}: checked=${r.checked} fails=${r.fails.length} near=${r.near.length}`);
    }
    await h.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    report.errors = h.cdp.consoleErrors.slice(0, 10);
    report.exceptions = h.cdp.exceptions.slice(0, 10);
  } catch (e) {
    report.harnessError = String(e && e.stack || e);
    console.error('[ov] harness error:', e);
  } finally {
    try { await h.cleanup(); } catch (e) { /* ignore */ }
    try { if (hfServer) hfServer.close(); } catch (e) { /* ignore */ }
  }
  fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2), 'utf8');
  const failed = report.overlays.some((o) => o.error || o.missing || (o.fails && o.fails.length)) || report.minWindow.some((m) => m.fails.length) || report.harnessError;
  console.log(`[ov] done → ${OUT_FILE}${failed ? ' (HAS ISSUES)' : ' (OK)'}`);
  if (report.harnessError) process.exitCode = 1;
})();
