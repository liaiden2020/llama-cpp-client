'use strict';
/**
 * 深浅色并排样张（第三轮 B 落地后改为走产品真实主题切换，不再注入推演稿）
 *
 * 做法：隔离 Electron 会话里真实点击设置-通用「外观」分段控件（#themeSeg button[data-theme-opt]）
 * → 主进程落 settings.theme / nativeTheme.themeSource → 渲染层 applyTheme 写 html[data-theme]，
 * 然后与亮色对照截同一批视图。产物：<out>/light|dark/*.png + theme-preview.json
 *
 * 用法：node scripts/shoot-theme-preview.js [--out=<dir>] [--views=chat,agents,models,settings:general,settings:logs,settings:engine,popover:models,popover:thinking]
 */
const fs = require('fs');
const path = require('path');
const { Harness, sleep } = require('./e2e-harness-v44.js');

const ROOT = path.resolve(__dirname, '..');
const argOut = process.argv.find((a) => a.startsWith('--out='));
const argViews = process.argv.find((a) => a.startsWith('--views='));
const OUT = argOut ? path.resolve(argOut.slice('--out='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.7.0', 'ui-polish', 'round3c');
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
  // 走产品真实入口：点击设置-通用「外观」分段控件（隐藏面板里的按钮同样会冒泡到 #themeSeg 的 click 委托）
  const clickRes = await h.cdp.eval(`(() => { const b = document.querySelector('#themeSeg button[data-theme-opt=${JSON.stringify(theme)}]'); if (!b) return 'MISSING'; b.click(); return 'OK'; })()`);
  if (clickRes !== 'OK') throw new Error('找不到外观分段控件按钮: ' + theme);
  const t0 = Date.now();
  let got = '';
  while (Date.now() - t0 < 3000) {
    got = await h.cdp.eval(`document.documentElement.dataset.theme || ''`);
    if (got === theme) break;
    await sleep(100);
  }
  if (got !== theme) throw new Error(`主题切换超时：期望 ${theme}，实际 ${got}`);
  const sel = await h.cdp.eval(`(() => { const b = document.querySelector('#themeSeg button.is-on'); return b ? b.dataset.themeOpt : ''; })()`);
  if (sel !== theme) throw new Error(`分段控件选中项未同步：期望 ${theme}，实际 ${sel}`);
  await sleep(350);
}

(async () => {
  fs.mkdirSync(LIGHT_DIR, { recursive: true });
  fs.mkdirSync(DARK_DIR, { recursive: true });
  const h = new Harness();
  const report = { at: new Date().toISOString(), mode: 'product-ui', views: [], errors: [] };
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
      const segOn = document.querySelector('#themeSeg button.is-on');
      return {
        bodyBg: g('body.shell-b', 'backgroundColor'),
        topBg: g('.b-top', 'backgroundColor'),
        libraryBg: g('.b-library', 'backgroundColor'),
        segOnBg: segOn ? getComputedStyle(segOn).backgroundColor : null,
        segOnColor: segOn ? getComputedStyle(segOn).color : null,
        theme: document.documentElement.dataset.theme,
        segOnOpt: segOn ? segOn.dataset.themeOpt : null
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
  }
  fs.writeFileSync(path.join(OUT, 'theme-preview.json'), JSON.stringify(report, null, 2), 'utf8');
  if (report.error) process.exitCode = 1;
})();
