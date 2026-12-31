'use strict';

/**
 * v4.8.0 P8 单测：模型工具调用能力（静态模板解析 / 动态探测分类 / 门控规则 / 能力服务缓存）
 * 纯 Node，不启动 Electron、不访问网络（fetch 与文件头读取均注入）。
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Cap = require('../src/shared/model-capabilities');
const { createModelCapabilityService, CACHE_VERSION } = require('../src/main/model-capability-service');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL ${name} — ${(err && err.message) || err}`);
  }
}
async function testAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL ${name} — ${(err && err.message) || err}`);
  }
}

const QWEN_TOOLS_TEMPLATE = `{%- if tools %}
    {{- '<|im_start|>system\\n' }}
    {%- for tool in tools %}
        {{- tool['function']['name'] }} {{ tool['function']['parameters'] | tojson }}
    {%- endfor %}
    {{- '<tool_call>\\n{"name": "x", "arguments": {}}\\n</tool_call>' }}
{%- endif %}{%- for message in messages %}{{ message['content'] }}{%- endfor %}`;
const NO_TOOLS_TEMPLATE = `{%- for message in messages %}{{ '<|im_start|>' + message['role'] + message['content'] }}{%- endfor %}`;
const DEEPSEEK_TOOLS_TEMPLATE = `{%- if tools %}<｜tool▁calls▁begin｜>{% for t in tools %}{{ t.name }}{% endfor %}<｜tool▁calls▁end｜>{%- endif %}`;
const MISTRAL_TOOLS_TEMPLATE = `{%- if tools %}[AVAILABLE_TOOLS]{% for tool in tools %}{{ tool.function.name }}{% endfor %}[/AVAILABLE_TOOLS][TOOL_CALLS]{%- endif %}`;

test('静态解析：Qwen 风格 tools 模板 → hasTools=true / family=qwen-like', () => {
  const r = Cap.analyzeChatTemplate(QWEN_TOOLS_TEMPLATE);
  assert.strictEqual(r.templateFound, true);
  assert.strictEqual(r.hasTools, true);
  assert.strictEqual(r.family, 'qwen-like');
  assert.strictEqual(r.reason, 'ok');
  assert.ok(r.signals.includes('jinja-tools-if'));
  assert.ok(r.signals.includes('tool-call-tag'));
});

test('静态解析：无 tools 语法 → hasTools=false / reason=no-tools-syntax', () => {
  const r = Cap.analyzeChatTemplate(NO_TOOLS_TEMPLATE);
  assert.strictEqual(r.templateFound, true);
  assert.strictEqual(r.hasTools, false);
  assert.strictEqual(r.reason, 'no-tools-syntax');
  assert.strictEqual(Cap.staticVerdict(r), 'unsupported');
});

test('静态解析：DeepSeek / Mistral 工具语法可识别', () => {
  const d = Cap.analyzeChatTemplate(DEEPSEEK_TOOLS_TEMPLATE);
  assert.strictEqual(d.hasTools, true);
  assert.strictEqual(d.family, 'deepseek-like');
  const m = Cap.analyzeChatTemplate(MISTRAL_TOOLS_TEMPLATE);
  assert.strictEqual(m.hasTools, true);
  assert.strictEqual(m.family, 'mistral-like');
});

test('静态解析：模板缺失 / 截断 → unknown 证据（不误判 unsupported）', () => {
  const missing = Cap.analyzeChatTemplate('');
  assert.strictEqual(missing.templateFound, false);
  assert.strictEqual(missing.reason, 'template-missing');
  assert.strictEqual(Cap.staticVerdict(missing), 'unknown');
  const truncated = Cap.analyzeChatTemplate('', { truncated: true });
  assert.strictEqual(truncated.reason, 'template-truncated');
  assert.strictEqual(Cap.staticVerdict(truncated), 'unknown');
  assert.strictEqual(Cap.staticVerdict(Cap.analyzeChatTemplate(QWEN_TOOLS_TEMPLATE)), 'supported');
});

test('动态探测请求：携带单个无参 list_probe_models 工具、非流式、温度 0', () => {
  const body = Cap.buildProbeRequestBody('ToolsModel');
  assert.strictEqual(body.model, 'ToolsModel');
  assert.strictEqual(body.stream, false);
  assert.strictEqual(body.temperature, 0);
  assert.strictEqual(body.tools.length, 1);
  assert.strictEqual(body.tools[0].function.name, Cap.PROBE_TOOL_NAME);
  assert.deepStrictEqual(body.tools[0].function.parameters.properties, {});
});

test('动态探测分类：结构化 tool_calls → supported(structured)', () => {
  const r = Cap.classifyProbeResponse(200, {
    choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'list_probe_models', arguments: '{}' } }] } }]
  });
  assert.strictEqual(r.toolCalling, 'supported');
  assert.strictEqual(r.dynamic.kind, 'structured');
  assert.strictEqual(r.dynamic.toolName, 'list_probe_models');
});

test('动态探测分类：正文按模板语法产出工具调用 → supported(template-text)', () => {
  const qwen = Cap.classifyProbeResponse(200, { choices: [{ message: { content: '<tool_call>{"name":"list_probe_models","arguments":{}}</tool_call>' } }] });
  assert.strictEqual(qwen.toolCalling, 'supported');
  assert.strictEqual(qwen.dynamic.kind, 'template-text');
  const mistral = Cap.classifyProbeResponse(200, { choices: [{ message: { content: '[TOOL_CALLS][{"name":"list_probe_models","arguments":{}}]' } }] });
  assert.strictEqual(mistral.toolCalling, 'supported');
  const pureJson = Cap.classifyProbeResponse(200, { choices: [{ message: { content: '{"name":"list_probe_models","arguments":{}}' } }] });
  assert.strictEqual(pureJson.toolCalling, 'supported');
});

test('动态探测分类：正常文本无工具调用 / HTTP 错误 / 缺 message → unknown', () => {
  const plain = Cap.classifyProbeResponse(200, { choices: [{ message: { content: '我不需要调用工具，直接回答。' } }] });
  assert.strictEqual(plain.toolCalling, 'unknown');
  assert.strictEqual(plain.dynamic.reason, 'no-tool-call');
  const http500 = Cap.classifyProbeResponse(500, { error: { message: 'boom' } });
  assert.strictEqual(http500.toolCalling, 'unknown');
  assert.strictEqual(http500.dynamic.reason, 'http-500');
  const bad = Cap.classifyProbeResponse(200, {});
  assert.strictEqual(bad.toolCalling, 'unknown');
  assert.strictEqual(bad.dynamic.reason, 'missing-message');
  const malformed = Cap.classifyProbeResponse(200, { choices: [{ message: { tool_calls: [{ type: 'function', function: {} }] } }] });
  assert.strictEqual(malformed.toolCalling, 'unknown');
  assert.strictEqual(malformed.dynamic.reason, 'malformed-tool-calls');
});

test('普通文本里出现 json 片段但无工具标记不会被误判', () => {
  assert.strictEqual(Cap.parseToolCallFromText('示例：{"name":"张三","age":18} 只是数据'), null);
});

test('门控规则：supported 才显示开关；unknown 只显示检测；unsupported 什么都不显示', () => {
  assert.deepStrictEqual(Cap.capabilityView({ ok: true, toolCalling: 'supported' }), { state: 'supported', showToggle: true, showProbe: false, runnable: true });
  assert.deepStrictEqual(Cap.capabilityView({ ok: true, toolCalling: 'unknown' }), { state: 'unknown', showToggle: false, showProbe: true, runnable: false });
  assert.deepStrictEqual(Cap.capabilityView({ ok: true, toolCalling: 'unsupported' }), { state: 'unsupported', showToggle: false, showProbe: false, runnable: false });
  assert.deepStrictEqual(Cap.capabilityView(null), { state: 'unknown', showToggle: false, showProbe: true, runnable: false });
  assert.strictEqual(Cap.canRunAgentLoop({ ok: true, toolCalling: 'supported' }, true), true);
  assert.strictEqual(Cap.canRunAgentLoop({ ok: true, toolCalling: 'supported' }, false), false);
  assert.strictEqual(Cap.canRunAgentLoop({ ok: true, toolCalling: 'unknown' }, true), false);
  assert.strictEqual(Cap.canRunAgentLoop({ ok: true, toolCalling: 'unsupported' }, true), false);
});

function makeEnv() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-cap-'));
  const modelFile = path.join(tmp, 'ToolsModel.gguf');
  fs.writeFileSync(modelFile, 'FAKE-GGUF-BYTES-1234');
  const noToolFile = path.join(tmp, 'NoToolModel.gguf');
  fs.writeFileSync(noToolFile, 'FAKE-GGUF-BYTES-5678');
  const state = {
    running: true,
    template: QWEN_TOOLS_TEMPLATE,
    fetchCalls: [],
    probeResponse: { status: 200, json: { choices: [{ message: { tool_calls: [{ id: 'c', type: 'function', function: { name: 'list_probe_models', arguments: '{}' } }] } }] } }
  };
  const deps = {
    getUserDataDir: () => path.join(tmp, 'userData'),
    scanModels: () => ({ groups: [{ id: 'ToolsModel', filePath: modelFile }, { id: 'NoToolModel', filePath: noToolFile }] }),
    isServiceRunning: () => state.running,
    getBaseUrl: () => (state.running ? 'http://127.0.0.1:9999' : ''),
    getEngineVersion: () => 'b13605',
    readHeader: (fp) => {
      if (fp === noToolFile) return { ok: true, extra: { chatTemplate: NO_TOOLS_TEMPLATE, chatTemplateTruncated: false } };
      return { ok: true, extra: { chatTemplate: state.template, chatTemplateTruncated: false } };
    },
    fetchImpl: async (url, init) => {
      state.fetchCalls.push({ url, body: JSON.parse(init.body) });
      return { status: state.probeResponse.status, json: async () => state.probeResponse.json };
    }
  };
  return { tmp, modelFile, noToolFile, state, deps };
}

(async () => {
  await testAsync('能力服务：缺 modelId → MODEL_REQUIRED；未知模型 → MODEL_NOT_FOUND', async () => {
    const { tmp, deps } = makeEnv();
    const svc = createModelCapabilityService(deps);
    const r1 = await svc.getCapabilities({});
    assert.strictEqual(r1.ok, false);
    assert.strictEqual(r1.error.code, 'MODEL_REQUIRED');
    const r2 = await svc.getCapabilities({ modelId: 'Nope' });
    assert.strictEqual(r2.ok, false);
    assert.strictEqual(r2.error.code, 'MODEL_NOT_FOUND');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  await testAsync('能力服务：静态候选 + 服务运行 → 动态探测 supported 并写缓存；二次命中缓存不再请求', async () => {
    const { tmp, state, deps } = makeEnv();
    const svc = createModelCapabilityService(deps);
    const r1 = await svc.getCapabilities({ modelId: 'ToolsModel' });
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.toolCalling, 'supported');
    assert.strictEqual(r1.cached, false);
    assert.strictEqual(r1.evidence.dynamic.kind, 'structured');
    assert.strictEqual(state.fetchCalls.length, 1);
    assert.strictEqual(state.fetchCalls[0].url, 'http://127.0.0.1:9999/v1/chat/completions');
    assert.strictEqual(state.fetchCalls[0].body.stream, false);
    assert.strictEqual(state.fetchCalls[0].body.tools[0].function.name, 'list_probe_models');
    const r2 = await svc.getCapabilities({ modelId: 'ToolsModel' });
    assert.strictEqual(r2.toolCalling, 'supported');
    assert.strictEqual(r2.cached, true);
    assert.strictEqual(state.fetchCalls.length, 1);
    const cacheFile = path.join(tmp, 'userData', 'model-capabilities.json');
    assert.ok(fs.existsSync(cacheFile));
    const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    assert.strictEqual(cache.version, CACHE_VERSION);
    const keys = Object.keys(cache.entries);
    assert.strictEqual(keys.length, 1);
    assert.ok(keys[0].includes('win-vulkan-x64@b13605'));
    assert.strictEqual(cache.entries[keys[0]].toolCalling, 'supported');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  await testAsync('能力服务：refresh=true 强制重新探测', async () => {
    const { tmp, state, deps } = makeEnv();
    const svc = createModelCapabilityService(deps);
    await svc.getCapabilities({ modelId: 'ToolsModel' });
    const r = await svc.getCapabilities({ modelId: 'ToolsModel', refresh: true });
    assert.strictEqual(r.cached, false);
    assert.strictEqual(state.fetchCalls.length, 2);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  await testAsync('能力服务：静态无 tools 语法 → unsupported，不探测不缓存', async () => {
    const { tmp, state, deps } = makeEnv();
    const svc = createModelCapabilityService(deps);
    const r = await svc.getCapabilities({ modelId: 'NoToolModel' });
    assert.strictEqual(r.toolCalling, 'unsupported');
    assert.strictEqual(r.evidence.static.reason, 'no-tools-syntax');
    assert.strictEqual(state.fetchCalls.length, 0);
    assert.strictEqual(fs.existsSync(path.join(tmp, 'userData', 'model-capabilities.json')), false);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  await testAsync('能力服务：服务未运行 → unknown(service-not-running) 且不缓存；服务启动后探测', async () => {
    const { tmp, state, deps } = makeEnv();
    state.running = false;
    const svc = createModelCapabilityService(deps);
    const r1 = await svc.getCapabilities({ modelId: 'ToolsModel' });
    assert.strictEqual(r1.toolCalling, 'unknown');
    assert.strictEqual(r1.evidence.dynamic.reason, 'service-not-running');
    assert.strictEqual(state.fetchCalls.length, 0);
    assert.strictEqual(fs.existsSync(path.join(tmp, 'userData', 'model-capabilities.json')), false);
    state.running = true;
    const r2 = await svc.getCapabilities({ modelId: 'ToolsModel' });
    assert.strictEqual(r2.toolCalling, 'supported');
    assert.strictEqual(state.fetchCalls.length, 1);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  await testAsync('能力服务：探测返回普通文本 → unknown(no-tool-call) 并缓存；失败响应在 refresh 后可变 supported', async () => {
    const { tmp, state, deps } = makeEnv();
    state.probeResponse = { status: 200, json: { choices: [{ message: { content: '不需要工具' } }] } };
    const svc = createModelCapabilityService(deps);
    const r1 = await svc.getCapabilities({ modelId: 'ToolsModel' });
    assert.strictEqual(r1.toolCalling, 'unknown');
    assert.strictEqual(r1.evidence.dynamic.reason, 'no-tool-call');
    state.probeResponse = { status: 200, json: { choices: [{ message: { tool_calls: [{ id: 'c', type: 'function', function: { name: 'list_probe_models', arguments: '{}' } }] } }] } };
    const r2 = await svc.getCapabilities({ modelId: 'ToolsModel', refresh: true });
    assert.strictEqual(r2.toolCalling, 'supported');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  await testAsync('能力服务：网络异常 / 超时 → unknown 且不缓存（瞬时失败）', async () => {
    const { tmp, deps } = makeEnv();
    deps.fetchImpl = async () => {
      const err = new Error('timeout');
      err.name = 'AbortError';
      throw err;
    };
    const svc = createModelCapabilityService(deps);
    const r = await svc.getCapabilities({ modelId: 'ToolsModel' });
    assert.strictEqual(r.toolCalling, 'unknown');
    assert.strictEqual(r.evidence.dynamic.status, 'probe-timeout');
    assert.strictEqual(fs.existsSync(path.join(tmp, 'userData', 'model-capabilities.json')), false);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  await testAsync('能力服务：模板截断 → unknown(template-truncated) 不探测', async () => {
    const { tmp, state, deps } = makeEnv();
    deps.readHeader = () => ({ ok: true, extra: { chatTemplate: NO_TOOLS_TEMPLATE, chatTemplateTruncated: true } });
    const svc = createModelCapabilityService(deps);
    const r = await svc.getCapabilities({ modelId: 'ToolsModel' });
    assert.strictEqual(r.toolCalling, 'unknown');
    assert.strictEqual(r.evidence.static.reason, 'template-truncated');
    assert.strictEqual(r.cached, false);
    assert.strictEqual(state.fetchCalls.length, 0);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  console.log(`\nmodel-capabilities tests: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
