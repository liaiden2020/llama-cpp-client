'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CATALOG, SKILL_CATEGORIES } = require('../src/skills/catalog');
const AgentCore = require('../src/renderer/agent-core');
const {
  parseFrontmatter,
  parseSkillMarkdown,
  resolveSkillRawUrl,
  normalizeSkill,
  MAX_PROMPT_CHARS
} = require('../src/shared/skill-pack');
const { createSkillStore } = require('../src/main/skill-store');

let passed = 0;
const tests = [];
function test(name, fn) {
  tests.push([name, fn]);
}

console.log('v3.5 skills unit tests');

test('内置技能目录：30 个、6 个分类（含学习与创作 8 个）、字段与来源合法', () => {
  assert.equal(CATALOG.length, 30);
  assert.equal(new Set(CATALOG.map((s) => s.id)).size, 30);
  assert.deepEqual(SKILL_CATEGORIES.map((c) => c.key), ['all', 'office', 'dev', 'visual', 'study', 'ops']);
  assert.deepEqual(SKILL_CATEGORIES.find((c) => c.key === 'study'), {
    key: 'study',
    label: '学习与创作',
    shortLabel: '学习创作',
    desc: '学习教练、批判性思维、文献研读、文章与剧本创作',
    icon: 'book'
  });
  const catCount = {};
  for (const s of CATALOG) {
    catCount[s.category] = (catCount[s.category] || 0) + 1;
    assert.ok(AgentCore.ICON_KEYS.includes(s.icon), `${s.id} icon 非法`);
    assert.ok(s.name.length <= 24, `${s.id} 名称超长`);
    assert.ok(s.desc.length > 0 && s.desc.length <= 80, `${s.id} 简介长度非法: ${s.desc.length}`);
    assert.ok(s.prompt.length >= 100 && s.prompt.length <= 5000, `${s.id} prompt 长度 ${s.prompt.length}`);
    assert.ok(Array.isArray(s.suggestions) && s.suggestions.length === 3, `${s.id} 建议数不为 3`);
    assert.ok(s.source && /^https:\/\/github\.com\//.test(s.source.url), `${s.id} 缺少 GitHub 来源`);
    assert.ok(s.source.repo && s.source.path && s.source.author && s.source.license, `${s.id} 来源元数据不完整`);
  }
  assert.deepEqual(catCount, { office: 6, dev: 11, visual: 4, study: 8, ops: 1 });
  assert.deepEqual(
    CATALOG.filter((s) => s.category === 'study').map((s) => s.id).sort(),
    [
      'sk_copywriting', 'sk_critical-thinking', 'sk_humanizer-zh', 'sk_literature-review',
      'sk_screenplay-dialogue', 'sk_screenplay-structure', 'sk_teach', 'sk_writing-shape'
    ]
  );
});

test('学习与创作技能：学习/创作两类均有权威来源且覆盖 5 个仓库', () => {
  const study = CATALOG.filter((s) => s.category === 'study');
  const repos = new Set(study.map((s) => s.source.repo));
  assert.deepEqual([...repos].sort(), [
    'K-Dense-AI/scientific-agent-skills',
    'coreyhaines31/marketingskills',
    'jtydhr88/screenwriting-skills',
    'mattpocock/skills',
    'op7418/Humanizer-zh'
  ]);
  for (const s of study) {
    assert.equal(s.source.type, 'github');
    assert.ok(s.source.url.startsWith(`https://github.com/${s.source.repo}/`), `${s.id} 来源 URL 与 repo 不一致`);
    assert.ok(s.prompt.length >= 200 && s.prompt.length <= 5000, `${s.id} prompt 长度 ${s.prompt.length}`);
    assert.ok(s.temperature >= 0 && s.temperature <= 1.2, `${s.id} temperature 非法`);
  }
});

test('normalizeSkillAgents：接受内置技能，过滤非法 id 并补齐字段', () => {
  const raw = CATALOG.map((s) => normalizeSkill(s, { imported: false, categoryFallback: 'study' }));
  const list = AgentCore.normalizeSkillAgents(raw);
  assert.equal(list.length, 30);
  assert(list.every((s) => s.isSkill && !s.builtin && Array.isArray(s.tools) && s.tools.length === 0));
  assert(list.every((s) => s.suggestions.length === 3));
  const bad = AgentCore.normalizeSkillAgents([
    { id: 'u_bad', name: 'bad', prompt: 'x', category: 'dev' },
    { id: 'sk_good1', name: '测试技能', prompt: '这是一段足够长的聊天技能指令。', category: 'visual' }
  ]);
  assert.equal(bad.length, 1);
  assert.equal(bad[0].category, 'visual');
  const longPrompt = '长'.repeat(7290);
  const longSkill = AgentCore.normalizeSkillAgents([
    { id: 'sk_u_long_1', name: '长技能', prompt: longPrompt, category: 'visual', imported: true }
  ]);
  assert.equal(longSkill.length, 1);
  assert.equal(longSkill[0].prompt.length, 7290, '渲染层不得把 6000–8000 字技能截断');
});

test('parseFrontmatter / parseSkillMarkdown：解析标准 SKILL.md 并限长', () => {
  const raw = `---\nname: demo-skill\ndescription: "演示技能，用于测试解析"\nlicense: MIT\n---\n# Demo Skill\n\n## 使用方法\n\n先做 A，再做 B，最后检查 C。\n`;
  const fm = parseFrontmatter(raw);
  assert.equal(fm.data.name, 'demo-skill');
  assert.equal(fm.data.license, 'MIT');
  assert(fm.body.includes('先做 A'));
  const res = parseSkillMarkdown(raw, { category: 'dev', sourceUrl: 'https://github.com/a/b/blob/main/skills/demo/SKILL.md', author: 'Tester' });
  assert.equal(res.ok, true);
  assert(res.skill.id.startsWith('sk_u_demo-skill_'));
  assert.equal(res.skill.category, 'dev');
  assert.equal(res.skill.imported, true);
  assert.equal(res.skill.source.author, 'Tester');
  assert.equal(res.skill.source.repo, '');
  const noName = parseSkillMarkdown('---\ndescription: x\n---\nshort', {});
  assert.equal(noName.ok, false);
});

test('parseSkillMarkdown：超长正文截断到 MAX_PROMPT_CHARS 并保留截断提示', () => {
  assert.equal(MAX_PROMPT_CHARS, 8000);
  const res = parseSkillMarkdown(`---\nname: long-skill\ndescription: 长文\n---\n${'步骤'.repeat(5000)}`, { category: 'study' });
  assert.equal(res.ok, true);
  assert(res.skill.prompt.length < MAX_PROMPT_CHARS + 200);
  assert(res.skill.prompt.includes('已截断'));
  assert.equal(res.skill.prompt.slice(0, MAX_PROMPT_CHARS).length, MAX_PROMPT_CHARS);
});

test('resolveSkillRawUrl：GitHub blob / tree / raw 与非法协议', () => {
  assert.equal(
    resolveSkillRawUrl('https://github.com/anthropics/skills/blob/main/skills/pdf/SKILL.md'),
    'https://raw.githubusercontent.com/anthropics/skills/main/skills/pdf/SKILL.md'
  );
  assert.equal(
    resolveSkillRawUrl('https://github.com/anthropics/skills/tree/main/skills/pdf'),
    'https://raw.githubusercontent.com/anthropics/skills/main/skills/pdf/SKILL.md'
  );
  assert.equal(resolveSkillRawUrl('https://raw.githubusercontent.com/a/b/main/SKILL.md'), 'https://raw.githubusercontent.com/a/b/main/SKILL.md');
  assert.equal(resolveSkillRawUrl('file:///C:/secret.txt'), '');
  assert.equal(resolveSkillRawUrl('javascript:alert(1)'), '');
  assert.equal(resolveSkillRawUrl('not a url'), '');
});

test('skill-store：内置列表 + UI 导入去重 + 持久化 + 移除 + 拒绝移除内置', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-skills-test-'));
  const sample = `---\nname: my-custom-skill\ndescription: 本地导入的测试技能\nlicense: MIT\n---\n# My Custom Skill\n\n1. 先确认输入。\n2. 再输出结构化结果。\n3. 最后检查边界。\n`;
  let fetchCalls = [];
  const store = createSkillStore({
    userDataDir: tmp,
    fetchImpl: async (url) => {
      fetchCalls.push(url);
      return {
        ok: true,
        status: 200,
        headers: { get: () => String(Buffer.byteLength(sample)) },
        text: async () => sample
      };
    }
  });
  const listed = store.listSkills();
  assert.equal(listed.ok, true);
  assert.equal(listed.skills.length, 30);
  assert.equal(listed.bundledCount, 30);
  assert.equal(listed.importedCount, 0);

  const r1 = await store.installFromUrl('https://github.com/acme/skills/blob/main/skills/custom/SKILL.md', { category: 'dev' });
  assert.equal(r1.ok, true);
  assert.equal(r1.skill.name, 'my-custom-skill');
  assert.equal(r1.skill.category, 'dev');
  assert.equal(fetchCalls[0], 'https://raw.githubusercontent.com/acme/skills/main/skills/custom/SKILL.md');
  assert(fs.existsSync(path.join(tmp, 'skills.json')));
  assert.equal(store.listSkills().importedCount, 1);

  // 重复导入同一来源 + 同名应覆盖而不是堆积
  const r2 = await store.installFromUrl('https://github.com/acme/skills/blob/main/skills/custom/SKILL.md', { category: 'dev' });
  assert.equal(r2.ok, true);
  assert.equal(store.listSkills().importedCount, 1, '同一来源同名技能应覆盖而不是堆积');
});
test('skill-store：重复导入去重与移除导入技能', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-skills-test2-'));
  const sample = `---\nname: dup-skill\ndescription: 去重测试\n---\n# Dup\n\n这是一段足够长的技能正文，用于验证去重与移除。\n`;
  const fetchImpl = async () => ({ ok: true, status: 200, headers: { get: () => '100' }, text: async () => sample });
  const store = createSkillStore({ userDataDir: tmp, fetchImpl });
  const u = 'https://github.com/acme/skills/blob/main/skills/dup/SKILL.md';
  const a = await store.installFromUrl(u, { category: 'office' });
  const b = await store.installFromUrl(u, { category: 'office' });
  assert.equal(a.ok && b.ok, true);
  assert.equal(store.listSkills().importedCount, 1, '重复导入同一来源同名技能应覆盖');
  const id = a.skill.id;
  assert.equal(store.remove('skill-docx').ok, false, '内置技能不可移除');
  assert.equal(store.remove('sk_not_exist').ok, false);
  assert.equal(store.remove(id).ok, true);
  assert.equal(store.listSkills().importedCount, 0);
  // 新实例读取磁盘持久化
  fs.writeFileSync(path.join(tmp, 'skills.json'), JSON.stringify({ version: 1, imported: [a.skill] }));
  const store2 = createSkillStore({ userDataDir: tmp, fetchImpl });
  assert.equal(store2.listSkills().importedCount, 1);
});

test('skill-store：HTML 页面 / 无效链接 / 超大响应被拒绝', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-skills-test3-'));
  const htmlStore = createSkillStore({ userDataDir: tmp, fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => '100' }, text: async () => '<!DOCTYPE html><html>not skill</html>' }) });
  const r1 = await htmlStore.installFromUrl('https://github.com/a/b/blob/main/SKILL.md', { category: 'dev' });
  assert.equal(r1.ok, false);
  assert(r1.error.includes('网页'));
  const bad = await htmlStore.installFromUrl('file:///etc/passwd', { category: 'dev' });
  assert.equal(bad.ok, false);
  const httpErr = await createSkillStore({ userDataDir: tmp, fetchImpl: async () => ({ ok: false, status: 404, headers: { get: () => '0' }, text: async () => '' }) }).installFromUrl('https://raw.githubusercontent.com/a/b/main/SKILL.md', {});
  assert(httpErr.error.includes('404'));
  const bigStore = createSkillStore({ userDataDir: tmp, fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => String(999999) }, text: async () => '' }) });
  const big = await bigStore.installFromUrl('https://raw.githubusercontent.com/a/b/main/SKILL.md', {});
  assert(big.error.includes('200KB'));
});

(async () => {
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log('  ok  ' + name);
      passed += 1;
    } catch (err) {
      console.error('  FAIL ' + name + '\n' + (err && err.stack || err));
      process.exitCode = 1;
    }
  }
  console.log(`\nv3.5 skills unit tests: ${passed}/${tests.length} passed`);
})();