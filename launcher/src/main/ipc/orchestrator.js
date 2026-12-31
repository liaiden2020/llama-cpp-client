'use strict';

/**
 * orchestrator:* Agent 工具编排 IPC 适配层（v4.8.0 架构 P1b，自 main.js registerIpc 纯搬移）
 *   - v4.7.0 P0-①：只读工具统一经编排账本（plan → execute → verified）
 *   - v4.7.0 P0-②：写工具审批门禁（planWrite → awaiting-approval → decideApproval → execute）
 *   - v4.7.0 P1-A：恢复入口（账本权威的待处理列表 / 手动对账 / 交人工）
 *   - 编排层不可用时一律 unavailable，调用方 fail-closed。
 */

function registerOrchestratorIpc(ctx) {
  const { ipcMain, getOrchestratorService } = ctx;

  const unavailable = (err) => {
    const code = (err && err.code) || 'ORCHESTRATOR_UNAVAILABLE';
    return { ok: false, status: 'unavailable', code, error: { code, message: (err && err.message) || '编排层不可用' } };
  };

  ipcMain.handle('orchestrator:runRead', async (_e, payload) => {
    try {
      return await getOrchestratorService().runReadTool(payload || {});
    } catch (err) {
      return unavailable(err);
    }
  });
  ipcMain.handle('orchestrator:status', () => {
    try {
      return getOrchestratorService().getStatus();
    } catch (err) {
      return unavailable(err);
    }
  });
  ipcMain.handle('orchestrator:listToolDefinitions', () => {
    try {
      return getOrchestratorService().listToolDefinitions();
    } catch (err) {
      return unavailable(err);
    }
  });
  // v4.7.0 P0-②：写工具没有直连 IPC 兜底：编排层不可用时一律 unavailable，调用方 fail-closed。
  ipcMain.handle('orchestrator:planWrite', (_e, payload) => {
    try {
      return getOrchestratorService().planWriteTool(payload || {});
    } catch (err) {
      return unavailable(err);
    }
  });
  ipcMain.handle('orchestrator:decideApproval', async (_e, payload) => {
    try {
      return await getOrchestratorService().decideApproval(payload || {});
    } catch (err) {
      return unavailable(err);
    }
  });
  ipcMain.handle('orchestrator:operationState', (_e, payload) => {
    try {
      const operationId = typeof payload === 'string' ? payload : payload && payload.operationId;
      return getOrchestratorService().getOperationState(operationId);
    } catch (err) {
      return unavailable(err);
    }
  });
  // v4.7.0 P1-A：对账只对 ambiguous 生效并只调用工具只读 reconcile；交人工只对 ambiguous 生效；其余状态网关 fail-closed 拒绝。
  ipcMain.handle('orchestrator:recoveryList', () => {
    try {
      return getOrchestratorService().listRecoveryItems();
    } catch (err) {
      return unavailable(err);
    }
  });
  ipcMain.handle('orchestrator:reconcileOperation', async (_e, payload) => {
    try {
      const operationId = typeof payload === 'string' ? payload : payload && payload.operationId;
      return await getOrchestratorService().reconcileOperation(operationId);
    } catch (err) {
      return unavailable(err);
    }
  });
  ipcMain.handle('orchestrator:handoffOperation', (_e, payload) => {
    try {
      const operationId = typeof payload === 'string' ? payload : payload && payload.operationId;
      return getOrchestratorService().handoffOperation(operationId);
    } catch (err) {
      return unavailable(err);
    }
  });
}

module.exports = { registerOrchestratorIpc };
