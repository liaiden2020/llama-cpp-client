/* 首屏主题引导（第三轮 B · L4 防闪烁）
   在样式表解析前同步读取 preload 暴露的 window.launcher.themeBoot（主进程按 settings.theme + 系统外观解析好的结果），
   立刻写到 <html data-theme="light|dark">，避免第一帧先亮后暗。
   CSP 为 script-src 'self'（禁内联），所以必须独立成同源文件。 */
(function () {
  'use strict';
  var resolved = 'light';
  try {
    var boot = window.launcher && window.launcher.themeBoot;
    if (boot && boot.resolved === 'dark') resolved = 'dark';
  } catch (err) {
    /* 读不到就退回浅色：与 DEFAULT_SETTINGS.theme = 'light' 一致 */
  }
  document.documentElement.dataset.theme = resolved;
})();
