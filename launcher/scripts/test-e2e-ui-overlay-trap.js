'use strict';
/**
 * v4.7.0 UI 优化 · 第三轮 A E2E：非模态浮层（下拉 / 菜单）焦点陷阱 + 焦点归还（隔离 Electron，真实渲染进程）
 *
 * 覆盖：
 *  O1 模型与思考面板 #modelMenu（role=dialog）：打开即聚焦面板内元素；Tab 首尾循环、连按不穿透；Esc 关闭 → 焦点回 #btnModelPicker
 *  O2 思考设置子菜单 #thinkingMenu（role=menu）：打开即聚焦首个可用菜单项；Tab 只在子菜单内循环；
 *     第 1 次 Esc 只关子菜单（模型面板保持打开，焦点回 #btnThinkingMore）；第 2 次 Esc 才关模型面板
 *  O3 技能菜单 #agentMenu（role=listbox）：打开即聚焦搜索框；Tab 首尾循环；Esc → 焦点回 #btnAgentChip；
 *     点选「通用助手」后菜单关闭且焦点回 #input（原行为不回归）
 *  O4 输入框编辑菜单 #inputCtxMenu（role=menu）：打开聚焦首个可用项；Tab/Shift+Tab 在可用项间循环且菜单不关闭
 *     （旧行为是 Tab 直接关菜单回输入框）；Esc 仍关闭并回 #input
 *  O5 草稿优化浮层 #draftOptPopover（role=dialog）：打开聚焦预览正文 #draftOptResult；Tab 首尾循环；
 *     Esc / 关闭按钮 → 焦点回 #btnOptimizeDraft
 *  O6 叠层优先级：模型面板打开时再开全局搜索 → 模型面板被收起、陷阱切到搜索面板；Esc 后焦点回 #btnModelPicker
 *
 * 用法：node scripts/test-e2e-ui-overlay-trap.js [--out=<json>] [--shots=<dir>]
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { Harness, sleep, pressKey, pressEsc } = require('./e2e-harness-v44.js');

const ROOT = path.resolve(__dirname, '..');
const argOut = process.argv.find((a) => a.startsWith('--out='));
const argShots = process.argv.find((a) => a.startsWith('--shots='));
const OUT_FILE = argOut ? path.resolve(argOut.slice('--out='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.7.0', 'ui-polish', 'round3', 'e2e-overlay-trap-results.json');
const SHOTS = argShots ? path.resolve(argShots.slice('--shots='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.7.0', 'ui-polish', 'round3', 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });

const PAGE_HELPERS = `
(() => {
  const desc = (el) => {
    if (!el) return 'null';
    if (el === document.body) return 'body';
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    const cls = (typeof el.className === 'string' ? el.className : '').trim().split(/\\s+/).filter(Boolean).slice(0, 2);
    if (cls.length) s += '.' + cls.join('.');
    if (el.dataset && el.dataset.cmd) s += '[cmd=' + el.dataset.cmd + ']';
    if (el.dataset && el.dataset.agent) s += '[agent=' + el.dataset.agent + ']';
    if (el.dataset && el.dataset.model) s += '[model]';
    return s;
  };
  const visible = (el) => {
    if (!el || el.hidden || el.closest('[hidden]')) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };
  const focusables = (box) => Array.from(box.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])')).filter(visible);
  window.__ov = { desc, visible, focusables };
  return true;
})()`;

async function evalJson(h, expr) {
  return JSON.parse(await h.cdp.eval(`JSON.stringify(${expr})`));
}

const pressTab = (h, shift = false) => pressKey(h, 'Tab', 'Tab', 9, { modifiers: shift ? 8 : 0 });

async function activeDesc(h) {
  return h.cdp.eval(`window.__ov.desc(document.activeElement)`);
}

async function activeId(h) {
  return h.cdp.eval(`(document.activeElement && document.activeElement.id) || ''`);
}

/** 当前焦点容器信息：在 box 内？焦点描述、可聚焦清单首尾 */
async function boxState(h, boxId) {
  return evalJson(h, `(() => {
    const box = document.getElementById(${JSON.stringify(boxId)});
    const items = window.__ov.focusables(box);
    const a = document.activeElement;
    return {
      hidden: !!box.hidden,
      inside: !!a && box.contains(a),
      active: window.__ov.desc(a),
      count: items.length,
      first: items.length ? window.__ov.desc(items[0]) : '',
      last: items.length ? window.__ov.desc(items[items.length - 1]) : '',
      list: items.map((el) => window.__ov.desc(el))
    };
  })()`);
}

/** 首尾循环 + 连按 Tab 不穿透；返回证据 */
async function verifyTrap(h, boxId, presses) {
  const st = await boxState(h, boxId);
  assert(st.count >= 1, `${boxId} 内没有可聚焦控件`);
  // 末项 → Tab → 首项
  await h.cdp.eval(`(() => { const b = window.__ov.focusables(document.getElementById(${JSON.stringify(boxId)})); b[b.length - 1].focus(); return true; })()`);
  await pressTab(h);
  const wrap = await boxState(h, boxId);
  assert.strictEqual(wrap.inside, true, `${boxId} 末项 Tab 后焦点跑出容器: ${wrap.active}`);
  assert.strictEqual(wrap.active, st.first, `${boxId} 末项 Tab 应回到首项 ${st.first}，实际 ${wrap.active}`);
  // 首项 → Shift+Tab → 末项
  await h.cdp.eval(`(() => { const b = window.__ov.focusables(document.getElementById(${JSON.stringify(boxId)})); b[0].focus(); return true; })()`);
  await pressTab(h, true);
  const wrapBack = await boxState(h, boxId);
  assert.strictEqual(wrapBack.inside, true, `${boxId} 首项 Shift+Tab 后焦点跑出容器: ${wrapBack.active}`);
  assert.strictEqual(wrapBack.active, st.last, `${boxId} 首项 Shift+Tab 应回到末项 ${st.last}，实际 ${wrapBack.active}`);
  // 连按 Tab：始终留在容器内
  const n = presses || st.count + 4;
  const trail = [];
  for (let i = 0; i < n; i++) {
    await pressTab(h);
    const cur = await boxState(h, boxId);
    trail.push(cur.active);
    assert.strictEqual(cur.inside, true, `${boxId} 第 ${i + 1} 次 Tab 后焦点穿透到浮层外: ${cur.active}`);
  }
  return { count: st.count, first: st.first, last: st.last, wrap: wrap.active, wrapBack: wrapBack.active, trail: trail.slice(0, 6) };
}

async function openModelMenu(h) {
  const r = await h.cdp.eval(`(() => {
    const b = document.getElementById('btnModelPicker');
    if (!window.__ov.visible(b)) return 'invisible';
    b.focus();
    b.click();
    return 'ok';
  })()`);
  assert.strictEqual(r, 'ok', '#btnModelPicker 不可见，无法打开模型面板');
  await h.cdp.waitFor(`!document.getElementById('modelMenu').hidden`, { timeout: 3000, label: '模型面板打开' });
  await sleep(160);
}

(async () => {
  const h = new Harness();
  const startedAt = new Date().toISOString();
  try {
    await h.launchSession('ui-overlay-trap');
    await h.cdp.eval(PAGE_HELPERS);

    // ---------- O1 模型与思考面板 ----------
    await h.check('O1 模型与思考面板 #modelMenu：打开即聚焦面板内；Tab 首尾循环不穿透；Esc 后焦点回 #btnModelPicker', async () => {
      await openModelMenu(h);
      const st = await boxState(h, 'modelMenu');
      assert.strictEqual(st.hidden, false, '模型面板应已打开');
      assert.strictEqual(st.inside, true, `打开模型面板后焦点未进入面板: ${st.active}`);
      assert(st.count >= 2, `模型面板可聚焦项只有 ${st.count} 个，测试无区分度`);
      const trap = await verifyTrap(h, 'modelMenu');
      await h.cdp.shot(path.join(SHOTS, 'o1-model-menu.png'));
      await pressEsc(h);
      await h.cdp.waitFor(`document.getElementById('modelMenu').hidden`, { timeout: 2000, label: '模型面板 Esc 关闭' });
      await sleep(120);
      const back = await activeId(h);
      const aria = await h.cdp.eval(`document.getElementById('btnModelPicker').getAttribute('aria-expanded')`);
      assert.strictEqual(back, 'btnModelPicker', `Esc 后焦点应回到 #btnModelPicker，实际 #${back}`);
      assert.strictEqual(aria, 'false', 'aria-expanded 应复位为 false');
      return { openedFocus: st.active, count: st.count, first: trap.first, last: trap.last, items: st.list.slice(0, 8), back: '#' + back };
    });

    // ---------- O2 思考设置子菜单 ----------
    await h.check('O2 思考子菜单 #thinkingMenu：打开焦点进子菜单；Tab 只在子菜单内循环；两次 Esc 逐层关闭并归还焦点', async () => {
      await openModelMenu(h);
      const canOpen = await h.cdp.eval(`(() => { const b = document.getElementById('btnThinkingMore'); if (!b || b.disabled) return 'disabled:' + (b ? b.title : 'missing'); b.focus(); b.click(); return 'ok'; })()`);
      assert.strictEqual(canOpen, 'ok', '#btnThinkingMore 不可用: ' + canOpen);
      await h.cdp.waitFor(`!document.getElementById('thinkingMenu').hidden`, { timeout: 3000, label: '思考子菜单打开' });
      await sleep(140);

      // 1) 真实状态：隔离环境测试模型的档位画像里没有任何「可设为全局默认」的档位 → 菜单项全部 disabled
      //    产品兜底：焦点落在子菜单容器本身（tabindex=-1）；Tab 被陷阱接住留在容器；Esc 归还 ⋯ 按钮
      const st = await boxState(h, 'thinkingMenu');
      const real = await evalJson(h, `(() => {
        const m = document.getElementById('thinkingMenu');
        const a = document.activeElement;
        const items = Array.from(m.querySelectorAll('.thinking-menu-item'));
        return { activeIsMenu: a === m, menuTabindex: m.getAttribute('tabindex'), total: items.length, enabled: items.filter((b) => !b.disabled).length, activeDesc: window.__ov.desc(a) };
      })()`);
      assert.strictEqual(st.inside, true, `思考子菜单打开后焦点未进入子菜单: ${st.active}`);
      if (real.enabled > 0) {
        assert.strictEqual(real.activeIsMenu, false, '有可用菜单项时应聚焦菜单项而非容器');
        assert(st.count >= 1, '已启用菜单项时焦点陷阱应至少找到 1 项');
      } else {
        assert.strictEqual(real.activeIsMenu, true, `无可用菜单项时焦点应落在 #thinkingMenu 容器本身，实际 ${real.activeDesc}`);
        assert.strictEqual(real.menuTabindex, '-1', '#thinkingMenu 兜底聚焦时应带 tabindex=-1');
      }
      // 真实状态下连按 Tab/Shift+Tab：焦点不离开子菜单
      const realTrail = [];
      for (const shift of [false, true, false, false]) {
        await pressTab(h, shift);
        const cur = await boxState(h, 'thinkingMenu');
        realTrail.push(cur.active);
        assert.strictEqual(cur.inside, true, `思考子菜单（真实状态）Tab 后焦点穿透: ${cur.active}`);
      }
      await h.cdp.shot(path.join(SHOTS, 'o2-thinking-menu.png'));

      // 第 1 次 Esc：只关子菜单，模型面板保持打开，焦点回 #btnThinkingMore
      await pressEsc(h);
      await h.cdp.waitFor(`document.getElementById('thinkingMenu').hidden`, { timeout: 2000, label: '思考子菜单 Esc 关闭' });
      await sleep(140);
      const after1 = await evalJson(h, `(() => ({
        modelOpen: !document.getElementById('modelMenu').hidden,
        thinkOpen: !document.getElementById('thinkingMenu').hidden,
        activeId: (document.activeElement && document.activeElement.id) || '',
        active: window.__ov.desc(document.activeElement),
        moreAria: document.getElementById('btnThinkingMore').getAttribute('aria-expanded')
      }))()`);
      assert.strictEqual(after1.thinkOpen, false, '第 1 次 Esc 应关闭思考子菜单');
      assert.strictEqual(after1.modelOpen, true, '第 1 次 Esc 不应连模型面板一起关闭');
      assert.strictEqual(after1.activeId, 'btnThinkingMore', `第 1 次 Esc 后焦点应回到 #btnThinkingMore，实际 ${after1.active}`);
      assert.strictEqual(after1.moreAria, 'false', '#btnThinkingMore aria-expanded 应复位为 false');

      // 2) 多可用项循环：隔离环境没有真实可用项 → 临时向已打开的子菜单追加 2 个可用菜单项（仅测试 DOM，不改产品逻辑）
      await h.cdp.eval(`(() => { const b = document.getElementById('btnThinkingMore'); b.focus(); b.click(); return true; })()`);
      await h.cdp.waitFor(`!document.getElementById('thinkingMenu').hidden`, { timeout: 3000, label: '思考子菜单第二次打开' });
      await sleep(120);
      await h.cdp.eval(`(() => {
        const m = document.getElementById('thinkingMenu');
        window.__synthOn = true;
        window.__synthAct = '';
        window.__synthRebuilds = 0;
        const make = () => {
          for (let i = 0; i < 2; i++) {
            const b = document.createElement('button');
            b.type = 'button'; b.className = 'thinking-menu-item is-test-synth'; b.setAttribute('role', 'menuitem'); b.dataset.act = 'test-synth-' + i;
            b.textContent = '临时测试菜单项 ' + (i + 1);
            m.append(b);
          }
        };
        make();
        // 产品会在状态轮询 / 设置刷新时重绘已打开的子菜单（清空后重建节点）。
        // 临时测试项不是产品数据，重建后会消失 —— 观察者立即补回，并模拟"真实可用项存在时产品找回原焦点"的结果，
        // 这样测试不再受轮询时机影响，也不依赖产品为测试项保留焦点。
        m.addEventListener('focusin', (e) => {
          const t = e.target;
          if (t && t.classList && t.classList.contains('is-test-synth')) window.__synthAct = t.dataset.act || '';
        }, true);
        if (!window.__synthObs) {
          window.__synthObs = new MutationObserver(() => {
            if (!window.__synthOn || m.hidden) return;
            if (m.querySelector('.is-test-synth')) return;
            make();
            window.__synthRebuilds += 1;
            if (window.__synthAct) {
              const again = Array.from(m.querySelectorAll('.is-test-synth')).find((n) => n.dataset.act === window.__synthAct);
              if (again) again.focus({ preventScroll: true });
            }
          });
          window.__synthObs.observe(m, { childList: true });
        }
        return true;
      })()`);
      const syn = await boxState(h, 'thinkingMenu');
      assert.strictEqual(syn.count, 2, `追加 2 个临时菜单项后可聚焦项应为 2，实际 ${syn.count}`);
      const trap = await verifyTrap(h, 'thinkingMenu', 6);
      const synthRebuilds = await h.cdp.eval(`(() => { window.__synthOn = false; window.__synthAct = ''; if (window.__synthObs) window.__synthObs.disconnect(); return window.__synthRebuilds || 0; })()`);
      await h.cdp.eval(`(() => { document.querySelectorAll('#thinkingMenu .is-test-synth').forEach((n) => n.remove()); const b = document.getElementById('btnThinkingMore'); b.focus(); return true; })()`);

      // 关闭第二次打开的子菜单（Esc）→ 模型面板仍开；再 Esc 才关模型面板，焦点回 #btnModelPicker
      await pressEsc(h);
      await h.cdp.waitFor(`document.getElementById('thinkingMenu').hidden`, { timeout: 2000, label: '思考子菜单（第二次）Esc 关闭' });
      await sleep(120);
      const afterSynEsc = await evalJson(h, `({ modelOpen: !document.getElementById('modelMenu').hidden, activeId: (document.activeElement && document.activeElement.id) || '' })`);
      assert.strictEqual(afterSynEsc.modelOpen, true, '关闭子菜单后模型面板应保持打开');
      assert.strictEqual(afterSynEsc.activeId, 'btnThinkingMore', `关闭子菜单后焦点应回到 #btnThinkingMore，实际 #${afterSynEsc.activeId}`);
      await pressEsc(h);
      await h.cdp.waitFor(`document.getElementById('modelMenu').hidden`, { timeout: 2000, label: '再次 Esc 关闭模型面板' });
      await sleep(120);
      const back = await activeId(h);
      assert.strictEqual(back, 'btnModelPicker', `关闭模型面板后焦点应回到 #btnModelPicker，实际 #${back}`);
      return { real, realTrail, afterFirstEsc: after1, trapWith2Items: { first: trap.first, last: trap.last, wrap: trap.wrap, wrapBack: trap.wrapBack, menuRebuildsDuringTest: synthRebuilds }, afterSyntheticEsc: afterSynEsc, afterSecondEsc: '#' + back };
    });

    // ---------- O3 技能菜单 ----------
    await h.check('O3 技能菜单 #agentMenu：打开聚焦搜索框；Tab 首尾循环；Esc 回 #btnAgentChip；点选技能后焦点回 #input', async () => {
      const r = await h.cdp.eval(`(() => { const b = document.getElementById('btnAgentChip'); if (!window.__ov.visible(b)) return 'invisible'; b.focus(); b.click(); return 'ok'; })()`);
      assert.strictEqual(r, 'ok', '#btnAgentChip 不可见');
      await h.cdp.waitFor(`!document.getElementById('agentMenu').hidden`, { timeout: 3000, label: '技能菜单打开' });
      await sleep(180);
      const st = await boxState(h, 'agentMenu');
      assert.strictEqual(st.inside, true, `技能菜单打开后焦点未进入菜单: ${st.active}`);
      const focusedIsSearch = await h.cdp.eval(`!!(document.activeElement && document.activeElement.matches && document.activeElement.matches('[data-agent-menu-search]'))`);
      assert.strictEqual(focusedIsSearch, true, `打开技能菜单后应聚焦搜索框，实际 ${st.active}`);
      assert(st.count >= 4, `技能菜单可聚焦项只有 ${st.count} 个`);
      const trap = await verifyTrap(h, 'agentMenu');
      await h.cdp.shot(path.join(SHOTS, 'o3-agent-menu.png'));

      // 重渲染保焦：聚焦分组标题 → 激活（展开/收起，触发整菜单重建）→ 焦点仍在同一分组的新标题上
      const toggleRes = await evalJson(h, `(() => {
        const m = document.getElementById('agentMenu');
        const toggles = Array.from(m.querySelectorAll('[data-toggle-group]'));
        const t = toggles.find((n) => n.dataset.toggleGroup === 'common') || toggles[0];
        const key = t.dataset.toggleGroup;
        const before = t.getAttribute('aria-expanded');
        t.focus();
        t.click();
        const rebuilt = m.querySelector('[data-toggle-group="' + key + '"]');
        const after = rebuilt ? rebuilt.getAttribute('aria-expanded') : '';
        const a = document.activeElement;
        const focusKept = !!(a && a.dataset && a.dataset.toggleGroup === key && m.contains(a));
        const active = window.__ov.desc(a);
        if (rebuilt) rebuilt.click();
        const again = m.querySelector('[data-toggle-group="' + key + '"]');
        return { key, before, after, focusKept, active, restored: again ? again.getAttribute('aria-expanded') : '' };
      })()`);
      assert.notStrictEqual(toggleRes.after, toggleRes.before, '分组标题激活后展开状态应切换');
      assert.strictEqual(toggleRes.focusKept, true, `菜单重绘后焦点应留在同一分组标题，实际 ${toggleRes.active}`);
      assert.strictEqual(toggleRes.restored, toggleRes.before, '再次激活后应恢复原展开状态');

      await pressEsc(h);
      await h.cdp.waitFor(`document.getElementById('agentMenu').hidden`, { timeout: 2000, label: '技能菜单 Esc 关闭' });
      await sleep(120);
      const back = await evalJson(h, `(() => ({ id: (document.activeElement && document.activeElement.id) || '', desc: window.__ov.desc(document.activeElement), aria: document.getElementById('btnAgentChip').getAttribute('aria-expanded') }))()`);
      assert.strictEqual(back.id, 'btnAgentChip', `Esc 后焦点应回到 #btnAgentChip，实际 ${back.desc}`);
      assert.strictEqual(back.aria, 'false', 'aria-expanded 应复位为 false');

      // 再开一次：点选「通用助手」，菜单关闭且焦点回到输入框（原有"选择后即可输入"行为不变）
      await h.cdp.eval(`(() => { const b = document.getElementById('btnAgentChip'); b.focus(); b.click(); return true; })()`);
      await h.cdp.waitFor(`!document.getElementById('agentMenu').hidden`, { timeout: 3000, label: '技能菜单第二次打开' });
      await sleep(150);
      const picked = await h.cdp.eval(`(() => {
        const item = document.querySelector('#agentMenu .am-item[data-agent="general"]');
        if (!item) return 'missing';
        item.focus();
        item.click();
        return 'ok';
      })()`);
      assert.strictEqual(picked, 'ok', '找不到 #agentMenu 里的「通用助手」项');
      await h.cdp.waitFor(`document.getElementById('agentMenu').hidden`, { timeout: 2000, label: '选择后技能菜单关闭' });
      await sleep(150);
      const afterPick = await activeDesc(h);
      assert.strictEqual(afterPick, 'textarea#input', `点选技能后焦点应回到 #input，实际 ${afterPick}`);
      return { openedFocus: st.active, count: st.count, items: st.list.slice(0, 6), trap: { wrap: trap.wrap, wrapBack: trap.wrapBack }, groupToggleFocusKept: toggleRes, backEsc: '#' + back.id, afterPick };
    });

    // ---------- O4 输入框编辑菜单 ----------
    await h.check('O4 输入框编辑菜单 #inputCtxMenu：Tab/Shift+Tab 在可用项间循环且不关菜单；Esc 关闭并回 #input', async () => {
      await h.setInput('#input', '键盘菜单测试文本');
      await h.cdp.eval(`(() => { const i = document.getElementById('input'); i.focus(); i.setSelectionRange(0, 2); i.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 360, clientY: 420 })); return true; })()`);
      await h.cdp.waitFor(`(() => { const m = document.getElementById('inputCtxMenu'); return m && !m.hidden && m.querySelectorAll('.ctx-item').length > 0; })()`, { timeout: 4000, label: '输入框编辑菜单打开' });
      await sleep(160);
      const st = await boxState(h, 'inputCtxMenu');
      assert.strictEqual(st.inside, true, `右键菜单打开后焦点未进入菜单: ${st.active}`);
      const enabled = await evalJson(h, `(() => Array.from(document.querySelectorAll('#inputCtxMenu .ctx-item')).filter((b) => !b.disabled && window.__ov.visible(b)).map((b) => window.__ov.desc(b)))()`);
      assert(enabled.length >= 1, '右键菜单没有可用项');
      assert(enabled.includes(st.active), `初始焦点 ${st.active} 不在可用项列表 ${enabled.join(',')} 中`);
      await h.cdp.shot(path.join(SHOTS, 'o4-input-ctx.png'));

      // Tab 从首项 → 次项（单可用项时停留在自身），且菜单保持打开
      const tabFromFirst = await evalJson(h, `(() => {
        const items = Array.from(document.querySelectorAll('#inputCtxMenu .ctx-item')).filter((b) => !b.disabled && window.__ov.visible(b));
        items[0].focus();
        return { n: items.length, first: window.__ov.desc(items[0]), second: items.length > 1 ? window.__ov.desc(items[1]) : window.__ov.desc(items[0]), last: window.__ov.desc(items[items.length - 1]) };
      })()`);
      await pressTab(h);
      const afterTab = await boxState(h, 'inputCtxMenu');
      assert.strictEqual(afterTab.hidden, false, 'Tab 不应关闭输入框编辑菜单（旧行为是关闭）');
      assert.strictEqual(afterTab.active, tabFromFirst.second, `首项按 Tab 应到 ${tabFromFirst.second}，实际 ${afterTab.active}`);
      // 首项 Shift+Tab → 末项
      await h.cdp.eval(`(() => { const items = Array.from(document.querySelectorAll('#inputCtxMenu .ctx-item')).filter((b) => !b.disabled && window.__ov.visible(b)); items[0].focus(); return true; })()`);
      await pressTab(h, true);
      const afterShift = await boxState(h, 'inputCtxMenu');
      assert.strictEqual(afterShift.hidden, false, 'Shift+Tab 不应关闭输入框编辑菜单');
      assert.strictEqual(afterShift.active, tabFromFirst.last, `首项 Shift+Tab 应到末项 ${tabFromFirst.last}，实际 ${afterShift.active}`);
      // 末项 Tab → 首项
      await pressTab(h);
      const afterWrap = await boxState(h, 'inputCtxMenu');
      assert.strictEqual(afterWrap.active, tabFromFirst.first, `末项 Tab 应回到首项 ${tabFromFirst.first}，实际 ${afterWrap.active}`);
      assert.strictEqual(afterWrap.inside, true, 'Tab 循环后焦点应留在菜单内');
      // Esc 关闭并归还输入框
      await pressEsc(h);
      await h.cdp.waitFor(`document.getElementById('inputCtxMenu').hidden`, { timeout: 2000, label: '输入框编辑菜单 Esc 关闭' });
      await sleep(120);
      const back = await activeDesc(h);
      assert.strictEqual(back, 'textarea#input', `Esc 后焦点应回到 #input，实际 ${back}`);
      return { enabled, openedFocus: st.active, first: tabFromFirst.first, second: tabFromFirst.second, last: tabFromFirst.last, afterTab: afterTab.active, afterShiftTab: afterShift.active, afterWrap: afterWrap.active, back };
    });

    // ---------- O5 草稿优化浮层 ----------
    await h.check('O5 草稿优化浮层 #draftOptPopover：打开聚焦预览正文；Tab 首尾循环；Esc / 关闭按钮 → 焦点回 #btnOptimizeDraft', async () => {
      await h.setInput('#input', '帮我写一段产品介绍，突出本地推理与隐私');
      const r = await h.cdp.eval(`(() => { const b = document.getElementById('btnOptimizeDraft'); if (!window.__ov.visible(b) || b.disabled) return 'unavailable'; b.focus(); b.click(); return 'ok'; })()`);
      assert.strictEqual(r, 'ok', '#btnOptimizeDraft 不可用: ' + r);
      await h.cdp.waitFor(`!document.getElementById('draftOptPopover').hidden`, { timeout: 3000, label: '草稿优化浮层打开' });
      await sleep(180);
      const st = await boxState(h, 'draftOptPopover');
      assert.strictEqual(st.inside, true, `草稿优化浮层打开后焦点未进入浮层: ${st.active}`);
      assert.strictEqual(await activeId(h), 'draftOptResult', `打开后应聚焦预览正文 #draftOptResult，实际 ${st.active}`);
      assert(st.count >= 4, `草稿优化浮层可聚焦项只有 ${st.count} 个`);
      const trap = await verifyTrap(h, 'draftOptPopover');
      await h.cdp.shot(path.join(SHOTS, 'o5-draft-opt.png'));

      await pressEsc(h);
      await h.cdp.waitFor(`document.getElementById('draftOptPopover').hidden`, { timeout: 2000, label: '草稿优化浮层 Esc 关闭' });
      await sleep(120);
      const backEsc = await evalJson(h, `({ id: (document.activeElement && document.activeElement.id) || '', desc: window.__ov.desc(document.activeElement) })`);
      assert.strictEqual(backEsc.id, 'btnOptimizeDraft', `Esc 后焦点应回到 #btnOptimizeDraft，实际 ${backEsc.desc}`);

      // 再开 → 聚焦关闭按钮并点击关闭 → 焦点同样归还
      await h.cdp.eval(`(() => { const b = document.getElementById('btnOptimizeDraft'); b.click(); return true; })()`);
      await h.cdp.waitFor(`!document.getElementById('draftOptPopover').hidden`, { timeout: 3000, label: '草稿优化浮层第二次打开' });
      await sleep(160);
      await h.cdp.eval(`(() => { const b = document.getElementById('btnDraftOptClose'); b.focus(); b.click(); return true; })()`);
      await h.cdp.waitFor(`document.getElementById('draftOptPopover').hidden`, { timeout: 2000, label: '草稿优化浮层关闭' });
      await sleep(120);
      const backBtn = await evalJson(h, `({ id: (document.activeElement && document.activeElement.id) || '', desc: window.__ov.desc(document.activeElement) })`);
      assert.strictEqual(backBtn.id, 'btnOptimizeDraft', `点关闭按钮后焦点应回到 #btnOptimizeDraft，实际 ${backBtn.desc}`);

      // 清理输入，避免影响后续断言
      await h.setInput('#input', '');
      return { openedFocus: st.active, count: st.count, first: trap.first, last: trap.last, items: st.list, trap: { wrap: trap.wrap, wrapBack: trap.wrapBack }, backEsc: '#' + backEsc.id, backBtn: '#' + backBtn.id };
    });

    // ---------- O6 叠层优先级 ----------
    await h.check('O6 叠层优先级：模型面板打开时点顶部搜索 → 模型面板被收起、陷阱切到搜索面板；Esc 后焦点回 #btnModelPicker', async () => {
      await openModelMenu(h);
      // 浮层打开期间 Ctrl+K 被 isOverlayBlockingShortcuts() 拦截（既有设计：快捷键让位于浮层），这里走鼠标点击入口
      await h.cdp.eval(`(() => { document.getElementById('globalSearchBtn').click(); return true; })()`);
      await h.cdp.waitFor(`(() => { const p = document.getElementById('searchPalette'); return p && !p.hidden && document.activeElement && document.activeElement.id === 'searchPaletteInput'; })()`, { timeout: 3000, label: '全局搜索面板打开并聚焦' });
      const st = await evalJson(h, `(() => ({
        modelHidden: document.getElementById('modelMenu').hidden,
        modelAria: document.getElementById('btnModelPicker').getAttribute('aria-expanded'),
        active: window.__ov.desc(document.activeElement)
      }))()`);
      assert.strictEqual(st.modelHidden, true, '打开全局搜索时模型面板应被收起');
      assert.strictEqual(st.modelAria, 'false', '模型按钮 aria-expanded 应复位');
      const trap = await verifyTrap(h, 'searchPalette', 6);
      await pressEsc(h);
      await h.cdp.waitFor(`document.getElementById('searchPalette').hidden`, { timeout: 2000, label: '搜索面板 Esc 关闭' });
      await sleep(150);
      const back = await activeId(h);
      assert.strictEqual(back, 'btnModelPicker', `搜索关闭后焦点应回到 #btnModelPicker，实际 #${back}`);
      return { afterOpen: { modelHidden: st.modelHidden, modelAria: st.modelAria, active: st.active }, trap: { first: trap.first, last: trap.last, wrap: trap.wrap }, back: '#' + back };
    });

    await h.cdp.shot(path.join(SHOTS, 'o6-final.png'));
    const errs = h.cdp.consoleErrors.slice(0, 5);
    if (errs.length) console.log('  [note] console errors:', JSON.stringify(errs));
  } catch (e) {
    h.results.push({ name: 'harness', status: 'failed', durationMs: 0, detail: String(e.stack || e) });
    console.error('[ui-overlay-trap] harness error:', e);
    try { await h.cdp.shot(path.join(SHOTS, 'fail-harness.png')); } catch (e2) { /* ignore */ }
  } finally {
    try { await h.cleanup(); } catch (e) { /* ignore */ }
  }

  const failed = h.results.filter((r) => r.status === 'failed').length;
  const passed = h.results.filter((r) => r.status === 'passed').length;
  const report = { suite: 'e2e-ui-overlay-trap', at: startedAt, finishedAt: new Date().toISOString(), passed, failed, total: h.results.length, tests: h.results, consoleErrors: h.anyConsoleErrors.slice(0, 10) };
  fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2), 'utf8');
  console.log(`\n[ui-overlay-trap] passed=${passed} failed=${failed} total=${report.total} → ${OUT_FILE}`);
  process.exit(failed ? 1 : 0);
})();
