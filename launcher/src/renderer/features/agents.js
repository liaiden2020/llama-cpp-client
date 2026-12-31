(() => {
  'use strict';
  /**
   * v4.8.0 P4c 智能体切片（自 app.js 迁出）：
   *   - 聊天技能库 / SKILL.md 导入与移除弹窗（列表筛选/指令预览/导入/移除两段确认）
   *   - 智能体新建/编辑/复制弹窗（内置调优/恢复出厂、离线与在线提示词优化预览）
   *   - 相关 DOM 绑定（在 init 中完成）
   */
  const LT = window.LT;
  if (!LT) throw new Error('kernel.js 必须在 features/agents.js 之前加载');
  LT.registerFeature('agents', function initAgents(ctx) {
    const els = ctx.els;
    const api = ctx.api;
    const toast = ctx.toast;
    const AgentCore = ctx.AgentCore;

    let skillModalOpen = false;
    let skillModalCat = 'all';
    let skillImporting = false;
    let skillPromptPreviewId = '';
    let pendingRemoveSkillId = '';

    const agentModalState = { mode: 'create', editingId: '', selectedIcon: 'spark', lastFocus: null };
    let agentOptSeq = 0;
    let agentOptPreviewText = '';
    let agentOptBaseText = '';
    let agentResetTimer = 0;

  function skillCategoryLabel(key) {
    const c = AgentCore.getSkillCategory(key);
    return c && c.label ? c.label : key;
  }

  function ensureSkillImportCategories() {
    if (!els.skillImportCategory || els.skillImportCategory.options.length) return;
    for (const cat of AgentCore.SKILL_CATEGORIES) {
      if (cat.key === 'all') continue;
      const opt = document.createElement('option');
      opt.value = cat.key;
      opt.textContent = cat.label;
      els.skillImportCategory.append(opt);
    }
    els.skillImportCategory.value = 'dev';
  }

  function renderSkillModal() {
    if (!els.skillModal) return;
    ensureSkillImportCategories();
    const total = ctx.getInstalledSkills().length;
    const imported = ctx.getInstalledSkills().filter((s) => s.imported).length;
    const bundled = total - imported;
    if (els.skillSummary) {
      els.skillSummary.textContent = `已安装 ${total} 个聊天技能：内置精选 ${bundled} 个（Anthropic / obra / Vercel / Matt Pocock 等公开仓库）+ 你导入的 ${imported} 个。选中下方任一技能后，在底部智能体入口即可直接使用。`;
    }
    if (els.skillCats) {
      els.skillCats.textContent = '';
      const cats = AgentCore.SKILL_CATEGORIES;
      if (!cats.some((c) => c.key === skillModalCat)) skillModalCat = 'all';
      for (const cat of cats) {
        const n = cat.key === 'all' ? total : ctx.getInstalledSkills().filter((s) => s.category === cat.key).length;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'skill-cat' + (skillModalCat === cat.key ? ' is-active' : '');
        btn.dataset.skillCat = cat.key;
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-selected', skillModalCat === cat.key ? 'true' : 'false');
        btn.title = cat.desc || cat.label;
        const ico = document.createElement('span');
        ico.className = 'skill-cat-ico';
        ico.innerHTML = AgentCore.iconSvg(cat.icon, 14);
        const label = document.createElement('span');
        label.textContent = cat.label;
        const count = document.createElement('span');
        count.className = 'skill-cat-count mono';
        count.textContent = String(n);
        btn.append(ico, label, count);
        els.skillCats.append(btn);
      }
    }
    if (!els.skillList) return;
    els.skillList.textContent = '';
    const frag = document.createDocumentFragment();
    const groups = AgentCore.SKILL_CATEGORIES.filter((c) => c.key !== 'all');
    for (const cat of groups) {
      if (skillModalCat !== 'all' && skillModalCat !== cat.key) continue;
      const list = ctx.getInstalledSkills().filter((s) => s.category === cat.key);
      if (!list.length) continue;
      const head = document.createElement('div');
      head.className = 'skill-group-head';
      head.innerHTML = '';
      const htitle = document.createElement('span');
      htitle.className = 'skill-group-title';
      htitle.textContent = cat.label;
      const hcount = document.createElement('span');
      hcount.className = 'skill-group-count mono';
      hcount.textContent = `${list.length} 项`;
      head.append(htitle, hcount);
      frag.append(head);
      for (const s of list) frag.append(buildSkillCard(s));
    }
    if (!frag.childNodes.length) {
      const empty = document.createElement('div');
      empty.className = 'skill-empty';
      empty.textContent = '这个分类下还没有技能，可以在下方导入一个 SKILL.md。';
      frag.append(empty);
    }
    els.skillList.append(frag);
    if (els.skillImportCategory && !els.skillImportCategory.dataset.touched) els.skillImportCategory.value = skillModalCat === 'all' ? 'dev' : skillModalCat;
  }

  function buildSkillCard(s) {
    const card = document.createElement('article');
    card.className = 'skill-card';
    card.dataset.skillId = s.id;
    const top = document.createElement('div');
    top.className = 'skill-card-top';
    const ico = document.createElement('span');
    ico.className = 'skill-card-ico';
    ico.innerHTML = AgentCore.iconSvg(s.icon, 18);
    const text = document.createElement('div');
    text.className = 'skill-card-text';
    const titleRow = document.createElement('div');
    titleRow.className = 'skill-card-title-row';
    const name = document.createElement('span');
    name.className = 'skill-card-name';
    name.textContent = s.name;
    const badge = document.createElement('span');
    badge.className = 'skill-card-badge' + (s.imported ? ' is-imported' : '');
    badge.textContent = s.imported ? '导入' : '内置';
    const cat = document.createElement('span');
    cat.className = 'skill-card-cat';
    cat.textContent = skillCategoryLabel(s.category);
    titleRow.append(name, badge, cat);
    const desc = document.createElement('p');
    desc.className = 'skill-card-desc';
    desc.textContent = s.desc || '';
    const meta = document.createElement('div');
    meta.className = 'skill-card-meta';
    const srcText = s.source && (s.source.repo || s.source.author)
      ? `${s.source.author || ''}${s.source.repo ? (s.source.author ? ' · ' : '') + s.source.repo : ''}${s.source.license ? ' · ' + s.source.license : ''}`
      : s.imported ? '用户导入的 SKILL.md' : '内置聊天技能';
    const src = document.createElement('span');
    src.className = 'skill-card-src';
    src.textContent = srcText;
    meta.append(src);
    text.append(titleRow, desc, meta);

    const actions = document.createElement('div');
    actions.className = 'skill-card-actions';
    const previewBtn = document.createElement('button');
    previewBtn.type = 'button';
    previewBtn.className = 'btn btn-mini';
    previewBtn.dataset.skillPreview = s.id;
    previewBtn.textContent = skillPromptPreviewId === s.id ? '收起说明' : '查看指令';
    actions.append(previewBtn);
    if (s.source && s.source.url) {
      const srcBtn = document.createElement('button');
      srcBtn.type = 'button';
      srcBtn.className = 'btn btn-mini';
      srcBtn.dataset.skillSource = s.source.url;
      srcBtn.textContent = '来源';
      srcBtn.title = s.source.url;
      actions.append(srcBtn);
    }
    if (s.imported) {
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'btn btn-mini is-danger';
      rm.dataset.skillRemove = s.id;
      rm.textContent = pendingRemoveSkillId === s.id ? '再点一次移除' : '移除';
      actions.append(rm);
    }
    top.append(ico, text, actions);
    card.append(top);
    if (skillPromptPreviewId === s.id) {
      const pre = document.createElement('div');
      pre.className = 'skill-prompt-preview';
      const h = document.createElement('div');
      h.className = 'skill-prompt-head';
      h.textContent = `实际注入聊天的指令（${Math.round(s.prompt.length / 100) / 10}k 字）`;
      const body = document.createElement('div');
      body.className = 'skill-prompt-body';
      body.textContent = s.prompt;
      const foot = document.createElement('div');
      foot.className = 'skill-prompt-foot';
      foot.textContent = s.source && s.source.url ? `原始来源：${s.source.url}` : '来源：手动粘贴的 SKILL.md';
      pre.append(h, body, foot);
      card.append(pre);
    }
    return card;
  }

  let skillModalLastFocus = null;

  function openSkillModal() {
    if (!els.skillModal) return;
    ctx.closeAgentMenu();
    ctx.closeModelMenu();
    if (els.skillModal.hidden) {
      const prevFocus = document.activeElement;
      skillModalLastFocus = prevFocus && prevFocus !== document.body ? prevFocus : null;
    }
    skillModalOpen = true;
    pendingRemoveSkillId = '';
    if (els.skillImportMsg) els.skillImportMsg.textContent = '';
    els.skillModal.hidden = false;
    renderSkillModal();
    const active = els.skillCats && els.skillCats.querySelector('.skill-cat.is-active');
    if (active) active.focus();
  }

  function closeSkillModal() {
    if (!els.skillModal || !skillModalOpen) return;
    skillModalOpen = false;
    els.skillModal.hidden = true;
    pendingRemoveSkillId = '';
    const back = skillModalLastFocus;
    skillModalLastFocus = null;
    if (back && document.contains(back) && !back.closest('[hidden]') && typeof back.focus === 'function') {
      try {
        back.focus();
      } catch {
        /* 忽略 */
      }
    }
  }

  function openSkillPreview(id) {
    if (!els.skillModal || !ctx.getInstalledSkills().some((s) => s.id === id)) return;
    skillModalCat = 'all';
    skillPromptPreviewId = id;
    openSkillModal();
    requestAnimationFrame(() => {
      const card = els.skillList && els.skillList.querySelector(`.skill-card[data-skill-id="${CSS.escape(id)}"]`);
      if (!card) return;
      card.scrollIntoView({ block: 'center', behavior: 'smooth' });
      card.classList.add('is-flash');
      setTimeout(() => card.classList.remove('is-flash'), 1400);
    });
  }

  async function refreshSkillsFromStore() {
    const prev = ctx.getActiveAgentId();
    await ctx.loadInstalledSkills();
    const ids = new Set(ctx.getInstalledSkills().map((s) => s.id));
    let convChanged = false;
    for (const c of ctx.getConversations()) {
      if (c && c.agentId && c.agentId.startsWith('sk_') && !ids.has(c.agentId)) {
        c.agentId = 'general';
        convChanged = true;
      }
    }
    if (convChanged) ctx.saveConversations();
    if (prev.startsWith('sk_') && !ids.has(prev)) {
      ctx.setActiveAgent('general');
    }
    ctx.renderAgentChrome();
    ctx.renderConversations();
    ctx.renderMessages();
    ctx.updateComposer();
  }

  async function importSkillFromModal() {
    if (skillImporting) return;
    const url = (els.skillImportUrl && els.skillImportUrl.value || '').trim();
    const text = (els.skillImportText && els.skillImportText.value || '').trim();
    const category = (els.skillImportCategory && els.skillImportCategory.value) || 'dev';
    if (!url && !text) {
      if (els.skillImportMsg) els.skillImportMsg.textContent = '请填写 SKILL.md 链接，或粘贴 SKILL.md 内容。';
      return;
    }
    if (!api.skills || typeof api.skills.importUrl !== 'function') {
      if (els.skillImportMsg) els.skillImportMsg.textContent = '当前版本不支持导入技能。';
      return;
    }
    skillImporting = true;
    if (els.btnSkillImport) {
      els.btnSkillImport.disabled = true;
      els.btnSkillImport.textContent = '导入中…';
    }
    if (els.skillImportMsg) {
      els.skillImportMsg.className = 'skill-import-msg';
      els.skillImportMsg.textContent = '正在读取并安装技能…';
    }
    try {
      let r;
      if (text) r = await api.skills.importText({ text, category, sourceUrl: url });
      else r = await api.skills.importUrl({ url, category });
      if (!r || !r.ok) {
        if (els.skillImportMsg) {
          els.skillImportMsg.className = 'skill-import-msg is-error';
          els.skillImportMsg.textContent = (r && r.error) || '导入失败';
        }
        return;
      }
      const installed = r.skill || {};
      if (els.skillImportMsg) {
        els.skillImportMsg.className = 'skill-import-msg is-ok';
        els.skillImportMsg.textContent = `已安装「${installed.name || '技能'}」到「${skillCategoryLabel(installed.category || category)}」`;
      }
      if (els.skillImportUrl) els.skillImportUrl.value = '';
      if (els.skillImportText) els.skillImportText.value = '';
      await refreshSkillsFromStore();
      renderSkillModal();
      toast(`已安装聊天技能「${installed.name || '技能'}」，可在底部智能体入口或「智能体」页中使用`);
    } catch (err) {
      if (els.skillImportMsg) {
        els.skillImportMsg.className = 'skill-import-msg is-error';
        els.skillImportMsg.textContent = `导入失败：${(err && err.message) || err}`;
      }
    } finally {
      skillImporting = false;
      if (els.btnSkillImport) {
        els.btnSkillImport.disabled = false;
        els.btnSkillImport.textContent = '导入并安装';
      }
    }
  }

  async function removeImportedSkill(id) {
    if (!api.skills || typeof api.skills.remove !== 'function') return;
    if (pendingRemoveSkillId !== id) {
      pendingRemoveSkillId = id;
      renderSkillModal();
      return;
    }
    pendingRemoveSkillId = '';
    try {
      const r = await api.skills.remove(id);
      if (!r || !r.ok) {
        toast((r && r.error) || '移除失败', true);
        renderSkillModal();
        return;
      }
      await refreshSkillsFromStore();
      renderSkillModal();
      toast('已移除导入技能');
    } catch (err) {
      toast(`移除失败：${(err && err.message) || err}`, true);
      renderSkillModal();
    }
  }

  function bindSkillEvents() {
    if (!els.skillModal) return;
    if (els.btnOpenSkills) els.btnOpenSkills.addEventListener('click', openSkillModal);
    if (els.btnSkillModalClose) els.btnSkillModalClose.addEventListener('click', closeSkillModal);
    if (els.btnSkillModalDone) els.btnSkillModalDone.addEventListener('click', closeSkillModal);
    if (els.skillModalScrim) els.skillModalScrim.addEventListener('click', closeSkillModal);
    if (els.skillCats) {
      els.skillCats.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-skill-cat]');
        if (!btn) return;
        skillModalCat = btn.dataset.skillCat || 'all';
        skillPromptPreviewId = '';
        pendingRemoveSkillId = '';
        renderSkillModal();
      });
    }
    if (els.skillList) {
      els.skillList.addEventListener('click', (e) => {
        const pv = e.target.closest('[data-skill-preview]');
        if (pv) {
          const id = pv.dataset.skillPreview;
          skillPromptPreviewId = skillPromptPreviewId === id ? '' : id;
          renderSkillModal();
          return;
        }
        const src = e.target.closest('[data-skill-source]');
        if (src) {
          if (api.openExternal) api.openExternal(src.dataset.skillSource);
          return;
        }
        const rm = e.target.closest('[data-skill-remove]');
        if (rm) removeImportedSkill(rm.dataset.skillRemove);
      });
    }
    if (els.skillImportCategory) {
      els.skillImportCategory.addEventListener('change', () => {
        els.skillImportCategory.dataset.touched = '1';
      });
    }
    if (els.btnSkillImport) els.btnSkillImport.addEventListener('click', importSkillFromModal);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && skillModalOpen) {
        e.preventDefault();
        e.stopPropagation();
        closeSkillModal();
      }
    }, true);
  }

  function renderIconRow() {
    els.agentIconRow.textContent = '';
    for (const key of AgentCore.ICON_KEYS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'icon-opt' + (key === agentModalState.selectedIcon ? ' is-selected' : '');
      btn.dataset.icon = key;
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-checked', key === agentModalState.selectedIcon ? 'true' : 'false');
      btn.setAttribute('aria-label', `图标 ${key}`);
      btn.title = key;
      btn.innerHTML = AgentCore.iconSvg(key, 19);
      els.agentIconRow.append(btn);
    }
  }

  function showFormError(message) {
    els.agentFormError.textContent = message;
    els.agentFormError.hidden = false;
  }

  function clearFormError() {
    els.agentFormError.textContent = '';
    els.agentFormError.hidden = true;
  }

  function resetAgentOptPanel() {
    agentOptSeq += 1;
    agentOptPreviewText = '';
    agentOptBaseText = '';
    if (els.agentOptPanel) els.agentOptPanel.hidden = true;
    if (els.agentOptResult) els.agentOptResult.textContent = '';
    if (els.agentOptMeta) els.agentOptMeta.textContent = '';
    if (els.btnAgentOptOnline) {
      els.btnAgentOptOnline.textContent = '深度润色';
      els.btnAgentOptOnline.disabled = !(ctx.getService() && ctx.getService().status === 'running');
    }
  }

  function openAgentModal(opts = {}) {
    const streamNow = ctx.getStream();
    const toolNow = ctx.getToolRunning();
    if (streamNow || toolNow) {
      toast(streamNow ? '正在生成回复，请先停止生成再编辑智能体' : '正在执行工具，请稍候再编辑智能体');
      return;
    }
    ctx.closeModelMenu();
    ctx.closeAgentMenu();
    const mode = opts.mode || 'create';
    const isEdit = mode === 'edit';
    const source = isEdit ? opts.agent : opts.source || null;
    const sourceIsBuiltin = !!(source && source.builtin);
    const settings = (ctx.getInfo() && ctx.getInfo().settings) || {};
    const globalTemp = typeof settings.temperature === 'number' ? settings.temperature : 0.8;

    agentModalState.mode = mode;
    agentModalState.editingId = isEdit ? opts.agent.id : '';
    agentModalState.lastFocus = document.activeElement;

    els.agentModalTitle.textContent = isEdit
      ? (sourceIsBuiltin ? '调优内置智能体' : '编辑智能体')
      : mode === 'copy'
        ? '复制为我的智能体'
        : '新建智能体';
    els.btnAgentSave.textContent = isEdit && sourceIsBuiltin ? '保存调优' : '保存智能体';
    if (source) {
      els.inputAgentName.value = isEdit ? source.name : ctx.clampChars(`${source.name} 副本`, 24);
      els.inputAgentDesc.value = ctx.clampChars(source.desc || '', 80);
      els.inputAgentPrompt.value = source.prompt || '';
      const t = source.temperature == null ? globalTemp : source.temperature;
      els.inputAgentTemp.value = String(t);
      els.inputAgentSuggest.value = (source.suggestions || []).join('\n');
      els.inputAgentCategory.value = AgentCore.normalizeCategory(source.category, 'study');
      els.inputAgentTopP.value = source.topP != null ? String(source.topP) : '';
      els.inputAgentTopK.value = source.topK != null ? String(source.topK) : '';
      els.inputAgentRepeatPenalty.value = source.repeatPenalty != null ? String(source.repeatPenalty) : '';
      els.inputAgentMaxTokens.value = source.maxTokens != null ? String(source.maxTokens) : '';
      els.inputAgentThinking.value = source.thinkingLevel || '';
      agentModalState.selectedIcon = AgentCore.ICON_KEYS.includes(source.icon) ? source.icon : 'spark';
    } else {
      els.inputAgentName.value = '';
      els.inputAgentDesc.value = '';
      els.inputAgentPrompt.value = '';
      els.inputAgentTemp.value = '0.7';
      els.inputAgentSuggest.value = '';
      els.inputAgentCategory.value = ctx.getAgentCategory() !== 'all' ? ctx.getAgentCategory() : 'study';
      els.inputAgentTopP.value = '';
      els.inputAgentTopK.value = '';
      els.inputAgentRepeatPenalty.value = '';
      els.inputAgentMaxTokens.value = '';
      els.inputAgentThinking.value = '';
      agentModalState.selectedIcon = 'spark';
    }
    if (els.inputAgentCategory) els.inputAgentCategory.disabled = isEdit && sourceIsBuiltin;
    if (els.agentBuiltinHint) {
      if (isEdit && sourceIsBuiltin) {
        const isTool = ctx.isToolAgent(source);
        els.agentBuiltinHint.textContent = isTool
          ? `这是对内置智能体「${source.name}」的个人调优，不会修改默认模板；工具型助手的检测/检索逻辑由本机工具直接执行，修改其提示词主要影响对话解释配合${source.tools && source.tools.includes('prompt-studio') ? '，以及点击「让模型直接生成」时本地模型的直出正文表现' : ''}。类目与工具属性已锁定。`
          : `这是对内置智能体「${source.name}」的个人调优，不会修改默认模板；只保存在你自己的浏览器配置里，随时可点左下角「恢复内置默认」一键还原。`;
        els.agentBuiltinHint.hidden = false;
      } else {
        els.agentBuiltinHint.hidden = true;
      }
    }
    if (els.btnAgentResetBuiltin) {
      clearTimeout(agentResetTimer);
      els.btnAgentResetBuiltin.textContent = '恢复内置默认';
      els.btnAgentResetBuiltin.dataset.confirm = '0';
      els.btnAgentResetBuiltin.hidden = !(isEdit && sourceIsBuiltin && AgentCore.isAgentOverridden(source, ctx.getAgentOverrides()));
    }
    if (els.btnAgentOptOnline) {
      els.btnAgentOptOnline.disabled = ctx.getService().status !== 'running';
      els.btnAgentOptOnline.title = ctx.getService().status === 'running' ? '调用本地运行中的模型深度润色' : '本地服务未启动，启动服务后可用（可先点左侧离线优化）';
    }
    resetAgentOptPanel();
    els.agentTempVal.textContent = Number(els.inputAgentTemp.value).toFixed(2);
    clearFormError();
    renderIconRow();

    els.agentModal.hidden = false;
    els.agentModal.setAttribute('aria-hidden', 'false');
    els.inputAgentName.focus();
  }

  function closeAgentModal() {
    resetAgentOptPanel();
    clearTimeout(agentResetTimer);
    if (els.agentModal.hidden) return;
    els.agentModal.hidden = true;
    els.agentModal.setAttribute('aria-hidden', 'true');
    clearFormError();
    const back = agentModalState.lastFocus;
    agentModalState.lastFocus = null;
    if (back && document.contains(back)) {
      try {
        back.focus();
      } catch {
        /* 忽略 */
      }
    }
  }

  function scrollAgentOptPanelIntoView() {
    if (!els.agentOptPanel || els.agentOptPanel.hidden) return;
    requestAnimationFrame(() => {
      try {
        if (!els.agentOptPanel.hidden) els.agentOptPanel.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      } catch { /* 忽略 */ }
    });
  }

  function showAgentOptPreview(text, meta, baseText) {
    agentOptPreviewText = String(text || '');
    agentOptBaseText = String(baseText || '');
    els.agentOptResult.textContent = agentOptPreviewText;
    els.agentOptMeta.textContent = meta || '';
    els.agentOptPanel.hidden = false;
    scrollAgentOptPanelIntoView();
  }

  function saveAgentFromModal() {
    const draft = {
      name: els.inputAgentName.value,
      desc: els.inputAgentDesc.value,
      prompt: els.inputAgentPrompt.value,
      temperature: Number(els.inputAgentTemp.value),
      icon: agentModalState.selectedIcon,
      category: els.inputAgentCategory ? els.inputAgentCategory.value : 'study',
      suggestions: els.inputAgentSuggest.value,
      topP: els.inputAgentTopP ? els.inputAgentTopP.value : '',
      topK: els.inputAgentTopK ? els.inputAgentTopK.value : '',
      repeatPenalty: els.inputAgentRepeatPenalty ? els.inputAgentRepeatPenalty.value : '',
      maxTokens: els.inputAgentMaxTokens ? els.inputAgentMaxTokens.value : '',
      thinkingLevel: els.inputAgentThinking ? els.inputAgentThinking.value : ''
    };
    const res = AgentCore.validateAgentDraft(draft);
    if (!res.ok) {
      if (res.errors.name) {
        showFormError(res.errors.name);
        els.inputAgentName.focus();
      } else if (res.errors.desc) {
        showFormError(res.errors.desc);
        els.inputAgentDesc.focus();
      } else if (res.errors.prompt) {
        showFormError(res.errors.prompt);
        els.inputAgentPrompt.focus();
      } else if (res.errors.temperature) {
        showFormError(res.errors.temperature);
        els.inputAgentTemp.focus();
      } else {
        const firstKey = Object.keys(res.errors)[0];
        const inputMap = {
          topP: els.inputAgentTopP,
          topK: els.inputAgentTopK,
          repeatPenalty: els.inputAgentRepeatPenalty,
          maxTokens: els.inputAgentMaxTokens,
          thinkingLevel: els.inputAgentThinking
        };
        showFormError(res.errors[firstKey] || '请检查填写内容');
        if (inputMap[firstKey]) inputMap[firstKey].focus();
      }
      return;
    }

    const isEdit = agentModalState.mode === 'edit';
    if (isEdit) {
      const existing = ctx.allAgents().find((a) => a.id === agentModalState.editingId);
      if (existing && existing.builtin) {
        const ovEntry = AgentCore.buildBuiltinOverride(existing, draft);
        if (!ovEntry) {
          showFormError('内置调优参数校验未通过');
          return;
        }
        const fb = AgentCore.BUILTIN_AGENTS.find((b) => b.id === existing.id);
        let equalsFactory = false;
        if (fb) {
          const sameStr = (a, b) => String(a == null ? '' : a) === String(b == null ? '' : b);
          const optEq = (k) => {
            const av = ovEntry[k];
            const bv = fb[k];
            if (k === 'thinkingLevel') return String(av || '') === String(bv || '');
            if (av == null || av === '') return bv == null || bv === '';
            return bv != null && bv !== '' && Math.abs(Number(av) - Number(bv)) < 1e-6;
          };
          equalsFactory =
            sameStr(ovEntry.name, fb.name) &&
            sameStr(ovEntry.desc, fb.desc || '') &&
            sameStr(ovEntry.prompt, fb.prompt) &&
            Math.abs(Number(ovEntry.temperature) - Number(fb.temperature)) < 1e-6 &&
            JSON.stringify(ovEntry.suggestions || []) === JSON.stringify(fb.suggestions || []) &&
            sameStr(ovEntry.icon, fb.icon) &&
            ['topP', 'topK', 'repeatPenalty', 'maxTokens', 'thinkingLevel'].every(optEq);
        }
        if (equalsFactory) {
          if (ctx.getAgentOverrides() && Object.prototype.hasOwnProperty.call(ctx.getAgentOverrides(), existing.id)) {
            delete ctx.getAgentOverrides()[existing.id];
            ctx.saveAgentOverrides();
          }
          closeAgentModal();
          ctx.renderAgentLists();
          ctx.renderAgentsView();
          ctx.renderAgentChrome();
          ctx.updateComposer();
          toast('「' + existing.name + '」内容与内置默认一致，保持内置默认（不额外标记调优）');
          return;
        }
        ctx.getAgentOverrides()[existing.id] = ovEntry;
        ctx.saveAgentOverrides();
        closeAgentModal();
        ctx.renderAgentLists();
        ctx.renderAgentsView();
        ctx.renderAgentChrome();
        ctx.updateComposer();
        toast(`已保存内置调优「${ovEntry.name}」（不改动出厂模板）`);
        return;
      }
      const idx = ctx.getCustomAgents().findIndex((a) => a.id === agentModalState.editingId);
      if (idx < 0) {
        showFormError('找不到要编辑的智能体，可能已被删除');
        return;
      }
      ctx.getCustomAgents()[idx] = {
        ...ctx.getCustomAgents()[idx],
        ...res.value,
        tools: Array.isArray(ctx.getCustomAgents()[idx].tools) ? ctx.getCustomAgents()[idx].tools : [],
        builtin: false
      };
      ctx.saveCustomAgents();
      closeAgentModal();
      ctx.renderAgentLists();
      ctx.renderAgentsView();
      ctx.renderAgentChrome();
      ctx.updateComposer();
      toast(`已保存「${res.value.name}」`);
      return;
    }

    const id = `u_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const agent = { ...res.value, id, createdAt: Date.now(), builtin: false };
    ctx.getCustomAgents().push(agent);
    ctx.saveCustomAgents();
    ctx.setActiveAgent(agent.id, agent.category || 'study');
    closeAgentModal();
    ctx.renderAgentLists();
    ctx.renderAgentsView();
    ctx.renderAgentChrome();
    ctx.updateComposer();
    toast(`已创建「${agent.name}」，已放入「${AgentCore.getCategory(ctx.getAgentCategory()).label}」类目`);
  }

  function resetAgentOnlineBtnIdle() {
    if (!els.btnAgentOptOnline) return;
    els.btnAgentOptOnline.disabled = ctx.getService().status !== 'running';
    els.btnAgentOptOnline.textContent = '深度润色';
  }

  function startOfflineAgentPromptOpt() {
    // 离线预览优先展示时，作废任何尚未返回的在线润色请求，防止迟到响应覆盖当前预览
    ++agentOptSeq;
    resetAgentOnlineBtnIdle();
    const source = els.inputAgentPrompt.value;
    const goalDesc = (els.inputAgentDesc && els.inputAgentDesc.value.trim()) || '';
    const sysText = PromptStudio.optimizePromptOffline(source, { mode: 'system', goal: goalDesc });
    showAgentOptPreview(sysText, '离线五段式结构化预览（保留原意 · 未写入输入框）', source);
  }

  async function startOnlineAgentPromptOpt() {
    if (ctx.getService().status !== 'running') {
      toast('本地服务未启动，可先使用左侧离线优化预览', true);
      return;
    }
    const source = els.inputAgentPrompt.value;
    const meta = PromptStudio.buildSystemOptimizeMetaPrompt(source, 'system');
    const seq = ++agentOptSeq;
    els.agentOptPanel.hidden = false;
    els.agentOptMeta.textContent = '本地模型正在深度润色系统提示词…';
    els.agentOptResult.textContent = source || '（原提示词为空，将根据角色名称生成）';
    scrollAgentOptPanelIntoView();
    els.btnAgentOptOnline.disabled = true;
    els.btnAgentOptOnline.textContent = '润色中…';
    try {
      const reply = await ctx.requestOnlinePromptRewrite(meta);
      if (seq !== agentOptSeq || els.agentModal.hidden || els.agentOptPanel.hidden) return;
      const cleaned = PromptStudio.extractPromptFromReply(reply);
      if (cleaned) {
        showAgentOptPreview(cleaned, '本地模型深度润色预览（未写入输入框 · 满意再点「采用此版本」）', source);
      } else {
        els.agentOptMeta.textContent = '模型未返回可用文本，原提示词未做任何改动';
      }
    } catch (err) {
      if (seq === agentOptSeq && !els.agentModal.hidden && !els.agentOptPanel.hidden) {
        els.agentOptMeta.textContent = `在线润色失败：${(err && err.message) || err}（原提示词未改动）`;
      }
    } finally {
      if (seq === agentOptSeq && els.btnAgentOptOnline) {
        els.btnAgentOptOnline.disabled = ctx.getService().status !== 'running';
        els.btnAgentOptOnline.textContent = '深度润色';
      }
    }
  }

  function resetBuiltinOverrideFlow() {
    if (agentModalState.mode !== 'edit') return;
    const target = AgentCore.BUILTIN_AGENTS.find((b) => b.id === agentModalState.editingId);
    if (!target) return;
    const now = Date.now();
    const confirming = agentResetTimer && (now - (resetBuiltinOverrideFlow._firstAt || 0) < 3000);
    if (!confirming) {
      resetBuiltinOverrideFlow._firstAt = now;
      els.btnAgentResetBuiltin.textContent = '再点一次确认恢复出厂';
      els.btnAgentResetBuiltin.classList.add('is-warn');
      clearTimeout(agentResetTimer);
      agentResetTimer = setTimeout(() => {
        agentResetTimer = 0;
        if (els.btnAgentResetBuiltin) {
          els.btnAgentResetBuiltin.textContent = '恢复内置默认';
          els.btnAgentResetBuiltin.classList.remove('is-warn');
        }
      }, 3000);
      return;
    }
    clearTimeout(agentResetTimer);
    agentResetTimer = 0;
    resetBuiltinOverrideFlow._firstAt = 0;
    if (ctx.getAgentOverrides() && Object.prototype.hasOwnProperty.call(ctx.getAgentOverrides(), target.id)) {
      delete ctx.getAgentOverrides()[target.id];
      ctx.saveAgentOverrides();
    }
    els.btnAgentResetBuiltin.textContent = '恢复内置默认';
    els.btnAgentResetBuiltin.classList.remove('is-warn');
    els.btnAgentResetBuiltin.hidden = true;
    // 留在弹窗内并立即把表单还原为出厂模板，方便用户当场核对，而不是突然关闭窗口
    const settingsNow = (ctx.getInfo() && ctx.getInfo().settings) || {};
    const fallbackTemp = typeof settingsNow.temperature === 'number' ? settingsNow.temperature : 0.8;
    els.inputAgentName.value = target.name || '';
    els.inputAgentDesc.value = target.desc || '';
    els.inputAgentPrompt.value = target.prompt || '';
    els.inputAgentTemp.value = String(target.temperature == null ? fallbackTemp : target.temperature);
    els.inputAgentSuggest.value = (target.suggestions || []).join('\n');
    els.inputAgentCategory.value = target.category || 'study';
    els.inputAgentTopP.value = target.topP != null ? String(target.topP) : '';
    els.inputAgentTopK.value = target.topK != null ? String(target.topK) : '';
    els.inputAgentRepeatPenalty.value = target.repeatPenalty != null ? String(target.repeatPenalty) : '';
    els.inputAgentMaxTokens.value = target.maxTokens != null ? String(target.maxTokens) : '';
    els.inputAgentThinking.value = target.thinkingLevel || '';
    agentModalState.selectedIcon = AgentCore.ICON_KEYS.includes(target.icon) ? target.icon : 'spark';
    els.agentTempVal.textContent = Number(els.inputAgentTemp.value).toFixed(2);
    resetAgentOptPanel();
    clearFormError();
    renderIconRow();
    ctx.renderAgentLists();
    ctx.renderAgentsView();
    ctx.renderAgentChrome();
    ctx.updateComposer();
    toast(`「${target.name}」已恢复内置默认设定（出厂原稿已回填，可直接关闭）`);
  }


    function bindAgentModalEvents() {
    // 智能体弹窗
    els.btnAgentCancel.addEventListener('click', closeAgentModal);
    els.btnAgentCancelX.addEventListener('click', closeAgentModal);
    els.agentModalScrim.addEventListener('click', closeAgentModal);
    els.btnAgentSave.addEventListener('click', saveAgentFromModal);
    els.agentIconRow.addEventListener('click', (e) => {
      const opt = e.target.closest('.icon-opt');
      if (!opt || !opt.dataset.icon) return;
      agentModalState.selectedIcon = opt.dataset.icon;
      renderIconRow();
      const again = els.agentIconRow.querySelector(`[data-icon="${agentModalState.selectedIcon}"]`);
      if (again) again.focus();
    });
    els.inputAgentTemp.addEventListener('input', () => {
      els.agentTempVal.textContent = Number(els.inputAgentTemp.value).toFixed(2);
    });
    els.agentModal.addEventListener('keydown', (e) => {
      if (ctx.isImeComposing(e)) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeAgentModal();
        return;
      }
      if (e.key === 'Enter' && (e.target === els.inputAgentName || e.target === els.inputAgentDesc)) {
        e.preventDefault();
        saveAgentFromModal();
        return;
      }
      if (e.key !== 'Tab') return;
      const nodes = els.agentModal.querySelectorAll('button, input, textarea, select, [tabindex]:not([tabindex="-1"])');
      const list = Array.from(nodes).filter((n) => !n.disabled && n.offsetParent !== null);
      if (!list.length) return;
      const first = list[0];
      const last = list[list.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    });


    }

    function bindAgentOptEvents() {
    // 智能体弹窗：离线/在线提示词优化预览、采用、放弃、恢复出厂默认
    if (els.btnAgentOptimizePrompt) els.btnAgentOptimizePrompt.addEventListener('click', startOfflineAgentPromptOpt);
    if (els.btnAgentOptOnline) els.btnAgentOptOnline.addEventListener('click', startOnlineAgentPromptOpt);
    // 原稿在在线润色进行中发生修改时，立即作废未完成的旧请求并允许用户直接发起新一轮润色
    for (const ta of [els.inputAgentPrompt, els.inputAgentDesc]) {
      if (ta) ta.addEventListener('input', () => {
        ++agentOptSeq;
        resetAgentOnlineBtnIdle();
        if (els.agentOptPanel && !els.agentOptPanel.hidden && els.agentOptMeta && /正在深度润色/.test(els.agentOptMeta.textContent)) {
          els.agentOptMeta.textContent = '检测到原稿已修改，旧请求已作废；请重新点击「深度润色」获取最新结果';
        }
      });
    }
    if (els.input) {
      els.input.addEventListener('input', () => {
        if (els.draftOptPopover && !els.draftOptPopover.hidden && els.btnDraftOptOnline && els.btnDraftOptOnline.textContent === '润色中…') {
          ++draftOptSeq;
          els.btnDraftOptOnline.disabled = ctx.getService().status !== 'running';
          els.btnDraftOptOnline.textContent = 'AI 深度润色';
          if (els.draftOptMeta) els.draftOptMeta.textContent = '检测到草稿已修改，旧请求已作废；可重新点击「AI 深度润色」';
        }
      });
    }
    if (els.btnAgentOptApply) els.btnAgentOptApply.addEventListener('click', () => {
      const txt = (els.agentOptResult && els.agentOptResult.textContent) || '';
      if (!txt.trim()) return;
      els.inputAgentPrompt.value = txt;
      if (els.agentOptPanel) els.agentOptPanel.hidden = true;
      agentOptPreviewText = '';
      clearFormError();
      els.inputAgentPrompt.focus();
      toast('已把优化版本填入提示词框，确认后点击底部「保存」才会生效');
    });
    if (els.btnAgentOptDiscard) els.btnAgentOptDiscard.addEventListener('click', () => {
      ++agentOptSeq;
      if (els.agentOptPanel) els.agentOptPanel.hidden = true;
      agentOptPreviewText = '';
      if (els.btnAgentOptOnline) {
        els.btnAgentOptOnline.disabled = ctx.getService().status !== 'running';
        els.btnAgentOptOnline.textContent = '深度润色';
      }
    });
    if (els.btnAgentResetBuiltin) els.btnAgentResetBuiltin.addEventListener('click', resetBuiltinOverrideFlow);


    }

    bindSkillEvents();
    bindAgentModalEvents();
    bindAgentOptEvents();

    return {
      openSkillModal,
      openSkillPreview,
      skillCategoryLabel,
      closeSkillModal,
      renderSkillModal,
      openAgentModal,
      closeAgentModal,
      saveAgentFromModal,
      renderIconRow,
      resetAgentOptPanel,
      clearFormError,
      startOfflineAgentPromptOpt,
      startOnlineAgentPromptOpt,
      resetBuiltinOverrideFlow
    };
  });
})();
