'use strict';

/**
 * app:*（信息 / 文本导出 / 附件选择与读取 / 剪贴板 / 外部链接）IPC 适配层
 * v4.8.0 架构 P1b，自 main.js registerIpc 纯搬移。
 * 媒体与多模态相关通道在 ipc/media.js，不在本模块。
 */

// 只允许打开可信来源的 HTTPS 页面（HF 官方/镜像、GitHub），杜绝任意协议执行
const ALLOWED_EXTERNAL_HOSTS = new Set(['huggingface.co', 'www.huggingface.co', 'hf-mirror.com', 'github.com', 'www.github.com']);

function registerAppIpc(ctx) {
  const { ipcMain, app, dialog, shell, clipboard, path, fs } = ctx;
  const { buildInfo, readAttachmentPaths, clipboardHasImageData, clipboardHasVideoData } = ctx;
  const { readClipboardImageAttachment, readClipboardVideoAttachment } = ctx;
  const { IMAGE_EXTS, VIDEO_EXTS, ATTACH_EXTS } = ctx;

  ipcMain.handle('app:info', () => buildInfo());

  ipcMain.handle('app:copyText', async (_e, text) => {
    try {
      await clipboard.writeText(String(text == null ? '' : text));
    } catch {}
    return true;
  });

  // 导出文本（对话 Markdown）：LLAMA_SAVE_TEXT_PATH 存在时直接写入用于自动化测试，否则弹系统保存框
  ipcMain.handle('app:saveText', async (_e, payload) => {
    const content = String((payload && payload.content) || '');
    const rawName = String((payload && payload.defaultName) || '对话.md');
    const safeName = rawName.replace(/[\\/:*?"<>|\r\n]/g, ' ').trim() || '对话.md';
    const forced = process.env.LLAMA_SAVE_TEXT_PATH;
    if (forced) {
      try {
        fs.writeFileSync(forced, content, 'utf8');
        return { saved: true, path: forced };
      } catch (err) {
        return { saved: false, error: err.message };
      }
    }
    try {
      const res = await dialog.showSaveDialog(ctx.win, {
        title: '导出对话为 Markdown',
        defaultPath: path.join(app.getPath('documents'), safeName),
        filters: [{ name: 'Markdown', extensions: ['md'] }]
      });
      if (res.canceled || !res.filePath) return { saved: false, canceled: true };
      fs.writeFileSync(res.filePath, content, 'utf8');
      return { saved: true, path: res.filePath };
    } catch (err) {
      return { saved: false, error: err.message };
    }
  });

  // 附件：读取本地文本 / 代码文件作为对话上下文（LLAMA_PICK_FILES 用于自动化测试注入路径列表）
  ipcMain.handle('app:pickFiles', async () => {
    try {
      let paths = [];
      const forced = process.env.LLAMA_PICK_FILES;
      if (forced) {
        try {
          const parsed = JSON.parse(forced);
          paths = Array.isArray(parsed) ? parsed : [parsed];
        } catch {
          paths = [forced];
        }
        paths = paths.map(String).filter(Boolean);
      } else {
        const res = await dialog.showOpenDialog(ctx.win, {
          title: '添加图片、视频或文本文件',
          defaultPath: app.getPath('documents'),
          properties: ['openFile', 'multiSelections'],
          filters: [
            { name: '图片', extensions: IMAGE_EXTS },
            { name: '视频', extensions: VIDEO_EXTS },
            { name: '文本与代码', extensions: ATTACH_EXTS },
            { name: '所有文件', extensions: ['*'] }
          ]
        });
        if (res.canceled || !res.filePaths.length) return { canceled: true, files: [] };
        paths = res.filePaths;
      }
      return readAttachmentPaths(paths);
    } catch (err) {
      return { canceled: false, files: [], error: (err && err.message) || String(err) };
    }
  });

  // v4.1：从聊天框直接拖入的文件路径（由 preload 的 webUtils.getPathForFile 提供真实本地路径）
  ipcMain.handle('app:readFiles', (_e, paths) => {
    try {
      return readAttachmentPaths(paths);
    } catch (err) {
      return { canceled: false, files: [], error: (err && err.message) || String(err) };
    }
  });

  // v4.1：剪贴板能力探测（右键菜单置灰状态）；v4.3 增加文件列表里的图片/视频识别
  ipcMain.handle('app:clipboardInfo', async () => {
    try {
      let text = '';
      try {
        text = (await clipboard.readText()) || '';
      } catch {}
      const hasImage = await clipboardHasImageData();
      const hasVideo = await clipboardHasVideoData();
      return { hasText: text.length > 0, hasImage, hasVideo };
    } catch {
      return { hasText: false, hasImage: false, hasVideo: false };
    }
  });

  ipcMain.handle('app:readClipboardText', async () => {
    try {
      return (await clipboard.readText()) || '';
    } catch {
      return '';
    }
  });

  // v4.1：系统剪贴板里的截图/图片 → 落盘并返回附件对象；v4.3 兼容复制的图片文件
  ipcMain.handle('app:readClipboardImage', async () => {
    try {
      return await readClipboardImageAttachment();
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });

  ipcMain.handle('app:readClipboardVideo', async () => {
    try {
      return await readClipboardVideoAttachment();
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });

  // 只允许打开可信来源的 HTTPS 页面（HF 官方/镜像、GitHub），杜绝任意协议执行
  ipcMain.handle('app:openExternal', async (_e, rawUrl) => {
    try {
      const u = new URL(String(rawUrl || ''));
      if (!['https:', 'http:'].includes(u.protocol) || !ALLOWED_EXTERNAL_HOSTS.has(u.hostname.toLowerCase())) {
        return { ok: false, message: '出于安全考虑，只允许打开 Hugging Face 或 GitHub 页面' };
      }
      await shell.openExternal(u.toString());
      return { ok: true };
    } catch (err) {
      return { ok: false, message: (err && err.message) || '链接无效' };
    }
  });
}

module.exports = { registerAppIpc, ALLOWED_EXTERNAL_HOSTS };
