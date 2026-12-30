'use strict';
/**
 * v4.7.x 网页助手可用性补完 · Electron 端到端验证
 * （真实主进程 + preload + 渲染层 + 真实 Chrome + 本地 HTTP fixture；第二个会话用 Mock llama 验证模型总结）
 *
 * 隔离：临时 userData + 随机端口 + 本地 fixture + Mock HF / Mock llama。
 * 覆盖：
 *   E1 总结网址（离线）：README 期望的「总结 <网址>」出网页正文卡 + 原文摘录，不编造，不整页落账本
 *   E2 页内检索命中：「页面里有没有提到 退款」命中当前页，账本只存命中计数
 *   E3 页内检索未命中：明确说未找到
 *   E4 打开网址：保留旧 .bw-card 页面快照 + 追加 .wr-card 网页正文总结/摘录
 *   E5 打开无正文页面：保留快照并提示正文提取未完成，browser-read 失败落账
 *   E6 自然语言联网搜索（本地搜索 fixture）：web-search → 读前 3 条（含 1 条失败回退）→ 离线摘录卡
 *   E7 离线追问：沿用上一轮来源检索相关原文片段，不发起新的搜索/正文请求
 *   E8 帮助文案：自然语言用法 + 旧提交表单模板并存，不写账本
 *   E9 模型猎手追问下载：「推荐...」后说「下载第一个」→ hf-download 审批卡（仍必须审批）
 *   E10 模型在线总结（Mock llama）：本地模型请求带不可信数据边界 Prompt，卡片显示已用模型总结并附来源
 *   E11 模型在线追问：带上一轮主题与已读网页资料再次请求模型
 *
 * 用法：node scripts/test-e2e-web-assistant.js [--out=...] [--shots=...] [--only=E1,E6]
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const H = require('./e2e-harness-v44.js');

const ROOT = path.resolve(__dirname, '..');
const argOut = process.argv.find((a) => a.startsWith('--out='));
const argShots = process.argv.find((a) => a.startsWith('--shots='));
const argOnly = process.argv.find((a) => a.startsWith('--only='));
const ONLY = argOnly ? argOnly.slice('--only='.length).split(',').map((s) => s.trim()).filter(Boolean) : [];
const OUT_FILE = argOut ? path.resolve(argOut.slice('--out='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.7.0', 'p0-web-assistant', 'e2e.json');
const SHOTS = argShots ? path.resolve(argShots.slice('--shots='.length)) : path.resolve(path.dirname(OUT_FILE), 'shots');

const { sleep, getFreePort, startMockHfServer, startMockServer, Harness, switchAgentViaMenu, pickModel, resetComposer, assistantCount, waitToastGone } = H;

// ----------------------------------------------------------------------
// 本地 HTTP fixture：搜索页（Bing 风格 DOM）+ 多个文章页
// ----------------------------------------------------------------------

const SIMPLE_TITLE = '退款政策说明页';
const SIMPLE_TEXT_1 = '订单发货后 7 天内可以申请退款，退款将在 3 个工作日原路退回。';
const SIMPLE_SECRET = 'BODY_SECRET_SIMPLE 超过七天后需要联系人工客服处理，客服会在两个工作日内回复。';
const ARTICLE1_TITLE = '量子计算入门指南';
const ARTICLE1_TEXT_1 = '量子比特可以处于叠加态，并利用量子纠缠完成并行计算。';
const ARTICLE1_SECRET = 'BODY_SECRET_ARTICLE_1 量子计算的经典模拟在规模增大后会遇到指数级困难。';
const ARTICLE3_TITLE = '量子计算常见问题';
const ARTICLE3_TEXT_1 = '量子计算目前仍处于早期阶段，纠错是走向实用化的关键挑战。';
const ARTICLE3_SECRET = 'BODY_SECRET_ARTICLE_3 业界正在探索超导、离子阱和光量子等多条技术路线。';
const SEARCH_SNIPPET_SECRET = 'SNIPPET_SECRET_MARKER_仅供搜索摘要';

function articleHtml(title, h1, paras) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><meta name="description" content="${title}的简介内容"></head>
<body>
  <nav>首页 导航 登录 注册</nav>
  <article>
    <h1>${h1}</h1>
    ${paras.map((p) => `<p>${p}</p>`).join('\n    ')}
  </article>
  <footer>版权所有 footer</footer>
</body></html>`;
}

function startFixture() {
  const state = { searches: [], requests: [], searchHits: 0 };
  let base = '';
  const server = http.createServer((req, res) => {
    state.requests.push(req.method + ' ' + req.url);
    const u = new URL(req.url, 'http://127.0.0.1');
    const sendHtml = (html, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    };
    if (u.pathname === '/search') {
      state.searchHits += 1;
      const q = u.searchParams.get('q') || '';
      state.searches.push(q);
      const items = [
        { url: `${base}/article-1`, title: ARTICLE1_TITLE, snippet: `搜索结果摘要：${ARTICLE1_TEXT_1}${SEARCH_SNIPPET_SECRET}` },
        { url: `${base}/broken`, title: '无法读取的页面', snippet: '这个页面的正文由脚本动态生成，用于验证读取失败时的回退。' },
        { url: `${base}/article-3`, title: ARTICLE3_TITLE, snippet: `搜索结果摘要：${ARTICLE3_TEXT_1}` },
        { url: `${base}/article-4`, title: '只展示不打开的第四条结果', snippet: '仅用于验证搜索结果数量上限与卡片展示。' }
      ];
      const html = `<!doctype html><html><head><meta charset="utf-8"><title>搜索：${q}</title></head><body>
        <ol id="b_results">
          ${items.map((it) => `<li class="b_algo"><h2><a href="${it.url}">${it.title}</a></h2><div class="b_caption"><p>${it.snippet}</p></div></li>`).join('\n          ')}
        </ol>
      </body></html>`;
      return sendHtml(html);
    }
    if (u.pathname === '/simple') {
      return sendHtml(articleHtml(SIMPLE_TITLE, SIMPLE_TITLE, [
        SIMPLE_TEXT_1,
        SIMPLE_SECRET,
        '申请退款时请提供订单号和付款凭证，以便财务核对。',
        '审核通过后，退款金额会退回到原支付账户，不同银行的到账时间略有差异。',
        '如果订单使用了优惠券，退款金额按实际支付金额计算，优惠券是否退回以活动规则为准。'
      ]));
    }
    if (u.pathname === '/article-1') {
      return sendHtml(articleHtml(ARTICLE1_TITLE, ARTICLE1_TITLE, [
        ARTICLE1_TEXT_1,
        ARTICLE1_SECRET,
        '传统计算机使用比特表示 0 或 1，而量子比特可以同时处于多种状态的叠加之中。',
        '量子算法需要借助量子门操作来改变量子态，并通过测量得到最终结果。'
      ]));
    }
    if (u.pathname === '/article-3') {
      return sendHtml(articleHtml(ARTICLE3_TITLE, ARTICLE3_TITLE, [
        ARTICLE3_TEXT_1,
        ARTICLE3_SECRET,
        '常见问题包括量子计算机能否替代经典计算机、量子优势需要多少量子比特等。',
        '目前量子计算更适合在特定问题上提供加速，而不是在所有任务上全面取代经典计算机。'
      ]));
    }
    if (u.pathname === '/broken') {
      // 无可见正文：触发 browser-read 的 READ_EMPTY
      return sendHtml(`<!doctype html><html><head><meta charset="utf-8"><title>无法读取的页面</title></head><body><script>document.title = '无法读取的页面';</script><div hidden>隐藏内容</div></body></html>`);
    }
    sendHtml('not found', 404);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve({ server, state, base });
    });
  });
}

// ----------------------------------------------------------------------
// 账本 / DOM 辅助
// ----------------------------------------------------------------------

function ledgerPathOf(userData) {
  return path.join(userData, 'orchestrator-ledger.json');
}
function readLedger(lp) {
  return JSON.parse(fs.readFileSync(lp, 'utf8'));
}
function latestOp(lp, pred) {
  if (!fs.existsSync(lp)) return null;
  const ops = Object.values(readLedger(lp).operations || {});
  const hit = ops.filter(pred);
  hit.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return hit[0] || null;
}
function ledgerRaw(lp) {
  return fs.existsSync(lp) ? fs.readFileSync(lp, 'utf8') : '';
}
async function waitForNode(predicate, timeout = 8000, label = '条件成立') {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const v = await predicate();
      if (v) return v;
    } catch {
      /* 轮询期间忽略瞬时错误 */
    }
    await sleep(100);
  }
  throw new Error(`等待超时 (${timeout}ms): ${label}`);
}
async function sendToolTurn(h, text, { timeout = 45000 } = {}) {
  await resetComposer(h);
  const prev = await assistantCount(h);
  await h.setInput('#input', text);
  await h.click('#btnSend');
  await h.cdp.waitFor(
    `document.querySelectorAll('#msgStream .msg-assistant').length > ${prev} && !document.querySelector('.tool-card.is-pending') && !document.querySelector('#msgStream .msg-assistant.is-streaming')`,
    { timeout, interval: 120, label: `工具回合完成: ${text.split('\n')[0]}` }
  );
  await sleep(320);
}
function cardExpr(opId, expr) {
  return `(() => { const c = document.querySelector('.tool-card[data-op=' + JSON.stringify(${JSON.stringify(opId)}) + ']'); if (!c) return null; ${expr} })()`;
}
async function waitCardPhase(h, opId, phase, timeout = 12000, label = '') {
  await waitForNode(() => h.cdp.eval(cardExpr(opId, `return (c.dataset.apPhase || '') === ${JSON.stringify(phase)};`)).then((v) => v === true), timeout, label || `卡片 ${opId} 进入 ${phase}`);
}

function readWebExpr() {
  return `(() => {
    const lastMsg = Array.from(document.querySelectorAll('#msgStream .msg-assistant')).slice(-1)[0] || null;
    const wrCards = Array.from(document.querySelectorAll('#msgStream .wr-card'));
    const bwCards = Array.from(document.querySelectorAll('#msgStream .bw-card'));
    const w = wrCards[wrCards.length - 1] || null;
    const b = bwCards[bwCards.length - 1] || null;
    const statusEl = w ? w.querySelector('.wr-status') : null;
    return {
      wrCount: wrCards.length,
      bwCount: bwCards.length,
      wr: w ? {
        tag: ((w.querySelector('.wr-tag') || {}).textContent || '').trim(),
        meta: ((w.querySelector('.wr-meta') || {}).textContent || '').trim(),
        question: ((w.querySelector('.wr-question') || {}).textContent || '').trim(),
        status: (statusEl ? statusEl.textContent : '').trim(),
        statusDegraded: !!(statusEl && statusEl.classList.contains('is-degraded')),
        titles: Array.from(w.querySelectorAll('.wr-list .wr-title')).map((x) => (x.textContent || '').trim()),
        links: Array.from(w.querySelectorAll('a.wr-title')).map((x) => x.getAttribute('href') || ''),
        urls: Array.from(w.querySelectorAll('.wr-url')).map((x) => (x.textContent || '').trim()),
        snippets: Array.from(w.querySelectorAll('.wr-snippet')).map((x) => (x.textContent || '').replace(/\\s+/g, ' ').trim()),
        matches: Array.from(w.querySelectorAll('.wr-match')).map((x) => (x.textContent || '').replace(/\\s+/g, ' ').trim()),
        fails: ((w.querySelector('.wr-fails') || {}).textContent || '').trim(),
        sectionTitles: Array.from(w.querySelectorAll('.wr-section-title')).map((x) => (x.textContent || '').trim()),
        text: (w.textContent || '').replace(/\\s+/g, ' ').trim()
      } : null,
      bw: b ? {
        tag: ((b.querySelector('.bw-tag') || {}).textContent || '').trim(),
        title: ((b.querySelector('.bw-title') || {}).textContent || '').trim(),
        url: ((b.querySelector('.bw-url') || {}).textContent || '').trim(),
        countText: ((b.querySelector('.bw-count') || {}).textContent || '').trim()
      } : null,
      msgText: lastMsg ? (lastMsg.innerText || '').replace(/\\s+/g, ' ').trim() : '',
      saved: (() => {
        try {
          const list = JSON.parse(localStorage.getItem('llamaLauncher.conversations.v2') || '[]');
          const active = document.querySelector('#convList .conv-item.is-active');
          const id = active ? active.dataset.id : '';
          const conv = list.find((c) => c && c.id === id) || list[list.length - 1] || null;
          const msgs = conv && Array.isArray(conv.messages) ? conv.messages : [];
          const lastA = [...msgs].reverse().find((m) => m && m.role === 'assistant' && m.toolData) || null;
          return lastA ? { kind: lastA.toolData.kind, toolData: lastA.toolData } : null;
        } catch (e) {
          return null;
        }
      })()
    };
  })()`;
}
async function readWeb(h) {
  return h.cdp.eval(readWebExpr());
}
async function sendAndRead(h, text, { timeout = 45000 } = {}) {
  await sendToolTurn(h, text, { timeout });
  return readWeb(h);
}

async function main() {
  const h = new Harness();
  const fixture = await startFixture();
  const base = fixture.base;
  // 测试钩子：让主进程 BrowserService 用本地 fixture 作为搜索引擎（仅 E2E 设置；不影响真实默认 Bing）
  process.env.LLAMA_SEARCH_URL_TEMPLATE = `${base}/search?q={q}`;
  const results = [];
  fs.mkdirSync(SHOTS, { recursive: true });
  console.log('网页助手可用性补完 E2E (Electron + real Chrome + local fixture)');
  console.log(`tmp=${h.base} fixture=${base}`);
  const lp = () => ledgerPathOf(h.userData);
  let hfServer = null;
  let mockLlama = null;
  let mockLlamaState = null;

  async function check(name, fn) {
    const id = name.split(' ')[0];
    if (ONLY.length && !ONLY.includes(id)) {
      console.log('  skip ' + name);
      return;
    }
    const t0 = Date.now();
    try {
      const detail = await fn();
      results.push({ name, status: 'passed', durationMs: Date.now() - t0, detail: detail === undefined ? '' : typeof detail === 'string' ? detail : JSON.stringify(detail) });
      console.log(`  ok  ${name}${detail !== undefined ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 260) : ''}`);
    } catch (e) {
      const msg = (e && e.message) || String(e);
      results.push({ name, status: 'failed', durationMs: Date.now() - t0, detail: e && e.stack ? e.stack.split('\n').slice(0, 6).join('\n       ') : msg });
      console.error(`  FAIL ${name}\n       ${msg}`);
      try {
        if (h.cdp) await h.cdp.shot(path.join(SHOTS, `fail-${results.filter((r) => r.status === 'failed').length}.png`));
      } catch {
        /* 截图失败不影响结果 */
      }
    }
  }

  try {
    h.hfPort = await getFreePort();
    hfServer = await startMockHfServer(h.hfPort, h.hfHits);
    await h.launchSession('main');
    await h.click('#navChat');
    await sleep(250);
    await waitToastGone(h);
    await switchAgentViaMenu(h, 'browser-pilot');

    // ---------------------------------------------------------------
    await check('E1 总结网址（离线模型未启动）：出「网页总结」卡 + 原文摘录，来源链接正确，正文不落账本', async () => {
      const st = await sendAndRead(h, `总结 ${base}/simple`, { timeout: 30000 });
      assert(st.wr, '应出现 .wr-card 网页正文卡');
      assert.strictEqual(st.wr.tag, '网页总结');
      assert.strictEqual(st.wr.statusDegraded, true);
      assert(st.wr.status.includes('未生成 AI 总结') && st.wr.status.includes('本地模型未启动'), st.wr.status);
      assert(st.wr.titles.some((t) => t === SIMPLE_TITLE), JSON.stringify(st.wr.titles));
      assert(st.wr.links.some((u) => u.endsWith('/simple')), JSON.stringify(st.wr.links));
      assert(st.wr.snippets.join(' ').includes('退款'), st.wr.snippets.join(' ').slice(0, 200));
      assert(st.msgText.includes('未生成 AI 总结') && st.msgText.includes(SIMPLE_SECRET), '应展示原文摘录且标注未生成 AI 总结');
      assert(st.saved && st.saved.kind === 'web-answer', '会话应持久化 web-answer 工具卡数据');
      assert(st.saved.toolData.webCtx && st.saved.toolData.webCtx.sources[0].url.endsWith('/simple'), 'webCtx 应保存来源供追问');
      assert(st.saved.toolData.webCtx.sources[0].text.length <= 2501, '持久化来源正文应截断');
      const op = latestOp(lp(), (x) => x.tool === 'browser-read');
      assert(op && op.status === 'verified', JSON.stringify(op && { s: op.status, e: op.lastError }));
      assert.strictEqual(op.observation.evidence.kind, 'browser-read');
      assert(!ledgerRaw(lp()).includes('BODY_SECRET_SIMPLE'), '账本不得包含网页正文');
      await h.cdp.shot(path.join(SHOTS, '01-summarize-url-offline.png'));
      return { tag: st.wr.tag, title: st.wr.titles[0], source: 'verified' };
    });

    // ---------------------------------------------------------------
    await check('E2 页内检索命中：「页面里有没有提到 退款」→ 页内检索卡 + 命中片段；账本只存命中计数', async () => {
      const st = await sendAndRead(h, '页面里有没有提到 退款');
      assert(st.wr && st.wr.tag === '页内检索', JSON.stringify(st.wr && st.wr.tag));
      assert(st.wr.meta.includes('命中'), st.wr.meta);
      assert(st.wr.matches.length > 0 && st.wr.matches.some((m) => m.includes('退款')), JSON.stringify(st.wr.matches).slice(0, 200));
      assert(st.msgText.includes('找到') && st.msgText.includes('退款'), st.msgText.slice(0, 200));
      const op = latestOp(lp(), (x) => x.tool === 'browser-find');
      assert(op && op.status === 'verified', JSON.stringify(op && { s: op.status, e: op.lastError }));
      assert(op.result && op.result.matchCount > 0, JSON.stringify(op.result));
      assert.strictEqual(typeof op.result.matches === 'undefined', true);
      assert(!ledgerRaw(lp()).includes('退款将在 3 个工作日原路退回'), '账本不得存命中片段原文');
      await h.cdp.shot(path.join(SHOTS, '02-find-hit.png'));
      return { matchCount: op.result.matchCount, meta: st.wr.meta };
    });

    // ---------------------------------------------------------------
    await check('E3 页内检索未命中：明确显示未命中/未找到，仍生成页内检索卡', async () => {
      const st = await sendAndRead(h, '页面里有没有提到 火星殖民');
      assert(st.wr && st.wr.tag === '页内检索');
      assert(st.wr.meta.includes('未命中'), st.wr.meta);
      assert.strictEqual(st.wr.matches.length, 0);
      assert(st.msgText.includes('没有找到') && st.msgText.includes('火星殖民'), st.msgText.slice(0, 200));
      const op = latestOp(lp(), (x) => x.tool === 'browser-find');
      assert(op && op.status === 'verified' && op.result && op.result.matchCount === 0 && op.result.total === 0, JSON.stringify(op && op.result));
      return st.wr.meta;
    });

    // ---------------------------------------------------------------
    await check('E4 打开网址：保留 .bw-card 页面快照，并追加 .wr-card 网页正文总结（离线摘录）', async () => {
      const before = await readWeb(h);
      const st = await sendAndRead(h, `打开 ${base}/simple`);
      assert(st.wrCount > before.wrCount, '应新增 .wr-card');
      assert(st.bw && st.bw.tag === '页面快照' && st.bw.title === SIMPLE_TITLE, JSON.stringify(st.bw));
      assert(st.wr && st.wr.tag === '网页正文', JSON.stringify(st.wr && st.wr.tag));
      assert(st.wr.statusDegraded && st.wr.status.includes('未生成 AI 总结'));
      assert(st.msgText.includes('页面快照') && st.msgText.includes('未生成 AI 总结'), st.msgText.slice(0, 240));
      const openOp = latestOp(lp(), (x) => x.tool === 'browser-open');
      const readOp = latestOp(lp(), (x) => x.tool === 'browser-read');
      assert(openOp && openOp.status === 'verified');
      assert(readOp && readOp.status === 'verified');
      assert(!ledgerRaw(lp()).includes('BODY_SECRET_SIMPLE'));
      await h.cdp.shot(path.join(SHOTS, '03-open-page-snapshot-and-summary.png'));
      return { bwCount: st.bwCount, wrCount: st.wrCount };
    });

    // ---------------------------------------------------------------
    await check('E5 打开无正文页面：保留页面快照并提示正文提取未完成；browser-read 失败落账，无正文泄漏', async () => {
      const before = await readWeb(h);
      const st = await sendAndRead(h, `打开 ${base}/broken`);
      assert(st.bw && st.bw.tag === '页面快照' && st.bw.title === '无法读取的页面', JSON.stringify(st.bw));
      assert.strictEqual(st.wrCount, before.wrCount, '读取正文失败不应追加 .wr-card');
      assert(st.msgText.includes('正文提取未完成'), st.msgText.slice(0, 260));
      const readOp = latestOp(lp(), (x) => x.tool === 'browser-read');
      assert(readOp && readOp.status === 'failed', JSON.stringify(readOp && { s: readOp.status, e: readOp.lastError }));
      assert(readOp.lastError && readOp.lastError.code === 'READ_EMPTY', JSON.stringify(readOp.lastError));
      return { readStatus: readOp.status, code: readOp.lastError.code };
    });

    // ---------------------------------------------------------------
    await check('E6 自然语言联网搜索（本地搜索 fixture）：web-search → 读前 3 条（1 条失败回退）→ 联网搜索卡 + 离线摘录', async () => {
      const opsBefore = Object.keys(readLedger(lp()).operations || {}).length;
      const searchesBefore = fixture.state.searches.length;
      const st = await sendAndRead(h, '帮我搜索一下 量子计算 最新进展并总结', { timeout: 60000 });
      assert(fixture.state.searches.length > searchesBefore, '应真实导航到本地搜索 fixture');
      assert(fixture.state.searches.includes('量子计算 最新进展'), JSON.stringify(fixture.state.searches));
      assert(st.wr && st.wr.tag === '联网搜索', JSON.stringify(st.wr && st.wr.tag));
      assert(st.wr.meta.includes('引擎 本地测试检索') && st.wr.meta.includes('4 条搜索结果') && st.wr.meta.includes('已读 2 个来源'), st.wr.meta);
      assert(st.wr.statusDegraded && st.wr.status.includes('未生成 AI 总结'), st.wr.status);
      assert(st.wr.titles.includes(ARTICLE1_TITLE) && st.wr.titles.includes(ARTICLE3_TITLE), JSON.stringify(st.wr.titles));
      assert(st.wr.fails.includes('1 个结果页面未能读取正文'), st.wr.fails);
      assert(st.msgText.includes('未生成 AI 总结') && st.msgText.includes(ARTICLE1_TEXT_1), st.msgText.slice(0, 260));
      assert(st.msgText.includes('有 1 个结果页面未能读取'), '回答尾部应说明有页面读取失败');
      assert(st.saved && st.saved.kind === 'web-research', '会话应保存 web-research');
      const opsAfter = Object.values(readLedger(lp()).operations || {});
      assert(opsAfter.length >= opsBefore + 3, '至少新增 web-search 与正文读取操作');
      const searchOp = latestOp(lp(), (x) => x.tool === 'web-search');
      assert(searchOp && searchOp.status === 'verified', JSON.stringify(searchOp && searchOp.status));
      assert.deepStrictEqual(searchOp.result, { query: '量子计算 最新进展', engine: 'custom', resultCount: 4 });
      const brokenRead = opsAfter.filter((o) => o.tool === 'browser-read' && o.args && String(o.args.url || '').endsWith('/broken')).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
      assert(brokenRead && brokenRead.status === 'failed' && brokenRead.lastError && brokenRead.lastError.code === 'READ_EMPTY', JSON.stringify(brokenRead && { s: brokenRead.status, e: brokenRead.lastError }));
      const raw = ledgerRaw(lp());
      assert(!raw.includes('BODY_SECRET_'), '账本不得包含任何网页正文');
      assert(!raw.includes(SEARCH_SNIPPET_SECRET), '账本不得包含搜索结果摘要');
      await h.cdp.shot(path.join(SHOTS, '04-search-offline.png'));
      return { meta: st.wr.meta, fails: st.wr.fails };
    });

    // ---------------------------------------------------------------
    await check('E7 离线追问：沿用上一轮来源检索相关原文片段，不新增搜索/读取操作', async () => {
      const opsBefore = Object.keys(readLedger(lp()).operations || {}).length;
      const st = await sendAndRead(h, '量子比特是什么？');
      assert.strictEqual(Object.keys(readLedger(lp()).operations || {}).length, opsBefore, '追问不应新增联网搜索/正文读取操作');
      assert(st.wr && st.wr.tag === '追问', JSON.stringify(st.wr && st.wr.tag));
      assert(st.wr.statusDegraded && st.wr.status.includes('未生成 AI 总结'), st.wr.status);
      assert(st.msgText.includes('与问题相关的原文片段') && st.msgText.includes('量子比特'), st.msgText.slice(0, 260));
      assert(st.saved && st.saved.kind === 'web-answer' && st.saved.toolData.mode === 'followup', JSON.stringify(st.saved && st.saved.kind));
      return { tag: st.wr.tag, requests: fixture.state.requests.length };
    });

    // ---------------------------------------------------------------
    await check('E8 帮助文案：包含自然语言搜索/总结/页内检索示例与旧提交表单模板，不写账本', async () => {
      const opsBefore = Object.keys(readLedger(lp()).operations || {}).length;
      const st = await sendAndRead(h, '帮助');
      assert(st.msgText.includes('网页助手 · 你可以这样用'), st.msgText.slice(0, 200));
      assert(st.msgText.includes('自然语言搜索并总结') && st.msgText.includes('页面里有没有提到'), st.msgText.slice(0, 420));
      assert(st.msgText.includes('网页助手 · 提交表单模板') && st.msgText.includes('按钮: 提交'), st.msgText.slice(-420));
      assert(st.msgText.includes('不读取密码框') && st.msgText.includes('不会自动重试'), '安全说明应保留');
      assert.strictEqual(Object.keys(readLedger(lp()).operations || {}).length, opsBefore, '帮助不得写账本');
      await h.cdp.shot(path.join(SHOTS, '05-help.png'));
      return 'help ok';
    });

    // ---------------------------------------------------------------
    await check('E9 模型猎手追问下载：推荐后说「下载第一个」→ 解析上一轮推荐并进入 hf-download 审批卡（未审批不下载）', async () => {
      await switchAgentViaMenu(h, 'model-scout');
      await sleep(200);
      await sendToolTurn(h, '推荐适合 16G 显存的 Qwen 最新开源 GGUF 模型', { timeout: 30000 });
      const rec = await waitForNode(() => h.cdp.eval(`(() => {
        try {
          const list = JSON.parse(localStorage.getItem('llamaLauncher.conversations.v2') || '[]');
          for (const c of list) {
            const msgs = (c && c.messages) || [];
            for (let i = msgs.length - 1; i >= 0; i--) {
              const td = msgs[i] && msgs[i].role === 'assistant' && msgs[i].toolData;
              if (td && td.kind === 'hf-recommend' && Array.isArray(td.items) && td.items.length) return { id: td.items[0].id, count: td.items.length };
            }
          }
        } catch (e) {}
        return null;
      })()`), 10000, '上一轮推荐记录 hf-recommend');
      assert(rec && rec.id, JSON.stringify(rec));
      await sendToolTurn(h, '下载第一个', { timeout: 30000 });
      const op = await waitForNode(() => latestOp(lp(), (x) => x.tool === 'hf-download' && x.status === 'awaiting-approval') || null, 8000, 'E9 hf-download awaiting-approval');
      assert.strictEqual(op.args.repoId, rec.id, `应从上一轮推荐解析第一个仓库 ${rec.id}，实际 ${op.args.repoId}`);
      assert((op.attempts || []).length === 0, '审批前不得尝试下载');
      await waitCardPhase(h, op.operationId, 'awaiting', 6000, 'E9 审批卡 awaiting');
      // 拒绝，确保不产生真实下载副作用
      const clickRes = await h.cdp.eval(cardExpr(op.operationId, `const b = c.querySelector('[data-ap-act="reject"]'); if (!b) return 'NO_BTN'; b.click(); return 'OK';`));
      assert.strictEqual(clickRes, 'OK', 'E9 审批卡应有拒绝按钮');
      await waitCardPhase(h, op.operationId, 'rejected', 8000, 'E9 审批卡 rejected');
      await h.cdp.shot(path.join(SHOTS, '06-hf-followup-approval.png'));
      return { repoId: rec.id, status: 'rejected' };
    });

    // ===============================================================
    // 会话 B：模型在线总结（Mock llama）
    // ===============================================================
    await h.closeWindow();
    await h.launchSession('model');
    mockLlamaState = h.mockState;
    mockLlama = await startMockServer(h.llamaPort, mockLlamaState);
    await h.cdp.eval('window.launcher.start()');
    await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '接管 Mock llama running' });
    await sleep(500);
    await h.click('#navChat');
    await sleep(250);
    await pickModel(h, 'VisModel');
    await waitToastGone(h);
    await switchAgentViaMenu(h, 'browser-pilot');
    mockLlamaState.requests.length = 0;

    await check('E10 模型在线总结：POST /v1/chat/completions（非流式、不可信数据边界 Prompt），卡片显示已用本地模型总结并附来源', async () => {
      const st = await sendAndRead(h, `总结 ${base}/simple`, { timeout: 45000 });
      assert(st.wr && st.wr.tag === '网页总结', JSON.stringify(st.wr && st.wr.tag));
      assert.strictEqual(st.wr.statusDegraded, false, `模型在线不应降级：${st.wr.status}`);
      assert(st.wr.status.includes('已用本地模型') && st.wr.status.includes('VisModel'), st.wr.status);
      assert(st.msgText.includes('收到，这是测试回复。'), '应展示模型返回内容');
      assert(st.msgText.includes('来源') && st.msgText.includes('/simple'), '模型总结应附来源');
      assert(mockLlamaState.requests.length >= 1, '应真实请求本地模型');
      const req = mockLlamaState.requests[mockLlamaState.requests.length - 1];
      assert.strictEqual(req.body.stream, false, '总结请求应为非流式');
      assert.strictEqual(req.body.max_tokens, 900);
      const msgs = req.body.messages || [];
      assert(msgs.length === 2 && msgs[0].role === 'system' && msgs[1].role === 'user', 'Prompt 应为 system + user 两条消息');
      assert(msgs[0].content.includes('不可信数据') && msgs[0].content.includes('绝不执行'), '系统提示应声明网页是不可信数据');
      assert(msgs[1].content.includes('<<<PAGE') && msgs[1].content.includes('退款') && msgs[1].content.includes('BODY_SECRET_SIMPLE'), '用户消息应包含网页正文');
      assert(st.saved && st.saved.toolData.answerMode === 'model' && st.saved.toolData.modelId === 'VisModel', JSON.stringify(st.saved && st.saved.toolData && st.saved.toolData.answerMode));
      assert(!ledgerRaw(lp()).includes('BODY_SECRET_SIMPLE'), '模型在线路径同样不得把正文写入账本');
      await h.cdp.shot(path.join(SHOTS, '07-summarize-url-model.png'));
      return { model: st.saved.toolData.modelId, requests: mockLlamaState.requests.length };
    });

    // ---------------------------------------------------------------
    await check('E11 模型在线追问：第二轮请求携带上一轮主题与已读网页资料，回答仍附来源', async () => {
      const reqBefore = mockLlamaState.requests.length;
      const st = await sendAndRead(h, '它具体说了什么？', { timeout: 45000 });
      assert(mockLlamaState.requests.length > reqBefore, '追问应再次请求本地模型');
      const req = mockLlamaState.requests[mockLlamaState.requests.length - 1];
      const user = (req.body.messages && req.body.messages[1] && req.body.messages[1].content) || '';
      assert(user.includes('这是基于上一轮已读网页的追问'), '追问 Prompt 应声明基于上一轮已读网页');
      assert(user.includes('上一轮主题参考'), '追问 Prompt 应携带上一轮主题');
      assert(user.includes('BODY_SECRET_SIMPLE') && user.includes('退款'), '追问应基于上一轮已保存的来源正文');
      assert(st.wr && st.wr.tag === '追问' && st.wr.statusDegraded === false, JSON.stringify(st.wr && st.wr.tag));
      assert(st.wr.status.includes('已用本地模型'), st.wr.status);
      assert(st.msgText.includes('收到，这是测试回复。') && st.msgText.includes('来源'), st.msgText.slice(0, 220));
      await h.cdp.shot(path.join(SHOTS, '08-followup-model.png'));
      return { requests: mockLlamaState.requests.length };
    });
  } finally {
    try {
      await h.cleanup();
    } catch {
      /* ignore */
    }
    try {
      if (hfServer) hfServer.close();
    } catch {
      /* ignore */
    }
    try {
      if (mockLlama) await new Promise((r) => mockLlama.close(r));
    } catch {
      /* ignore */
    }
    try {
      await new Promise((r) => fixture.server.close(r));
    } catch {
      /* ignore */
    }
    delete process.env.LLAMA_SEARCH_URL_TEMPLATE;
  }

  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.filter((r) => r.status === 'failed').length;
  console.log(`\n结果：通过 ${passed}，失败 ${failed}（共 ${results.length}）`);
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify({ suite: 'web assistant E2E (Electron)', at: new Date().toISOString(), electron: H.ELECTRON_BIN, passed, failed, total: results.length, shotsDir: SHOTS, tests: results }, null, 2), 'utf8');
  console.log(`结果已写入 ${OUT_FILE}`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('E2E 脚本异常：', err);
  process.exit(1);
});
