'use strict';
/**
 * v3.2 T1-6 全量回归批跑器：逐个执行隔离测试，保留原始日志与汇总。
 * 运行：
 *   node scripts/run-v32-regression.js                 # 跑全部
 *   node scripts/run-v32-regression.js --only=a,b      # 只跑指定套件（结果合并进同一汇总）
 * 产物：qa-results/v3.2/t1-6/regression-summary.json 与 logs/<name>.log
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const REPO = path.resolve(ROOT, '..');
const OUT = path.join(REPO, 'qa-results', 'v3.2', 't1-6');
const LOG_DIR = path.join(OUT, 'logs');
const SUMMARY = path.join(OUT, 'regression-summary.json');

const SUITES = [
  { name: 'smoke-isolated', args: ['scripts/test-smoke-isolated-v32.js'], group: 'A' },
  { name: 'unit-chat-core', args: ['scripts/test-chat-core.js'], group: 'A' },
  { name: 'unit-thinking-v32', args: ['scripts/test-thinking-v32.js'], group: 'A' },
  { name: 'unit-agent-core', args: ['scripts/test-agent-core.js'], group: 'A' },
  { name: 'unit-prompt-studio', args: ['scripts/test-prompt-studio.js'], group: 'A' },
  { name: 'unit-model-doctor', args: ['scripts/test-model-doctor.js'], group: 'A' },
  { name: 'unit-hf-service', args: ['scripts/test-hf-service.js'], group: 'A' },
  { name: 'unit-formal-v313', args: ['scripts/test-unit-formal-v313.js'], group: 'A' },
  { name: 't1-1-thinking-mock', args: ['scripts/test-e2e-thinking-v32.js'], group: 'B' },
  { name: 't1-2-speed-mock', args: ['scripts/test-e2e-speed-v32.js'], group: 'B' },
  { name: 't1-3-context-mock', args: ['scripts/test-e2e-context-v32.js'], group: 'B' },
  { name: 't1-4-repo-modal-mock', args: ['scripts/test-e2e-repo-modal-v32.js'], group: 'B' },
  { name: 't1-5-layout-mock', args: ['scripts/test-e2e-layout-v32.js'], group: 'B' },
  { name: 'v312-agents', args: ['scripts/test-e2e-v312.js', 'agents', '--tag=t16-reg'], group: 'C' },
  { name: 'v312-ime', args: ['scripts/test-e2e-v312.js', 'ime', '--tag=t16-reg'], group: 'C' },
  { name: 'v312-doctor', args: ['scripts/test-e2e-v312.js', 'doctor', '--tag=t16-reg'], group: 'C' },
  { name: 'v312-hf', args: ['scripts/test-e2e-v312.js', 'hf', '--tag=t16-reg'], group: 'C' },
  { name: 'v313-ui-chat-persist', args: ['scripts/test-e2e-v313.js', 'ui,chat,agentsPersist', '--tag=t16-reg'], group: 'C' }
];

function main() {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  let summary = { generatedAt: new Date().toISOString(), suites: [] };
  if (fs.existsSync(SUMMARY)) {
    try { summary = JSON.parse(fs.readFileSync(SUMMARY, 'utf8')); } catch {}
  }
  const onlyArg = process.argv.find((a) => a.startsWith('--only='));
  const only = onlyArg ? onlyArg.slice('--only='.length).split(',').map((s) => s.trim()).filter(Boolean) : null;
  const selected = only ? SUITES.filter((s) => only.includes(s.name) || only.includes(s.group) || only.includes(s.group.toLowerCase())) : SUITES;
  if (!selected.length) { console.error('没有匹配的套件'); process.exit(2); }
  for (const s of selected) {
    const startedAt = new Date().toISOString();
    const t0 = Date.now();
    const r = spawnSync(process.execPath, s.args, { cwd: ROOT, encoding: 'utf8', timeout: 240000, maxBuffer: 32 * 1024 * 1024 });
    const durationMs = Date.now() - t0;
    const stdout = r.stdout || '';
    const stderr = r.stderr || '';
    const logFile = path.join(LOG_DIR, `${s.name}.log`);
    fs.writeFileSync(logFile, `$ node ${s.args.join(' ')}\n[exit=${r.status} signal=${r.signal || ''} duration=${durationMs}ms]\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}\n`, 'utf8');
    const tail = (stdout + (stderr ? `\n[stderr]\n${stderr}` : '')).split(/\r?\n/).filter(Boolean).slice(-14).join('\n');
    const entry = {
      name: s.name, group: s.group, cmd: `node ${s.args.join(' ')}`,
      exitCode: r.status, signal: r.signal || null, durationMs, startedAt,
      logFile: path.relative(REPO, logFile).replace(/\\/g, '/'), tail
    };
    summary.suites = summary.suites.filter((x) => x.name !== s.name).concat(entry);
    summary.generatedAt = new Date().toISOString();
    fs.writeFileSync(SUMMARY, JSON.stringify(summary, null, 2));
    console.log(`${entry.exitCode === 0 ? 'PASS' : 'FAIL'} ${s.name} (${(durationMs / 1000).toFixed(1)}s) exit=${r.status}${r.signal ? ' signal=' + r.signal : ''}`);
  }
  const names = new Set(summary.suites.map((x) => x.name));
  const missing = SUITES.map((s) => s.name).filter((n) => !names.has(n));
  summary.allRegistered = missing.length === 0;
  summary.allPass = missing.length === 0 && summary.suites.every((x) => x.exitCode === 0);
  summary.missing = missing;
  summary.finishedAt = new Date().toISOString();
  fs.writeFileSync(SUMMARY, JSON.stringify(summary, null, 2));
  const failed = summary.suites.filter((x) => x.exitCode !== 0).map((x) => x.name);
  console.log(`REGRESSION: ${summary.allPass ? 'ALL PASS' : 'FAIL'} | registered=${summary.suites.length}/${SUITES.length} failed=${failed.join(',') || '-'} missing=${missing.join(',') || '-'}`);
  process.exit(failed.length ? 1 : 0);
}
main();