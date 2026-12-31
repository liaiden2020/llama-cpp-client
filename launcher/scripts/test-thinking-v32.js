'use strict';
/**
 * v3.2 T1-1 单元测试：思考强度四档 + 跟随
 * 覆盖：
 * 1) model-doctor.detectThinkingProfile：Qwen4 映射 / 含 medium 映射 / bool / none / unknown；
 * 2) GGUF tokenizer.chat_template 只读头部字符串（不写入 scalarKV）；
 * 3) agent-core 档位解析优先级（conv > agent > settings）与请求体构造契约（不混发字段、不发 reasoning_budget）；
 * 4) main.js settings 默认值、thinkingLevel 校验、旧 thinkingMode / reasoningBudget 兼容迁移且不落盘旧键。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const Doc = require(path.join(ROOT, 'src', 'shared', 'model-doctor.js'));
const AgentCore = require(path.join(ROOT, 'src', 'renderer', 'agent-core.js'));

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failures.push({ name, error: err });
    console.error(`  FAIL ${name}\n       ${err.message}`);
  }
}

const QWEN4_TEMPLATE = `{%- set reasoning_effort = reasoning_effort | default(none) -%}
{%- if reasoning_effort is not none and reasoning_effort not in ('xhigh', 'high', 'low', 'off') -%}
{{- raise_exception('Unexpected reasoning effort ' ~ reasoning_effort) -}}
{%- endif -%}
{%- if enable_thinking is defined and not enable_thinking -%}
{%- set reasoning_effort = none -%}
{%- endif -%}
{%- if reasoning_effort is none -%}
{%- set reasoning_effort = 'high' -%}
{%- endif -%}
{{ reasoning_effort }}`;

const MEDIUM_TEMPLATE = `{%- if reasoning_effort not in ('high', 'medium', 'low') -%}
{{- raise_exception('Unexpected reasoning effort') -}}
{%- endif -%}
{%- set reasoning_effort = reasoning_effort | default('medium') -%}
{{ reasoning_effort }}`;

const BOOL_TEMPLATE = `{%- if enable_thinking is defined and not enable_thinking -%}
<no-think/>
{%- else -%}
<think/>
{%- endif -%}
{{ messages }}`;

const PLAIN_TEMPLATE = `{%- for m in messages -%}{{ m.content }}{%- endfor -%}`;

function strField(s) {
  const b = Buffer.from(String(s), 'utf8');
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(b.length));
  return Buffer.concat([len, b]);
}
function kvString(key, value) {
  const type = Buffer.alloc(4);
  type.writeUInt32LE(8);
  return Buffer.concat([strField(key), type, strField(value)]);
}
// ------------------------------------------------------------------
// 1. detectThinkingProfile
// ------------------------------------------------------------------
test('detectThinkingProfile：Qwen4 映射 low→low / medium→high / high→xhigh，off 可用', () => {
  const p = Doc.detectThinkingProfile(QWEN4_TEMPLATE);
  assert.equal(p.kind, 'effort');
  assert.deepEqual(p.map, { off: 'off', low: 'low', medium: 'high', high: 'xhigh' });
  assert.deepEqual(p.enabled, { auto: true, off: true, low: true, medium: true, high: true });
  assert.equal(p.defaultEffort, 'high');
  assert.equal(p.supportsBudget, false);
  assert(p.note.includes('无 medium'));
});

test('detectThinkingProfile：模板本身有 medium 时 medium 直接映射，不跳到 xhigh', () => {
  const p = Doc.detectThinkingProfile(MEDIUM_TEMPLATE);
  assert.equal(p.kind, 'effort');
  assert.deepEqual(p.map, { off: 'off', low: 'low', medium: 'medium', high: 'high' });
  assert.equal(p.defaultEffort, 'medium');
});

test('detectThinkingProfile：无 reasoning_effort 仅有 enable_thinking → bool，仅 auto/off 可用', () => {
  const p = Doc.detectThinkingProfile(BOOL_TEMPLATE);
  assert.equal(p.kind, 'bool');
  assert.deepEqual(p.enabled, { auto: true, off: true, low: false, medium: false, high: false });
  assert(p.note.includes('仅支持开关思考'));
});

test('detectThinkingProfile：无任何思考字段 → none；空模板 → unknown（保守仅 auto/off）', () => {
  const none = Doc.detectThinkingProfile(PLAIN_TEMPLATE);
  assert.equal(none.kind, 'none');
  assert.deepEqual(none.enabled, { auto: true, off: false, low: false, medium: false, high: false });
  const unknown = Doc.detectThinkingProfile('');
  assert.equal(unknown.kind, 'unknown');
  assert.deepEqual(unknown.enabled, { auto: true, off: true, low: false, medium: false, high: false });
});

// ------------------------------------------------------------------
// 2. GGUF 头部读取 tokenizer.chat_template
// ------------------------------------------------------------------
test('readGgufHeaderFile：从 GGUF 头读取完整 tokenizer.chat_template，且不污染 scalarKV', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-think-gguf-'));
  const fp = path.join(tmpDir, 'tiny.gguf');
  const kvs = [
    kvString('general.architecture', 'qwen4'),
    kvString('tokenizer.chat_template', QWEN4_TEMPLATE),
    kvString('general.name', 'tiny-qwen4')
  ];
  // 正确写入 kvCount
  const payload = Buffer.concat(kvs);
  const header = Buffer.alloc(24);
  header.write('GGUF', 0, 'ascii');
  header.writeUInt32LE(3, 4);
  header.writeBigUInt64LE(0n, 8);
  header.writeBigUInt64LE(BigInt(kvs.length), 16);
  fs.writeFileSync(fp, Buffer.concat([header, payload]));
  try {
    const h = Doc.readGgufHeaderFile(fp);
    assert.equal(h.ok, true, h.error || '');
    assert.equal(h.extra.chatTemplate, QWEN4_TEMPLATE);
    assert.equal(h.extra.chatTemplateTruncated, false);
    assert(!Object.prototype.hasOwnProperty.call(h.scalarKV, 'tokenizer.chat_template'));
    const p = Doc.detectThinkingProfile(h.extra.chatTemplate);
    assert.deepEqual(p.map, { off: 'off', low: 'low', medium: 'high', high: 'xhigh' });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('真实 Qwen4 GGUF：读取模板并得到预期能力画像（模型不存在时跳过）', () => {
  const real = 'D:/AISHEN/Model/Q4_K_M/Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf';
  if (!fs.existsSync(real)) return;
  const h = Doc.readGgufHeaderFile(real);
  assert.equal(h.ok, true);
  assert(h.extra.chatTemplate.length > 5000);
  const p = Doc.detectThinkingProfile(h.extra.chatTemplate);
  assert.equal(p.kind, 'effort');
  assert.deepEqual(p.map, { off: 'off', low: 'low', medium: 'high', high: 'xhigh' });
});

// ------------------------------------------------------------------
// 3. 档位解析与请求构造
// ------------------------------------------------------------------
const QWEN4_PROFILE = Doc.detectThinkingProfile(QWEN4_TEMPLATE);
const MEDIUM_PROFILE = Doc.detectThinkingProfile(MEDIUM_TEMPLATE);
const BOOL_PROFILE = Doc.detectThinkingProfile(BOOL_TEMPLATE);

test('parseThinkingLevel：空 / follow / auto / default 表示跟随；非法值被拒绝', () => {
  assert.deepEqual(AgentCore.parseThinkingLevel(''), { ok: true, value: null });
  assert.deepEqual(AgentCore.parseThinkingLevel('auto'), { ok: true, value: null });
  assert.deepEqual(AgentCore.parseThinkingLevel('default'), { ok: true, value: null });
  assert.deepEqual(AgentCore.parseThinkingLevel('medium'), { ok: true, value: 'medium' });
  assert.equal(AgentCore.parseThinkingLevel('xhigh').ok, false);
  assert.equal(AgentCore.parseThinkingLevel('banana').ok, false);
});

test('resolveChatConfig：会话显式覆盖（含 auto 强制跟随模板）> 智能体偏好 > 全局默认 > auto', () => {
  const settings = { thinkingLevel: 'low', temperature: 0.7 };
  const general = { id: 'general', prompt: '', temperature: null };
  const agentHigh = { id: 'writer', prompt: 'p', temperature: 0.3, thinkingLevel: 'high' };
  assert.equal(AgentCore.resolveChatConfig(general, settings).thinkingLevel, 'low');
  // 新会话/无覆盖对象继承全局与智能体偏好
  assert.equal(AgentCore.resolveChatConfig(general, settings, { thinkingLevel: '' }).thinkingLevel, 'low');
  assert.equal(AgentCore.resolveChatConfig(agentHigh, settings).thinkingLevel, 'high');
  assert.equal(AgentCore.resolveChatConfig(agentHigh, settings, { thinkingLevel: '' }).thinkingLevel, 'high');
  // 会话显式 auto = 强制跟随模型模板（不发送任何思考字段），覆盖智能体/全局
  assert.equal(AgentCore.resolveChatConfig(general, settings, { thinkingLevel: 'auto' }).thinkingLevel, 'auto');
  assert.equal(AgentCore.resolveChatConfig(agentHigh, settings, { thinkingLevel: 'auto' }).thinkingLevel, 'auto');
  assert.equal(AgentCore.resolveChatConfig(agentHigh, settings, { thinkingLevel: 'off' }).thinkingLevel, 'off');
  assert.equal(AgentCore.resolveChatConfig(agentHigh, { temperature: 0.7 }).thinkingLevel, 'high');
  assert.equal(AgentCore.resolveChatConfig(general, { temperature: 0.7 }).thinkingLevel, 'auto');
});

test('resolveChatConfig：旧配置 thinkingMode=off / default 迁移为 thinkingLevel', () => {
  const general = { prompt: '', temperature: null };
  assert.equal(AgentCore.resolveChatConfig(general, { thinkingMode: 'off' }).thinkingLevel, 'off');
  assert.equal(AgentCore.resolveChatConfig(general, { thinkingMode: 'default' }).thinkingLevel, 'auto');
  assert.equal(AgentCore.resolveChatConfig({ ...general, thinkingMode: 'off' }, { thinkingLevel: 'high' }).thinkingLevel, 'off');
});

test('buildThinkingRequest：Qwen4 五档契约（off 只发 enable_thinking=false；effort 只发顶层 reasoning_effort；auto 不发）', () => {
  const auto = AgentCore.buildThinkingRequest(QWEN4_PROFILE, 'auto');
  assert.deepEqual(auto.fields, {});
  assert.equal(auto.degraded, false);

  const off = AgentCore.buildThinkingRequest(QWEN4_PROFILE, 'off');
  assert.deepEqual(off.fields, { chat_template_kwargs: { enable_thinking: false } });
  assert(!('reasoning_effort' in off.fields));
  assert.equal(off.effort, 'off');

  const low = AgentCore.buildThinkingRequest(QWEN4_PROFILE, 'low');
  assert.deepEqual(low.fields, { reasoning_effort: 'low' });
  assert(!('chat_template_kwargs' in low.fields));

  const med = AgentCore.buildThinkingRequest(QWEN4_PROFILE, 'medium');
  assert.deepEqual(med.fields, { reasoning_effort: 'high' });

  const high = AgentCore.buildThinkingRequest(QWEN4_PROFILE, 'high');
  assert.deepEqual(high.fields, { reasoning_effort: 'xhigh' });

  for (const req of [auto, off, low, med, high]) {
    assert(!(req.fields.chat_template_kwargs && req.fields.reasoning_effort), '禁止混发 enable_thinking 与 reasoning_effort');
    assert(!('reasoning_budget' in req.fields), '禁止发送 reasoning_budget');
  }
});

test('buildThinkingRequest：有 medium 模板映射 medium→medium / high→high', () => {
  assert.deepEqual(AgentCore.buildThinkingRequest(MEDIUM_PROFILE, 'medium').fields, { reasoning_effort: 'medium' });
  assert.deepEqual(AgentCore.buildThinkingRequest(MEDIUM_PROFILE, 'high').fields, { reasoning_effort: 'high' });
  assert.deepEqual(AgentCore.buildThinkingRequest(MEDIUM_PROFILE, 'off').fields, { chat_template_kwargs: { enable_thinking: false } });
});

test('buildThinkingRequest：bool 模板仅 off/auto 有效，低中高回退 auto 并标记 degraded', () => {
  assert.deepEqual(AgentCore.buildThinkingRequest(BOOL_PROFILE, 'auto').fields, {});
  assert.deepEqual(AgentCore.buildThinkingRequest(BOOL_PROFILE, 'off').fields, { chat_template_kwargs: { enable_thinking: false } });
  for (const lv of ['low', 'medium', 'high']) {
    const r = AgentCore.buildThinkingRequest(BOOL_PROFILE, lv);
    assert.equal(r.level, 'auto');
    assert.deepEqual(r.fields, {});
    assert.equal(r.degraded, true);
    assert(r.reason.includes('不支持'));
  }
});

test('buildThinkingRequest：none 模板任何档位均不发字段并回退 auto', () => {
  const plain = Doc.detectThinkingProfile(PLAIN_TEMPLATE);
  for (const lv of ['off', 'low', 'medium', 'high']) {
    const r = AgentCore.buildThinkingRequest(plain, lv);
    assert.equal(r.level, 'auto');
    assert.deepEqual(r.fields, {});
    assert.equal(r.degraded, true);
  }
});

// ------------------------------------------------------------------
// 4. main.js 设置默认值 / 校验 / 旧配置迁移
// ------------------------------------------------------------------
function extractMainSandbox() {
  // v4.8.0 架构 P1a：设置 schema/校验/归一化已从 main.js 搬移到 src/main/settings-store.js（仍测产品真实源码）
  const src = fs.readFileSync(path.join(ROOT, 'src', 'main', 'settings-store.js'), 'utf8');
  function extractBlock(signature) {
    const start = src.indexOf(signature);
    assert(start >= 0, `找不到 ${signature}`);
    const brace = src.indexOf('{', start);
    let depth = 0;
    for (let i = brace; i < src.length; i += 1) {
      if (src[i] === '{') depth += 1;
      else if (src[i] === '}') {
        depth -= 1;
        if (depth === 0) return src.slice(start, i + 1);
      }
    }
    throw new Error(`块未闭合：${signature}`);
  }
  function extractFn(signature) {
    const start = src.indexOf(signature);
    assert(start >= 0, `找不到 ${signature}`);
    const brace = src.indexOf('{', start);
    let depth = 0;
    for (let i = brace; i < src.length; i += 1) {
      if (src[i] === '{') depth += 1;
      else if (src[i] === '}') {
        depth -= 1;
        if (depth === 0) return src.slice(start, i + 1);
      }
    }
    throw new Error(`函数未闭合：${signature}`);
  }
  const defSrc = extractBlock('const DEFAULT_SETTINGS = {');
  const ctx = { DEFAULT_PORT: 9931 };
  const defaultSettings = vm.runInNewContext(`(${defSrc.replace(/^const DEFAULT_SETTINGS = /, '')})`, ctx);
  const code = [
    extractFn('function validateSettingsPatch('),
    extractFn('function sanitizeSettings(')
  ].join('\n\n') + '\n;({ validateSettingsPatch, sanitizeSettings });';
  const sandbox = { DEFAULT_PORT: 9931, DEFAULT_SETTINGS: defaultSettings, console };
  vm.createContext(sandbox);
  return { ...vm.runInContext(code, sandbox), defaultSettings };
}

test('main 设置：默认 thinkingLevel=auto；无 thinkingMode / reasoningBudget 多余字段', () => {
  const { defaultSettings } = extractMainSandbox();
  assert.equal(defaultSettings.thinkingLevel, 'auto');
  assert(!Object.prototype.hasOwnProperty.call(defaultSettings, 'thinkingMode'));
  assert(!Object.prototype.hasOwnProperty.call(defaultSettings, 'reasoningBudget'));
});

test('main 设置：thinkingLevel 白名单校验，非法值整体拒绝', () => {
  const { validateSettingsPatch } = extractMainSandbox();
  for (const lv of ['auto', 'off', 'low', 'medium', 'high']) {
    const r = validateSettingsPatch({ thinkingLevel: lv, temperature: 0.6 });
    assert.equal(r.ok, true, lv);
    assert.equal(r.value.thinkingLevel, lv);
    assert.equal(r.value.temperature, 0.6);
  }
  const bad = validateSettingsPatch({ thinkingLevel: 'xhigh', temperature: 0.6 });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.value, null);
});

test('main 设置：旧 thinkingMode / reasoningBudget 可加载/校验，但只产出 thinkingLevel，不落旧键', () => {
  const { validateSettingsPatch, sanitizeSettings } = extractMainSandbox();
  const legacyOff = validateSettingsPatch({ thinkingMode: 'off', reasoningBudget: 512, temperature: 0.5 });
  assert.equal(legacyOff.ok, true);
  assert.equal(legacyOff.value.thinkingLevel, 'off');
  assert(!('thinkingMode' in legacyOff.value));
  assert(!('reasoningBudget' in legacyOff.value));
  assert.equal(validateSettingsPatch({ thinkingMode: 'banana' }).ok, false);
  assert.equal(validateSettingsPatch({ reasoningBudget: 10 }).ok, false);

  const migrated = sanitizeSettings({
    thinkingMode: 'off', reasoningBudget: 512, temperature: 0.5, unknownKey: 1, thinkingLevel: undefined
  });
  assert.equal(migrated.thinkingLevel, 'off');
  assert(!('thinkingMode' in migrated));
  assert(!('reasoningBudget' in migrated));
  assert(!('unknownKey' in migrated));
  assert.equal(migrated.temperature, 0.5);

  const currentWins = sanitizeSettings({ thinkingMode: 'off', thinkingLevel: 'high' });
  assert.equal(currentWins.thinkingLevel, 'high');
  assert(!('thinkingMode' in currentWins));
});

if (failures.length) {
  console.error(`\n${failures.length} failed, ${passed} passed`);
  process.exit(1);
}
console.log(`\nthinking-v32 unit tests: ${passed} passed`);