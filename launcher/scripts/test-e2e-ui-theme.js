'use strict';
/**
 * v4.7.0 第三轮 B 落地 · 外观主题 E2E（隔离 Electron，真实渲染进程）
 *
 * 行为合同：
 *  T1 默认浅色：未写 theme 的旧 settings.json → html[data-theme="light"]，白瓷底 #eef2f0，分段控件「浅色」选中
 *  T2 点击「深色」：dataset.theme=dark、tokens 深色值生效、body/顶栏/资料架底色变石墨、toast 文案、settings.json 持久化、aria-pressed/is-on 同步
 *  T3 深色真实观感（设置-通用分段控件 / 字段文字）：选中项月白 CTA（底 #e4ebe8 / 字 #10161a）、字段文字对比 ≥4.5
 *  T4 重载防闪烁：theme-boot.js 在 DOMContentLoaded 之前已写入 data-theme=dark；themeBoot={mode:'dark',resolved:'dark'}；重载后仍为深色
 *  T5 点击「浅色」：dataset=light、token 回到浅色、demo 控件恢复浅色选中、settings.json theme=light
 *  T6 点击「跟随系统」：持久化 system；dataset 与系统当前外观一致；CDP 模拟 prefers-color-scheme 变化 → matchMedia 监听即时翻转 dataset 与 token
 *  T7 非法值：updateSettings({theme:'neon'}) 被拒绝且不落盘、不改 dataset
 *  T8 回归：切主题不触发 llama 服务重启（harness 服务为 stopped，响应 info.state.status 不变）
 *
 * 用法：node scripts/test-e2e-ui-theme.js [--out=<json>] [--shots=<dir>]
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { Harness, sleep } = require('./e2e-harness-v44.js');

const ROOT = path.resolve(__dirname, '..');
const argOut = process.argv.find((a) => a.startsWith('--out='));
const argShots = process.argv.find((a) => a.startsWith('--shots='));
const OUT_FILE = argOut ? path.resolve(argOut.slice('--out='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.7.0', 'ui-polish', 'round3c', 'e2e-theme-results.json');
const SHOTS = argShots ? path.resolve(argShots.slice('--shots='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.7.0', 'ui-polish', 'round3c', 'e2e-shots');
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });

const WAIT = 260;
const DARK = { bg: 'rgb(18, 21, 22)', library: 'rgb(21, 25, 26)', surface: 'rgb(26, 31, 32)', ctaBg: 'rgb(228, 235, 232)', ctaInk: 'rgb(16, 22, 26)' };
const LIGHT = { bg: 'rgb(238, 242, 240)', surface: 'rgb(251, 252, 251)' };

async function evalJson(h, expr) {
  return JSON.parse(await h.cdp.eval(`JSON.stringify(${expr})`));
}
/** 页面内返回 Promise 的表达式：由页面自己 .then(JSON.stringify)，CDP awaitPromise 等它完成 */
async function evalAsyncJson(h, asyncFactoryExpr) {
  const txt = await h.cdp.eval(`(${asyncFactoryExpr})().then((r) => JSON.stringify(r))`);
  return JSON.parse(txt);
}

async function readSettingsFile(h) {
  try {
    return JSON.parse(fs.readFileSync(path.join(h.userData, 'settings.json'), 'utf8'));
  } catch {
    return null;
  }
}

async function themeSnapshot(h) {
  return evalJson(h, `(() => {
    const html = document.documentElement;
    const cs = getComputedStyle(html);
    const body = getComputedStyle(document.body);
    const top = document.querySelector('.b-top');
    const lib = document.querySelector('.b-library');
    const seg = document.getElementById('themeSeg');
    const btns = seg ? Array.from(seg.querySelectorAll('button[data-theme-opt]')).map((b) => ({
      opt: b.dataset.themeOpt, on: b.classList.contains('is-on'), aria: b.getAttribute('aria-pressed'), text: b.textContent.trim()
    })) : [];
    const onBtn = seg ? seg.querySelector('button.is-on') : null;
    const onCs = onBtn ? getComputedStyle(onBtn) : null;
    const boot = window.launcher && window.launcher.themeBoot;
    return {
      theme: html.dataset.theme || '',
      colorScheme: cs.colorScheme,
      pdBg: cs.getPropertyValue('--pd-bg').trim(),
      pdJade: cs.getPropertyValue('--pd-jade').trim(),
      pdCtaBg: cs.getPropertyValue('--pd-cta-bg').trim(),
      pdCtaInk: cs.getPropertyValue('--pd-cta-ink').trim(),
      bodyBg: body.backgroundColor,
      bodyColor: body.color,
      topBg: top ? getComputedStyle(top).backgroundColor : '',
      libBg: lib ? getComputedStyle(lib).backgroundColor : '',
      boot: boot || null,
      segBtns: btns,
      onBg: onCs ? onCs.backgroundColor : '',
      onColor: onCs ? onCs.color : '',
      toast: (document.getElementById('toast') || {}).textContent || ''
    };
  })()`);
}

function parseRgb(s) {
  const m = String(s || '').match(/rgba?\(([^)]+)\)/);
  if (!m) return null;
  const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
  return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
}
const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };

async function setEmulatedScheme(h, value) {
  await h.cdp.send('Emulation.setEmulatedMedia', {
    media: '',
    features: value ? [{ name: 'prefers-color-scheme', value }] : []
  });
  await sleep(420);
}

async function waitDataset(h, expect, timeout = 2600) {
  const t0 = Date.now();
  for (;;) {
    const cur = await h.cdp.eval(`document.documentElement.dataset.theme || ''`);
    if (cur === expect) return { ok: true, waitedMs: Date.now() - t0 };
    if (Date.now() - t0 > timeout) return { ok: false, waitedMs: Date.now() - t0, cur };
    await sleep(120);
  }
}

(async () => {
  const h = new Harness();
  const startedAt = new Date().toISOString();
  try {
    await h.launchSession('ui-theme');

    // ---------- T1 默认浅色 ----------
    await h.check('T1 旧配置（无 theme 键）首次启动默认浅色：dataset=light、白瓷底、分段控件「浅色」选中', async () => {
      await sleep(300);
      const s = await themeSnapshot(h);
      assert.strictEqual(s.theme, 'light', '默认 dataset.theme 应为 light，实际 ' + s.theme);
      assert.strictEqual(s.bodyBg, LIGHT.bg, '默认 body 底应为 #eef2f0，实际 ' + s.bodyBg);
      assert.strictEqual(s.pdBg.toLowerCase(), '#eef2f0', '默认 --pd-bg 应为 #eef2f0，实际 ' + s.pdBg);
      assert.strictEqual(s.boot && s.boot.mode, 'light', 'themeBoot.mode 应为 light，实际 ' + JSON.stringify(s.boot));
      assert.strictEqual(s.boot && s.boot.resolved, 'light');
      assert.deepStrictEqual(s.segBtns.map((b) => b.opt), ['light', 'dark', 'system'], '分段控件应有三项 浅色/深色/跟随系统');
      assert.deepStrictEqual(s.segBtns.map((b) => b.text), ['浅色', '深色', '跟随系统']);
      assert(s.segBtns[0].on && s.segBtns[0].aria === 'true', '「浅色」应选中: ' + JSON.stringify(s.segBtns));
      assert(!s.segBtns[1].on && s.segBtns[1].aria === 'false');
      return { theme: s.theme, bodyBg: s.bodyBg, boot: s.boot };
    });

    // ---------- 打开设置-通用，确认分段控件可见 ----------
    await h.check('T1b 设置-通用「外观」行可见：分段控件 3 项均在视口内、可点击', async () => {
      await h.cdp.eval(`(() => { document.getElementById('btnSettings').click(); return true; })()`);
      await h.cdp.eval(`(() => { const b = document.querySelector('.set-nav-item[data-set="general"]'); if (b) b.click(); return true; })()`);
      await sleep(520);
      const info = await evalJson(h, `(() => {
        const seg = document.getElementById('themeSeg');
        if (!seg) return { missing: true };
        const r = seg.getBoundingClientRect();
        const sec = seg.closest('.set-section');
        return { w: r.width, h: r.height, left: r.left, right: r.right, inView: r.left >= 0 && r.right <= innerWidth && r.width > 80, sectionShown: !!sec && !sec.hidden, label: (document.getElementById('themeLabel') || {}).textContent || '' };
      })()`);
      assert(!info.missing && info.sectionShown, '设置-通用未显示 #themeSeg');
      assert.strictEqual(info.label, '外观');
      assert(info.inView && info.w > 100, '分段控件尺寸/位置异常: ' + JSON.stringify(info));
      await h.cdp.shot(path.join(SHOTS, 't1-settings-general-light.png'));
      return info;
    });

    // ---------- T2 点击「深色」 ----------
    await h.check('T2 点击「深色」：dataset=dark、深色 token/底色生效、toast、setting.json 持久化、控件状态同步', async () => {
      await h.click('#themeSeg button[data-theme-opt="dark"]');
      await sleep(WAIT + 220);
      const s = await themeSnapshot(h);
      assert.strictEqual(s.theme, 'dark', 'dataset.theme 应为 dark，实际 ' + s.theme);
      assert.strictEqual(s.bodyBg, DARK.bg, 'body 底应为 #121516，实际 ' + s.bodyBg);
      assert.strictEqual(s.topBg, 'rgba(21, 25, 26, 0.94)', '顶栏应使用 --pd-topbar-bg，实际 ' + s.topBg);
      assert.strictEqual(s.libBg, DARK.library, '资料架底应为 #15191a，实际 ' + s.libBg);
      assert.strictEqual(s.pdBg.toLowerCase(), '#121516');
      assert.strictEqual(s.pdJade.toLowerCase(), '#74b8a8');
      assert.strictEqual(s.pdCtaBg.toLowerCase(), '#e4ebe8');
      assert.strictEqual(s.colorScheme, 'dark', 'color-scheme 应为 dark，实际 ' + s.colorScheme);
      assert(/外观已切换为「深色」/.test(s.toast), 'toast 应提示 外观已切换为「深色」，实际: ' + s.toast);
      assert(s.segBtns.find((b) => b.opt === 'dark').on && s.segBtns.find((b) => b.opt === 'dark').aria === 'true', '「深色」应选中');
      assert(!s.segBtns.find((b) => b.opt === 'light').on && s.segBtns.find((b) => b.opt === 'light').aria === 'false', '「浅色」应取消选中');
      const disk = await readSettingsFile(h);
      assert(disk && disk.theme === 'dark', 'settings.json 应持久化 theme=dark，实际 ' + JSON.stringify(disk && disk.theme));
      await h.cdp.shot(path.join(SHOTS, 't2-settings-general-dark.png'));
      return { theme: s.theme, bodyBg: s.bodyBg, topBg: s.topBg, toast: s.toast.trim().slice(0, 60) };
    });

    // ---------- T3 深色真实观感 ----------
    await h.check('T3 深色设置-通用：选中项月白 CTA（底/字）、字段标签与提示文字对比 ≥4.5', async () => {
      const raw = await evalJson(h, `(() => {
        const sec = document.querySelector('.set-section[data-set="general"]');
        const pick = (el) => { const c = getComputedStyle(el); return { color: c.color, bg: c.backgroundColor }; };
        const onBtn = document.querySelector('#themeSeg button.is-on');
        const idleBtn = document.querySelector('#themeSeg button:not(.is-on)');
        return {
          panel: pick(sec),
          body: pick(document.body),
          onBtn: { bg: onBtn.style.cssText ? getComputedStyle(onBtn).backgroundColor : '', color: getComputedStyle(onBtn).color },
          title: pick(sec.querySelector('.set-title')),
          label: pick(sec.querySelector('.field-label')),
          tip: pick(sec.querySelector('.field-tip')),
          segIdle: pick(idleBtn)
        };
      })()`);
      // 背景：面板自身无底色时落到 body 底（深色 #121516 → 面板纸面由上层容器提供，这里取祖先链上第一个不透明底）
      const rawBg = await evalJson(h, `(() => {
        const parseInPage = (s) => { const m = String(s || '').match(/rgba?\\(([^)]+)\\)/); if (!m) return null; const p = m[1].split(/[,\\s/]+/).filter(Boolean).map(Number); return { a: p.length > 3 ? p[3] : 1 }; };
        const eff = (el) => { let n = el; while (n && n.nodeType === 1) { const cs = getComputedStyle(n); const c = parseInPage(cs.backgroundColor); if (c && c.a > 0) return cs.backgroundColor; n = n.parentElement; } return getComputedStyle(document.body).backgroundColor; };
        const sec = document.querySelector('.set-section[data-set="general"]');
        return { backdrop: eff(sec), labelBg: eff(sec.querySelector('.field-label')), onBtnBg: getComputedStyle(document.querySelector('#themeSeg button.is-on')).backgroundColor, onBtnColor: getComputedStyle(document.querySelector('#themeSeg button.is-on')).color };
      })()`);
      const bgc = parseRgb(rawBg.backdrop) || parseRgb(rawBg.labelBg);
      const overBg = (fg, bg) => ({ r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1 });
      const rOf = (colorStr, bg) => Math.round(ratio(overBg(parseRgb(colorStr), bg), bg) * 100) / 100;
      const onC = parseRgb(rawBg.onBtnColor);
      const m = {
        backdrop: rawBg.backdrop,
        onBtn: { bg: rawBg.onBtnBg, color: rawBg.onBtnColor, ratio: Math.round(ratio(onC, parseRgb(rawBg.onBtnBg)) * 100) / 100 },
        title: { color: raw.title.color, ratio: rOf(raw.title.color, bgc) },
        label: { color: raw.label.color, ratio: rOf(raw.label.color, bgc) },
        tip: { color: raw.tip.color, ratio: rOf(raw.tip.color, bgc) },
        segIdle: { color: raw.segIdle.color, ratio: rOf(raw.segIdle.color, bgc) }
      };
      assert.strictEqual(m.onBtn.bg, DARK.ctaBg, '深色选中项底应为月白 #e4ebe8，实际 ' + m.onBtn.bg);
      assert.strictEqual(m.onBtn.color, DARK.ctaInk, '深色选中项字应为 #10161a，实际 ' + m.onBtn.color);
      assert(m.onBtn.ratio >= 4.5, '深色选中项对比不足: ' + JSON.stringify(m.onBtn));
      for (const k of ['title', 'label', 'tip', 'segIdle']) {
        assert(m[k].ratio >= 4.5, `深色 ${k} 对比 ${m[k].ratio} < 4.5（${JSON.stringify(m[k])}）`);
      }
      return m;
    });

    // ---------- T4 重载防闪烁 ----------
    await h.check('T4 重载防闪烁：DOMContentLoaded 时 data-theme 已是 dark；themeBoot={mode:dark,resolved:dark}；重载后仍深色', async () => {
      const { identifier } = await h.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `try { window.__bootProbe = { at: 'script-start', theme: document.documentElement ? document.documentElement.dataset.theme || '' : '(no-html)' }; document.addEventListener('DOMContentLoaded', () => { window.__bootProbe.dclTheme = document.documentElement.dataset.theme || ''; const bg = getComputedStyle(document.body).backgroundColor; window.__bootProbe.dclBodyBg = bg; window.__bootProbe.boot = window.launcher && window.launcher.themeBoot ? JSON.parse(JSON.stringify(window.launcher.themeBoot)) : null; }); } catch (e) { window.__bootProbe = { err: String(e) }; }`
      });
      await h.cdp.send('Page.reload', { ignoreCache: true });
      await sleep(300);
      await h.cdp.waitFor('!!window.launcher && !!document.getElementById("navChat") && !!document.body && document.body.dataset.service !== undefined', { timeout: 20000, label: '重载后首屏就绪' });
      await sleep(700);
      const probe = await evalJson(h, `window.__bootProbe || null`);
      const s = await themeSnapshot(h);
      try { await h.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }); } catch (e) { /* ignore */ }
      assert(probe, '__bootProbe 未记录');
      assert.strictEqual(probe.dclTheme, 'dark', 'DOMContentLoaded 时 data-theme 应为 dark（theme-boot.js 在 head 同步执行），实际: ' + JSON.stringify(probe));
      assert.strictEqual(probe.dclBodyBg, DARK.bg, 'DOMContentLoaded 首帧 body 底应已是深色 #121516，实际: ' + JSON.stringify(probe.dclBodyBg));
      assert.deepStrictEqual(probe.boot, { mode: 'dark', resolved: 'dark' }, 'themeBoot 应为 {mode:dark,resolved:dark}，实际 ' + JSON.stringify(probe.boot));
      assert.strictEqual(s.theme, 'dark', '重载后 dataset.theme 应保持 dark，实际 ' + s.theme);
      assert.strictEqual(s.bodyBg, DARK.bg);
      assert.strictEqual(s.libBg, DARK.library, '重载后资料架底应仍是深色');
      await h.cdp.shot(path.join(SHOTS, 't4-after-reload-dark.png'));
      return probe;
    });

    // ---------- T5 切回浅色 ----------
    await h.check('T5 点击「浅色」：dataset=light、token 回浅色、控件「浅色」选中、settings.json theme=light', async () => {
      await h.click('#btnSettings');
      await sleep(320);
      await h.cdp.eval(`(() => { const b = document.querySelector('.set-nav-item[data-set="general"]'); if (b) b.click(); return true; })()`);
      await sleep(420);
      await h.click('#themeSeg button[data-theme-opt="light"]');
      await sleep(WAIT + 220);
      const s = await themeSnapshot(h);
      assert.strictEqual(s.theme, 'light', 'dataset.theme 应回到 light，实际 ' + s.theme);
      assert.strictEqual(s.bodyBg, LIGHT.bg, 'body 底应回到 #eef2f0，实际 ' + s.bodyBg);
      assert.strictEqual(s.pdBg.toLowerCase(), '#eef2f0');
      assert.strictEqual(s.pdJade.toLowerCase(), '#176b5f');
      assert.strictEqual(s.pdCtaBg.toLowerCase(), '#176b5f', '浅色 --pd-cta-bg 应等于青瓷 #176b5f，实际 ' + s.pdCtaBg);
      assert.strictEqual(s.colorScheme, 'light', 'color-scheme 应回到 light，实际 ' + s.colorScheme);
      assert(/外观已切换为「浅色」/.test(s.toast), 'toast 应提示 浅色，实际: ' + s.toast);
      assert(s.segBtns.find((b) => b.opt === 'light').on, '「浅色」应选中');
      const disk = await readSettingsFile(h);
      assert(disk && disk.theme === 'light', 'settings.json theme 应回到 light，实际 ' + (disk && disk.theme));
      return { theme: s.theme, bodyBg: s.bodyBg, toast: s.toast.trim().slice(0, 60) };
    });

    // ---------- T6 跟随系统 ----------
    await h.check('T6 点击「跟随系统」：持久化 system、dataset 与当前 prefers-color-scheme 一致；模拟系统外观变化即时翻转', async () => {
      await h.click('#themeSeg button[data-theme-opt="system"]');
      await sleep(WAIT + 220);
      const s = await themeSnapshot(h);
      assert(/外观已切换为「跟随系统」/.test(s.toast), 'toast 应提示 跟随系统，实际: ' + s.toast);
      const disk = await readSettingsFile(h);
      assert(disk && disk.theme === 'system', 'settings.json 应持久化 system，实际 ' + (disk && disk.theme));
      assert(s.segBtns.find((b) => b.opt === 'system').on && s.segBtns.find((b) => b.opt === 'system').aria === 'true', '「跟随系统」应选中');
      // 不预设系统当前是浅色还是深色：dataset 必须等于此刻真实的 prefers-color-scheme 解析结果
      const mqNow = await h.cdp.eval(`window.matchMedia('(prefers-color-scheme: dark)').matches`);
      const systemResolved = mqNow ? 'dark' : 'light';
      assert.strictEqual(s.theme, systemResolved, `跟随系统解析结果应与 prefers-color-scheme 一致（应为 ${systemResolved}），实际 ${s.theme}`);
      assert.strictEqual(s.bodyBg, systemResolved === 'dark' ? DARK.bg : LIGHT.bg, '跟随后 body 底与解析结果不一致: ' + s.bodyBg);

      // 模拟系统切到与当前相反的外观 → matchMedia 监听应即时翻转 dataset + token
      const other = systemResolved === 'dark' ? 'light' : 'dark';
      await setEmulatedScheme(h, other);
      const d = await waitDataset(h, other);
      assert(d.ok, `模拟 prefers-color-scheme: ${other} 后 2.6s 内 dataset 未翻到 ${other}: ` + JSON.stringify(d));
      const sOther = await themeSnapshot(h);
      assert.strictEqual(sOther.bodyBg, other === 'dark' ? DARK.bg : LIGHT.bg, `跟随系统→${other} 后 body 底错误: ` + sOther.bodyBg);
      assert.strictEqual(sOther.pdBg.toLowerCase(), other === 'dark' ? '#121516' : '#eef2f0');
      // 模拟切回系统当前真实外观
      await setEmulatedScheme(h, systemResolved);
      const l = await waitDataset(h, systemResolved);
      assert(l.ok, `模拟 prefers-color-scheme: ${systemResolved} 后 2.6s 内 dataset 未翻回 ${systemResolved}: ` + JSON.stringify(l));
      await setEmulatedScheme(h, '');
      await waitDataset(h, systemResolved);
      const sBack = await themeSnapshot(h);
      assert.strictEqual(sBack.bodyBg, systemResolved === 'dark' ? DARK.bg : LIGHT.bg);
      return { systemResolved, flipToOtherMs: d.waitedMs, flipBackMs: l.waitedMs };
    });

    // ---------- T7 非法值拒绝 ----------
    await h.check('T7 updateSettings({theme:"neon"}) 被主进程拒绝：ok=false、不落盘、dataset 不变', async () => {
      const before = await readSettingsFile(h);
      const themeBefore = await h.cdp.eval(`document.documentElement.dataset.theme || ''`);
      const r = await evalAsyncJson(h, `async () => { const r = await window.launcher.updateSettings({ theme: 'neon' }); return { ok: r.ok, message: r.message }; }`);
      await sleep(200);
      const after = await readSettingsFile(h);
      const theme = await h.cdp.eval(`document.documentElement.dataset.theme || ''`);
      assert.strictEqual(r.ok, false, '非法 theme 应被拒绝');
      assert(/外观主题/.test(r.message || ''), '拒绝文案应提到外观主题，实际: ' + r.message);
      assert.strictEqual(after && after.theme, before && before.theme, '非法值不应改写 settings.json');
      assert.strictEqual(theme, themeBefore, 'dataset 不应被非法值改变');
      return { ...r, theme, diskTheme: after && after.theme };
    });

    // ---------- T8 不重启服务 ----------
    await h.check('T8 切主题不影响 llama 服务：settings:update 返回 state 仍为 stopped，SERVER_SETTING_KEYS 不含 theme', async () => {
      const r = await evalAsyncJson(h, `async () => { const a = await window.launcher.updateSettings({ theme: 'dark' }); const b = await window.launcher.updateSettings({ theme: 'light' }); return { aOk: a.ok, aMsg: a.message, aStatus: a.info && a.info.state && a.info.state.status, bOk: b.ok, bMsg: b.message, bStatus: b.info && b.info.state && b.info.state.status, bTheme: b.info && b.info.settings && b.info.settings.theme }; }`);
      assert(r.aOk && r.bOk, '切换失败: ' + JSON.stringify(r));
      assert.strictEqual(r.aStatus, 'stopped');
      assert.strictEqual(r.bStatus, 'stopped');
      assert(!/服务|重启/.test(r.aMsg || ''), '主题 toast 不应包含服务重启文案: ' + r.aMsg);
      assert.strictEqual(r.bTheme, 'light');
      await sleep(320);
      const s = await themeSnapshot(h);
      assert.strictEqual(s.theme, 'light', '直接调 IPC 切回浅色后 applyInfo 应把 dataset 同步回 light，实际 ' + s.theme);
      assert.strictEqual(s.bodyBg, LIGHT.bg);
      return r;
    });

    await h.cdp.shot(path.join(SHOTS, 't8-final-light.png'));
  } catch (e) {
    h.results.push({ name: 'harness', status: 'failed', durationMs: 0, detail: String(e.stack || e) });
    console.error('[ui-theme] harness error:', e);
    try { await h.cdp.shot(path.join(SHOTS, 'fail-harness.png')); } catch (e2) { /* ignore */ }
  } finally {
    try { await h.cleanup(); } catch (e) { /* ignore */ }
  }

  const failed = h.results.filter((r) => r.status === 'failed').length;
  const passed = h.results.filter((r) => r.status === 'passed').length;
  const report = { suite: 'e2e-ui-theme', at: startedAt, finishedAt: new Date().toISOString(), passed, failed, total: h.results.length, tests: h.results, consoleErrors: h.anyConsoleErrors.slice(0, 10) };
  fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2), 'utf8');
  console.log(`\n[ui-theme] passed=${passed} failed=${failed} total=${report.total} → ${OUT_FILE}`);
  process.exit(failed ? 1 : 0);
})();
