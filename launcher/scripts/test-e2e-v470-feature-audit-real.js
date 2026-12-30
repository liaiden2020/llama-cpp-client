'use strict';
/**
 * v4.7.0 其他新功能真实可用性审计 · Electron E2E（真实应用 + 真实网络 hf-mirror + 真实 Chrome 渲染 + 真实迷你 GGUF）
 *
 * 隔离：临时 userData/modelsDir；不触碰真实 %APPDATA%\Llama 启动台 与 D:\AISHEN\Model。
 * 网络中继：Hugging Face 走 https://hf-mirror.com（本机直连 huggingface.co 超时）。
 * 覆盖：
 *   F1 网页助手内置卡文案/欢迎语/建议问题已展示真实联网能力（不再只像页面快照样板）
 *   F1.5 模型医生：目录只有正常模型时泛问「为什么加载报错」→ 给出体检通过/全库体检，不把正常模型误报成运行失败
 *   F2 模型医生：UI 触发全库体检 → 扫描卡渲染真实文件（含损坏文件）→ 账本 verified
 *   F3 模型医生：点扫描卡「看根因/换模型」→ 诊断弹窗渲染错误根因 → 关闭
 *   F4 模型医生：对话内诊断损坏 GGUF → 诊断卡（错误级别 + 事实 + 建议按钮）→ 账本 verified
 *   F5 模型医生：点「一键去下载兼容替代模型」→ 跳转在线模型库并真实搜索（hf-mirror）返回结果/空态，不报错
 *   F6 模型猎手：真实 hf-mirror 推荐 → 渲染推荐卡 + 账本 verified + 来源为镜像
 *   F7 模型猎手：真实 hf-mirror 仓库详情 → 量化卡列出真实文件 + 打开完整量化弹窗
 *   F8 模型猎手：对话内真实下载意图 → 审批卡 awaiting；点击前目标文件不存在
 *   F9 重启应用：新对话从账本找回待确认 → 恢复面板批准 → 真实下载 1,185,376B 落盘 + 账本 verified + 入口清零
 *   F10 真实下载文件再体检：模型医生扫描包含真实 GGUF，并生成该真实文件的诊断卡
 *   F11 模型医生：点名诊断一个本地不存在的模型 → 明确提示未找到，不拿目录里第一个无关模型顶替诊断
 *
 * 用法：node scripts/test-e2e-v470-feature-audit-real.js [--out=...] [--shots=...]
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const H = require('./e2e-harness-v44.js');

const ROOT = path.resolve(__dirname, '..');
const argOut = process.argv.find((a) => a.startsWith('--out='));
const argShots = process.argv.find((a) => a.startsWith('--shots='));
const OUT_FILE = argOut ? path.resolve(argOut.slice('--out='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.7.0', 'feature-audit', 'real-e2e.json');
const SHOTS = argShots ? path.resolve(argShots.slice('--shots='.length)) : path.resolve(path.dirname(OUT_FILE), 'shots');
const MIRROR = 'https://hf-mirror.com';
const TINY_REPO = 'klosax/tinyllamas-stories-gguf';
const TINY_FILE = 'tinyllamas-stories-260k-f32.gguf';
const TINY_SIZE = 1182656;
const REAL_REPO = 'ggml-org/models';
const REAL_FILE_PATH = 'tinyllamas/stories260K.gguf';
const REAL_FILE = 'stories260K.gguf';
const REAL_SIZE = 1185376;
const REAL_DL_TURN = `帮我下载 ${REAL_REPO} 的 标准 GGUF（${REAL_FILE}）`;
const BROKEN_FILE = 'broken-model.gguf';

const { sleep, Harness, switchAgentViaMenu, resetComposer, assistantCount } = H;

function ledgerPathOf(userData) { return path.join(userData, 'orchestrator-ledger.json'); }
function readLedger(lp) { return JSON.parse(fs.readFileSync(lp, 'utf8')); }
function latestOp(lp, pred) {
  const ops = Object.values(readLedger(lp).operations || {});
  const hit = ops.filter(pred);
  hit.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return hit[0] || null;
}
async function waitForNode(predicate, timeout = 8000, label = '条件成立') {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { const v = await predicate(); if (v) return v; } catch { /* 轮询忽略瞬时错误 */ }
    await sleep(100);
  }
  throw new Error(`等待超时 (${timeout}ms): ${label}`);
}
async function sendToolTurn(h, text, { timeout = 60000 } = {}) {
  await resetComposer(h);
  const prev = await assistantCount(h);
  await h.setInput('#input', text);
  await h.click('#btnSend');
  await h.cdp.waitFor(`document.querySelectorAll('#msgStream .msg-assistant').length > ${prev} && !document.querySelector('.tool-card.is-pending') && !document.querySelector('#msgStream .msg-assistant.is-streaming')`, { timeout, interval: 150, label: `工具回合完成: ${text}` });
  await sleep(500);
}
function cardExpr(opId, expr) {
  return `(() => { const c = document.querySelector('.tool-card[data-op=' + JSON.stringify(${JSON.stringify(opId)}) + ']'); if (!c) return null; ${expr} })()`;
}
async function waitCardPhase(h, opId, phase, timeout = 10000, label = '') {
  await waitForNode(() => h.cdp.eval(cardExpr(opId, `return (c.dataset.apPhase || '') === ${JSON.stringify(phase)};`)).then((v) => v === true), timeout, label || `卡片 ${opId} 进入 ${phase}`);
  return h.cdp.eval(cardExpr(opId, `return { phase: c.dataset.apPhase, text: (c.textContent || '').replace(/\\s+/g, ' ').trim(), buttons: Array.from(c.querySelectorAll('[data-ap-act]')).map((b) => ({ act: b.dataset.apAct, label: b.textContent, disabled: b.disabled })), timer: (c.querySelector('[data-ap-expires]') || {}).textContent || '', dim: c.classList.contains('is-dim') };`));
}
function killHard(h) {
  try { execFileSync('taskkill', ['/pid', String(h.proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  try { if (h.cdp) h.cdp.close(); } catch {}
  h.cdp = null;
}
function readPanelExpr() {
  return `(() => {
    const modal = document.getElementById('recoveryModal');
    const entry = document.getElementById('rvEntry');
    const items = Array.from(document.querySelectorAll('#recoveryBody .rv-item')).map((el) => ({
      kind: el.dataset.rvItem || '', op: el.dataset.rvOp || '', status: el.dataset.rvStatus || '',
      text: (el.textContent || '').replace(/\\s+/g, ' ').trim(),
      buttons: Array.from(el.querySelectorAll('[data-rv-act]')).map((b) => ({ act: b.dataset.rvAct, label: (b.textContent || '').trim(), disabled: !!b.disabled })),
      hasTimer: !!el.querySelector('[data-ap-expires]')
    }));
    const errEl = document.querySelector('#recoveryBody .rv-empty.is-error');
    return { open: !!modal && !modal.hidden, entryHidden: !entry || entry.hidden, entryCount: (document.getElementById('rvEntryCount') || {}).textContent || '', entrySub: (document.getElementById('rvEntrySub') || {}).textContent || '', items, errText: errEl ? (errEl.textContent || '').replace(/\\s+/g, ' ').trim() : '', bodyText: ((document.getElementById('recoveryBody') || {}).textContent || '').replace(/\\s+/g, ' ').trim(), title: (document.getElementById('chatHeadTitle') || {}).textContent || '' };
  })()`;
}
async function readPanel(h) { return h.cdp.eval(readPanelExpr()); }
async function waitEntry(h, pred, timeout = 8000, label = '恢复入口满足条件') {
  return waitForNode(async () => { const p = await readPanel(h); return pred(p) ? p : null; }, timeout, label);
}
async function openPanel(h) {
  await h.cdp.eval(`(() => { const e = document.getElementById('rvEntry'); if (!e || e.hidden) return false; e.click(); return true; })()`);
  await waitForNode(() => h.cdp.eval(`(() => { const m = document.getElementById('recoveryModal'); return !!m && !m.hidden; })()`), 4000, '恢复面板打开');
  await sleep(450);
  return readPanel(h);
}
async function closePanel(h) {
  await h.cdp.eval(`(() => { const b = document.getElementById('btnRecoveryClose'); if (b && !b.disabled) b.click(); })()`);
  await waitForNode(() => h.cdp.eval(`(() => { const m = document.getElementById('recoveryModal'); return !m || m.hidden; })()`), 3000, '恢复面板关闭');
  await sleep(120);
}
async function clickPanelAct(h, act, opId) {
  const r = await h.cdp.eval(`(() => { const item = document.querySelector('#recoveryBody .rv-item[data-rv-op=' + JSON.stringify(${JSON.stringify(opId)}) + ']'); if (!item) return 'NO_ITEM'; const b = item.querySelector('[data-rv-act=' + JSON.stringify(${JSON.stringify(act)}) + ']'); if (!b) return 'NO_BTN'; if (b.disabled) return 'DISABLED'; b.click(); return 'OK'; })()`);
  assert.strictEqual(r, 'OK', `面板项 ${opId} 无法点击 ${act}：${r}`);
}
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

async function main() {
  const h = new Harness();
  const results = [];
  let server = null;
  fs.mkdirSync(SHOTS, { recursive: true });
  const lp = () => ledgerPathOf(h.userData);
  const brokenPath = path.join(h.modelsDir, BROKEN_FILE);

  // 覆盖 harness 默认 Mock HF 设置：改用真实 hf-mirror（隔离 userData 不变）
  const origWriteSettings = h.writeSettings.bind(h);
  h.writeSettings = function writeRealMirrorSettings() {
    origWriteSettings();
    const sp = path.join(this.userData, 'settings.json');
    const s = JSON.parse(fs.readFileSync(sp, 'utf8'));
    s.hfRoute = 'custom';
    s.hfCustomMirror = MIRROR;
    s.hfProxy = '';
    s.hfToken = '';
    fs.writeFileSync(sp, JSON.stringify(s, null, 2));
  };

  console.log('v4.7.0 other-features REAL availability audit E2E');
  console.log(`tmp=${h.base} mirror=${MIRROR}`);

  const check = async (name, fn) => {
    const t0 = Date.now();
    try {
      const detail = await fn();
      results.push({ name, status: 'passed', durationMs: Date.now() - t0, detail: detail === undefined ? '' : (typeof detail === 'string' ? detail : JSON.stringify(detail)) });
      console.log(`  ok  ${name}${detail !== undefined ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 300) : ''}`);
    } catch (e) {
      const msg = (e && e.message) || String(e);
      results.push({ name, status: 'failed', durationMs: Date.now() - t0, detail: e && e.stack ? e.stack.split('\n').slice(0, 6).join('\n       ') : msg });
      console.error(`  FAIL ${name}\n       ${msg}`);
      try { if (h.cdp) await h.cdp.shot(path.join(SHOTS, `fail-${results.filter((r) => r.status === 'failed').length}.png`)); } catch {}
    }
  };

  try {
    await h.launchSession('main');
    await h.click('#navChat');
    await sleep(300);
    await H.waitToastGone(h);

    // F1 网页助手内置卡与欢迎语
    await check('F1 网页助手内置卡/欢迎语/建议问题已展示搜索、读正文、总结、页内检索能力', async () => {
      await switchAgentViaMenu(h, 'browser-pilot');
      const v = await h.cdp.eval(`(() => ({ title: (document.getElementById('emptyTitle') || {}).textContent || '', cards: Array.from(document.querySelectorAll('#suggestGrid .suggest-card')).map((x) => (x.textContent || '').replace(/\\s+/g, ' ').trim()), placeholder: document.getElementById('input').placeholder, chip: (document.getElementById('btnAgentChip') || {}).textContent || '' }))()`);
      assert(v.chip.includes('网页助手'), v.chip);
      assert(/搜索/.test(v.title) && /总结|网页/.test(v.title), `欢迎语应说明搜索/总结能力：${v.title}`);
      assert(v.cards.some((x) => /搜索/.test(x)) && v.cards.some((x) => /总结/.test(x)), `建议问题应包含搜索与总结：${JSON.stringify(v.cards)}`);
      assert(!v.cards.some((x) => /查看模板/.test(x)), `不应再只推荐提交表单模板：${JSON.stringify(v.cards)}`);
      assert(/搜索|总结/.test(v.placeholder), `输入提示应展示自然语言用法：${v.placeholder}`);
      await h.cdp.shot(path.join(SHOTS, '01-web-agent-welcome.png'));
      return v;
    });

    // F1.5 模型医生：目录只有正常模型时泛问「为什么加载报错？」→ 给出体检通过/全库体检，不把正常模型误报为运行失败
    await check('F1.5 模型医生：目录只有正常模型时泛问「为什么加载报错？」→ 体检通过/全库体检，不把正常模型误报为运行失败', async () => {
      await switchAgentViaMenu(h, 'model-doctor');
      await sendToolTurn(h, '为什么我的模型加载报错？');
      const op = await waitForNode(() => latestOp(lp(), (x) => x.tool === 'model-doctor' && x.status === 'verified' && (x.args.action === 'scan' || (x.args.action === 'diagnose' && x.result && x.result.severity === 'ok'))), 6000, '泛问报错时得到 scan 或 ok 级 diagnose');
      const v = await h.cdp.eval(`(() => { const cards = Array.from(document.querySelectorAll('#msgStream .tool-card')); const c = cards[cards.length - 1]; const d = c.querySelector('.diag-card'); return { hasScan: !!c.querySelector('.scan-list'), diagCls: d ? d.className : '', hasDiagError: !!c.querySelector('.diag-card.is-error'), errors: c.querySelectorAll('.scan-row.is-error').length, rows: c.querySelectorAll('.scan-row').length, text: (c.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 260) }; })()`);
      assert.strictEqual(v.hasDiagError, false, `不应把正常模型误报为诊断失败：${v.text}`);
      assert(/体检通过|体检完成|体检了/.test(v.text) && !/运行时加载\/推理失败|无法直接运行/.test(v.text), `应给出正常的体检结论：${v.text}`);
      assert(v.hasScan || /is-ok/.test(v.diagCls), `应返回体检卡或通过级诊断卡：${JSON.stringify(v)}`);
      if (v.hasScan) assert.strictEqual(v.errors, 0, `正常模型目录体检不应有错误：${v.text}`);
      const errDiags = Object.values(readLedger(lp()).operations || {}).filter((x) => x.tool === 'model-doctor' && x.args && x.args.action === 'diagnose' && x.result && x.result.severity === 'error');
      assert.strictEqual(errDiags.length, 0, '不应产生 error 级 diagnose 账本记录');
      await h.cdp.shot(path.join(SHOTS, '01b-doctor-generic-error-question.png'));
      return { operationId: op.operationId, action: op.args.action, severity: op.result && op.result.severity, rows: v.rows, hasScan: v.hasScan, text: v.text.slice(0, 140) };
    });

    // 现在放入损坏文件，进入 F2（真实文件：2 个正常 GGUF + 1 个损坏文件）
    fs.writeFileSync(brokenPath, Buffer.concat([Buffer.from('NOTGGUF-BROKEN-\n', 'ascii'), Buffer.alloc(12000, 0x5a)]));

    // F2 模型医生全库体检（真实文件：2 个 harness GGUF + 1 个损坏文件）
    await check('F2 模型医生 UI 全库体检 → 扫描卡渲染真实文件（含损坏文件）→ 账本 verified', async () => {
      await sendToolTurn(h, '帮我体检整个模型目录');
      const op = await waitForNode(() => latestOp(lp(), (x) => x.tool === 'model-doctor' && x.args.action === 'scan' && x.status === 'verified'), 6000, 'model-doctor scan verified');
      const card = await h.cdp.eval(`(() => { const cards = Array.from(document.querySelectorAll('#msgStream .tool-card')); const c = cards[cards.length - 1]; return { rows: Array.from(c.querySelectorAll('.scan-row')).map((r) => ({ cls: r.className, text: (r.textContent || '').replace(/\\s+/g, ' ').trim(), btn: (r.querySelector('button') || {}).textContent || '' })), text: (c.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 260) }; })()`);
      assert(card.rows.length >= 3, `应扫描出至少 3 个模型文件：${JSON.stringify(card.rows)}`);
      assert(card.rows.some((r) => r.text.includes(BROKEN_FILE) && /is-error/.test(r.cls) && /看根因\/换模型/.test(r.btn)), `损坏文件应标红并提供换模型按钮：${JSON.stringify(card.rows)}`);
      assert(card.rows.some((r) => r.text.includes('VisModel.gguf')) && card.rows.some((r) => r.text.includes('TextModel.gguf')), '应列出目录中的真实 GGUF 文件');
      await h.cdp.shot(path.join(SHOTS, '02-doctor-scan.png'));
      return { operationId: op.operationId, rows: card.rows.map((r) => r.text) };
    });

    // F3 扫描卡 → 诊断弹窗
    await check('F3 模型医生：点击扫描卡「看根因/换模型」→ 诊断弹窗展示损坏文件根因与建议', async () => {
      const r = await h.cdp.eval(`(() => { const rows = Array.from(document.querySelectorAll('#msgStream .scan-row.is-error')); const row = rows[rows.length - 1]; if (!row) return 'NO_ROW'; const b = row.querySelector('[data-diag-act="open-report"]'); if (!b) return 'NO_BTN'; b.click(); return 'OK'; })()`);
      assert.strictEqual(r, 'OK');
      await h.cdp.waitFor(`(() => { const m = document.getElementById('diagModal'); return !!m && !m.hidden && !!document.querySelector('#diagModalBody .diag-card.is-error'); })()`, { timeout: 5000, label: '诊断弹窗打开' });
      const v = await h.cdp.eval(`(() => ({ title: (document.getElementById('diagModalTitle') || {}).textContent || '', text: (document.querySelector('#diagModalBody .diag-card') || {}).textContent.replace(/\\s+/g, ' ').trim(), modelId: (document.querySelector('#diagModalBody .diag-card') || { dataset: {} }).dataset.modelId || '' }))()`);
      assert(/broken-model/i.test(v.title + ' ' + v.text), `应展示损坏文件：${JSON.stringify(v)}`);
      assert(v.text.includes('已确认') || v.text.includes('不是') || v.text.includes('GGUF') || v.text.includes('无法'), `应有根因说明：${v.text.slice(0, 200)}`);
      await h.cdp.shot(path.join(SHOTS, '03-doctor-modal.png'));
      await h.click('#btnDiagClose');
      await s(250);
      return v;
    });

    // F4 对话内诊断损坏 GGUF
    await check('F4 模型医生：对话内诊断损坏 GGUF 文件 → 诊断卡（错误级别 + 事实/原因/按钮）→ 账本 diagnose verified', async () => {
      await sendToolTurn(h, `诊断 ${brokenPath}`);
      const op = await waitForNode(() => latestOp(lp(), (x) => x.tool === 'model-doctor' && x.args.action === 'diagnose' && x.status === 'verified'), 6000, 'model-doctor diagnose verified');
      const v = await h.cdp.eval(`(() => { const cards = Array.from(document.querySelectorAll('#msgStream .tool-card')); let c = null; for (let i = cards.length - 1; i >= 0; i--) { if (cards[i].querySelector('.diag-card')) { c = cards[i].querySelector('.diag-card'); break; } } if (!c) return null; return { cls: c.className, modelId: c.dataset.modelId || '', root: c.dataset.rootCause || '', text: (c.textContent || '').replace(/\\s+/g, ' ').trim(), facts: c.querySelectorAll('.dc-fact').length, buttons: Array.from(c.querySelectorAll('[data-diag-act]')).map((b) => ({ act: b.dataset.diagAct, label: b.textContent, q: b.dataset.query || '' })) }; })()`);
      assert(v, '应渲染诊断卡');
      assert(/is-error/.test(v.cls), `损坏文件应为 error 级别：${v.cls}`);
      assert(/broken-model/i.test(v.modelId) && /broken-model/i.test(v.text), `应指向损坏文件：${JSON.stringify(v).slice(0, 300)}`);
      assert(v.facts >= 1, '应展示检测到的事实');
      assert(v.buttons.some((b) => b.act === 'open-online-search'), `应提供去下载替代模型按钮：${JSON.stringify(v.buttons)}`);
      await h.cdp.shot(path.join(SHOTS, '04-doctor-diagnose-chat.png'));
      return { operationId: op.operationId, verdictText: v.text.slice(0, 180), buttons: v.buttons.map((b) => b.label), facts: v.facts };
    });

    // F5 诊断卡「去下载替代模型」→ 真实在线模型搜索
    await check('F5 模型医生：点击「一键去下载兼容替代模型」→ 跳到在线模型库并真实搜索（hf-mirror）不报错', async () => {
      const clicked = await h.cdp.eval(`(() => { const bs = Array.from(document.querySelectorAll('#msgStream [data-diag-act="open-online-search"]')); const b = bs[bs.length - 1]; if (!b) return 'NO_BTN'; b.click(); return JSON.stringify({ q: b.dataset.query || '', label: b.textContent || '' }); })()`);
      assert(clicked !== 'NO_BTN', '找不到替代模型按钮');
      const btn = JSON.parse(clicked);
      await h.cdp.waitFor(`document.body.dataset.view === 'models'`, { timeout: 4000, label: '切到模型中心' });
      await h.cdp.waitFor(`(() => { const r = document.getElementById('hfResults'); return !!r && r.getAttribute('aria-busy') !== 'true' && r.children.length > 0; })()`, { timeout: 45000, interval: 250, label: '在线搜索返回' });
      const v = await h.cdp.eval(`(() => { const r = document.getElementById('hfResults'); return { q: (document.getElementById('hfSearchInput') || {}).value || '', cards: r.querySelectorAll('.hf-card').length, error: !!r.querySelector('.hf-empty-state.is-error'), text: (r.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 200) }; })()`);
      assert.strictEqual(v.error, false, `在线搜索不应报错：${JSON.stringify(v)}`);
      assert(v.cards >= 1, `损坏文件改用通用量化关键词后应返回真实替代模型结果：${JSON.stringify(v)}`);
      await h.cdp.shot(path.join(SHOTS, '05-doctor-replacement-search.png'));
      await h.click('#navChat');
      await sleep(350);
      return { button: btn, query: v.q, cards: v.cards }; 
    });

    // F6 模型猎手真实推荐
    await check('F6 模型猎手：真实 hf-mirror 推荐 → 推荐卡渲染 + 账本 recommend verified + 标明国内镜像', async () => {
      await switchAgentViaMenu(h, 'model-scout');
      await sendToolTurn(h, '推荐适合我 8G 显卡的轻量 Qwen GGUF 模型', { timeout: 90000 });
      const op = await waitForNode(() => latestOp(lp(), (x) => x.tool === 'hf-search' && x.args.action === 'recommend' && x.status === 'verified'), 6000, 'hf-search recommend verified');
      assert.strictEqual(op.args.action, 'recommend');
      const v = await h.cdp.eval(`(() => { const cards = Array.from(document.querySelectorAll('#msgStream .tool-card')); const c = cards[cards.length - 1]; return { cards: Array.from(c.querySelectorAll('.hf-card')).map((x) => (x.querySelector('.hf-card-name') || {}).textContent || ''), summary: ((c.previousElementSibling && c.previousElementSibling.textContent) || '').replace(/\\s+/g, ' ').trim(), text: (c.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 360) }; })()`);
      assert(v.cards.length >= 1, `应渲染推荐模型卡：${JSON.stringify(v)}`);
      assert(/Qwen/i.test(v.cards.join(' ')), `模型卡应为 Qwen 相关结果：${JSON.stringify(v.cards)}`);
      const sum = await h.cdp.eval(`(() => { const ss = Array.from(document.querySelectorAll('#msgStream .msg-assistant')); const last = ss[ss.length - 1]; return (last.textContent || '').replace(/\\s+/g, ' ').trim(); })()`);
      assert(/hf-mirror|国内镜像|Hugging Face/.test(sum), `摘要应说明数据源：${sum.slice(0, 240)}`);
      await h.cdp.shot(path.join(SHOTS, '06-scout-recommend.png'));
      return { operationId: op.operationId, cards: v.cards, source: (op.result && op.result.base) || '' };
    });

    // F7 仓库详情 + 完整量化弹窗
    await check('F7 模型猎手：真实 hf-mirror 仓库详情 → 量化卡列出真实文件 + 打开「完整量化与配件选择」弹窗', async () => {
      let op = null;
      let tries = 0;
      for (; !op && tries < 3; tries++) {
        if (tries > 0) await sleep(4500); // 真实镜像公共限流（HTTP 429）时按 UI 提示等待后重试
        await sendToolTurn(h, `看看 ${TINY_REPO} 的详情`, { timeout: 45000 });
        op = await waitForNode(() => latestOp(lp(), (x) => x.tool === 'hf-search' && x.args.action === 'detail' && x.args.repoId === TINY_REPO && x.status === 'verified'), 1800, 'hf-search detail verified').catch(() => null);
      }
      assert(op, `3 次尝试后仍未成功读取真实仓库详情（请检查镜像限流/网络）：${tries} 次`);
      const v = await h.cdp.eval(`(() => { const cards = Array.from(document.querySelectorAll('#msgStream .tool-card')); const c = cards[cards.length - 1]; return { rows: Array.from(c.querySelectorAll('.tc-quant-row')).map((r) => (r.textContent || '').replace(/\\s+/g, ' ').trim()), btns: Array.from(c.querySelectorAll('[data-hf-act]')).map((b) => ({ act: b.dataset.hfAct, label: b.textContent, repo: b.dataset.repo || '' })) }; })()`);
      assert(v.rows.some((r) => r.includes(TINY_FILE) && /1\.1|1\.2/.test(r)), `量化卡应包含推荐小文件 ${TINY_FILE}：${JSON.stringify(v.rows)}`);
      assert(v.btns.some((b) => b.act === 'quick-dl' && /推荐/.test(b.label)), '应有「一键下载（推荐）」按钮');
      const r = await h.cdp.eval(`(() => { const bs = Array.from(document.querySelectorAll('#msgStream .tool-card [data-hf-act="detail"]')); const b = bs[bs.length - 1]; if (!b) return 'NO_BTN'; b.click(); return 'OK'; })()`);
      assert.strictEqual(r, 'OK');
      await h.cdp.waitFor(`(() => { const m = document.getElementById('repoModal'); return !!m && !m.hidden && (document.getElementById('repoModalBody') || {}).textContent.length > 10; })()`, { timeout: 6000, label: '仓库量化弹窗打开' });
      const modal = await h.cdp.eval(`(() => ({ text: ((document.getElementById('repoModalBody') || {}).textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 320), btn: (document.getElementById('btnRepoDownload') || {}).textContent || '', dlDisabled: !!(document.getElementById('btnRepoDownload') || {}).disabled }))()`);
      assert(modal.text.includes(TINY_FILE) || modal.text.includes('260k'), `弹窗应列出可选量化：${JSON.stringify(modal)}`);
      await h.cdp.shot(path.join(SHOTS, '07-scout-repo-modal.png'));
      await h.click('#btnRepoCloseX');
      await waitForNode(() => h.cdp.eval(`(() => { const m = document.getElementById('repoModal'); return !m || m.hidden; })()`), 3000, '量化弹窗关闭');
      return { operationId: op.operationId, tries, rows: v.rows.length, modalText: modal.text.slice(0, 160) };
    });

    // F8 对话内下载 → 审批卡 awaiting，未写入磁盘
    let op1 = null;
    await check('F8 模型猎手：对话内下载真实仓库 → 审批卡 awaiting；批准前不出现目标文件', async () => {
      const fp = path.join(h.modelsDir, REAL_FILE);
      assert.strictEqual(fs.existsSync(fp), false, '下载前目标文件不应存在');
      let tries = 0;
      for (; !op1 && tries < 3; tries++) {
        if (tries > 0) await sleep(4500); // 真实镜像 429 限流时等待重试
        await sendToolTurn(h, REAL_DL_TURN, { timeout: 45000 });
        op1 = await waitForNode(() => latestOp(lp(), (x) => x.tool === 'hf-download' && x.args.repoId === REAL_REPO && x.status === 'awaiting-approval'), 2500, 'hf-download awaiting-approval（真实仓库）').catch(() => null);
      }
      assert(op1, '3 次尝试后仍未能对真实仓库发起下载审批');
      assert.strictEqual(op1.attempts.length, 0, '审批前不得派发 attempt');
      assert.strictEqual(op1.approvals.length, 1);
      assert.strictEqual(op1.approvals[0].status, 'pending');
      assert.deepStrictEqual(op1.args.files, [{ path: REAL_FILE_PATH, size: REAL_SIZE }], `应选中推荐的小文件：${JSON.stringify(op1.args.files)}`);
      assert.strictEqual(fs.existsSync(fp), false, '点击前不得有目标文件');
      const view = await waitCardPhase(h, op1.operationId, 'awaiting', 6000, '真实下载审批卡 awaiting');
      assert(view.text.includes('开始下载模型文件'), view.text.slice(0, 160));
      assert(view.buttons.some((b) => b.act === 'approve' && b.label === '批准并下载' && !b.disabled), JSON.stringify(view.buttons));
      await h.cdp.shot(path.join(SHOTS, '08-scout-approval-awaiting.png'));
      return { operationId: op1.operationId, approvalId: op1.approvals[0].approvalId, files: op1.args.files, timer: view.timer };
    });

    // F9 重启 → 账本恢复入口 → 面板批准 → 真实下载落盘
    await check('F9 重启应用：新对话从账本找回待确认 → 面板批准 → 真实下载 1,185,376B 落盘 + 账本 verified + 入口清零', async () => {
      assert(op1, 'F8 未拿到操作编号');
      await h.closeWindow();
      await sleep(300);
      await h.launchSession('main');
      await sleep(500);
      const st = await waitEntry(h, (p) => !p.entryHidden && p.entryCount === '1' && p.entrySub.includes('待确认 1'), 10000, '重启后恢复入口显示待确认 1');
      assert.strictEqual(st.title, '新对话', `重启后应落在新对话，实际 ${st.title}`);
      assert.strictEqual(await h.cdp.eval(`document.querySelectorAll('.tool-card[data-ap-phase]').length`), 0, '新对话 DOM 无审批卡，条目来自账本');
      const p = await openPanel(h);
      assert.strictEqual(p.open, true);
      assert.strictEqual(p.items.length, 1, JSON.stringify(p.items));
      const it = p.items[0];
      assert.strictEqual(it.kind, 'approval');
      assert.strictEqual(it.op, op1.operationId);
      assert.strictEqual(it.status, 'awaiting-approval');
      assert(it.text.includes('开始下载模型文件') && it.text.includes(REAL_REPO) && it.text.includes(REAL_FILE), it.text.slice(0, 200));
      assert(it.buttons.some((b) => b.act === 'approve' && !b.disabled), JSON.stringify(it.buttons));
      await h.cdp.shot(path.join(SHOTS, '09-recovery-panel-real-pending.png'));
      await clickPanelAct(h, 'approve', op1.operationId);
      const done = await waitForNode(() => { const o = readLedger(lp()).operations[op1.operationId]; return o && o.status === 'verified' ? o : null; }, 30000, '面板批准后账本 verified');
      assert.strictEqual(done.approvals[0].status, 'approved');
      assert.strictEqual(done.attempts.length, 1, '跨重启批准只执行一次');
      assert(done.result && /^hf_/.test(done.result.taskId), `应带 taskId：${JSON.stringify(done.result)}`);
      const fp = path.join(h.modelsDir, REAL_FILE);
      await waitForNode(() => fs.existsSync(fp) && fs.statSync(fp).size === REAL_SIZE, 45000, '真实 GGUF 文件落盘 1,185,376B');
      const buf = fs.readFileSync(fp);
      assert.strictEqual(buf.subarray(0, 4).toString('ascii'), 'GGUF', '真实下载文件应以 GGUF 魔数开头');
      const headSha = sha256(buf);
      await waitEntry(h, (q) => q.entryHidden === true && q.open === true && q.items.length === 0 && q.bodyText.includes('没有待处理操作'), 10000, '批准后面板清空且入口隐藏');
      await h.cdp.shot(path.join(SHOTS, '10-recovery-panel-empty-after-real-download.png'));
      await closePanel(h);
      return { operationId: op1.operationId, taskId: done.result.taskId, bytes: buf.length, sha256: headSha, attempts: done.attempts.length };
    });

    // F10 真实下载文件再体检
    await check('F10 模型医生：对真实下载的 GGUF 再体检 → 扫描包含该文件并生成真实文件诊断卡', async () => {
      await switchAgentViaMenu(h, 'model-doctor');
      await sendToolTurn(h, '帮我体检整个模型目录');
      const scanOp = await waitForNode(() => latestOp(lp(), (x) => x.tool === 'model-doctor' && x.args.action === 'scan' && x.status === 'verified'), 6000, '二次 scan verified');
      const scanRows = await h.cdp.eval(`(() => { const cards = Array.from(document.querySelectorAll('#msgStream .tool-card')); const c = cards[cards.length - 1]; return Array.from(c.querySelectorAll('.scan-row')).map((r) => ({ cls: r.className, text: (r.textContent || '').replace(/\\s+/g, ' ').trim() })); })()`);
      const tinyRow = scanRows.find((r) => r.text.includes(REAL_FILE));
      assert(tinyRow, `扫描卡应包含真实下载文件 ${REAL_FILE}：${JSON.stringify(scanRows)}`);
      await h.cdp.shot(path.join(SHOTS, '11-doctor-scan-with-real-gguf.png'));
      await sendToolTurn(h, `诊断 ${REAL_FILE}`);
      const diagOp = await waitForNode(() => latestOp(lp(), (x) => x.tool === 'model-doctor' && x.args.action === 'diagnose' && x.status === 'verified'), 6000, '真实文件 diagnose verified');
      const diag = await h.cdp.eval(`(() => { const cards = Array.from(document.querySelectorAll('#msgStream .tool-card')); let c = null; for (let i = cards.length - 1; i >= 0; i--) { if (cards[i].querySelector('.diag-card')) { c = cards[i].querySelector('.diag-card'); break; } } if (!c) return null; return { cls: c.className, modelId: c.dataset.modelId || '', root: c.dataset.rootCause || '', text: (c.textContent || '').replace(/\\s+/g, ' ').trim(), facts: c.querySelectorAll('.dc-fact').length, buttons: Array.from(c.querySelectorAll('[data-diag-act]')).map((b) => ({ act: b.dataset.diagAct, label: b.textContent })) }; })()`);
      assert(diag, '应渲染真实文件诊断卡');
      assert(diag.text.includes(REAL_FILE) || /stories260k/i.test(diag.modelId + diag.text), `诊断卡应指向真实文件：${JSON.stringify(diag).slice(0, 280)}`);
      assert(diag.facts >= 1, '应展示真实文件事实');
      await h.cdp.shot(path.join(SHOTS, '12-doctor-diagnose-real-gguf.png'));
      return { scanOp: scanOp.operationId, diagOp: diagOp.operationId, scanRow: tinyRow.text, diagClass: diag.cls, rootCause: diag.root, diagText: diag.text.slice(0, 220), buttons: diag.buttons.map((b) => b.label) };
    });

    // F11 不存在的模型 → 不顶替诊断
    await check('F11 模型医生：诊断本地不存在的模型 → 明确提示未找到，不产生诊断记录，不拿第一个模型顶替', async () => {
      const before = Object.values(readLedger(lp()).operations || {}).filter((x) => x.tool === 'model-doctor' && x.args && x.args.action === 'diagnose').length;
      await sendToolTurn(h, '诊断 Qwen4-35B-A3B-PLE-Q4');
      const v = await h.cdp.eval(`(() => { const cards = Array.from(document.querySelectorAll('#msgStream .tool-card')); const c = cards[cards.length - 1]; return { text: (c.textContent || '').replace(/\\s+/g, ' ').trim(), hasDiag: !!c.querySelector('.diag-card'), hasErr: !!c.querySelector('.tc-error-text') }; })()`);
      assert.strictEqual(v.hasDiag, false, `不应渲染无关模型的诊断卡：${v.text.slice(0, 200)}`);
      assert.strictEqual(v.hasErr, true, `应渲染明确错误提示：${v.text.slice(0, 200)}`);
      assert(v.text.includes('没有找到') && v.text.includes('Qwen4-35B-A3B-PLE-Q4'), `应提示未找到该模型：${v.text.slice(0, 200)}`);
      const after = Object.values(readLedger(lp()).operations || {}).filter((x) => x.tool === 'model-doctor' && x.args && x.args.action === 'diagnose').length;
      assert.strictEqual(after, before, '不应新增 diagnose 账本记录');
      await h.cdp.shot(path.join(SHOTS, '13-doctor-missing-model.png'));
      return { message: v.text.slice(0, 180), diagnoseOpsBefore: before, diagnoseOpsAfter: after };
    });
  } catch (e) {
    results.push({ name: 'harness', status: 'failed', durationMs: 0, detail: e && e.stack ? e.stack : String(e) });
    console.error('HARNESS FAIL', e);
  } finally {
    try { await h.closeWindow(); } catch {}
    try { fs.rmSync(h.base, { recursive: true, force: true }); } catch {}
    if (server) try { server.close(); } catch {}
  }

  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.filter((r) => r.status === 'failed').length;
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify({ suite: 'v4.7.0 other-features real audit E2E', at: new Date().toISOString(), env: { electron: H.ELECTRON_BIN, mirror: MIRROR, detailRepo: TINY_REPO, detailFile: TINY_FILE, downloadRepo: REAL_REPO, downloadPath: REAL_FILE_PATH, downloadSize: REAL_SIZE }, passed, failed, total: results.length, shotsDir: SHOTS, tests: results }, null, 2), 'utf8');
  console.log(`\nRESULT passed=${passed} failed=${failed} total=${results.length} out=${OUT_FILE}`);
  process.exit(failed ? 1 : 0);
}

// 小工具：等待（与 harness sleep 保持一致）
const s = (ms) => sleep(ms);

main();
