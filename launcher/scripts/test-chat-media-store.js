'use strict';

/**
 * v4.8.0 架构 P2b · chat-media-store 单元测试（纯 Node，内存 fs + 注入时钟/随机源，不触碰真实磁盘）
 *
 * 覆盖 src/main/chat-media-store.js：
 *   A. 魔数识别：sniffImageMime / sniffVideoMime（各格式 + 非法输入）
 *   B. 落盘/读回：persistChatImage/Video（目录、id 规则、扩展名）、importImageBuffer、loadChatImage、loadChatVideoData、findChatVideoPath
 *   C. 目录扫描与引用归一：scanChatMediaDir、mediaRefsFromPayload
 *   D. 治理宿主：computeChatMediaPlan / chatMediaStats / cleanupChatMedia（保留引用、宽限、TTL、只删受管文件、日志与文案）
 */

const assert = require('assert');
const fs = require('node:fs');
const path = require('node:path');
const posix = path.posix;

const ROOT = path.resolve(__dirname, '..');
const mod = require(path.join(ROOT, 'src', 'main', 'chat-media-store.js'));
const {
  createChatMediaStore,
  sniffImageMime,
  sniffVideoMime,
  clipboardImageStamp,
  IMAGE_MAX_BYTES,
  VIDEO_MAX_BYTES,
  IMAGE_EXTS,
  VIDEO_EXTS,
  IMAGE_EXT_FOR_MIME,
  VIDEO_EXT_FOR_MIME
} = mod;

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL ${name} — ${(err && err.message) || err}`);
  }
}

// ---------------------------------------------------------------------------
// 内存 fs（路径风格跟随注入的 posix）
// ---------------------------------------------------------------------------
function makeMemFs() {
  const files = new Map();
  const dirs = new Set(['/']);
  const mtimes = new Map();
  const ensureParents = (p) => {
    let cur = posix.dirname(p);
    while (cur && !dirs.has(cur)) {
      dirs.add(cur);
      const up = posix.dirname(cur);
      if (up === cur) break;
      cur = up;
    }
  };
  const fsImpl = {
    existsSync: (p) => files.has(p) || dirs.has(p),
    mkdirSync: (p) => {
      ensureParents(p);
      dirs.add(p);
    },
    writeFileSync: (p, buf) => {
      ensureParents(p);
      files.set(p, Buffer.from(buf));
    },
    readFileSync: (p) => {
      if (!files.has(p)) {
        const err = new Error('ENOENT: ' + p);
        err.code = 'ENOENT';
        throw err;
      }
      return Buffer.from(files.get(p));
    },
    readdirSync: (dir) => {
      const out = [];
      for (const key of [...files.keys(), ...dirs]) {
        if (key === dir) continue;
        if (posix.dirname(key) === dir) out.push(posix.basename(key));
      }
      return [...new Set(out)];
    },
    statSync: (p) => {
      if (files.has(p)) {
        return { isFile: () => true, size: files.get(p).length, mtimeMs: mtimes.get(p) || 0 };
      }
      if (dirs.has(p)) return { isFile: () => false, size: 0, mtimeMs: 0 };
      const err = new Error('ENOENT: ' + p);
      err.code = 'ENOENT';
      throw err;
    },
    unlinkSync: (p) => {
      if (!files.has(p)) {
        const err = new Error('ENOENT: ' + p);
        err.code = 'ENOENT';
        throw err;
      }
      files.delete(p);
    }
  };
  return { fsImpl, files, dirs, mtimes };
}

const USER_DATA = '/u/data';
const T0 = 1_800_000_000_000; // 固定"当前时间"

function makeStore(extra = {}) {
  const mem = makeMemFs();
  const logs = [];
  const store = createChatMediaStore({
    fs: mem.fsImpl,
    path: posix,
    crypto: { randomBytes: (n) => Buffer.alloc(n, 0xab) },
    getUserDataDir: () => USER_DATA,
    getSettings: () => ({ whisperModel: 'small-q5_1' }),
    getFfmpegStatus: () => ({ available: true, path: 'ffmpeg.exe', source: 'bundled', version: '6.1', error: '' }),
    pushLog: (line, level) => logs.push({ line, level }),
    now: () => T0,
    ...extra
  });
  return { store, mem, logs };
}

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16, 1)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8, 0)]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(8, 0)]);
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from([0x9f, 0x42, 0x86, 0x81, 0x01]), Buffer.from('webm'), Buffer.alloc(8, 0)]);

test('sniffImageMime：PNG/JPG/GIF/WebP/BMP 魔数识别；过短或未知返回空串', () => {
  assert.strictEqual(sniffImageMime(PNG), 'image/png');
  assert.strictEqual(sniffImageMime(JPEG), 'image/jpeg');
  assert.strictEqual(sniffImageMime(Buffer.from('GIF89a' + 'x'.repeat(10))), 'image/gif');
  assert.strictEqual(sniffImageMime(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
  assert.strictEqual(sniffImageMime(Buffer.concat([Buffer.from([0x42, 0x4d]), Buffer.alloc(12, 0)])), 'image/bmp');
  assert.strictEqual(sniffImageMime(Buffer.from('short')), '');
  assert.strictEqual(sniffImageMime(Buffer.alloc(20, 0x11)), '');
  assert.strictEqual(sniffImageMime(null), '');
});

test('sniffVideoMime：MP4/MOV/WebM/MKV/OGG/AVI/WMV/FLV/TS/3GP；未知返回空串', () => {
  assert.strictEqual(sniffVideoMime(MP4), 'video/mp4');
  assert.strictEqual(sniffVideoMime(Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from('ftypqt  '), Buffer.alloc(8, 0)])), 'video/quicktime');
  assert.strictEqual(sniffVideoMime(WEBM), 'video/webm');
  assert.strictEqual(sniffVideoMime(Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(8, 0), Buffer.from('matroska')])), 'video/x-matroska');
  assert.strictEqual(sniffVideoMime(Buffer.from('OggS' + 'x'.repeat(12))), 'video/ogg');
  assert.strictEqual(sniffVideoMime(Buffer.from('RIFF\0\0\0\0AVI LIST')), 'video/x-msvideo');
  assert.strictEqual(sniffVideoMime(Buffer.concat([Buffer.from([0x30, 0x26, 0xb2, 0x75]), Buffer.alloc(12, 0)])), 'video/x-ms-wmv');
  assert.strictEqual(sniffVideoMime(Buffer.from('FLV\x01' + 'x'.repeat(12))), 'video/x-flv');
  assert.strictEqual(sniffVideoMime(Buffer.concat([Buffer.from([0x47]), Buffer.alloc(187, 0)])), 'video/mp2t');
  assert.strictEqual(sniffVideoMime(Buffer.from('\0\0\0\x0c3gp4' + 'x'.repeat(12))), 'video/3gpp');
  assert.strictEqual(sniffVideoMime(Buffer.alloc(24, 0x22)), '');
  assert.strictEqual(sniffVideoMime(Buffer.from('tiny')), '');
});

test('常量表：白名单扩展名与 10MB/80MB 上限、MIME→扩展名映射', () => {
  assert.strictEqual(IMAGE_MAX_BYTES, 10 * 1024 * 1024);
  assert.strictEqual(VIDEO_MAX_BYTES, 80 * 1024 * 1024);
  assert.ok(IMAGE_EXTS.includes('webp') && VIDEO_EXTS.includes('mkv') && VIDEO_EXTS.includes('m2ts'));
  assert.strictEqual(IMAGE_EXT_FOR_MIME['image/jpeg'], 'jpg');
  assert.strictEqual(VIDEO_EXT_FOR_MIME['video/quicktime'], 'mov');
  assert.strictEqual(VIDEO_EXT_FOR_MIME['video/mp2t'], 'mts');
});

test('clipboardImageStamp：固定时间格式化 YYYYMMDD-HHmmss-SSS', () => {
  assert.strictEqual(clipboardImageStamp(new Date(2026, 11, 31, 9, 3, 5, 7)), '20261231-090305-007');
});

test('persistChatImage / persistChatVideo：建目录、按 MIME 定扩展名、写入文件并返回 id 与路径', () => {
  const { store, mem } = makeStore();
  const img = store.persistChatImage(JPEG, 'image/jpeg');
  assert.match(img.id, /^img_[a-z0-9]+_ababababab$/);
  assert.strictEqual(img.filePath, `${USER_DATA}/chat-images/${img.id}.jpg`);
  assert.ok(mem.dirs.has(`${USER_DATA}/chat-images`));
  assert.ok(mem.files.get(img.filePath).equals(JPEG));

  const vid = store.persistChatVideo(MP4, 'video/mp4');
  assert.match(vid.id, /^vid_[a-z0-9]+_ababababab$/);
  assert.strictEqual(vid.filePath, `${USER_DATA}/chat-videos/${vid.id}.mp4`);
  // 未知 MIME 走默认 png / mp4
  const img2 = store.persistChatImage(PNG, 'image/x-unknown');
  assert.ok(img2.filePath.endsWith('.png'));
  const vid2 = store.persistChatVideo(WEBM, 'video/x-unknown');
  assert.ok(vid2.filePath.endsWith('.mp4'));
});

test('importImageBuffer：空内容/超限/非图片报错；成功返回 dataUrl 与自定义/默认文件名', () => {
  const { store } = makeStore();
  assert.throws(() => store.importImageBuffer(Buffer.alloc(0), 'a.png'), /图片内容为空/);
  assert.throws(() => store.importImageBuffer(Buffer.alloc(IMAGE_MAX_BYTES + 1, 0xff), 'big.png'), /图片超过 10 MB 上限/);
  assert.throws(() => store.importImageBuffer(Buffer.alloc(32, 0x11), 'x.bin'), /图片格式无效或不受支持/);

  const r = store.importImageBuffer(JPEG, '  我的图.jpeg  ');
  assert.strictEqual(r.kind, 'image');
  assert.strictEqual(r.name, '我的图.jpeg');
  assert.strictEqual(r.size, JPEG.length);
  assert.strictEqual(r.mime, 'image/jpeg');
  assert.strictEqual(r.dataUrl, `data:image/jpeg;base64,${JPEG.toString('base64')}`);

  const r2 = store.importImageBuffer(PNG, '');
  assert.match(r2.name, /^粘贴图片-\d{8}-\d{6}-\d{3}\.png$/);
});

test('loadChatImage：合法 id 读回 dataUrl；非法 id / 文件不存在给中文错误', () => {
  const { store } = makeStore();
  const saved = store.persistChatImage(PNG, 'image/png');
  const r = store.loadChatImage(saved.id);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.dataUrl, `data:image/png;base64,${PNG.toString('base64')}`);
  assert.deepStrictEqual(store.loadChatImage('../evil'), { ok: false, error: '无效的图片标识' });
  assert.deepStrictEqual(store.loadChatImage('img_abcdef123456'), { ok: false, error: '图片文件已不存在' });
});

test('loadChatVideoData / findChatVideoPath：返回原始字节 + 魔数 MIME；非法 id 与缺失分别报错', () => {
  const { store } = makeStore();
  const saved = store.persistChatVideo(MP4, 'video/mp4');
  const r = store.loadChatVideoData(saved.id);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.mime, 'video/mp4');
  assert.strictEqual(r.ext, 'mp4');
  assert.ok(Buffer.isBuffer(r.bytes) && r.bytes.equals(MP4));
  assert.strictEqual(store.findChatVideoPath(saved.id), saved.filePath);
  assert.strictEqual(store.findChatVideoPath('bad id'), '');
  assert.deepStrictEqual(store.loadChatVideoData('vid_bad id'), { ok: false, error: '无效的视频标识' });
  assert.deepStrictEqual(store.loadChatVideoData('vid_abcdef123456'), { ok: false, error: '视频文件已不存在' });
});

test('scanChatMediaDir：只返回文件（含 size/mtimeMs），忽略子目录，缺目录返回空数组', () => {
  const { store, mem } = makeStore();
  assert.deepStrictEqual(store.scanChatMediaDir(`${USER_DATA}/chat-images`, 'image'), []);
  mem.fsImpl.mkdirSync(`${USER_DATA}/chat-images/sub`);
  mem.fsImpl.writeFileSync(`${USER_DATA}/chat-images/a.png`, Buffer.alloc(5));
  mem.fsImpl.writeFileSync(`${USER_DATA}/chat-images/b.png`, Buffer.alloc(7));
  mem.mtimes.set(`${USER_DATA}/chat-images/a.png`, 111);
  const list = store.scanChatMediaDir(`${USER_DATA}/chat-images`, 'image').sort((x, y) => x.name.localeCompare(y.name));
  assert.deepStrictEqual(list, [
    { name: 'a.png', size: 5, mtimeMs: 111 },
    { name: 'b.png', size: 7, mtimeMs: 0 }
  ]);
});

test('mediaRefsFromPayload：直接字段与嵌套 refs 都归一为四个数组；缺失字段回退空数组', () => {
  const { store } = makeStore();
  assert.deepStrictEqual(store.mediaRefsFromPayload({ imageIds: ['a'], keepVideoIds: ['v'] }), {
    imageIds: ['a'], videoIds: [], keepImageIds: [], keepVideoIds: ['v']
  });
  assert.deepStrictEqual(store.mediaRefsFromPayload({ refs: { imageIds: ['x'], videoIds: ['y'] } }), {
    imageIds: ['x'], videoIds: ['y'], keepImageIds: [], keepVideoIds: []
  });
  assert.deepStrictEqual(store.mediaRefsFromPayload(null), { imageIds: [], videoIds: [], keepImageIds: [], keepVideoIds: [] });
});

test('chatMediaStats / cleanupChatMedia：引用保留、宽限期内保留、过期视频清理；只删受管文件', () => {
  const { store, mem, logs } = makeStore();
  const imgDir = `${USER_DATA}/chat-images`;
  const vidDir = `${USER_DATA}/chat-videos`;
  mem.fsImpl.mkdirSync(imgDir);
  mem.fsImpl.mkdirSync(vidDir);
  const minute = 60 * 1000;
  // 图片：orphan-old（20 分钟前，无引用 → 删）、recent（1 分钟前 → 保留）、kept（20 分钟前，有引用 → 保留）、notes.txt（非受管 → 永不删）
  mem.fsImpl.writeFileSync(`${imgDir}/img_orphanold1.png`, Buffer.alloc(100));
  mem.mtimes.set(`${imgDir}/img_orphanold1.png`, T0 - 20 * minute);
  mem.fsImpl.writeFileSync(`${imgDir}/img_recent1234.png`, Buffer.alloc(50));
  mem.mtimes.set(`${imgDir}/img_recent1234.png`, T0 - 1 * minute);
  mem.fsImpl.writeFileSync(`${imgDir}/img_kept123456.png`, Buffer.alloc(30));
  mem.mtimes.set(`${imgDir}/img_kept123456.png`, T0 - 20 * minute);
  mem.fsImpl.writeFileSync(`${imgDir}/notes.txt`, Buffer.from('hello'));
  mem.mtimes.set(`${imgDir}/notes.txt`, T0 - 99 * minute);
  // 视频：TTL 24h —— vid_expired（30 小时前，无引用 → 过期删）、vid_refvideo（2 小时前，被引用 → 保留）、vid_keepme（30 小时前但 keepVideoIds 保护 → 保留宽限期外不提前删）
  mem.fsImpl.writeFileSync(`${vidDir}/vid_expired123.mp4`, Buffer.alloc(200));
  mem.mtimes.set(`${vidDir}/vid_expired123.mp4`, T0 - 30 * 60 * minute);
  mem.fsImpl.writeFileSync(`${vidDir}/vid_refvideo12.mp4`, Buffer.alloc(40));
  mem.mtimes.set(`${vidDir}/vid_refvideo12.mp4`, T0 - 2 * 60 * minute);
  mem.fsImpl.writeFileSync(`${vidDir}/vid_keepme1234.mp4`, Buffer.alloc(60));
  mem.mtimes.set(`${vidDir}/vid_keepme1234.mp4`, T0 - 1 * 60 * minute);

  const payload = { imageIds: ['img_kept123456'], videoIds: ['vid_refvideo12'], keepVideoIds: ['vid_keepme1234'] };
  const stats = store.chatMediaStats(payload);
  assert.strictEqual(stats.ok, true);
  assert.deepStrictEqual(stats.images, { count: 3, bytes: 180 });
  assert.deepStrictEqual(stats.videos, { count: 3, bytes: 300 });
  assert.strictEqual(stats.totalBytes, 480);
  assert.strictEqual(stats.pendingImages, 1);
  assert.strictEqual(stats.pendingVideos, 1);
  assert.strictEqual(stats.pendingBytes, 300);
  assert.strictEqual(stats.ffmpeg.available, true);
  assert.strictEqual(stats.whisperModel, 'small-q5_1');

  const cleaned = store.cleanupChatMedia(payload);
  assert.strictEqual(cleaned.ok, true);
  assert.strictEqual(cleaned.deletedImages, 1);
  assert.strictEqual(cleaned.deletedVideos, 1);
  assert.strictEqual(cleaned.freedBytes, 300);
  assert.deepStrictEqual(cleaned.errors, []);
  assert.ok(!mem.files.has(`${imgDir}/img_orphanold1.png`));
  assert.ok(!mem.files.has(`${vidDir}/vid_expired123.mp4`));
  assert.ok(mem.files.has(`${imgDir}/img_recent1234.png`));
  assert.ok(mem.files.has(`${imgDir}/img_kept123456.png`));
  assert.ok(mem.files.has(`${imgDir}/notes.txt`), '非受管文件绝不能被清理');
  assert.ok(mem.files.has(`${vidDir}/vid_refvideo12.mp4`));
  assert.ok(mem.files.has(`${vidDir}/vid_keepme1234.mp4`));
  assert.strictEqual(logs.length, 1);
  assert.match(logs[0].line, /^聊天媒体清理：图片 1 个 \/ 视频 1 个，释放 0 KB$/);
  assert.strictEqual(logs[0].level, 'sys');
});

test('cleanupChatMedia：无可清理时手动记日志（含「无可清理文件」），自动清理不刷屏', () => {
  const a = makeStore();
  const r1 = a.store.cleanupChatMedia({});
  assert.strictEqual(r1.deletedImages, 0);
  assert.strictEqual(r1.freedBytes, 0);
  assert.strictEqual(a.logs.length, 1);
  assert.ok(a.logs[0].line.includes('（无可清理文件）'));

  const b = makeStore();
  b.store.cleanupChatMedia({ auto: true });
  assert.strictEqual(b.logs.length, 0, '自动清理无事可做时不写日志');

  // 自动清理且确实删了 → 文案带（自动）
  const c = makeStore();
  const dir = `${USER_DATA}/chat-images`;
  c.mem.fsImpl.mkdirSync(dir);
  c.mem.fsImpl.writeFileSync(`${dir}/img_oldorphan1.png`, Buffer.alloc(10));
  c.mem.mtimes.set(`${dir}/img_oldorphan1.png`, T0 - 60 * 60 * 1000);
  const r3 = c.store.cleanupChatMedia({ auto: true, imageIds: [] });
  assert.strictEqual(r3.deletedImages, 1);
  assert.match(c.logs[0].line, /^聊天媒体清理（自动）：图片 1 个/);
});

test('createChatMediaStore：缺少 getUserDataDir 依赖时抛错（快速失败）', () => {
  assert.throws(() => createChatMediaStore({}), /缺少 getUserDataDir 依赖/);
});

// 写出 JSON（可选 --out=路径）
const outArg = process.argv.find((a) => a.startsWith('--out='));
if (outArg) {
  const outFile = outArg.slice('--out='.length);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify({ at: new Date().toISOString(), passed, failed }, null, 2) + '\n');
}
console.log(`\nchat-media-store unit tests: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
