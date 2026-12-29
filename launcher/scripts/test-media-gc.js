'use strict';
const assert = require('node:assert');
const gc = require('../src/main/media-gc');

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

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const NOW = 1_800_000_000_000;

function f(name, ageMs, size = 100) {
  return { name, size, mtimeMs: NOW - ageMs };
}

test('parseManagedFile 只接受受管 ID 与白名单扩展名', () => {
  assert.ok(gc.parseManagedFile('img_abc123.png', 'image'));
  assert.ok(gc.parseManagedFile('vid_abc123_xx.mkv', 'video'));
  assert.strictEqual(gc.parseManagedFile('cover.png', 'image'), null);
  assert.strictEqual(gc.parseManagedFile('img_abc123.exe', 'image'), null);
  assert.strictEqual(gc.parseManagedFile('vid_abc123.png', 'video'), null);
  assert.strictEqual(gc.parseManagedFile('../img_abc123.png', 'image').id, 'img_abc123');
});

test('collectConversationRefs 收集图片、视频与关键帧引用', () => {
  const refs = gc.collectConversationRefs([
    {
      messages: [
        { attachments: [{ kind: 'image', imageId: 'img_a1' }] },
        {
          attachments: [
            { kind: 'video', videoId: 'vid_v1', frameIds: ['img_f1', 'img_f2'], posterId: 'img_f1' },
            { kind: 'video', videoId: 'vid_v2', frames: [{ imageId: 'img_f3' }, { imageId: 'img_f4' }] }
          ]
        }
      ]
    }
  ]);
  assert.deepStrictEqual(Array.from(refs.images).sort(), ['img_a1', 'img_f1', 'img_f2', 'img_f3', 'img_f4']);
  assert.deepStrictEqual(Array.from(refs.videos).sort(), ['vid_v1', 'vid_v2']);
});

test('图片孤儿清理：只删未引用且超过宽限期的受管文件', () => {
  const plan = gc.planCleanup({
    now: NOW,
    imageFiles: [
      f('img_ref_old.png', 3 * HOUR),
      f('img_orphan_old.png', 3 * HOUR),
      f('img_orphan_new.png', 2 * MIN),
      f('manual_note.png', 3 * HOUR),
      f('img_bad.exe', 3 * HOUR)
    ],
    refs: { imageIds: ['img_ref_old'] }
  });
  assert.deepStrictEqual(plan.imageDelete.map((x) => x.id), ['img_orphan_old']);
  assert.strictEqual(plan.imageUnmanaged, 2);
  assert.ok(plan.imageKeep.some((x) => x.id === 'img_ref_old'));
  assert.ok(plan.imageKeep.some((x) => x.id === 'img_orphan_new'));
});

test('视频清理：未引用过宽限期即删，引用中但超过 24h TTL 也删，待发/水合保护保留', () => {
  const plan = gc.planCleanup({
    now: NOW,
    videoFiles: [
      f('vid_orphan001.mp4', 2 * HOUR, 1000),
      f('vid_ttl000001.mp4', 25 * HOUR, 2000),
      f('vid_ref000001.mkv', 3 * HOUR, 3000),
      f('vid_pending01.mp4', 30 * HOUR, 4000),
      f('vid_warm00001.mp4', 1 * MIN, 5000)
    ],
    refs: {
      videoIds: ['vid_ttl000001', 'vid_ref000001'],
      keepVideoIds: ['vid_pending01']
    }
  });
  const map = Object.fromEntries(plan.videoDelete.map((x) => [x.id, x.reason]));
  assert.strictEqual(map.vid_orphan001, 'orphan');
  assert.strictEqual(map.vid_ttl000001, 'expired');
  assert.strictEqual(map.vid_ref000001, undefined);
  assert.strictEqual(map.vid_pending01, undefined);
  assert.strictEqual(map.vid_warm00001, undefined);
  assert.strictEqual(plan.summary.deleteBytes, 3000);
});

test('清理计划不修改输入数组', () => {
  const files = [f('img_orphan_a.png', 3 * HOUR)];
  const copy = files.map((x) => ({ ...x }));
  gc.planCleanup({ now: NOW, imageFiles: files, refs: {} });
  assert.deepStrictEqual(files, copy);
});

console.log(`\n${passed} tests passed`);
if (process.exitCode) process.exit(1);