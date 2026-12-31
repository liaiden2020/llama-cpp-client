(() => {
  'use strict';
  /**
   * v4.8.0 P5 渲染层切片：input.js（无打包器 / 经典脚本 / 零依赖）。
   * 输入体验：侧栏/右栏拖拽调宽、附件芯片、拖拽/粘贴/右键编辑菜单、文件导入与 bindInputExperience 绑定。
   * 状态读写经 ctx.state（chat.js 的 live accessor）；共享函数/常量在 init 时从 ctx 解构。
   */
  const LT = window.LT;
  if (!LT) throw new Error('kernel.js 必须在 input.js 之前加载');
  LT.registerFeature('input', (ctx) => {
    const S = ctx.state;
    const { $, api, core, STORAGE_SIDEBAR, STORAGE_SIDEBAR_WIDTH, STORAGE_RDOCK_WIDTH, STORAGE_RDOCK_COLLAPSED, SIDEBAR_MIN_W, SIDEBAR_MAX_W, SIDEBAR_DEFAULT_W, RDOCK_MIN_W, RDOCK_MAX_W, RDOCK_DEFAULT_W, MAX_ATTACHMENTS, els, imageDataUrlCache, FILE_ICON_SVG } = ctx;
    const { toast, storageGet, updateSvcToggleLabel, chatAgent, isToolAgent, scheduleContextMeterUpdate, updateComposer, fmtVideoDuration, prepareIncomingFiles, hydrateMessageImage, updateScrollButton, scheduleMediaCleanup } = ctx;

  function setSidebarCollapsed(collapsed, opts = {}) {
    S.sidebarCollapsed = !!collapsed;
    document.body.dataset.sidebar = S.sidebarCollapsed ? 'collapsed' : 'open';
    els.sidebar.classList.toggle('is-collapsed', S.sidebarCollapsed);
    // 收起后把不可见的资料架移出 Tab 顺序与无障碍树，并显示顶栏「展开侧栏」入口
    if (S.sidebarCollapsed) {
      els.sidebar.setAttribute('inert', '');
      els.sidebar.setAttribute('aria-hidden', 'true');
    } else {
      els.sidebar.removeAttribute('inert');
      els.sidebar.removeAttribute('aria-hidden');
    }
    els.btnSidebarToggle.setAttribute('aria-expanded', S.sidebarCollapsed ? 'false' : 'true');
    els.btnSidebarToggle.title = S.sidebarCollapsed ? '展开侧边栏 (Ctrl+B)' : '收起侧边栏 (Ctrl+B)';
    if (els.btnSidebarExpand) {
      els.btnSidebarExpand.setAttribute('aria-expanded', S.sidebarCollapsed ? 'false' : 'true');
      els.btnSidebarExpand.setAttribute('aria-label', S.sidebarCollapsed ? '展开侧栏' : '收起侧栏');
      els.btnSidebarExpand.title = S.sidebarCollapsed ? '展开侧栏 (Ctrl+B)' : '收起侧栏 (Ctrl+B)';
    }
    if (els.btnSidebarCollapse) els.btnSidebarCollapse.textContent = S.sidebarCollapsed ? '展开' : '收起';
    if (S.sidebarCollapsed && els.btnSidebarExpand && els.sidebar.contains(document.activeElement)) {
      try {
        els.btnSidebarExpand.focus({ preventScroll: true });
      } catch {
        /* 忽略 */
      }
    }
    try {
      localStorage.setItem(STORAGE_SIDEBAR, S.sidebarCollapsed ? 'collapsed' : 'open');
    } catch {
      /* 忽略 */
    }
    const known = ['stopped', 'starting', 'running', 'stopping', 'error'].includes(S.service.status) ? S.service.status : 'stopped';
    updateSvcToggleLabel(known);
    if (!opts.silent) {
      requestAnimationFrame(updateScrollButton);
    }
  }

  // ------------------------------------------------------------------
  // v4.3：左侧栏拖拽调宽 / 右侧会话工具栏收起与拖拽调宽
  // ------------------------------------------------------------------

  let sidebarCustomWidth = 0;
  let rightDockWidth = RDOCK_DEFAULT_W;
  let rightDockCollapsed = false;
  let colResizeCleanup = null;

  function sidebarWidthBounds() {
    const vw = window.innerWidth || 1440;
    return { min: SIDEBAR_MIN_W, max: Math.max(SIDEBAR_MIN_W + 40, Math.min(SIDEBAR_MAX_W, Math.round(vw * 0.36))) };
  }

  function currentSidebarWidth() {
    const rect = els.sidebar ? els.sidebar.getBoundingClientRect() : null;
    return Math.round((rect && rect.width) || sidebarCustomWidth || SIDEBAR_DEFAULT_W);
  }

  function applySidebarWidth(width, opts = {}) {
    const b = sidebarWidthBounds();
    const w = Math.min(b.max, Math.max(b.min, Math.round(Number(width) || SIDEBAR_DEFAULT_W)));
    sidebarCustomWidth = w;
    try {
      document.documentElement.style.setProperty('--sidebar-w', `${w}px`);
    } catch {}
    if (els.sidebarResizer) {
      els.sidebarResizer.setAttribute('aria-valuemin', String(b.min));
      els.sidebarResizer.setAttribute('aria-valuemax', String(b.max));
      els.sidebarResizer.setAttribute('aria-valuenow', String(w));
      els.sidebarResizer.title = `当前 ${w}px · 拖动调宽 · 双击复位`;
    }
    if (opts.persist) {
      try {
        localStorage.setItem(STORAGE_SIDEBAR_WIDTH, String(w));
      } catch {}
    }
    return w;
  }

  function resetSidebarWidth() {
    sidebarCustomWidth = 0;
    try {
      document.documentElement.style.removeProperty('--sidebar-w');
      localStorage.removeItem(STORAGE_SIDEBAR_WIDTH);
    } catch {}
    const actual = currentSidebarWidth();
    const b = sidebarWidthBounds();
    if (els.sidebarResizer) {
      els.sidebarResizer.setAttribute('aria-valuemin', String(b.min));
      els.sidebarResizer.setAttribute('aria-valuemax', String(b.max));
      els.sidebarResizer.setAttribute('aria-valuenow', String(actual));
      els.sidebarResizer.title = `当前 ${actual}px · 拖动调宽 · 双击复位`;
    }
  }

  function rdockBounds() {
    const vw = window.innerWidth || 1440;
    return { min: RDOCK_MIN_W, max: Math.max(RDOCK_MIN_W + 60, Math.min(RDOCK_MAX_W, Math.round(vw * 0.4))) };
  }

  function applyRightDockWidth(width, opts = {}) {
    const b = rdockBounds();
    const w = Math.min(b.max, Math.max(b.min, Math.round(Number(width) || RDOCK_DEFAULT_W)));
    rightDockWidth = w;
    if (opts.writeVar !== false) {
      try {
        els.viewChat.style.setProperty('--chat-rdock-w', `${w}px`);
      } catch {}
    }
    if (els.rdockResizer) {
      els.rdockResizer.setAttribute('aria-valuemin', String(b.min));
      els.rdockResizer.setAttribute('aria-valuemax', String(b.max));
      els.rdockResizer.setAttribute('aria-valuenow', String(w));
      els.rdockResizer.title = `当前 ${w}px · 拖动调宽 · 双击复位`;
    }
    if (opts.persist) {
      try {
        localStorage.setItem(STORAGE_RDOCK_WIDTH, String(w));
      } catch {}
    }
    return w;
  }

  function resetRightDockWidth() {
    applyRightDockWidth(RDOCK_DEFAULT_W, { persist: true });
  }

  function setRightDockCollapsed(collapsed, opts = {}) {
    rightDockCollapsed = !!collapsed;
    if (!els.viewChat) return;
    els.viewChat.classList.toggle('is-rdock-collapsed', rightDockCollapsed);
    if (els.chatRightDock) {
      try {
        els.chatRightDock.inert = rightDockCollapsed;
      } catch {}
      if (rightDockCollapsed) els.chatRightDock.setAttribute('aria-hidden', 'true');
      else els.chatRightDock.removeAttribute('aria-hidden');
    }
    if (els.btnRightDockCollapse) {
      els.btnRightDockCollapse.setAttribute('aria-expanded', rightDockCollapsed ? 'false' : 'true');
    }
    if (els.btnRightDockExpand) {
      els.btnRightDockExpand.hidden = !rightDockCollapsed;
      els.btnRightDockExpand.setAttribute('aria-expanded', rightDockCollapsed ? 'false' : 'true');
    }
    if (opts.persist !== false) {
      try {
        localStorage.setItem(STORAGE_RDOCK_COLLAPSED, rightDockCollapsed ? '1' : '0');
      } catch {}
    }
    if (!opts.silent) {
      if (rightDockCollapsed && els.btnRightDockExpand) {
        try {
          els.btnRightDockExpand.focus({ preventScroll: true });
        } catch {}
      } else if (!rightDockCollapsed && els.btnRightDockCollapse) {
        try {
          els.btnRightDockCollapse.focus({ preventScroll: true });
        } catch {}
      }
    }
  }

  function bindColumnResizer(handle, opts) {
    if (!handle) return;
    const persistKey = opts.persistKey;
    let dragging = false;
    let pointerId = null;
    let startX = 0;
    let startW = 0;
    const onMove = (e) => {
      if (!dragging) return;
      if (pointerId != null && e.pointerId !== pointerId) return;
      const delta = (e.clientX - startX) * (opts.sign || 1);
      opts.apply(startW + delta, { persist: false });
    };
    const finish = (e) => {
      if (!dragging) return;
      dragging = false;
      try {
        if (handle.hasPointerCapture && pointerId != null && handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      } catch {}
      pointerId = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      if (opts.container) opts.container.classList.remove('is-col-resizing', 'is-rdock-resizing');
      if (persistKey) {
        try {
          localStorage.setItem(persistKey, String(opts.getWidth()));
        } catch {}
      }
      if (colResizeCleanup === finish) colResizeCleanup = null;
    };
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || dragging) return;
      if (opts.isDisabled && opts.isDisabled()) return;
      e.preventDefault();
      dragging = true;
      pointerId = e.pointerId;
      startX = e.clientX;
      startW = opts.getWidth();
      colResizeCleanup = finish;
      try {
        handle.setPointerCapture(e.pointerId);
      } catch {}
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
      if (opts.container) opts.container.classList.add(opts.activeClass || 'is-col-resizing');
    });
    handle.addEventListener('dblclick', (e) => {
      e.preventDefault();
      opts.reset();
    });
    handle.addEventListener('keydown', (e) => {
      if (opts.isDisabled && opts.isDisabled()) return;
      const step = e.shiftKey ? 40 : 16;
      const sign = opts.sign || 1;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        const dir = e.key === 'ArrowRight' ? 1 : -1;
        opts.apply(opts.getWidth() + dir * step * sign, { persist: true });
      } else if (e.key === 'Home') {
        e.preventDefault();
        opts.reset();
      } else if (e.key === 'End') {
        e.preventDefault();
        const b = opts.bounds();
        opts.apply(b.max, { persist: true });
      }
    });
  }

  function initResizableSidebars() {
    // 左侧栏宽度恢复
    const savedSidebarW = Number(storageGet(STORAGE_SIDEBAR_WIDTH));
    if (Number.isFinite(savedSidebarW) && savedSidebarW >= SIDEBAR_MIN_W) applySidebarWidth(savedSidebarW, { persist: false });
    else resetSidebarWidth();
    bindColumnResizer(els.sidebarResizer, {
      sign: 1,
      container: els.bodyLayout,
      activeClass: 'is-col-resizing',
      persistKey: STORAGE_SIDEBAR_WIDTH,
      isDisabled: () => S.sidebarCollapsed,
      getWidth: () => (sidebarCustomWidth || currentSidebarWidth()),
      bounds: sidebarWidthBounds,
      apply: (w, o) => applySidebarWidth(w, o),
      reset: () => resetSidebarWidth()
    });

    // 右侧工具栏宽度与收起状态恢复
    const savedRdockW = Number(storageGet(STORAGE_RDOCK_WIDTH));
    if (Number.isFinite(savedRdockW) && savedRdockW >= RDOCK_MIN_W) applyRightDockWidth(savedRdockW, { persist: false });
    else applyRightDockWidth(RDOCK_DEFAULT_W, { writeVar: false });
    setRightDockCollapsed(storageGet(STORAGE_RDOCK_COLLAPSED) === '1', { persist: false, silent: true });
    bindColumnResizer(els.rdockResizer, {
      sign: -1,
      container: els.viewChat,
      activeClass: 'is-rdock-resizing',
      persistKey: STORAGE_RDOCK_WIDTH,
      isDisabled: () => rightDockCollapsed,
      getWidth: () => rightDockWidth,
      bounds: rdockBounds,
      apply: (w, o) => applyRightDockWidth(w, o),
      reset: () => resetRightDockWidth()
    });
    if (els.btnRightDockCollapse) els.btnRightDockCollapse.addEventListener('click', () => setRightDockCollapsed(true));
    if (els.btnRightDockExpand) els.btnRightDockExpand.addEventListener('click', () => setRightDockCollapsed(false));
    window.addEventListener('resize', () => {
      if (sidebarCustomWidth) applySidebarWidth(sidebarCustomWidth, { persist: false });
      if (els.viewChat && els.viewChat.style.getPropertyValue('--chat-rdock-w')) applyRightDockWidth(rightDockWidth, { persist: false });
    });
  }

  // ------------------------------------------------------------------
  // 附件（本地文本文件 → 作为上下文随消息提交）
  // ------------------------------------------------------------------

  const REMOVE_ICON_SVG =
    '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';

  function pendingImageCount() {
    return S.pendingAttachments.filter((a) => a && (a.kind === 'image' || a.kind === 'video')).length;
  }

  /** 当前所选模型的视觉能力：true / false / null（未知） */
  function modelVisionState(modelId) {
    const m = S.models.find((x) => x.id === modelId || x.id === S.selectedModel);
    if (!m) return null;
    return m.vision === true ? true : m.vision === false ? false : null;
  }

  function renderAttachments() {
    if (!els.attachRow) return;
    els.attachRow.textContent = '';
    const has = S.pendingAttachments.length > 0;
    els.attachRow.hidden = !has;
    if (!has) return;
    S.pendingAttachments.forEach((f, i) => {
      const isImage = f.kind === 'image';
      const isVideo = f.kind === 'video';
      const chip = document.createElement('span');
      chip.className = 'attach-chip' + (isImage ? ' is-image' : isVideo ? ' is-video' : '');
      chip.dataset.attachId = f.id;
      chip.dataset.kind = f.kind || 'text';
      chip.title = f.name;
      if (isImage) {
        const thumb = document.createElement('img');
        thumb.className = 'attach-thumb';
        thumb.alt = '';
        const cached = f.dataUrl || imageDataUrlCache.get(f.imageId);
        if (cached) thumb.src = cached;
        else hydrateMessageImage(thumb, f);
        chip.append(thumb);
      } else if (isVideo) {
        const poster = document.createElement('span');
        poster.className = 'attach-thumb attach-video-thumb';
        const first = Array.isArray(f.frames) && f.frames[0];
        if (first) {
          const thumb = document.createElement('img');
          thumb.className = 'attach-thumb';
          thumb.alt = '';
          const cached = first.dataUrl || imageDataUrlCache.get(first.imageId);
          if (cached) thumb.src = cached;
          else hydrateMessageImage(thumb, first);
          poster.append(thumb);
        }
        const play = document.createElement('i');
        play.className = 'attach-video-play';
        play.textContent = '▶';
        poster.append(play);
        chip.append(poster);
      } else {
        const ico = document.createElement('span');
        ico.innerHTML = FILE_ICON_SVG;
        chip.append(ico);
      }
      const name = document.createElement('span');
      name.className = 'attach-name';
      name.textContent = f.name;
      const size = document.createElement('span');
      size.className = 'attach-size';
      size.textContent = isVideo
        ? `${fmtVideoDuration(f.duration)} · ${Array.isArray(f.frames) ? f.frames.length : 0} 帧${f.sampling && f.sampling.mode === 'adaptive' && (f.sampling.sceneCuts || []).length ? ' · 自适应' : ''}`
        : core.formatBytes ? core.formatBytes(f.size) : `${Math.max(1, Math.round(f.size / 1024))} KB`;
      if (isVideo) {
        if (f.transcript && f.transcript.text) {
          const tag = document.createElement('span');
          tag.className = 'attach-transcript-tag';
          tag.textContent = `已转写 ${f.transcript.text.length} 字`;
          tag.title = f.transcript.text.slice(0, 300);
          chip.append(name, tag);
        } else {
          chip.append(name);
        }
        const trBtn = document.createElement('button');
        trBtn.type = 'button';
        trBtn.className = 'attach-act';
        trBtn.dataset.transcribe = String(i);
        trBtn.title = f.transcript && f.transcript.text ? '重新转写台词' : '本地识别音轨台词（不联网，模型首次自动下载）';
        trBtn.textContent = f.transcript && f.transcript.text ? '重转' : '转写台词';
        chip.append(size, trBtn);
      } else {
        chip.append(name, size);
      }
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'attach-x';
      x.dataset.remove = String(i);
      x.title = '移除附件';
      x.setAttribute('aria-label', `移除附件 ${f.name}`);
      x.innerHTML = REMOVE_ICON_SVG;
      chip.append(x);
      els.attachRow.append(chip);
    });
  }

  function rejectAttachmentsForToolAgent() {
    const ag = chatAgent();
    if (!isToolAgent(ag)) return false;
    toast(`当前「${ag.name}」是内置工具，不支持图片或文本附件；请先切换到通用助手等对话型智能体`, true);
    return true;
  }

  function clearAttachments() {
    if (!S.pendingAttachments.length) return;
    S.pendingAttachments = [];
    renderAttachments();
    updateComposer();
    scheduleContextMeterUpdate(0);
    scheduleMediaCleanup(2000);
  }

  function addAttachmentFiles(files, rejected) {
    const rejectedList = Array.isArray(rejected) ? rejected.filter(Boolean).map(String) : [];
    const incoming = Array.isArray(files) ? files : [];
    if ((incoming.length || rejectedList.length) && rejectAttachmentsForToolAgent()) return;
    let added = 0;
    let addedImages = 0;
    let addedVideos = 0;
    let addedFrames = 0;
    let skipped = 0;
    let tooMany = false;
    for (const f of incoming) {
      const isImage = !!(f && f.kind === 'image' && typeof f.dataUrl === 'string' && f.imageId);
      const isVideo = !!(f && f.kind === 'video' && f.videoId && Array.isArray(f.frames) && f.frames.length);
      const isText = !!(f && typeof f.content === 'string' && f.content.length);
      if (!f || (!isImage && !isVideo && !isText)) {
        skipped += 1;
        continue;
      }
      const kind = isImage ? 'image' : isVideo ? 'video' : 'text';
      const name = String(f.name || (isImage ? '图片' : isVideo ? '视频' : '未命名文件'));
      const size = Number(f.size) || (isImage || isVideo ? 0 : f.content.length);
      if (S.pendingAttachments.some((a) => a.name === name && a.size === size && a.kind === kind)) {
        skipped += 1;
        continue;
      }
      if (S.pendingAttachments.length >= MAX_ATTACHMENTS) {
        tooMany = true;
        break;
      }
      if (isImage) {
        imageDataUrlCache.set(f.imageId, f.dataUrl);
        S.pendingAttachments.push({
          id: f.imageId,
          kind: 'image',
          imageId: f.imageId,
          name,
          size,
          mime: f.mime || '',
          dataUrl: f.dataUrl
        });
        addedImages += 1;
      } else if (isVideo) {
        const frames = f.frames.map((fr, i) => {
          const imageId = fr && fr.imageId;
          const dataUrl = (fr && (fr.dataUrl || imageDataUrlCache.get(imageId))) || '';
          if (imageId && dataUrl) imageDataUrlCache.set(imageId, dataUrl);
          return { imageId, dataUrl, ts: Number(fr && fr.ts) || 0, index: i };
        }).filter((fr) => fr.imageId);
        if (!frames.length) {
          skipped += 1;
          continue;
        }
        S.pendingAttachments.push({
          id: f.videoId,
          kind: 'video',
          videoId: f.videoId,
          name,
          size,
          mime: f.mime || 'video/mp4',
          duration: Number(f.duration) || 0,
          width: Number(f.width) || 0,
          height: Number(f.height) || 0,
          frames,
          sampling: f.sampling && typeof f.sampling === 'object' ? f.sampling : null,
          engine: f.engine || 'browser',
          transcript: f.transcript || null,
          audio: f.audio || null
        });
        addedVideos += 1;
        addedFrames += frames.length;
      } else {
        S.pendingAttachments.push({
          id: `f_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
          kind: 'text',
          name,
          size,
          content: f.content
        });
      }
      added += 1;
    }
    renderAttachments();
    updateComposer();
    scheduleContextMeterUpdate(0);
    const visionState = (addedImages || addedVideos) ? modelVisionState(S.selectedModel) : null;
    // v3.6.3（TC-CHAT-005 观察项②）：混合选择合法与非法文件时，把被拒文件与原因一并提示，不再静默丢弃
    const rejectedNote = rejectedList.length
      ? `；另有 ${rejectedList.length} 个未添加：${rejectedList.slice(0, 3).join('；')}${rejectedList.length > 3 ? ` 等 ${rejectedList.length} 个` : ''}`
      : '';
    const hasRejected = rejectedList.length > 0;
    if ((addedImages || addedVideos) && isToolAgent(chatAgent())) {
      toast('当前技能是内置工具，不支持图片、视频或文本附件；请移除附件，或切换到通用助手等对话技能' + rejectedNote, true);
      return;
    }
    if (visionState === false) {
      toast('当前模型未启用视觉输入（未加载 mmproj），视频拆帧与图片识别都不可用，请切换支持视觉的模型' + rejectedNote, true);
      return;
    }
    if (tooMany) toast(`最多添加 ${MAX_ATTACHMENTS} 个附件${rejectedNote}`, true);
    else if (added) {
      const parts = [];
      if (addedImages) parts.push(`图片 ${addedImages} 张`);
      if (addedVideos) parts.push(`视频 ${addedVideos} 段（共抽取 ${addedFrames} 帧）`);
      if (added > addedImages + addedVideos) parts.push(`文本 ${added - addedImages - addedVideos} 份`);
      toast(`已添加 ${added} 个附件（${parts.join('、')}），发送时会随消息一起提交` + rejectedNote, hasRejected);
    } else if (skipped || hasRejected) toast('没有可添加的图片、视频或文本文件' + rejectedNote, true);
  }

  async function pickAttachments() {
    if (S.stream || S.toolRunning) {
      toast(S.stream ? '正在生成回复，请先停止生成' : '正在执行工具，请稍候再添加附件');
      return;
    }
    if (rejectAttachmentsForToolAgent()) return;
    if (!api.pickFiles) {
      toast('当前版本不支持添加附件', true);
      return;
    }
    try {
      const r = await api.pickFiles();
      if (!r || r.canceled) return;
      const list = Array.isArray(r.files) ? r.files : [];
      const rejected = Array.isArray(r.errors) ? r.errors : [];
      if (!list.length && !rejected.length) {
        if (r.error) toast(`添加失败：${r.error}`, true);
        return;
      }
      const prepared = await prepareIncomingFiles(list, rejected);
      if (prepared.files.length || prepared.rejected.length) addAttachmentFiles(prepared.files, prepared.rejected);
    } catch (err) {
      toast(`添加失败：${(err && err.message) || err}`, true);
    }
  }

  // ------------------------------------------------------------------
  // v4.1 输入体验：拖拽文件 / 图片、剪贴板粘贴、输入框右键菜单
  // ------------------------------------------------------------------
  let dropDepth = 0;
  let inputCtxOpen = false;
  let inputCtxToken = 0;
  let inputCtxSelection = { start: 0, end: 0 };

  function bytesToBase64(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function dragHasFiles(e) {
    const dt = e.dataTransfer;
    if (!dt) return false;
    try {
      const types = Array.from(dt.types || []);
      if (types.includes('Files')) return true;
      return !!(dt.files && dt.files.length);
    } catch {
      return false;
    }
  }

  function chatDropAllowed() {
    if (S.currentView !== 'chat') return false;
    if (document.body.dataset.drawer === 'open') return false;
    // 注意：模态框内部 .modal 子节点本身没有 hidden 属性，必须检查外层 .modal-root
    if (document.querySelector('.modal-root:not([hidden])')) return false;
    if (document.querySelector('#runParamsDrawer:not([hidden]), #draftOptPopover:not([hidden]), #searchPalette:not([hidden])')) return false;
    return true;
  }

  function hideDropOverlay() {
    dropDepth = 0;
    const overlay = $('chatDropOverlay');
    if (overlay) overlay.hidden = true;
    document.body.classList.remove('is-file-drag');
  }

  function showDropOverlay() {
    const overlay = $('chatDropOverlay');
    if (!overlay || !chatDropAllowed()) return;
    overlay.hidden = false;
    document.body.classList.add('is-file-drag');
  }

  async function importInlineImageFile(file) {
    const name = String(file.name || '');
    const size = Number(file.size) || 0;
    if (size > 10 * 1024 * 1024) throw new Error('图片超过 10 MB 上限');
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (!bytes.length) throw new Error('图片内容为空');
    if (!api.importImageData) throw new Error('当前版本不支持导入图片数据');
    const res = await api.importImageData({ name, dataBase64: bytesToBase64(bytes) });
    if (!res || !res.ok) throw new Error((res && res.error) || '图片读取失败');
    return res.file;
  }

  async function importInlineVideoFile(file) {
    const name = String(file.name || '');
    const size = Number(file.size) || 0;
    if (size > 80 * 1024 * 1024) throw new Error('视频超过 80 MB 上限');
    if (!api.importVideoData) throw new Error('当前版本不支持导入视频数据');
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (!bytes.length) throw new Error('视频内容为空');
    const res = await api.importVideoData({ name, dataBase64: bytesToBase64(bytes) });
    if (!res || !res.ok || !res.file) throw new Error((res && res.error) || '视频读取失败');
    return res.file;
  }

  async function importInlineTextFile(file) {
    const name = String(file.name || '粘贴文本.txt');
    const size = Number(file.size) || 0;
    if (size > 256 * 1024) throw new Error('文件超过 256 KB 上限');
    const raw = await file.text();
    const content = raw.replace(/^\uFEFF/, '');
    if (!content.length) throw new Error('文件内容为空');
    return { kind: 'text', name, size: content.length, content };
  }

  async function readDroppedOrPastedFileList(fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return;
    if (S.stream || S.toolRunning) {
      toast(S.stream ? '正在生成回复，请先停止生成' : '正在执行工具，请稍候再添加附件');
      return;
    }
    if (rejectAttachmentsForToolAgent()) return;
    const paths = [];
    const inline = [];
    for (const f of files) {
      let p = '';
      try {
        p = api.getPathForFile ? api.getPathForFile(f) : (f && f.path) || '';
      } catch {
        p = '';
      }
      if (p && typeof p === 'string') paths.push(p);
      else inline.push(f);
    }
    const allFiles = [];
    const rejected = [];
    if (paths.length) {
      if (!api.readFiles) {
        toast('当前版本不支持直接读取拖入的文件', true);
        return;
      }
      const r = await api.readFiles(paths);
      if (r && r.error && !(r.errors || []).length) rejected.push(r.error);
      if (r && Array.isArray(r.files)) allFiles.push(...r.files);
      if (r && Array.isArray(r.errors)) rejected.push(...r.errors);
    }
    for (const f of inline) {
      const name = String((f && f.name) || '图片');
      const type = String((f && f.type) || '').toLowerCase();
      const isImage = type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp)$/i.test(name);
      const isVideo = type.startsWith('video/') || /\.(mp4|m4v|webm|mov|ogv)$/i.test(name);
      try {
        if (isImage) allFiles.push(await importInlineImageFile(f));
        else if (isVideo) allFiles.push(await importInlineVideoFile(f));
        else if (type.startsWith('text/') || /\.(txt|md|markdown|json|csv|tsv|log|js|mjs|cjs|ts|tsx|jsx|py|java|c|h|cpp|hpp|cs|go|rs|rb|php|html|css|scss|xml|yaml|yml|ini|toml|sh|bat|ps1|sql)$/i.test(name)) {
          allFiles.push(await importInlineTextFile(f));
        } else {
          throw new Error('仅支持图片、视频或文本文件');
        }
      } catch (err) {
        rejected.push(`${name}：${(err && err.message) || err}`);
      }
    }
    if (allFiles.length || rejected.length) {
      const prepared = await prepareIncomingFiles(allFiles, rejected);
      if (prepared.files.length || prepared.rejected.length) addAttachmentFiles(prepared.files, prepared.rejected);
    }
  }

  async function pasteClipboardImageAsAttachment() {
    if (S.stream || S.toolRunning) {
      toast(S.stream ? '正在生成回复，请先停止生成' : '正在执行工具，请稍候再粘贴图片');
      return;
    }
    if (rejectAttachmentsForToolAgent()) return;
    if (!api.readClipboardImage) {
      toast('当前版本不支持粘贴图片', true);
      return;
    }
    const r = await api.readClipboardImage();
    if (r && r.ok && (r.files || r.file)) {
      const list = Array.isArray(r.files) && r.files.length ? r.files : [r.file];
      addAttachmentFiles(list);
      return;
    }
    if (r && r.empty) {
      toast('剪贴板里没有可粘贴的图片', true);
      return;
    }
    toast(`粘贴图片失败：${(r && r.error) || '未知错误'}`, true);
  }

  async function pasteClipboardVideoAsAttachment() {
    if (S.stream || S.toolRunning) {
      toast(S.stream ? '正在生成回复，请先停止生成' : '正在执行工具，请稍候再粘贴视频');
      return;
    }
    if (rejectAttachmentsForToolAgent()) return;
    if (!api.readClipboardVideo) {
      toast('当前版本不支持粘贴视频', true);
      return;
    }
    toast('正在读取视频并抽取关键帧…');
    const r = await api.readClipboardVideo();
    if (!r || !r.ok || !r.file) {
      if (r && r.empty) toast('剪贴板里没有可粘贴的视频', true);
      else toast(`粘贴视频失败：${(r && r.error) || '未知错误'}`, true);
      return;
    }
    const prepared = await prepareIncomingFiles([r.file], []);
    if (prepared.files.length || prepared.rejected.length) addAttachmentFiles(prepared.files, prepared.rejected);
  }

  async function handleComposerPasteEvent(e) {
    const dt = e.clipboardData;
    if (!dt) return;
    const plain = dt.getData('text/plain') || '';
    const files = Array.from(dt.files || []);
    const items = Array.from(dt.items || []);
    const imageItems = items.filter((it) => it && it.kind === 'file' && /^image\//i.test(it.type || ''));
    const hasImageFile = files.some((f) => /^image\//i.test((f && f.type) || '')) || imageItems.length > 0;
    // 纯文本 / 同时带文本的富内容：保留 Ctrl+V 原生文本粘贴，不抢占
    if (plain) return;
    // 资源管理器复制的文件在 paste 事件里往往既没有 files 也没有 text/plain，
    // 先同步拦截（避免默认粘贴失败），再向主进程确认剪贴板里是图片文件还是视频文件。
    if (!hasImageFile && !files.length) {
      if (!api.clipboardInfo && !api.readClipboardVideo) return;
      e.preventDefault();
      if (S.stream || S.toolRunning) {
        toast(S.stream ? '正在生成回复，请先停止生成' : '正在执行工具，请稍候再粘贴');
        return;
      }
      let info = { hasText: false, hasImage: false, hasVideo: false };
      try {
        if (api.clipboardInfo) info = await api.clipboardInfo();
      } catch {
        info = { hasText: false, hasImage: false, hasVideo: false };
      }
      if (info.hasText) {
        try {
          const text = api.readClipboardText ? await api.readClipboardText() : '';
          if (text && els.input) {
            const s = els.input.selectionStart || 0;
            const en = els.input.selectionEnd || 0;
            els.input.focus();
            els.input.setSelectionRange(s, en);
            const ok = document.execCommand('insertText', false, text);
            if (!ok) {
              els.input.setRangeText(text, s, en, 'end');
              els.input.dispatchEvent(new Event('input', { bubbles: true }));
            }
          }
        } catch {}
        return;
      }
      if (info.hasImage) {
        await pasteClipboardImageAsAttachment();
        return;
      }
      if (info.hasVideo) {
        await pasteClipboardVideoAsAttachment();
        return;
      }
      return;
    }
    e.preventDefault();
    if (S.stream || S.toolRunning) {
      toast(S.stream ? '正在生成回复，请先停止生成' : '正在执行工具，请稍候再粘贴图片');
      return;
    }
    // 优先用主进程读取系统剪贴板位图（Windows 截图 / 浏览器复制图片最稳，命名统一）
    if (api.readClipboardImage) {
      try {
        const r = await api.readClipboardImage();
        if (r && r.ok && r.file) {
          addAttachmentFiles([r.file]);
          return;
        }
        if (r && r.error && !r.empty) {
          toast(`粘贴图片失败：${r.error}`, true);
          return;
        }
      } catch {
        /* 回退读取 DataTransfer 里的 File */
      }
    }
    const fallback = files.length ? files : imageItems.map((it) => it.getAsFile()).filter(Boolean);
    if (fallback.length) {
      await readDroppedOrPastedFileList(fallback);
      return;
    }
    toast('剪贴板里没有可粘贴的图片', true);
  }

  function closeInputCtxMenu() {
    inputCtxToken += 1;
    inputCtxOpen = false;
    const menu = $('inputCtxMenu');
    if (menu) menu.hidden = true;
  }

  async function openInputCtxMenu(x, y) {
    const menu = $('inputCtxMenu');
    if (!menu || !els.input) return;
    const token = ++inputCtxToken;
    inputCtxSelection = { start: els.input.selectionStart || 0, end: els.input.selectionEnd || 0 };
    let info = { hasText: false, hasImage: false, hasVideo: false };
    try {
      if (api.clipboardInfo) info = await api.clipboardInfo();
    } catch {
      info = { hasText: false, hasImage: false, hasVideo: false };
    }
    if (token !== inputCtxToken || S.currentView !== 'chat') return;
    const { start, end } = inputCtxSelection;
    const hasSel = end > start;
    menu.textContent = '';
    const appendItem = (cmd, label, disabled, kind) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ctx-item' + (cmd === 'paste' || cmd === 'paste-image' || cmd === 'paste-video' ? ' is-paste' : '');
      btn.dataset.cmd = cmd;
      btn.setAttribute('role', 'menuitem');
      btn.disabled = !!disabled;
      const text = document.createElement('span');
      text.textContent = label;
      btn.append(text);
      if (kind) {
        const k = document.createElement('span');
        k.className = 'ctx-kind';
        k.textContent = kind;
        btn.append(k);
      }
      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        handleInputCtxCommand(cmd);
      });
      menu.append(btn);
    };
    appendItem('cut', '剪切', !hasSel);
    appendItem('copy', '复制', !hasSel);
    if (info.hasText) appendItem('paste', '粘贴', false);
    else if (!info.hasImage && !info.hasVideo) appendItem('paste', '粘贴', true);
    if (info.hasImage) appendItem('paste-image', '粘贴图片', false, info.hasText ? '图片' : '');
    if (info.hasVideo) appendItem('paste-video', '粘贴视频', false, info.hasText || info.hasImage ? '视频' : '');
    const sep = document.createElement('div');
    sep.className = 'ctx-sep';
    sep.setAttribute('role', 'separator');
    menu.append(sep);
    appendItem('select-all', '全选', !els.input.value);
    menu.hidden = false;
    const mw = menu.offsetWidth || 156;
    const mh = menu.offsetHeight || 172;
    const left = Math.max(8, Math.min(x, window.innerWidth - mw - 8));
    const top = Math.max(8, Math.min(y, window.innerHeight - mh - 8));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    inputCtxOpen = true;
    const enabled = Array.from(menu.querySelectorAll('.ctx-item')).filter((el) => !el.disabled);
    if (enabled.length) {
      try {
        enabled[0].focus({ preventScroll: true });
      } catch {
        /* 忽略 */
      }
    }
  }

  async function handleInputCtxCommand(cmd) {
    const input = els.input;
    if (!input) return;
    const { start, end } = inputCtxSelection;
    closeInputCtxMenu();
    input.focus();
    if (cmd === 'select-all') {
      input.select();
      return;
    }
    input.setSelectionRange(start, end);
    if (cmd === 'copy' || cmd === 'cut') {
      const sel = input.value.slice(start, end);
      if (!sel) return;
      try {
        await api.copyText(sel);
      } catch {}
      if (cmd === 'cut') {
        const ok = document.execCommand('insertText', false, '');
        if (!ok) {
          input.setRangeText('', start, end, 'start');
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }
      return;
    }
    if (cmd === 'paste-video') {
      try {
        await pasteClipboardVideoAsAttachment();
      } catch (err) {
        toast(`粘贴视频失败：${(err && err.message) || err}`, true);
      }
      return;
    }
    if (cmd === 'paste' || cmd === 'paste-image') {
      if (S.stream || S.toolRunning) {
        toast(S.stream ? '正在生成回复，请先停止生成' : '正在执行工具，请稍候再粘贴');
        return;
      }
      try {
        if (cmd === 'paste') {
          const text = api.readClipboardText ? await api.readClipboardText() : '';
          if (text) {
            input.focus();
            input.setSelectionRange(start, end);
            const ok = document.execCommand('insertText', false, text);
            if (!ok) {
              input.setRangeText(text, start, end, 'end');
              input.dispatchEvent(new Event('input', { bubbles: true }));
            }
            return;
          }
        }
        await pasteClipboardImageAsAttachment();
      } catch (err) {
        toast(`粘贴失败：${(err && err.message) || err}`, true);
      }
    }
  }

  function bindInputExperience() {
    // 全局拦截文件拖放：避免 Electron 默认导航到 file:// 打开文件
    document.addEventListener('dragenter', (e) => {
      if (!dragHasFiles(e)) return;
      e.preventDefault();
      if (!chatDropAllowed()) {
        hideDropOverlay();
        return;
      }
      dropDepth += 1;
      showDropOverlay();
    }, true);
    document.addEventListener('dragover', (e) => {
      if (!dragHasFiles(e)) return;
      e.preventDefault();
      const allowed = chatDropAllowed();
      try {
        e.dataTransfer.dropEffect = allowed ? 'copy' : 'none';
      } catch {}
      if (allowed) showDropOverlay();
      else hideDropOverlay();
    }, true);
    document.addEventListener('dragleave', (e) => {
      if (!dragHasFiles(e)) return;
      if (!chatDropAllowed()) {
        hideDropOverlay();
        return;
      }
      dropDepth = Math.max(0, dropDepth - 1);
      if (dropDepth === 0) hideDropOverlay();
    }, true);
    document.addEventListener('drop', (e) => {
      if (!dragHasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      const allowed = chatDropAllowed();
      hideDropOverlay();
      if (!allowed) return;
      const files = e.dataTransfer && e.dataTransfer.files;
      if (!files || !files.length) return;
      readDroppedOrPastedFileList(files)
        .then(() => {
          if (els.input && !S.stream) els.input.focus();
        })
        .catch((err) => {
          toast(`添加失败：${(err && err.message) || err}`, true);
        });
    }, true);

    // Ctrl+V：纯文本走原生粘贴；剪贴板是图片时转为图片附件
    if (els.input) {
      els.input.addEventListener('paste', (e) => {
        handleComposerPasteEvent(e).catch((err) => {
          toast(`粘贴失败：${(err && err.message) || err}`, true);
        });
      });
      els.input.addEventListener('contextmenu', (e) => {
        if (S.currentView !== 'chat') return;
        e.preventDefault();
        const rect = els.input.getBoundingClientRect();
        const x = Number.isFinite(e.clientX) && (e.clientX || e.clientY) ? e.clientX : rect.left + 18;
        const y = Number.isFinite(e.clientY) && (e.clientX || e.clientY) ? e.clientY : rect.top + 22;
        openInputCtxMenu(x, y);
      });
    }

    // 点击菜单外 / Esc / 窗口失焦 / 尺寸变化时收起
    document.addEventListener('mousedown', (e) => {
      if (!inputCtxOpen) return;
      const menu = $('inputCtxMenu');
      if (menu && menu.contains(e.target)) return;
      closeInputCtxMenu();
    });
    document.addEventListener('keydown', (e) => {
      if (!inputCtxOpen) return;
      const menu = $('inputCtxMenu');
      const items = menu ? Array.from(menu.querySelectorAll('.ctx-item')).filter((el) => !el.disabled && !el.hidden) : [];
      const cur = items.indexOf(document.activeElement);
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeInputCtxMenu();
        if (els.input) els.input.focus();
        return;
      }
      if (e.key === 'Tab') {
        // 键盘可达性：Tab / Shift+Tab 在菜单项之间循环，不把焦点丢到背后页面（Esc 才关闭并回到输入框）
        e.preventDefault();
        e.stopPropagation();
        if (!items.length) return;
        const next = e.shiftKey
          ? (cur < 0 ? items.length - 1 : (cur - 1 + items.length) % items.length)
          : (cur < 0 ? 0 : (cur + 1) % items.length);
        try {
          items[next].focus({ preventScroll: true });
        } catch {
          /* 忽略 */
        }
        return;
      }
      if (!items.length) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        e.stopPropagation();
        let next = cur;
        if (e.key === 'Home') next = 0;
        else if (e.key === 'End') next = items.length - 1;
        else if (e.key === 'ArrowDown') next = cur < 0 ? 0 : (cur + 1) % items.length;
        else next = cur < 0 ? items.length - 1 : (cur - 1 + items.length) % items.length;
        try {
          items[next].focus({ preventScroll: true });
        } catch {
          /* 忽略 */
        }
      }
    }, true);
    window.addEventListener('blur', () => {
      hideDropOverlay();
      closeInputCtxMenu();
    });
    window.addEventListener('resize', closeInputCtxMenu);
  }
    return { setSidebarCollapsed, sidebarWidthBounds, currentSidebarWidth, applySidebarWidth, resetSidebarWidth, rdockBounds, applyRightDockWidth, resetRightDockWidth, setRightDockCollapsed, bindColumnResizer, initResizableSidebars, pendingImageCount, modelVisionState, renderAttachments, rejectAttachmentsForToolAgent, clearAttachments, addAttachmentFiles, pickAttachments, bytesToBase64, dragHasFiles, chatDropAllowed, hideDropOverlay, showDropOverlay, importInlineImageFile, importInlineVideoFile, importInlineTextFile, readDroppedOrPastedFileList, pasteClipboardImageAsAttachment, pasteClipboardVideoAsAttachment, handleComposerPasteEvent, closeInputCtxMenu, openInputCtxMenu, handleInputCtxCommand, bindInputExperience };
  });
})();
