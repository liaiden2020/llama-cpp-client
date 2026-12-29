'use strict';

/**
 * 技能包解析与归一化（主进程 / Node 单测共用）
 * 支持解析标准 Agent Skills 的 SKILL.md：YAML frontmatter（name / description / license 等）+ Markdown 正文。
 * 只把技能当作文本指令处理，绝不执行技能目录中的脚本。
 */

const SKILL_CATEGORIES = [
  { key: 'all', label: '全部技能', shortLabel: '全部', desc: '浏览已安装的全部聊天技能', icon: 'grid' },
  { key: 'office', label: '文档与办公', shortLabel: '文档办公', desc: 'Word / Excel / PPT / PDF、文档共创与内部沟通', icon: 'briefcase' },
  { key: 'dev', label: '编程开发', shortLabel: '编程开发', desc: '调试、TDD、需求澄清、实施计划、前端与 MCP 工程方法', icon: 'code' },
  { key: 'visual', label: '视觉设计', shortLabel: '视觉设计', desc: '海报视觉、品牌规范、主题配色与 Web 界面审查', icon: 'pen' },
  { key: 'study', label: '学习与创作', shortLabel: '学习创作', desc: '学习、写作与创意方法', icon: 'book' },
  { key: 'ops', label: '模型与工具', shortLabel: '模型工具', desc: '技能制作、模型体检、找模型与提示词工坊', icon: 'wrench' }
];

const CATEGORY_KEYS = SKILL_CATEGORIES.filter((c) => c.key !== 'all').map((c) => c.key);
const ICON_KEYS = [
  'spark', 'code', 'pen', 'translate', 'summary', 'coach', 'book', 'bolt', 'stethoscope', 'compass',
  'grid', 'briefcase', 'check', 'wrench', 'download', 'wand'
];
const MAX_PROMPT_CHARS = 8000;
const MAX_IMPORT_BYTES = 200 * 1024;
const MAX_NAME_CHARS = 24;
const MAX_DESC_CHARS = 80;

function stableHash(str) {
  let h = 2166136261;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function cleanScalar(v) {
  let s = String(v == null ? '' : v).trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).replace(/\\"/g, '"').replace(/\\'/g, "'");
  }
  return s.replace(/\s+/g, ' ').trim();
}

function parseFrontmatter(raw) {
  const text = String(raw == null ? '' : raw).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const m = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  if (!m) return { data: {}, body: text, hasFrontmatter: false };
  const data = {};
  const lines = m[1].split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const kv = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].trim();
    if (val === '|' || val === '>' || val === '|-' || val === '>-') {
      const fold = val.startsWith('>');
      const buf = [];
      let j = i + 1;
      while (j < lines.length && (/^[ \t]+/.test(lines[j]) || lines[j].trim() === '')) {
        buf.push(lines[j].replace(/^[ \t]+/, ''));
        j += 1;
      }
      i = j - 1;
      val = fold ? buf.join(' ').trim() : buf.join('\n').trim();
    }
    data[key] = val;
  }
  return { data, body: text.slice(m[0].length).trim(), hasFrontmatter: true };
}

function normalizeCategory(cat, fallback = 'study') {
  const c = String(cat || '').trim().toLowerCase();
  return CATEGORY_KEYS.includes(c) ? c : fallback;
}

function normalizeName(raw) {
  const s = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  return Array.from(s).slice(0, MAX_NAME_CHARS).join('');
}

function normalizeDesc(raw) {
  const s = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  return Array.from(s).slice(0, MAX_DESC_CHARS).join('');
}

function normalizePrompt(raw) {
  let s = String(raw == null ? '' : raw).replace(/\0/g, '').replace(/\r\n?/g, '\n').trim();
  if (s.length > MAX_PROMPT_CHARS) {
    s = s.slice(0, MAX_PROMPT_CHARS) + '\n\n（原文过长，已截断；完整原文见来源链接。）';
  }
  return s;
}

function normalizeIcon(icon) {
  return ICON_KEYS.includes(icon) ? icon : 'spark';
}

function normalizeSuggestions(list, name) {
  const arr = Array.isArray(list) ? list : [];
  const out = arr
    .map((s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 3)
    .map((s) => Array.from(s).slice(0, 120).join(''));
  while (out.length < 3) {
    out.push(out.length === 0 ? `用「${name || '这个技能'}」帮我处理一个任务` : out.length === 1 ? '先给我一个执行步骤清单' : '检查结果并告诉我下一步');
  }
  return out;
}

function normalizeKeywords(input, opts = {}) {
  let rawList = [];
  if (Array.isArray(input)) rawList = input;
  else if (typeof input === 'string') {
    rawList = input
      .replace(/^\[|\]$/g, '')
      .split(/[,，、;；\n]+/)
      .map((s) => s.replace(/^["'\s]+|["'\s]+$/g, ''));
  }
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    const k = String(item == null ? '' : item).replace(/\s+/g, ' ').trim();
    if (!k || k.length < 2 || k.length > 28) continue;
    const key = k.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(k);
    if (out.length >= 12) break;
  }
  // v4.3：导入技能未显式写 keywords 时，从名称派生兜底触发词（完整名称 + 有区分度的英文词）
  if (!out.length && opts.imported && opts.name) {
    const name = String(opts.name).replace(/\s+/g, ' ').trim();
    if (name.length >= 2) out.push(name);
    const stop = new Set(['skill', 'prompt', 'tool', 'tools', 'helper', 'assistant', 'writer', 'studio', 'expert']);
    for (const token of name.toLowerCase().split(/[\s\-_/·]+/)) {
      const t = token.trim();
      if (t.length >= 3 && /^[a-z0-9][a-z0-9.+#]*$/.test(t) && !stop.has(t) && !seen.has(t) && !out.some((x) => x.toLowerCase() === t)) {
        seen.add(t);
        out.push(t);
      }
      if (out.length >= 8) break;
    }
  }
  return out;
}

/** 归一化内置/导入技能对象为聊天技能（AgentCore 兼容结构） */
function normalizeSkill(raw, opts = {}) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const name = normalizeName(o.name || o.title);
  if (!name) return null;
  const desc = normalizeDesc(o.desc || o.description || '');
  const prompt = normalizePrompt(o.prompt || o.instructions || '');
  if (prompt.length < 10) return null;
  const id = String(o.id || '').trim() || `sk_${opts.imported ? 'u_' : ''}${stableHash(name + '|' + (o.source && o.source.url ? o.source.url : ''))}`;
  const src = o.source && typeof o.source === 'object' ? o.source : {};
  const source = {
    type: String(src.type || (opts.imported ? 'url' : 'github')),
    repo: String(src.repo || ''),
    path: String(src.path || ''),
    url: String(src.url || o.sourceUrl || opts.sourceUrl || ''),
    author: String(src.author || o.author || opts.author || ''),
    license: String(src.license || o.license || '')
  };
  return {
    id,
    name,
    icon: normalizeIcon(o.icon),
    category: normalizeCategory(o.category, opts.categoryFallback || 'study'),
    desc: desc || `已安装的聊天技能：${name}`,
    source,
    version: String(o.version || '1.0.0'),
    temperature: Number.isFinite(Number(o.temperature)) && Number(o.temperature) >= 0 && Number(o.temperature) <= 2
      ? Math.round(Number(o.temperature) * 100) / 100
      : 0.4,
    prompt,
    keywords: normalizeKeywords(o.keywords || o.triggers || o.tags, { imported: !!opts.imported, name }),
    suggestions: normalizeSuggestions(o.suggestions, name),
    tools: [],
    builtin: false,
    isSkill: true,
    imported: !!opts.imported,
    skillSource: opts.imported ? 'imported' : 'bundled'
  };
}

/**
 * 解析用户从 GitHub / skills 市场复制的 SKILL.md。
 * opts: { category, sourceUrl, icon, author, license }
 */
function parseSkillMarkdown(raw, opts = {}) {
  const text = String(raw == null ? '' : raw);
  if (Buffer.byteLength(text, 'utf8') > MAX_IMPORT_BYTES) {
    return { ok: false, error: `SKILL.md 超过 ${Math.round(MAX_IMPORT_BYTES / 1024)}KB，已拒绝导入` };
  }
  if (!text.trim()) return { ok: false, error: 'SKILL.md 内容为空' };
  const fm = parseFrontmatter(text);
  const data = fm.data || {};
  const body = fm.body || '';
  const heading = /^#\s+(.+)$/m.exec(body);
  const name = normalizeName(data.name || (heading ? heading[1] : '') || opts.name || '');
  if (!name) return { ok: false, error: 'SKILL.md 缺少 name（frontmatter）或一级标题' };
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(String(data.name || '').trim()) && data.name) {
    // 名称不合法时仍允许导入，但提示 name 规范
  }
  const description = cleanScalar(data.description || data.desc || opts.description || '');
  const prompt = normalizePrompt(body);
  if (prompt.length < 10) return { ok: false, error: 'SKILL.md 正文太短，无法作为聊天技能' };
  const sourceUrl = String(opts.sourceUrl || data.source || data.url || '').trim();
  const slug = String(data.name || name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'skill';
  const id = `sk_u_${slug}_${stableHash(sourceUrl + '|' + name)}`;
  const source = {
    type: sourceUrl ? (opts.sourceType || 'url') : 'manual',
    repo: String(opts.repo || ''),
    path: String(opts.path || 'SKILL.md'),
    url: sourceUrl,
    author: String(opts.author || data.author || (data.metadata && data.metadata.author) || ''),
    license: String(opts.license || data.license || '')
  };
  const skill = normalizeSkill(
    {
      id,
      name,
      icon: opts.icon || data.icon || 'spark',
      category: opts.category || data.category || 'study',
      desc: description || `导入自 SKILL.md 的聊天技能：${name}`,
      source,
      version: String(data.version || '1.0.0'),
      temperature: 0.4,
      prompt,
      keywords: data.keywords || data.triggers || data.tags || opts.keywords || '',
      suggestions: opts.suggestions
    },
    { imported: true, categoryFallback: 'study' }
  );
  if (!skill) return { ok: false, error: 'SKILL.md 解析后不是有效技能' };
  return { ok: true, skill, hasFrontmatter: fm.hasFrontmatter };
}

/** 从 GitHub URL / raw URL 推导可下载的 raw 地址（只接受 github.com / raw.githubusercontent.com / 任意 http(s) 直链） */
function resolveSkillRawUrl(input) {
  const s = String(input == null ? '' : input).trim();
  if (!s) return '';
  let u;
  try {
    u = new URL(s);
  } catch {
    return '';
  }
  if (!/^https?:$/.test(u.protocol)) return '';
  if (u.hostname === 'raw.githubusercontent.com') return u.toString();
  if (u.hostname === 'github.com') {
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length >= 5 && parts[2] === 'blob') {
      const owner = parts[0];
      const repo = parts[1];
      const rest = parts.slice(3).join('/');
      return `https://raw.githubusercontent.com/${owner}/${repo}/${rest}`;
    }
    if (parts.length >= 2) {
      // 仓库目录：默认尝试 main / master 分支的 SKILL.md，优先 main
      const owner = parts[0];
      const repo = parts[1];
      const rest = parts.slice(4).join('/');
      if (parts[2] === 'tree' && rest) return `https://raw.githubusercontent.com/${owner}/${repo}/${parts[3]}/${rest.replace(/\/?$/, '')}/SKILL.md`;
    }
  }
  return u.toString();
}

module.exports = {
  SKILL_CATEGORIES,
  CATEGORY_KEYS,
  ICON_KEYS,
  MAX_PROMPT_CHARS,
  MAX_IMPORT_BYTES,
  parseFrontmatter,
  parseSkillMarkdown,
  normalizeSkill,
  normalizeCategory,
  resolveSkillRawUrl,
  stableHash
};