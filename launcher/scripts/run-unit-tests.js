'use strict';
/**
 * v4.8.0 P5f：`npm run test:unit` 聚合入口
 * 串行执行：2 条防回流棘轮 + 全部纯 Node 单测（不含 Electron E2E / 真实模型 / 真实网络脚本）。
 * 零依赖，仅用 Node 标准库；任一失败即非零退出并输出该脚本完整日志。
 */
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SCRIPTS = [
  // 防回流棘轮（P5f）
  'check-ratchet-main.js',
  'check-ratchet-renderer.js',
  // 主进程：设置 / IPC / 监督器 / 媒体 / 网络
  'test-settings-store.js',
  'test-ipc-layers.js',
  'test-llama-supervisor.js',
  'test-chat-media-store.js',
  'test-net-http-client.js',
  'test-net-downloader.js',
  // 引擎更新与代理（P3/P4 新增）
  'test-unit-v37-engine-updater.js',
  'test-unit-v38-engine-network.js',
  'test-unit-v39-sources.js',
  'test-unit-v461-system-proxy.js',
  // 共享域（HF / 媒体 / 模型 / 提示词 / 智能体）
  'test-hf-service.js',
  'test-media-gc.js',
  'test-model-doctor.js',
  'test-models-preset.js',
  'test-prompt-studio.js',
  'test-video-sampling.js',
  'test-whisper-runner.js',
  'test-web-assistant.js',
  'test-agent-core.js',
  'test-agent-orchestrator.js',
  'test-orchestrator-writes.js',
  'test-orchestrator-recovery.js',
  'test-orchestrator-wiring.js',
  'test-orchestrator-ledger.js',
  // P7 一键备份 / 恢复
  'test-backup-service.js',
  // P8 模型能力门控 + 多步 Agent 循环内核 + 引擎后端描述符
  'test-engine-backends.js',
  'test-model-capabilities.js',
  'test-agent-loop-core.js',
  'test-orchestrator-browser.js',
  // 会话/输入/恢复/技能/主题兼容单测
  'test-chat-core.js',
  'test-chat-core-v33.js',
  'test-thinking-v32.js',
  'test-v35-recovery.js',
  'test-v35-skills.js',
  'test-unit-formal-v313.js',
  'test-unit-v36-rp-probe.js',
  'test-unit-v36-skill-import.js'
];

const results = [];
const t0 = Date.now();

for (const name of SCRIPTS) {
  const file = path.join(__dirname, name);
  const started = Date.now();
  const r = spawnSync(process.execPath, [file], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, FORCE_COLOR: '0' }
  });
  const ms = Date.now() - started;
  const ok = r.status === 0 && !r.error;
  results.push({ name, ok, ms });
  if (ok) {
    console.log(`  ok  ${name} (${ms}ms)`);
  } else {
    console.error(`  FAIL ${name} (${ms}ms, exit=${r.status}${r.error ? ', error=' + r.error.message : ''})`);
    if (r.stdout) console.error(r.stdout.trimEnd());
    if (r.stderr) console.error(r.stderr.trimEnd());
  }
}

const failed = results.filter((x) => !x.ok);
console.log(`\n[test:unit] ${results.length - failed.length}/${results.length} passed, ${failed.length} failed, ${((Date.now() - t0) / 1000).toFixed(1)}s`);
if (failed.length) {
  console.error(`[test:unit] 失败脚本：${failed.map((x) => x.name).join(', ')}`);
  process.exit(1);
}
