'use strict';
/**
 * UI 配色对比度与交互状态（hover / focus-visible / active）审计脚本（只读，不改产品代码）
 *
 * 用途：为「UI 配色与交互状态优化」提供可复验的改动前后基线证据。
 * - 启动隔离 Electron（临时 userData / modelsDir，autoStart=false），不触碰真实用户目录
 * - 截图：对话空态 / 智能体 / 模型书架 / 设置各分区 / 1180×720
 * - 文本对比度：按 WCAG 2.1（普通文字 4.5:1，大字 3:1）逐元素计算
 * - 状态差异：通过 CDP CSS.forcePseudoState 强制 :hover / :focus-visible / :active，比较计算样式变化
 *   注意：页面 CSP 为 style-src 'self'，不能注入内联 <style> 关闭过渡；因此按每个元素自身的
 *   transition 时长等待过渡结束再读取计算样式，避免读到中间帧。
 *
 * 用法：node scripts/audit-ui-states.js --out=..\qa-results\v4.7.0\ui-polish\audit-before.json --shots=..\qa-results\v4.7.0\ui-polish\before
 */
const fs = require('fs');
const path = require('path');
const { Harness, sleep } = require('./e2e-harness-v44.js');

const ROOT = path.resolve(__dirname, '..');
const argOut = process.argv.find((a) => a.startsWith('--out='));
const argShots = process.argv.find((a) => a.startsWith('--shots='));
const OUT_FILE = argOut ? path.resolve(argOut.slice('--out='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.7.0', 'ui-polish', 'audit-before.json');
const SHOTS = argShots ? path.resolve(argShots.slice('--shots='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.7.0', 'ui-polish', 'before');
// 可选：--inject-css=<同源样式表> 临时注入（深色推演稿实测用）；--theme=dark 给 <html data-theme="dark"> 打标。结束即删除临时样式。
const argInject = process.argv.find((a) => a.startsWith('--inject-css='));
const argTheme = process.argv.find((a) => a.startsWith('--theme='));
const INJECT_CSS = argInject ? path.resolve(argInject.slice('--inject-css='.length)) : '';
const THEME = argTheme ? argTheme.slice('--theme='.length) : '';
const INJECT_TMP = INJECT_CSS ? path.join(ROOT, 'src', 'renderer', '__audit-inject.css') : '';
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });

const PAGE_HELPERS = `
(() => {
  const parse = (c) => {
    if (!c) return null;
    const m = String(c).match(/rgba?\\(([^)]+)\\)/);
    if (!m) return null;
    const p = m[1].split(/[,\\s/]+/).filter(Boolean).map(Number);
    if (p.length < 3 || p.some((n) => Number.isNaN(n))) return null;
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  };
  const over = (fg, bg) => {
    const a = fg.a + bg.a * (1 - fg.a);
    if (a <= 0) return { r: 0, g: 0, b: 0, a: 0 };
    return {
      r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a,
      g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a,
      b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a,
      a
    };
  };
  const lum = (c) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  };
  const ratio = (a, b) => {
    const l1 = lum(a), l2 = lum(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  const effBg = (el) => {
    const chain = [];
    let n = el;
    while (n && n.nodeType === 1) { chain.push(n); n = n.parentElement; }
    let out = { r: 255, g: 255, b: 255, a: 1 };
    for (let i = chain.length - 1; i >= 0; i--) {
      const cs = getComputedStyle(chain[i]);
      const c = parse(cs.backgroundColor);
      if (c && c.a > 0) out = over(c, out);
      if (cs.backgroundImage && cs.backgroundImage !== 'none') {
        const stops = String(cs.backgroundImage).match(/rgba?\\([^)]+\\)/g) || [];
        if (stops.length) { const c2 = parse(stops[Math.floor(stops.length / 2)]); if (c2 && c2.a > 0) out = over(c2, out); }
      }
    }
    return out;
  };
  const rgb = (c) => 'rgb(' + Math.round(c.r) + ', ' + Math.round(c.g) + ', ' + Math.round(c.b) + ')';
  const hex = (c) => '#' + [c.r, c.g, c.b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
  const desc = (el) => {
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    const cls = (typeof el.className === 'string' ? el.className : '').trim().split(/\\s+/).filter(Boolean).slice(0, 2);
    if (cls.length) s += '.' + cls.join('.');
    return s;
  };
  const txt = (el) => (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 34);
  const transMs = (cs) => {
    const durs = String(cs.transitionDuration || '0s').split(',').map((s) => parseFloat(s) * (/ms/.test(s) ? 1 : 1000));
    const dels = String(cs.transitionDelay || '0s').split(',').map((s) => parseFloat(s) * (/ms/.test(s) ? 1 : 1000));
    let m = 0;
    durs.forEach((d, i) => { m = Math.max(m, (Number.isFinite(d) ? d : 0) + (Number.isFinite(dels[i]) ? dels[i] : 0)); });
    return Math.round(m);
  };
  window.__uiAudit = {
    parse, over, lum, ratio, effBg, desc, rgb,
    contrast() {
      const out = [];
      const seen = new Set();
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const t = (node.nodeValue || '').replace(/\\s+/g, ' ').trim();
        if (!t) continue;
        const el = node.parentElement;
        if (!el || seen.has(el)) continue;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2) continue;
        if (rect.bottom < 0 || rect.top > innerHeight || rect.right < 0 || rect.left > innerWidth) continue;
        if (el.closest('[hidden]')) continue;
        seen.add(el);
        const col = parse(cs.color);
        if (!col) continue;
        const bg = effBg(el);
        const fg = over({ ...col, a: col.a * Number(cs.opacity || 1) }, bg);
        const size = parseFloat(cs.fontSize) || 13;
        const weight = Number(cs.fontWeight) || 400;
        const large = size >= 24 || (size >= 18.66 && weight >= 700);
        const r = ratio(fg, bg);
        const need = large ? 3 : 4.5;
        if (r < need + 0.35) {
          out.push({
            sel: desc(el), text: t.slice(0, 30), color: hex(fg), bg: hex(bg), ratio: Math.round(r * 100) / 100, need,
            pass: r >= need, size, weight, opacity: cs.opacity
          });
        }
      }
      out.sort((a, b) => a.ratio - b.ratio);
      return out;
    },
    interactiveSelectors() {
      return 'button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="tab"], [role="menuitem"], [role="switch"], [tabindex]:not([tabindex="-1"])';
    },
    collect() {
      const sel = window.__uiAudit.interactiveSelectors();
      const all = Array.from(document.querySelectorAll(sel));
      document.querySelectorAll('[data-ui-audit]').forEach((e) => e.removeAttribute('data-ui-audit'));
      const items = [];
      all.forEach((el) => {
        if (el.closest('[hidden]')) return;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return;
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) return;
        if (r.bottom <= 0 || r.top >= innerHeight) return;
        if (el.disabled) return;
        const i = items.length;
        el.setAttribute('data-ui-audit', String(i));
        const cx = Math.min(innerWidth - 1, Math.max(0, r.x + r.width / 2));
        const cy = Math.min(innerHeight - 1, Math.max(0, r.y + r.height / 2));
        const hit = document.elementFromPoint(cx, cy);
        items.push({
          i, sel: desc(el), text: txt(el), tag: el.tagName.toLowerCase(),
          role: el.getAttribute('role') || '',
          ariaLabel: el.getAttribute('aria-label') || '',
          title: el.getAttribute('title') || '',
          type: el.getAttribute('type') || '',
          transitionMs: transMs(cs),
          hitSelf: !!(hit && (hit === el || el.contains(hit))),
          rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }
        });
      });
      return items;
    },
    snapAll() {
      const props = PROPS_PLACEHOLDER;
      const res = {};
      document.querySelectorAll('[data-ui-audit]').forEach((el) => {
        const cs = getComputedStyle(el);
        const o = {};
        props.forEach((p) => { o[p] = cs[p]; });
        res[el.getAttribute('data-ui-audit')] = o;
      });
      return res;
    },
    focusInfo(idx) {
      const el = document.querySelector('[data-ui-audit="' + idx + '"]');
      const cs = getComputedStyle(el);
      const bg = effBg(el.parentElement || document.documentElement);
      return { outlineColor: cs.outlineColor, outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, outlineOffset: cs.outlineOffset, boxShadow: cs.boxShadow, backdrop: rgb(bg), backdropHex: hex(bg) };
    },
    clear() { document.querySelectorAll('[data-ui-audit]').forEach((e) => e.removeAttribute('data-ui-audit')); return true; }
  };
  return true;
})()
`;

const SNAP_PROPS = ['color', 'backgroundColor', 'borderTopColor', 'borderLeftColor', 'borderBottomColor', 'borderRightColor', 'borderTopWidth', 'outlineColor', 'outlineStyle', 'outlineWidth', 'outlineOffset', 'boxShadow', 'opacity', 'transform', 'textDecorationLine', 'cursor', 'filter', 'backgroundImage'];
const DIFF_PROPS = ['color', 'backgroundColor', 'borderTopColor', 'borderLeftColor', 'borderBottomColor', 'borderRightColor', 'borderTopWidth', 'boxShadow', 'opacity', 'transform', 'textDecorationLine', 'filter', 'backgroundImage', 'outlineStyle', 'outlineWidth', 'outlineColor', 'outlineOffset', 'cursor'];

function diff(a, b) {
  const changed = {};
  for (const p of DIFF_PROPS) if (a[p] !== b[p]) changed[p] = { from: a[p], to: b[p] };
  return changed;
}
function parseRgb(str) {
  const m = String(str || '').match(/rgba?\(([^)]+)\)/);
  if (!m) return null;
  const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
  return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
}
function lum(c) {
  const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
}
function contrast(a, b) {
  if (!a || !b) return null;
  const l1 = lum(a), l2 = lum(b);
  return Math.round(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)) * 100) / 100;
}
function blend(fg, bg) {
  const a = fg.a + bg.a * (1 - fg.a);
  if (a <= 0) return bg;
  return { r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a, g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a, b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a, a };
}
function dist(a, b) { return Math.round(Math.sqrt((a.r - b.r) ** 2 + (a.g - b.g) ** 2 + (a.b - b.b) ** 2) * 10) / 10; }

async function readItemSnap(h, i) {
  return JSON.parse(await h.cdp.eval(`(() => { const el = document.querySelector('[data-ui-audit="${i}"]'); if (!el) return 'null'; const cs = getComputedStyle(el); const o = {}; ${JSON.stringify(SNAP_PROPS)}.forEach((p) => { o[p] = cs[p]; }); return JSON.stringify(o); })()`));
}

async function auditCurrentView(h, name) {
  await h.cdp.eval('window.__uiAudit.clear()');
  const items = await h.cdp.eval('JSON.stringify(window.__uiAudit.collect())').then(JSON.parse);
  await h.cdp.send('DOM.enable');
  await h.cdp.send('CSS.enable');
  const doc = await h.cdp.send('DOM.getDocument', { depth: 0 });
  const base = JSON.parse(await h.cdp.eval('JSON.stringify(window.__uiAudit.snapAll())'));
  const results = [];
  for (const it of items) {
    const i = it.i;
    let nodeId = 0;
    try {
      const q = await h.cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: `[data-ui-audit="${i}"]` });
      nodeId = q.nodeId;
    } catch (e) { /* ignore */ }
    if (!nodeId) continue;
    const waitMs = Math.max(70, (it.transitionMs || 0) + 70);
    const states = {};
    for (const [key, classes] of [['hover', ['hover']], ['focus', ['focus', 'focus-visible']], ['active', ['hover', 'active']]]) {
      try {
        await h.cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: classes });
        await sleep(waitMs);
        const snap = await readItemSnap(h, i);
        states[key] = diff(base[String(i)], snap);
        if (key === 'focus') states.focusInfo = await h.cdp.eval(`JSON.stringify(window.__uiAudit.focusInfo(${i}))`).then(JSON.parse);
        if (key === 'active') states.activeSnap = snap;
      } catch (e) { states[key] = { error: String(e.message || e) }; }
      try { await h.cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] }); } catch (e) { /* ignore */ }
    }
    const rec = { ...it };
    const hov = states.hover || {};
    const foc = states.focus || {};
    const act = states.active || {};
    rec.hoverChanged = Object.keys(hov).length > 0 && !hov.error;
    rec.focusChanged = Object.keys(foc).length > 0 && !foc.error;
    rec.activeChanged = Object.keys(act).length > 0 && !act.error;
    rec.hover = hov;
    rec.focus = foc;
    rec.active = act;
    const fi = states.focusInfo || {};
    const outlineVisible = fi.outlineStyle && fi.outlineStyle !== 'none' && parseFloat(fi.outlineWidth || '0') > 0;
    rec.focusOutline = outlineVisible ? { style: fi.outlineStyle, width: fi.outlineWidth, color: fi.outlineColor, offset: fi.outlineOffset } : null;
    if (outlineVisible) {
      const oc = parseRgb(fi.outlineColor);
      const bk = parseRgb(fi.backdrop);
      const oc2 = oc ? blend(oc, bk) : null;
      rec.focusOutlineContrast = oc2 ? contrast(oc2, bk) : null;
    }
    rec.focusBackdrop = fi.backdropHex || null;
    // hover 背景变化强度：以该元素所在实际底色（focusInfo.backdrop）为基准，默认背景与 hover 背景各自合成上去再算色距
    if (hov.backgroundColor) {
      const back = parseRgb(fi.backdrop) || { r: 255, g: 255, b: 255, a: 1 };
      const from = blend(parseRgb(hov.backgroundColor.from), back);
      const to = blend(parseRgb(hov.backgroundColor.to), back);
      rec.hoverBgDelta = dist(from, to);
    }
    rec.cursor = base[String(i)].cursor;
    rec.baseSnap = base[String(i)];
    results.push(rec);
  }
  await h.cdp.eval('window.__uiAudit.clear()');
  return { name, count: results.length, items: results };
}

async function switchView(h, view) {
  if (view === 'chat') await h.cdp.eval(`(() => { document.getElementById('navChat').click(); return true; })()`);
  else if (view === 'agents') await h.cdp.eval(`(() => { document.getElementById('navAgents').click(); return true; })()`);
  else if (view === 'models') await h.cdp.eval(`(() => { document.getElementById('navModels').click(); return true; })()`);
  else if (view.startsWith('settings:')) {
    await h.cdp.eval(`(() => { document.getElementById('btnSettings').click(); return true; })()`);
    const set = view.split(':')[1];
    await h.cdp.eval(`(() => { const b = document.querySelector('.set-nav-item[data-set="${set}"]'); if (b) b.click(); return true; })()`);
  }
  await sleep(450);
}

(async () => {
  const h = new Harness();
  const report = { startedAt: new Date().toISOString(), views: [], contrast: {}, shots: [], consoleErrors: [] };
  try {
    await h.launchSession('ui-audit');
    report.meta = { injectCss: INJECT_CSS || null, theme: THEME || null };
    if (INJECT_CSS) {
      if (!fs.existsSync(INJECT_CSS)) throw new Error('--inject-css 文件不存在: ' + INJECT_CSS);
      fs.copyFileSync(INJECT_CSS, INJECT_TMP);
      const injected = await h.cdp.eval(`new Promise((resolve) => { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = '__audit-inject.css'; l.onload = () => resolve('ok'); l.onerror = () => resolve('load-error'); document.head.appendChild(l); setTimeout(() => resolve('timeout'), 8000); })`);
      if (injected !== 'ok') throw new Error('注入审计样式失败: ' + injected);
    }
    // 第三轮 B 落地后深色主题已在产品 tokens.css / porcelain.css 内：--theme=dark 单独传即可审计真实深色（无需注入推演稿）
    if (THEME) {
      await h.cdp.eval(`(() => { document.documentElement.dataset.theme = ${JSON.stringify(THEME)}; return true; })()`);
      await sleep(450);
    }
    await h.cdp.eval(PAGE_HELPERS.replace('PROPS_PLACEHOLDER', JSON.stringify(SNAP_PROPS)));
    const views = ['chat', 'agents', 'models', 'settings:service', 'settings:inference', 'settings:general', 'settings:network', 'settings:media', 'settings:logs', 'settings:engine', 'settings:about'];
    const shotViews = views.slice();
    for (const v of views) {
      await switchView(h, v);
      const label = v.replace(':', '-');
      if (shotViews.includes(v)) {
        const f = path.join(SHOTS, `01-${label}.png`);
        await h.cdp.shot(f);
        report.shots.push(f);
      }
      const c = await h.cdp.eval('JSON.stringify(window.__uiAudit.contrast())').then(JSON.parse);
      report.contrast[v] = c;
      const a = await auditCurrentView(h, v);
      report.views.push(a);
      console.log(`[audit] ${v}: interactive=${a.count} contrastFlags=${c.length} hoverChanged=${a.items.filter((x) => x.hoverChanged).length} activeChanged=${a.items.filter((x) => x.activeChanged).length} focusOutlineDim=${a.items.filter((x) => x.focusOutlineContrast != null && x.focusOutlineContrast < 3).length}`);
    }
    await h.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1180, height: 720, deviceScaleFactor: 1, mobile: false });
    await switchView(h, 'chat');
    await h.cdp.shot(path.join(SHOTS, '02-chat-1180x720.png'));
    await h.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    report.consoleErrors = h.cdp.consoleErrors.slice();
    report.exceptions = h.cdp.exceptions.slice();
  } catch (e) {
    report.error = e.stack || String(e);
    console.error('[audit] error:', e);
  } finally {
    try { await h.cleanup(); } catch (e) { /* ignore */ }
    if (INJECT_TMP) { try { fs.unlinkSync(INJECT_TMP); } catch (e) { /* ignore */ } }
  }
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2), 'utf8');
  console.log('[audit] written', OUT_FILE);
})();
