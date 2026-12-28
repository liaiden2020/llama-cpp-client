'use strict';

/**
 * v4.1.0 技能安装：把两个高星、自包含的提示词技能写入真实技能库。
 * - 全能生图提示词：davidondrej/skills（MIT）的 skills/image-prompt/SKILL.md
 * - Seedance 2.0 中文视频提示词：dexhunter/seedance2-skill（MIT）的 zh/SKILL.md
 * 用法：node scripts/install-v41-skills.js [--user-data=<dir>]
 */

const fs = require('node:fs');
const path = require('node:path');
const { createSkillStore } = require('../src/main/skill-store');

const SKILLS = [
  {
    key: 'image-prompt',
    url: 'https://github.com/davidondrej/skills/blob/main/skills/image-prompt/SKILL.md',
    opts: { category: 'visual', author: 'David Ondrej', license: 'MIT' }
  },
  {
    key: 'seedance-prompt-zh',
    url: 'https://github.com/dexhunter/seedance2-skill/blob/main/zh/SKILL.md',
    opts: { category: 'visual', author: 'dexhunter', license: 'MIT' }
  }
];

function argValue(name) {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : '';
}

(async () => {
  const userDataDir = argValue('user-data') || path.join(process.env.APPDATA || '', 'Llama 启动台');
  if (!userDataDir) throw new Error('无法确定 userData 目录，请传 --user-data=<dir>');
  const store = createSkillStore({ userDataDir });
  if (fs.existsSync(store.storeFile)) {
    const backup = `${store.storeFile}.bak-${Date.now()}`;
    fs.copyFileSync(store.storeFile, backup);
    console.log(`已备份技能库 -> ${backup}`);
  }
  for (const item of SKILLS) {
    const res = await store.installFromUrl(item.url, item.opts);
    if (!res || !res.ok) {
      console.error(`安装失败 ${item.key}: ${res && res.error}`);
      process.exitCode = 1;
      return;
    }
    const s = res.skill;
    console.log(
      `已安装 ${item.key}: id=${s.id} name=${s.name} category=${s.category} ` +
      `promptChars=${s.prompt.length} truncated=${s.prompt.includes('已截断')} ` +
      `source=${s.source.repo}/${s.source.path} license=${s.source.license}`
    );
  }
  const list = store.listSkills();
  console.log(`技能库：bundled=${list.bundledCount} imported=${list.importedCount} store=${list.storePath}`);
  for (const s of list.skills.filter((s) => s.imported)) {
    console.log(`- ${s.name} | ${s.desc} | ${s.source.author} · ${s.source.repo} · ${s.source.license}`);
  }
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});