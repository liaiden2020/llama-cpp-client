(() => {
  'use strict';
  /**
   * v4.8.0 P7 一键备份 / 恢复切片（新增 feature，不改 settings.js 棘轮上限）。
   * 职责：
   *   - 设置 → 通用里的「一键备份与恢复」卡片：导出 zip、选择备份并预览、二次确认恢复
   *   - 导出前由渲染层收集 localStorage 的会话 / 自定义智能体 / 内置智能体调优，经 IPC 交给主进程写入备份包
   *   - 恢复成功后把主进程返回的会话/智能体数据写回 localStorage，并重新加载内存状态与视图
   *   - 日常存储位置不变（仍在 localStorage）
   */
  const LT = window.LT;
  if (!LT) throw new Error('kernel.js 必须在 features/backup.js 之前加载');

  const CONV_KEY = 'llamaLauncher.conversations.v2';
  const AGENTS_KEY = 'llamaLauncher.agents.v3';
  const OVERRIDES_KEY = 'llamaLauncher.agentOverrides.v1';

  LT.registerFeature('backup', function initBackup(ctx) {
    const api = ctx.api;
    const toast = ctx.toast;
    if (!api || !api.backup) return {};

    const byId = (id) => document.getElementById(id);
    const toggleSecrets = byId('toggleBackupSecrets');
    const btnExport = byId('btnBackupExport');
    const btnImport = byId('btnBackupImport');
    const statusEl = byId('backupStatus');
    const previewBox = byId('backupPreview');
    const previewTitle = byId('backupPreviewTitle');
    const previewMeta = byId('backupPreviewMeta');
    const previewList = byId('backupPreviewList');
    const btnConfirm = byId('btnBackupConfirm');
    const btnCancel = byId('btnBackupCancel');

    let busy = false;
    let pendingImportPath = '';

    function setBusy(next) {
      busy = !!next;
      for (const b of [btnExport, btnImport, btnConfirm, btnCancel, toggleSecrets]) {
        if (b) b.disabled = busy;
      }
    }

    function setStatus(text, isError) {
      if (!statusEl) return;
      statusEl.textContent = text || '';
      statusEl.hidden = !text;
      statusEl.classList.toggle('is-err', !!isError);
    }

    function errMessage(res, fallback) {
      return (res && res.error && res.error.message) || (res && res.message) || fallback || '未知错误';
    }

    function fmtSize(n) {
      const v = Number(n) || 0;
      if (v >= 1024 * 1024) return `${(v / 1024 / 1024).toFixed(2)} MB`;
      if (v >= 1024) return `${(v / 1024).toFixed(1)} KB`;
      return `${v} B`;
    }

    function fmtTime(iso) {
      if (!iso) return '—';
      try {
        const d = new Date(iso);
        if (Number.isNaN(d.getTime())) return '—';
        const p = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
      } catch {
        return '—';
      }
    }

    function readLocalJsonStrict(key, fallback) {
      let raw;
      try {
        raw = localStorage.getItem(key);
      } catch {
        throw new Error('无法读取浏览器本地存储');
      }
      if (!raw) return fallback;
      try {
        return JSON.parse(raw);
      } catch {
        throw new Error(`本地数据 ${key} 不是合法 JSON，已取消导出以避免备份损坏`);
      }
    }

    function collectRendererData() {
      return {
        conversations: readLocalJsonStrict(CONV_KEY, []),
        agents: readLocalJsonStrict(AGENTS_KEY, []),
        agentOverrides: readLocalJsonStrict(OVERRIDES_KEY, {})
      };
    }

    function hidePreview() {
      pendingImportPath = '';
      if (previewBox) previewBox.hidden = true;
      if (previewList) previewList.textContent = '';
    }

    function renderPreview(preview) {
      if (!preview || !previewBox) return;
      pendingImportPath = '';
      previewTitle.textContent = `备份预览 · ${preview.fileName || '备份包'}`;
      previewMeta.textContent =
        `由 v${preview.appVersion || '未知版本'} 于 ${fmtTime(preview.createdAt)} 创建 · ` +
        (preview.includeSecrets ? '包含 HF Token / 代理设置明文' : '不含 HF Token / 代理设置');
      previewList.textContent = '';
      for (const item of preview.items || []) {
        const row = document.createElement('div');
        row.className = 'about-row';
        row.dataset.backupItem = item.file || '';
        const k = document.createElement('span');
        k.className = 'about-k';
        k.textContent = item.label || item.file || '';
        const v = document.createElement('span');
        v.className = 'about-v';
        let suffix = '';
        if (item.exists === true) suffix = ' · 将覆盖现有文件';
        else if (item.exists === false) suffix = ' · 本机尚无，将新建';
        v.textContent = `${item.detail || ''}${suffix}`;
        row.append(k, v);
        previewList.append(row);
      }
      for (const w of preview.warnings || []) {
        const tip = document.createElement('div');
        tip.className = 'field-tip';
        tip.dataset.backupWarning = '1';
        tip.textContent = `提示：${w}`;
        previewList.append(tip);
      }
      previewBox.hidden = false;
    }

    async function onExport() {
      if (busy) return;
      setBusy(true);
      hidePreview();
      setStatus('正在选择备份保存位置…', false);
      try {
        const destPath = await api.backup.pickExportPath();
        if (!destPath) {
          setStatus('', false);
          return;
        }
        let rendererData;
        try {
          rendererData = collectRendererData();
        } catch (err) {
          setStatus(err.message || String(err), true);
          return;
        }
        setStatus('正在写入备份…', false);
        const res = await api.backup.export({
          destPath,
          includeSecrets: !!(toggleSecrets && toggleSecrets.checked),
          rendererData
        });
        if (!res || !res.ok) {
          setStatus(`导出失败：${errMessage(res, '导出失败')}`, true);
          return;
        }
        const c = res.counts || {};
        setStatus(
          `已导出：${res.path}（${fmtSize(res.size)}，${res.files} 个条目 · ${c.conversations || 0} 个会话 / ${c.agents || 0} 个自定义智能体 / ${c.skills || 0} 个技能 / 账本操作 ${c.ledgerOperations || 0} 条${res.includeSecrets ? ' · 含密钥明文，请妥善保管' : ' · 不含密钥'}）`,
          false
        );
        toast('备份已导出');
      } catch (err) {
        setStatus(`导出失败：${(err && err.message) || err}`, true);
      } finally {
        setBusy(false);
      }
    }

    async function onPickImport() {
      if (busy) return;
      setBusy(true);
      hidePreview();
      setStatus('正在选择备份包…', false);
      try {
        const filePath = await api.backup.pickImportPath();
        if (!filePath) {
          setStatus('', false);
          return;
        }
        setStatus('正在校验备份包（manifest / 校验和 / 版本）…', false);
        const res = await api.backup.importPreview(filePath);
        if (!res || !res.ok) {
          setStatus(`无法恢复：${errMessage(res, '备份包校验失败')}（未修改任何文件）`, true);
          return;
        }
        setStatus('', false);
        renderPreview(res.preview);
        pendingImportPath = filePath;
      } catch (err) {
        setStatus(`无法恢复：${(err && err.message) || err}`, true);
      } finally {
        setBusy(false);
      }
    }

    async function reloadRendererState(res) {
      const rd = res.rendererData;
      const writeErrors = [];
      if (rd) {
        const pairs = [
          [CONV_KEY, rd.conversations],
          [AGENTS_KEY, rd.agents],
          [OVERRIDES_KEY, rd.agentOverrides]
        ];
        for (const [key, value] of pairs) {
          try {
            localStorage.setItem(key, JSON.stringify(value));
          } catch (err) {
            writeErrors.push(`${key}: ${(err && err.message) || err}`);
          }
        }
      }
      try {
        if (typeof ctx.loadInstalledSkills === 'function') await ctx.loadInstalledSkills();
      } catch {
        /* 技能列表重载失败不阻塞恢复结果 */
      }
      try {
        if (typeof ctx.loadConversations === 'function') ctx.loadConversations();
        if (typeof ctx.loadCustomAgents === 'function') ctx.loadCustomAgents();
        if (ctx.state) {
          ctx.state.activeId = '';
          ctx.state.activeAgentId = 'general';
        }
        if (typeof ctx.renderConversations === 'function') ctx.renderConversations();
        if (typeof ctx.renderAgentLists === 'function') ctx.renderAgentLists();
        if (typeof ctx.renderAgentsView === 'function') ctx.renderAgentsView();
        if (typeof ctx.renderAgentChrome === 'function') ctx.renderAgentChrome();
        if (typeof ctx.renderMessages === 'function') ctx.renderMessages();
        if (typeof ctx.updateComposer === 'function') ctx.updateComposer();
      } catch (err) {
        writeErrors.push(`界面刷新: ${(err && err.message) || err}`);
      }
      try {
        const fresh = await api.info();
        if (fresh && typeof ctx.applyInfo === 'function') ctx.applyInfo(fresh);
      } catch {
        /* 信息刷新失败不影响恢复结果 */
      }
      return writeErrors;
    }

    async function onConfirmImport() {
      if (busy || !pendingImportPath) return;
      const filePath = pendingImportPath;
      setBusy(true);
      setStatus('正在恢复：设置 / 技能 / 账本 / 会话与智能体…', false);
      try {
        const res = await api.backup.import(filePath, { confirm: true });
        if (!res || !res.ok) {
          setStatus(`恢复失败：${errMessage(res, '恢复失败')}`, true);
          return;
        }
        const writeErrors = await reloadRendererState(res);
        const c = res.summary || {};
        const parts = [
          `设置已恢复`,
          `技能 ${c.skills || 0} 个`,
          res.ledgerRestored ? `账本操作 ${c.ledgerOperations || 0} 条` : '账本未改动',
          `会话 ${c.conversations || 0} 个`,
          `自定义智能体 ${c.agents || 0} 个`
        ];
        if (res.archiveRestored) parts.push(`归档文件 ${res.archiveRestored} 个`);
        if (res.serviceRestarting) parts.push('服务正在重启以应用新设置');
        const allWarnings = (res.warnings || []).concat(writeErrors.length ? [`浏览器存储写入失败：${writeErrors.join('；')}`] : []);
        hidePreview();
        setStatus(
          `恢复完成：${parts.join(' · ')}。${allWarnings.length ? ` ${allWarnings.join('；')}` : ''}`,
          writeErrors.length > 0
        );
        toast(writeErrors.length ? '备份已恢复（部分数据写入失败）' : '备份恢复完成');
      } catch (err) {
        setStatus(`恢复失败：${(err && err.message) || err}`, true);
      } finally {
        setBusy(false);
      }
    }

    if (btnExport) btnExport.addEventListener('click', onExport);
    if (btnImport) btnImport.addEventListener('click', onPickImport);
    if (btnConfirm) btnConfirm.addEventListener('click', onConfirmImport);
    if (btnCancel) {
      btnCancel.addEventListener('click', () => {
        if (busy) return;
        hidePreview();
        setStatus('', false);
      });
    }

    return {
      collectRendererData,
      reloadRendererState,
      // 测试辅助
      _state: () => ({ busy, pendingImportPath, previewOpen: !!(previewBox && !previewBox.hidden) })
    };
  });
})();
