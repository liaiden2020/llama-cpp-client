(() => {
  'use strict';
  /**
   * v4.8.0 P4a 引擎更新中心切片（自 app.js「引擎更新中心（v3.7）」整段迁出）。
   * 职责：引擎状态卡/更新卡/备份列表/客户端更新渲染、检查/升级/取消/导入/回滚动作、
   *      进度事件处理与引擎中心事件绑定（切片自己的 DOM 绑定在 init 内完成）。
   * 跨域协作：通过 ctx 注入的读取器/动作与 LT 命令（不直接访问其他切片内部）。
   */
  const LT = window.LT;
  if (!LT) throw new Error('kernel.js 必须在 features/engine.js 之前加载');
  LT.registerFeature('engine', function initEngine(ctx) {
    const els = ctx.els;
    const api = ctx.api;
    const toast = ctx.toast;
    const fmtBytes = ctx.fmtBytes;
    const escapeHtmlLite = ctx.escapeHtml;
    const engineSourcesFromSettings = ctx.engineSourcesFromSettings;
    const openSettings = ctx.openSettings;
    const setSettingsSection = ctx.setSettingsSection;

  let engineStatus = null;
  let engineActionBusy = false; // 检查 / 升级 / 导入 / 回滚 IPC 进行中
  let engineActionKind = ''; // check | upgrade | import | rollback
  let engineProgressState = null;
  let appUpdateState = null;
  let engineImportPath = '';
  let enginePendingRollback = '';

  function fmtEngTime(ts) {
    if (!ts) return '—';
    try {
      const d = new Date(Number(ts));
      if (Number.isNaN(d.getTime())) return '—';
      const p = (n) => String(n).padStart(2, '0');
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    } catch {
      return '—';
    }
  }

  function fmtEngSize(n) {
    return fmtBytes(Number(n) || 0);
  }

  function fmtEngSpeed(bps) {
    const v = Number(bps) || 0;
    if (v <= 0) return '';
    if (v >= 1024 * 1024) return (v / (1024 * 1024)).toFixed(2) + ' MB/s';
    if (v >= 1024) return (v / 1024).toFixed(1) + ' KB/s';
    return Math.round(v) + ' B/s';
  }

  function engineIsGenerating() {
    return !!ctx.isGenerating();
  }

  function engineBlockedReason(opts) {
    const forRollback = !!(opts && opts.forRollback);
    const st = engineStatus;
    if (!forRollback && (!st || !st.local)) return '未找到 llama.exe，无法更新引擎';
    if (st && st.local && st.local.source === 'custom') return '当前使用自定义 llama.exe，无法自动更新内置引擎';
    if (ctx.getService().external) return '当前接管的是外部 llama 服务，无法自动更新';
    if (ctx.getService().status === 'starting' || ctx.getService().status === 'stopping') return '模型服务正在启动或停止中，请稍候再试';
    return '';
  }

  function renderEngineView() {
    if (!els.engineCurrentTag) return;
    const st = engineStatus;
    const local = st && st.local;
    const busy = !!(st && st.busy) || engineActionBusy;
    const prog = engineProgressState || (busy && st && st.progress) || null;

    // 下载源 / 代理摘要（v3.8 单源 → v3.9 多源）
    if (els.engineNetSummary) {
      const info = ctx.getInfo();
      const s = (info && info.settings) || {};
      const sources = engineSourcesFromSettings(s);
      const customOn = s.engineDownloadSource === 'custom' && sources.length > 0;
      const srcText = customOn
        ? sources.length > 1
          ? `自定义加速源 ×${sources.length}（依次回退，失败回退官方）`
          : '自定义加速源（失败回退官方）'
        : 'GitHub 官方直连';
      const proxyOn = !!String(s.netProxy || s.hfProxy || '').trim();
      els.engineNetSummary.textContent = '下载源：' + srcText + ' · 代理：' + (proxyOn ? '已配置' : '直连');
      els.engineNetSummary.title = customOn ? ('自定义加速源顺序：' + sources.join(' → ')) : '官方直连（可在「网络与下载」中配置加速源或代理）';
    }

    // 当前引擎卡
    if (local) {
      els.engineCurrentTag.textContent = local.tag || '未知';
      els.engineCurrentTag.title = local.version || '';
      const custom = local.source === 'custom';
      els.engineSourceChip.textContent = custom ? '自定义' : '内置';
      els.engineSourceChip.className = 'chip ' + (custom ? 'is-warn' : 'is-ok');
      const parts = [];
      if (local.version) parts.push(local.version);
      parts.push((local.files || 0) + ' 个文件 · ' + fmtEngSize(local.sizeBytes));
      els.engineCurrentMeta.textContent = parts.join(' · ');
      els.engineDir.textContent = local.dir || '';
      els.engineDir.title = local.dir || '';
      if (custom) {
        els.engineCustomTip.hidden = false;
        els.engineCustomTip.textContent = '当前使用自定义 llama.exe。引擎更新中心只管理内置引擎；如需自动升级，请在「服务与目录」切回内置引擎。';
      } else {
        els.engineCustomTip.hidden = true;
        els.engineCustomTip.textContent = '';
      }
    } else {
      els.engineCurrentTag.textContent = '未找到';
      els.engineCurrentTag.title = '';
      els.engineCurrentMeta.textContent = '未找到 llama.exe，请先在「服务与目录」中指定引擎路径。';
      els.engineDir.textContent = '';
      els.engineDir.title = '';
      els.engineSourceChip.textContent = '缺失';
      els.engineSourceChip.className = 'chip is-bad';
      els.engineCustomTip.hidden = true;
    }

    // 上次检查
    const lc = st && st.lastCheck;
    if (lc && lc.checkedAt) {
      const tail = lc.latest && lc.latest.tag ? lc.latest.tag + '（' + fmtEngTime(lc.checkedAt) + '）' : fmtEngTime(lc.checkedAt);
      els.engineLastCheck.textContent = '上次检查：' + tail;
    } else {
      els.engineLastCheck.textContent = '上次检查：尚未检查';
    }
    if (!busy && st && st.lastCheckError) {
      els.engineCheckHint.textContent = '上次检查失败';
      els.engineCheckHint.classList.add('is-bad');
      els.engineCheckHint.title = st.lastCheckError;
    } else {
      els.engineCheckHint.textContent = '';
      els.engineCheckHint.classList.remove('is-bad');
      els.engineCheckHint.title = '';
    }

    // 更新卡 / 已是最新卡
    const hasUpdate = !!(st && st.hasUpdate && lc && lc.latest);
    const upToDate = !!(st && st.upToDate && lc && lc.latest);
    els.engineUpdateCard.hidden = !hasUpdate;
    els.engineUpToDateCard.hidden = !(upToDate && !hasUpdate);
    if (hasUpdate) {
      const latest = lc.latest;
      els.engineLatestTag.textContent = latest.tag || '—';
      els.engineBehindChip.hidden = !(st.behind > 0);
      els.engineBehindChip.textContent = st.behind > 0 ? '落后 ' + st.behind + ' 个构建' : '';
      const metaParts = [];
      if (latest.size) metaParts.push(fmtEngSize(latest.size));
      if (latest.publishedAt) {
        const pt = Date.parse(latest.publishedAt);
        if (pt) metaParts.push('发布于 ' + fmtEngTime(pt).slice(0, 10));
      }
      if (latest.digest) metaParts.push('SHA256 ' + String(latest.digest).slice(0, 12) + '…');
      els.engineLatestMeta.textContent = metaParts.join(' · ');
      const notes = String(latest.notes || '')
        .replace(/<(br|\/p|\/li|\/div|\/details|\/summary|\/h[1-6])[^>]*>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
        .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
      els.engineNotesWrap.hidden = !notes;
      els.engineNotes.textContent = notes;
    } else if (upToDate) {
      els.engineUpToDateTitle.textContent = '已是最新版本（' + (lc.latest.tag || '') + '）';
      els.engineUpToDateMeta.textContent = (lc.latest.size ? fmtEngSize(lc.latest.size) + ' · ' : '') + '检查于 ' + fmtEngTime(lc.checkedAt);
    }

    // 进度区（检查 / 升级 / 导入 / 回滚执行中显示）
    const showProg = !!(busy && prog);
    els.engineProgressWrap.hidden = !showProg;
    if (showProg) {
      els.engineProgressLabel.textContent = prog.label || '处理中…';
      const pct = Math.max(0, Math.min(100, Number(prog.percent) || 0));
      els.engineProgressPct.textContent = pct + '%';
      els.engineProgressFill.style.width = pct + '%';
      els.engineProgressWrap.classList.toggle('is-error', prog.phase === 'failed' || prog.phase === 'rolled-back' || prog.phase === 'rollback-failed');
      const pd = [];
      if (prog.sourceLabel) pd.push(prog.sourceLabel);
      if (prog.attempt && prog.maxAttempts) pd.push('第 ' + prog.attempt + '/' + prog.maxAttempts + ' 次');
      if (prog.detail) pd.push(prog.detail);
      if (prog.speedBps) pd.push(fmtEngSpeed(prog.speedBps));
      els.engineProgressDetail.textContent = pd.join(' · ');
    }

    // 结果横幅
    const lastRes = st && st.lastResult;
    if (lastRes && lastRes.message) {
      const cls = lastRes.ok ? (lastRes.restartFailed ? 'is-warn' : 'is-ok') : lastRes.rolledBack ? 'is-warn' : 'is-bad';
      els.engineResult.hidden = false;
      els.engineResult.className = 'eng-result ' + cls;
      els.engineResult.textContent = lastRes.message;
    } else {
      els.engineResult.hidden = true;
      els.engineResult.className = 'eng-result';
      els.engineResult.textContent = '';
    }

    // 按钮状态
    const blockedReason = engineBlockedReason();
    const generating = engineIsGenerating();
    const latestTag = lc && lc.latest && lc.latest.tag ? lc.latest.tag : '';
    els.btnEngineCheck.disabled = busy;
    els.btnEngineCheck.textContent = busy && engineActionKind === 'check' ? '检查中…' : '检查更新';
    els.btnEngineUpgrade.disabled = busy || !!blockedReason || generating || !hasUpdate;
    els.btnEngineUpgrade.title = blockedReason || (generating ? '正在生成回复，请先停止生成再升级引擎' : '');
    if (hasUpdate) els.btnEngineUpgrade.textContent = busy && engineActionKind === 'upgrade' ? '升级中…' : '一键升级到 ' + latestTag;
    else els.btnEngineUpgrade.textContent = '一键升级';
    els.btnEngineImportZip.disabled = busy || !!blockedReason;
    els.btnEngineImportZip.title = blockedReason || '';
    const isDownloading = !!(busy && prog && prog.phase === 'downloading');
    const showCancelUpgrade = busy && engineActionKind === 'upgrade';
    const showCancelImport = busy && engineActionKind === 'import';
    els.btnEngineCancel.hidden = !showCancelUpgrade;
    els.btnEngineCancelImport.hidden = !showCancelImport;
    els.btnEngineCancel.disabled = !isDownloading;
    els.btnEngineCancelImport.disabled = !isDownloading;
    els.btnEngineCancel.title = isDownloading ? '取消下载（已下载部分会保留，可稍后续传）' : '当前阶段无法取消';
    els.btnEngineCancelImport.title = isDownloading ? '取消下载（已下载部分会保留，可稍后续传）' : '当前阶段无法取消';
    els.engineImportName.textContent = engineImportPath ? engineImportPath.split(/[\\/]/).pop() : '';
    let tip = '';
    if (generating) tip = '正在生成回复，请先停止生成';
    else if (blockedReason) tip = blockedReason;
    else if (showCancelUpgrade || showCancelImport) tip = '升级期间请勿关闭客户端';
    els.engineUpgradeTip.textContent = tip;
    // 备份列表
    const backups = st && Array.isArray(st.backups) ? st.backups : [];
    const maxB = (st && st.maxBackups) || 5;
    els.engineBackupCount.textContent = backups.length + ' / ' + maxB;
    if (!backups.length) {
      els.engineBackupList.innerHTML = '<div class="eng-backup-empty">暂无备份。升级引擎前会自动备份当前版本。</div>';
    } else {
      const rbBlocked = busy || generating || !!engineBlockedReason({ forRollback: true });
      els.engineBackupList.innerHTML = backups
        .map((b) => {
          const id = escapeHtmlLite(b.id || '');
          const pending = enginePendingRollback === b.id;
          const meta = fmtEngTime(b.createdAt) + (b.sizeBytes ? ' · ' + fmtEngSize(b.sizeBytes) : '');
          const actions = pending
            ? '<button class="btn btn-mini is-danger" type="button" data-eng-rb-confirm="' + id + '">确认回滚</button>' +
              '<button class="btn btn-mini" type="button" data-eng-rb-cancel="' + id + '">取消</button>'
            : '<button class="btn btn-mini" type="button" data-eng-rb="' + id + '"' + (rbBlocked ? ' disabled' : '') + '>回滚</button>';
          return (
            '<div class="eng-backup-item" data-backup-id="' + id + '">' +
            '<div class="eng-backup-info">' +
            '<span class="eng-backup-tag mono">' + escapeHtmlLite(b.tag || b.id || '未知') + '</span>' +
            '<span class="eng-backup-meta">' + escapeHtmlLite(meta) + '</span>' +
            '</div>' +
            '<div class="eng-backup-actions">' + actions + '</div>' +
            '</div>'
          );
        })
        .join('');
    }

    // 客户端更新
    const au = appUpdateState || (st && st.appUpdate) || null;
    if (au && au.latestVersion) {
      els.btnAppUpdateOpen.hidden = false;
      els.btnAppUpdateOpen.dataset.url = au.htmlUrl || '';
      if (au.hasUpdate) {
        els.appUpdateStatus.textContent = '发现新版本 v' + au.latestVersion;
        els.btnAppUpdateOpen.textContent = '打开发布页 ↗';
        els.appUpdateTip.textContent = '当前 v' + au.current + '，最新 v' + au.latestVersion + '；只提示不自动安装，点「打开发布页」查看更新说明与安装包。';
      } else {
        els.appUpdateStatus.textContent = '已是最新（v' + au.current + '）';
        els.btnAppUpdateOpen.textContent = '查看发布页 ↗';
        els.appUpdateTip.textContent = '检查于 ' + fmtEngTime(au.checkedAt);
      }
    } else if (au && au.message) {
      els.appUpdateStatus.textContent = au.message;
      els.btnAppUpdateOpen.hidden = true;
      els.appUpdateTip.textContent = '只查询 GitHub 上的最新正式 Release，不会自动下载或安装。';
    } else {
      els.appUpdateStatus.textContent = '未检查';
      els.btnAppUpdateOpen.hidden = true;
      els.appUpdateTip.textContent = '只查询 GitHub 上的最新正式 Release，不会自动下载或安装。';
    }
    els.btnAppUpdateCheck.disabled = busy;
    els.btnAppUpdateCheck.textContent = busy && engineActionKind === 'app-check' ? '检查中…' : '检查客户端更新';

    // 导航圆点 / 关于行
    const dot = !!(st && st.hasUpdate) || !!(au && au.hasUpdate);
    if (els.engineNavDot) els.engineNavDot.hidden = !dot;
    if (els.aboutEngineUpdate) {
      if (st && st.hasUpdate && lc && lc.latest && lc.latest.tag) els.aboutEngineUpdate.textContent = '可更新到 ' + lc.latest.tag;
      else if (st && st.upToDate && lc && lc.latest && lc.latest.tag) els.aboutEngineUpdate.textContent = '已是最新（' + lc.latest.tag + '）';
      else els.aboutEngineUpdate.textContent = '未检查';
    }
  }

  async function refreshEngineStatus() {
    if (!api.engine || typeof api.engine.status !== 'function') return null;
    try {
      const st = await api.engine.status();
      if (st) {
        engineStatus = st;
        if (!engineActionBusy) engineProgressState = null;
        renderEngineView();
      }
    } catch {
      /* 主进程不可用时静默 */
    }
    return engineStatus;
  }

  function handleEngineProgress(evt) {
    if (!evt) return;
    if (engineActionBusy || evt.phase === 'preparing') {
      engineProgressState = evt;
      renderEngineView();
    }
  }

  async function checkEngineUpdate(force = true) {
    if (engineActionBusy) return null;
    engineActionBusy = true;
    engineActionKind = 'check';
    engineProgressState = { phase: 'checking', label: '正在检查引擎更新…', percent: 0 };
    if (engineStatus) engineStatus = Object.assign({}, engineStatus, { lastResult: null, lastCheckError: '' });
    renderEngineView();
    let res = null;
    try {
      res = await api.engine.check({ force: !!force });
    } catch (err) {
      res = { ok: false, message: (err && err.message) || '检查更新失败' };
    } finally {
      engineActionBusy = false;
      engineActionKind = '';
      engineProgressState = null;
    }
    await refreshEngineStatus();
    if (res && res.ok) {
      if (res.hasUpdate && res.latest) toast('发现新引擎版本 ' + res.latest.tag);
      else toast('引擎已是最新版本');
    } else {
      const msg = (res && res.message) || '检查更新失败';
      if (engineStatus) {
        engineStatus = Object.assign({}, engineStatus, { lastResult: { ok: false, message: msg } });
        renderEngineView();
      }
      toast(msg, true);
    }
    return res;
  }

  async function startEngineUpgrade() {
    if (engineActionBusy) return null;
    if (engineIsGenerating()) {
      toast('正在生成回复，请先停止生成再升级引擎', true);
      return null;
    }
    const blocked = engineBlockedReason();
    if (blocked) {
      toast(blocked, true);
      return null;
    }
    const st = engineStatus;
    const latest = st && st.lastCheck && st.lastCheck.latest;
    if (!latest || !latest.tag) {
      toast('请先检查更新', true);
      return null;
    }
    if (!st.hasUpdate) {
      toast('当前引擎已是最新版本');
      return null;
    }
    engineActionBusy = true;
    engineActionKind = 'upgrade';
    engineProgressState = { phase: 'preparing', label: '准备升级…', percent: 0 };
    if (engineStatus) engineStatus = Object.assign({}, engineStatus, { lastResult: null });
    renderEngineView();
    let res = null;
    try {
      res = await api.engine.upgrade({ tag: latest.tag });
    } catch (err) {
      res = { ok: false, message: (err && err.message) || '升级失败' };
    } finally {
      engineActionBusy = false;
      engineActionKind = '';
      engineProgressState = null;
    }
    await refreshEngineStatus();
    try {
      const snap = await api.info();
      if (snap) ctx.applyInfo(snap);
    } catch {
      /* 忽略 */
    }
    if (res && res.ok) toast(res.message || '引擎升级完成');
    else toast((res && res.message) || '引擎升级失败', true);
    return res;
  }

  async function cancelEngineAction() {
    try {
      const r = await api.engine.cancel();
      if (r && r.message) toast(r.message, !r.ok);
      if (r && r.ok && els.engineProgressLabel) els.engineProgressLabel.textContent = '正在取消下载…';
    } catch (err) {
      toast((err && err.message) || '取消失败', true);
    }
  }

  async function runEngineImport(zipPath) {
    if (engineActionBusy) return null;
    if (engineIsGenerating()) {
      toast('正在生成回复，请先停止生成再导入引擎', true);
      return null;
    }
    const blocked = engineBlockedReason();
    if (blocked) {
      toast(blocked, true);
      return null;
    }
    engineActionBusy = true;
    engineActionKind = 'import';
    engineProgressState = { phase: 'preparing', label: '准备导入升级包…', percent: 0 };
    if (engineStatus) engineStatus = Object.assign({}, engineStatus, { lastResult: null });
    renderEngineView();
    let res = null;
    try {
      res = await api.engine.importZip({ path: zipPath });
    } catch (err) {
      res = { ok: false, message: (err && err.message) || '导入失败' };
    } finally {
      engineActionBusy = false;
      engineActionKind = '';
      engineProgressState = null;
    }
    await refreshEngineStatus();
    try {
      const snap = await api.info();
      if (snap) ctx.applyInfo(snap);
    } catch {
      /* 忽略 */
    }
    if (res && res.ok) toast(res.message || '引擎导入完成');
    else toast((res && res.message) || '引擎导入失败', true);
    return res;
  }

  async function importEngineZipFile() {
    if (engineActionBusy) return null;
    if (engineIsGenerating()) {
      toast('正在生成回复，请先停止生成再导入引擎', true);
      return null;
    }
    const blocked = engineBlockedReason();
    if (blocked) {
      toast(blocked, true);
      return null;
    }
    let picked = null;
    try {
      picked = await api.engine.pickZip();
    } catch (err) {
      toast('无法打开文件选择器', true);
      return null;
    }
    if (!picked) return null;
    engineImportPath = picked;
    renderEngineView();
    return runEngineImport(picked);
  }

  async function doEngineRollback(backupId) {
    if (engineActionBusy) return null;
    if (engineIsGenerating()) {
      toast('正在生成回复，请先停止生成再回滚引擎', true);
      return null;
    }
    const blocked = engineBlockedReason({ forRollback: true });
    if (blocked) {
      toast(blocked, true);
      return null;
    }
    engineActionBusy = true;
    engineActionKind = 'rollback';
    engineProgressState = { phase: 'rollback-stopping', label: '正在准备回滚…', percent: 0 };
    if (engineStatus) engineStatus = Object.assign({}, engineStatus, { lastResult: null });
    renderEngineView();
    let res = null;
    try {
      res = await api.engine.rollback(backupId);
    } catch (err) {
      res = { ok: false, message: (err && err.message) || '回滚失败' };
    } finally {
      engineActionBusy = false;
      engineActionKind = '';
      engineProgressState = null;
    }
    await refreshEngineStatus();
    try {
      const snap = await api.info();
      if (snap) ctx.applyInfo(snap);
    } catch {
      /* 忽略 */
    }
    if (res && res.ok) toast(res.message || '已回滚', !!res.restartFailed);
    else toast((res && res.message) || '回滚失败', true);
    return res;
  }

  async function checkAppUpdateAction() {
    if (engineActionBusy) return null;
    engineActionBusy = true;
    engineActionKind = 'app-check';
    renderEngineView();
    let res = null;
    try {
      res = await api.engine.checkAppUpdate();
    } catch (err) {
      res = { ok: false, message: (err && err.message) || '检查客户端更新失败' };
    } finally {
      engineActionBusy = false;
      engineActionKind = '';
    }
    if (res && res.ok) {
      appUpdateState = res;
      if (engineStatus) engineStatus = Object.assign({}, engineStatus, { appUpdate: res });
    }
    renderEngineView();
    if (res && res.ok) {
      if (res.hasUpdate) toast('客户端有新版本 v' + res.latestVersion);
      else if (res.message) toast(res.message);
      else toast('客户端已是最新版本');
    } else {
      toast((res && res.message) || '检查客户端更新失败', true);
    }
    return res;
  }

  function bindEngineEvents() {
    if (!els.btnEngineCheck) return;
    els.btnEngineCheck.addEventListener('click', () => checkEngineUpdate(true));
    if (els.btnEngineGoNet) {
      els.btnEngineGoNet.addEventListener('click', () => {
        openSettings(false);
        setSettingsSection('network');
      });
    }
    els.btnEngineUpgrade.addEventListener('click', () => startEngineUpgrade());
    els.btnEngineCancel.addEventListener('click', () => cancelEngineAction());
    els.btnEngineCancelImport.addEventListener('click', () => cancelEngineAction());
    els.btnEngineImportZip.addEventListener('click', () => importEngineZipFile());
    els.btnEngineOpenDir.addEventListener('click', () => api.engine.openDir());
    els.btnEngineOpenBackups.addEventListener('click', () => api.engine.openBackupsDir());
    els.btnAppUpdateCheck.addEventListener('click', () => checkAppUpdateAction());
    els.btnAppUpdateOpen.addEventListener('click', () => {
      const url = els.btnAppUpdateOpen.dataset.url || '';
      if (url) api.openExternal(url);
    });
    if (els.btnAboutEngineUpdate) {
      els.btnAboutEngineUpdate.addEventListener('click', () => {
        setSettingsSection('engine');
        refreshEngineStatus();
      });
    }
    els.engineBackupList.addEventListener('click', async (e) => {
      if (engineActionBusy) return;
      const confirmBtn = e.target.closest('[data-eng-rb-confirm]');
      const cancelBtn = e.target.closest('[data-eng-rb-cancel]');
      const rbBtn = e.target.closest('[data-eng-rb]');
      if (cancelBtn) {
        enginePendingRollback = '';
        renderEngineView();
        return;
      }
      if (rbBtn) {
        enginePendingRollback = rbBtn.dataset.engRb || '';
        renderEngineView();
        return;
      }
      if (confirmBtn) {
        const id = confirmBtn.dataset.engRbConfirm || '';
        enginePendingRollback = '';
        if (id) await doEngineRollback(id);
      }
    });
  }


    // 切片自己的 DOM 事件绑定与初始状态（v4.8.0 P4a：从 app.js bindEvents/init 移入）
    bindEngineEvents();
    if (api.engine && typeof api.engine.onProgress === 'function') {
      api.engine.onProgress((evt) => handleEngineProgress(evt));
    }
    refreshEngineStatus();

    return {
      refreshEngineStatus,
      handleEngineProgress,
      renderEngineView,
      checkEngineUpdate,
      startEngineUpgrade,
      cancelEngineAction,
      importEngineZipFile,
      doEngineRollback,
      checkAppUpdateAction
    };
  });
})();
