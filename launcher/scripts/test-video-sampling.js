'use strict';
const assert = require('node:assert');
const vs = require('../src/renderer/video-sampling');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}: ${err && err.stack || err}`);
    process.exitCode = 1;
  }
}

function flatFeature(v) {
  return new Array(48).fill(v);
}

test('时长分档帧数：<1s 4 帧，1–15s 6 帧，15–60s 8 帧，1–5min 10 帧，>5min 12 帧', () => {
  assert.strictEqual(vs.frameBudget(0.5), 4);
  assert.strictEqual(vs.frameBudget(3), 6);
  assert.strictEqual(vs.frameBudget(30), 8);
  assert.strictEqual(vs.frameBudget(60), 8);
  assert.strictEqual(vs.frameBudget(61), 10);
  assert.strictEqual(vs.frameBudget(120), 10);
  assert.strictEqual(vs.frameBudget(600), 12);
  assert.strictEqual(vs.frameBudget(600, 'fine'), 16);
});

test('探测点数随时长增长，并有上限 80', () => {
  assert.strictEqual(vs.probeCount(10), 24);
  assert.strictEqual(vs.probeCount(40), 32);
  assert.strictEqual(vs.probeCount(120), 48);
  assert.strictEqual(vs.probeCount(600), 80);
  assert.strictEqual(vs.probeCount(7200), 80);
});

test('extractFeature 返回 48 维归一化特征并区分明暗画面', () => {
  const dark = new Uint8ClampedArray(64 * 36 * 4).fill(0);
  for (let i = 3; i < dark.length; i += 4) dark[i] = 255;
  const bright = new Uint8ClampedArray(dark.length);
  for (let i = 0; i < bright.length; i += 4) {
    bright[i] = 240; bright[i + 1] = 240; bright[i + 2] = 240; bright[i + 3] = 255;
  }
  const a = vs.extractFeature(dark, 64, 36);
  const b = vs.extractFeature(bright, 64, 36);
  assert.strictEqual(a.length, 48);
  assert.ok(vs.featureDistance(a, b) > 0.5);
  assert.strictEqual(vs.featureDistance(a, a), 0);
});

test('自适应抽帧：在画面突变处命中切点并保留首尾帧', () => {
  const duration = 60;
  const pTimes = vs.probeTimes(duration, 48);
  const cutIndex = 22; // 切点落在第 23 个探针附近
  const features = pTimes.map((_, i) => flatFeature(i < cutIndex ? 0.1 : 0.9));
  const plan = vs.planSampling({ duration, probeTimes: pTimes, features, mode: 'adaptive' });
  assert.strictEqual(plan.mode, 'adaptive');
  assert.strictEqual(plan.budget, 8);
  assert.ok(plan.sceneCuts.length >= 1);
  assert.ok(Math.abs(plan.sceneCuts[0] - pTimes[cutIndex]) < 2.5, `cut=${plan.sceneCuts[0]} expected≈${pTimes[cutIndex]}`);
  assert.ok(plan.times.length >= 3 && plan.times.length <= plan.budget);
  assert.ok(plan.times.includes(Number(plan.sceneCuts[0].toFixed(2))));
  assert.ok(plan.times[0] < plan.times[plan.times.length - 1]);
});

test('无画面突变时回退均匀分布（mode=uniform，sceneCuts 为空）', () => {
  const duration = 120;
  const pTimes = vs.probeTimes(duration, 48);
  const features = pTimes.map(() => flatFeature(0.5));
  const plan = vs.planSampling({ duration, probeTimes: pTimes, features, mode: 'adaptive' });
  assert.strictEqual(plan.mode, 'uniform');
  assert.strictEqual(plan.sceneCuts.length, 0);
  assert.strictEqual(plan.times.length, 10);
});

test('精细模式帧数预算提高，切点数量不超过上限', () => {
  const duration = 600;
  const pTimes = vs.probeTimes(duration, 80);
  const features = pTimes.map((_, i) => flatFeature(i % 20 < 10 ? 0.1 : 0.8));
  const plan = vs.planSampling({ duration, probeTimes: pTimes, features, mode: 'fine' });
  assert.strictEqual(plan.budget, 16);
  assert.ok(plan.times.length <= 16);
  assert.ok(plan.sceneCuts.length <= 14);
});

test('未知时长只取首帧', () => {
  const plan = vs.planSampling({ duration: 0, features: [] });
  assert.deepStrictEqual(plan.times, [0]);
  assert.strictEqual(plan.budget, 1);
});

console.log(`\n${passed} tests passed`);
if (process.exitCode) process.exit(1);