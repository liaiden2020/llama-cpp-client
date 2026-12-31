'use strict';
/**
 * v4.8.0 P5f 防回流棘轮 ①：主进程边界
 * - src/main.js 不再出现 ipcMain.handle/on 注册（新通道必须放 src/main/ipc/*.js）
 * - ipcMain 注册只允许出现在 src/main/ipc/ 内（grep 兜底，不依赖自觉）
 * - src/main.js 行数只减不增（超过基线需显式改本脚本，且应在评审中说明）
 * 注意：这是非硬 CI 的棘轮检查，纳入 `npm run test:unit`。
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const MAIN = path.join(ROOT, 'src', 'main.js');
const MAIN_DIR = path.join(ROOT, 'src', 'main');
const IPC_DIR = path.join(MAIN_DIR, 'ipc');
const MAIN_LINE_CEILING = 1950;
const REG_RE = /ipcMain\s*\.\s*(?:handle|handleOnce|on|once)\s*\(/g;

const failures = [];
const notes = [];

function walk(dir, out) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, out);
    else if (ent.isFile() && ent.name.endsWith('.js')) out.push(full);
  }
  return out;
}

// ① main.js 行数棘轮
const mainText = fs.readFileSync(MAIN, 'utf8');
const mainLines = mainText.split(/\r?\n/).length - (mainText.endsWith('\n') || mainText.endsWith('\r\n') ? 1 : 0);
if (mainLines > MAIN_LINE_CEILING) {
  failures.push(`src/main.js 行数 ${mainLines} 超过棘轮上限 ${MAIN_LINE_CEILING}（只减不增；新逻辑请放 src/main/ 子模块）`);
} else {
  notes.push(`src/main.js 行数 ${mainLines}/${MAIN_LINE_CEILING}`);
}

// ② main.js 零 IPC 注册
const mainRegs = mainText.match(REG_RE) || [];
if (mainRegs.length > 0) {
  failures.push(`src/main.js 出现 ${mainRegs.length} 处 ipcMain 注册（应迁至 src/main/ipc/*.js）`);
} else {
  notes.push('src/main.js ipcMain.handle/on = 0');
}

// ③ ipcMain 注册只能位于 src/main/ipc/**（main.js 之外的子模块同样受限）
const allowedPrefix = IPC_DIR + path.sep;
const files = fs.existsSync(MAIN_DIR) ? walk(MAIN_DIR, []) : [];
let registrationsInIpc = 0;
for (const file of files) {
  if (file === MAIN) continue;
  const text = fs.readFileSync(file, 'utf8');
  const hits = text.match(REG_RE) || [];
  if (!hits.length) continue;
  if (file.startsWith(allowedPrefix)) {
    registrationsInIpc += hits.length;
  } else {
    failures.push(`${path.relative(ROOT, file)} 出现 ${hits.length} 处 ipcMain 注册（只允许在 src/main/ipc/ 内）`);
  }
}
if (registrationsInIpc === 0) {
  failures.push('src/main/ipc/ 下未发现任何 ipcMain 注册（IPC 层缺失或加载路径被破坏）');
} else {
  notes.push(`src/main/ipc/ 注册数 ${registrationsInIpc}`);
}

for (const n of notes) console.log(`[ratchet-main] ok  ${n}`);
if (failures.length) {
  for (const f of failures) console.error(`[ratchet-main] FAIL ${f}`);
  process.exit(1);
}
console.log('[ratchet-main] PASS');
