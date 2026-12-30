'use strict';
/**
 * v4.7.0 UI 优化 · 第二轮 E2E：设置页视觉收尾 + 键盘可达性（隔离 Electron，真实渲染进程）
 *
 * 覆盖：
 *  S0 tokens：--pd-switch-off / --pd-switch-off-hover 生效
 *  S1 设置字段行：服务端口 + 「应用」同行；上下文长度 + tokens chip 同行；GPU 下拉 + 自定义层数（240px）同行
 *  S2 引擎更新页：无更新卡时 .eng-current 占满整行；有更新卡时恢复左列 + 右列更新卡
 *  S3 媒体页：「保存媒体设置」已移出 whisper 卡片，位于最后一个媒体卡片之后（页面级操作行）
 *  S4 运行日志：info / ok / warn / error / sys / cmd 六级别对日志底 ≥4.5:1，且整页对比扫描 0 不达标
 *  S5 开关：关闭态轨道 ≥3:1、hover 变深、开启+hover 用 --jade-hover、:focus-visible 在 .switch-track 上画 2px 青瓷环
 *  S6 键盘可达性：
 *      S6a 全局搜索（Ctrl+K）：Tab 首尾循环、连按 Tab 不离开面板、Esc 后焦点回到触发输入框
 *      S6b 技能库弹窗：Tab 首尾循环、Esc 后焦点回到 #btnOpenSkills
 *      S6c 新建智能体弹窗：Tab 首尾循环、连按 Tab 不离开弹窗、Esc 后焦点回到 #btnNewAgent2
 *      S6d 运行参数抽屉：Esc / 取消 关闭后焦点回到 #btnLibRunParams，aria-expanded 复位
 *      S6e 五个 .modal-root 都有 [role=dialog] 主体（焦点陷阱容器可解析）
 *
 * 用法：node scripts/test-e2e-ui-settings-kbd.js [--out=<json>] [--shots=<dir>]
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { Harness, sleep, pressKey, pressEsc } = require('./e2e-harness-v44.js');

const pressCtrlK = async (h) => {
  const base = { modifiers: 2, key: 'k', code: 'KeyK', windowsVirtualKeyCode: 75, nativeVirtualKeyCode: 75 };
  await h.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
  await sleep(35);
  await h.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  await sleep(110);
};

const ROOT = path.resolve(__dirname, '..');
const argOut = process.argv.find((a) => a.startsWith('--out='));
const argShots = process.argv.find((a) => a.startsWith('--shots='));
const OUT_FILE = argOut ? path.resolve(argOut.slice('--out='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.7.0', 'ui-polish', 'round2', 'e2e-settings-kbd-results.json');
const SHOTS = argShots ? path.resolve(argShots.slice('--shots='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.7.0', 'ui-polish', 'round2', 'kbd');
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });

const TOK = {
  focusRing: 'rgb(23, 107, 95)',
  jade: 'rgb(23, 107, 95)',
  jadeHover: 'rgb(14, 83, 73)',
  switchOff: 'rgb(123, 147, 139)',       // #7b938b
  switchOffHover: 'rgb(104, 131, 122)'   // #68837a
};
const WAIT_STATE = 320;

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
    if (!el) return 'null';
    if (el === document.body) return 'body';
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    const cls = (typeof el.className === 'string' ? el.className : '').trim().split(/\\s+/).filter(Boolean).slice(0, 2);
    if (cls.length) s += '.' + cls.join('.');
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
  window.__ux = {
    parse, over, lum, ratio, effBg, rgbStr, desc, visible, focusables,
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
        if (!visible(el)) continue;
        seen.add(el);
        const cs = getComputedStyle(el);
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

async function openSettings(h, set) {
  const isOpen = await h.cdp.eval(`document.body.dataset.drawer === 'open'`);
  if (!isOpen) await h.cdp.eval(`(() => { document.getElementById('btnSettings').click(); return true; })()`);
  await h.cdp.eval(`(() => { const b = document.querySelector('.set-nav-item[data-set="${set}"]'); if (b) b.click(); return true; })()`);
  await sleep(480);
}

async function switchView(h, view) {
  if (view === 'chat') await h.cdp.eval(`(() => { document.getElementById('navChat').click(); return true; })()`);
  else if (view === 'agents') await h.cdp.eval(`(() => { document.getElementById('navAgents').click(); return true; })()`);
  await sleep(480);
}

const pressTab = (h, shift = false) => pressKey(h, 'Tab', 'Tab', 9, { modifiers: shift ? 8 : 0 });

async function activeInfo(h) {
  return evalJson(h, `(() => { const a = document.activeElement; return { desc: window.__ux.desc(a), id: a ? a.id || '' : '', inside: null }; })()`);
}

async function trapOpenedBy(h, boxId) {
  return evalJson(h, `(() => {
    const box = document.getElementById(${JSON.stringify(boxId)});
    const items = window.__ux.focusables(box);
    if (!items.length) return { error: 'no-focusables' };
    const first = items[0], last = items[items.length - 1];
    last.focus();
    return { count: items.length, first: window.__ux.desc(first), last: window.__ux.desc(last), focusedBefore: window.__ux.desc(document.activeElement) };
  })()`);
}

(async () => {
  const h = new Harness();
  const startedAt = new Date().toISOString();
  try {
    await h.launchSession('ui-settings-kbd');
    await h.cdp.eval(PAGE_HELPERS);

    // ---------- S0 tokens ----------
    await h.check('S0 tokens.css 新增开关轨道 token 并已生效', async () => {
      const info = await evalJson(h, `(() => {
        const cs = getComputedStyle(document.documentElement);
        return { off: cs.getPropertyValue('--pd-switch-off').trim(), offHover: cs.getPropertyValue('--pd-switch-off-hover').trim() };
      })()`);
      assert.strictEqual(info.off.toLowerCase(), '#7b938b', '--pd-switch-off 应为 #7b938b，实际 ' + info.off);
      assert.strictEqual(info.offHover.toLowerCase(), '#68837a', '--pd-switch-off-hover 应为 #68837a，实际 ' + info.offHover);
      return info;
    });

    // ---------- S1 设置字段行 ----------
    await h.check('S1 设置字段行：端口+应用、上下文+tokens、GPU 下拉+自定义层数 均同行不换行', async () => {
      await openSettings(h, 'service');
      const svc = await evalJson(h, `(() => {
        const m = (el) => { const b = el.getBoundingClientRect(); return { left: Math.round(b.left), right: Math.round(b.right), top: Math.round(b.top), bottom: Math.round(b.bottom), w: Math.round(b.width), cy: Math.round((b.top + b.bottom) / 2) }; };
        const input = document.getElementById('inputPort');
        const btn = document.getElementById('btnPortSave');
        const row = input.closest('.field-row');
        return { input: m(input), btn: m(btn), rowH: Math.round(row.getBoundingClientRect().height), rowW: Math.round(row.getBoundingClientRect().width), inputH: Math.round(input.getBoundingClientRect().height) };
      })()`);
      await h.cdp.shot(path.join(SHOTS, 's1-service.png'));
      assert(svc.input.w <= 230, `#inputPort 宽 ${svc.input.w}px 仍未限宽`);
      assert(Math.abs(svc.input.cy - svc.btn.cy) <= 4, `#inputPort 与 #btnPortSave 不同行: cy ${svc.input.cy} vs ${svc.btn.cy}`);
      assert(svc.btn.left >= svc.input.right, `#btnPortSave 仍在输入框下方（left ${svc.btn.left} < input.right ${svc.input.right}）`);

      await h.cdp.eval(`(() => { document.querySelector('.set-nav-item[data-set="inference"]').click(); return true; })()`);
      await sleep(450);
      const inf = await evalJson(h, `(() => {
        const m = (el) => { const b = el.getBoundingClientRect(); return { left: Math.round(b.left), right: Math.round(b.right), top: Math.round(b.top), w: Math.round(b.width), cy: Math.round((b.top + b.bottom) / 2) }; };
        const ctx = document.getElementById('inputCtx');
        const chip = ctx.closest('.field-row').querySelector('.chip');
        const gpu = document.getElementById('selectGpu');
        const custom = document.getElementById('inputGpuCustom');
        const sec = document.querySelector('.set-section[data-set="inference"]');
        return { ctx: m(ctx), chip: chip ? m(chip) : null, gpu: m(gpu), custom: m(custom), secInner: Math.round(sec.clientWidth - 40) };
      })()`);
      await h.cdp.shot(path.join(SHOTS, 's1-inference.png'));
      assert(inf.ctx.w <= 230, `#inputCtx 宽 ${inf.ctx.w}px 仍未限宽`);
      assert(inf.chip, '找不到上下文行的 .chip');
      assert(inf.chip.left >= inf.ctx.right - 1, `chip 换行了: chip.left ${inf.chip.left} < ctx.right ${inf.ctx.right}`);
      assert(Math.abs(inf.ctx.cy - inf.chip.cy) <= 4, `#inputCtx 与 chip 不同行: cy ${inf.ctx.cy} vs ${inf.chip.cy}`);
      assert(Math.abs(inf.gpu.cy - inf.custom.cy) <= 4, `#selectGpu 与 #inputGpuCustom 不同行: cy ${inf.gpu.cy} vs ${inf.custom.cy}`);
      assert(inf.custom.left >= inf.gpu.right, '#inputGpuCustom 仍在 #selectGpu 下方');
      assert(Math.abs(inf.custom.w - 240) <= 2, `#inputGpuCustom 宽 ${inf.custom.w} 应保持 240px`);
      assert(inf.gpu.w >= 240, `#selectGpu 宽 ${inf.gpu.w} 没有弹性填满同行剩余宽度`);
      return { port: svc.input.w, ctx: inf.ctx.w, gpu: inf.gpu.w, custom: inf.custom.w, chipLeft: inf.chip.left };
    });

    // ---------- S2 引擎页满宽 ----------
    await h.check('S2 引擎更新页：无更新卡时 .eng-current 占满整行；有更新卡时恢复两栏', async () => {
      await openSettings(h, 'engine');
      const eng = await evalJson(h, `(() => {
        const cur = document.querySelector('.set-engine > .eng-current');
        const sec = document.querySelector('.set-engine');
        const upd = document.getElementById('engineUpdateCard');
        const up2 = document.getElementById('engineUpToDateCard');
        const cs = getComputedStyle(sec);
        const inner = Math.round(sec.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight));
        const prev = [upd.hidden, up2.hidden];
        const w = () => Math.round(cur.getBoundingClientRect().width);
        upd.hidden = true; up2.hidden = true;
        const hiddenState = { w: w(), inner };
        upd.hidden = false;
        const ur = upd.getBoundingClientRect();
        const withUpdate = { w: w(), updW: Math.round(ur.width), updTop: Math.round(ur.top), curTop: Math.round(cur.getBoundingClientRect().top) };
        upd.hidden = prev[0]; up2.hidden = prev[1];
        const links = Array.from(cur.querySelectorAll('.eng-inline-actions .link-btn')).map((b) => b.getBoundingClientRect());
        const linkGap = links.length >= 2 ? Math.round(links[1].left - links[0].right) : null;
        return { hiddenState, withUpdate, natural: prev, linkGap };
      })()`);
      assert(eng.hiddenState.inner > 500, '引擎 section 宽度异常: ' + eng.hiddenState.inner);
      assert(eng.hiddenState.w >= eng.hiddenState.inner * 0.9, `无更新卡时 .eng-current 宽 ${eng.hiddenState.w} / 内容区 ${eng.hiddenState.inner} 未占满整行`);
      assert(eng.withUpdate.w <= eng.hiddenState.inner * 0.6, `有更新卡时 .eng-current 宽 ${eng.withUpdate.w} 未回到左列`);
      assert(eng.withUpdate.updW >= 100, '有更新卡时更新卡宽度异常: ' + eng.withUpdate.updW);
      assert(Math.abs(eng.withUpdate.updTop - eng.withUpdate.curTop) <= 2, '有更新卡时两卡不在同一行');
      assert(eng.linkGap >= 8, `「打开引擎目录 / 打开备份目录」两枚链接按钮间距 ${eng.linkGap}px，仍粘在一起`);
      // 截图时保持「无更新卡」的默认观感
      await h.cdp.shot(path.join(SHOTS, 's2-engine.png'));
      return { noUpdate: eng.hiddenState, withUpdate: eng.withUpdate, naturalHidden: eng.natural, linkGap: eng.linkGap };
    });

    // ---------- S3 媒体保存按钮 ----------
    await h.check('S3 媒体页：「保存媒体设置」位于页面底部操作行，不再嵌在 whisper 卡片里', async () => {
      await openSettings(h, 'media');
      const med = await evalJson(h, `(() => {
        const b = document.getElementById('btnMediaSave');
        const sec = document.querySelector('.set-section[data-set="media"]');
        const cards = Array.from(sec.querySelectorAll('.media-card'));
        const lastBottom = cards[cards.length - 1].getBoundingClientRect().bottom;
        const br = b.getBoundingClientRect();
        return {
          exists: !!b, inCard: !!b.closest('.media-card'), parentCls: b.parentElement.className.trim(),
          inSection: sec.contains(b), afterLastCard: br.top >= lastBottom, beforeSecBottom: br.bottom <= sec.getBoundingClientRect().bottom,
          w: Math.round(br.width), h: Math.round(br.height), cards: cards.length, label: b.textContent.trim()
        };
      })()`);
      assert(med.exists, '找不到 #btnMediaSave');
      assert.strictEqual(med.inCard, false, '#btnMediaSave 仍在 .media-card 内部');
      assert.strictEqual(med.inSection, true, '#btnMediaSave 不在媒体 section 内');
      assert(/set-section-actions/.test(med.parentCls), '父容器应带 set-section-actions，实际: ' + med.parentCls);
      assert.strictEqual(med.afterLastCard, true, '按钮应位于最后一个媒体卡片之后');
      assert(med.w > 80 && med.h > 20, `按钮尺寸异常 ${med.w}x${med.h}`);
      assert.strictEqual(med.label, '保存媒体设置', '按钮文案不应改变');
      await h.cdp.shot(path.join(SHOTS, 's3-media.png'));
      return med;
    });

    // ---------- S4 日志六级别对比度 ----------
    await h.check('S4 运行日志六级别（info/ok/warn/error/sys/cmd）对日志底均 ≥4.5:1，页面扫描 0 不达标', async () => {
      await openSettings(h, 'logs');
      const res = await evalJson(h, `(() => {
        const view = document.getElementById('logView');
        const prevHtml = view.innerHTML;
        view.textContent = '';
        const levels = ['info', 'ok', 'warn', 'error', 'sys', 'cmd'];
        for (const lv of levels) {
          const row = document.createElement('div'); row.className = 'log-line level-' + lv;
          const t = document.createElement('span'); t.className = 'log-time'; t.textContent = '12:00:00';
          const x = document.createElement('span'); x.className = 'log-text'; x.textContent = '测试日志 ' + lv + '：模型目录体检完成，共 2 个主模型';
          row.append(t, x); view.append(row);
        }
        const out = {};
        for (const lv of levels) out[lv] = window.__ux.ratioOf('#logView .log-line.level-' + lv + ' .log-text');
        const scan = window.__ux.scanContrast();
        window.__logPrevHtml = prevHtml;
        return { out, fails: scan.fails.filter((f) => /log-text|log-time/.test(f.sel)), checked: scan.checked };
      })()`);
      await h.cdp.shot(path.join(SHOTS, 's4-logs.png'));
      await h.cdp.eval(`(() => { const v = document.getElementById('logView'); v.innerHTML = window.__logPrevHtml; delete window.__logPrevHtml; return true; })()`);
      for (const lv of Object.keys(res.out)) {
        const r = res.out[lv];
        assert(r, `找不到 ${lv} 级日志节点`);
        assert(r.ratio >= 4.5, `日志 ${lv} 级对比 ${r.ratio} < 4.5（${r.color} on ${r.bg}）`);
      }
      assert.strictEqual(res.fails.length, 0, '日志页仍有不达标文字: ' + JSON.stringify(res.fails));
      return res;
    });

    // ---------- S5 开关 ----------
    await h.check('S5 开关：关闭态轨道 ≥3:1、hover 加深、开启+hover 用 jade-hover、focus-visible 画在轨道上', async () => {
      await openSettings(h, 'general');
      const sel = '#toggleAutoStart';
      const probe = () => evalJson(h, `(() => {
        const input = document.getElementById('toggleAutoStart');
        const track = input.nextElementSibling;
        const cs = getComputedStyle(track);
        const af = getComputedStyle(track, '::after');
        const bg = window.__ux.parse(cs.backgroundColor);
        const back = window.__ux.effBg(track.parentElement);
        return { bg: cs.backgroundColor, outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, outlineColor: cs.outlineColor, offset: cs.outlineOffset, ratioToCard: Math.round(window.__ux.ratio(bg, back) * 100) / 100, cardBg: window.__ux.rgbStr(back), knob: { left: af.left, top: af.top, w: af.width, h: af.height, transform: af.transform, bg: af.backgroundColor } };
      })()`);
      await h.cdp.send('DOM.enable');
      await h.cdp.send('CSS.enable');
      const doc = await h.cdp.send('DOM.getDocument', { depth: 0 });
      const q = await h.cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: sel });
      assert(q && q.nodeId, '找不到 ' + sel);
      const force = async (cls, wait = WAIT_STATE) => { await h.cdp.send('CSS.forcePseudoState', { nodeId: q.nodeId, forcedPseudoClasses: cls }); await sleep(wait); };

      const base = await probe();
      await force(['hover']);
      const hov = await probe();
      await force(['focus', 'focus-visible']);
      const foc = await probe();
      await h.cdp.shot(path.join(SHOTS, 's5-switch-focus.png'));
      await force(['focus', 'focus-visible', 'hover']);
      const focHov = await probe();
      // 开启态（仅改 DOM 属性，不派发 change，不触发保存）
      await h.cdp.eval(`(() => { const i = document.getElementById('toggleAutoStart'); i.checked = true; return true; })()`);
      await force(['hover']);
      const onHov = await probe();
      await h.cdp.shot(path.join(SHOTS, 's5-switch-on-hover.png'));
      await force([]);
      const onBase = await probe();
      await h.cdp.eval(`(() => { const i = document.getElementById('toggleAutoStart'); i.checked = false; return true; })()`);
      await force([]);

      assert.strictEqual(base.bg, TOK.switchOff, `关闭态轨道色 ${base.bg} 应为 ${TOK.switchOff}`);
      assert(base.ratioToCard >= 3, `关闭态轨道对卡片底对比 ${base.ratioToCard} < 3`);
      assert.strictEqual(hov.bg, TOK.switchOffHover, `关闭态 hover 轨道 ${hov.bg} 应为 ${TOK.switchOffHover}`);
      assert.notStrictEqual(hov.bg, base.bg, 'hover 时轨道无变化');
      assert.strictEqual(onBase.bg, TOK.jade, `开启态轨道 ${onBase.bg} 应为 jade`);
      assert.strictEqual(onHov.bg, TOK.jadeHover, `开启态 hover 轨道 ${onHov.bg} 应为 jade-hover`);
      assert.strictEqual(foc.outlineStyle, 'solid', 'focus-visible 轨道 outlineStyle=' + foc.outlineStyle);
      assert.strictEqual(foc.outlineWidth, '2px', 'focus-visible 轨道 outlineWidth=' + foc.outlineWidth);
      assert.strictEqual(foc.outlineColor, TOK.focusRing, 'focus-visible 轨道 outlineColor=' + foc.outlineColor);
      // 滑块圆点几何：关闭 [2,18] / 开启 [18,34]，都在 38×22（含 1px 边框 → 内盒 36×20）轨道内，不再被旧 transform 顶出轨道
      for (const [name, st, wantLeft] of [['关闭态', base, '2px'], ['开启态', onBase, '18px']]) {
        assert.strictEqual(st.knob.transform, 'none', `${name}滑块 transform 应为 none（旧样式 translateY(-50%) 未清）: ${st.knob.transform}`);
        assert.strictEqual(st.knob.left, wantLeft, `${name}滑块 left 应为 ${wantLeft}，实际 ${st.knob.left}`);
        assert.strictEqual(st.knob.top, '2px', `${name}滑块 top 应为 2px，实际 ${st.knob.top}`);
        assert.strictEqual(st.knob.w, '16px', `${name}滑块宽应为 16px，实际 ${st.knob.w}`);
        const l = parseFloat(st.knob.left), k = parseFloat(st.knob.top), kw = parseFloat(st.knob.w), kh = parseFloat(st.knob.h);
        assert(l >= 0 && l + kw <= 36 && k >= 0 && k + kh <= 20, `${name}滑块越出轨道内盒: left ${l} w ${kw} top ${k} h ${kh}`);
      }
      return { base, hov, foc: { outline: `${foc.outlineWidth} ${foc.outlineStyle} ${foc.outlineColor}`, offset: foc.offset }, onBase, onHov, focHovBg: focHov.bg };
    });

    // ---------- S6e 五个 modal-root 的 dialog 主体 ----------
    await h.check('S6e 五个 .modal-root 都能解析到 [role=dialog] 主体（焦点陷阱容器）', async () => {
      const r = await evalJson(h, `(() => {
        const ids = ['agentModal', 'skillModal', 'repoModal', 'diagModal', 'recoveryModal'];
        return ids.map((id) => { const root = document.getElementById(id); const dlg = root && root.querySelector('[role="dialog"]'); return { id, root: !!root, dialog: !!dlg }; });
      })()`);
      for (const x of r) { assert(x.root && x.dialog, `${x.id} 缺少 .modal-root 或 [role=dialog]`); }
      return r;
    });

    // ---------- S6a 全局搜索：焦点陷阱 + Esc 归还 ----------
    await h.check('S6a 全局搜索（Ctrl+K）：Tab 首尾循环不离开面板，Esc 后焦点回到触发输入框', async () => {
      await switchView(h, 'chat');
      await h.cdp.eval(`(() => { const i = document.getElementById('input'); i.focus(); return document.activeElement === i; })()`);
      await pressCtrlK(h);
      await h.cdp.waitFor(`(() => { const p = document.getElementById('searchPalette'); return p && !p.hidden && document.activeElement && document.activeElement.id === 'searchPaletteInput'; })()`, { timeout: 3000, label: '全局搜索面板出现并聚焦输入框' });
      const meta = await evalJson(h, `(() => { const p = document.getElementById('searchPalette'); const items = window.__ux.focusables(p); return { count: items.length, first: window.__ux.desc(items[0]), last: window.__ux.desc(items[items.length - 1]) }; })()`);
      assert(meta.count >= 1, '搜索面板内没有可聚焦控件');

      // 尾 → Tab → 首
      await h.cdp.eval(`(() => { const p = document.getElementById('searchPalette'); const items = window.__ux.focusables(p); items[items.length - 1].focus(); return window.__ux.desc(document.activeElement); })()`);
      await pressTab(h);
      const afterWrap = await activeInfo(h);
      // 首 → Shift+Tab → 尾
      await h.cdp.eval(`(() => { const p = document.getElementById('searchPalette'); const items = window.__ux.focusables(p); items[0].focus(); return true; })()`);
      await pressTab(h, true);
      const afterWrapBack = await activeInfo(h);
      // 连按 Tab 14 次，焦点始终在面板内
      const trail = [];
      for (let i = 0; i < 14; i++) {
        await pressTab(h);
        const a = await evalJson(h, `(() => { const p = document.getElementById('searchPalette'); const a = document.activeElement; return { desc: window.__ux.desc(a), inside: p.contains(a) }; })()`);
        trail.push(a.desc);
        assert.strictEqual(a.inside, true, `第 ${i + 1} 次 Tab 后焦点跑出搜索面板: ${a.desc}`);
      }
      await pressEsc(h);
      await h.cdp.waitFor(`document.getElementById('searchPalette').hidden`, { timeout: 2000, label: '搜索面板关闭' });
      const back = await activeInfo(h);
      assert.strictEqual(afterWrap.desc, meta.first, `末尾 Tab 应回到首项 ${meta.first}，实际 ${afterWrap.desc}`);
      assert.strictEqual(afterWrapBack.desc, meta.last, `首项 Shift+Tab 应回到末项 ${meta.last}，实际 ${afterWrapBack.desc}`);
      assert.strictEqual(back.id, 'input', `Esc 后焦点应回到 #input，实际 ${back.desc}`);
      return { count: meta.count, first: meta.first, last: meta.last, afterWrap: afterWrap.desc, afterWrapBack: afterWrapBack.desc, back: back.desc, tabTrail: trail.slice(0, 6) };
    });

    // ---------- S6b 技能库弹窗 ----------
    await h.check('S6b 技能库弹窗：Tab 首尾循环不穿透，Esc 后焦点回到触发按钮', async () => {
      await switchView(h, 'agents');
      const trig = await evalJson(h, `(() => { const b = document.getElementById('btnOpenSkills'); const r = b.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), visible: window.__ux.visible(b) }; })()`);
      assert(trig.visible, '触发按钮 #btnOpenSkills 不可见');
      await h.cdp.eval(`(() => { const b = document.getElementById('btnOpenSkills'); b.focus(); b.click(); return true; })()`);
      await h.cdp.waitFor(`!document.getElementById('skillModal').hidden`, { timeout: 3000, label: '技能库弹窗打开' });
      await sleep(250);
      const opened = await trapOpenedBy(h, 'skillModal');
      assert(!opened.error, '技能库弹窗内没有可聚焦控件');
      await pressTab(h);
      const wrap = await activeInfo(h);
      await h.cdp.eval(`(() => { const items = window.__ux.focusables(document.getElementById('skillModal')); items[0].focus(); return true; })()`);
      await pressTab(h, true);
      const wrapBack = await activeInfo(h);
      const trail = [];
      for (let i = 0; i < 12; i++) {
        await pressTab(h);
        const a = await evalJson(h, `(() => { const m = document.getElementById('skillModal'); const a = document.activeElement; return { desc: window.__ux.desc(a), inside: m.contains(a) }; })()`);
        trail.push(a.desc);
        assert.strictEqual(a.inside, true, `技能库第 ${i + 1} 次 Tab 后焦点穿透到弹窗外: ${a.desc}`);
      }
      await pressEsc(h);
      await h.cdp.waitFor(`document.getElementById('skillModal').hidden`, { timeout: 2000, label: '技能库弹窗关闭' });
      await sleep(120);
      const back = await activeInfo(h);
      assert.strictEqual(wrap.desc, opened.first, `末尾 Tab 应回到首项 ${opened.first}，实际 ${wrap.desc}`);
      assert.strictEqual(wrapBack.desc, opened.last, `首项 Shift+Tab 应回到末项 ${opened.last}，实际 ${wrapBack.desc}`);
      assert.strictEqual(back.id, 'btnOpenSkills', `Esc 后焦点应回到 #btnOpenSkills，实际 ${back.desc}`);
      return { count: opened.count, first: opened.first, last: opened.last, wrap: wrap.desc, wrapBack: wrapBack.desc, back: back.desc, trail: trail.slice(0, 6) };
    });

    // ---------- S6c 新建智能体弹窗 ----------
    await h.check('S6c 新建智能体弹窗：Tab 首尾循环不穿透，Esc 后焦点回到触发按钮', async () => {
      await switchView(h, 'agents');
      const trig = await evalJson(h, `(() => { const b = document.getElementById('btnNewAgent2'); return { visible: window.__ux.visible(b) }; })()`);
      assert(trig.visible, '触发按钮 #btnNewAgent2 不可见');
      await h.cdp.eval(`(() => { const b = document.getElementById('btnNewAgent2'); b.focus(); b.click(); return true; })()`);
      await h.cdp.waitFor(`!document.getElementById('agentModal').hidden`, { timeout: 3000, label: '新建智能体弹窗打开' });
      await sleep(320);
      const opened = await trapOpenedBy(h, 'agentModal');
      assert(!opened.error, '智能体弹窗内没有可聚焦控件');
      await pressTab(h);
      const wrap = await activeInfo(h);
      await h.cdp.eval(`(() => { const items = window.__ux.focusables(document.getElementById('agentModal')); items[0].focus(); return true; })()`);
      await pressTab(h, true);
      const wrapBack = await activeInfo(h);
      const trail = [];
      for (let i = 0; i < 14; i++) {
        await pressTab(h);
        const a = await evalJson(h, `(() => { const m = document.getElementById('agentModal'); const a = document.activeElement; return { desc: window.__ux.desc(a), inside: m.contains(a) }; })()`);
        trail.push(a.desc);
        assert.strictEqual(a.inside, true, `智能体弹窗第 ${i + 1} 次 Tab 后焦点穿透到弹窗外: ${a.desc}`);
      }
      await pressEsc(h);
      await h.cdp.waitFor(`document.getElementById('agentModal').hidden`, { timeout: 2000, label: '智能体弹窗关闭' });
      await sleep(150);
      const back = await activeInfo(h);
      assert.strictEqual(wrap.desc, opened.first, `末尾 Tab 应回到首项 ${opened.first}，实际 ${wrap.desc}`);
      assert.strictEqual(wrapBack.desc, opened.last, `首项 Shift+Tab 应回到末项 ${opened.last}，实际 ${wrapBack.desc}`);
      assert.strictEqual(back.id, 'btnNewAgent2', `Esc 后焦点应回到 #btnNewAgent2，实际 ${back.desc}`);
      return { count: opened.count, first: opened.first, last: opened.last, wrap: wrap.desc, wrapBack: wrapBack.desc, back: back.desc, trail: trail.slice(0, 6) };
    });

    // ---------- S6d 运行参数抽屉 ----------
    await h.check('S6d 运行参数抽屉：Esc / 取消 关闭后焦点回到 #btnLibRunParams，aria-expanded 复位', async () => {
      await switchView(h, 'chat');
      const trig = await evalJson(h, `(() => { const b = document.getElementById('btnLibRunParams'); return { visible: window.__ux.visible(b), hidden: b.hidden }; })()`);
      assert(trig.visible, '#btnLibRunParams 不可见，无法验证焦点归还');
      await h.cdp.eval(`(() => { const b = document.getElementById('btnLibRunParams'); b.focus(); b.click(); return true; })()`);
      await h.cdp.waitFor(`!document.getElementById('runParamsDrawer').hidden`, { timeout: 3000, label: '运行参数抽屉打开' });
      await sleep(350);
      const openedFocus = await activeInfo(h);
      await pressEsc(h);
      await h.cdp.waitFor(`document.getElementById('runParamsDrawer').hidden`, { timeout: 2000, label: '运行参数抽屉关闭（Esc）' });
      await sleep(150);
      const backEsc = await activeInfo(h);
      const ariaAfterEsc = await h.cdp.eval(`document.getElementById('btnRunParams').getAttribute('aria-expanded')`);

      // 再次打开 → 聚焦「取消」后点击关闭
      await h.cdp.eval(`(() => { document.getElementById('btnLibRunParams').click(); return true; })()`);
      await h.cdp.waitFor(`!document.getElementById('runParamsDrawer').hidden`, { timeout: 3000, label: '运行参数抽屉第二次打开' });
      await sleep(320);
      await h.cdp.eval(`(() => { const b = document.getElementById('btnRpCancel') || document.getElementById('btnRpClose'); b.focus(); b.click(); return true; })()`);
      await h.cdp.waitFor(`document.getElementById('runParamsDrawer').hidden`, { timeout: 2000, label: '运行参数抽屉关闭（取消）' });
      await sleep(150);
      const backCancel = await activeInfo(h);

      assert.strictEqual(openedFocus.id, 'btnRpClose', `打开后初始焦点应在 #btnRpClose，实际 ${openedFocus.desc}`);
      assert.strictEqual(backEsc.id, 'btnLibRunParams', `Esc 后焦点应回到 #btnLibRunParams，实际 ${backEsc.desc}`);
      assert.strictEqual(ariaAfterEsc, 'false', 'aria-expanded 应复位为 false');
      assert.strictEqual(backCancel.id, 'btnLibRunParams', `点「取消」关闭后焦点应回到 #btnLibRunParams，实际 ${backCancel.desc}`);
      return { openedFocus: openedFocus.desc, backEsc: backEsc.desc, ariaAfterEsc, backCancel: backCancel.desc };
    });

    await h.cdp.shot(path.join(SHOTS, 's6-final.png'));
    const errs = h.cdp.consoleErrors.slice(0, 5);
    if (errs.length) console.log('  [note] console errors:', JSON.stringify(errs));
  } catch (e) {
    h.results.push({ name: 'harness', status: 'failed', durationMs: 0, detail: String(e.stack || e) });
    console.error('[ui-settings-kbd] harness error:', e);
    try { await h.cdp.shot(path.join(SHOTS, 'fail-harness.png')); } catch (e2) { /* ignore */ }
  } finally {
    try { await h.cleanup(); } catch (e) { /* ignore */ }
  }

  const failed = h.results.filter((r) => r.status === 'failed').length;
  const passed = h.results.filter((r) => r.status === 'passed').length;
  const report = { suite: 'e2e-ui-settings-kbd', at: startedAt, finishedAt: new Date().toISOString(), passed, failed, total: h.results.length, tests: h.results, consoleErrors: h.anyConsoleErrors.slice(0, 10) };
  fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2), 'utf8');
  console.log(`\n[ui-settings-kbd] passed=${passed} failed=${failed} total=${report.total} → ${OUT_FILE}`);
  process.exit(failed ? 1 : 0);
})();
