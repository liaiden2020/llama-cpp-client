'use strict';
/**
 * 深浅色并排样张（推演用，不改产品默认样式）
 *
 * 做法：把 docs/v4.7.0-theme-dark.proposal.css 临时复制到 src/renderer/__theme-dark.proposal.css，
 * 在隔离 Electron 会话里通过同源 <link rel="stylesheet"> 注入（CSP style-src 'self' 不允许内联 <style>），
 * 再给 <html data-theme="dark"> 打标，然后与亮色对照截同一批视图；结束后删除临时样式文件。
 *
 * 用法：node scripts/shoot-theme-preview.js [--out=<dir>] [--views=chat,agents,models,settings:general,settings:logs,settings:engine,popover:models,popover:thinking]
 */
const fs = require('fs');
const path = require('path');
const { Harness, sleep } = require('./e2e-harness-v44.js');

const ROOT = path.resolve(__dirname, '..');
const RENDERER = path.join(ROOT, 'src', 'renderer');
const PROPOSAL = path.join(ROOT, 'docs', 'v4.7.0-theme-dark.proposal.css');
const TMP_NAME = '__theme-dark.proposal.css';
const TMP_FILE = path.join(RENDERER, TMP_NAME);
const argOut = process.argv.find((a) => a.startsWith('--out='));
const argViews = process.argv.find((a) => a.startsWith('--views='));
const OUT = argOut ? path.resolve(argOut.slice('--out='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.7.0', 'ui-polish', 'round3b');
const VIEWS = argViews ? argViews.slice('--views='.length).split(',').map((s) => s.trim()).filter(Boolean)
  : ['chat', 'agents', 'models', 'settings:general', 'settings:logs', 'settings:engine', 'popover:models', 'popover:thinking'];
const LIGHT_DIR = path.join(OUT, 'light');
const DARK_DIR = path.join(OUT, 'dark');

async function switchView(h, view) {
  if (view === 'chat') await h.cdp.eval(`(() => { document.getElementById('navChat').click(); return true; })()`);
  else if (view === 'agents') await h.cdp.eval(`(() => { document.getElementById('navAgents').click(); return true; })()`);
  else if (view === 'models') await h.cdp.eval(`(() => { document.getElementById('navModels').click(); return true; })()`);
  else if (view.startsWith('settings:')) {
    await h.cdp.eval(`(() => { document.getElementById('btnSettings').click(); return true; })()`);
    const set = view.split(':')[1];
    await h.cdp.eval(`(() => { const b = document.querySelector('.set-nav-item[data-set="${set}"]'); if (b) b.click(); return true; })()`);
  } else if (view.startsWith('popover:')) {
    const which = view.split(':')[1];
    await h.cdp.eval(`(() => { document.getElementById('navChat').click(); return true; })()`);
    await sleep(400);
    if (which === 'models') await h.cdp.eval(`(() => { document.getElementById('btnModelPicker').click(); return true; })()`);
    else if (which === 'thinking') {
      // 思考子菜单在模型菜单的「⋯」按钮里：先开模型菜单，再点 #btnThinkingMore
      await h.cdp.eval(`(() => { document.getElementById('btnModelPicker').click(); return true; })()`);
      await sleep(500);
      const st = await h.cdp.eval(`(() => { const b = document.getElementById('btnThinkingMore'); if (!b) return 'missing'; if (b.disabled) return 'disabled'; b.focus(); b.click(); return 'clicked'; })()`);
      await sleep(500);
      const open = await h.cdp.eval(`!document.getElementById('thinkingMenu').hidden`);
      console.log('[theme-preview] thinking menu:', st, 'open=' + open);
    } else if (which === 'agent') await h.cdp.eval(`(() => { document.getElementById('btnAgentChip').click(); return true; })()`);
  }
  await sleep(600);
}

async function closePopovers(h) {
  // 用 Esc 走应用自己的关闭链路（直接改 hidden 会和 modelMenuOpen 等内部状态脱节，导致下次点击变成“关”）
  for (let k = 0; k < 3; k++) {
    await h.cdp.eval(`(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true })); return true; })()`);
    await sleep(130);
  }
  await sleep(150);
}

async function setTheme(h, theme) {
  if (theme === 'dark') {
    const ok = await h.cdp.eval(`new Promise((resolve) => {
      let l = document.getElementById('__themeDarkProposal');
      if (!l) { l = document.createElement('link'); l.id = '__themeDarkProposal'; l.rel = 'stylesheet'; l.href = ${JSON.stringify(TMP_NAME)}; document.head.appendChild(l); }
      const done = () => { document.documentElement.dataset.theme = 'dark'; resolve(true); };
      if (l.sheet) return done();
      l.addEventListener('load', done, { once: true });
      l.addEventListener('error', () => resolve('LOAD_ERROR'), { once: true });
      setTimeout(() => resolve('LOAD_TIMEOUT'), 6000);
    })`);
    if (ok !== true) throw new Error('深色稿注入失败: ' + ok);
  } else {
    await h.cdp.eval(`(() => { delete document.documentElement.dataset.theme; return true; })()`);
  }
  await sleep(350);
}

(async () => {
  if (!fs.existsSync(PROPOSAL)) throw new Error('缺少推演稿: ' + PROPOSAL);
  fs.copyFileSync(PROPOSAL, TMP_FILE);
  fs.mkdirSync(LIGHT_DIR, { recursive: true });
  fs.mkdirSync(DARK_DIR, { recursive: true });
  const h = new Harness();
  const report = { at: new Date().toISOString(), proposal: PROPOSAL, views: [], errors: [] };
  try {
    await h.launchSession('theme-preview');
    for (const theme of ['light', 'dark']) {
      await setTheme(h, theme);
      const dir = theme === 'light' ? LIGHT_DIR : DARK_DIR;
      for (const v of VIEWS) {
        await closePopovers(h);
        await switchView(h, v);
        const f = path.join(dir, `${v.replace(':', '-')}.png`);
        await h.cdp.shot(f);
        report.views.push({ theme, view: v, file: f });
        console.log('[theme-preview]', theme, f);
      }
      await closePopovers(h);
    }
    // 暗色实测：取几个关键计算样式，确认级联真的生效（而不是只换了截图）
    await setTheme(h, 'dark');
    await switchView(h, 'chat');
    report.darkProbe = await h.cdp.eval(`(() => {
      const g = (sel, prop) => { const el = document.querySelector(sel); return el ? getComputedStyle(el)[prop] : null; };
      return {
        bodyBg: g('body.shell-b', 'backgroundColor'),
        topBg: g('.b-top', 'backgroundColor'),
        libraryBg: g('.b-library', 'backgroundColor'),
        sendBg: g('.b-send', 'backgroundColor'),
        sendColor: g('.b-send', 'color'),
        composerBg: g('.b-composer', 'backgroundColor'),
        inputBg: g('.b-input', 'backgroundColor'),
        theme: document.documentElement.dataset.theme
      };
    })()`);
    report.errors = h.cdp.consoleErrors.slice(0, 10);
    console.log('[theme-preview] darkProbe', JSON.stringify(report.darkProbe));
    if (report.errors.length) console.log('[theme-preview] consoleErrors', JSON.stringify(report.errors));
  } catch (e) {
    console.error('[theme-preview] error:', e.stack || e);
    report.error = String(e && e.message || e);
  } finally {
    try { await h.cleanup(); } catch {}
    try { fs.unlinkSync(TMP_FILE); } catch {}
  }
  fs.writeFileSync(path.join(OUT, 'theme-preview.json'), JSON.stringify(report, null, 2), 'utf8');
  if (report.error) process.exitCode = 1;
})();
