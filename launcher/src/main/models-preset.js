'use strict';

/**
 * 多模态模型预设生成（v3.3）
 *
 * 背景：llama.cpp router 以 `--models-dir` 扫描目录时，不会把放在模型根目录的
 * mmproj 配件自动绑定给子目录里的主模型（已实测：/v1/models input_modalities 仅 text）。
 * 这里把「无歧义可判定」的模型 + mmproj 写成 `--models-preset` INI，与 --models-dir
 * 同时传入；llama.cpp 会按模型路径去重（已实测 count=1）。
 *
 * 只做无歧义配对：同目录唯一 mmproj、唯一主模型 + 根目录唯一 mmproj、或文件名与模型 id
 * 唯一匹配；有歧义时跳过，避免把视觉配件错挂到纯文本模型上导致加载失败。
 */

const path = require('node:path');
const fs = require('node:fs');

function isMmprojFile(name) {
  const s = String(name || '');
  return /^mmproj[-_.]/i.test(s) || /[-_.]mmproj[-_.]/i.test(s);
}

function sameDir(a, b) {
  const na = path.resolve(String(a || '')).toLowerCase();
  const nb = path.resolve(String(b || '')).toLowerCase();
  return na === nb;
}

function safeNameMatch(projectorName, groupId) {
  const p = String(projectorName || '').toLowerCase();
  const id = String(groupId || '').toLowerCase();
  if (!id || id.length < 2) return false;
  return p.includes(id);
}

/** 扫描模型根目录与一级子目录中的 mmproj .gguf（与 router --models-dir 的扫描深度一致） */
function discoverMmprojFiles(modelsDir) {
  const dir = String(modelsDir || '').trim();
  if (!dir) return [];
  const out = [];
  const scan = (targetDir, relDir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(targetDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isFile() || !/\.gguf$/i.test(e.name) || !isMmprojFile(e.name)) continue;
      out.push({
        name: e.name,
        filePath: path.join(targetDir, e.name),
        dir: targetDir,
        relDir: relDir || ''
      });
    }
  };
  scan(dir, '');
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out.sort((a, b) => a.filePath.localeCompare(b.filePath));
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    scan(path.join(dir, e.name), e.name);
  }
  return out.sort((a, b) => a.filePath.localeCompare(b.filePath));
}

/**
 * 为一个主模型组选择 mmproj。
 * @returns {{ projector: object|null, reason: string }}
 */
function pairProjectorForGroup(group, allGroups, projectors) {
  const same = projectors.filter((p) => sameDir(p.dir, group.dir));
  if (same.length === 1) return { projector: same[0], reason: 'same-dir' };
  if (same.length > 1) {
    const matches = same.filter((p) => safeNameMatch(p.name, group.id));
    if (matches.length === 1) return { projector: matches[0], reason: 'same-dir-name-match' };
    return { projector: null, reason: 'ambiguous-same-dir' };
  }

  const root = projectors.filter((p) => !p.relDir);
  if (!root.length) return { projector: null, reason: 'no-projector' };

  // 本机布局：模型在 Q4_K_M/ 子目录，mmproj-BF16.gguf 在模型根目录，且全局只有一个主模型。
  if (allGroups.length === 1 && root.length === 1) return { projector: root[0], reason: 'single-model-root' };

  const matches = root.filter((p) => safeNameMatch(p.name, group.id));
  if (matches.length === 1) return { projector: matches[0], reason: 'root-name-match' };
  return { projector: null, reason: root.length > 1 ? 'ambiguous-root' : 'ambiguous-multi-model-root' };
}

/**
 * 生成 `--models-preset` INI 文本。
 * @param {Array<{id:string,filePath:string,dir?:string}>} groups
 * @param {Array<{name:string,filePath:string,dir:string,relDir?:string}>} projectors
 */
function buildModelsPresetIni(groups, projectors) {
  const list = Array.isArray(groups) ? groups : [];
  const projs = Array.isArray(projectors) ? projectors : [];
  const sections = [];
  const skipped = [];
  const seenIds = new Set();

  for (const group of list) {
    if (!group || !group.filePath) continue;
    const id = String(group.id || '').trim();
    const modelPath = String(group.filePath);
    if (!id || /[\[\]\r\n]/.test(id) || /[\r\n]/.test(modelPath)) {
      skipped.push({ id, reason: 'invalid-id-or-path' });
      continue;
    }
    if (seenIds.has(id)) {
      skipped.push({ id, reason: 'duplicate-id' });
      continue;
    }
    seenIds.add(id);
    const dir = group.dir || path.dirname(modelPath);
    const { projector, reason } = pairProjectorForGroup({ ...group, dir }, list, projs);
    if (!projector) {
      skipped.push({ id, reason });
      continue;
    }
    const mmprojPath = String(projector.filePath || '');
    if (!mmprojPath || /[\r\n]/.test(mmprojPath)) {
      skipped.push({ id, reason: 'invalid-projector-path' });
      continue;
    }
    sections.push({ id, modelPath, mmprojPath, pairReason: reason });
  }

  if (!sections.length) return { ini: '', sections, skipped };
  const lines = ['; Llama 启动台自动生成 · 为无歧义的多模态模型绑定 mmproj（请勿手动编辑）'];
  for (const s of sections) {
    lines.push(`[${s.id}]`);
    lines.push(`model = ${s.modelPath}`);
    lines.push(`mmproj = ${s.mmprojPath}`);
    lines.push('');
  }
  return { ini: `${lines.join('\n').trimEnd()}\n`, sections, skipped };
}

module.exports = {
  isMmprojFile,
  discoverMmprojFiles,
  pairProjectorForGroup,
  buildModelsPresetIni
};