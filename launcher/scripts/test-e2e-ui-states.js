'use strict';
/**
 * v4.7.0 UI 配色与交互状态优化 · E2E 回归（隔离 Electron，真实渲染进程）
 *
 * 覆盖：
 *  F1 智能体来源筛选修复：全部/内置/自定义 真实点击 → 列表过滤、空态、is-active 与 is-on 同步、aria-selected、去掉浏览器默认灰底
 *  F2 键盘焦点环：:focus-visible 统一 2px 青瓷外圈 (rgb(23,107,95))，对比度 ≥ 3:1（WCAG 2.2 SC 2.4.13）
 *  F3 三处输入区 focus-within：输入框获焦时容器边框 + 外圈同步变为焦点环色
 *  F4 hover / active 状态层：次级按钮 hover / active 背景使用 --hover-bg / --press-bg 且彼此可区分；选中导航 hover 有变化；未选中导航无 UA 灰底
 *  F5 禁用按钮：token 化（opacity 1）且文字对比 ≥ 4.5
 *  F6 全视图文本对比度扫描（对话/智能体/模型书架/设置-引擎）零 <4.5 普通文字
 *  F7 tokens.css 已被加载，--pd-* 计算值生效
 *
 * 用法：node scripts/test-e2e-ui-states.js [--out=<json>] [--shots=<dir>]
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { Harness, sleep } = require('./e2e-harness-v44.js');

const ROOT = path.resolve(__dirname, '..');
const argOut = process.argv.find((a) => a.startsWith('--out='));
const argShots = process.argv.find((a) => a.startsWith('--shots='));
const OUT_FILE = argOut ? path.resolve(argOut.slice('--out='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.7.0', 'ui-polish', 'test-e2e-ui-states-results.json');
const SHOTS = argShots ? path.resolve(argShots.slice('--shots='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.7.0', 'ui-polish', 'states');
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });

const TOK = {
  focusRing: 'rgb(23, 107, 95)',
  hoverBg: 'rgb(230, 239, 235)',
  pressBg: 'rgb(213, 227, 222)',
  jadeSoft: 'rgb(223, 238, 233)',
  jadeSoftHover: 'rgb(210, 230, 223)',
  uaGray: 'rgb(240, 240, 240)'
};
const WAIT_STATE = 320; // transition 150ms + 余量
const WAIT_FAST = 60;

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
    return { r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a, g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a, b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a, a };
  };
  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
  const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
  const effBg = (el) => {
    const chain = []; let n = el;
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
  const rgbStr = (c) => 'rgb(' + Math.round(c.r) + ', ' + Math.round(c.g) + ', ' + Math.round(c.b) + ')';
  const desc = (el) => {
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    const cls = (typeof el.className === 'string' ? el.className : '').trim().split(/\\s+/).filter(Boolean).slice(0, 2);
    if (cls.length) s += '.' + cls.join('.');
    return s;
  };
  window.__ux = {
    parse, over, lum, ratio, effBg, rgbStr, desc,
    ratioOf(sel) {
      const el = document.querySelector(sel);
      if (!el) return null;
      const cs = getComputedStyle(el);
      const col = parse(cs.color);
      if (!col) return null;
      const bg = effBg(el);
      const fg = over({ ...col, a: col.a * Number(cs.opacity || 1) }, bg);
      return { sel, color: rgbStr(col), bg: rgbStr(bg), ratio: Math.round(ratio(fg, bg) * 100) / 100 };
    },
    scanContrast() {
      const fails = [];
      let checked = 0;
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
        const px = parseFloat(cs.fontSize) || 12;
        const w = parseInt(cs.fontWeight, 10) || 400;
        const large = px >= 24 || (px >= 18.66 && w >= 700);
        const need = large ? 3 : 4.5;
        const r = ratio(fg, bg);
        checked++;
        if (r < need) fails.push({ sel: desc(el), text: t.slice(0, 24), color: rgbStr(col), bg: rgbStr(bg), ratio: Math.round(r * 100) / 100, need });
      }
      return { checked, fails };
    }
  };
  return true;
})()`;

async function evalJson(h, expr) {
  return JSON.parse(await h.cdp.eval(`JSON.stringify(${expr})`));
}

async function forcePseudo(h, selector, classes, waitMs = WAIT_STATE) {
  await h.cdp.send('DOM.enable');
  await h.cdp.send('CSS.enable');
  const doc = await h.cdp.send('DOM.getDocument', { depth: 0 });
  const q = await h.cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector });
  assert(q && q.nodeId, `forcePseudo: 找不到元素 ${selector}`);
  await h.cdp.send('CSS.forcePseudoState', { nodeId: q.nodeId, forcedPseudoClasses: classes });
  await sleep(waitMs);
  return { nodeId: q.nodeId };
}
async function clearPseudo(h, nodeId) {
  try { await h.cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] }); } catch (e) { /* ignore */ }
  await sleep(WAIT_FAST);
}

async function styleOf(h, selector, props) {
  const list = JSON.stringify(props);
  return evalJson(h, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const cs = getComputedStyle(el); const o = {}; ${list}.forEach((p) => { o[p] = cs[p]; }); return o; })()`);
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
  await sleep(500);
}

function hexOnly(s) { return String(s || '').replace(/^#/, '').toLowerCase(); }

(async () => {
  const h = new Harness();
  const startedAt = new Date().toISOString();
  try {
    await h.launchSession('ui-states');
    await h.cdp.eval(PAGE_HELPERS);

    // ---------- F7 tokens 生效 ----------
    await h.check('F7 tokens.css 已加载且新状态 token 生效', async () => {
      const info = await evalJson(h, `(() => {
        const names = Array.from(document.styleSheets).map((s) => { try { return (s.href || '').split('/').pop(); } catch (e) { return ''; } });
        const cs = getComputedStyle(document.documentElement);
        const body = getComputedStyle(document.body);
        return {
          names,
          pdFocusRing: cs.getPropertyValue('--pd-focus-ring').trim(),
          pdHoverBg: cs.getPropertyValue('--pd-hover-bg').trim(),
          pdDim: cs.getPropertyValue('--pd-dim').trim(),
          pdMuted: cs.getPropertyValue('--pd-muted').trim(),
          bodyDim: body.getPropertyValue('--dim').trim(),
          bodyFocusRing: body.getPropertyValue('--focus-ring').trim(),
          bodyHoverBg: body.getPropertyValue('--hover-bg').trim()
        };
      })()`);
      assert(info.names.includes('tokens.css'), 'index.html 未加载 tokens.css: ' + JSON.stringify(info.names));
      assert.strictEqual(hexOnly(info.pdFocusRing), '176b5f', '--pd-focus-ring 应为 #176b5f，实际 ' + info.pdFocusRing);
      assert.strictEqual(hexOnly(info.pdHoverBg), 'e6efeb', '--pd-hover-bg 应为 #e6efeb，实际 ' + info.pdHoverBg);
      assert.strictEqual(hexOnly(info.pdDim), '5c6a65', '--pd-dim 应为 #5c6a65，实际 ' + info.pdDim);
      assert.strictEqual(hexOnly(info.pdMuted), '4f5d58', '--pd-muted 应为 #4f5d58，实际 ' + info.pdMuted);
      assert.strictEqual(hexOnly(info.bodyDim), '5c6a65', '.shell-b --dim 应指向 --pd-dim，实际 ' + info.bodyDim);
      assert.strictEqual(hexOnly(info.bodyFocusRing), '176b5f', '.shell-b --focus-ring 应指向 --pd-focus-ring，实际 ' + info.bodyFocusRing);
      assert.strictEqual(hexOnly(info.bodyHoverBg), 'e6efeb', '.shell-b --hover-bg 应指向 --pd-hover-bg，实际 ' + info.bodyHoverBg);
      return info;
    });

    // ---------- F2 键盘焦点环 ----------
    await h.check('F2 :focus-visible 焦点环 2px 青瓷色且对比 ≥3:1', async () => {
      const out = [];
      for (const sel of ['#btnNewChat', '#navAgents', '#btnSidebarExpand']) {
        const { nodeId } = await forcePseudo(h, sel, ['focus', 'focus-visible']);
        const st = await styleOf(h, sel, ['outlineStyle', 'outlineWidth', 'outlineColor', 'outlineOffset']);
        // WCAG 2.2 SC 2.4.13：焦点环与「同一像素在未聚焦时的颜色」对比。outline-offset>0 时环画在元素外侧，背景取父级表面；否则取元素自身表面
        const extra = await evalJson(h, `(() => { const el = document.querySelector(${JSON.stringify(sel)}); const cs = getComputedStyle(el); const off = parseFloat(cs.outlineOffset) || 0; const bg = off > 0 && el.parentElement ? window.__ux.effBg(el.parentElement) : window.__ux.effBg(el); const oc = window.__ux.parse(${JSON.stringify(st.outlineColor)}); const r = oc ? window.__ux.ratio(window.__ux.over(oc, bg), bg) : null; return { backdrop: window.__ux.rgbStr(bg), ratio: r == null ? null : Math.round(r * 100) / 100 }; })()`);
        await clearPseudo(h, nodeId);
        assert.strictEqual(st.outlineStyle, 'solid', `${sel} outlineStyle=${st.outlineStyle}`);
        assert.strictEqual(st.outlineWidth, '2px', `${sel} outlineWidth=${st.outlineWidth}`);
        assert.strictEqual(st.outlineColor, TOK.focusRing, `${sel} outlineColor=${st.outlineColor}`);
        assert(extra.ratio >= 3, `${sel} 焦点环对比 ${extra.ratio} < 3`);
        out.push({ sel, color: st.outlineColor, width: st.outlineWidth, offset: st.outlineOffset, ratio: extra.ratio, backdrop: extra.backdrop });
      }
      return out;
    });

    // ---------- F3 输入区 focus-within ----------
    await h.check('F3 输入区获焦时容器边框 + 外圈显示焦点环（composer / 智能体搜索 / 模型筛选）', async () => {
      const cases = [
        { view: 'chat', input: '#input', box: '.b-composer' },
        { view: 'agents', input: '#agentSearch', box: '.b-agsearch' },
        { view: 'models', input: '#modelFilterInput', box: '.b-mfind' }
      ];
      const out = [];
      for (const c of cases) {
        await switchView(h, c.view);
        const before = await styleOf(h, c.box, ['borderTopColor', 'boxShadow']);
        await h.cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(c.input)}); el.focus(); return document.activeElement === el; })()`);
        await sleep(WAIT_STATE);
        const after = await styleOf(h, c.box, ['borderTopColor', 'boxShadow']);
        if (c.view === 'chat') await h.cdp.shot(path.join(SHOTS, '01-composer-focus.png'));
        await h.cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(c.input)}); el.blur(); return true; })()`);
        await sleep(WAIT_STATE);
        assert(before, `找不到容器 ${c.box}`);
        assert(after, `找不到容器 ${c.box}`);
        assert.notStrictEqual(before.borderTopColor, after.borderTopColor, `${c.box} 获焦后边框色未变化`);
        assert(/rgba?\(\s*23,\s*107,\s*95/.test(after.boxShadow), `${c.box} 获焦后 boxShadow 未包含焦点环色: ${after.boxShadow}`);
        assert.strictEqual(after.borderTopColor, TOK.focusRing, `${c.box} 获焦后边框色应为 ${TOK.focusRing}，实际 ${after.borderTopColor}`);
        out.push({ input: c.input, box: c.box, border: `${before.borderTopColor} -> ${after.borderTopColor}` });
      }
      return out;
    });

    // ---------- F4 hover / active 状态层 ----------
    await h.check('F4 按钮与导航 hover / active 状态层可区分，未选中导航无 UA 灰底', async () => {
      await switchView(h, 'chat');
      const props = ['backgroundColor', 'borderTopColor', 'color'];
      // 4.1 次级按钮：#btnLibRunParams（.b-btn.sm）
      const base = await styleOf(h, '#btnLibRunParams', props);
      let f = await forcePseudo(h, '#btnLibRunParams', ['hover'], WAIT_STATE);
      const hov = await styleOf(h, '#btnLibRunParams', props);
      await h.cdp.shot(path.join(SHOTS, '02-btn-hover.png'));
      await h.cdp.send('CSS.forcePseudoState', { nodeId: f.nodeId, forcedPseudoClasses: ['hover', 'active'] });
      await sleep(WAIT_STATE);
      const act = await styleOf(h, '#btnLibRunParams', props);
      await clearPseudo(h, f.nodeId);
      assert.strictEqual(hov.backgroundColor, TOK.hoverBg, `#btnLibRunParams hover bg=${hov.backgroundColor}`);
      assert.strictEqual(act.backgroundColor, TOK.pressBg, `#btnLibRunParams active bg=${act.backgroundColor}`);
      assert.notStrictEqual(hov.backgroundColor, act.backgroundColor, '按钮 hover 与 active 背景应可区分');
      // 4.2 选中导航：#navChat.is-on
      const navBase = await styleOf(h, '#navChat', props);
      f = await forcePseudo(h, '#navChat', ['hover'], WAIT_STATE);
      const navHov = await styleOf(h, '#navChat', props);
      await clearPseudo(h, f.nodeId);
      assert.notStrictEqual(navHov.backgroundColor, navBase.backgroundColor, `选中导航 hover 无变化（${navBase.backgroundColor}）`);
      assert.strictEqual(navHov.backgroundColor, TOK.jadeSoftHover, `选中导航 hover bg=${navHov.backgroundColor}`);
      // 4.3 未选中导航：无浏览器默认灰底
      const navOff = await styleOf(h, '#navAgents', props);
      assert.notStrictEqual(navOff.backgroundColor, TOK.uaGray, '未选中导航仍是 UA 默认灰底');
      assert(['rgba(0, 0, 0, 0)', 'transparent'].includes(navOff.backgroundColor), `未选中导航底色应为透明，实际 ${navOff.backgroundColor}`);
      // 4.4 主按钮：#btnNewChat hover 与 active 不同
      const nbBase = await styleOf(h, '#btnNewChat', props);
      f = await forcePseudo(h, '#btnNewChat', ['hover'], WAIT_STATE);
      const nbHov = await styleOf(h, '#btnNewChat', props);
      await h.cdp.send('CSS.forcePseudoState', { nodeId: f.nodeId, forcedPseudoClasses: ['hover', 'active'] });
      await sleep(WAIT_STATE);
      const nbAct = await styleOf(h, '#btnNewChat', props);
      await clearPseudo(h, f.nodeId);
      assert.notStrictEqual(nbHov.backgroundColor, nbBase.backgroundColor, '#btnNewChat hover 无变化');
      assert.notStrictEqual(nbHov.backgroundColor, nbAct.backgroundColor, '#btnNewChat active 与 hover 相同（无按压态）');
      return { btn: { base: base.backgroundColor, hover: hov.backgroundColor, active: act.backgroundColor }, navOn: { base: navBase.backgroundColor, hover: navHov.backgroundColor }, navOff: navOff.backgroundColor, newChat: { base: nbBase.backgroundColor, hover: nbHov.backgroundColor, active: nbAct.backgroundColor } };
    });

    // ---------- F1 智能体来源筛选修复 ----------
    let agentsShotDone = false;
    await h.check('F1 智能体来源筛选（全部/内置/自定义）真实点击可过滤、空态正确、样式不再回落 UA 灰', async () => {
      await switchView(h, 'agents');
      const readState = () => evalJson(h, `(() => {
        const chips = Array.from(document.querySelectorAll('#agentFilter button')).map((b) => { const cs = getComputedStyle(b); return { filter: b.dataset.filter, cls: b.className, aria: b.getAttribute('aria-selected'), bg: cs.backgroundColor, color: cs.color }; });
        return {
          chips,
          cards: document.querySelectorAll('#agentsGrid .agent-card').length,
          gridHidden: document.getElementById('agentsGrid').hidden,
          emptyHidden: document.getElementById('agentsEmpty').hidden,
          emptyTitle: (document.getElementById('agentsEmptyTitle') || {}).textContent || ''
        };
      })()`);
      const init = await readState();
      assert(init.cards > 0, '初始智能体卡片为 0');
      assert(!init.chips.some((c) => c.bg === TOK.uaGray), '筛选按钮仍是浏览器默认灰底: ' + JSON.stringify(init.chips));
      assert.strictEqual(init.chips.find((c) => c.filter === 'all').bg, TOK.jadeSoft, '「全部」选中底色应为 --jade-soft');
      assert(/is-on/.test(init.chips.find((c) => c.filter === 'all').cls) && /is-active/.test(init.chips.find((c) => c.filter === 'all').cls), '初始「全部」应同时带 is-on 与 is-active');
      const allCount = init.cards;

      // 点「内置」
      await h.click('#agentFilter button[data-filter="builtin"]');
      await sleep(180);
      const builtin = await readState();
      const bChip = builtin.chips.find((c) => c.filter === 'builtin');
      assert(/is-active/.test(bChip.cls) && /is-on/.test(bChip.cls), '「内置」点击后应同时带 is-active 与 is-on: ' + bChip.cls);
      assert.strictEqual(bChip.aria, 'true', '「内置」aria-selected 应为 true');
      assert.strictEqual(bChip.bg, TOK.jadeSoft, '「内置」选中底色应为 --jade-soft，实际 ' + bChip.bg);
      const aChip = builtin.chips.find((c) => c.filter === 'all');
      assert(!/is-active/.test(aChip.cls) && !/is-on/.test(aChip.cls), '「全部」应取消选中（is-active 与 is-on 都移除）: ' + aChip.cls);
      assert.strictEqual(aChip.aria, 'false', '「全部」aria-selected 应为 false');
      assert(builtin.cards > 0 && builtin.cards <= allCount, `「内置」卡片数 ${builtin.cards} 异常（全部 ${allCount}）`);
      assert(!builtin.gridHidden && builtin.emptyHidden, '「内置」有卡片时不应显示空态');

      // 点「自定义」
      await h.click('#agentFilter button[data-filter="custom"]');
      await sleep(180);
      const custom = await readState();
      const cChip = custom.chips.find((c) => c.filter === 'custom');
      assert(/is-active/.test(cChip.cls) && /is-on/.test(cChip.cls), '「自定义」点击后应同时带 is-active 与 is-on: ' + cChip.cls);
      assert.strictEqual(cChip.aria, 'true', '「自定义」aria-selected 应为 true');
      if (custom.cards === 0) {
        assert.strictEqual(custom.gridHidden, true, '无自定义智能体时网格应隐藏');
        assert.strictEqual(custom.emptyHidden, false, '无自定义智能体时应显示空态 #agentsEmpty');
        assert(/自定义/.test(custom.emptyTitle), '空态标题应提示自定义智能体，实际: ' + custom.emptyTitle);
        await h.cdp.shot(path.join(SHOTS, '03-agents-custom-empty.png'));
        agentsShotDone = true;
      } else {
        assert(!custom.gridHidden && custom.emptyHidden, '有自定义智能体时不应显示空态');
      }
      assert(custom.cards <= allCount, '「自定义」卡片数不应超过全部');

      // 回「全部」
      await h.click('#agentFilter button[data-filter="all"]');
      await sleep(180);
      const back = await readState();
      assert.strictEqual(back.cards, allCount, `回到「全部」卡片数 ${back.cards} 应恢复为 ${allCount}`);
      assert(/is-active/.test(back.chips.find((c) => c.filter === 'all').cls) && /is-on/.test(back.chips.find((c) => c.filter === 'all').cls), '回到「全部」应同时带 is-active 与 is-on');
      assert(!/is-active/.test(back.chips.find((c) => c.filter === 'builtin').cls), '回到「全部」后「内置」应取消选中');
      assert(!back.chips.some((c) => c.bg === TOK.uaGray), '筛选按钮出现 UA 灰底');
      return { all: allCount, builtin: builtin.cards, custom: custom.cards, customEmptyShown: !custom.emptyHidden, back: back.cards };
    });

    if (!agentsShotDone) {
      try { await switchView(h, 'agents'); await h.cdp.shot(path.join(SHOTS, '03-agents.png')); } catch (e) { /* ignore */ }
    }

    // ---------- F5 禁用按钮 ----------
    await h.check('F5 禁用按钮不靠半透明糊字：opacity=1 且文字对比 ≥4.5', async () => {
      await switchView(h, 'models');
      let target = await evalJson(h, `(() => { const b = document.querySelector('.mc-actions .btn:disabled'); return b ? b.className : null; })()`);
      let temp = false;
      if (!target) {
        // 页面当前无禁用按钮时，临时禁用「运行参数」按钮计算禁用态样式（不改产品代码）
        await h.cdp.eval(`(() => { const el = document.getElementById('btnLibRunParams'); el.disabled = true; return true; })()`);
        target = '#btnLibRunParams';
        temp = true;
      }
      await sleep(WAIT_STATE);
      const sel = target.startsWith('#') ? target : '.mc-actions .btn:disabled';
      const st = await evalJson(h, `(() => {
        const el = document.querySelector(${JSON.stringify(sel)});
        const cs = getComputedStyle(el);
        const col = window.__ux.parse(cs.color);
        const bg = window.__ux.effBg(el);
        const fg = window.__ux.over({ ...col, a: col.a * Number(cs.opacity || 1) }, bg);
        return { opacity: cs.opacity, color: window.__ux.rgbStr(col), bg: window.__ux.rgbStr(bg), ratio: Math.round(window.__ux.ratio(fg, bg) * 100) / 100, cursor: cs.cursor };
      })()`);
      if (temp) await h.cdp.eval(`(() => { document.getElementById('btnLibRunParams').disabled = false; return true; })()`);
      assert.strictEqual(st.opacity, '1', `禁用按钮 opacity 应为 1，实际 ${st.opacity}`);
      assert(st.ratio >= 4.5, `禁用按钮文字对比 ${st.ratio} < 4.5（${st.color} on ${st.bg}）`);
      return { target: sel, temp, ...st };
    });

    // ---------- F6 全视图文本对比度扫描 ----------
    await h.check('F6 对话 / 智能体 / 模型书架 / 设置-引擎 四视图文本对比度扫描零不达标', async () => {
      const res = {};
      const summary = [];
      for (const v of ['chat', 'agents', 'models', 'settings:engine']) {
        await switchView(h, v);
        const r = await evalJson(h, 'window.__ux.scanContrast()');
        res[v] = r;
        summary.push(`${v}: checked=${r.checked} fails=${r.fails.length}`);
        assert.strictEqual(r.fails.length, 0, `${v} 存在不达标文字: ${JSON.stringify(r.fails.slice(0, 6))}`);
        assert(r.checked > 10, `${v} 扫描到的文字节点过少（${r.checked}），页面可能未渲染`);
      }
      return summary.join('; ');
    });

    await h.check('F6b 历史低对比残留点逐项复查（ctxText / ali-tag / 智能体采样参数标签 / 引擎备份空态）', async () => {
      const out = {};
      await switchView(h, 'chat');
      out.ctxText = await evalJson(h, `window.__ux.ratioOf('#ctxText')`);
      assert(out.ctxText && out.ctxText.ratio >= 4.5, `#ctxText 对比 ${out.ctxText && out.ctxText.ratio}`);
      await switchView(h, 'agents');
      out.aliTag = await evalJson(h, `window.__ux.ratioOf('#agentList .agent-list-item:not(.is-active) .ali-tag') || window.__ux.ratioOf('.agent-list-item:not(.is-active) .ali-tag')`);
      assert(out.aliTag && out.aliTag.ratio >= 4.5, `ali-tag 对比 ${out.aliTag && out.aliTag.ratio}`);
      out.agParam = await evalJson(h, `window.__ux.ratioOf('.b-agpeek .b-sarg span')`);
      assert(out.agParam && out.agParam.ratio >= 4.5, `智能体采样参数标签对比 ${out.agParam && out.agParam.ratio}`);
      await switchView(h, 'settings:engine');
      out.engBackupEmpty = await evalJson(h, `window.__ux.ratioOf('.eng-backup-empty')`);
      if (out.engBackupEmpty) assert(out.engBackupEmpty.ratio >= 4.5, `eng-backup-empty 对比 ${out.engBackupEmpty.ratio}`);
      return out;
    });

    await h.cdp.shot(path.join(SHOTS, '04-final.png'));
  } catch (e) {
    h.results.push({ name: 'harness', status: 'failed', durationMs: 0, detail: String(e.stack || e) });
    console.error('[ui-states] harness error:', e);
    try { await h.cdp.shot(path.join(SHOTS, 'fail-harness.png')); } catch (e2) { /* ignore */ }
  } finally {
    try { await h.cleanup(); } catch (e) { /* ignore */ }
  }

  const failed = h.results.filter((r) => r.status === 'failed').length;
  const passed = h.results.filter((r) => r.status === 'passed').length;
  const report = { suite: 'e2e-ui-states', at: startedAt, finishedAt: new Date().toISOString(), passed, failed, total: h.results.length, tests: h.results, consoleErrors: h.anyConsoleErrors.slice(0, 10) };
  fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2), 'utf8');
  console.log(`\n[ui-states] passed=${passed} failed=${failed} total=${report.total} → ${OUT_FILE}`);
  process.exit(failed ? 1 : 0);
})();
