'use strict';

/**
 * 聊天技能库存储（主进程）
 * - 内置目录：src/skills/catalog.js（随应用打包，始终可用）
 * - 用户导入：userData/skills.json（只保存解析后的文本指令，不执行任何技能脚本）
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  parseSkillMarkdown,
  normalizeSkill,
  normalizeCategory,
  resolveSkillRawUrl,
  MAX_IMPORT_BYTES
} = require('../shared/skill-pack');

/**
 * v3.6.3（Q-SKILL-002）：把导入技能时 fetch 抛出的原生英文错误（如「This operation was aborted」）
 * 统一映射为可读中文原因，保留「下载 SKILL.md 失败：」前缀便于界面与测试识别。
 */
function classifyImportFetchError(err, ac) {
  const raw = String((err && err.message) || err || '').trim();
  const aborted = !!(ac && ac.signal && ac.signal.aborted) || (err && err.name === 'AbortError') || /aborted|timeout|timed ?out/i.test(raw);
  if (aborted) return '下载超时（15 秒未响应），请检查网络或链接后重试';
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|socket hang up|UND_ERR_/i.test(raw)) {
    return '无法连接目标服务器，请检查网络或链接后重试';
  }
  return raw || '未知错误';
}

function createSkillStore(options = {}) {
  const userDataDir = options.userDataDir;
  if (!userDataDir) throw new Error('skill-store: userDataDir required');
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const catalogPath = options.catalogPath || path.join(__dirname, '..', 'skills', 'catalog.js');
  const storeFile = path.join(userDataDir, 'skills.json');
  const maxImported = 100;

  function loadBundled() {
    try {
      delete require.cache[require.resolve(catalogPath)];
      const mod = require(catalogPath);
      const list = mod && Array.isArray(mod.CATALOG) ? mod.CATALOG : [];
      return list.map((s) => normalizeSkill(s, { imported: false, categoryFallback: 'study' })).filter(Boolean);
    } catch (err) {
      console.warn('[skills] 读取内置技能目录失败：', err && err.message);
      return [];
    }
  }

  function readStore() {
    try {
      const raw = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
      const imported = Array.isArray(raw && raw.imported) ? raw.imported : [];
      return {
        version: 1,
        imported: imported
          .map((s) => normalizeSkill(s, { imported: true, categoryFallback: 'study' }))
          .filter(Boolean)
          .slice(0, maxImported)
      };
    } catch {
      return { version: 1, imported: [] };
    }
  }

  function writeStore(store) {
    fs.mkdirSync(userDataDir, { recursive: true });
    const tmp = `${storeFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, imported: store.imported || [] }, null, 2), 'utf8');
    fs.renameSync(tmp, storeFile);
  }

  function listSkills() {
    const bundled = loadBundled();
    const store = readStore();
    const imported = store.imported;
    return {
      ok: true,
      skills: bundled.concat(imported),
      bundledCount: bundled.length,
      importedCount: imported.length,
      storePath: storeFile
    };
  }

  function saveImported(skill) {
    const store = readStore();
    const rest = store.imported.filter((s) => s.id !== skill.id);
    // 同一来源 + 同名技能的旧副本也覆盖，避免重复导入堆积
    const dedup = rest.filter((s) => !(s.name === skill.name && s.source && skill.source && s.source.url && s.source.url === skill.source.url));
    store.imported = [skill, ...dedup].slice(0, maxImported);
    writeStore(store);
    return skill;
  }

  async function installFromUrl(inputUrl, opts = {}) {
    const originalUrl = String(inputUrl == null ? '' : inputUrl).trim();
    const rawUrl = resolveSkillRawUrl(originalUrl);
    if (!rawUrl) return { ok: false, error: '请输入有效的 http(s) 链接（GitHub 文件页、raw 链接或 SKILL.md 直链）' };
    if (typeof fetchImpl !== 'function') return { ok: false, error: '当前环境不支持网络下载' };
    let res;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 15000);
    try {
      res = await fetchImpl(rawUrl, {
        signal: ac.signal,
        redirect: 'follow',
        headers: { 'User-Agent': 'LlamaLauncher-SkillImporter/3.6', Accept: 'text/plain, text/markdown, */*' }
      });
    } catch (err) {
      clearTimeout(timer);
      return { ok: false, error: `下载 SKILL.md 失败：${classifyImportFetchError(err, ac)}` };
    }
    clearTimeout(timer);
    if (!res.ok) return { ok: false, error: `下载 SKILL.md 失败：HTTP ${res.status}` };
    const len = Number(res.headers && res.headers.get ? res.headers.get('content-length') : 0);
    if (Number.isFinite(len) && len > MAX_IMPORT_BYTES) return { ok: false, error: 'SKILL.md 超过 200KB，已拒绝导入' };
    let text = '';
    try {
      text = await res.text();
    } catch (err) {
      return { ok: false, error: `读取 SKILL.md 失败：${(err && err.message) || err}` };
    }
    if (text.length > MAX_IMPORT_BYTES) return { ok: false, error: 'SKILL.md 超过 200KB，已拒绝导入' };
    if (/^\s*<!doctype html/i.test(text) || /^\s*<html[\s>]/i.test(text)) {
      return { ok: false, error: '该链接返回的是网页而不是 SKILL.md；github.com 请复制具体文件页或 raw 链接' };
    }
    let repo = '';
    let relPath = '';
    try {
      const u = new URL(rawUrl);
      if (u.hostname === 'raw.githubusercontent.com') {
        const parts = u.pathname.split('/').filter(Boolean);
        if (parts.length >= 3) {
          repo = `${parts[0]}/${parts[1]}`;
          relPath = parts.slice(3).join('/');
        }
      }
    } catch {
      /* 忽略 */
    }
    const parsed = parseSkillMarkdown(text, {
      category: normalizeCategory(opts.category, 'study'),
      sourceUrl: originalUrl || rawUrl,
      sourceType: 'url',
      repo,
      path: relPath || 'SKILL.md',
      author: opts.author || '',
      license: opts.license || ''
    });
    if (!parsed.ok) return { ok: false, error: parsed.error };
    saveImported(parsed.skill);
    return { ok: true, skill: parsed.skill, rawUrl };
  }

  function installFromText(text, opts = {}) {
    const parsed = parseSkillMarkdown(text, {
      category: normalizeCategory(opts.category, 'study'),
      sourceUrl: opts.sourceUrl || '',
      sourceType: opts.sourceUrl ? 'url' : 'manual',
      author: opts.author || '',
      license: opts.license || ''
    });
    if (!parsed.ok) return { ok: false, error: parsed.error };
    saveImported(parsed.skill);
    return { ok: true, skill: parsed.skill };
  }

  function remove(id) {
    const key = String(id || '');
    const store = readStore();
    const target = store.imported.find((s) => s.id === key);
    if (!target) return { ok: false, error: '只能移除你导入的技能；内置技能库始终保留' };
    store.imported = store.imported.filter((s) => s.id !== key);
    writeStore(store);
    return { ok: true, removed: key };
  }

  return { listSkills, installFromUrl, installFromText, remove, storeFile, catalogPath };
}

module.exports = { createSkillStore };