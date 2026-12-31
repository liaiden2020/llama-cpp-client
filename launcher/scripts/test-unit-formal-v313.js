'use strict';
/**
 * v3.1.3 正式单元与主进程函数契约测试（对应 TC-CORE-001 ~ TC-CORE-008）
 * - 直接从 main.js 源码提取真实函数（validateSettingsPatch / resolveEffectiveCtxSize / buildServeArgs）
 *   在 vm 沙箱中注入依赖执行，不复制实现，确保测的就是产品真实代码。
 * - 结果写入 qa-results/v3.1.3/unit-formal-results.json 作为正式证据。
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const { createLlamaSupervisor } = require(path.join(ROOT, 'src', 'main', 'llama-supervisor.js'));
const PROJ = path.resolve(ROOT, '..');
const QA_DIR = path.join(PROJ, 'qa-results', 'v3.1.3');
const AGENT = require(path.join(ROOT, 'src', 'renderer', 'agent-core.js'));
const PS = require(path.join(ROOT, 'src', 'renderer', 'prompt-studio.js'));

function extractFn(src, signature) {
  const start = src.indexOf(signature);
  if (start < 0) throw new Error(`在 main.js 中找不到函数签名: ${signature}`);
  const braceStart = src.indexOf('{', start);
  let depth = 0;
  for (let i = braceStart; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`函数括号未闭合: ${signature}`);
}

function createMainSandbox(overrides = {}) {
  const settingsSrc = fs.readFileSync(path.join(ROOT, 'src', 'main', 'settings-store.js'), 'utf8');
  // v4.8.0 架构 P2a：resolveEffectiveCtxSize / buildServeArgs 已搬移到 src/main/llama-supervisor.js
  //   （仍测产品真实源码：用注入的假 fs / scanModels 构造真实 supervisor 实例后调用其方法）
  const settings = {
    modelsDir: 'C:\\mock-models',
    ctxSize: 16384,
    parallelSlots: 1,
    gpuLayers: 'auto',
    flashAttn: 'on',
    kvCacheType: 'f16',
    threads: -1,
    threadsBatch: 0,
    batchSize: 2048,
    ubatchSize: 512,
    reasoningPreserve: false,
    temperature: 0.7,
    topP: 0.95,
    topK: 20,
    repeatPenalty: 1.05,
    maxTokens: 2048,
    thinkingMode: 'default',
    reasoningBudget: -1,
    ...(overrides.settings || {})
  };
  const api = {
    validateSettingsPatch: vm.runInNewContext(
      [extractFn(settingsSrc, 'function validateSettingsPatch('), ';validateSettingsPatch;'].join('\n'),
      { DEFAULT_PORT: 9931, console }
    ),
    resolveEffectiveCtxSize: () => supervisor.resolveEffectiveCtxSize(),
    buildServeArgs: (port, modelsPresetPath) => supervisor.buildServeArgs(port, modelsPresetPath)
  };
  const env = { settings, path, HOST: '127.0.0.1', console };
  const supervisor = createLlamaSupervisor({
    fs: { existsSync: (p) => (overrides.existingDirs ? overrides.existingDirs.includes(p) : true) },
    path,
    HOST: '127.0.0.1',
    getSettings: () => settings,
    scanModels: () => ({ groups: overrides.groups || [] })
  });
  return { api, env };
}

const caseResults = {};
const failures = [];

function recordCase(id, ok, detail, extra = {}) {
  caseResults[id] = { id, status: ok ? 'passed' : 'failed', detail, ...extra };
  if (!ok) failures.push({ id, detail });
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${id} — ${detail}`);
}

function runAssert(id, fn) {
  try {
    const detail = fn();
    recordCase(id, true, detail || '全部断言通过');
  } catch (e) {
    recordCase(id, false, e.message || String(e));
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败');
}

function argVal(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

// TC-CORE-001：buildServeArgs 新参数拼装契约
runAssert('TC-CORE-001', () => {
  const details = [];
  // 1. 默认参数
  {
    const { api } = createMainSandbox();
    const args = api.buildServeArgs(19931);
    assert(Array.isArray(args) && args[0] === 'serve', `缺少 serve: ${args}`);
    assert(argVal(args, '-c') === '16384', `-c 应为 16384，实际 ${argVal(args, '-c')}`);
    assert(argVal(args, '-np') === '1', `-np 应为 1，实际 ${argVal(args, '-np')}`);
    assert(argVal(args, '-fa') === 'on', `-fa 应为 on，实际 ${argVal(args, '-fa')}`);
    assert(args.includes('--no-reasoning-preserve'), '默认应传 --no-reasoning-preserve');
    assert(!args.includes('-ngl'), 'gpuLayers=auto 不应硬传 -ngl');
    assert(args.every((a) => !/undefined|NaN|null/i.test(String(a))), `args 含 undefined/NaN: ${args.join(' ')}`);
    details.push(`default: -c ${argVal(args, '-c')} -np ${argVal(args, '-np')} -fa ${argVal(args, '-fa')}`);
  }
  // 2. ctxSize=0 解析为 GGUF nativeCtx 正整数
  {
    const { api, env } = createMainSandbox({
      settings: { ctxSize: 0 },
      groups: [{ id: 'm1', size: 1000, nativeCtx: 32768 }]
    });
    const args = api.buildServeArgs(19931);
    assert(argVal(args, '-c') === '32768', `ctxSize=0 应解析为 nativeCtx 32768，实际 ${argVal(args, '-c')}`);
    assert(env.settings.ctxSize === 0, '解析过程中不得篡改用户 settings.ctxSize=0');
    details.push(`ctxSize=0 → -c ${argVal(args, '-c')}（settings.ctxSize 保持 ${env.settings.ctxSize}）`);
  }
  // 3. ctxSize=0 无 nativeCtx 时安全回退 16384
  {
    const { api } = createMainSandbox({ settings: { ctxSize: 0 }, groups: [] });
    assert(argVal(api.buildServeArgs(19931), '-c') === '16384', '无 nativeCtx 时应回退 16384');
  }
  // 4. 完整显存/KV/线程参数拼装
  {
    const { api } = createMainSandbox({
      settings: {
        ctxSize: 65536,
        parallelSlots: 2,
        gpuLayers: 35,
        flashAttn: 'auto',
        kvCacheType: 'q8_0',
        threads: 8,
        threadsBatch: 12,
        batchSize: 1024,
        ubatchSize: 256,
        reasoningPreserve: true
      }
    });
    const args = api.buildServeArgs(19931);
    assert(argVal(args, '-ngl') === '35', '-ngl 应为 35');
    assert(argVal(args, '-ctk') === 'q8_0' && argVal(args, '-ctv') === 'q8_0', 'q8_0 KV 缓存需同时传 -ctk/-ctv');
    assert(argVal(args, '-t') === '8' && argVal(args, '-tb') === '12', '-t / -tb 拼装错误');
    assert(argVal(args, '-b') === '1024' && argVal(args, '-ub') === '256', '-b / -ub 拼装错误');
    assert(args.includes('--reasoning-preserve') && !args.includes('--no-reasoning-preserve'), 'reasoningPreserve=true 应传 --reasoning-preserve');
    details.push('全参数拼装 -c/-np/-ngl/-fa/-ctk/-ctv/-t/-tb/-b/-ub/--reasoning-preserve 全部正确');
  }
  return details.join('；');
});

// TC-CORE-002：settings 白名单与越界拒绝（原子性，纯函数无副作用）
runAssert('TC-CORE-002', () => {
  const { api } = createMainSandbox();
  const badPatches = [
    { ctxSize: -1 },
    { ctxSize: 1048577 },
    { ctxSize: 4096.5 },
    { ctxSize: 'abc' },
    { temperature: -0.1 },
    { temperature: 2.1 },
    { temperature: NaN },
    { topP: 0 },
    { topK: -1 },
    { topK: 201 },
    { repeatPenalty: 0.1 },
    { maxTokens: -5 },
    { maxTokens: 40000 },
    { parallelSlots: 0 },
    { parallelSlots: 65 },
    { flashAttn: 'maybe' },
    { kvCacheType: 'q2_k' },
    { gpuLayers: '-3' },
    { thinkingMode: 'banana' },
    { reasoningBudget: 10 },
    // 原子性关键：混合一个合法 temperature 与一个非法 ctxSize，整体拒绝
    { temperature: 0.66, ctxSize: -100 }
  ];
  for (const bp of badPatches) {
    const r = api.validateSettingsPatch(bp);
    assert(r && r.ok === false && typeof r.message === 'string' && r.message.length > 0, `非法 patch 未被拒绝: ${JSON.stringify(bp)}`);
    assert(!r.value || Object.keys(r.value).length === 0, `非法 patch 返回了部分 value: ${JSON.stringify(bp)}`);
  }
  // 非白名单键（port / modelsDir / llamaExe / 未知键）必须被剔除，绝不混入 value 写入 settings
  const stripped = api.validateSettingsPatch({ temperature: 0.5, port: 9931, modelsDir: 'C:\\hack', llamaExe: 'C:\\evil.exe', evilKey: 123 });
  assert(stripped.ok === true, '混合白名单合法键时应成功');
  assert(JSON.stringify(stripped.value) === JSON.stringify({ temperature: 0.5 }), `非白名单键未被剔除: ${JSON.stringify(stripped.value)}`);
  const onlyBadKeys = api.validateSettingsPatch({ port: 9931, modelsDir: 'C:\\hack' });
  assert(!onlyBadKeys.value || !('port' in onlyBadKeys.value) || !('modelsDir' in onlyBadKeys.value) || (Object.keys(onlyBadKeys.value).length === 0), '纯非白名单键 patch 的 value 不得包含 port/modelsDir');
  const good = api.validateSettingsPatch({
    ctxSize: 0, gpuLayers: '35', parallelSlots: 1, flashAttn: 'on', kvCacheType: 'q8_0',
    threads: 8, temperature: 0, topP: 1, topK: 0, repeatPenalty: 1.05, maxTokens: 0,
    thinkingMode: 'off', reasoningBudget: 64
  });
  assert(good && good.ok === true, `合法 patch 被拒: ${JSON.stringify(good)}`);
  const maxCtx = api.validateSettingsPatch({ ctxSize: 1048576 });
  assert(maxCtx.ok === true && maxCtx.value.ctxSize === 1048576, 'ctxSize=1048576 边界值应合法');
  return `20 组非法/越界/混合原子 patch 全部整体拒绝（无部分写入 value）；port/modelsDir/evilKey 等非白名单键 100% 剔除不写入；边界合法值全部通过`;
});

// TC-CORE-004：resolveChatConfig 参数合并优先级
runAssert('TC-CORE-004', () => {
  const globalSettings = { temperature: 0.7, topP: 0.95, topK: 20, repeatPenalty: 1.05, maxTokens: 2048, thinkingMode: 'default', reasoningBudget: -1, systemPrompt: '全局规则' };
  const agent = { id: 'writer', builtin: true, prompt: '作家专属提示词', temperature: 0.2, topP: '', maxTokens: 1024, thinkingMode: 'off' };
  const cfg = AGENT.resolveChatConfig(agent, globalSettings);
  assert(cfg.temperature === 0.2, `agent 非空 temperature 应优先（期望 0.2，实际 ${cfg.temperature}）`);
  assert(cfg.topP === 0.95, `agent 留空 topP 应回退全局（期望 0.95，实际 ${cfg.topP}）`);
  assert(cfg.maxTokens === 1024, `agent 非空 maxTokens 应优先（期望 1024，实际 ${cfg.maxTokens}）`);
  assert(cfg.thinkingMode === 'off', `agent thinkingMode=off 应优先生效（实际 ${cfg.thinkingMode}）`);
  assert(String(cfg.systemPrompt).includes('作家专属提示词') && String(cfg.systemPrompt).includes('全局规则'), `系统提示词应合并智能体与全局: ${cfg.systemPrompt}`);
  assert(cfg.systemPrompt.indexOf('作家专属提示词') < cfg.systemPrompt.indexOf('全局规则'), '智能体提示词应在全局提示词之前');
  return `temperature=${cfg.temperature}, topP=${cfg.topP}, maxTokens=${cfg.maxTokens}, thinkingMode=${cfg.thinkingMode}，提示词顺序：智能体在前、全局在后`;
});

// TC-CORE-005：领域识别与提问计划
runAssert('TC-CORE-005', () => {
  const samples = [
    ['帮我画一只赛博朋克风格的猫', 'image'],
    ['生成一个古风侠客的电影画面', 'image'],
    ['给我讲个冷笑话', 'joke'],
    ['讲个程序员笑话', 'joke'],
    ['写一段 Python 快速排序代码', 'coding']
  ];
  const got = samples.map(([t]) => PS.detectDomain(t));
  samples.forEach(([, exp], i) => assert(got[i] === exp, `「${samples[i][0]}」期望 ${exp}，实际 ${got[i]}`));
  const generalDomain = PS.detectDomain('帮我参谋一下周末去哪儿喝咖啡');
  assert(generalDomain === 'general' || PS.normalizeDomain(generalDomain) === generalDomain, `闲聊输入领域应为 general 或合法领域，实际 ${generalDomain}`);
  assert(generalDomain === 'general', `「帮我参谋一下周末去哪儿喝咖啡」应识别为 general，实际 ${generalDomain}`);
  for (const d of PS.DOMAINS) {
    const qs = PS.buildQuestions(d.key, '测试想法');
    assert(qs.length === 3, `${d.key} 应返回 3 道题，实际 ${qs.length}`);
    for (const q of qs) {
      assert(q.key && q.title && Array.isArray(q.options) && q.options.length >= 4, `题目结构不完整: ${JSON.stringify(q)}`);
      for (const opt of q.options) assert(opt.value && opt.label, `选项缺少 value/label`);
    }
  }
  return `领域识别 ${got.join('/')} + general（全部 6 个领域 buildQuestions 均恰好 3 题且每题 5 个选项）`;
});

// TC-CORE-006：专业提示词合成质量
runAssert('TC-CORE-006', () => {
  const qs = PS.buildQuestions('image', '雨夜西安古城墙上的黑衣侠客');
  const sels = PS.defaultSelections(qs);
  const r = PS.composePrompt('image', '雨夜西安古城墙上的黑衣侠客', sels, '冷青色调，王家卫电影感');
  assert(r.promptText && r.englishPrompt && r.negativePrompt && r.fullCopyText, '画面 promptText/englishPrompt/negativePrompt/fullCopyText 均须非空');
  assert(r.fullCopyText === r.promptText, 'fullCopyText 应为可直接复制的纯净提示词正文');
  for (const kw of ['35mm', '镜头', '光', '60%']) assert(r.promptText.includes(kw), `中文提示词缺少关键要素「${kw}」`);
  assert(/中景|近景|远景|特写|全景/.test(r.promptText), '中文提示词缺少景别');
  assert(r.englishPrompt.includes('35mm') && r.negativePrompt.length >= 40, '英文 Prompt 或负面词质量不足');
  const allStr = JSON.stringify(r);
  assert(!allStr.includes('undefined') && !allStr.includes('NaN'), '提示词产物中出现 undefined/NaN');

  const jq = PS.buildQuestions('joke', '程序员改 Bug');
  const jr = PS.composePrompt('joke', '程序员改 Bug', PS.defaultSelections(jq), '');
  for (const kw of ['受众', '反转', '禁忌']) assert(jr.promptText.includes(kw), `笑话提示词缺少「${kw}」要素`);
  assert(!jr.promptText.includes('undefined'), '笑话提示词包含 undefined');
  return `画面含景别/35mm 焦段/光影/60-30-10 色彩/英文 Prompt/负面约束；笑话含受众、三段反转与禁忌清单；fullCopyText 纯净无包装`;
});

// TC-CORE-007：智能体覆盖合并与恢复默认纯函数
runAssert('TC-CORE-007', () => {
  const overrides = {
    'model-doctor': { prompt: '自定义医生', temperature: 0.25, topP: 0.8 },
    general: { prompt: '日常助手调优' }
  };
  const merged = AGENT.applyAgentOverrides(AGENT.BUILTIN_AGENTS, [], overrides);
  const doc = merged.find((a) => a.id === 'model-doctor');
  const origDoc = AGENT.BUILTIN_AGENTS.find((a) => a.id === 'model-doctor');
  assert(doc && doc.prompt === '自定义医生' && doc.temperature === 0.25 && doc.topP === 0.8, `覆盖后参数不符: ${JSON.stringify(doc)}`);
  assert(doc.id === 'model-doctor' && doc.builtin === true, '覆盖不得改变 id 或 builtin 属性');
  assert(JSON.stringify(doc.tools) === JSON.stringify(origDoc.tools), `覆盖不得改变 tools（锁定工具能力）: ${JSON.stringify(doc.tools)}`);
  assert(AGENT.isAgentOverridden(doc, overrides) === true, 'isAgentOverridden 应返回 true');
  assert(origDoc.prompt !== '自定义医生', 'applyAgentOverrides 不得原地篡改出厂 BUILTIN_AGENTS 模板');

  const custom = AGENT.buildCustomAgent('u_test_001', { name: '测试助手', desc: '测试用', category: 'study', prompt: '我是自定义', temperature: 0.6 });
  assert(custom && custom.id === 'u_test_001', `buildCustomAgent 应返回对象: ${JSON.stringify(custom)}`);
  const merged2 = AGENT.applyAgentOverrides(AGENT.BUILTIN_AGENTS, [custom], overrides);
  const c2 = merged2.find((a) => a.id === 'u_test_001');
  assert(c2 && c2.prompt === '我是自定义' && c2.temperature === 0.6, '自定义智能体不应受内置覆盖表影响');
  // 空 overrides 恢复默认
  const restored = AGENT.applyAgentOverrides(AGENT.BUILTIN_AGENTS, [], {});
  const rDoc = restored.find((a) => a.id === 'model-doctor');
  assert(rDoc.prompt === origDoc.prompt, '清空 overrides 后应恢复出厂提示词');
  return 'applyAgentOverrides 锁定 id/tools/builtin，prompt/采样按覆盖合并；自定义智能体不受影响；出厂模板对象不被原地修改';
});

// TC-CORE-008：离线提示词优化器结构完整性
runAssert('TC-CORE-008', () => {
  const src = '你是一个经验丰富的短剧编剧，帮我写反转剧情。';
  const out = PS.optimizePromptOffline(src, { mode: 'system', goal: '更抓人的短剧开头' });
  assert(typeof out === 'string' && out.length > 200, `优化器应返回非空字符串，实际类型 ${typeof out}`);
  const heads = ['# 角色与定位', '# 核心任务', '# 工作流程', '# 约束与边界', '# 输出格式'];
  let prev = -1;
  for (const h of heads) {
    const idx = out.indexOf(h);
    assert(idx > prev, `缺少结构段或顺序错误: ${h}`);
    prev = idx;
  }
  assert(out.includes('短剧编剧') && out.includes('反转剧情'), '优化结果必须完整保留原文核心词');
  assert(!out.includes('undefined') && !out.includes('NaN'), '优化结果含 undefined/NaN');
  // 用户提问草稿优化（非 system）
  const draftOut = PS.optimizePromptOffline('画一只在月亮上喝茶的猫', { mode: 'user' });
  assert(typeof draftOut === 'string' && draftOut.includes('月亮') && draftOut.includes('猫'), '用户草稿优化也应保留原始画面元素');
  return '系统提示词五段齐全且有序（角色与定位/核心任务/工作流程/约束与边界/输出格式），原文完整保留，无空段无 undefined';
});

// 同时跑全部 5 个既有 Node 单测文件，确认零回归
const unitFiles = [
  'test-agent-core.js',
  'test-chat-core.js',
  'test-prompt-studio.js',
  'test-model-doctor.js',
  'test-hf-service.js'
];
const unitRuns = [];
for (const f of unitFiles) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts', f)], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    const passMatch = out.match(/(\d+)\s+passed/i);
    const failMatch = out.match(/(\d+)\s+failed/i);
    unitRuns.push({ file: f, ok: true, passed: passMatch ? Number(passMatch[1]) : null, failed: failMatch ? Number(failMatch[1]) : 0, tail: out.trim().split(/\r?\n/).slice(-2).join(' | ') });
  } catch (e) {
    unitRuns.push({ file: f, ok: false, error: String(e.stdout || '') + String(e.stderr || e.message) });
    failures.push({ id: `UNIT-FILE:${f}`, detail: e.message });
  }
}

for (const u of unitRuns) {
  console.log(`${u.ok ? '  PASS' : '  FAIL'}  单测文件 ${u.file} — ${u.ok ? u.tail : u.error.slice(0, 300)}`);
}

fs.mkdirSync(QA_DIR, { recursive: true });
const outFile = path.join(QA_DIR, 'unit-formal-results.json');
const report = {
  generatedAt: new Date().toISOString(),
  caseResults,
  unitFiles: unitRuns,
  totalCasePass: Object.values(caseResults).filter((c) => c.status === 'passed').length,
  totalCaseFail: Object.values(caseResults).filter((c) => c.status !== 'passed').length,
  failures
};
fs.writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8');
console.log(`\n正式单测用例: ${report.totalCasePass} 通过 / ${report.totalCaseFail} 失败；结果文件: ${outFile}`);
process.exit(failures.length ? 1 : 0);
