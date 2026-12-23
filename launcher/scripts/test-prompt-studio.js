'use strict';

/**
 * prompt-studio.js 的 Node 单测（不依赖任何框架）：
 *   node scripts/test-prompt-studio.js
 */

const assert = require('node:assert/strict');
const PS = require('../src/renderer/prompt-studio.js');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}\n      ${err.stack || err.message}`);
    process.exitCode = 1;
  }
}

console.log('prompt-studio unit tests');

test('DOMAINS：6 个领域齐备且 key 唯一', () => {
  assert.equal(PS.DOMAINS.length, 6);
  assert.deepEqual(PS.DOMAIN_KEYS.slice().sort(), ['coding', 'general', 'image', 'joke', 'video', 'writing'].sort());
  for (const d of PS.DOMAINS) {
    assert.ok(d.key && d.label && d.placeholder);
  }
});

test('detectDomain：典型输入准确归类，提示词优化诉求归 general', () => {
  assert.equal(PS.detectDomain('我想生成一个雨夜霓虹下的古风侠客画面'), 'image');
  assert.equal(PS.detectDomain('帮我写一张赛博朋克城市海报'), 'image');
  assert.equal(PS.detectDomain('一个 5 秒一镜到底跟拍镜头的视频'), 'video');
  assert.equal(PS.detectDomain('我想写一个关于老板画饼的职场冷笑话'), 'joke');
  assert.equal(PS.detectDomain('给我讲个冷幽默段子'), 'joke');
  assert.equal(PS.detectDomain('帮我写一段走心的小红书文案'), 'writing');
  assert.equal(PS.detectDomain('写一个 Python 脚本自动整理文件夹'), 'coding');
  assert.equal(PS.detectDomain('帮我优化一段提示词：写一个产品介绍'), 'general');
  assert.equal(PS.detectDomain(''), 'general');
  assert.equal(PS.detectDomain('今天心情不错'), 'general');
});

test('buildQuestions：固定 3 题、每题至少 4 个 {value,label} 选项，非法领域回退通用', () => {
  for (const d of PS.DOMAIN_KEYS) {
    const qs = PS.buildQuestions(d, '随便说点什么');
    assert.equal(qs.length, 3, `${d} 应恰好 3 题`);
    for (const item of qs) {
      assert.ok(item.key && item.title && item.hint);
      assert.equal(item.multi, false);
      assert.ok(Array.isArray(item.options) && item.options.length >= 4, `${d}.${item.key} 选项数 ${item.options && item.options.length}`);
      for (const o of item.options) {
        assert.deepEqual(Object.keys(o).sort(), ['label', 'value']);
      }
    }
  }
  assert.equal(PS.buildQuestions('not-a-domain', '').length, 3);
});

test('关键词智能预选：提到古风/9:16/画饼时对应推荐项排第一', () => {
  const qsImg = PS.buildQuestions('image', '雨夜霓虹赛博朋克的侠客，9:16 竖屏');
  assert.equal(qsImg[0].options[0].value, 'cyber');
  assert.equal(qsImg[2].options[0].value, 'r916cool');
  const qsJoke = PS.buildQuestions('joke', '我想写一个老板开会画饼的笑话');
  assert.equal(qsJoke[0].options[0].value, 'work');
  const sel = PS.defaultSelections(qsImg);
  assert.equal(Object.keys(sel).length, 3);
  assert.equal(sel[qsImg[0].key], qsImg[0].options[0].value);
});

test('composePrompt(image)：专业结构化画面提示词，含光影、60-30-10、材质、画幅、英文与负面词、无 undefined', () => {
  const qs = PS.buildQuestions('image', '雨夜霓虹下的古风侠客');
  const sel = PS.defaultSelections(qs);
  const r = PS.composePrompt('image', '雨夜霓虹下的古风侠客', sel, '人物手持一把唐刀，刀鞘有雨水');
  assert.equal(r.domain, 'image');
  assert.ok(r.title && r.title.length <= 60);
  for (const kw of ['核心画面', '光影', '60%', '材质', '画幅', '--ar', '唐刀']) {
    assert.ok(r.promptText.includes(kw), `image prompt 缺少「${kw}」`);
  }
  assert.ok(r.englishPrompt.includes('--ar') && r.englishPrompt.length > 60);
  assert.ok(r.negativePrompt.includes('塑料') && r.negativePrompt.includes('多余手指'));
  assert.ok(!/undefined|\[待填写\]/.test(JSON.stringify(r)));
  assert.ok(Array.isArray(r.highlights) && r.highlights.length >= 3);
  assert.equal(r.fullCopyText, r.promptText);
});

test('composePrompt(video)：锁定人物锚点、单一运镜、禁越轴、连续性负面约束', () => {
  const r = PS.composePrompt('video', '雨面奔跑的少年', PS.defaultSelections(PS.buildQuestions('video', '雨面奔跑')), '');
  assert.equal(r.domain, 'video');
  for (const kw of ['锁定', '越轴', '光影', '节拍', '换脸']) {
    assert.ok(r.promptText.includes(kw), `video prompt 缺少「${kw}」`);
  }
  assert.ok(r.englishPrompt && r.negativePrompt && r.negativePrompt.includes('换脸'));
});

test('composePrompt(joke)：编剧人设、场景与结构技巧、受众篇幅与禁忌齐全', () => {
  const r = PS.composePrompt('joke', '老板画饼', { scene: 'work', structure: 'twist', length: 'short' }, '');
  assert.equal(r.domain, 'joke');
  for (const kw of ['编剧', '画饼', '职场', '三段神转折', '60 字', '解释笑点', 'emoji']) {
    assert.ok(r.promptText.includes(kw), `joke prompt 缺少「${kw}」`);
  }
  assert.ok(!/undefined/.test(r.promptText));
});

test('composePrompt 六大领域全覆盖：未知选择值与额外补充 robust 处理', () => {
  for (const d of PS.DOMAIN_KEYS) {
    const r = PS.composePrompt(d, '深夜便利店里遇到的机器人', { weirdKey: 'weirdVal' }, '希望带点幽默感');
    assert.equal(r.domain, d);
    assert.ok(r.promptText.length > 200 && r.title.length > 0);
    assert.ok(r.promptText.includes('深夜便利店里遇到的机器人'));
    assert.ok(r.promptText.includes('希望带点幽默感'));
    assert.ok(r.fullCopyText.length > 0 && !/undefined/.test(r.promptText));
  }
});

test('optimizePromptOffline(system)：五段结构齐全且原文完整保留', () => {
  const original = '你是一个严厉又不缺幽默感的健身教练，别让用户偷懒，但别骂人。';
  const s = PS.optimizePromptOffline(original, { mode: 'system', goal: '更像私教陪练' });
  for (const h of ['角色与定位', '核心任务', '工作流程', '约束与边界', '输出格式']) {
    assert.ok(s.includes(h), `system 优化缺段「${h}」`);
  }
  assert.ok(s.includes(original));
  assert.ok(s.indexOf(original) > 0);
  assert.ok(s.includes('更像私教陪练'));
  assert.ok(!s.includes('undefined'));
});

test('optimizePromptOffline(user)：草稿扩写保留原句、无空洞占位括号、去 AI 味', () => {
  const draft = '帮我总结一下今天开会的内容';
  const s = PS.optimizePromptOffline(draft, { mode: 'user' });
  assert.ok(s.includes(draft));
  assert.ok(s.length > draft.length * 4);
  assert.ok(!s.includes('undefined') && !s.includes('[待填写]') && !s.includes('{{'));
  assert.ok(s.includes('禁忌') || s.includes('严禁'));
});

test('buildSystemOptimizeMetaPrompt：包含原始文本、只输出正文约束与目标模式', () => {
  const m1 = PS.buildSystemOptimizeMetaPrompt('你是一个翻译官', 'system');
  assert.ok(m1.includes('你是一个翻译官') && m1.includes('角色与定位') && m1.includes('只输出'));
  const m2 = PS.buildSystemOptimizeMetaPrompt('帮我写周报', 'user');
  assert.ok(m2.includes('帮我写周报') && m2.includes('用户提问提示词'));
});

test('extractPromptFromReply：剥离代码围栏、客套开场与尾注，异常输入回退原文', () => {
  const raw = '你是一个专业的产品经理。\n\n1. 先梳理需求';
  const wrapped = `好的，为您优化后的提示词如下：\n\n\`\`\`text\n${raw}\n\`\`\`\n\n以上优化版本保留了你原来的核心要求，可以直接使用。`;
  assert.equal(PS.extractPromptFromReply(wrapped), raw);
  assert.equal(PS.extractPromptFromReply(`\`\`\`markdown\n${raw}\n\`\`\``), raw);
  assert.equal(PS.extractPromptFromReply(raw), raw);
  assert.equal(PS.extractPromptFromReply(''), '');
});

console.log(`\n${passed} passed`);
