/*
 * Llama 启动台 · browser-command.js
 * 网页助手（browser-pilot）的确定性指令解析（不调用模型、不依赖 DOM）：
 *   - 文本含 http(s):// URL        → { kind:'open', url }
 *   - 「重新观察 / 刷新页面 …」     → { kind:'observe' }
 *   - 「提交表单」开头 + 键值行块   → { kind:'submit', args }（交给 browser-submit 审批门禁）
 *   - 解析失败                      → { kind:'submit-invalid', error }
 *   - 其他                          → { kind:'help' }
 * 浏览器挂到 window.BrowserCommand；Node 可 require 做单测（与 prompt-studio.js 同构）。
 */
(function (global) {
  'use strict';

  const NODE_ROLE_LABELS = {
    button: '按钮',
    textbox: '输入框',
    combobox: '下拉框',
    link: '链接',
    heading: '标题',
    tab: '标签页'
  };

  function roleLabelOf(role) {
    return NODE_ROLE_LABELS[role] || String(role || '元素');
  }

  const URL_RE = /https?:\/\/[^\s<>"'`）)】\]，,。；;]+/i;
  const OBSERVE_RE = /重新观察|再观察|刷新页面|刷新一下|重新读取|更新页面|重新采集/;

  const MAX_FIELDS = 10;
  const MAX_URL_LEN = 2048;
  const MAX_FIELD_VALUE_LEN = 2000;
  const MAX_NAME_LEN = 80;
  const MAX_MARKER_LEN = 120;
  const MIN_WAIT_MS = 500;
  const MAX_WAIT_MS = 10000;

  function cleanUrl(raw) {
    let s = String(raw || '').trim();
    // 去掉末尾常见的句读符号（中文标点已被 URL_RE 排除）
    s = s.replace(/[.,;:!?]+$/g, '');
    return s;
  }

  function isValidHttpUrl(s) {
    if (!s || s.length > MAX_URL_LEN) return false;
    try {
      const u = new URL(s);
      return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname && !u.username && !u.password;
    } catch {
      return false;
    }
  }

  function parseSubmitBlock(raw) {
    const lines = String(raw || '')
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length || lines[0] !== '提交表单') {
      return { kind: 'submit-invalid', error: '首行应为单独的「提交表单」' };
    }
    if (lines.length === 1) {
      // 只发「提交表单」：视为查看模板，不当作错误
      return { kind: 'help' };
    }
    const args = { url: '', fields: [], submit: null, expect: {} };
    const reconcile = {};
    let hasReconcilePart = false;
    let waitMs;
    const seenLabels = new Set();
    const fail = (msg) => ({ kind: 'submit-invalid', error: msg });

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      const lineNo = i + 1;
      const m = /^([^:：]+)[:：]\s*(.*)$/.exec(line);
      if (!m) return fail(`第 ${lineNo} 行格式应为「键: 值」`);
      const key = m[1].trim();
      const val = m[2].trim();
      if (key === '页面') {
        if (args.url) return fail(`第 ${lineNo} 行：「页面」只允许出现一次`);
        if (!isValidHttpUrl(cleanUrl(val))) return fail(`第 ${lineNo} 行：「页面」需为 http:// 或 https:// 网址（不含账号密码，≤${MAX_URL_LEN} 字符）`);
        args.url = cleanUrl(val);
      } else if (key === '字段' || key === '下拉') {
        const idx = val.indexOf('=');
        if (idx <= 0) return fail(`第 ${lineNo} 行：「${key}」格式应为 标签 = 值`);
        const label = val.slice(0, idx).trim();
        const value = val.slice(idx + 1).trim();
        if (!label) return fail(`第 ${lineNo} 行：字段标签不能为空`);
        if (label.length > MAX_NAME_LEN) return fail(`第 ${lineNo} 行：字段标签不能超过 ${MAX_NAME_LEN} 字符`);
        if (value.length > MAX_FIELD_VALUE_LEN) return fail(`第 ${lineNo} 行：字段值不能超过 ${MAX_FIELD_VALUE_LEN} 字符`);
        const role = key === '下拉' ? 'combobox' : 'textbox';
        const dupKey = `${role}|${label}`;
        if (seenLabels.has(dupKey)) return fail(`第 ${lineNo} 行：字段「${label}」重复`);
        seenLabels.add(dupKey);
        args.fields.push({ target: { role, name: label }, value });
        if (args.fields.length > MAX_FIELDS) return fail(`字段最多 ${MAX_FIELDS} 个`);
      } else if (key === '按钮') {
        if (args.submit) return fail(`第 ${lineNo} 行：「按钮」只允许出现一次`);
        if (!val) return fail(`第 ${lineNo} 行：按钮名称不能为空`);
        if (val.length > MAX_NAME_LEN) return fail(`第 ${lineNo} 行：按钮名称不能超过 ${MAX_NAME_LEN} 字符`);
        args.submit = { role: 'button', name: val };
      } else if (key === '成功标记') {
        if (!val) return fail(`第 ${lineNo} 行：成功标记不能为空`);
        if (val.length > MAX_MARKER_LEN) return fail(`第 ${lineNo} 行：成功标记不能超过 ${MAX_MARKER_LEN} 字符`);
        args.expect.text = val;
      } else if (key === '成功地址') {
        if (!val) return fail(`第 ${lineNo} 行：成功地址不能为空`);
        if (val.length > MAX_MARKER_LEN) return fail(`第 ${lineNo} 行：成功地址不能超过 ${MAX_MARKER_LEN} 字符`);
        args.expect.urlIncludes = val;
      } else if (key === '等待毫秒') {
        const n = Number(val);
        if (!Number.isInteger(n) || n < MIN_WAIT_MS || n > MAX_WAIT_MS) return fail(`第 ${lineNo} 行：等待毫秒需为 ${MIN_WAIT_MS}–${MAX_WAIT_MS} 的整数`);
        waitMs = n;
      } else if (key === '对账页') {
        if (reconcile.url) return fail(`第 ${lineNo} 行：「对账页」只允许出现一次`);
        if (!isValidHttpUrl(cleanUrl(val))) return fail(`第 ${lineNo} 行：「对账页」需为 http:// 或 https:// 网址`);
        reconcile.url = cleanUrl(val);
        hasReconcilePart = true;
      } else if (key === '对账标记') {
        if (!val) return fail(`第 ${lineNo} 行：对账标记不能为空`);
        if (val.length > MAX_MARKER_LEN) return fail(`第 ${lineNo} 行：对账标记不能超过 ${MAX_MARKER_LEN} 字符`);
        reconcile.text = val;
        hasReconcilePart = true;
      } else if (key === '对账地址') {
        if (!val) return fail(`第 ${lineNo} 行：对账地址不能为空`);
        if (val.length > MAX_MARKER_LEN) return fail(`第 ${lineNo} 行：对账地址不能超过 ${MAX_MARKER_LEN} 字符`);
        reconcile.urlIncludes = val;
        hasReconcilePart = true;
      } else {
        return fail(`第 ${lineNo} 行：未知键「${key}」`);
      }
    }

    if (!args.url) return fail('缺少「页面: 网址」');
    if (!args.submit) return fail('缺少「按钮: 名称」');
    if (!args.expect.text && !args.expect.urlIncludes) return fail('至少需要「成功标记: 文字」或「成功地址: 片段」之一');
    if (hasReconcilePart) {
      if (!reconcile.url) return fail('设置了「对账标记 / 对账地址」时必须同时提供「对账页: 网址」');
      if (!reconcile.text && !reconcile.urlIncludes) return fail('提供了「对账页」时还需「对账标记」或「对账地址」');
      args.reconcile = reconcile;
    }
    if (waitMs !== undefined) args.waitMs = waitMs;
    return { kind: 'submit', args };
  }

  /**
   * 解析用户输入：
   *   { kind:'open', url } / { kind:'observe' } / { kind:'submit', args }
   *   / { kind:'submit-invalid', error } / { kind:'help' }
   */
  function parseBrowserCommand(text) {
    const raw = String(text == null ? '' : text).replace(/\r\n/g, '\n').trim();
    if (!raw) return { kind: 'help' };
    const firstLine = raw.split('\n').map((l) => l.trim()).filter(Boolean)[0] || '';
    if (firstLine === '提交表单' || firstLine.startsWith('提交表单')) {
      return parseSubmitBlock(raw);
    }
    const um = URL_RE.exec(raw);
    if (um) {
      const url = cleanUrl(um[0]);
      if (!isValidHttpUrl(url)) {
        return { kind: 'submit-invalid', error: '网址仅支持 http:// 或 https://，且不能包含账号密码' };
      }
      return { kind: 'open', url };
    }
    if (OBSERVE_RE.test(raw)) return { kind: 'observe' };
    if (/\b[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
      return { kind: 'submit-invalid', error: '网址仅支持 http:// 或 https://，且不能包含账号密码' };
    }
    return { kind: 'help' };
  }

  function formatSubmitHelp(error) {
    const lines = [];
    if (error) {
      lines.push(`**指令有误**：${error}`, '');
    }
    lines.push(
      '### 网页助手 · 你可以这样用',
      '',
      '- **自然语言搜索并总结**：`搜索 今天的 AI 新闻`、`帮我查一下 xx 是什么`（自动搜索 → 打开前几条结果 → 读正文 → 本机模型总结并附来源；模型未启动时展示搜索摘要与原文摘录）',
      '- **直接总结网页**：`总结 https://example.com`、`这个网页讲了什么 https://...`',
      '- **总结当前页**：`总结当前页面`；发送 `打开 https://example.com` 会先显示页面快照，再读取正文并总结/摘录',
      '- **页内检索**：`页面里有没有提到 退款`（读完后也可以直接追问，如 `它具体说了什么？`）',
      '- **提交表单（需要审批）**：使用下面的模板',
      '',
      '### 网页助手 · 提交表单模板',
      '',
      '把下面这段复制后改内容发送（首行单独一行「提交表单」，其余每行「键: 值」）：',
      '',
      '```',
      '提交表单',
      '页面: http://127.0.0.1:8000/form',
      '字段: 姓名 = 张三',
      '字段: 留言 = 你好',
      '按钮: 提交',
      '成功标记: 提交成功',
      '对账页: http://127.0.0.1:8000/status',
      '对账标记: 已收到 张三',
      '```',
      '',
      '规则：',
      '- `页面` 必填（http/https）；`字段` 可写多条（`下拉: 标签 = 值` 表示下拉框，最多 10 条）',
      '- `按钮` 必填（网页上的提交按钮文字）',
      '- `成功标记` 或 `成功地址` 至少写一条；`等待毫秒` 可选（500–10000，默认 5000）',
      '- `对账页` + `对账标记` 可选（写了对账依据，结果未知时可只读对账）',
      '',
      '只读快捷指令：`打开 <网址>` 读取页面快照与正文；`重新观察` 刷新当前页面快照；也可以用自然语言直接搜索、总结、检索页面内容或追问。',
      '',
      '安全说明：仅读取当前页面可见元素与可见正文，并在本机处理；不读取密码框、Cookie 或本地存储；页面内容不会上传。提交表单必须先审批，点击提交后不会自动重试。'
    );
    return lines.join('\n');
  }

  const BrowserCommand = {
    parseBrowserCommand,
    formatSubmitHelp,
    roleLabelOf,
    NODE_ROLE_LABELS
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = BrowserCommand;
  else global.BrowserCommand = BrowserCommand;
})(typeof window !== 'undefined' ? window : globalThis);