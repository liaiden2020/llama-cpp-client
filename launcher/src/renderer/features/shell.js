(() => {
  'use strict';
  /**
   * v4.8.0 P5 渲染层切片：shell.js（无打包器 / 经典脚本 / 零依赖）。
   * 壳层域：视图切换（switchView）、对话/模型/智能体便签（peek）、全局搜索面板（Ctrl K）、快捷键辅助与叠层焦点陷阱/焦点归还、窗口控制；窗控绑定在 init 内。
   * 状态读写经 ctx.state（chat.js 的 live accessor）；共享函数/常量在 init 时从 ctx 解构。
   */
  const LT = window.LT;
  if (!LT) throw new Error('kernel.js 必须在 shell.js 之前加载');
  LT.registerFeature('shell', (ctx) => {
    const S = ctx.state;
    const { core, AgentCore, LT, STORAGE_AGENT_CAT, els, activeConv } = ctx;
    const { isImeComposing, storageSet, closeInputCtxMenu, allAgents, agentById, chatAgent, renderConversations, selectConversation, renderAgentChrome, closeAgentMenu, isToolAgent, renderAgentLists, renderAgentsView, startWithAgent, modelFileInfo, closeModelMenu, refreshModels, renderModelsView, escapeHtmlLite, rescanModelFiles, computeContextState, updateComposer, updateScrollButton, ensureHardwareLoaded, runAutoHealthCheck, setModelCenterTab, syncHfSettingsForm, setSettingsSection, renderSettingsNotes, openSkillPreview, openAgentModal, closeDraftOptPopover } = ctx;

    // v4.8.0 P5e：窗口控制（原 chat.js bindEvents 顶部迁入）
    els.winMin.addEventListener('click', () => ctx.api.win.minimize());
    els.winMax.addEventListener('click', () => ctx.api.win.maximize());
    els.winClose.addEventListener('click', async () => {
      try {
        const r = await ctx.api.win.close();
        if (r && r.blocked) ctx.toast(r.message || '正在更新引擎，请稍候再关闭', true);
      } catch {
        /* 窗口已关闭 */
      }
    });

  // ------------------------------------------------------------------
  // 视图切换
  // ------------------------------------------------------------------

  const VIEWS = ['chat', 'models', 'agents', 'settings'];

  function switchView(view) {
    if (!VIEWS.includes(view)) view = 'chat';
    const changed = view !== S.currentView;
    if (view !== 'settings' && document.body.dataset.drawer === 'open') {
      document.body.dataset.drawer = 'closed';
      if (els.settingsDrawer) {
        els.settingsDrawer.classList.remove('is-open');
        els.settingsDrawer.setAttribute('aria-hidden', 'true');
      }
    }
    S.currentView = view;
    document.body.dataset.view = view;

    const tabs = [
      [els.navChat, 'chat'],
      [els.navModels, 'models'],
      [els.navAgents, 'agents'],
      [els.btnSettings, 'settings']
    ];
    for (const [tab, name] of tabs) {
      if (!tab) continue;
      const on = name === view;
      tab.classList.toggle('is-on', on);
      tab.classList.toggle('is-active', on);
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
      if (on) tab.setAttribute('aria-current', 'page');
      else tab.removeAttribute('aria-current');
    }
    els.viewChat.hidden = view !== 'chat';
    els.viewModels.hidden = view !== 'models';
    els.viewAgents.hidden = view !== 'agents';
    if (els.viewSettings) els.viewSettings.hidden = view !== 'settings';
    const pages = [
      [els.viewChat, 'chat'],
      [els.viewModels, 'models'],
      [els.viewAgents, 'agents'],
      [els.viewSettings, 'settings']
    ];
    for (const [pageEl, name] of pages) {
      if (pageEl) pageEl.classList.toggle('is-on', name === view);
    }
    // 白瓷书桌：左侧资料架在所有页面都保留会话列表，不再切换成模型 / 类目侧栏
    els.sideChat.hidden = false;
    els.sbSearch.hidden = false;

    if (view !== 'chat') {
      closeModelMenu();
      closeAgentMenu();
    } else {
      requestAnimationFrame(updateScrollButton);
    }

    if (view === 'models') {
      renderModelsView();
      ensureHardwareLoaded();
      // 每次进入模型中心都重新扫盘，保证 localGroups 与磁盘最新文件同步（首次进入也不能跳过）
      rescanModelFiles();
      if (!S.autoHealthRan) runAutoHealthCheck({ silent: true });
      if (changed && S.service.status === 'running') refreshModels(true);
    } else if (view === 'agents') {
      renderAgentLists();
      renderAgentsView();
    } else if (view === 'settings') {
      setSettingsSection(LT.store.get('settings.section', 'service') || 'service');
      syncHfSettingsForm();
      renderSettingsNotes();
    } else if (view === 'chat') {
      renderAgentChrome();
      updateComposer();
      renderChatPeek();
    }
  }

  // ------------------------------------------------------------------
  // 白瓷书桌：对话便签 / 智能体详情 / 模型侧栏 / 全局搜索
  // ------------------------------------------------------------------

  function shortModelLabel(id) {
    const raw = String(id || '').replace(/\.[^.]+$/, '');
    return raw.length > 26 ? raw.slice(0, 24) + '…' : raw;
  }

  function fmtTokensCompact(n) {
    const v = Number(n) || 0;
    if (v >= 1000000) return (v / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
    if (v >= 1000) return (v / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
    return String(Math.round(v));
  }

  function renderChatPeek() {
    if (!els.peekEmpty || !els.peekLive) return;
    const conv = activeConv();
    const hasMsgs = !!(conv && conv.messages && conv.messages.length);
    els.peekEmpty.hidden = hasMsgs;
    els.peekLive.hidden = !hasMsgs;
    if (els.chatHeadTitle) els.chatHeadTitle.textContent = conv && conv.title ? conv.title : '新对话';
    if (els.chatHeadKicker) els.chatHeadKicker.textContent = hasMsgs ? '当前对话' : '新对话';
    if (!hasMsgs) return;

    const agent = chatAgent();
    els.peekAgentName.textContent = agent.name || '通用助手';
    els.peekModelName.textContent = S.selectedModel ? shortModelLabel(S.selectedModel) : '未选择';
    els.peekModelName.title = S.selectedModel || '';
    els.peekThink.textContent = (els.modelPickerSub && els.modelPickerSub.textContent) || '跟随';

    const st = computeContextState();
    const u = st.usage;
    if (u.hasLimit) {
      els.peekCtx.textContent = core.formatContextLimit(u.limit);
      els.peekCtxText.textContent = `${u.pct}% · ${fmtTokensCompact(u.used)} / ${fmtTokensCompact(u.limit)}`;
      els.peekCtxFill.style.width = `${Math.max(0, Math.min(100, u.barPct))}%`;
    } else {
      els.peekCtx.textContent = '—';
      els.peekCtxText.textContent = '—';
      els.peekCtxFill.style.width = '0%';
    }

    const hw = S.hardwareInfo;
    if (hw && Number(hw.vramTotalMiB) > 0) {
      const total = Number(hw.vramTotalMiB);
      const free = Math.max(0, Number(hw.vramFreeMiB) || 0);
      const used = Math.max(0, total - free);
      els.peekVramText.textContent = `${(used / 1024).toFixed(1)} / ${(total / 1024).toFixed(1)} GB`;
      els.peekVramFill.style.width = `${Math.max(2, Math.min(100, (used / total) * 100))}%`;
    } else {
      els.peekVramText.textContent = '未读取';
      els.peekVramFill.style.width = '0%';
    }

    let speedText = '—';
    let noteText = '暂无消息，先开个话头吧。';
    if (S.stream && S.stream.meter) {
      try {
        const snap = S.stream.meter.snapshot();
        const tps = Number(snap.contentTps) || Number(snap.reasoningTps) || 0;
        if (tps > 0) speedText = `${tps.toFixed(1)} tok/s`;
      } catch {
        /* 忽略 */
      }
    }
    for (let i = conv.messages.length - 1; i >= 0; i--) {
      const m = conv.messages[i];
      if (!m || m.role !== 'assistant') continue;
      if (speedText === '—') {
        const tps = Number(m.contentTps) || Number(m.reasoningTps) || 0;
        if (tps > 0) speedText = `${tps.toFixed(1)} tok/s`;
      }
      const raw = String(m.content || '').replace(/```[\s\S]*?```/g, ' ').replace(/[#*`>|_]/g, '').replace(/\s+/g, ' ').trim();
      if (raw) {
        noteText = raw.length > 110 ? raw.slice(0, 108) + '…' : raw;
        break;
      }
    }
    els.peekSpeed.textContent = speedText;
    els.peekNote.textContent = noteText;
  }

  function renderModelPeek() {
    if (!els.modelPeekName) return;
    const loaded = (S.models || []).filter((m) => m && m.status === 'loaded');
    const cur = (S.models || []).find((m) => m && m.id === S.selectedModel) || loaded[0] || null;
    if (cur) {
      els.modelPeekName.textContent = shortModelLabel(cur.id);
      els.modelPeekName.title = cur.id;
      const mm = modelFileInfo(cur.id);
      els.modelPeekSub.textContent = mm && Number(mm.nativeCtx) > 0 ? `原生上下文 ${Number(mm.nativeCtx).toLocaleString('zh-CN')}` : cur.port ? `服务端口 ${cur.port}` : '本地 GGUF';
    } else {
      els.modelPeekName.textContent = '尚未加载';
      els.modelPeekName.title = '';
      els.modelPeekSub.textContent = '从左侧书架挑一本开始';
    }
    const hw = S.hardwareInfo;
    if (hw && Number(hw.vramTotalMiB) > 0) {
      const total = Number(hw.vramTotalMiB);
      const free = Math.max(0, Number(hw.vramFreeMiB) || 0);
      const used = Math.max(0, total - free);
      els.modelPeekVram.textContent = `空闲 ${(free / 1024).toFixed(1)} / ${(total / 1024).toFixed(1)} GB`;
      els.modelPeekVramFill.style.width = `${Math.max(2, Math.min(100, (used / total) * 100))}%`;
    } else {
      els.modelPeekVram.textContent = '未读取';
      els.modelPeekVramFill.style.width = '0%';
    }
    const st = computeContextState();
    const u = st.usage;
    els.modelPeekCtx.textContent = u.hasLimit ? core.formatContextLimit(u.limit) : '未设置';
    els.modelPeekLoaded.textContent = loaded.length ? `${loaded.length} 个已加载` : (S.service.status === 'running' ? '暂无' : '服务未启动');
  }

  function renderAgentPeek(agent) {
    if (!els.agentPeek) return;
    if (!agent) {
      els.agentPeek.innerHTML = '<div class="b-peekcard"><h4>智能体设定</h4><p>选中一张卡片，这里会显示它的简介、采样参数和示例问法。</p></div>';
      return;
    }
    const cats = AgentCore.AGENT_CATEGORIES || [];
    const cat = cats.find((c) => c.key === agent.category);
    const catLabel = cat ? cat.label : '智能体';
    const kind = agent.builtin ? '内置智能体' : agent.skill ? '已安装技能' : '自定义智能体';
    const esc = (s) => escapeHtmlLite(String(s == null ? '' : s));
    const temp = agent.temperature == null ? '跟随全局' : Number(agent.temperature).toFixed(2);
    const topP = agent.topP == null ? '跟随全局' : Number(agent.topP).toFixed(2);
    const maxTok = agent.maxTokens ? Number(agent.maxTokens).toLocaleString('zh-CN') : '跟随全局';
    const thinkMap = { auto: '跟随默认', off: '不思考', low: '低', medium: '中', high: '高' };
    const think = thinkMap[agent.thinking] || '跟随默认';
    const suggestions = Array.isArray(agent.suggestions) ? agent.suggestions.slice(0, 2) : [];
    const tags = [];
    if (isToolAgent(agent)) tags.push('<span class="b-tag jade">内置工具</span>');
    tags.push(`<span class="b-tag">${esc(catLabel)}</span>`);
    tags.push(`<span class="b-tag">${agent.builtin ? '内置' : '自定义'}</span>`);
    els.agentPeek.innerHTML =
      '<div class="b-peekcard">' +
      `<div class="big"><span class="b-aicon">${AgentCore.iconSvg(agent.icon, 20)}</span><div><h3>${esc(agent.name)}</h3><span>${esc(catLabel)} · ${kind}</span></div></div>` +
      `<p>${esc(agent.desc || '还没有写简介。')}</p>` +
      `<div class="sect"><h5>标签</h5><div class="b-tagrow">${tags.join('')}</div></div>` +
      `<div class="sect"><h5>采样参数</h5><div class="b-sampargs">` +
      `<div class="b-sarg"><span>温度</span><b>${esc(temp)}</b></div>` +
      `<div class="b-sarg"><span>Top P</span><b>${esc(topP)}</b></div>` +
      `<div class="b-sarg"><span>输出上限</span><b>${esc(maxTok)}</b></div>` +
      `<div class="b-sarg"><span>思考强度</span><b>${esc(think)}</b></div>` +
      `</div></div>` +
      (suggestions.length
        ? `<div class="sect"><h5>示例问法</h5>${suggestions.map((s) => `<div class="b-quote">${esc(s)}</div>`).join('')}</div>`
        : '') +
      `<div class="b-peek-acts">` +
      `<button class="b-btn primary" type="button" data-peek-act="start"><svg class="ic sm" aria-hidden="true"><use href="#i-chat"></use></svg>${isToolAgent(agent) ? '使用此工具' : '开始对话'}</button>` +
      `<button class="b-btn sm" type="button" data-peek-act="edit">${agent.builtin ? '调优' : '编辑'}</button>` +
      `<button class="b-btn sm" type="button" data-peek-act="copy">复制一份</button>` +
      `</div></div>`;
    els.agentPeek.dataset.agentId = agent.id;
  }

  function bindAgentPeekEvents() {
    if (!els.agentPeek || els.agentPeek.dataset.bound === '1') return;
    els.agentPeek.dataset.bound = '1';
    els.agentPeek.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-peek-act]');
      if (!btn) return;
      const id = els.agentPeek.dataset.agentId;
      if (!id) return;
      const act = btn.dataset.peekAct;
      const agent = agentById(id);
      if (act === 'start') startWithAgent(id);
      else if (act === 'edit') openAgentModal({ mode: 'edit', agent });
      else if (act === 'copy') openAgentModal({ mode: 'copy', source: agent });
    });
  }

  function isOverlayBlockingShortcuts() {
    return !!document.querySelector(
      '.modal-root:not([hidden]), #runParamsDrawer:not([hidden]), #draftOptPopover:not([hidden]), #inputCtxMenu:not([hidden]), #searchPalette:not([hidden]), #modelMenu:not([hidden]), #agentMenu:not([hidden])'
    );
  }

  // 键盘可达性：模态弹窗 / 全局搜索面板打开时，Tab 只在浮层内循环（焦点陷阱）。
  const FOCUSABLE_SELECTOR = [
    'a[href]',
    'button:not([disabled])',
    'input:not([disabled]):not([type="hidden"])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  // 浮层重渲染时保留焦点：状态轮询 / 列表刷新会清空并重建浮层内部节点，
  // 若焦点正在被重建的节点上，浏览器会把焦点丢回 <body>。重建前记录焦点语义，重建后找回对应节点。
  function captureOverlayFocus(box) {
    if (!box || box.hidden) return null;
    const a = document.activeElement;
    if (!a || !box.contains(a)) return null;
    if (a === box) return { self: true };
    const d = a.dataset || {};
    return {
      self: false,
      sig: {
        id: a.id || '',
        agentMenuSearch: !!d.agentMenuSearch,
        toggleGroup: d.toggleGroup || '',
        agent: d.agent || '',
        openSkills: !!d.openSkills,
        manageAgents: !!d.manageAgents,
        model: d.model || '',
        act: d.act || '',
        manage: !!(a.classList && a.classList.contains('m-manage')),
      },
    };
  }

  function restoreOverlayFocus(box, snap, fallback) {
    if (!snap || !box || box.hidden) return false;
    if (snap.self) {
      if (document.activeElement === box) return true;
      try {
        box.focus({ preventScroll: true });
      } catch {
        /* 忽略 */
      }
      return document.activeElement === box;
    }
    const s = snap.sig;
    let target = null;
    if (s) {
      if (s.id) target = document.getElementById(s.id);
      if (!target && s.agentMenuSearch) target = box.querySelector('[data-agent-menu-search]');
      if (!target && s.toggleGroup) target = Array.from(box.querySelectorAll('[data-toggle-group]')).find((n) => n.dataset.toggleGroup === s.toggleGroup) || null;
      if (!target && s.agent) target = Array.from(box.querySelectorAll('.am-item[data-agent]')).find((n) => n.dataset.agent === s.agent) || null;
      if (!target && s.openSkills) target = box.querySelector('[data-open-skills]');
      if (!target && s.manageAgents) target = box.querySelector('[data-manage-agents]');
      if (!target && s.manage) target = box.querySelector('.m-manage');
      if (!target && s.model) target = Array.from(box.querySelectorAll('.m-item[data-model]')).find((n) => n.dataset.model === s.model) || null;
      if (!target && s.act) target = Array.from(box.querySelectorAll('[data-act]')).find((n) => n.dataset.act === s.act && !n.disabled) || null;
    }
    if (target && (target.disabled || target.hidden || target.closest('[hidden]'))) target = null;
    if (!target && typeof fallback === 'function') target = fallback();
    if (!target) return false;
    if (target !== box && (target.hidden || target.closest('[hidden]'))) return false;
    try {
      target.focus({ preventScroll: true });
    } catch {
      return false;
    }
    return document.activeElement === target;
  }

  /**
   * 当前最上层需要圈定焦点的浮层：
   *   1) 模态层：全局搜索面板 → 任意可见的 .modal-root 对话框主体
   *   2) 非模态浮层（按视觉/交互层级从内到外）：思考设置子菜单 → 模型与思考面板 → 技能菜单 → 输入框编辑菜单 → 草稿优化浮层
   */
  function activeFocusTrapContainer() {
    const palette = els.searchPalette;
    if (palette && !palette.hidden) return palette;
    const root = document.querySelector('.modal-root:not([hidden])');
    if (root) return root.querySelector('[role="dialog"]') || root.querySelector('.modal') || root;
    if (els.thinkingMenu && !els.thinkingMenu.hidden) return els.thinkingMenu;
    if (els.modelMenu && !els.modelMenu.hidden) return els.modelMenu;
    if (els.agentMenu && !els.agentMenu.hidden) return els.agentMenu;
    const ctxMenu = document.getElementById('inputCtxMenu');
    if (ctxMenu && !ctxMenu.hidden) return ctxMenu;
    if (els.draftOptPopover && !els.draftOptPopover.hidden) return els.draftOptPopover;
    return null;
  }

  function trapFocusInOverlay(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const box = activeFocusTrapContainer();
    if (!box) return;
    const items = Array.from(box.querySelectorAll(FOCUSABLE_SELECTOR)).filter((el) => {
      if (el.hidden || el.closest('[hidden]')) return false;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 1 && rect.height > 1;
    });
    if (!items.length) {
      e.preventDefault();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (!box.contains(active)) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
      return;
    }
    if (e.shiftKey && active === first) {
      e.preventDefault();
      last.focus();
      return;
    }
    if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  }

  let searchPaletteLastFocus = null;

  function openSearchPalette() {
    if (!els.searchPalette) return;
    if (document.querySelector('.modal-root:not([hidden]), #runParamsDrawer:not([hidden])')) return;
    closeModelMenu();
    closeAgentMenu();
    closeDraftOptPopover();
    closeInputCtxMenu();
    const prevFocus = document.activeElement;
    searchPaletteLastFocus = prevFocus && prevFocus !== document.body ? prevFocus : null;
    els.searchPalette.hidden = false;
    if (els.searchScrim) els.searchScrim.hidden = false;
    if (els.searchPaletteInput) {
      els.searchPaletteInput.value = '';
      setTimeout(() => els.searchPaletteInput.focus(), 0);
    }
    renderSearchPalette('');
  }

  function closeSearchPalette() {
    if (!els.searchPalette || els.searchPalette.hidden) return;
    els.searchPalette.hidden = true;
    if (els.searchScrim) els.searchScrim.hidden = true;
    const back = searchPaletteLastFocus;
    searchPaletteLastFocus = null;
    if (back && document.contains(back) && !back.closest('[hidden]') && typeof back.focus === 'function') {
      try {
        back.focus();
      } catch {
        /* 忽略 */
      }
    }
  }

  function renderSearchPalette(rawQuery) {
    if (!els.searchPaletteResults) return;
    const q = String(rawQuery || '').trim().toLowerCase();
    const items = [];
    const convs = S.conversations
      .filter((c) => !q || String(c.title || '').toLowerCase().includes(q) || (c.messages || []).some((m) => m && String(m.content || '').toLowerCase().includes(q)))
      .slice(0, 6);
    for (const c of convs) {
      items.push({ kind: 'conv', id: c.id, group: '会话', title: c.title || '新对话', sub: `${(c.messages || []).length} 条消息`, icon: 'i-chat' });
    }
    const agents = allAgents()
      .filter((a) => !q || `${a.name || ''} ${a.desc || ''}`.toLowerCase().includes(q))
      .slice(0, 6);
    for (const a of agents) {
      items.push({ kind: 'agent', id: a.id, group: '智能体', title: a.name, sub: a.desc || '智能体', icon: 'i-robot' });
    }
    const skills = (S.installedSkills || [])
      .filter((s) => !q || `${s.name || ''} ${s.desc || ''}`.toLowerCase().includes(q))
      .slice(0, 6);
    for (const s of skills) {
      items.push({ kind: 'skill', id: s.id, group: '技能', title: s.name, sub: s.desc || '已安装技能', icon: 'i-book-open' });
    }
    const modelList = (S.models || []).filter((m) => m && (!q || String(m.id || '').toLowerCase().includes(q))).slice(0, 6);
    for (const m of modelList) {
      items.push({ kind: 'model', id: m.id, group: '模型', title: shortModelLabel(m.id), sub: m.status === 'loaded' ? '已加载' : m.status === 'loading' ? '加载中' : '本地文件', icon: 'i-cube' });
    }
    S.searchPaletteItems = items;
    S.searchPaletteIndex = 0;
    els.searchPaletteResults.textContent = '';
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'b-sp-group';
      empty.textContent = q ? '没有找到匹配的会话、智能体、技能或模型' : '还没有可搜索的内容';
      els.searchPaletteResults.append(empty);
      return;
    }
    let lastGroup = '';
    const frag = document.createDocumentFragment();
    const kindAction = { conv: '打开对话', agent: '查看智能体', skill: '查看技能', model: '去模型页' };
    items.forEach((it, idx) => {
      if (it.group !== lastGroup) {
        const g = document.createElement('div');
        g.className = 'b-sp-group';
        g.textContent = it.group;
        frag.append(g);
        lastGroup = it.group;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'b-sp-item' + (idx === 0 ? ' is-active' : '');
      btn.dataset.kind = it.kind;
      btn.dataset.id = it.id;
      btn.innerHTML = `<span class="ico"><svg class="ic sm" aria-hidden="true"><use href="#${it.icon}"></use></svg></span><b></b><span class="sub"></span><em>${kindAction[it.kind] || '打开'}</em>`;
      btn.querySelector('b').textContent = it.title;
      btn.querySelector('.sub').textContent = it.sub;
      frag.append(btn);
    });
    els.searchPaletteResults.append(frag);
    els.searchPaletteResults.onmouseover = (e) => {
      const row = e.target && e.target.closest ? e.target.closest('.b-sp-item') : null;
      if (!row) return;
      const nodes = Array.from(els.searchPaletteResults.querySelectorAll('.b-sp-item'));
      const idx = nodes.indexOf(row);
      if (idx >= 0 && idx !== S.searchPaletteIndex) {
        S.searchPaletteIndex = idx;
        nodes.forEach((n, i) => n.classList.toggle('is-active', i === S.searchPaletteIndex));
      }
    };
  }

  function moveSearchPaletteSelection(delta) {
    const nodes = Array.from(els.searchPaletteResults.querySelectorAll('.b-sp-item'));
    if (!nodes.length) return;
    S.searchPaletteIndex = (S.searchPaletteIndex + delta + nodes.length) % nodes.length;
    nodes.forEach((n, i) => n.classList.toggle('is-active', i === S.searchPaletteIndex));
    nodes[S.searchPaletteIndex].scrollIntoView({ block: 'nearest' });
  }

  function onSearchPaletteKeydown(e) {
    if (isImeComposing(e)) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveSearchPaletteSelection(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveSearchPaletteSelection(-1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const item = S.searchPaletteItems[S.searchPaletteIndex];
      if (item) activateSearchResult(item.kind, item.id);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeSearchPalette();
    }
  }

  function activateSearchResult(kind, id) {
    closeSearchPalette();
    if (kind === 'conv') {
      S.convQuery = '';
      if (els.convSearch) els.convSearch.value = '';
      if (els.btnConvSearchClear) els.btnConvSearchClear.hidden = true;
      renderConversations();
      switchView('chat');
      selectConversation(id);
    } else if (kind === 'agent') {
      S.agentQuery = '';
      S.agentFilter = 'all';
      S.agentCategory = 'all';
      try {
        storageSet(STORAGE_AGENT_CAT, 'all');
      } catch {
        /* 忽略 */
      }
      if (els.agentSearch) els.agentSearch.value = '';
      if (els.agentFilter) {
        els.agentFilter.querySelectorAll('.filter-chip').forEach((c) => c.classList.toggle('is-on', c.dataset.filter === 'all'));
      }
      S.selectedCardAgentId = id;
      switchView('agents');
      renderAgentsView();
      requestAnimationFrame(() => {
        const card = els.agentsGrid && els.agentsGrid.querySelector(`.agent-card[data-id="${CSS.escape(id)}"]`);
        if (card) {
          card.scrollIntoView({ block: 'center', behavior: 'smooth' });
          card.classList.add('is-flash');
          setTimeout(() => card.classList.remove('is-flash'), 1400);
        }
      });
    } else if (kind === 'skill') {
      openSkillPreview(id);
    } else if (kind === 'model') {
      S.modelQuery = '';
      S.modelFilter = 'all';
      if (els.modelFilterInput) els.modelFilterInput.value = '';
      if (els.modelFilterBar) {
        els.modelFilterBar.querySelectorAll('[data-mfilter]').forEach((c) => c.classList.toggle('is-on', c.dataset.mfilter === 'all'));
      }
      switchView('models');
      setModelCenterTab('local');
      renderModelsView();
      requestAnimationFrame(() => {
        const card = els.modelsGrid.querySelector(`.model-card[data-id="${CSS.escape(id)}"]`);
        if (card) {
          card.scrollIntoView({ block: 'center', behavior: 'smooth' });
          card.classList.add('is-flash');
          setTimeout(() => card.classList.remove('is-flash'), 1400);
        }
      });
    }
  }
    return { switchView, shortModelLabel, fmtTokensCompact, renderChatPeek, renderModelPeek, renderAgentPeek, bindAgentPeekEvents, isOverlayBlockingShortcuts, captureOverlayFocus, restoreOverlayFocus, activeFocusTrapContainer, trapFocusInOverlay, openSearchPalette, closeSearchPalette, renderSearchPalette, moveSearchPaletteSelection, onSearchPaletteKeydown, activateSearchResult };
  });
})();
