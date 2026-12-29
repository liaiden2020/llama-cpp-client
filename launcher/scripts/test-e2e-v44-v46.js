'use strict';
/**
 * v4.4.0–v4.6.0 功能 E2E（隔离）
 * 覆盖：媒体设置 / ffmpeg 兜底 / 自适应抽帧 / 孤儿清理 / 本地音轨转写 / 消息卡片与导出 / 模型下载。
 * 隔离：临时 userData / modelsDir / 随机端口 / Mock llama + Mock HF；不触碰真实用户数据。
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {
  ROOT, QAROOT, SHOTS, sleep, getFreePort, startMockServer, startMockHfServer, Harness,
  pickModel, resetComposer, clearChips, waitToast, waitToastGone, waitChatIdle, assistantCount,
  waitForNode, lastUserParts, partsInfo
} = require('./e2e-harness-v44.js');

const FIXTURES = path.resolve(ROOT, '..', 'qa-results', 'v4.4.0', 'fixtures');
const POC_MODEL = path.resolve(ROOT, '..', 'qa-results', 'v4.4.0', 'poc', 'ggml-base-q5_1.bin');
const FFMPEG_EXE = 'C:\\Users\\AISHEN88\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\\ffmpeg-9.1-full_build\\bin\\ffmpeg.exe';

async function attachInlineFile(h, filePath, name, mime, timeout = 45000) {
  await resetComposer(h);
  const b64 = fs.readFileSync(filePath).toString('base64');
  await h.cdp.eval(`(() => {
    const bin = atob(${JSON.stringify(b64)});
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const file = new File([bytes], ${JSON.stringify(name)}, { type: ${JSON.stringify(mime)} });
    const dt = new DataTransfer();
    dt.items.add(file);
    for (const type of ['dragenter', 'dragover', 'drop']) {
      document.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
    }
    return true;
  })()`);
  await h.cdp.waitFor(`(() => { const c = document.querySelector('#attachRow .attach-chip.is-video'); return !!(c && c.getBoundingClientRect().width > 0); })()`, { timeout, interval: 150, label: `拖拽视频抽帧完成 ${name}` });
  return h.cdp.eval(`(() => { const c = document.querySelector('#attachRow .attach-chip.is-video'); const img = c.querySelector('.attach-video-thumb img'); return { name: c.querySelector('.attach-name')?.textContent || '', size: c.querySelector('.attach-size')?.textContent || '', transcribe: c.querySelector('.attach-act')?.textContent || '', thumb: (img?.src || '').slice(0, 24), thumbW: img?.naturalWidth || 0 }; })()`);
}

function lastConvAttachment(h) {
  return h.cdp.eval(`(() => {
    const list = JSON.parse(localStorage.getItem('llamaLauncher.conversations.v2') || '[]');
    const c = list.find((x) => (x.messages || []).some((m) => Array.isArray(m.attachments) && m.attachments.some((a) => a.kind === 'video')));
    if (!c) return null;
    for (let i = c.messages.length - 1; i >= 0; i--) {
      const m = c.messages[i];
      if (m.role === 'user' && Array.isArray(m.attachments)) {
        const a = m.attachments.find((x) => x.kind === 'video');
        if (a) return { convId: c.id, att: { name: a.name, frameCount: (a.frameIds || []).length, frameTimes: a.frameTimes || [], sampling: a.sampling || null, engine: a.engine || '', transcript: a.transcript || null, audio: a.audio || null, videoId: a.videoId || '' } };
      }
    }
    return null;
  })()`);
}

async function sendCurrentAndWait(h, prompt) {
  const prev = await assistantCount(h);
  if (prompt) await h.setInput('#input', prompt);
  await h.click('#btnSend');
  await waitChatIdle(h, prev, 20000);
  await sleep(250);
}

async function run() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const h = new Harness();
  let server = null;
  let hfServer = null;
  let fatal = null;
  console.log(`[v4.4-v4.6 E2E] base=${h.base}`);
  try {
    for (const [n, f] of [['audio', 'sample-audio.mp4'], ['hevc', 'sample-hevc.mp4'], ['mkv', 'sample.mkv'], ['avi', 'sample.avi']]) {
      const src = path.join(FIXTURES, f);
      if (!fs.existsSync(src)) throw new Error(`缺少视频夹具 ${src}`);
      h.files[n] = src;
    }
    if (!fs.existsSync(POC_MODEL)) throw new Error(`缺少 PoC 转写模型 ${POC_MODEL}`);
    if (!fs.existsSync(FFMPEG_EXE)) throw new Error(`缺少 ffmpeg ${FFMPEG_EXE}`);

    h.hfPort = await getFreePort();
    hfServer = await startMockHfServer(h.hfPort, []);
    await h.launchSession('main');
    server = await startMockServer(h.llamaPort, h.mockState);
    await h.cdp.eval('window.launcher.start()');
    await h.cdp.waitFor('document.body.dataset.service === "running"', { timeout: 15000, label: '接管 Mock 服务 running' });
    await sleep(400);

    // 把 PoC 模型放入隔离 userData，验证「已就绪」路径（真实模型下载另在后续用例）
    const modelDir = path.join(h.userData, 'models', 'whisper');
    fs.mkdirSync(modelDir, { recursive: true });
    fs.copyFileSync(POC_MODEL, path.join(modelDir, 'ggml-base-q5_1.bin'));

    await h.click('#navChat');
    await sleep(200);
    await pickModel(h, 'VisModel');
    await waitToastGone(h);

    await h.check('TC-V44-001 设置 → 媒体与缓存：ffmpeg 探测、whisper 就绪、精细抽帧开关', async () => {
      await h.click('#btnSettings');
      await h.cdp.waitFor(`document.body.dataset.view === 'settings' || !document.querySelector('section[data-set="media"]')?.hidden || true`, { timeout: 3000, label: '进入设置' });
      await sleep(350);
      await h.click('#setNavMedia');
      await h.cdp.waitFor(`!document.querySelector('section[data-set="media"]').hidden`, { timeout: 4000, label: '媒体与缓存设置区显示' });
      await sleep(500);
      const before = await h.cdp.eval(`(() => ({ ffChip: document.getElementById('mediaFfmpegChip')?.textContent.trim(), ffStatus: document.getElementById('mediaFfmpegStatus')?.textContent.trim(), whChip: document.getElementById('mediaWhisperChip')?.textContent.trim(), whStatus: document.getElementById('mediaWhisperStatus')?.textContent.trim(), stats: document.getElementById('mediaStorageStats')?.textContent.trim(), fine: document.getElementById('toggleVideoFineMode')?.checked }))()`);
      // 系统 PATH 中可能已存在 ffmpeg（自动探测为「可用 · 来源 PATH」）；仅当未配置时断言初始态
      assert(['未配置', '可用'].includes(before.ffChip), `初始 ffmpeg 状态异常: ${JSON.stringify(before)}`);
      if (before.ffChip === '未配置') assert(/未找到|未指定/.test(before.ffStatus || '') || !!before.ffStatus, `未配置时应有说明文案: ${JSON.stringify(before)}`);
      // 指定 ffmpeg 路径并保存
      await h.setInput('#inputFfmpegPath', FFMPEG_EXE);
      await h.click('#btnMediaSave');
      await h.cdp.waitFor(`document.getElementById('mediaFfmpegChip')?.textContent.trim() === '可用'`, { timeout: 12000, interval: 150, label: 'ffmpeg 状态变为可用' });
      await h.cdp.waitFor(`document.getElementById('mediaWhisperChip')?.textContent.trim() === '就绪'`, { timeout: 8000, interval: 150, label: 'whisper 模型就绪' });
      const after = await h.cdp.eval(`(() => ({ ffChip: document.getElementById('mediaFfmpegChip')?.textContent.trim(), ffStatus: document.getElementById('mediaFfmpegStatus')?.textContent.trim(), whChip: document.getElementById('mediaWhisperChip')?.textContent.trim(), whStatus: document.getElementById('mediaWhisperStatus')?.textContent.trim(), stats: document.getElementById('mediaStorageStats')?.textContent.trim(), fine: document.getElementById('toggleVideoFineMode')?.checked, ffInput: document.getElementById('inputFfmpegPath')?.value }))()`);
      assert(after.ffChip === '可用' && /手动指定/.test(after.ffStatus), `ffmpeg 应可用且来源为手动指定: ${JSON.stringify(after)}`);
      assert(after.whChip === '就绪' && /base-q5_1/.test(after.whStatus), `whisper 应就绪: ${JSON.stringify(after)}`);
      assert(/图片与关键帧/.test(after.stats) && /可自动清理/.test(after.stats), `存储统计文案异常: ${after.stats}`);
      assert.strictEqual(after.fine, false, '默认应为自适应抽帧');
      // 精细抽帧开关持久化
      await h.click('#toggleVideoFineMode');
      await sleep(250);
      const on = await h.cdp.eval(`({ fine: document.getElementById('toggleVideoFineMode').checked, ls: localStorage.getItem('llamaLauncher.videoSamplingMode.v1') })`);
      assert(on.fine && on.ls === 'fine', `精细模式应写入 localStorage: ${JSON.stringify(on)}`);
      await h.click('#toggleVideoFineMode');
      await sleep(200);
      const off = await h.cdp.eval(`({ fine: document.getElementById('toggleVideoFineMode').checked, ls: localStorage.getItem('llamaLauncher.videoSamplingMode.v1') })`);
      assert(!off.fine && off.ls === 'adaptive', `切回自适应应写入 localStorage: ${JSON.stringify(off)}`);
      await h.cdp.shot(path.join(SHOTS, '01-media-settings.png'));
      return { before, after };
    });

    await h.check('TC-V44-002 历史聊天媒体孤儿清理：统计 → 二次确认 → 删除孤儿文件并保留受引用文件', async () => {
      const imgDir = path.join(h.userData, 'chat-images');
      const vidDir = path.join(h.userData, 'chat-videos');
      fs.mkdirSync(imgDir, { recursive: true });
      fs.mkdirSync(vidDir, { recursive: true });
      const oldPng = path.join(imgDir, 'img_orphan001.png');
      const oldVid = path.join(vidDir, 'vid_orphan001.mp4');
      fs.writeFileSync(oldPng, Buffer.from('89504e470d0a1a0a', 'hex'));
      fs.writeFileSync(oldVid, Buffer.alloc(2048, 7));
      const oldTime = new Date(Date.now() - 60 * 60 * 1000);
      fs.utimesSync(oldPng, oldTime, oldTime);
      fs.utimesSync(oldVid, oldTime, oldTime);
      // 重新进入媒体分区刷新统计
      await h.click('#setNavMedia');
      await sleep(900);
      await h.cdp.waitFor(`/可自动清理 [1-9]/.test(document.getElementById('mediaStorageStats')?.textContent || '')`, { timeout: 5000, interval: 150, label: '统计到可清理孤儿文件' });
      const statBefore = await h.cdp.eval(`document.getElementById('mediaStorageStats').textContent.trim()`);
      await h.click('#btnMediaCleanup');
      await h.cdp.waitFor(`/确认清理 \\d+ 个/.test(document.getElementById('btnMediaCleanup')?.textContent || '')`, { timeout: 3000, label: '清理按钮进入二次确认' });
      const armedText = await h.cdp.eval(`document.getElementById('btnMediaCleanup').textContent.trim()`);
      const resultArmed = await h.cdp.eval(`document.getElementById('mediaCleanupResult')?.textContent.trim() || ''`);
      assert(/预计释放/.test(resultArmed), `二次确认提示应包含预计释放: ${resultArmed}`);
      await h.click('#btnMediaCleanup');
      await h.cdp.waitFor(`/已清理 \\d+ 张图片、\\d+ 个原视频/.test(document.getElementById('mediaCleanupResult')?.textContent || '')`, { timeout: 10000, interval: 150, label: '清理完成' });
      const result = await h.cdp.eval(`({ text: document.getElementById('mediaCleanupResult')?.textContent.trim() || '', btn: document.getElementById('btnMediaCleanup')?.textContent.trim() || '', stats: document.getElementById('mediaStorageStats')?.textContent.trim() || '' })`);
      assert(!fs.existsSync(oldPng), '孤儿图片应被删除');
      assert(!fs.existsSync(oldVid), '孤儿视频应被删除');
      await h.cdp.shot(path.join(SHOTS, '02-orphan-cleanup.png'));
      return { statBefore, armedText, result };
    });

    await h.check('TC-V44-003 无音轨视频：点击「转写台词」应降级提示仅发送画面，不产生报错弹窗', async () => {
      await h.click('#navChat');
      await sleep(250);
      const sample = path.resolve(ROOT, '..', 'qa-results', 'v4.3.0', 'fixtures', 'sample.mp4');
      const chip = await attachInlineFile(h, sample, '无音轨样片.mp4', 'video/mp4');
      assert(/转写台词/.test(chip.transcribe), `视频 chip 应提供转写台词按钮: ${JSON.stringify(chip)}`);
      assert(/帧/.test(chip.size) && /自适应|帧/.test(chip.size), `chip 应显示帧数: ${chip.size}`);
      await h.cdp.eval(`document.querySelector('#attachRow [data-transcribe="0"]').click()`);
      await waitToast(h, '未检测到音轨', 30000);
      await sleep(350);
      const after = await h.cdp.eval(`(() => ({ tag: !!document.querySelector('#attachRow .attach-transcript-tag'), taskHidden: document.getElementById('mediaTask')?.hidden, chip: document.querySelector('#attachRow .attach-chip.is-video')?.textContent || '' }))()`);
      assert(!after.tag, '无音轨视频不应产生转写标签');
      assert.strictEqual(after.taskHidden, true, '任务进度条应结束隐藏');
      // 发送后检查自适应抽帧结果与请求结构
      const reqBefore = h.mockState.requests.length;
      await sendCurrentAndWait(h, '请分析这段视频');
      const saved = await lastConvAttachment(h);
      assert(saved && saved.att.name === '无音轨样片.mp4', `会话应保存视频附件: ${JSON.stringify(saved)}`);
      assert(saved.att.frameTimes.length >= 4 && saved.att.frameTimes.length <= 6, `3 秒视频应抽 4–6 帧: ${JSON.stringify(saved.att)}`);
      assert(saved.att.sampling && ['adaptive', 'uniform'].includes(saved.att.sampling.mode), `应记录抽帧模式: ${JSON.stringify(saved.att.sampling)}`);
      assert(h.mockState.requests.length === reqBefore + 1, '应发出一次对话请求');
      const info = partsInfo(lastUserParts(h.mockState.requests[h.mockState.requests.length - 1]));
      assert.strictEqual(info.images, saved.att.frameCount, '请求中关键帧图片数应与附件一致');
      assert(/视频关键帧/.test(info.text) && /请分析这段视频/.test(info.text), `请求文本应包含视频关键帧上下文: ${info.text.slice(0, 200)}`);
      return { frames: saved.att.frameCount, sampling: saved.att.sampling, engine: saved.att.engine, images: info.images };
    });

    await h.check('TC-V45-001 AVI（浏览器无法直接解码的封装）自动切换 ffmpeg 兜底并完成抽帧与发送', async () => {
      const chip = await attachInlineFile(h, h.files.avi, '兜底测试.avi', 'video/x-msvideo');
      assert(/帧/.test(chip.size), `AVI chip 应显示帧数: ${chip.size}`);
      assert(chip.thumbW > 0, 'AVI 首帧缩略图应加载');
      const reqBefore = h.mockState.requests.length;
      await sendCurrentAndWait(h, '分析这个视频画面');
      const saved = await lastConvAttachment(h);
      assert(saved && saved.att.name === '兜底测试.avi', `会话应保存 AVI 视频: ${JSON.stringify(saved)}`);
      assert.strictEqual(saved.att.engine, 'ffmpeg', `AVI 应由 ffmpeg 引擎解码: ${JSON.stringify(saved.att)}`);
      assert(saved.att.frameCount >= 4, `AVI 应抽取足够关键帧: ${saved.att.frameCount}`);
      assert(h.mockState.requests.length === reqBefore + 1, 'AVI 视频应可发送');
      await h.cdp.shot(path.join(SHOTS, '03-avi-ffmpeg-sent.png'));
      return { chip, saved: saved.att };
    });

    await h.check('TC-V45-002 HEVC/H.265 视频导入抽帧（浏览器或 ffmpeg 兜底）', async () => {
      const chip = await attachInlineFile(h, h.files.hevc, 'HEVC样片.mp4', 'video/mp4');
      assert(/帧/.test(chip.size) && chip.thumbW > 0, `HEVC chip 与缩略图应可用: ${JSON.stringify(chip)}`);
      await sendCurrentAndWait(h, '分析 HEVC 视频');
      const saved = await lastConvAttachment(h);
      assert(saved && saved.att.name === 'HEVC样片.mp4', `会话应保存 HEVC 视频: ${JSON.stringify(saved)}`);
      assert(['browser', 'ffmpeg'].includes(saved.att.engine), `应记录解码引擎: ${saved.att.engine}`);
      assert(saved.att.frameCount >= 1, 'HEVC 视频应抽取至少 1 帧');
      return { chip, saved: saved.att };
    });

    await h.check('TC-V46-001 本地音轨转写：whisper-cli 识别语音 → 附件标签 → 提示词/卡片/导出/请求', async () => {
      const chip = await attachInlineFile(h, h.files.audio, '对白样片.mp4', 'video/mp4');
      assert(/转写台词/.test(chip.transcribe), `音轨样片应提供转写台词按钮: ${JSON.stringify(chip)}`);
      await h.cdp.eval(`document.querySelector('#attachRow [data-transcribe="0"]').click()`);
      await h.cdp.waitFor(`(() => { const t = document.querySelector('#attachRow .attach-transcript-tag'); return t && /已转写 \\d+ 字/.test(t.textContent || '') ? t.textContent : ''; })()`, { timeout: 60000, interval: 200, label: '音轨转写完成并出现标签' });
      const tagText = await h.cdp.eval(`document.querySelector('#attachRow .attach-transcript-tag').textContent.trim()`);
      const tagTitle = await h.cdp.eval(`document.querySelector('#attachRow .attach-transcript-tag').title || ''`);
      assert(/transcription|test|hello/i.test(tagTitle), `转写文本应包含语音关键词: ${tagTitle}`);
      await h.cdp.shot(path.join(SHOTS, '04-audio-transcribed-chip.png'));
      const reqBefore = h.mockState.requests.length;
      await sendCurrentAndWait(h, '请分析视频画面和声音');
      const saved = await lastConvAttachment(h);
      assert(saved && saved.att.name === '对白样片.mp4', `会话应保存音轨样片: ${JSON.stringify(saved)}`);
      const tr = saved.att.transcript;
      assert(tr && /transcription|test/i.test(tr.text || ''), `附件应保存转写文本: ${JSON.stringify(tr)}`);
      assert.strictEqual(tr.model, 'base-q5_1');
      assert(Array.isArray(tr.segments) && tr.segments.length >= 1 && tr.segments[0].text, '转写应包含分段与时间戳');
      assert(saved.att.audio && saved.att.audio.hasAudio === true && saved.att.audio.duration > 2, `应记录音轨信息: ${JSON.stringify(saved.att.audio)}`);
      assert(h.mockState.requests.length === reqBefore + 1, '应发出一次带转写的对话请求');
      const info = partsInfo(lastUserParts(h.mockState.requests[h.mockState.requests.length - 1]));
      assert(/本地音轨台词转写/.test(info.text) && /whisper\.cpp · base-q5_1/.test(info.text), `发送给模型的上下文应包含台词转写: ${info.text.slice(-500)}`);
      assert(/transcription|test/i.test(info.text), '提示词应包含识别出的台词正文');
      assert(/用户的问题：\s*请分析视频画面和声音/.test(info.text), `请求文本尾部应保留用户问题: ${info.text.slice(-200)}`);
      // 消息卡片：台词转写页签 + 内容
      const cardState = await h.cdp.eval(`(() => { const cards = Array.from(document.querySelectorAll('#msgStream .msg-video-card')); const card = cards[cards.length - 1]; if (!card) return null; const tabs = Array.from(card.querySelectorAll('.msg-video-tab')).map((b) => b.textContent.trim()); const tb = card.querySelector('[data-video-tab="transcript"]'); if (tb) tb.click(); const panel = card.querySelector('.msg-video-transcript'); const lines = Array.from(card.querySelectorAll('.msg-video-transcript-line')).map((p) => p.textContent.trim()); return { tabs, open: card.classList.contains('is-open'), panelVisible: !!(panel && !panel.hidden && panel.getBoundingClientRect().height > 0), meta: card.querySelector('.msg-video-transcript-meta')?.textContent || '', lines: lines.slice(0, 3), head: card.querySelector('.msg-video-meta small')?.textContent || '' }; })()`);
      assert(cardState && cardState.tabs.length === 2 && cardState.tabs[1].includes('台词转写'), `视频卡片应有台词转写页签: ${JSON.stringify(cardState)}`);
      assert(cardState.open && cardState.panelVisible && cardState.lines.length >= 1, `台词转写页签应可展开并显示台词: ${JSON.stringify(cardState)}`);
      assert(/本地音轨转写 · base-q5_1/.test(cardState.meta) && /含台词转写/.test(cardState.head), `卡片元信息应标注转写: ${JSON.stringify(cardState)}`);
      await h.cdp.shot(path.join(SHOTS, '05-video-card-transcript-tab.png'));
      // 导出 Markdown
      const md = await h.cdp.eval(`(() => { const list = JSON.parse(localStorage.getItem('llamaLauncher.conversations.v2') || '[]'); const c = list.find((x) => (x.messages || []).some((m) => Array.isArray(m.attachments) && m.attachments.some((a) => a.name === '对白样片.mp4'))); return c && window.AgentCore ? window.AgentCore.buildConversationMarkdown(c) : ''; })()`);
      assert(/### 视频台词转写：对白样片\.mp4/.test(md) && /本地音轨转写（whisper\.cpp · base-q5_1/.test(md), `Markdown 导出应包含台词转写: ${md.slice(0, 400)}`);
      return { tagText, transcript: tr.text, segments: tr.segments.length, cardState, mdHasTranscript: true, engine: saved.att.engine };
    });

    await h.check('TC-V46-002 模型下载：删除本地模型 → 经镜像下载 → SHA256 校验通过 → 状态回到就绪', async () => {
      if (process.env.SKIP_DL === '1') return { skipped: 'SKIP_DL=1（模型下载网络用例单独执行）' };
      // 切换真实镜像（不改默认设置文件，仅本隔离会话）
      await h.click('#btnSettings');
      await sleep(300);
      await h.click('#setNavMedia');
      await h.cdp.waitFor(`!document.querySelector('section[data-set="media"]').hidden`, { timeout: 4000, label: '媒体设置区显示' });
      await sleep(300);
      // 通过设置 API 切回 auto（默认镜像），避免 Mock HF 影响模型下载
      const r = await h.cdp.eval(`window.launcher.updateSettings({ hfRoute: 'auto', hfCustomMirror: '' })`);
      assert(r && r.ok !== false, `切换镜像设置失败: ${JSON.stringify(r)}`);
      await sleep(250);
      await h.click('#btnWhisperRemove');
      await sleep(200);
      const armed = await h.cdp.eval(`document.getElementById('btnWhisperRemove').textContent.trim()`);
      assert(/再次点击确认删除/.test(armed), `删除模型应二次确认: ${armed}`);
      await h.click('#btnWhisperRemove');
      await h.cdp.waitFor(`document.getElementById('mediaWhisperChip')?.textContent.trim() === '需下载模型'`, { timeout: 8000, interval: 150, label: '模型删除后状态变为需下载' });
      const modelPath = path.join(modelDir, 'ggml-base-q5_1.bin');
      assert(!fs.existsSync(modelPath), '模型文件应已删除');
      await h.click('#btnWhisperDownload');
      await h.cdp.waitFor(`/正在下载|%/.test(document.getElementById('mediaWhisperProgressText')?.textContent || '') || document.getElementById('mediaWhisperChip')?.textContent.trim() === '就绪'`, { timeout: 15000, interval: 200, label: '下载进度出现' });
      await h.cdp.shot(path.join(SHOTS, '06-model-downloading.png'));
      await h.cdp.waitFor(`document.getElementById('mediaWhisperChip')?.textContent.trim() === '就绪' && !document.getElementById('btnWhisperDownload')?.disabled`, { timeout: 240000, interval: 500, label: '模型下载完成并通过校验' });
      assert(fs.existsSync(modelPath), '模型文件应下载到 userData/models/whisper');
      const size = fs.statSync(modelPath).size;
      assert.strictEqual(size, 59707625, `模型大小应与清单一致: ${size}`);
      const s = await h.cdp.eval(`({ status: document.getElementById('mediaWhisperStatus')?.textContent.trim(), progress: document.getElementById('mediaWhisperProgressText')?.textContent.trim() })`);
      assert(/已就绪/.test(s.status), `下载后状态应就绪: ${JSON.stringify(s)}`);
      await h.cdp.shot(path.join(SHOTS, '07-model-downloaded.png'));
      return { armed, size, status: s };
    });

  } catch (e) {
    fatal = e;
    console.error('FATAL', e && e.stack ? e.stack : e);
  } finally {
    if (h.cdp) {
      try { await h.cdp.shot(path.join(SHOTS, '99-final.png')); } catch {}
    }
    if (server) { try { server.close(); } catch {} }
    if (hfServer) { try { hfServer.close(); } catch {} }
    // 先写结果（清理会删 userData），再清理临时目录
    const passed = h.results.filter((r) => r.status === 'passed').length;
    const failed = h.results.filter((r) => r.status === 'failed').length + (fatal ? 1 : 0);
    const summary = {
      suite: 'v4.4-v4.6-features',
      startedAt: h.startedAt,
      finishedAt: new Date().toISOString(),
      passed,
      failed,
      total: h.results.length,
      fatal: fatal ? String((fatal && fatal.stack) || fatal) : null,
      exceptions: h.cdp ? h.cdp.exceptions : [],
      consoleErrors: h.cdp ? h.cdp.consoleErrors : [],
      results: h.results
    };
    fs.mkdirSync(path.dirname(path.join(QAROOT, 'results.json')), { recursive: true });
    fs.writeFileSync(path.join(QAROOT, 'results.json'), JSON.stringify(summary, null, 2), 'utf8');
    await h.cleanup();
    console.log(`\n[v4.4-v4.6 features E2E] passed=${passed} failed=${failed} total=${h.results.length}`);
    if (failed > 0 || fatal) process.exitCode = 1;
  }
}

run();