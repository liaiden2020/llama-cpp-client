'use strict';

/**
 * v4.8.0 架构 P1a · settings-store 单元测试（纯 Node）
 *
 * 覆盖 src/main/settings-store.js：
 *   1) 默认值自洽（DEFAULT_SETTINGS 每个可校验键都能通过 validateSettingsPatch 回环）
 *   2) validateSettingsPatch 原子白名单校验（任一非法整包拒绝、未知键过滤、数值/枚举边界与归一化）
 *   3) sanitizeSettings 读盘容错（逐键回退、旧键迁移、自定义加速源兼容）
 *   4) describeSettingsChange 变更提示（只列实际变化字段、无变化兜底、回调注入）
 *   5) createSettingsStore 读写（真实临时目录：保存/读取/缺文件/损坏/写失败）
 */

const assert = require('assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const relay = require(path.join(ROOT, 'src', 'main', 'settings-store.js'));
const {
  DEFAULT_PORT,
  DEFAULT_SETTINGS,
  SERVER_SETTING_KEYS,
  validateSettingsPatch,
  sanitizeSettings,
  describeSettingsChange,
  createSettingsStore
} = relay;

let passed = 0;
let failed = 0;
const results = [];
function test(name, fn) {
  try {
    fn();
    passed += 1;
    results.push({ name, ok: true });
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed += 1;
    results.push({ name, ok: false, error: (err && err.message) || String(err) });
    console.error(`  FAIL ${name} — ${(err && err.message) || err}`);
  }
}

// ---------------------------------------------------------------------------
// 1. 默认值自洽
// ---------------------------------------------------------------------------
test('默认端口 9931；SERVER_SETTING_KEYS 全部是 DEFAULT_SETTINGS 的键，且不含采样/主题等热更新键', () => {
  assert.strictEqual(DEFAULT_PORT, 9931);
  assert.strictEqual(DEFAULT_SETTINGS.port, 9931);
  for (const k of SERVER_SETTING_KEYS) assert.ok(k in DEFAULT_SETTINGS, `SERVER_SETTING_KEYS 含未知键 ${k}`);
  for (const hot of ['temperature', 'topP', 'topK', 'repeatPenalty', 'maxTokens', 'thinkingLevel', 'theme', 'netProxy', 'hfToken', 'systemPrompt']) {
    assert.ok(!SERVER_SETTING_KEYS.includes(hot), `${hot} 不应触发服务重启`);
  }
});

test('DEFAULT_SETTINGS 每个可校验键都能被 validateSettingsPatch 回环接受（不产生非法默认值）', () => {
  const nonPatchable = ['port', 'modelsDir', 'llamaExe'];
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (nonPatchable.includes(key)) continue;
    const r = validateSettingsPatch({ [key]: DEFAULT_SETTINGS[key] });
    assert.strictEqual(r.ok, true, `${key} 默认值被拒绝：${r.message}`);
    assert.ok(key in r.value || (key === 'hfProxy' && 'netProxy' in r.value), `${key} 未回传校验值`);
  }
});

// ---------------------------------------------------------------------------
// 2. validateSettingsPatch
// ---------------------------------------------------------------------------
test('任一键非法即整体拒绝（不产生部分写入）', () => {
  const r = validateSettingsPatch({ temperature: 0.5, ctxSize: -1 });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.value, null);
  assert.ok(r.message.includes('上下文长度'));
  const r2 = validateSettingsPatch({ theme: 'dark', batchSize: 10 });
  assert.strictEqual(r2.ok, false);
  assert.ok(r2.message.includes('批大小'));
});

test('白名单：port / modelsDir / llamaExe / 未知键被忽略，仅返回已知键的校验值', () => {
  const r = validateSettingsPatch({ temperature: 0.5, port: 9931, modelsDir: 'C:\\hack', llamaExe: 'C:\\evil.exe', evilKey: 123 });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.value, { temperature: 0.5 });
  const onlyBad = validateSettingsPatch({ port: 9931, modelsDir: 'C:\\hack' });
  assert.strictEqual(onlyBad.ok, true);
  assert.deepStrictEqual(onlyBad.value, {});
});

test('数值边界：ctxSize / gpuLayers / parallelSlots / threads / threadsBatch / batchSize / ubatchSize', () => {
  for (const v of [0, 1, 16384, 1048576]) assert.strictEqual(validateSettingsPatch({ ctxSize: v }).ok, true, `ctxSize=${v}`);
  for (const v of [-1, 1048577, 1.5, 'abc', '', null, true]) assert.strictEqual(validateSettingsPatch({ ctxSize: v }).ok, false, `ctxSize=${v}`);
  assert.strictEqual(validateSettingsPatch({ gpuLayers: ' AUTO ' }).value.gpuLayers, 'auto');
  assert.strictEqual(validateSettingsPatch({ gpuLayers: 'ALL' }).value.gpuLayers, 'all');
  assert.strictEqual(validateSettingsPatch({ gpuLayers: '35' }).value.gpuLayers, '35');
  assert.strictEqual(validateSettingsPatch({ gpuLayers: '99999' }).ok, false);
  assert.strictEqual(validateSettingsPatch({ gpuLayers: '' }).ok, false);

  assert.strictEqual(validateSettingsPatch({ parallelSlots: -1 }).value.parallelSlots, -1);
  assert.strictEqual(validateSettingsPatch({ parallelSlots: 64 }).ok, true);
  assert.strictEqual(validateSettingsPatch({ parallelSlots: 0 }).ok, false);
  assert.strictEqual(validateSettingsPatch({ parallelSlots: 65 }).ok, false);

  assert.strictEqual(validateSettingsPatch({ threads: -1 }).value.threads, -1);
  assert.strictEqual(validateSettingsPatch({ threads: 128 }).ok, true);
  assert.strictEqual(validateSettingsPatch({ threads: 0 }).ok, false);
  assert.strictEqual(validateSettingsPatch({ threads: 129 }).ok, false);

  assert.strictEqual(validateSettingsPatch({ threadsBatch: 0 }).value.threadsBatch, 0);
  assert.strictEqual(validateSettingsPatch({ threadsBatch: 256 }).ok, true);
  assert.strictEqual(validateSettingsPatch({ threadsBatch: -1 }).ok, false);

  assert.strictEqual(validateSettingsPatch({ batchSize: 32 }).value.batchSize, 32);
  assert.strictEqual(validateSettingsPatch({ batchSize: 31 }).ok, false);
  assert.strictEqual(validateSettingsPatch({ batchSize: 32769 }).ok, false);
  assert.strictEqual(validateSettingsPatch({ ubatchSize: 16 }).ok, true);
  assert.strictEqual(validateSettingsPatch({ ubatchSize: 15 }).ok, false);
});

test('枚举与归一化：kvCacheType / loadMode / flashAttn / reasoningPreserve / temperature / topP / topK / repeatPenalty / maxTokens', () => {
  assert.strictEqual(validateSettingsPatch({ kvCacheType: ' Q8_0 ' }).value.kvCacheType, 'q8_0');
  assert.strictEqual(validateSettingsPatch({ kvCacheType: 'f32' }).ok, false);
  assert.strictEqual(validateSettingsPatch({ loadMode: 'mmap' }).value.loadMode, 'mmap');
  assert.strictEqual(validateSettingsPatch({ loadMode: 'mlock' }).ok, false);
  assert.strictEqual(validateSettingsPatch({ flashAttn: 'off' }).value.flashAttn, 'off');
  assert.strictEqual(validateSettingsPatch({ flashAttn: 'yes' }).ok, false);
  assert.strictEqual(validateSettingsPatch({ reasoningPreserve: 'true' }).ok, false);
  assert.strictEqual(validateSettingsPatch({ reasoningPreserve: true }).value.reasoningPreserve, true);
  assert.strictEqual(validateSettingsPatch({ temperature: 1.234 }).value.temperature, 1.23);
  assert.strictEqual(validateSettingsPatch({ temperature: 2.01 }).ok, false);
  assert.strictEqual(validateSettingsPatch({ topP: 0.12345 }).value.topP, 0.123);
  assert.strictEqual(validateSettingsPatch({ topP: 0.009 }).ok, false);
  assert.strictEqual(validateSettingsPatch({ topK: 0 }).value.topK, 0);
  assert.strictEqual(validateSettingsPatch({ topK: 201 }).ok, false);
  assert.strictEqual(validateSettingsPatch({ repeatPenalty: 0.555 }).value.repeatPenalty, 0.56);
  assert.strictEqual(validateSettingsPatch({ repeatPenalty: 2.1 }).ok, false);
  assert.strictEqual(validateSettingsPatch({ maxTokens: 0 }).value.maxTokens, 0);
  assert.strictEqual(validateSettingsPatch({ maxTokens: 32769 }).ok, false);
});

test('思考强度：thinkingLevel 白名单；旧 thinkingMode 映射；reasoningBudget 只校验不落值', () => {
  for (const lv of ['auto', 'off', 'low', 'medium', 'high']) {
    const r = validateSettingsPatch({ thinkingLevel: lv, temperature: 0.6 });
    assert.strictEqual(r.ok, true, lv);
    assert.strictEqual(r.value.thinkingLevel, lv);
    assert.strictEqual(r.value.temperature, 0.6);
  }
  const bad = validateSettingsPatch({ thinkingLevel: 'xhigh', temperature: 0.6 });
  assert.strictEqual(bad.ok, false);
  assert.deepStrictEqual(bad.value, null);

  const legacyOff = validateSettingsPatch({ thinkingMode: 'off', reasoningBudget: 512, temperature: 0.5 });
  assert.strictEqual(legacyOff.ok, true);
  assert.strictEqual(legacyOff.value.thinkingLevel, 'off');
  assert.ok(!('thinkingMode' in legacyOff.value));
  assert.ok(!('reasoningBudget' in legacyOff.value));
  assert.strictEqual(validateSettingsPatch({ thinkingMode: 'banana' }).ok, false);
  assert.strictEqual(validateSettingsPatch({ reasoningBudget: 10 }).ok, false);
  assert.strictEqual(validateSettingsPatch({ reasoningBudget: -1 }).ok, true);
  // 新键优先于旧键
  assert.strictEqual(validateSettingsPatch({ thinkingLevel: 'high', thinkingMode: 'off' }).value.thinkingLevel, 'high');
});

test('主题 / 下载 / 代理 / Token / 媒体路径校验', () => {
  for (const t of ['light', 'dark', 'system']) assert.strictEqual(validateSettingsPatch({ theme: t }).ok, true, t);
  assert.strictEqual(validateSettingsPatch({ theme: 'blue' }).ok, false);
  assert.strictEqual(validateSettingsPatch({ hfRoute: 'mirror' }).ok, true);
  assert.strictEqual(validateSettingsPatch({ hfRoute: 'proxy' }).ok, false);
  assert.strictEqual(validateSettingsPatch({ hfCustomMirror: 'https://mirror.example.com///' }).value.hfCustomMirror, 'https://mirror.example.com');
  assert.strictEqual(validateSettingsPatch({ hfCustomMirror: 'ftp://x' }).ok, false);

  const px = validateSettingsPatch({ netProxy: ' http://127.0.0.1:7890 ' });
  assert.strictEqual(px.ok, true);
  assert.strictEqual(px.value.netProxy, 'http://127.0.0.1:7890');
  assert.strictEqual(px.value.hfProxy, 'http://127.0.0.1:7890');
  const px2 = validateSettingsPatch({ hfProxy: '127.0.0.1:7890' });
  assert.strictEqual(px2.ok, true);
  assert.strictEqual(px2.value.netProxy, '127.0.0.1:7890');
  assert.strictEqual(validateSettingsPatch({ netProxy: 'socks5://127.0.0.1:1080' }).ok, false);

  assert.strictEqual(validateSettingsPatch({ hfToken: 'hf_abc' }).value.hfToken, 'hf_abc');
  assert.strictEqual(validateSettingsPatch({ hfToken: 'hf abc' }).ok, false);
  assert.strictEqual(validateSettingsPatch({ ffmpegPath: 'C:\\bin\\ffmpeg.exe' }).ok, true);
  assert.strictEqual(validateSettingsPatch({ ffmpegPath: 'a\nb' }).ok, false);
  assert.strictEqual(validateSettingsPatch({ whisperExe: 'C:\\bin\\whisper-cli.exe' }).ok, true);
  assert.strictEqual(validateSettingsPatch({ whisperModel: 'SMALL-Q5_1' }).value.whisperModel, 'small-q5_1');
  assert.strictEqual(validateSettingsPatch({ whisperModel: 'large' }).ok, false);
  assert.strictEqual(validateSettingsPatch({ systemPrompt: 'x'.repeat(8000) }).ok, true);
  assert.strictEqual(validateSettingsPatch({ systemPrompt: 'x'.repeat(8001) }).ok, false);
  assert.strictEqual(validateSettingsPatch({ autoStart: 0 }).value.autoStart, false);
});

test('自定义加速源：最多 3 个、仅 https（本机允许 http）、禁止账密、去重、兼容旧单源字段', () => {
  assert.strictEqual(validateSettingsPatch({ engineCustomSource: 'https://gh-proxy.com/' }).value.engineCustomSources[0], 'https://gh-proxy.com');
  assert.strictEqual(validateSettingsPatch({ engineCustomSource: 'http://gh-proxy.com' }).ok, false);
  assert.strictEqual(validateSettingsPatch({ engineCustomSource: 'https://u:p@gh-proxy.com' }).ok, false);
  assert.strictEqual(validateSettingsPatch({ engineCustomSource: 'http://127.0.0.1:8080' }).ok, true);
  assert.strictEqual(validateSettingsPatch({ engineCustomSource: 'http://localhost:8080' }).ok, true);

  const multi = validateSettingsPatch({ engineCustomSources: 'https://a.example\nhttps://b.example\nhttps://a.example' });
  assert.strictEqual(multi.ok, true);
  assert.deepStrictEqual(multi.value.engineCustomSources, ['https://a.example', 'https://b.example']);
  assert.strictEqual(multi.value.engineCustomSource, 'https://a.example');
  const tooMany = validateSettingsPatch({ engineCustomSources: ['https://a.example', 'https://b.example', 'https://c.example', 'https://d.example'] });
  assert.strictEqual(tooMany.ok, false);
  assert.ok(tooMany.message.includes('最多'));
  assert.strictEqual(validateSettingsPatch({ engineCustomSources: [] }).value.engineCustomSource, '');
  assert.strictEqual(validateSettingsPatch({ engineDownloadSource: 'custom' }).ok, true);
  assert.strictEqual(validateSettingsPatch({ engineDownloadSource: 'mirror' }).ok, false);
  assert.strictEqual(validateSettingsPatch({ engineCustomSources: 123 }).ok, false);
});

// ---------------------------------------------------------------------------
// 3. sanitizeSettings
// ---------------------------------------------------------------------------
test('sanitizeSettings：非对象回退默认值；port 越界回退；未知键丢弃；逐键独立回退', () => {
  assert.deepStrictEqual(sanitizeSettings(null), { ...DEFAULT_SETTINGS });
  assert.deepStrictEqual(sanitizeSettings('oops'), { ...DEFAULT_SETTINGS });

  const s = sanitizeSettings({
    port: 80, // 越界 → 默认 9931
    modelsDir: 'D:\\models',
    llamaExe: '',
    ctxSize: -5, // 非法 → 默认 16384
    temperature: 0.4, // 合法保留，不受 ctxSize 非法牵连
    topP: 9, // 非法 → 默认 0.95
    unknownKey: 1,
    hfToken: 'tk'
  });
  assert.strictEqual(s.port, 9931);
  assert.strictEqual(s.modelsDir, 'D:\\models');
  assert.strictEqual(s.ctxSize, 16384);
  assert.strictEqual(s.temperature, 0.4);
  assert.strictEqual(s.topP, 0.95);
  assert.strictEqual(s.hfToken, 'tk');
  assert.ok(!('unknownKey' in s));
  assert.strictEqual(sanitizeSettings({ port: 19931 }).port, 19931);
  assert.strictEqual(sanitizeSettings({ port: 65536 }).port, 9931);
  assert.strictEqual(sanitizeSettings({ port: 4.5 }).port, 9931);
});

test('sanitizeSettings：旧 thinkingMode 迁移为 thinkingLevel，新键优先，旧键不落盘', () => {
  const migrated = sanitizeSettings({ thinkingMode: 'off', reasoningBudget: 512, temperature: 0.5, unknownKey: 1, thinkingLevel: undefined });
  assert.strictEqual(migrated.thinkingLevel, 'off');
  assert.ok(!('thinkingMode' in migrated));
  assert.ok(!('reasoningBudget' in migrated));
  assert.ok(!('unknownKey' in migrated));
  assert.strictEqual(migrated.temperature, 0.5);
  const currentWins = sanitizeSettings({ thinkingMode: 'off', thinkingLevel: 'high' });
  assert.strictEqual(currentWins.thinkingLevel, 'high');
  assert.ok(!('thinkingMode' in currentWins));
});

test('sanitizeSettings：旧单源 engineCustomSource → engineCustomSources；custom 无源回退 official', () => {
  const s = sanitizeSettings({ engineCustomSource: 'https://gh-proxy.com', engineDownloadSource: 'custom' });
  assert.deepStrictEqual(s.engineCustomSources, ['https://gh-proxy.com']);
  assert.strictEqual(s.engineCustomSource, 'https://gh-proxy.com');
  assert.strictEqual(s.engineDownloadSource, 'custom');

  const noSrc = sanitizeSettings({ engineCustomSource: 'ftp://bad', engineDownloadSource: 'custom' });
  assert.deepStrictEqual(noSrc.engineCustomSources, []);
  assert.strictEqual(noSrc.engineCustomSource, '');
  assert.strictEqual(noSrc.engineDownloadSource, 'official');

  const listWins = sanitizeSettings({ engineCustomSource: 'https://old.example', engineCustomSources: ['https://a.example', 'https://b.example'] });
  assert.deepStrictEqual(listWins.engineCustomSources, ['https://a.example', 'https://b.example']);
  assert.strictEqual(listWins.engineCustomSource, 'https://a.example');
});

// ---------------------------------------------------------------------------
// 4. describeSettingsChange
// ---------------------------------------------------------------------------
test('变更提示：只列实际变化字段；无变化兜底「设置已保存」', () => {
  const base = { ...DEFAULT_SETTINGS };
  assert.strictEqual(describeSettingsChange([], base), '设置已保存');
  assert.strictEqual(
    describeSettingsChange(['temperature'], { ...base, temperature: 0.7 }),
    '温度已设为 0.70'
  );
  assert.strictEqual(
    describeSettingsChange(['topP'], base),
    '生成采样参数已更新（下次提问立即生效，无需重启）'
  );
  assert.strictEqual(
    describeSettingsChange(['systemPrompt', 'batchSize'], { ...base, batchSize: 4096 }),
    '批大小已设为 4096 · 系统提示词已更新（新会话或下次提问生效）'
  );
  assert.strictEqual(
    describeSettingsChange(['threads', 'threadsBatch'], { ...base, threads: -1, threadsBatch: 0 }),
    '生成线程数已设为：自动 · 批处理线程数已设为：默认'
  );
  assert.strictEqual(
    describeSettingsChange(['parallelSlots', 'gpuLayers', 'flashAttn', 'kvCacheType', 'loadMode', 'reasoningPreserve'],
      { ...base, parallelSlots: 2, gpuLayers: 'all', flashAttn: 'auto', kvCacheType: 'q8_0', loadMode: 'mmap', reasoningPreserve: true }),
    '并发槽位已设为 2 · GPU 层数已设为：全部 · Flash Attention 已设为 auto · KV 缓存精度已设为 q8_0 · 模型载入方式已设为：仅内存映射（mmap） · 历史思考保留已开启'
  );
});

test('变更提示：ctxSize=0 走 effectiveCtxSize 回调；theme 走 themeLabel 回调；思考强度标签；下载/引擎分组', () => {
  const base = { ...DEFAULT_SETTINGS };
  assert.strictEqual(
    describeSettingsChange(['ctxSize'], { ...base, ctxSize: 0 }, { effectiveCtxSize: () => 32768 }),
    '上下文已设为跟随模型原生（当前生效 32768）'
  );
  assert.strictEqual(
    describeSettingsChange(['ctxSize'], { ...base, ctxSize: 4096 }),
    '上下文长度已设为 4096'
  );
  assert.strictEqual(
    describeSettingsChange(['theme'], { ...base, theme: 'dark' }, { themeLabel: () => '深色' }),
    '外观已切换为「深色」'
  );
  assert.strictEqual(
    describeSettingsChange(['thinkingLevel'], { ...base, thinkingLevel: 'medium' }),
    '全局默认思考强度已设为「中」（新会话生效，无需重启）'
  );
  assert.strictEqual(
    describeSettingsChange(['thinkingLevel'], { ...base, thinkingLevel: 'auto' }),
    '全局默认思考强度已设为「跟随模板」（新会话生效，无需重启）'
  );
  // 同组多个键只提示一次（分组去重）
  assert.strictEqual(
    describeSettingsChange(['hfRoute', 'netProxy'], base),
    '模型下载与网络设置已保存'
  );
  assert.strictEqual(
    describeSettingsChange(['engineDownloadSource'], base),
    '引擎下载源设置已保存（下次下载生效）'
  );
  assert.strictEqual(describeSettingsChange(['autoStart'], base), '模型下载与网络设置已保存');
  assert.strictEqual(describeSettingsChange(['gpuLayers'], { ...base, gpuLayers: '35' }), 'GPU 层数已设为 35');
});

// ---------------------------------------------------------------------------
// 5. createSettingsStore（真实临时目录）
// ---------------------------------------------------------------------------
test('createSettingsStore：保存 → 落盘 JSON（2 空格缩进）→ 读取回环；目录自动创建', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-settings-store-'));
  try {
    const dir = path.join(tmp, 'nested', 'userData');
    const store = createSettingsStore({ userDataDir: dir, fs });
    assert.strictEqual(store.file, path.join(dir, 'settings.json'));
    // 缺文件 → 默认值
    assert.deepStrictEqual(store.load(), { ...DEFAULT_SETTINGS });

    const next = { ...DEFAULT_SETTINGS, port: 19931, modelsDir: 'D:\\models', temperature: 0.3, theme: 'dark' };
    const r = store.save(next);
    assert.strictEqual(r.ok, true);
    const raw = fs.readFileSync(store.file, 'utf8');
    assert.strictEqual(raw, JSON.stringify(next, null, 2));
    const loaded = store.load();
    assert.strictEqual(loaded.port, 19931);
    assert.strictEqual(loaded.modelsDir, 'D:\\models');
    assert.strictEqual(loaded.temperature, 0.3);
    assert.strictEqual(loaded.theme, 'dark');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('createSettingsStore：损坏 JSON → 回退默认值不抛错；写入失败 → { ok:false, error }', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-settings-store-'));
  try {
    const store = createSettingsStore({ userDataDir: tmp, fs });
    fs.writeFileSync(store.file, '{ broken json', 'utf8');
    assert.deepStrictEqual(store.load(), { ...DEFAULT_SETTINGS });

    // 把 userDataDir 指向一个普通文件 → mkdir 失败 → save 返回 ok:false
    const blocker = path.join(tmp, 'blocker');
    fs.writeFileSync(blocker, 'x', 'utf8');
    const badStore = createSettingsStore({ userDataDir: blocker, fs });
    const r = badStore.save({ ...DEFAULT_SETTINGS });
    assert.strictEqual(r.ok, false);
    assert.ok(typeof r.error === 'string' && r.error.length > 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

const outArg = process.argv.find((a) => a.startsWith('--out='));
if (outArg) {
  const outFile = outArg.slice('--out='.length);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify({ at: new Date().toISOString(), passed, failed, results }, null, 2) + '\n');
}
console.log(`\nsettings-store unit tests: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
