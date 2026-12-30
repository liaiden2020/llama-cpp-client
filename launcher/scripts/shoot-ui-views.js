'use strict';
/**
 * 视图巡检截图：隔离 Electron 启动启动台，依次截取 11 个主视图（默认 1440×900）并补一张 1180×720。
 * 只读产品代码，不改任何数据；用于 UI 评审的「改动前 / 改动后」目视对照。
 *
 * 用法：node scripts/shoot-ui-views.js [--out=<dir>] [--views=chat,agents,models,settings:service,...]
 */
const fs = require('fs');
const path = require('path');
const { Harness, sleep } = require('./e2e-harness-v44.js');

const ROOT = path.resolve(__dirname, '..');
const argOut = process.argv.find((a) => a.startsWith('--out='));
const argViews = process.argv.find((a) => a.startsWith('--views='));
const OUT = argOut ? path.resolve(argOut.slice('--out='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.7.0', 'ui-polish', 'views');
const VIEWS = argViews ? argViews.slice('--views='.length).split(',').map((s) => s.trim()).filter(Boolean)
  : ['chat', 'agents', 'models', 'settings:service', 'settings:inference', 'settings:general', 'settings:network', 'settings:media', 'settings:logs', 'settings:engine', 'settings:about'];
fs.mkdirSync(OUT, { recursive: true });

async function switchView(h, view) {
  if (view === 'chat') await h.cdp.eval(`(() => { document.getElementById('navChat').click(); return true; })()`);
  else if (view === 'agents') await h.cdp.eval(`(() => { document.getElementById('navAgents').click(); return true; })()`);
  else if (view === 'models') await h.cdp.eval(`(() => { document.getElementById('navModels').click(); return true; })()`);
  else if (view.startsWith('settings:')) {
    await h.cdp.eval(`(() => { document.getElementById('btnSettings').click(); return true; })()`);
    const set = view.split(':')[1];
    await h.cdp.eval(`(() => { const b = document.querySelector('.set-nav-item[data-set="${set}"]'); if (b) b.click(); return true; })()`);
  }
  await sleep(550);
}

(async () => {
  const h = new Harness();
  const shots = [];
  try {
    await h.launchSession('ui-shots');
    for (const v of VIEWS) {
      await switchView(h, v);
      const f = path.join(OUT, `01-${v.replace(':', '-')}.png`);
      await h.cdp.shot(f);
      shots.push(f);
      console.log('[shots]', f);
    }
    if (argViews === undefined || VIEWS.includes('chat')) {
      await h.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1180, height: 720, deviceScaleFactor: 1, mobile: false });
      const narrow = ['chat', 'settings:inference', 'settings:media'];
      for (const v of narrow) {
        await switchView(h, v);
        const f = path.join(OUT, `02-${v.replace(':', '-')}-1180x720.png`);
        await h.cdp.shot(f);
        shots.push(f);
        console.log('[shots]', f);
      }
      await h.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    }
    const errs = h.cdp.consoleErrors.slice();
    if (errs.length) console.log('[shots] consoleErrors:', JSON.stringify(errs.slice(0, 5)));
  } catch (e) {
    console.error('[shots] error:', e.stack || e);
  } finally {
    try { await h.cleanup(); } catch (e) { /* ignore */ }
  }
  fs.writeFileSync(path.join(OUT, 'shots.json'), JSON.stringify({ at: new Date().toISOString(), shots }, null, 2), 'utf8');
})();
