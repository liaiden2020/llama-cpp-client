'use strict';

/**
 * skills:* IPC 适配层（v4.8.0 架构 P1b，自 main.js registerIpc 纯搬移）
 *   - 技能库单例懒建（userData/skills），首次调用时创建
 */

function registerSkillsIpc(ctx) {
  const { ipcMain, app } = ctx;

  let skillStore = null;
  function getSkillStore() {
    if (!skillStore) skillStore = ctx.createSkillStore({ userDataDir: app.getPath('userData') });
    return skillStore;
  }

  ipcMain.handle('skills:list', () => getSkillStore().listSkills());
  ipcMain.handle('skills:importUrl', async (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    return getSkillStore().installFromUrl(p.url, { category: p.category });
  });
  ipcMain.handle('skills:importText', async (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    return getSkillStore().installFromText(p.text, {
      category: p.category,
      sourceUrl: p.sourceUrl || '',
      author: p.author || '',
      license: p.license || ''
    });
  });
  ipcMain.handle('skills:remove', async (_e, id) => getSkillStore().remove(id));
}

module.exports = { registerSkillsIpc };
