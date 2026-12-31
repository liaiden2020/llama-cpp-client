'use strict';
/**
 * 深 / 浅色主题对比度矩阵（只读，纯 Node，无 Electron）
 *
 * 读取：
 *   亮色：src/renderer/tokens.css 的 :root { --pd-* }
 *   暗色：docs/v4.7.0-theme-dark.proposal.css 的 html[data-theme="dark"] { --pd-* }
 * 计算：WCAG 2.x 相对亮度对比度；文本 ≥4.5:1，UI 边界 / 焦点环 / 图形 ≥3:1；
 *       状态层同时给出 hover/press 与纸面的 ΔRGB（只做可分辨性提示，不设硬阈值）。
 * 输出：
 *   qa-results/v4.7.0/ui-polish/round3b/contrast-matrix.json
 *   qa-results/v4.7.0/ui-polish/round3b/contrast-matrix.md
 *
 * 用法：node scripts/theme-contrast.js [--out=<json>] [--md=<md>]
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const argOut = process.argv.find((a) => a.startsWith('--out='));
const argMd = process.argv.find((a) => a.startsWith('--md='));
const OUT_JSON = argOut ? path.resolve(argOut.slice('--out='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.7.0', 'ui-polish', 'round3b', 'contrast-matrix.json');
const OUT_MD = argMd ? path.resolve(argMd.slice('--md='.length)) : path.resolve(ROOT, '..', 'qa-results', 'v4.7.0', 'ui-polish', 'round3b', 'contrast-matrix.md');
const TOKENS_LIGHT = path.resolve(ROOT, 'src', 'renderer', 'tokens.css');
const TOKENS_DARK = path.resolve(ROOT, 'docs', 'v4.7.0-theme-dark.proposal.css');

function parseVars(block) {
  const out = {};
  const re = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
  let m;
  while ((m = re.exec(block))) out[m[1]] = m[2].replace(/\/\*[\s\S]*?\*\//g, '').trim();
  return out;
}

function readLight() {
  const css = fs.readFileSync(TOKENS_LIGHT, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const m = css.match(/:root\s*\{([\s\S]*?)\}/);
  if (!m) throw new Error('tokens.css 未找到 :root 块');
  return parseVars(m[1]);
}

function readDark() {
  const css = fs.readFileSync(TOKENS_DARK, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const m = css.match(/html\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/);
  if (!m) throw new Error('proposal css 未找到 html[data-theme="dark"] 块');
  return parseVars(m[1]);
}

function parseColor(str) {
  if (!str) return null;
  const s = String(str).trim();
  let m = s.match(/^#([0-9a-f]{3})$/i);
  if (m) return { r: parseInt(m[1][0] + m[1][0], 16), g: parseInt(m[1][1] + m[1][1], 16), b: parseInt(m[1][2] + m[1][2], 16), a: 1 };
  m = s.match(/^#([0-9a-f]{6})([0-9a-f]{2})?$/i);
  if (m) return { r: parseInt(m[1].slice(0, 2), 16), g: parseInt(m[1].slice(2, 4), 16), b: parseInt(m[1].slice(4, 6), 16), a: m[2] ? parseInt(m[2], 16) / 255 : 1 };
  m = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i);
  if (m) return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
  return null;
}

function composite(fg, bg) {
  const a = fg.a + bg.a * (1 - fg.a);
  return { r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a, g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a, b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a, a };
}

function lum(c) {
  const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
}

function ratio(fg, bg) {
  const l1 = lum(fg), l2 = lum(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function deltaRgb(a, b) {
  return Math.round(Math.sqrt((a.r - b.r) ** 2 + (a.g - b.g) ** 2 + (a.b - b.b) ** 2) * 10) / 10;
}

const light = readLight();
const dark = readDark();

// 亮色没有 --pd-cta-*（主 CTA 就是青瓷填充），给出等价映射，便于同一张矩阵对比
const CTA_ALIAS_LIGHT = { '--pd-cta-bg': '--pd-jade', '--pd-cta-bg-hover': '--pd-jade-hover', '--pd-cta-bg-press': '--pd-jade-press', '--pd-cta-ink': '--pd-on-ink' };

function getColor(theme, name) {
  const table = theme === 'dark' ? dark : light;
  const key = theme === 'light' && CTA_ALIAS_LIGHT[name] ? CTA_ALIAS_LIGHT[name] : name;
  const raw = table[key];
  if (raw === undefined) throw new Error(`${theme} 缺少 token ${name}`);
  if (/^var\(/.test(raw)) return getColor(theme, raw.replace(/^var\(\s*(--[a-z0-9-]+)\s*\)$/i, '$1'));
  const c = parseColor(raw);
  if (!c) throw new Error(`无法解析颜色 ${name}=${raw}`);
  return { ...c, raw };
}

// [类型, 前景 token, 背景 token, 阈值, 说明]
const PAIRS = [
  ['text', '--pd-ink', '--pd-bg', 4.5, '主文字 / 页面底'],
  ['text', '--pd-ink', '--pd-surface', 4.5, '主文字 / 纸面'],
  ['text', '--pd-ink', '--pd-surface-2', 4.5, '主文字 / 弱底'],
  ['text', '--pd-ink', '--pd-hover-bg', 4.5, '主文字 / 悬停底'],
  ['text', '--pd-ink', '--pd-press-bg', 4.5, '主文字 / 按压底'],
  ['text', '--pd-ink', '--pd-jade-soft', 4.5, '主文字 / 选中底'],
  ['text', '--pd-ink-2', '--pd-bg', 4.5, '正文 / 页面底'],
  ['text', '--pd-ink-2', '--pd-surface', 4.5, '正文 / 纸面'],
  ['text', '--pd-ink-2', '--pd-surface-2', 4.5, '正文 / 弱底'],
  ['text', '--pd-muted', '--pd-bg', 4.5, '次文字 / 页面底'],
  ['text', '--pd-muted', '--pd-surface', 4.5, '次文字 / 纸面'],
  ['text', '--pd-muted', '--pd-surface-2', 4.5, '次文字 / 弱底'],
  ['text', '--pd-dim', '--pd-bg', 4.5, '辅助文字 / 页面底'],
  ['text', '--pd-dim', '--pd-surface', 4.5, '辅助文字 / 纸面'],
  ['text', '--pd-dim', '--pd-surface-2', 4.5, '辅助文字 / 弱底'],
  ['text', '--pd-jade', '--pd-bg', 4.5, '青瓷强调文字 / 页面底'],
  ['text', '--pd-jade', '--pd-surface', 4.5, '青瓷强调文字 / 纸面'],
  ['text', '--pd-jade-deep', '--pd-jade-soft', 4.5, '选中态文字 / 选中底'],
  ['text', '--pd-jade-deep', '--pd-surface', 4.5, '强调深字 / 纸面'],
  ['text', '--pd-warn', '--pd-surface', 4.5, '警告文字 / 纸面'],
  ['text', '--pd-warn', '--pd-warn-bg', 4.5, '警告文字 / 警告底'],
  ['text', '--pd-bad', '--pd-surface', 4.5, '错误文字 / 纸面'],
  ['text', '--pd-bad', '--pd-bad-bg', 4.5, '错误文字 / 错误底'],
  ['text', '--pd-clay', '--pd-surface', 4.5, '暖色提示 / 纸面'],
  ['text', '--pd-on-ink', '--pd-ink', 4.5, '反白控件文字 / ink 填充底'],
  ['text', '--pd-cta-ink', '--pd-cta-bg', 4.5, '主 CTA 文字 / CTA 底'],
  ['text', '--pd-cta-ink', '--pd-cta-bg-hover', 4.5, '主 CTA 文字 / CTA 悬停底'],
  ['text', '--pd-cta-ink', '--pd-cta-bg-press', 4.5, '主 CTA 文字 / CTA 按压底'],
  ['text', '--pd-cta-ink', '--pd-jade', 4.5, '成功标记深字 / 青瓷底'],
  ['ui', '--pd-line-field', '--pd-surface', 3.0, '表单边界 / 纸面'],
  ['ui', '--pd-line-field', '--pd-surface-2', 3.0, '表单边界 / 弱底（输入框实际落在纸面或弱底；不带进页面底）'],
  ['ui', '--pd-switch-off', '--pd-surface', 3.0, '开关关闭轨道 / 纸面'],
  ['ui', '--pd-switch-off-hover', '--pd-surface', 3.0, '开关关闭悬停轨道 / 纸面'],
  ['ui', '--pd-focus-ring', '--pd-bg', 3.0, '焦点环 / 页面底'],
  ['ui', '--pd-focus-ring', '--pd-surface', 3.0, '焦点环 / 纸面'],
  ['ui', '--pd-focus-ring', '--pd-surface-2', 3.0, '焦点环 / 弱底'],
  ['ui', '--pd-focus-ring', '--pd-jade-soft', 3.0, '焦点环 / 选中底'],
  ['ui', '--pd-focus-ring', '--pd-hover-bg', 3.0, '焦点环 / 悬停底'],
  ['ui', '--pd-cta-bg', '--pd-bg', 3.0, '主 CTA 底 / 页面底（控件可辨）'],
  ['ui', '--pd-line-2', '--pd-surface', 1.5, '次级描边 / 纸面（装饰级，仅记录）']
];

const results = [];
for (const theme of ['light', 'dark']) {
  for (const [kind, fgName, bgName, threshold, note] of PAIRS) {
    let fg, bg;
    try { fg = getColor(theme, fgName); bg = getColor(theme, bgName); } catch (e) { results.push({ theme, kind, fg: fgName, bg: bgName, threshold, note, error: e.message, pass: false }); continue; }
    const fgFlat = fg.a < 1 ? composite(fg, bg) : fg;
    const r = ratio(fgFlat, bg);
    results.push({ theme, kind, fg: fgName, bg: bgName, fgHex: fg.raw, bgHex: bg.raw, ratio: Math.round(r * 100) / 100, threshold, pass: r >= threshold, note });
  }
}

// 状态层可分辨性（ΔRGB：纸面 → 悬停 → 按压；以及 选中底 → 选中悬停）
const deltas = [];
for (const theme of ['light', 'dark']) {
  const surf = getColor(theme, '--pd-surface'), hov = getColor(theme, '--pd-hover-bg'), prs = getColor(theme, '--pd-press-bg');
  const soft = getColor(theme, '--pd-jade-soft'), shov = getColor(theme, '--pd-jade-soft-hover'), spr = getColor(theme, '--pd-jade-soft-press');
  deltas.push({ theme, label: '纸面 → 悬停底', delta: deltaRgb(surf, hov) });
  deltas.push({ theme, label: '悬停底 → 按压底', delta: deltaRgb(hov, prs) });
  deltas.push({ theme, label: '选中底 → 选中悬停', delta: deltaRgb(soft, shov) });
  deltas.push({ theme, label: '选中悬停 → 选中按压', delta: deltaRgb(shov, spr) });
}

function matrixMd(theme) {
  const rows = results.filter((r) => r.theme === theme);
  const fail = rows.filter((r) => !r.pass).length;
  const head = `### ${theme === 'light' ? '亮色主题（tokens.css）' : '深色主题（推演稿）'} · 共 ${rows.length} 对，不达标 ${fail} 对\n\n| 类型 | 前景 | 背景 | 对比度 | 阈值 | 结果 | 说明 |\n|---|---|---|---|---|---|---|\n`;
  const body = rows.map((r) => {
    if (r.error) return `| ${r.kind} | \`${r.fg}\` | \`${r.bg}\` | — | ${r.threshold}:1 | FAIL | ${r.note}（${r.error}） |`;
    const cell = `${r.fgHex} on ${r.bgHex}`;
    return `| ${r.kind} | \`${r.fg}\` | \`${r.bg}\` | **${r.ratio.toFixed(2)}:1**（${cell}） | ${r.threshold}:1 | ${r.pass ? 'PASS' : '**FAIL**'} | ${r.note} |`;
  }).join('\n');
  return head + body + '\n';
}

const summary = { at: new Date().toISOString(), light: {}, dark: {} };
for (const theme of ['light', 'dark']) {
  const rows = results.filter((r) => r.theme === theme);
  summary[theme] = {
    total: rows.length,
    passed: rows.filter((r) => r.pass).length,
    failed: rows.filter((r) => !r.pass).length,
    minText: Math.min(...rows.filter((r) => r.kind === 'text' && r.ratio).map((r) => r.ratio)),
    minUi: Math.min(...rows.filter((r) => r.kind === 'ui' && r.ratio !== undefined && r.note.indexOf('装饰级') < 0).map((r) => r.ratio))
  };
}

const md = [
  '# 深浅色对比度矩阵（scripts/theme-contrast.js 自动生成）',
  '',
  `生成时间：${summary.at}`,
  '',
  '| 主题 | 校验对 | 通过 | 不达标 | 文本最小对比度 | UI 边界/焦点环最小对比度 |',
  '|---|---|---|---|---|---|',
  `| 亮色 | ${summary.light.total} | ${summary.light.passed} | ${summary.light.failed} | ${summary.light.minText.toFixed(2)}:1 | ${summary.light.minUi.toFixed(2)}:1 |`,
  `| 深色 | ${summary.dark.total} | ${summary.dark.passed} | ${summary.dark.failed} | ${summary.dark.minText.toFixed(2)}:1 | ${summary.dark.minUi.toFixed(2)}:1 |`,
  '',
  matrixMd('light'),
  matrixMd('dark'),
  '### 状态层可分辨性（ΔRGB，参考值）\n',
  '| 主题 | 转换 | ΔRGB |',
  '|---|---|---|',
  ...deltas.map((d) => `| ${d.theme === 'light' ? '亮色' : '深色'} | ${d.label} | ${d.delta} |`),
  ''
].join('\n');

fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
fs.mkdirSync(path.dirname(OUT_MD), { recursive: true });
fs.writeFileSync(OUT_JSON, JSON.stringify({ summary, results, deltas }, null, 2), 'utf8');
fs.writeFileSync(OUT_MD, md, 'utf8');

for (const theme of ['light', 'dark']) {
  const s = summary[theme];
  console.log(`[theme-contrast] ${theme}: ${s.passed}/${s.total} pass, fail=${s.failed}, minText=${s.minText.toFixed(2)}, minUi=${s.minUi.toFixed(2)}`);
  for (const r of results.filter((x) => x.theme === theme && !x.pass)) console.log(`   FAIL ${r.kind} ${r.fg} on ${r.bg}: ${r.ratio === undefined ? r.error : r.ratio.toFixed(2) + ':1 (need ' + r.threshold + ':1)'}`);
}
console.log(`[theme-contrast] → ${OUT_MD}`);
process.exit(summary.light.failed + summary.dark.failed > 0 ? 1 : 0);
