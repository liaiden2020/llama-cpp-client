'use strict';

/**
 * agent-core.js 的 Node 单测（不依赖任何框架）：
 *   node scripts/test-agent-core.js
 */

const assert = require('node:assert/strict');
const AgentCore = require('../src/renderer/agent-core.js');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}\n      ${err.message}`);
    process.exitCode = 1;
  }
}

console.log('agent-core unit tests');

test('图标集：16 个图标且路径均为 24 网格 SVG', () => {
  assert.equal(AgentCore.ICON_KEYS.length, 16);
  for (const key of AgentCore.ICON_KEYS) {
    const path = AgentCore.AGENT_ICONS[key];
    assert.ok(typeof path === 'string' && /<(path|rect|circle)/.test(path), `图标 ${key} 非法`);
  }
});

test('iconSvg 输出带尺寸的 svg，未知 key 回退到 spark', () => {
  const svg = AgentCore.iconSvg('code', 20);
  assert.ok(svg.startsWith('<svg') && svg.includes('width="20"') && svg.includes('height="20"'));
  assert.ok(svg.includes(AgentCore.AGENT_ICONS.code));
  const fallback = AgentCore.iconSvg('not-exist', 16);
  assert.ok(fallback.includes(AgentCore.AGENT_ICONS.spark));
});

test('内置智能体：13 个、覆盖 4 个领域类目、工具型智能体声明正确', () => {
  const list = AgentCore.BUILTIN_AGENTS;
  assert.equal(list.length, 13);
  assert.equal(new Set(list.map((a) => a.id)).size, 13);
  assert.deepEqual(AgentCore.CUSTOM_CATEGORY_KEYS, ['ops', 'office', 'dev', 'study']);
  for (const key of AgentCore.CUSTOM_CATEGORY_KEYS) {
    const inCat = list.filter((a) => a.category === key);
    assert.ok(inCat.length >= 2, `类目 ${key} 至少需要 2 个内置智能体`);
  }
  assert.equal(list.filter((a) => a.category === 'office').length, 4);
  for (const a of list) {
    assert.ok(a.name && a.name.length <= 24, `${a.id} 名称非法`);
    assert.ok(a.prompt && a.prompt.length > 10, `${a.id} 提示词过短`);
    assert.ok(AgentCore.ICON_KEYS.includes(a.icon), `${a.id} 图标非法`);
    assert.ok(a.desc && a.desc.length <= 80, `${a.id} 简介非法`);
    assert.ok(Array.isArray(a.suggestions) && a.suggestions.length === 3, `${a.id} 建议开场应为 3 条`);
    assert.ok(AgentCore.CUSTOM_CATEGORY_KEYS.includes(a.category), `${a.id} 类目非法`);
  }
  assert.deepEqual(AgentCore.BUILTIN_AGENTS.find((a) => a.id === 'model-doctor').tools, ['model-doctor']);
  assert.deepEqual(AgentCore.BUILTIN_AGENTS.find((a) => a.id === 'model-scout').tools, ['hf-search']);
  assert.deepEqual(AgentCore.BUILTIN_AGENTS.find((a) => a.id === 'browser-pilot').tools, ['browser']);
  assert.equal(AgentCore.BUILTIN_AGENTS.find((a) => a.id === 'browser-pilot').category, 'ops');
});

test('category 与 tools 白名单归一化：自定义智能体保留合法类目，非法值回退 study 且剥离未知工具', () => {
  const a = AgentCore.normalizeCustomAgent({
    id: 'u_cat001',
    name: '会议专员',
    prompt: '整理会议',
    category: 'office',
    tools: ['hf-search', 'rm-rf']
  });
  assert.equal(a.category, 'office');
  assert.deepEqual(a.tools, ['hf-search']);
  const badCat = AgentCore.normalizeCustomAgent({ id: 'u_cat002', name: '测试', prompt: 'x', category: 'unknown' });
  assert.equal(badCat.category, 'study');
  const draft = AgentCore.validateAgentDraft({ name: '测试', prompt: 'x', temperature: 0.7, category: 'ops' });
  assert.equal(draft.value.category, 'ops');
});

test('通用助手温度跟随设置（null），其余内置智能体有明确温度', () => {
  const general = AgentCore.BUILTIN_AGENTS.find((a) => a.id === 'general');
  assert.equal(general.temperature, null);
  for (const a of AgentCore.BUILTIN_AGENTS.filter((x) => x.id !== 'general')) {
    assert.equal(typeof a.temperature, 'number');
    assert.ok(a.temperature >= 0 && a.temperature <= 2);
  }
});

test('resolveChatConfig：通用助手跟随全局温度与系统提示词', () => {
  const general = AgentCore.defaultAgent();
  const cfg = AgentCore.resolveChatConfig(general, { temperature: 0.9, systemPrompt: '全局补充' });
  assert.equal(cfg.temperature, 0.9);
  assert.equal(cfg.systemPrompt, `${general.prompt}\n\n全局补充`);
});

test('resolveChatConfig：智能体温度覆盖全局，提示词合并顺序为 智能体→全局', () => {
  const coder = AgentCore.BUILTIN_AGENTS.find((a) => a.id === 'coder');
  const cfg = AgentCore.resolveChatConfig(coder, { temperature: 0.9, systemPrompt: '  全局补充  ' });
  assert.equal(cfg.temperature, 0.3);
  assert.equal(cfg.systemPrompt, `${coder.prompt}\n\n全局补充`);
});

test('resolveChatConfig：全局为空时不产生多余换行；全空时返回空提示词与默认温度', () => {
  const coder = AgentCore.BUILTIN_AGENTS.find((a) => a.id === 'coder');
  const cfg1 = AgentCore.resolveChatConfig(coder, { temperature: 0.9, systemPrompt: '   ' });
  assert.equal(cfg1.systemPrompt, coder.prompt);
  const cfg2 = AgentCore.resolveChatConfig({ prompt: '', temperature: null }, {});
  assert.equal(cfg2.systemPrompt, '');
  assert.equal(cfg2.temperature, 0.8);
  const cfg3 = AgentCore.resolveChatConfig(null, null);
  assert.equal(cfg3.systemPrompt, '');
  assert.equal(cfg3.temperature, 0.8);
});

test('normalizeCustomAgents：过滤非法项、去重、限制建议条数并夹取字段', () => {
  const raw = [
    { id: 'u_abc123', name: '周报助手', icon: 'chart', prompt: '写周报', temperature: 9, suggestions: ['a', 'b', 'c', 'd'] },
    { id: 'bad-id', name: '非法 id', prompt: 'x' },
    { id: 'u_abc123', name: '重复 id', prompt: 'x' },
    { id: 'u_def456', name: '   ', prompt: 'x' },
    { id: 'u_ghi789', name: '超长名称' + '啊'.repeat(30), prompt: 'x' },
    { id: 'u_jkl012', name: '无图标', icon: 'unknown', prompt: 'p', temperature: 0.5, desc: 'd'.repeat(200), suggestions: ['  s1  ', '', 's2'] }
  ];
  const list = AgentCore.normalizeCustomAgents(raw);
  assert.equal(list.length, 2);
  const first = list[0];
  assert.equal(first.id, 'u_abc123');
  assert.equal(first.icon, 'spark'); // 未知图标回退
  assert.equal(first.temperature, 0.7); // 越界温度回退
  assert.deepEqual(first.suggestions, ['a', 'b', 'c']); // 最多 3 条
  assert.equal(first.builtin, false);
  const second = list[1];
  assert.equal(second.icon, 'spark');
  assert.equal(second.temperature, 0.5);
  assert.equal(second.desc.length, 80);
  assert.deepEqual(second.suggestions, ['s1', 's2']);
  assert.deepEqual(AgentCore.normalizeCustomAgents(null), []);
  assert.deepEqual(AgentCore.normalizeCustomAgents('oops'), []);
});

test('validateAgentDraft：合法草稿通过并归一化建议开场', () => {
  const res = AgentCore.validateAgentDraft({
    name: '  周报小助手  ',
    icon: 'summary',
    desc: '把流水账整理成周报',
    prompt: '你负责把工作记录整理成周报。',
    temperature: '0.45',
    suggestions: '第一条\n\n  第二条  \n第三条\n第四条会被丢弃'
  });
  assert.equal(res.ok, true);
  assert.equal(res.value.name, '周报小助手');
  assert.equal(res.value.icon, 'summary');
  assert.equal(res.value.temperature, 0.45);
  assert.deepEqual(res.value.suggestions, ['第一条', '第二条', '第三条']);
});

test('validateAgentDraft：空名称 / 超长名称 / 越界温度 / 超长提示词报错', () => {
  const empty = AgentCore.validateAgentDraft({ name: '   ', prompt: 'p', temperature: 0.7 });
  assert.equal(empty.ok, false);
  assert.ok(empty.errors.name);

  const longName = AgentCore.validateAgentDraft({ name: '字'.repeat(25), prompt: 'p', temperature: 0.7 });
  assert.equal(longName.ok, false);
  assert.ok(longName.errors.name);

  const badTemp = AgentCore.validateAgentDraft({ name: 'ok', prompt: 'p', temperature: 2.5 });
  assert.equal(badTemp.ok, false);
  assert.ok(badTemp.errors.temperature);

  const badTemp2 = AgentCore.validateAgentDraft({ name: 'ok', prompt: 'p', temperature: 'abc' });
  assert.equal(badTemp2.ok, false);

  const longPrompt = AgentCore.validateAgentDraft({ name: 'ok', prompt: 'x'.repeat(6001), temperature: 0.7 });
  assert.equal(longPrompt.ok, false);
  assert.ok(longPrompt.errors.prompt);

  const longDesc = AgentCore.validateAgentDraft({ name: 'ok', desc: 'd'.repeat(81), prompt: 'p', temperature: 0.7 });
  assert.equal(longDesc.ok, false);
  assert.ok(longDesc.errors.desc);
});

test('buildCustomAgent：合法草稿生成可被 normalize 回读的自定义智能体', () => {
  const agent = AgentCore.buildCustomAgent('u_test01', { name: '翻译官', icon: 'translate', desc: '中英互译', prompt: '翻译', temperature: 0.2, suggestions: ['你好'] });
  assert.ok(agent);
  assert.equal(agent.id, 'u_test01');
  assert.equal(agent.name, '翻译官');
  assert.equal(agent.builtin, false);
  assert.equal(agent.temperature, 0.2);
  assert.ok(agent.createdAt > 0);
  assert.equal(AgentCore.buildCustomAgent('u_test01', { name: '', prompt: 'p', temperature: 0.5 }), null);
  assert.equal(AgentCore.normalizeCustomAgent(agent).name, '翻译官');
});

test('buildConversationMarkdown：包含标题、模型、智能体、双方消息与状态标记', () => {
  const conv = {
    id: 'c_1',
    title: '周报怎么写得不像流水账',
    modelId: 'qwen2.5-0.5b',
    agentId: 'writer',
    createdAt: new Date('2026-12-23T10:00:00+08:00').getTime(),
    messages: [
      { role: 'user', content: '帮我改一段周报' },
      { role: 'assistant', content: '可以这样写：……', model: 'qwen2.5-0.5b' },
      { role: 'assistant', content: '半截回复', model: 'qwen2.5-0.5b', stopped: true },
      { role: 'assistant', content: '', model: 'qwen2.5-0.5b', error: 'HTTP 500' }
    ]
  };
  const writer = AgentCore.BUILTIN_AGENTS.find((a) => a.id === 'writer');
  const md = AgentCore.buildConversationMarkdown(conv, writer);
  assert.ok(md.startsWith('# 周报怎么写得不像流水账\n'));
  assert.ok(md.includes('- 模型：qwen2.5-0.5b'));
  assert.ok(md.includes('- 智能体：文案润色'));
  assert.ok(md.includes('## 用户\n\n帮我改一段周报'));
  assert.ok(md.includes('## 助手（qwen2.5-0.5b）\n\n可以这样写：……'));
  assert.ok(md.includes('（已停止生成）'));
  assert.ok(md.includes('> 生成失败：HTTP 500'));
  assert.ok(md.endsWith('\n'));
});

test('buildConversationMarkdown：空会话与缺失字段也能安全导出', () => {
  const md = AgentCore.buildConversationMarkdown(null, null);
  assert.ok(md.includes('# 对话'));
  assert.ok(md.includes('- 智能体：通用助手'));
  assert.equal(typeof md, 'string');
});

test('splitSuggestions：去空行、裁剪到 3 条、去首尾空白', () => {
  assert.deepEqual(AgentCore.splitSuggestions('  a \n\n b \n c \n d '), ['a', 'b', 'c']);
  assert.deepEqual(AgentCore.splitSuggestions(''), []);
  assert.deepEqual(AgentCore.splitSuggestions(null), []);
});

test('buildAttachmentContext：无附件时原样返回问题', () => {
  assert.equal(AgentCore.buildAttachmentContext('你好', []), '你好');
  assert.equal(AgentCore.buildAttachmentContext('你好', null), '你好');
  assert.equal(AgentCore.buildAttachmentContext('你好', [{ name: 'a.txt', content: '' }]), '你好');
});

test('buildAttachmentContext：附件在前、问题在后，四反引号围栏保护正文', () => {
  const out = AgentCore.buildAttachmentContext('总结一下这两个文件', [
    { name: 'note.md', content: '# 标题\n正文内容' },
    { name: 'code.js', content: 'const a = 1;\r\nconst b = 2;' }
  ]);
  assert.ok(out.indexOf('【附件 1：note.md】') < out.indexOf('【附件 2：code.js】'));
  assert.ok(out.indexOf('【附件 2：code.js】') < out.indexOf('用户的问题：'));
  assert.ok(out.includes('共 2 份'));
  assert.ok(out.includes('````\nconst a = 1;\nconst b = 2;\n````'));
  assert.ok(out.endsWith('用户的问题：\n总结一下这两个文件'));
});

test('buildAttachmentContext：正文含三反引号时仍用四反引号包裹', () => {
  const out = AgentCore.buildAttachmentContext('看看代码', [{ name: 'a.md', content: '```js\nx\n```' }]);
  assert.ok(out.includes('````\n```js\nx\n```\n````'));
});

test('buildConversationMarkdown：用户消息的附件名写入导出', () => {
  const md = AgentCore.buildConversationMarkdown(
    {
      title: '带附件的会话',
      messages: [{ role: 'user', content: '总结附件', attachments: [{ name: '周报.md', content: 'x' }, { name: '数据.csv', content: 'y' }] }]
    },
    null
  );
  assert.ok(md.includes('附件：「周报.md」、「数据.csv」'));
});

console.log(`\n${passed} passed${process.exitCode ? ' (with failures)' : ''}`);

test('buildAttachmentContext：仅附件未输入问题时补默认提问，不生成空问题', () => {
  const out = AgentCore.buildAttachmentContext('   ', [{ name: '备注.txt', content: '正文内容' }]);
  assert.ok(out.includes('【附件 1：备注.txt】'));
  assert.ok(out.includes('用户的问题：'));
  assert.ok(out.includes('请阅读以上附件，总结要点并给出清晰、完整的回答。'));
  assert.ok(!out.endsWith('用户的问题：\n'));
});

test('内置智能体：通用助手居首，旧「提示词工坊」不再作为内置智能体/工具存在', () => {
  assert.equal(AgentCore.BUILTIN_AGENTS[0].id, 'general');
  assert.equal(AgentCore.BUILTIN_AGENTS.find((x) => x.id === 'prompt-studio'), undefined);
  assert.ok(!AgentCore.TOOL_IDS.includes('prompt-studio'));
  assert.deepEqual(AgentCore.TOOL_IDS, ['model-doctor', 'hf-search', 'browser']);
});

test('resolveChatConfig 采样合并优先级：智能体非空覆盖全局，全局覆盖默认', () => {
  const base = { temperature: 0.8, topP: 0.95, topK: 20, repeatPenalty: 1.05, maxTokens: 2048, thinkingMode: 'default', reasoningBudget: -1 };
  const c1 = AgentCore.resolveChatConfig({ prompt: 'p', temperature: null }, base);
  assert.equal(c1.temperature, 0.8); assert.equal(c1.topP, 0.95); assert.equal(c1.topK, 20); assert.equal(c1.maxTokens, 2048); assert.equal(c1.thinkingMode, 'default');
  const c2 = AgentCore.resolveChatConfig({ prompt: 'p', temperature: 0.4, topP: 0.85, topK: 40, repeatPenalty: 1.2, maxTokens: 512, thinkingMode: 'off' }, base);
  assert.equal(c2.temperature, 0.4); assert.equal(c2.topP, 0.85); assert.equal(c2.topK, 40); assert.equal(c2.repeatPenalty, 1.2); assert.equal(c2.maxTokens, 512); assert.equal(c2.thinkingMode, 'off');
  const c3 = AgentCore.resolveChatConfig({ topK: 0, maxTokens: 0 }, base);
  assert.equal(c3.topK, 0); assert.equal(c3.maxTokens, 2048);
  const c4 = AgentCore.resolveChatConfig(null, { reasoningBudget: 512 });
  assert.equal(c4.reasoningBudget, 512);
});

test('内置智能体覆盖层：applyAgentOverrides 锁定 id/tools/category/builtin，自定义原样保留', () => {
  const customs = [{ id: 'u_abc123', name: '我的自定义', builtin: false, category: 'dev', tools: [] }];
  const ov = { 'model-doctor': { prompt: '我的定制体检提示词', temperature: 0.5, category: 'dev', tools: ['evil'], id: 'hacked' } };
  const merged = AgentCore.applyAgentOverrides(AgentCore.BUILTIN_AGENTS, customs, ov);
  assert.equal(merged.length, 14);
  const doc = merged.find((a) => a.id === 'model-doctor');
  assert.equal(doc.prompt, '我的定制体检提示词'); assert.equal(doc.temperature, 0.5);
  assert.equal(doc.category, 'ops'); assert.deepEqual(doc.tools, ['model-doctor']); assert.equal(doc.builtin, true);
  assert.equal(merged[merged.length - 1], customs[0]);
  assert.equal(AgentCore.isAgentOverridden(doc, ov), true);
  assert.equal(AgentCore.isAgentOverridden(AgentCore.BUILTIN_AGENTS[0], ov), false);
  const clean = AgentCore.normalizeAgentOverrides({ 'model-doctor': { temperature: 9, name: '调优医生' }, evil: { name: 'x' } });
  assert.equal(clean['model-doctor'].name, '调优医生'); assert.equal(clean['model-doctor'].temperature, undefined); assert.equal(clean.evil, undefined);
  const built = AgentCore.buildBuiltinOverride(AgentCore.BUILTIN_AGENTS.find((a) => a.id === 'writer'), { name: '润色高手', prompt: 'p', temperature: 0.6, topK: 30 });
  assert.equal(built.name, '润色高手'); assert.equal(built.topK, 30); assert.equal(built.id, undefined); assert.equal(built.tools, undefined);
  assert.equal(AgentCore.buildBuiltinOverride(AgentCore.BUILTIN_AGENTS[0], { name: '', prompt: 'p', temperature: 0.7 }), null);
  const draftBad = AgentCore.validateAgentDraft({ name: 'ok', prompt: 'p', temperature: 0.7, topP: 1.5 });
  assert.equal(draftBad.ok, false);
});

test('buildAttachmentContext：纯图片补默认提问，且不产生空文本包装', () => {
  const out = AgentCore.buildAttachmentContext('', [{ kind: 'image', name: 'a.png', imageId: 'img_abc123' }]);
  assert.ok(out.startsWith('请查看以上图片，描述画面内容、关键细节与可能的含义'));
  assert.ok(!out.includes('用户的问题：'));
  assert.equal(AgentCore.buildAttachmentContext('这是什么', [{ kind: 'image', name: 'a.png', imageId: 'img_abc123' }]), '这是什么');
});

test('buildAttachmentContext：视频按关键帧时间点生成镜头分析上下文', () => {
  const out = AgentCore.buildAttachmentContext('看下镜头', [{
    kind: 'video', name: '镜头.mp4', duration: 3, frameCount: 6, frameTimes: [0.1, 0.7, 1.3, 1.9, 2.4, 2.9]
  }]);
  assert.ok(out.includes('【视频 1：镜头.mp4｜3.0 秒｜共 6 帧】'));
  assert.ok(out.includes('第 6 帧 2.9s'));
  assert.ok(out.endsWith('用户的问题：\n看下镜头'));
  const onlyVideo = AgentCore.buildAttachmentContext('', [{ kind: 'video', name: 'v.mp4', duration: 0, frameIds: ['a', 'b'] }]);
  assert.ok(onlyVideo.includes('请按时间顺序分析这段视频'));
});

test('detectSkillTrigger：关键词自动切换、普通闲聊不触发、手动技能不被覆盖、显式 /技能 可切换', () => {
  const skills = [
    { isSkill: true, id: 'sk_internal-comms', name: '内部沟通写作', keywords: ['周报', '复盘邮件'] },
    { isSkill: true, id: 'sk_humanizer-zh', name: '中文写作润色', keywords: ['去ai味', '润色'] },
    { isSkill: true, id: 'sk_screenplay-structure', name: '剧本结构诊断', keywords: ['剧本结构', '三幕'] }
  ];
  const auto = AgentCore.detectSkillTrigger('帮我写个周报，总结本周进展', skills, 'general');
  assert.equal(auto.skill.id, 'sk_internal-comms');
  assert.equal(auto.explicit, false);
  assert.equal(AgentCore.detectSkillTrigger('今天天气怎么样，随便聊聊', skills, 'general'), null);
  assert.equal(AgentCore.detectSkillTrigger('帮我写个周报', skills, 'sk_humanizer-zh'), null);
  const manual = AgentCore.detectSkillTrigger('帮我把这段话润色一下', skills, 'sk_humanizer-zh');
  assert.equal(manual, null);
  const explicit = AgentCore.detectSkillTrigger('/剧本结构 帮我分析一下这段大纲', skills, 'sk_humanizer-zh');
  assert.equal(explicit.skill.id, 'sk_screenplay-structure');
  assert.equal(explicit.explicit, true);
});

test('buildConversationMarkdown：视频附件导出包含时长与关键帧数量', () => {
  const md = AgentCore.buildConversationMarkdown(
    { title: '视频分析', messages: [{ role: 'user', content: '看下镜头', attachments: [{ kind: 'video', name: '镜头.mp4', duration: 3, frameCount: 6 }] }] },
    null
  );
  assert.ok(md.includes('附件：「镜头.mp4」（视频 · 3.0 秒 · 6 帧关键帧）'));
});