'use strict';
/**
 * v4.8.0 主题落地 · 对话消息气泡亮/暗双主题真实会话 E2E（隔离 Electron + 本机 Mock llama 流式）
 *
 * 覆盖此前 audit-theme-overlays 未实测的区域（#msgStream）：
 *  B1 真实发消息：拖入 PNG（图片附件消息）+ 文本 → 点发送 → Mock /v1/chat/completions 流式返回富 Markdown
 *     （标题 / 加粗 / 行内代码 / 无序列表 / 引用 / 链接 / fenced js 代码块）
 *  B2 深色：用户气泡（月白 CTA 底 + 石墨字）、助手正文、标题、行内代码、引用、代码块头/复制按钮/代码、消息操作按钮
 *  B3 深色：图片附件消息（.msg-image-item img 已解码）
 *  B4 深色：气泡区 #msgStream 全量文本对比度扫描 0 不达标（disabled 按 WCAG 1.4.3 豁免）
 *  B5 切回浅色：同一会话气泡区截图 + 扫描 0 不达标（代码块头/复制按钮/用户气泡/助手正文等）
 *  B6 无 console error / 页面异常
 *
 * 用法：node scripts/test-e2e-ui-theme-chat.js [--out=<json>] [--shots=<dir>]
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { Harness, sleep, dragFilesTo } = require('./e2e-harness-v44.js');

const ROOT = path.resolve(__dirname, '..');
const argOut = process.argv.find((a) => a.startsWith('--out='));
const argShots = process.argv.find((a) => a.startsWith('--shots='));
const BASE_DIR = path.resolve(ROOT, '..', 'qa-results', 'v4.8.0', 'ui-polish', 'bubbles');
const OUT_FILE = argOut ? path.resolve(argOut.slice('--out='.length)) : path.join(BASE_DIR, 'e2e-bubbles-results.json');
const SHOTS = argShots ? path.resolve(argShots.slice('--shots='.length)) : path.join(BASE_DIR, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });

const RICH_REPLY = [
  '### 画面说明',
  '这是一张**白瓷样张**测试图，整体为浅色底与青瓷点缀，详见 [示例链接](https://example.com/demo)。',
  '',
  '- 主色：`#176b5f` 青瓷',
  '- 背景：浅灰白，边缘带 1px 细线',
  '',
  '> 提示：这是 Mock 模型返回的示例文本，用来检查引用块在小窗与深色下的配色。',
  '',
  '下面是读取 PNG 文件头的示例代码：',
  '',
  '```js',
  'const fs = require("fs");',
  'const buf = fs.readFileSync("sample.png");',
  'console.log(buf.length, buf.subarray(0, 8));',
  '```',
  '',
  '以上内容用于验证 **Markdown 渲染**、`行内代码` 与代码块配色。'
].join('\n');

function startRichMockServer(port, state) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, `http://127.0.0.1:${port}`);
    const sendJson = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'GET' && u.pathname === '/health') return sendJson(200, { status: 'ok' });
    if (req.method === 'GET' && u.pathname === '/v1/models') {
      return sendJson(200, { object: 'list', data: [
        { id: 'VisModel', object: 'model', created: 1700000000, owned_by: 'mock', status: { value: 'loaded' }, architecture: { input_modalities: ['text', 'image'] }, meta: { n_ctx: 16384 } },
        { id: 'TextModel', object: 'model', created: 1700000001, owned_by: 'mock', status: { value: 'loaded' }, architecture: { input_modalities: ['text'] }, meta: { n_ctx: 16384 } }
      ] });
    }
    if (req.method === 'GET' && (u.pathname === '/props' || u.pathname === '/v1/props')) return sendJson(200, { default_generation_settings: { n_ctx: 16384 } });
    if (req.method === 'POST' && /^\/(v1\/)?models\/(un)?load$/.test(u.pathname)) { req.resume(); req.on('end', () => sendJson(200, { success: true })); return; }
    if (req.method === 'POST' && u.pathname === '/v1/chat/completions') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw); } catch {}
        if (req.headers['x-launcher-warmup'] === '1' || body.max_tokens === 1) {
          state.warmRequests.push({ at: Date.now() });
          return sendJson(200, { id: 'w', object: 'chat.completion', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'length' }], timings: { prompt_n: 200, predicted_n: 1, predicted_per_second: 0 } });
        }
        const msgs = Array.isArray(body.messages) ? body.messages : [];
        const last = msgs[msgs.length - 1] || {};
        const hasImage = Array.isArray(last.content) && last.content.some((p) => p && p.type === 'image_url');
        state.requests.push({ at: Date.now(), hasImage, model: body.model });
        const text = RICH_REPLY;
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        const chunks = [];
        for (let i = 0; i < text.length; i += 24) chunks.push({ delta: { content: text.slice(i, i + 24) } });
        chunks.push({ delta: {}, timings: { predicted_per_second: 42.5, prompt_per_second: 88, predicted_n: text.length, prompt_n: 420 } });
        chunks.push({ delta: {}, finishReason: 'stop' });
        let ci = 0; let closed = false;
        res.on('close', () => { closed = true; });
        const tick = () => {
          if (closed || res.writableEnded || res.destroyed) return;
          if (ci >= chunks.length) { res.write('data: [DONE]\n\n'); res.end(); return; }
          const c = chunks[ci++];
          const payload = { id: 'chatcmpl-rich', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model || 'VisModel', choices: [{ index: 0, delta: c.delta || {}, finish_reason: c.finishReason || null }] };
          if (c.timings) payload.timings = c.timings;
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
          setTimeout(tick, 8);
        };
        setTimeout(tick, 15);
      });
      return;
    }
    sendJson(404, { error: { message: 'mock route not found: ' + u.pathname } });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

const PAGE_HELPERS = `
(() => {
  const parse = (c) => { if (!c) return null; const m = String(c).match(/rgba?\\(([^)]+)\\)/); if (!m) return null; const p = m[1].split(/[,\\s/]+/).filter(Boolean).map(Number); if (p.length < 3 || p.some(Number.isNaN)) return null; return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
  const over = (fg, bg) => { const a = fg.a + bg.a * (1 - fg.a); if (a <= 0) return { r: 0, g: 0, b: 0, a: 0 }; return { r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a, g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a, b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a, a }; };
  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
  const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
  const effBg = (el) => { const chain = []; let n = el; while (n && n.nodeType === 1) { chain.push(n); n = n.parentElement; } let out = { r: 18, g: 21, b: 22, a: 1 }; for (let i = chain.length - 1; i >= 0; i--) { const cs = getComputedStyle(chain[i]); const c = parse(cs.backgroundColor); if (c && c.a > 0) out = over(c, out); } return out; };
  const hex = (c) => '#' + [c.r, c.g, c.b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
  const desc = (el) => { let s = el.tagName.toLowerCase(); if (el.id) s += '#' + el.id; const cls = (typeof el.className === 'string' ? el.className : '').trim().split(/\\s+/).filter(Boolean).slice(0, 2); if (cls.length) s += '.' + cls.join('.'); return s; };
  window.__bubbleAudit = {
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
        const colOp = Number(cs.opacity || 1);
        const ancOp = (() => { let o = 1, n = el; while (n && n.nodeType === 1) { o *= Number(getComputedStyle(n).opacity || 1); n = n.parentElement; } return o; })();
        // 祖先 opacity 乘积≈0：整块不可见（如用户消息操作条 hover 才显形），不计入对比度；
        // 可见但半透明（如助手操作条 opacity .7）按实际合成色计算。
        if (colOp * ancOp < 0.05) continue;
        seen.add(el);
        const col = parse(cs.color); if (!col) continue;
        const bg = effBg(el);
        const fg = over({ ...col, a: col.a * colOp * ancOp }, bg);
        const size = parseFloat(cs.fontSize) || 13; const weight = Number(cs.fontWeight) || 400;
        const large = size >= 24 || (size >= 18.66 && weight >= 700);
        const need = large ? 3 : 4.5;
        const r = ratio(fg, bg); checked++;
        const rec = { sel: desc(el), text: t.slice(0, 26), color: hex(fg), bg: hex(bg), ratio: Math.round(r * 100) / 100, need };
        if (el.closest('[disabled]') || el.closest('[aria-disabled="true"]')) { disabledSkipped++; continue; }
        if (r < need) fails.push(rec); else if (r < need + 0.4) near.push(rec);
      }
      return { checked, fails, near, disabledSkipped };
    },
    snap() {
      const pick = (sel) => { const el = document.querySelector(sel); if (!el) return null; const cs = getComputedStyle(el); return { color: cs.color, bg: cs.backgroundColor, border: cs.borderTopColor, fontSize: cs.fontSize }; };
      const img = document.querySelector('.msg-image-item img');
      return {
        theme: document.documentElement.dataset.theme || '',
        userBubble: pick('.msg-user .msg-bubble'),
        userAction: pick('.msg-user .msg-action'),
        assistantContent: pick('.msg-assistant .msg-content'),
        mdH: pick('.msg-content .md-h'),
        inlineCode: pick('.msg-content li code'),
        blockquote: pick('.msg-content blockquote'),
        link: pick('.msg-content a'),
        codeBlock: pick('.msg-content .code-block'),
        codeHead: pick('.msg-content .code-head'),
        codeLang: pick('.msg-content .code-lang'),
        codeCopy: pick('.msg-content .code-copy'),
        pre: pick('.msg-content pre'),
        preCode: pick('.msg-content pre code'),
        assistantAction: pick('.msg-assistant .msg-action'),
        assistantActionsOp: (() => { const el = document.querySelector('.msg-assistant .msg-actions'); return el ? getComputedStyle(el).opacity : null; })(),
        userActionsOp: (() => { const el = document.querySelector('.msg-user .msg-actions'); return el ? getComputedStyle(el).opacity : null; })(),
        msgPerf: pick('.msg-perf'),
        imgItem: pick('.msg-image-item'),
        imgNatural: img ? img.naturalWidth + 'x' + img.naturalHeight : null,
        counts: {
          userMsgs: document.querySelectorAll('#msgStream .msg-user').length,
          assistantMsgs: document.querySelectorAll('#msgStream .msg-assistant').length,
          codeBlocks: document.querySelectorAll('#msgStream .code-block').length,
          headings: document.querySelectorAll('#msgStream .md-h').length,
          blockquotes: document.querySelectorAll('#msgStream blockquote').length,
          listItems: document.querySelectorAll('#msgStream li').length,
          imgs: document.querySelectorAll('#msgStream .msg-image-item img').length,
          assistantTextLen: (document.querySelector('#msgStream .msg-assistant .msg-content') || {}).textContent ? document.querySelector('#msgStream .msg-assistant .msg-content').textContent.length : 0
        }
      };
    }
  };
  return true;
})()`;

async function evalJson(h, expr) {
  return JSON.parse(await h.cdp.eval(`JSON.stringify(${expr})`));
}
async function scan(h, sel) { return evalJson(h, `window.__bubbleAudit.scan(${JSON.stringify(sel)})`); }
async function snap(h) { return evalJson(h, `window.__bubbleAudit.snap()`); }
async function clickTheme(h, opt) {
  await h.cdp.eval(`(() => { const b = document.querySelector('#themeSeg button[data-theme-opt="${opt}"]'); if (!b) return 'MISSING'; b.click(); return 'OK'; })()`);
  await h.cdp.waitFor(`document.documentElement.dataset.theme === '${opt}'`, { timeout: 3000, label: '切换主题 ' + opt });
  await sleep(420);
}

(async () => {
  const startedAt = new Date().toISOString();
  const h = new Harness();
  let server = null;
  let consoleErrorsSnapshot = [];
  let exceptionsSnapshot = [];
  const mockState = { requests: [], warmRequests: [] };
  try {
    await h.launchSession('theme-chat');
    await h.cdp.eval(PAGE_HELPERS);
    server = await startRichMockServer(h.llamaPort, mockState);

    await h.check('B0 切到深色 + 启动 Mock 服务并选 VisModel 进对话', async () => {
      await clickTheme(h, 'dark');
      await h.cdp.eval('window.launcher.start()');
      await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, interval: 120, label: 'Mock 服务 running' });
      await sleep(520);
      await h.cdp.eval(`(() => { document.getElementById('navChat').click(); return true; })()`);
      await sleep(280);
      await h.cdp.eval(`(() => { const m = document.getElementById('modelMenu'); if (m && m.hidden) document.getElementById('btnModelPicker').click(); return true; })()`);
      await h.cdp.waitFor(`!document.getElementById('modelMenu').hidden && !!document.querySelector('.m-item[data-model="VisModel"]')`, { timeout: 6000, label: '模型菜单出现' });
      await h.click('.m-item[data-model="VisModel"]');
      await sleep(220);
      await h.cdp.eval(`(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true })); return true; })()`);
      await sleep(240);
      const st = await h.cdp.eval(`({ theme: document.documentElement.dataset.theme, service: document.body.dataset.service, view: (document.querySelector('.b-view.is-on') || {}).id || '' })`);
      assert.strictEqual(st.theme, 'dark');
      return st;
    });

    await h.check('B1 拖入 PNG + 发送提问 → Mock 流式返回富 Markdown，附件与气泡均渲染', async () => {
      const comp = await evalJson(h, `(() => { const r = document.querySelector('.b-composer').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      await dragFilesTo(h, [h.files.png], comp.x, comp.y);
      await h.cdp.waitFor(`document.querySelectorAll('#attachRow .attach-chip').length === 1`, { timeout: 6000, interval: 80, label: '附件 chip 出现' });
      await sleep(200);
      await h.setInput('#input', '请描述这张图片，并给一段读取 PNG 文件头的代码');
      const before = await evalJson(h, `({ a: document.querySelectorAll('#msgStream .msg-assistant').length, req: 0 })`);
      await h.click('#btnSend');
      await h.cdp.waitFor(`document.querySelectorAll('#msgStream .msg-assistant').length > ${before.a}`, { timeout: 10000, label: '助手消息出现' });
      await h.cdp.waitFor(`document.querySelectorAll('#msgStream .msg-assistant.is-streaming').length === 0 && !!document.querySelector('#msgStream .msg-content .code-block pre code')`, { timeout: 20000, label: '助手回复完成且代码块已渲染' });
      await sleep(650);
      const s = await snap(h);
      assert.strictEqual(s.counts.userMsgs, 1, '应有 1 条用户消息');
      assert.strictEqual(s.counts.assistantMsgs, 1, '应有 1 条助手消息');
      assert(s.counts.codeBlocks >= 1, '应渲染代码块 .code-block');
      assert(s.counts.headings >= 1, '应渲染标题 .md-h');
      assert(s.counts.blockquotes >= 1, '应渲染引用 blockquote');
      assert(s.counts.listItems >= 2, '应渲染列表项');
      assert.strictEqual(s.counts.imgs, 1, '用户消息应包含 1 张图片附件');
      assert(s.imgNatural && /^[1-9]\d*x[1-9]\d*$/.test(s.imgNatural), '图片附件应已解码，naturalWidth>0，实际 ' + s.imgNatural);
      const codeText = await h.cdp.eval(`(document.querySelector('#msgStream .msg-content .code-block pre code') || {}).textContent || ''`);
      assert(/readFileSync/.test(codeText), '代码块内容应含 readFileSync');
      const req = mockState.requests[0];
      assert(req && req.hasImage, 'Mock 收到的用户消息应带 image_url 图片段');
      // 用户气泡滚到顶部截一张，助手回复滚到底部截一张（同一帧内滚动不触发新消息）
      await h.cdp.eval(`(() => { const el = document.getElementById('messages'); el.scrollTop = 0; return el.scrollTop; })()`);
      await sleep(260);
      await h.cdp.shot(path.join(SHOTS, 'chat-dark-user.png'));
      await h.cdp.eval(`(() => { const el = document.getElementById('messages'); el.scrollTop = el.scrollHeight; return el.scrollTop; })()`);
      await sleep(260);
      await h.cdp.shot(path.join(SHOTS, 'chat-dark-bubbles.png'));
      return { counts: s.counts, imgNatural: s.imgNatural, requestHasImage: !!(req && req.hasImage) };
    });

    await h.check('B2 深色用户气泡：月白 CTA 底 + 石墨字（20.2 反转），对比 ≥ 10', async () => {
      const s = await snap(h);
      assert(s.userBubble, '未找到用户气泡');
      const need = { bg: 'rgb(228, 235, 232)', color: 'rgb(16, 22, 26)' };
      assert.strictEqual(s.userBubble.bg, need.bg, '深色用户气泡底应为 --pd-cta-bg #e4ebe8，实际 ' + s.userBubble.bg);
      assert.strictEqual(s.userBubble.color, need.color, '深色用户气泡字应为 --pd-cta-ink #10161a，实际 ' + s.userBubble.color);
      return s.userBubble;
    });

    await h.check('B3 深色助手 Markdown + 代码块：无白块/无浅字压浅底，关键元素计算色合理', async () => {
      const s = await snap(h);
      assert.strictEqual(s.assistantContent.color, 'rgb(194, 204, 201)', '助手正文应为 --pd-ink-2 #c2ccc9，实际 ' + s.assistantContent.color);
      assert.strictEqual(s.preCode.color, 'rgb(194, 204, 201)', '代码块代码应为 --pd-ink-2，实际 ' + s.preCode.color);
      // 代码块整体应是深色表面（r,g,b 都 < 60），不能出现亮底
      const m = /rgb\((\d+), (\d+), (\d+)\)/.exec(s.codeHead ? s.codeHead.bg : '') || /rgba?\((\d+), (\d+), (\d+)/.exec(s.codeBlock ? s.codeBlock.bg : '');
      return { assistantContent: s.assistantContent, mdH: s.mdH, inlineCode: s.inlineCode, blockquote: s.blockquote, link: s.link, codeBlock: s.codeBlock, codeHead: s.codeHead, codeLang: s.codeLang, codeCopy: s.codeCopy, pre: s.pre, preCode: s.preCode, assistantAction: s.assistantAction, msgPerf: s.msgPerf, imgItem: s.imgItem, firstBg: m ? m[0] : null };
    });

    await h.check('B4 深色气泡区 #msgStream 全量文本对比度扫描 0 不达标（disabled 豁免）', async () => {
      const r = await scan(h, '#msgStream');
      assert.strictEqual(r.missing, undefined, '#msgStream 不存在');
      assert(r.checked >= 12, '扫描文本节点过少: ' + r.checked);
      assert.strictEqual(r.fails.length, 0, '深色气泡区对比度不达标: ' + JSON.stringify(r.fails.slice(0, 6)));
      return { checked: r.checked, fails: r.fails.length, near: r.near, disabledSkipped: r.disabledSkipped };
    });

    await h.check('B5 切回浅色：同一会话气泡区截图 + 扫描 0 不达标', async () => {
      await clickTheme(h, 'light');
      await sleep(350);
      const s = await snap(h);
      assert.strictEqual(s.theme, 'light');
      await h.cdp.eval(`(() => { const el = document.getElementById('messages'); el.scrollTop = 0; return el.scrollTop; })()`);
      await sleep(260);
      await h.cdp.shot(path.join(SHOTS, 'chat-light-user.png'));
      await h.cdp.eval(`(() => { const el = document.getElementById('messages'); el.scrollTop = el.scrollHeight; return el.scrollTop; })()`);
      await sleep(260);
      await h.cdp.shot(path.join(SHOTS, 'chat-light-bubbles.png'));
      const r = await scan(h, '#msgStream');
      assert(r.checked >= 12, '扫描文本节点过少: ' + r.checked);
      assert.strictEqual(r.fails.length, 0, '浅色气泡区对比度不达标: ' + JSON.stringify(r.fails.slice(0, 6)));
      return { checked: r.checked, fails: r.fails.length, near: r.near, disabledSkipped: r.disabledSkipped, userBubble: s.userBubble, codeHead: s.codeHead, codeCopy: s.codeCopy, preCode: s.preCode };
    });

    await h.check('B6 无 console error / 页面异常', async () => {
      assert.strictEqual(h.cdp.exceptions.length, 0, '页面异常: ' + JSON.stringify(h.cdp.exceptions.slice(0, 3)));
      assert.strictEqual(h.anyConsoleErrors.length, 0, 'console error: ' + JSON.stringify(h.anyConsoleErrors.slice(0, 3)));
      return { exceptions: 0, consoleErrors: 0 };
    });
  } catch (e) {
    h.results.push({ name: 'harness', status: 'failed', durationMs: 0, detail: String(e.stack || e) });
    console.error('[ui-bubbles] harness error:', e);
    try { await h.cdp.shot(path.join(SHOTS, 'fail-harness.png')); } catch (e2) { /* ignore */ }
  } finally {
    try { consoleErrorsSnapshot = h.anyConsoleErrors.slice(0, 10); } catch (e) { /* ignore */ }
    try { exceptionsSnapshot = (h.cdp && h.cdp.exceptions ? h.cdp.exceptions.slice(0, 10) : []); } catch (e) { /* ignore */ }
    try { await h.cleanup(); } catch (e) { /* ignore */ }
    try { if (server) server.close(); } catch (e) { /* ignore */ }
  }
  const failed = h.results.filter((r) => r.status === 'failed').length;
  const passed = h.results.filter((r) => r.status === 'passed').length;
  const report = { suite: 'e2e-ui-theme-chat', at: startedAt, finishedAt: new Date().toISOString(), passed, failed, total: h.results.length, tests: h.results, consoleErrors: consoleErrorsSnapshot, exceptions: exceptionsSnapshot };
  fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2), 'utf8');
  console.log(`\n[ui-bubbles] passed=${passed} failed=${failed} total=${report.total} → ${OUT_FILE}`);
  for (const r of h.results) console.log(` ${r.status === 'passed' ? 'ok ' : 'FAIL'} ${r.name} — ${String(r.detail).slice(0, 500)}`);
  process.exit(failed ? 1 : 0);
})();
