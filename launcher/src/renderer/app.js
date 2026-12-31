(() => {
  'use strict';
  /**
   * v4.8.0 P5：应用 bootstrap（目标 ≤600 行）。
   * 渲染层主逻辑已迁入 features/*.js：chat.js 持有核心会话/流式/模型运行时，
   * 其余切片在 LT.start 时按 index.html 加载顺序初始化；DOMContentLoaded 后触发 chat.init()。
   */
  const LT = window.LT;
  if (!LT) throw new Error('kernel.js 必须在 app.js 之前加载');
  LT.start(LT.runtime('app'));
  window.addEventListener('DOMContentLoaded', () => LT.call('chat.init'));
})();
