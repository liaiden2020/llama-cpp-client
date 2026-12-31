(() => {
  'use strict';
  /**
   * v4.8.0 P4c 模型切片（自 app.js 迁出）：
   *   - HF 仓库详情弹窗（量化组挑选/文件清单/几何尺寸保存/最大化/拖拽缩放/键盘调整）
   *   - 下载任务悬浮面板（进度/暂停/继续/取消/重试）与下载任务状态映射
   *   - 相关 DOM 绑定（在 init 中完成）与事件委托（data-hf-act / data-dl-act）
   */
  const LT = window.LT;
  if (!LT) throw new Error('kernel.js 必须在 features/models.js 之前加载');
  LT.registerFeature('models', function initModels(ctx) {
    const els = ctx.els;
    const api = ctx.api;
    const toast = ctx.toast;
    const fmtBytes = ctx.fmtBytes;
    const fmtNum = ctx.fmtNum;
    const fmtDateShort = ctx.fmtDateShort;

    let repoModalState = {
      repoId: '',
      repo: null,
      groups: [],
      base: '',
      selectedMainKey: '',
      selectedExtras: new Set(),
      files: [],
      totalBytes: 0,
      lastFocus: null
    };
    const REPO_MODAL_GEO_KEY = 'llamaLauncher.modalSize.repoModal';
    const REPO_MODAL_MIN_W = 640;
    const REPO_MODAL_MIN_H = 420;
    const REPO_MODAL_VIEWPORT_MARGIN = 24;
    const REPO_MODAL_MAX_GAP = 48;
    let repoModalGeo = null;
    let repoModalDrag = null;
    let repoModalClampTimer = 0;
    let repoModalSaveTimer = 0;
    let dlDockHidden = false;
    let dlDockCollapsed = false;

  function updateRepoModalFooter() {
    if (!repoModalState || !els.btnRepoDownload) return;
    const main = repoModalState.groups.find((g) => g.key === repoModalState.selectedMainKey && g.role === 'main');
    const files = [];
    let bytes = 0;
    if (main) {
      for (const f of main.files) files.push(f);
      bytes += main.totalBytes || 0;
    }
    for (const g of repoModalState.groups) {
      if (repoModalState.selectedExtras.has(g.key) && (g.role === 'mmproj' || g.role === 'draft')) {
        for (const f of g.files) files.push(f);
        bytes += g.totalBytes || 0;
      }
    }
    repoModalState.files = files;
    repoModalState.totalBytes = bytes;
    els.btnRepoDownload.disabled = !main || !files.length;
    els.btnRepoDownload.textContent = main ? `开始下载（${fmtBytes(bytes)} · ${files.length} 个文件）` : '请先选择一个主模型量化版本';
  }

  function selectMainGroupInModal(key) {
    if (!repoModalState) return;
    const g = repoModalState.groups.find((x) => x.key === key && x.role === 'main');
    if (!g) return;
    repoModalState.selectedMainKey = g.key;
    const body = els.repoModalBody;
    for (const card of body.querySelectorAll('.quant-group-card[data-gkey]')) {
      if (card.dataset.role === 'main') {
        const on = card.dataset.gkey === key;
        card.classList.toggle('is-selected', on);
        const radio = card.querySelector('input[type="radio"]');
        if (radio) radio.checked = on;
      }
    }
    updateRepoModalFooter();
  }

  function repoModalViewport() {
    const vw = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1280);
    const vh = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 800);
    return { vw, vh };
  }

  function repoModalLimits(vw, vh) {
    const maxW = Math.max(240, vw - REPO_MODAL_VIEWPORT_MARGIN);
    const maxH = Math.max(200, vh - REPO_MODAL_VIEWPORT_MARGIN);
    return {
      minW: Math.min(REPO_MODAL_MIN_W, maxW),
      minH: Math.min(REPO_MODAL_MIN_H, maxH),
      maxW,
      maxH
    };
  }

  function clampRepoModalValue(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }

  function clampRepoModalSize(w, h, vw, vh) {
    const lim = repoModalLimits(vw, vh);
    return {
      w: clampRepoModalValue(Number.isFinite(w) ? w : lim.minW, lim.minW, lim.maxW),
      h: clampRepoModalValue(Number.isFinite(h) ? h : lim.minH, lim.minH, lim.maxH)
    };
  }

  function repoModalMaximizedSize(vw, vh) {
    const lim = repoModalLimits(vw, vh);
    return {
      w: clampRepoModalValue(vw - REPO_MODAL_MAX_GAP, lim.minW, lim.maxW),
      h: clampRepoModalValue(vh - REPO_MODAL_MAX_GAP, lim.minH, lim.maxH)
    };
  }

  function readRepoModalGeometry() {
    try {
      const raw = ctx.storageGet(REPO_MODAL_GEO_KEY);
      if (!raw) return null;
      const o = JSON.parse(raw);
      if (!o || typeof o !== 'object') return null;
      const w = Number(o.w);
      const h = Number(o.h);
      return {
        w: Number.isFinite(w) && w > 0 ? w : 0,
        h: Number.isFinite(h) && h > 0 ? h : 0,
        maximized: !!o.maximized
      };
    } catch {
      return null;
    }
  }

  function saveRepoModalGeometry(geo = repoModalGeo) {
    if (!geo) return;
    ctx.storageSet(REPO_MODAL_GEO_KEY, JSON.stringify({
      w: Math.round(Number(geo.w) || 0),
      h: Math.round(Number(geo.h) || 0),
      maximized: !!geo.maximized
    }));
  }

  function syncRepoModalMaxUI(maximized) {
    if (els.repoModalDialog) els.repoModalDialog.classList.toggle('is-maximized', !!maximized);
    if (!els.btnRepoMax) return;
    const label = maximized ? '还原为默认尺寸' : '放大到近全屏';
    els.btnRepoMax.setAttribute('aria-pressed', maximized ? 'true' : 'false');
    els.btnRepoMax.setAttribute('aria-label', label);
    els.btnRepoMax.title = `${label}（双击标题栏切换）`;
  }

  function clearRepoModalUserPosition(modal) {
    if (!modal) return;
    modal.classList.remove('is-user-positioned');
    modal.style.position = '';
    modal.style.left = '';
    modal.style.top = '';
    modal.style.margin = '';
  }

  function applyRepoModalGeometry() {
    const modal = els.repoModalDialog;
    if (!modal) return;
    const { vw, vh } = repoModalViewport();
    if (!repoModalGeo) repoModalGeo = readRepoModalGeometry() || { w: 0, h: 0, maximized: false };
    clearRepoModalUserPosition(modal);
    modal.classList.remove('is-resizing');
    if (repoModalGeo.maximized) {
      const m = repoModalMaximizedSize(vw, vh);
      modal.style.width = `${m.w}px`;
      modal.style.height = `${m.h}px`;
      syncRepoModalMaxUI(true);
      return;
    }
    syncRepoModalMaxUI(false);
    if (repoModalGeo.w > 0 && repoModalGeo.h > 0) {
      const s = clampRepoModalSize(repoModalGeo.w, repoModalGeo.h, vw, vh);
      repoModalGeo.w = s.w;
      repoModalGeo.h = s.h;
      modal.style.width = `${s.w}px`;
      modal.style.height = `${s.h}px`;
    } else {
      modal.style.width = '';
      modal.style.height = '';
    }
  }

  function resetRepoModalToDefaultSize() {
    const modal = els.repoModalDialog;
    if (!modal) return;
    clearRepoModalUserPosition(modal);
    modal.classList.remove('is-maximized');
    modal.style.width = '';
    modal.style.height = '';
    repoModalGeo = { w: 0, h: 0, maximized: false };
    syncRepoModalMaxUI(false);
    try { localStorage.removeItem(REPO_MODAL_GEO_KEY); } catch { /* 忽略 */ }
  }

  function toggleRepoModalMaximize() {
    const modal = els.repoModalDialog;
    if (!modal || !els.repoModal || els.repoModal.hidden) return;
    if (!repoModalGeo) repoModalGeo = readRepoModalGeometry() || { w: 0, h: 0, maximized: false };
    const { vw, vh } = repoModalViewport();
    const currentlyMax = modal.classList.contains('is-maximized');
    if (!currentlyMax) {
      const rect = modal.getBoundingClientRect();
      repoModalGeo.w = Math.round(rect.width);
      repoModalGeo.h = Math.round(rect.height);
      repoModalGeo.maximized = true;
      clearRepoModalUserPosition(modal);
      const m = repoModalMaximizedSize(vw, vh);
      modal.style.width = `${m.w}px`;
      modal.style.height = `${m.h}px`;
      syncRepoModalMaxUI(true);
    } else {
      repoModalGeo.maximized = false;
      clearRepoModalUserPosition(modal);
      if (repoModalGeo.w > 0 && repoModalGeo.h > 0) {
        const s = clampRepoModalSize(repoModalGeo.w, repoModalGeo.h, vw, vh);
        repoModalGeo.w = s.w;
        repoModalGeo.h = s.h;
        modal.style.width = `${s.w}px`;
        modal.style.height = `${s.h}px`;
      } else {
        modal.style.width = '';
        modal.style.height = '';
      }
      syncRepoModalMaxUI(false);
    }
    saveRepoModalGeometry();
  }

  function clampRepoModalToViewport(opts = {}) {
    const modal = els.repoModalDialog;
    if (!modal || !els.repoModal || els.repoModal.hidden) return;
    const { vw, vh } = repoModalViewport();
    if (!repoModalGeo) repoModalGeo = { w: 0, h: 0, maximized: modal.classList.contains('is-maximized') };
    if (repoModalGeo.maximized || modal.classList.contains('is-maximized')) {
      repoModalGeo.maximized = true;
      clearRepoModalUserPosition(modal);
      const m = repoModalMaximizedSize(vw, vh);
      modal.style.width = `${m.w}px`;
      modal.style.height = `${m.h}px`;
      syncRepoModalMaxUI(true);
      return;
    }
    const hasInlineSize = !!(modal.style.width || modal.style.height);
    if (!hasInlineSize && !(repoModalGeo.w > 0 && repoModalGeo.h > 0)) {
      modal.style.width = '';
      modal.style.height = '';
      return;
    }
    const rect = modal.getBoundingClientRect();
    const s = clampRepoModalSize(
      repoModalGeo.w > 0 ? repoModalGeo.w : rect.width,
      repoModalGeo.h > 0 ? repoModalGeo.h : rect.height,
      vw,
      vh
    );
    repoModalGeo.w = s.w;
    repoModalGeo.h = s.h;
    modal.style.width = `${s.w}px`;
    modal.style.height = `${s.h}px`;
    if (modal.classList.contains('is-user-positioned')) {
      const half = REPO_MODAL_VIEWPORT_MARGIN / 2;
      const left = parseFloat(modal.style.left);
      const top = parseFloat(modal.style.top);
      const maxLeft = Math.max(half, vw - half - s.w);
      const maxTop = Math.max(half, vh - half - s.h);
      modal.style.left = `${clampRepoModalValue(Number.isFinite(left) ? left : half, half, maxLeft)}px`;
      modal.style.top = `${clampRepoModalValue(Number.isFinite(top) ? top : half, half, maxTop)}px`;
    }
    if (opts.save !== false) {
      clearTimeout(repoModalSaveTimer);
      repoModalSaveTimer = setTimeout(() => {
        repoModalSaveTimer = 0;
        saveRepoModalGeometry();
      }, 80);
    }
  }

  function beginRepoModalResize(e) {
    const modal = els.repoModalDialog;
    const handle = els.repoModalResize;
    if (!modal || !handle || !els.repoModal || els.repoModal.hidden) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    const rect = modal.getBoundingClientRect();
    modal.classList.add('is-user-positioned');
    modal.style.position = 'fixed';
    modal.style.left = `${rect.left}px`;
    modal.style.top = `${rect.top}px`;
    modal.style.margin = '0';
    modal.style.width = `${rect.width}px`;
    modal.style.height = `${rect.height}px`;
    modal.classList.remove('is-maximized');
    syncRepoModalMaxUI(false);
    if (!repoModalGeo) repoModalGeo = { w: Math.round(rect.width), h: Math.round(rect.height), maximized: false };
    repoModalGeo.maximized = false;
    repoModalDrag = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startW: rect.width,
      startH: rect.height,
      startLeft: rect.left,
      startTop: rect.top
    };
    try { handle.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
    modal.classList.add('is-resizing');
    document.body.classList.add('modal-resizing');
  }

  function moveRepoModalResize(e) {
    const drag = repoModalDrag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    const modal = els.repoModalDialog;
    if (!modal) return;
    if (e.pointerType === 'mouse' && e.buttons === 0) {
      endRepoModalResize(e);
      return;
    }
    e.preventDefault();
    const { vw, vh } = repoModalViewport();
    const lim = repoModalLimits(vw, vh);
    const half = REPO_MODAL_VIEWPORT_MARGIN / 2;
    const w = clampRepoModalValue(drag.startW + (e.clientX - drag.startX), lim.minW, lim.maxW);
    const h = clampRepoModalValue(drag.startH + (e.clientY - drag.startY), lim.minH, lim.maxH);
    const maxLeft = Math.max(half, vw - half - w);
    const maxTop = Math.max(half, vh - half - h);
    const left = clampRepoModalValue(drag.startLeft, half, maxLeft);
    const top = clampRepoModalValue(drag.startTop, half, maxTop);
    modal.style.width = `${w}px`;
    modal.style.height = `${h}px`;
    modal.style.left = `${left}px`;
    modal.style.top = `${top}px`;
  }

  function endRepoModalResize(e) {
    const drag = repoModalDrag;
    if (!drag) return;
    if (e && e.pointerId !== undefined && e.pointerId !== drag.pointerId) return;
    repoModalDrag = null;
    const modal = els.repoModalDialog;
    if (els.repoModalResize) {
      try { els.repoModalResize.releasePointerCapture(drag.pointerId); } catch { /* 忽略 */ }
    }
    if (modal) {
      modal.classList.remove('is-resizing');
      const rect = modal.getBoundingClientRect();
      if (repoModalGeo) {
        repoModalGeo.w = Math.round(rect.width);
        repoModalGeo.h = Math.round(rect.height);
        repoModalGeo.maximized = false;
        saveRepoModalGeometry();
      }
    }
    document.body.classList.remove('modal-resizing');
  }

  function onRepoModalResizeKeydown(e) {
    const modal = els.repoModalDialog;
    if (!modal || !els.repoModal || els.repoModal.hidden) return;
    if (e.key === 'Home') {
      e.preventDefault();
      resetRepoModalToDefaultSize();
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      toggleRepoModalMaximize();
      return;
    }
    const dirs = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const d = dirs[e.key];
    if (!d) return;
    e.preventDefault();
    const step = e.shiftKey ? 48 : 16;
    const rect = modal.getBoundingClientRect();
    const { vw, vh } = repoModalViewport();
    const lim = repoModalLimits(vw, vh);
    const w = clampRepoModalValue(rect.width + d[0] * step, lim.minW, lim.maxW);
    const h = clampRepoModalValue(rect.height + d[1] * step, lim.minH, lim.maxH);
    const half = REPO_MODAL_VIEWPORT_MARGIN / 2;
    if (modal.classList.contains('is-maximized')) {
      modal.classList.remove('is-maximized');
      syncRepoModalMaxUI(false);
    }
    if (modal.classList.contains('is-user-positioned')) {
      const maxLeft = Math.max(half, vw - half - w);
      const maxTop = Math.max(half, vh - half - h);
      modal.style.left = `${clampRepoModalValue(rect.left, half, maxLeft)}px`;
      modal.style.top = `${clampRepoModalValue(rect.top, half, maxTop)}px`;
    }
    modal.style.width = `${w}px`;
    modal.style.height = `${h}px`;
    if (!repoModalGeo) repoModalGeo = { w: 0, h: 0, maximized: false };
    repoModalGeo.w = Math.round(w);
    repoModalGeo.h = Math.round(h);
    repoModalGeo.maximized = false;
    saveRepoModalGeometry();
  }

  async function openRepoModal(repoId, opts = {}) {
    if (!els.repoModal || !repoId) return;
    const seq = ctx.bumpHfRepoSeq();
    const openerFocus = document.activeElement;
    // 弹窗互斥：关闭可能遮挡的设置抽屉、其他弹窗与下拉菜单
    if (typeof closeSettings === 'function') closeSettings();
    if (els.diagModal && !els.diagModal.hidden) closeDiagnosisModal();
    if (typeof closeAgentMenu === 'function') closeAgentMenu();
    if (typeof closeModelMenu === 'function') closeModelMenu();
    repoModalState = { repoId, repo: null, groups: [], base: '', selectedMainKey: '', selectedExtras: new Set(), files: [], totalBytes: 0, lastFocus: openerFocus };
    els.repoModalTitle.textContent = `选择版本 · ${repoId}`;
    els.repoModalBody.innerHTML = '<div class="repo-loading"><span class="typing"><i></i><i></i><i></i></span>正在读取仓库文件树与量化分片信息…</div>';
    const oldErr = els.repoModalBody.parentElement.querySelector('.repo-inline-error');
    if (oldErr) oldErr.remove();
    els.chkDownloadPreflight.checked = opts.preflight != null ? !!opts.preflight : ctx.storageGet('llamaLauncher.hfPreflight', '1') !== '0';
    els.repoModal.hidden = false;
    applyRepoModalGeometry();
    document.body.classList.add('has-modal-open');
    els.btnRepoCancel.focus();

    try {
      const r = await api.hf.detail(repoId);
      if (seq !== ctx.getHfRepoSeq() || els.repoModal.hidden) return; // 弹窗已关或已切别的仓库
      if (!r || r.ok === false) {
        els.repoModalBody.innerHTML = '';
        const box = document.createElement('div');
        box.className = 'hf-empty-state is-error';
        const msg = (r && r.error) || '无法获取仓库文件列表';
        box.innerHTML = `<div class="hf-empty-title">读取仓库详情失败</div><p class="hf-empty-desc"></p>`;
        box.querySelector('p').textContent = msg;
        const btns = document.createElement('div');
        btns.className = 'hf-empty-actions';
        const rb = document.createElement('button');
        rb.type = 'button';
        rb.className = 'btn is-primary';
        rb.textContent = '重新加载';
        rb.addEventListener('click', () => openRepoModal(repoId, opts));
        btns.append(rb);
        box.append(btns);
        els.repoModalBody.append(box);
        els.btnRepoDownload.disabled = true;
        els.btnRepoDownload.textContent = '暂不可下载';
        return;
      }

      repoModalState.repo = r.repo || { id: repoId };
      repoModalState.groups = Array.isArray(r.groups) ? r.groups : [];
      repoModalState.base = r.base || '';
      for (const g of repoModalState.groups) {
        ctx.getHfGroupRegistry().set(`${repoId}::${g.key}`, { repoId, group: g });
      }

      // 预选量化：优先 opts.preselectQuant 精确匹配，其次 isRecommended，再其次第一个 main
      const mains = repoModalState.groups.filter((g) => g.role === 'main');
      let defaultMain = mains.find((g) => g.isRecommended) || mains[0] || null;
      if (opts.preselectQuant) {
        const want = String(opts.preselectQuant).toUpperCase();
        const exact = mains.find((g) => String(g.quant || '').toUpperCase() === want || String(g.label || '').toUpperCase() === want);
        if (exact) defaultMain = exact;
        else {
          const part = mains.find((g) => String(g.label || '').toUpperCase().includes(want));
          if (part) defaultMain = part;
        }
      }
      repoModalState.selectedMainKey = defaultMain ? defaultMain.key : '';

      renderRepoModalBody();
      updateRepoModalFooter();
    } catch (err) {
      if (seq !== ctx.getHfRepoSeq()) return;
      els.repoModalBody.innerHTML = '';
      const p = document.createElement('p');
      p.className = 'repo-err-text';
      p.textContent = `加载失败：${(err && err.message) || err}`;
      els.repoModalBody.append(p);
    }
  }

  function renderRepoModalBody() {
    const body = els.repoModalBody;
    body.textContent = '';
    const st = repoModalState;
    const repo = st.repo || { id: st.repoId };

    const infoBox = document.createElement('div');
    infoBox.className = 'repo-info-head';
    const meta = document.createElement('div');
    meta.className = 'repo-meta-line';
    meta.textContent = `↓ ${fmtNum(repo.downloads)} · ♥ ${fmtNum(repo.likes)} · 最近更新 ${fmtDateShort(repo.lastModified)}${repo.archHint ? ` · 架构 ${repo.archHint}` : ''}`;
    const links = document.createElement('div');
    links.className = 'repo-links';
    const webLink = document.createElement('button');
    webLink.type = 'button';
    webLink.className = 'link-btn';
    webLink.dataset.hfAct = 'open-repo-web';
    webLink.dataset.repo = st.repoId;
    webLink.textContent = '在网页查看仓库说明 ↗';
    links.append(webLink);
    infoBox.append(meta, links);
    body.append(infoBox);

    if (repo.isStrataRepo) {
      const warn = document.createElement('div');
      warn.className = 'repo-warn-banner is-danger';
      warn.innerHTML = '<b>注意：这个仓库包含 Strata 引擎专用的 PLE 分包</b><p>带 <code>PLE</code> 或 <code>strata-ple</code> 架构的文件是给第三方 Strata 引擎用的查表分包，<u>llama.cpp 无法直接加载</u>（你本机的 Qwen4-35B-A3B-PLE 报错就是这个原因）。请只选择下方普通标准 GGUF 主模型版本。</p>';
      body.append(warn);
    }

    const mains = st.groups.filter((g) => g.role === 'main');
    const sec1 = document.createElement('section');
    sec1.className = 'repo-sec';
    const h1 = document.createElement('h4');
    h1.className = 'repo-sec-title';
    h1.textContent = `主模型量化版本（单选，共 ${mains.length} 个可选规格）`;
    sec1.append(h1);

    if (!mains.length) {
      const none = document.createElement('p');
      none.className = 'repo-empty-note';
      none.textContent = st.groups.some((g) => g.role === 'ple')
        ? '这个仓库只发现了 PLE / 特殊引擎分包，没有标准 llama.cpp 主模型。请换一个标准 GGUF 仓库。'
        : '这个仓库根目录及子目录中暂未找到 GGUF 文件，可能被移动到了其他分支。';
      sec1.append(none);
    } else {
      const list = document.createElement('div');
      list.className = 'quant-list';
      for (const g of mains) list.append(buildQuantGroupCard(g, 'main'));
      sec1.append(list);
    }
    body.append(sec1);

    const extras = st.groups.filter((g) => g.role === 'mmproj' || g.role === 'draft');
    if (extras.length) {
      const sec2 = document.createElement('section');
      sec2.className = 'repo-sec';
      const h2 = document.createElement('h4');
      h2.className = 'repo-sec-title';
      h2.textContent = '可选配件（按需勾选，非必需）';
      sec2.append(h2);
      const list = document.createElement('div');
      list.className = 'quant-list is-extras';
      for (const g of extras) list.append(buildQuantGroupCard(g, g.role));
      sec2.append(list);
      body.append(sec2);
    }

    const pleGroups = st.groups.filter((g) => g.role === 'ple');
    if (pleGroups.length) {
      const sec3 = document.createElement('section');
      sec3.className = 'repo-sec';
      const h3 = document.createElement('h4');
      h3.className = 'repo-sec-title is-muted';
      h3.textContent = '第三方引擎专用分包（已禁用，不可下载）';
      sec3.append(h3);
      const list = document.createElement('div');
      list.className = 'quant-list is-extras';
      for (const g of pleGroups) list.append(buildQuantGroupCard(g, 'ple'));
      sec3.append(list);
      body.append(sec3);
    }

    const baseNote = document.createElement('div');
    baseNote.className = 'repo-base-note';
    baseNote.textContent = `下载来源：${st.base || '自动优选线路'} · 保存位置：${(ctx.getInfo() && ctx.getInfo().settings && ctx.getInfo().settings.modelsDir) || '模型目录'}（多文件分片平铺存放，模型中心自动合并为一张卡）`;
    body.append(baseNote);
  }

  function buildQuantGroupCard(g, role) {
    const isMain = role === 'main';
    const isDisabled = role === 'ple';
    const selected = isMain
      ? repoModalState.selectedMainKey === g.key
      : role !== 'ple' && repoModalState.selectedExtras.has(g.key);

    const card = document.createElement('div');
    card.className = 'quant-group-card' + (isMain ? ' is-main' : ' is-extra') + (selected ? ' is-selected' : '') + (isDisabled ? ' is-disabled' : '') + (g.allDownloaded ? ' is-downloaded' : '');
    card.dataset.gkey = g.key;
    card.dataset.role = role;

    const input = document.createElement('input');
    input.type = isMain ? 'radio' : 'checkbox';
    input.name = isMain ? 'repoMainGroup' : `repoExtra_${g.key}`;
    input.checked = selected && !isDisabled;
    input.disabled = isDisabled;
    input.tabIndex = -1;

    const bodyWrap = document.createElement('div');
    bodyWrap.className = 'qg-body';

    const topLine = document.createElement('div');
    topLine.className = 'qg-top';
    const label = document.createElement('span');
    label.className = 'qg-label mono';
    label.textContent = g.label || g.quant || (role === 'mmproj' ? '视觉投影 mmproj' : role === 'draft' ? '草稿加速模型' : '专用分包');
    topLine.append(label);

    if (g.isRecommended && isMain) {
      const rec = document.createElement('span');
      rec.className = 'qg-rec';
      rec.textContent = '推荐';
      topLine.append(rec);
    }
    if (role === 'mmproj') {
      const t = document.createElement('span');
      t.className = 'qg-role-tag';
      t.textContent = '看图配件';
      topLine.append(t);
    } else if (role === 'draft') {
      const t = document.createElement('span');
      t.className = 'qg-role-tag';
      t.textContent = '加速配件';
      topLine.append(t);
    }
    if (isDisabled) {
      const t = document.createElement('span');
      t.className = 'qg-role-tag is-danger';
      t.textContent = '非 llama.cpp 格式';
      topLine.append(t);
    }

    const subLine = document.createElement('div');
    subLine.className = 'qg-sub';
    subLine.textContent = `${fmtBytes(g.totalBytes)} · ${g.shardCount > 1 ? `${g.shardCount} 个分片` : '单文件'}${g.fit && g.fit.label ? ` · ${g.fit.label}` : ''}`;
    const fitLevel = g.fit ? g.fit.level : '';
    if (fitLevel) {
      const fitTag = document.createElement('span');
      fitTag.className = `qg-fit ${ctx.fitBadgeClass(fitLevel)}`;
      fitTag.textContent = g.fit.label || '';
      subLine.textContent = `${fmtBytes(g.totalBytes)} · ${g.shardCount > 1 ? `${g.shardCount} 个分片` : '单文件'} · `;
      subLine.append(fitTag);
    }

    bodyWrap.append(topLine, subLine);

    if (g.allDownloaded) {
      const done = document.createElement('div');
      done.className = 'qg-done';
      done.textContent = '✓ 模型目录中已有完整文件（可直接使用，无需重复下载）';
      bodyWrap.append(done);
    } else if (g.downloadedBytes > 0 || g.partBytes > 0) {
      const part = document.createElement('div');
      part.className = 'qg-part';
      part.textContent = `已有部分文件/断点缓存（${fmtBytes(g.downloadedBytes || g.partBytes)}），下载时将自动续传`;
      bodyWrap.append(part);
    }

    if (isDisabled) {
      const why = document.createElement('div');
      why.className = 'qg-warn';
      why.textContent = g.repoStrataWarning || '这是 Strata 引擎专用的 PLE 查表分包（内部架构 strata-ple），llama.cpp 不支持加载，已为你禁用下载。';
      bodyWrap.append(why);
    }

    card.append(input, bodyWrap);
    if (!isDisabled) {
      card.addEventListener('click', (e) => {
        e.preventDefault();
        if (isMain) {
          selectMainGroupInModal(g.key);
        } else {
          if (repoModalState.selectedExtras.has(g.key)) repoModalState.selectedExtras.delete(g.key);
          else repoModalState.selectedExtras.add(g.key);
          const on = repoModalState.selectedExtras.has(g.key);
          card.classList.toggle('is-selected', on);
          input.checked = on;
          updateRepoModalFooter();
        }
      });
    }
    return card;
  }

  function closeRepoModal() {
    if (!els.repoModal || els.repoModal.hidden) return;
    if (repoModalDrag) endRepoModalResize();
    clearTimeout(repoModalClampTimer);
    repoModalClampTimer = 0;
    clearTimeout(repoModalSaveTimer);
    repoModalSaveTimer = 0;
    if (els.repoModalDialog) els.repoModalDialog.classList.remove('is-resizing');
    document.body.classList.remove('modal-resizing');
    const restoreTo = repoModalState && repoModalState.lastFocus;
    repoModalState = null;
    repoModalGeo = null;
    ctx.bumpHfRepoSeq();
    els.repoModal.hidden = true;
    if (!els.diagModal || els.diagModal.hidden) document.body.classList.remove('has-modal-open');
    if (restoreTo && restoreTo.isConnected && typeof restoreTo.focus === 'function') {
      try { restoreTo.focus({ preventScroll: true }); } catch { /* 忽略 */ }
    }
  }

  function showRepoModalError(msg) {
    const parent = els.btnRepoDownload.closest('.modal-foot') || els.repoModalBody.parentElement;
    let errBox = parent.parentElement.querySelector('.repo-inline-error');
    if (!errBox) {
      errBox = document.createElement('div');
      errBox.className = 'repo-inline-error';
      parent.parentNode.insertBefore(errBox, parent);
    }
    errBox.textContent = msg;
  }

  async function confirmRepoModalDownload() {
    if (!repoModalState) return;
    updateRepoModalFooter();
    const files = repoModalState.files || [];
    if (!files.length) return;
    const repoId = repoModalState.repoId;
    const preflight = !!els.chkDownloadPreflight.checked;
    ctx.storageSet('llamaLauncher.hfPreflight', preflight ? '1' : '0');
    els.btnRepoDownload.disabled = true;
    const prevText = els.btnRepoDownload.textContent;
    els.btnRepoDownload.textContent = '正在创建下载任务…';
    try {
      const r = await startDownloadPayload(repoId, files, preflight, false);
      if (r.ok) {
        closeRepoModal();
        toast(`已开始下载 ${repoId}（共 ${files.length} 个文件），完成后会自动加入本地模型列表`);
      } else {
        showRepoModalError(`无法开始下载：${r.message}`);
        els.btnRepoDownload.disabled = false;
        els.btnRepoDownload.textContent = prevText;
      }
    } catch (err) {
      showRepoModalError(`无法开始下载：${(err && err.message) || err}`);
      els.btnRepoDownload.disabled = false;
      els.btnRepoDownload.textContent = prevText;
    }
  }

  // ------------------------------------------------------------------
  // 4. 下载任务与右下角下载悬浮面板（断点续传 / 失败重试 / 完成入库）
  // ------------------------------------------------------------------

  async function handleHfAction(act, btn) {
    const repoId = btn.dataset.repo || '';
    switch (act) {
      case 'detail':
        if (repoId) openRepoModal(repoId, { preselectQuant: btn.dataset.quant || undefined });
        break;
      case 'open-repo-web': {
        if (!repoId) break;
        const officialOk = ctx.getHfNetInfo() && (ctx.getHfNetInfo().routes || []).some((r) => r.key === 'official' && r.ok);
        const host = officialOk ? 'https://huggingface.co' : 'https://hf-mirror.com';
        const r = await api.openExternal(`${host}/${repoId}`);
        if (r && r.ok === false) toast(r.message || '浏览器打开失败', true);
        break;
      }
      case 'quick-dl': {
        const entry = ctx.getHfGroupRegistry().get(`${repoId}::${btn.dataset.gkey || ''}`);
        if (!entry || !entry.group || !entry.group.files || !entry.group.files.length) {
          toast('未找到该规格的文件清单，正在为你打开版本选择窗口', true);
          openRepoModal(repoId);
          break;
        }
        const prevText = btn.textContent;
        btn.disabled = true;
        btn.textContent = '正在预检并启动…';
        try {
          const files = entry.group.files.map((f) => ({ path: f.path, size: f.size }));
          const r = await startDownloadPayload(repoId, files, true, false);
          if (r.ok) {
            toast(`已开始下载 ${repoId} · ${entry.group.label || ''}（右下角可看进度，支持断点续传）`);
            btn.textContent = '已加入下载';
            setTimeout(() => {
              btn.disabled = false;
              btn.textContent = prevText;
            }, 2500);
          } else {
            btn.disabled = false;
            btn.textContent = prevText;
            toast(`无法下载：${r.message}`, true);
          }
        } catch (err) {
          btn.disabled = false;
          btn.textContent = prevText;
          toast(`无法下载：${(err && err.message) || err}`, true);
        }
        break;
      }
      case 'open-net-settings':
        ctx.openSettings(false);
        ctx.setSettingsSection('network');
        break;
      case 'open-online-tab':
        ctx.switchView('models');
        setModelCenterTab('online');
        break;
      default:
        break;
    }
  }

  async function startDownloadPayload(repoId, files, preflight = true, force = false) {
    const r = await api.hf.startDownload({ repoId, files, preflight: !!preflight, force: !!force });
    if (!r || r.ok === false || !r.task) {
      return { ok: false, message: (r && (r.error || r.message)) || '下载任务创建失败' };
    }
    const task = r.task;
    ctx.getDlRequests().set(task.taskId, { repoId, files, preflight: !!preflight, force: !!force });
    upsertDlTask(task, { silent: true });
    dlDockHidden = false;
    dlDockCollapsed = false;
    ctx.storageSet('llamaLauncher.dlDockHidden', '0');
    renderDlDock();
    return { ok: true, task };
  }

  function upsertDlTask(task, opts = {}) {
    if (!task || !task.taskId) return;
    const prev = ctx.getDlTasks().get(task.taskId);
    ctx.getDlTasks().set(task.taskId, task);
    if (!prev && opts.silent) {
      ctx.getDlPrevStatus().set(task.taskId, task.status);
      renderDlDock();
      return;
    }

    const wasRunning = prev && prev.status === 'running';

    if (task.status === 'done' && (!prev || wasRunning || ctx.getDlPrevStatus().get(task.taskId) !== 'done')) {
      if (ctx.getDlPrevStatus().get(task.taskId) !== 'done') {
        toast(`模型下载完成：${task.repoId}，已保存到模型目录`);
      }
      ctx.getDlPrevStatus().set(task.taskId, 'done');
      rescanModelFiles().then(() => {
        ctx.runAutoHealthCheck({ silent: true });
        if (ctx.getService().status === 'running') ctx.refreshModels(true);
      });
    } else if (task.status === 'running') {
      ctx.getDlPrevStatus().set(task.taskId, 'running');
    } else if (task.status === 'error') {
      if (prev && prev.status === 'running') {
        toast(`下载中断：${task.repoId}（进度已保留在 .part 缓存，可点「继续下载」续传）`, true);
      }
      ctx.getDlPrevStatus().set(task.taskId, 'error');
    } else if (task.status === 'cancelled') {
      ctx.getDlPrevStatus().set(task.taskId, 'cancelled');
    }
    renderDlDock();
  }

  function renderDlDock() {
    if (!els.dlDock) return;
    const tasks = Array.from(ctx.getDlTasks().values()).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    const runningTasks = tasks.filter((t) => t.status === 'running');
    const hasTasks = tasks.length > 0;

    // 标题栏小胶囊：有任务且面板被隐藏，或有正在运行的任务时提供轻量入口
    if (els.btnDlMini) {
      els.btnDlMini.hidden = !hasTasks || (!dlDockHidden && !dlDockCollapsed);
      if (runningTasks.length) {
        const t = runningTasks[0];
        const pct = t.totalBytes ? Math.min(100, Math.round((t.loadedBytes / t.totalBytes) * 100)) : 0;
        els.btnDlMiniText.textContent = runningTasks.length > 1 ? `${runningTasks.length} 个下载中 · ${pct}%` : `下载中 ${pct}%`;
        els.btnDlMini.classList.add('is-active');
      } else {
        els.btnDlMiniText.textContent = '下载任务';
        els.btnDlMini.classList.remove('is-active');
      }
    }

    els.dlDock.hidden = !hasTasks || dlDockHidden;
    els.dlDock.classList.toggle('is-collapsed', dlDockCollapsed);
    if (!hasTasks) {
      els.dlDockBody.textContent = '';
      return;
    }

    const errCount = tasks.filter((t) => t.status === 'error').length;
    const doneCount = tasks.filter((t) => t.status === 'done').length;
    if (runningTasks.length) {
      const t = runningTasks[0];
      const pct = t.totalBytes ? Math.min(100, Math.round((t.loadedBytes / t.totalBytes) * 100)) : 0;
      els.dlDockSummary.textContent = `${runningTasks.length} 个下载中 · ${pct}%`;
      els.dlDockSummary.title = `${t.currentFile || ''} ${t.speedBps ? `· ${fmtBytes(t.speedBps)}/s` : ''}`;
    } else {
      els.dlDockSummary.textContent = errCount ? `${errCount} 个需处理 · ${doneCount} 已完成` : `${doneCount} 个已完成`;
      els.dlDockSummary.title = '';
    }

    els.dlDockBody.textContent = '';
    for (const t of tasks.slice(0, 8)) {
      els.dlDockBody.append(buildDlTaskItem(t));
    }
  }

  function buildDlTaskItem(t) {
    const item = document.createElement('div');
    item.className = `dl-item is-${t.status}`;
    item.dataset.taskId = t.taskId;

    const head = document.createElement('div');
    head.className = 'dl-item-head';
    const name = document.createElement('div');
    name.className = 'dl-item-name';
    name.textContent = t.repoId;
    name.title = t.repoId;
    const st = document.createElement('span');
    st.className = 'dl-item-status';
    st.textContent = t.status === 'running' ? '下载中' : t.status === 'done' ? '已完成' : t.status === 'cancelled' ? '已取消' : '出错';
    head.append(name, st);
    item.append(head);

    const bar = document.createElement('div');
    bar.className = 'dl-bar';
    const fill = document.createElement('div');
    fill.className = 'dl-bar-fill';
    const pct = t.status === 'done' ? 100 : t.totalBytes ? Math.min(100, (t.loadedBytes / t.totalBytes) * 100) : 0;
    fill.style.width = `${pct.toFixed(1)}%`;
    bar.append(fill);
    item.append(bar);

    const meta = document.createElement('div');
    meta.className = 'dl-item-meta';
    const msg = t.status === 'error' ? t.error || '下载失败' : t.message || '';
    meta.textContent =
      t.status === 'running'
        ? `${pctText(t)} · ${fmtBytes(t.loadedBytes)} / ${fmtBytes(t.totalBytes)}${t.speedBps ? ` · ${fmtBytes(t.speedBps)}/s` : ''}${t.fileCount > 1 ? ` · 第 ${t.fileIndex + 1}/${t.fileCount} 个文件` : ''}`
        : msg || (t.status === 'done' ? '已写入模型目录，可直接加载使用' : '');
    meta.title = msg;
    item.append(meta);
    if (t.status === 'error' && t.currentFile) {
      const cur = document.createElement('div');
      cur.className = 'dl-item-file';
      cur.textContent = `中断文件：${t.currentFile}`;
      item.append(cur);
    }

    const acts = document.createElement('div');
    acts.className = 'dl-item-actions';
    const mk = (act, text, primary = false, extra = null) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn btn-mini' + (primary ? ' is-primary' : '');
      b.dataset.dlAct = act;
      b.dataset.taskId = t.taskId;
      if (extra) {
        for (const k of Object.keys(extra)) b.dataset[k] = extra[k];
      }
      b.textContent = text;
      acts.append(b);
      return b;
    };

    if (t.status === 'running') {
      mk('cancel', '取消并保留进度');
    } else if (t.status === 'done') {
      mk('goto-model', '去模型中心使用', true, { repoId: t.repoId });
      mk('dismiss', '移除记录');
    } else {
      const req = ctx.getDlRequests().get(t.taskId);
      const label = t.status === 'cancelled' ? '继续下载（断点续传）' : '重试（断点续传）';
      mk('retry', req ? label : '去模型目录重选', !!req);
      if (t.status === 'error' && req && /预检|架构|architecture|strata|preflight/i.test(`${t.error} ${t.message || ''}`)) {
        mk('force', '忽略预检强制下载');
      }
      mk('dismiss', '移除记录');
    }
    item.append(acts);
    return item;
  }

  function pctText(t) {
    if (!t.totalBytes) return '连接中';
    return `${Math.min(100, Math.round((t.loadedBytes / t.totalBytes) * 100))}%`;
  }

  async function retryDownloadTask(taskId, force = false) {
    const req = ctx.getDlRequests().get(taskId);
    const prev = ctx.getDlTasks().get(taskId);
    if (!req) {
      // 重新拉取仓库详情让用户在弹窗里重选（面板重开前清掉已结束任务）
      if (prev) {
        ctx.getDlTasks().delete(taskId);
        ctx.getDlPrevStatus().delete(taskId);
      }
      renderDlDock();
      if (prev) openRepoModal(prev.repoId);
      return;
    }
    ctx.getDlTasks().delete(taskId);
    ctx.getDlPrevStatus().delete(taskId);
    renderDlDock();
    const r = await startDownloadPayload(req.repoId, req.files, force ? false : req.preflight, force);
    if (!r.ok) toast(`重试失败：${r.message}`, true);
  }

  async function handleDlAction(act, btn) {
    const taskId = btn.dataset.taskId || '';
    const t = ctx.getDlTasks().get(taskId);
    switch (act) {
      case 'cancel': {
        const r = await api.hf.cancelDownload(taskId);
        if (r && r.ok === false) toast(r.message || '取消失败（任务可能已结束）', true);
        else toast('已取消下载，已下载的部分保留为 .part 文件，下次点「继续下载」自动续传');
        break;
      }
      case 'retry':
        await retryDownloadTask(taskId, false);
        break;
      case 'force':
        await retryDownloadTask(taskId, true);
        break;
      case 'dismiss':
        ctx.getDlTasks().delete(taskId);
        ctx.getDlPrevStatus().delete(taskId);
        if (!ctx.getDlTasks().size) {
          dlDockHidden = false;
          ctx.storageSet('llamaLauncher.dlDockHidden', '0');
        }
        renderDlDock();
        break;
      case 'goto-model': {
        dlDockCollapsed = true;
        renderDlDock();
        ctx.switchView('models');
        setModelCenterTab('local');
        await rescanModelFiles();
        await ctx.runAutoHealthCheck({ silent: true });
        const repoId = (btn.dataset.repoId || (t && t.repoId) || '').split('/')[1] || '';
        const clean = repoId.replace(/-GGUF$/i, '');
        const target = (localGroups || []).find((g) => g.name.includes(repoId) || (clean && g.name.includes(clean)));
        if (target) {
          const card = els.modelsGrid.querySelector(`.model-card[data-id="${CSS.escape(target.baseId)}"]`);
          if (card) {
            card.classList.add('is-flash');
            card.scrollIntoView({ block: 'center', behavior: 'smooth' });
            setTimeout(() => card.classList.remove('is-flash'), 2000);
          }
        }
        break;
      }
      case 'show-dock':
        dlDockHidden = false;
        dlDockCollapsed = false;
        ctx.storageSet('llamaLauncher.dlDockHidden', '0');
        renderDlDock();
        break;
      default:
        break;
    }
  }

  async function initDownloadDock() {
    dlDockHidden = ctx.storageGet('llamaLauncher.dlDockHidden', '0') === '1';
    if (api.hf && typeof api.hf.onProgress === 'function') {
      api.hf.onProgress((snapshot) => upsertDlTask(snapshot));
    }
    try {
      const r = await api.hf.listDownloads();
      if (r && Array.isArray(r.tasks)) {
        for (const t of r.tasks) upsertDlTask(t, { silent: true });
      }
    } catch {
      /* 忽略 */
    }
    renderDlDock();
  }

  // ------------------------------------------------------------------
  // 5. 工具型智能体（模型医生 / 模型猎手）在对话内的确定性执行引擎
  //    特点：不依赖 llama 服务在线、不依赖 selectedModel，结果结构化落盘到 localStorage
  // ------------------------------------------------------------------


    function bindModelModalEvents() {
    // 仓库弹窗
    if (els.btnRepoCloseX) els.btnRepoCloseX.addEventListener('click', closeRepoModal);
    if (els.btnRepoCancel) els.btnRepoCancel.addEventListener('click', closeRepoModal);
    if (els.repoModalScrim) els.repoModalScrim.addEventListener('click', closeRepoModal);
    if (els.btnRepoDownload) els.btnRepoDownload.addEventListener('click', confirmRepoModalDownload);
    if (els.btnRepoMax) els.btnRepoMax.addEventListener('click', toggleRepoModalMaximize);
    if (els.repoModalHead) {
      els.repoModalHead.addEventListener('dblclick', (e) => {
        if (e.target && e.target.closest && e.target.closest('button, a, input, label')) return;
        e.preventDefault();
        toggleRepoModalMaximize();
      });
    }
    if (els.repoModalResize) {
      els.repoModalResize.addEventListener('pointerdown', beginRepoModalResize);
      els.repoModalResize.addEventListener('pointermove', moveRepoModalResize);
      els.repoModalResize.addEventListener('pointerup', endRepoModalResize);
      els.repoModalResize.addEventListener('pointercancel', endRepoModalResize);
      els.repoModalResize.addEventListener('keydown', onRepoModalResizeKeydown);
    }
    // 手柄转为 fixed 定位或指针离开手柄后仍可能收到 pointermove/up；window 监听作为捕获丢失时的兜底
    window.addEventListener('pointermove', moveRepoModalResize, { passive: false });
    window.addEventListener('pointerup', endRepoModalResize);
    window.addEventListener('pointercancel', endRepoModalResize);
    window.addEventListener('blur', () => { if (repoModalDrag) endRepoModalResize(); });
    window.addEventListener('resize', () => {
      if (!els.repoModal || els.repoModal.hidden || repoModalDrag) return;
      clearTimeout(repoModalClampTimer);
      repoModalClampTimer = setTimeout(() => {
        repoModalClampTimer = 0;
        clampRepoModalToViewport({ save: true });
      }, 80);
    });


    // 下载悬浮面板 & 标题栏小胶囊
    if (els.btnDlMini) {
      els.btnDlMini.addEventListener('click', () => {
        dlDockHidden = false;
        dlDockCollapsed = false;
        ctx.storageSet('llamaLauncher.dlDockHidden', '0');
        renderDlDock();
      });
    }
    if (els.btnDlDockToggle) {
      els.btnDlDockToggle.addEventListener('click', () => {
        dlDockCollapsed = !dlDockCollapsed;
        renderDlDock();
      });
    }
    if (els.btnDlDockHide) {
      els.btnDlDockHide.addEventListener('click', () => {
        dlDockHidden = true;
        ctx.storageSet('llamaLauncher.dlDockHidden', '1');
        renderDlDock();
      });
    }


      document.addEventListener('click', async (e) => {
        const hfBtn = e.target.closest('[data-hf-act]');
        if (hfBtn && !hfBtn.disabled) {
          e.stopPropagation();
          await handleHfAction(hfBtn.dataset.hfAct, hfBtn);
          return;
        }
        const dlBtn = e.target.closest('[data-dl-act]');
        if (dlBtn && !dlBtn.disabled) {
          e.stopPropagation();
          await handleDlAction(dlBtn.dataset.dlAct, dlBtn);
        }
      });
    }

    bindModelModalEvents();
    // v4.8.0 P4c：下载任务进度订阅与初始列表（原 app.init 调用迁移至此）
    initDownloadDock();

    return {
      openRepoModal,
      closeRepoModal,
      renderRepoModalBody,
      confirmRepoModalDownload,
      toggleRepoModalMaximize,
      handleHfAction,
      handleDlAction,
      startDownloadPayload,
      upsertDlTask,
      renderDlDock,
      initDownloadDock
    };
  });
})();
