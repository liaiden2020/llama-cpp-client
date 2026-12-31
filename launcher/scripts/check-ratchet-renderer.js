'use strict';
/**
 * v4.8.0 P5f 防回流棘轮 ②：渲染层边界
 * - src/renderer/app.js ≤ 600 行（架构目标）且不超过当前快照基线（只减不增）
 * - src/renderer/features/*.js 每个既有文件行数不超过快照上限；新增 feature 文件不受限
 * - 每个 features/*.js 必须通过 LT.registerFeature 注册（禁止游离业务脚本）
 * - index.html 必须按 kernel.js → features/*.js → app.js 顺序加载
 * 注意：这是非硬 CI 的棘轮检查，纳入 `npm run test:unit`；确需增行须显式上调快照并说明理由。
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const RENDERER = path.join(ROOT, 'src', 'renderer');
const FEATURES_DIR = path.join(RENDERER, 'features');
const APP = path.join(RENDERER, 'app.js');
const INDEX = path.join(RENDERER, 'index.html');

const APP_TARGET_LINES = 600;
const APP_SNAPSHOT_LINES = 12;
const FEATURE_CEILINGS = {
  'agents.js': 915,
  'chat.js': 7966,
  'engine.js': 603,
  'input.js': 1069,
  'media.js': 1201,
  'models.js': 1166,
  'orchestrator.js': 2588,
  'settings.js': 812,
  'shell.js': 598
};

const failures = [];
const notes = [];

function countLines(file) {
  const text = fs.readFileSync(file, 'utf8');
  return text.split(/\r?\n/).length - (text.endsWith('\n') || text.endsWith('\r\n') ? 1 : 0);
}

// ① app.js 行数：架构目标 + 只减不增棘轮
const appLines = countLines(APP);
if (appLines > APP_TARGET_LINES) {
  failures.push(`src/renderer/app.js 行数 ${appLines} 超过架构目标 ${APP_TARGET_LINES}`);
}
if (appLines > APP_SNAPSHOT_LINES) {
  failures.push(`src/renderer/app.js 行数 ${appLines} 超过棘轮快照 ${APP_SNAPSHOT_LINES}（新 UI 功能请加到 features/*.js）`);
} else {
  notes.push(`app.js ${appLines}/${APP_SNAPSHOT_LINES} 行（目标 ≤${APP_TARGET_LINES}）`);
}

// ② features/*.js 行数快照 + 注册契约
const featureFiles = fs.existsSync(FEATURES_DIR)
  ? fs.readdirSync(FEATURES_DIR).filter((f) => f.endsWith('.js')).sort()
  : [];
if (!featureFiles.length) failures.push('src/renderer/features/ 下没有任何切片文件');
for (const name of featureFiles) {
  const full = path.join(FEATURES_DIR, name);
  const lines = countLines(full);
  const ceiling = FEATURE_CEILINGS[name];
  if (typeof ceiling === 'number' && lines > ceiling) {
    failures.push(`features/${name} 行数 ${lines} 超过棘轮上限 ${ceiling}（确需增行请同步上调脚本快照并说明）`);
  }
  const text = fs.readFileSync(full, 'utf8');
  if (!/LT\s*\.\s*registerFeature\s*\(\s*['"]/.test(text)) {
    failures.push(`features/${name} 未通过 LT.registerFeature 注册（禁止游离业务脚本）`);
  }
}
notes.push(`features 切片 ${featureFiles.length} 个：${featureFiles.join(', ')}`);

// ③ index.html 加载顺序：kernel.js → features/*.js → app.js
const html = fs.readFileSync(INDEX, 'utf8');
const srcs = [...html.matchAll(/<script\s+src="([^"]+)"/g)].map((m) => m[1]);
const kernelIdx = srcs.findIndex((s) => /(?:^|\/)kernel\.js$/.test(s));
const appIdx = srcs.findIndex((s) => /(?:^|\/)app\.js$/.test(s));
let lastFeatureIdx = -1;
for (let i = 0; i < srcs.length; i++) {
  if (/(?:^|\/)features\/[^/]+\.js$/.test(srcs[i])) lastFeatureIdx = i;
}
if (kernelIdx < 0) failures.push('index.html 未加载 kernel.js');
if (appIdx < 0) failures.push('index.html 未加载 app.js');
if (kernelIdx >= 0 && lastFeatureIdx >= 0 && kernelIdx > lastFeatureIdx) {
  failures.push('index.html 中 kernel.js 必须早于 features/*.js 加载');
}
if (lastFeatureIdx >= 0 && appIdx >= 0 && appIdx < lastFeatureIdx) {
  failures.push('index.html 中 app.js 必须晚于所有 features/*.js 加载');
}
for (const name of featureFiles) {
  if (!srcs.some((s) => s.endsWith(`features/${name}`))) {
    failures.push(`index.html 未加载 features/${name}`);
  }
}
if (!failures.length) notes.push('index.html 加载顺序 kernel → features → app 正常');

for (const n of notes) console.log(`[ratchet-renderer] ok  ${n}`);
if (failures.length) {
  for (const f of failures) console.error(`[ratchet-renderer] FAIL ${f}`);
  process.exit(1);
}
console.log('[ratchet-renderer] PASS');
