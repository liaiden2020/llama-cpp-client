'use strict';
/* v3.3 单测：models-preset.js 的 mmproj 配对与 INI 生成（不依赖模型/端口） */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isMmprojFile, discoverMmprojFiles, buildModelsPresetIni } = require('../src/main/models-preset');

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

test('isMmprojFile 识别常见命名', () => {
  assert.equal(isMmprojFile('mmproj-BF16.gguf'), true);
  assert.equal(isMmprojFile('Qwen4.mmproj-f16.gguf'), true);
  assert.equal(isMmprojFile('Qwen4-Q4_K_M.gguf'), false);
  assert.equal(isMmprojFile('notes.txt'), false);
});

test('唯一子目录模型 + 根目录唯一 mmproj：按本机布局绑定', () => {
  const groups = [{ id: 'Q4_K_M', filePath: 'D:\\M\\Q4_K_M\\model-00001-of-00002.gguf', dir: 'D:\\M\\Q4_K_M' }];
  const projectors = [{ name: 'mmproj-BF16.gguf', filePath: 'D:\\M\\mmproj-BF16.gguf', dir: 'D:\\M', relDir: '' }];
  const r = buildModelsPresetIni(groups, projectors);
  assert.equal(r.sections.length, 1);
  assert.equal(r.sections[0].id, 'Q4_K_M');
  assert.equal(r.sections[0].pairReason, 'single-model-root');
  assert.match(r.ini, /^\[Q4_K_M\]$/m);
  assert.match(r.ini, /^model = D:\\M\\Q4_K_M\\model-00001-of-00002\.gguf$/m);
  assert.match(r.ini, /^mmproj = D:\\M\\mmproj-BF16\.gguf$/m);
});

test('同目录 mmproj 优先于根目录 mmproj', () => {
  const groups = [{ id: 'Qwen4', filePath: 'D:\\M\\Qwen4\\q.gguf', dir: 'D:\\M\\Qwen4' }];
  const projectors = [
    { name: 'mmproj-root.gguf', filePath: 'D:\\M\\mmproj-root.gguf', dir: 'D:\\M', relDir: '' },
    { name: 'mmproj-qwen4.gguf', filePath: 'D:\\M\\Qwen4\\mmproj-qwen4.gguf', dir: 'D:\\M\\Qwen4', relDir: 'Qwen4' }
  ];
  const r = buildModelsPresetIni(groups, projectors);
  assert.equal(r.sections.length, 1);
  assert.equal(r.sections[0].mmprojPath, 'D:\\M\\Qwen4\\mmproj-qwen4.gguf');
  assert.equal(r.sections[0].pairReason, 'same-dir');
});

test('多模型 + 根目录单一 mmproj 且无名称匹配：跳过不猜测', () => {
  const groups = [
    { id: 'ModelA', filePath: 'D:\\M\\A\\a.gguf', dir: 'D:\\M\\A' },
    { id: 'ModelB', filePath: 'D:\\M\\B\\b.gguf', dir: 'D:\\M\\B' }
  ];
  const projectors = [{ name: 'mmproj-BF16.gguf', filePath: 'D:\\M\\mmproj-BF16.gguf', dir: 'D:\\M', relDir: '' }];
  const r = buildModelsPresetIni(groups, projectors);
  assert.equal(r.sections.length, 0);
  assert.equal(r.ini, '');
  assert.equal(r.skipped.length, 2);
  assert.equal(r.skipped[0].reason, 'ambiguous-multi-model-root');
});

test('多模型 + 根目录 mmproj 名称唯一匹配时只绑定匹配项', () => {
  const groups = [
    { id: 'ModelA', filePath: 'D:\\M\\A\\a.gguf', dir: 'D:\\M\\A' },
    { id: 'ModelB', filePath: 'D:\\M\\B\\b.gguf', dir: 'D:\\M\\B' }
  ];
  const projectors = [{ name: 'mmproj-ModelB-BF16.gguf', filePath: 'D:\\M\\mmproj-ModelB-BF16.gguf', dir: 'D:\\M', relDir: '' }];
  const r = buildModelsPresetIni(groups, projectors);
  assert.equal(r.sections.length, 1);
  assert.equal(r.sections[0].id, 'ModelB');
  assert.equal(r.sections[0].pairReason, 'root-name-match');
});

test('同目录多个 mmproj 有歧义：跳过；名称唯一匹配才绑定', () => {
  const groups = [{ id: 'Alpha', filePath: 'D:\\M\\Alpha\\alpha.gguf', dir: 'D:\\M\\Alpha' }];
  const two = [
    { name: 'mmproj-one.gguf', filePath: 'D:\\M\\Alpha\\mmproj-one.gguf', dir: 'D:\\M\\Alpha', relDir: 'Alpha' },
    { name: 'mmproj-two.gguf', filePath: 'D:\\M\\Alpha\\mmproj-two.gguf', dir: 'D:\\M\\Alpha', relDir: 'Alpha' }
  ];
  assert.equal(buildModelsPresetIni(groups, two).sections.length, 0);
  const matched = [
    { name: 'mmproj-one.gguf', filePath: 'D:\\M\\Alpha\\mmproj-one.gguf', dir: 'D:\\M\\Alpha', relDir: 'Alpha' },
    { name: 'mmproj-Alpha.gguf', filePath: 'D:\\M\\Alpha\\mmproj-Alpha.gguf', dir: 'D:\\M\\Alpha', relDir: 'Alpha' }
  ];
  const r = buildModelsPresetIni(groups, matched);
  assert.equal(r.sections.length, 1);
  assert.match(r.sections[0].mmprojPath, /mmproj-Alpha\.gguf$/);
});

test('根目录模型 + 同目录 mmproj：正常绑定', () => {
  const groups = [{ id: 'RootModel', filePath: 'D:\\M\\RootModel.gguf', dir: 'D:\\M' }];
  const projectors = [{ name: 'mmproj-BF16.gguf', filePath: 'D:\\M\\mmproj-BF16.gguf', dir: 'D:\\M', relDir: '' }];
  const r = buildModelsPresetIni(groups, projectors);
  assert.equal(r.sections.length, 1);
  assert.equal(r.sections[0].mmprojPath, 'D:\\M\\mmproj-BF16.gguf');
});

test('无 mmproj / 空输入：返回空 INI，不抛错', () => {
  assert.equal(buildModelsPresetIni([], []).ini, '');
  const r = buildModelsPresetIni([{ id: 'TextOnly', filePath: 'D:\\M\\TextOnly.gguf', dir: 'D:\\M' }], []);
  assert.equal(r.ini, '');
  assert.equal(r.skipped[0].reason, 'no-projector');
});

test('非法 section id / 重复 id 不写坏 INI', () => {
  const groups = [
    { id: 'Bad]Id', filePath: 'D:\\M\\bad.gguf', dir: 'D:\\M' },
    { id: 'Dup', filePath: 'D:\\M\\dup1.gguf', dir: 'D:\\M' },
    { id: 'Dup', filePath: 'D:\\M\\dup2.gguf', dir: 'D:\\M' }
  ];
  const proj = [{ name: 'mmproj-Dup.gguf', filePath: 'D:\\M\\mmproj-Dup.gguf', dir: 'D:\\M', relDir: '' }];
  const r = buildModelsPresetIni(groups, proj);
  assert.equal(r.sections.length, 1);
  assert.equal(r.sections[0].id, 'Dup');
  assert.ok(r.skipped.some((s) => s.id === 'Bad]Id'));
  assert.ok(r.skipped.some((s) => s.id === 'Dup' && s.reason === 'duplicate-id'));
});

test('discoverMmprojFiles 只扫根目录与一级子目录，忽略普通 gguf', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-preset-test-'));
  try {
    fs.mkdirSync(path.join(tmp, 'Q4_K_M'));
    fs.mkdirSync(path.join(tmp, 'deep', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'mmproj-BF16.gguf'), 'x');
    fs.writeFileSync(path.join(tmp, 'Q4_K_M', 'mmproj-sub.gguf'), 'x');
    fs.writeFileSync(path.join(tmp, 'Q4_K_M', 'main.gguf'), 'x');
    fs.writeFileSync(path.join(tmp, 'deep', 'nested', 'mmproj-too-deep.gguf'), 'x');
    const files = discoverMmprojFiles(tmp);
    const names = files.map((f) => f.name).sort();
    assert.deepEqual(names, ['mmproj-BF16.gguf', 'mmproj-sub.gguf']);
    assert.equal(files.find((f) => f.name === 'mmproj-BF16.gguf').relDir, '');
    assert.equal(files.find((f) => f.name === 'mmproj-sub.gguf').relDir, 'Q4_K_M');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

console.log(`\nModels preset tests passed: ${passed}`);