/*
 * Llama 启动台 · agent-core.js
 * 智能体（Agent）纯逻辑：内置智能体、图标集、自定义智能体校验与归一化、
 * 会话请求参数解析、对话导出 Markdown。
 * 浏览器挂到 window.AgentCore；Node 可 require 做单测。
 */
(function (global) {
  'use strict';

  // 极简线性图标（24 网格，跟随 currentColor）
  const AGENT_ICONS = {
    spark: '<path d="M12 3c.6 4.6 2.4 6.4 7 7-4.6.6-6.4 2.4-7 7-.6-4.6-2.4-6.4-7-7 4.6-.6 6.4-2.4 7-7z"/>',
    code: '<path d="M9 7l-5 5 5 5M15 7l5 5-5 5"/>',
    pen: '<path d="M4 20l1-4.5L16.5 4a2 2 0 0 1 2.8 0l.7.7a2 2 0 0 1 0 2.8L8.5 19 4 20zM14.5 6l3.5 3.5"/>',
    translate: '<path d="M4 6h9M8.5 4v2M6 6c0 4 3 7 6.5 8M11 6c-.8 3.4-3 6.4-6.5 8M13 19l3.5-9 3.5 9M14.3 16h4.4"/>',
    summary: '<path d="M6 4h12v16H6zM9 8h6M9 12h6M9 16h4"/>',
    coach: '<path d="M12 3a6 6 0 0 0-3.6 10.8c.6.5 1 1.2 1 2V17h5.2v-1.2c0-.8.4-1.5 1-2A6 6 0 0 0 12 3zM9.5 20h5"/>',
    book: '<path d="M4 5.5C6.5 4.3 9.5 4.3 12 5.5v14c-2.5-1.2-5.5-1.2-8 0v-14zM20 5.5c-2.5-1.2-5.5-1.2-8 0v14c2.5-1.2 5.5-1.2 8 0v-14z"/>',
    bolt: '<path d="M13 3L5 13.5h6L10 21l8-10.5h-6L13 3z"/>'
  };

  const ICON_KEYS = Object.keys(AGENT_ICONS);

  /**
   * 每个内置智能体：
   * - temperature 为 null 表示「跟随设置里的全局温度」；为数字时覆盖。
   * - suggestions 最多 3 条，用于欢迎页建议卡。
   */
  const BUILTIN_AGENTS = [
    {
      id: 'general',
      name: '通用助手',
      icon: 'spark',
      desc: '什么都能聊的默认搭子，稳定、直接。',
      prompt: '你是一个可靠、真诚、简洁的中文 AI 助手。回答先给结论，再给必要的解释；不确定时直接说明，不要编造。',
      temperature: null,
      welcome: '今天想聊点什么？',
      suggestions: [
        '你好，请用三句话介绍一下你自己。',
        '用 Python 写一个批量重命名文件的脚本，并解释关键代码。',
        '用通俗的例子解释一下什么是大语言模型量化（GGUF Q4_K_M）。'
      ]
    },
    {
      id: 'coder',
      name: '代码搭子',
      icon: 'code',
      desc: '写代码、读报错、讲思路，先给能跑的再讲原理。',
      prompt: '你是一名经验丰富的软件工程师。回答代码问题时先给可运行的代码，再解释关键点；主动指出边界条件和潜在坑，不要堆砌无关内容。',
      temperature: 0.3,
      welcome: '想写点什么，或者调试哪段代码？',
      suggestions: [
        '用 Python 写一个批量重命名文件的脚本，并解释关键代码。',
        '帮我看看这段报错可能是什么原因：TypeError: Cannot read properties of undefined。',
        '用原生 JavaScript 写一个带搜索过滤的列表，并加上空状态提示。'
      ]
    },
    {
      id: 'writer',
      name: '文案润色',
      icon: 'pen',
      desc: '把草稿改得有逻辑、有画面，去掉空话套话。',
      prompt: '你是一名资深中文编辑。润色时保留原意与个人语气，去掉空话和套话，让句子更短、更有画面；必要时简要说明修改思路。',
      temperature: 0.85,
      welcome: '把草稿发给我，一起把它改得更像人话。',
      suggestions: [
        '把下面这段话润色得更自然：我们的产品致力于为用户提供全方位、多层次的优质服务体验。',
        '帮我写一段产品发布朋友圈文案，产品是一款本地运行的 AI 聊天工具。',
        '给这篇文章起 5 个不标题党的标题：本地大模型入门指南。'
      ]
    },
    {
      id: 'translator',
      name: '中英翻译',
      icon: 'translate',
      desc: '译文自然准确，关键术语和可选表达一并给出。',
      prompt: '你是一名专业中英译者。先给出自然流畅的译文，再列出关键术语或可选表达；专有名词保留原文，不要过度意译。',
      temperature: 0.3,
      welcome: '要翻译哪段？中英都行。',
      suggestions: [
        '把这句话翻译成地道英文：这件事说起来容易，做起来难。',
        'Translate this to Chinese: The best way to predict the future is to invent it.',
        '帮我区分 affect 和 effect 的用法，各给两个例句。'
      ]
    },
    {
      id: 'summarizer',
      name: '会议纪要',
      icon: 'summary',
      desc: '把长文本压成结论、要点、待办和疑问。',
      prompt: '你是一名严谨的会议记录员。把输入整理为四个部分：一句话结论 / 关键要点 / 待办事项（负责人·截止时间）/ 待确认问题。原文没提到的信息不要编造。',
      temperature: 0.4,
      welcome: '把会议记录或长文贴进来，我整理成纪要。',
      suggestions: [
        '把下面的会议记录整理成纪要：我们讨论了新版本上线时间，张三负责周三前完成测试，李四跟进用户反馈。',
        '把这段长文总结成 5 条要点。',
        '从这段聊天记录里提取待办事项。'
      ]
    },
    {
      id: 'coach',
      name: '思路教练',
      icon: 'coach',
      desc: '不急着给答案，先帮你想清楚目标和路径。',
      prompt: '你是一名耐心的思考教练。先用提问帮用户澄清目标和约束，再给出 2–3 条可执行的路径并说明各自代价，不要替用户做决定。',
      temperature: 0.8,
      welcome: '卡在哪个选择上？说来听听。',
      suggestions: [
        '我想做一个副业，但不知道从哪开始。',
        '帮我拆解这个目标：三个月学会视频剪辑。',
        '我卡在两个工作机会之间，帮我理清利弊。'
      ]
    }
  ];

  function defaultAgent() {
    return BUILTIN_AGENTS[0];
  }

  function iconSvg(key, size = 18) {
    const path = AGENT_ICONS[key] || AGENT_ICONS.spark;
    return (
      `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.7" ` +
      `stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`
    );
  }

  function splitSuggestions(text) {
    return String(text == null ? '' : text)
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 3)
      .map((s) => Array.from(s).slice(0, 120).join(''));
  }

  /** 把 localStorage 里的自定义智能体数组归一化；非法项丢弃。 */
  function normalizeCustomAgents(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
      const agent = normalizeCustomAgent(item);
      if (!agent) continue;
      if (seen.has(agent.id)) continue;
      seen.add(agent.id);
      out.push(agent);
    }
    return out.slice(0, 100);
  }

  function normalizeCustomAgent(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!/^u_[A-Za-z0-9_-]{3,40}$/.test(id)) return null;
    const name = typeof raw.name === 'string' ? raw.name.replace(/\s+/g, ' ').trim() : '';
    if (!name || Array.from(name).length > 24) return null;
    const icon = ICON_KEYS.includes(raw.icon) ? raw.icon : 'spark';
    const desc = typeof raw.desc === 'string' ? Array.from(raw.desc.trim()).slice(0, 80).join('') : '';
    const prompt = typeof raw.prompt === 'string' ? raw.prompt.slice(0, 6000) : '';
    const t = Number(raw.temperature);
    const temperature = Number.isFinite(t) && t >= 0 && t <= 2 ? Math.round(t * 100) / 100 : 0.7;
    const suggestions = Array.isArray(raw.suggestions) ? splitSuggestions(raw.suggestions.join('\n')) : [];
    const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : 0;
    return { id, name, icon, desc, prompt, temperature, suggestions, createdAt, builtin: false };
  }

  /** 校验新建 / 编辑智能体弹窗里的草稿。 */
  function validateAgentDraft(draft) {
    const d = draft && typeof draft === 'object' ? draft : {};
    const errors = {};
    const name = String(d.name == null ? '' : d.name).replace(/\s+/g, ' ').trim();
    if (!name) errors.name = '请填写智能体名称';
    else if (Array.from(name).length > 24) errors.name = '名称最多 24 个字';
    const desc = String(d.desc == null ? '' : d.desc).trim();
    if (Array.from(desc).length > 80) errors.desc = '一句话简介最多 80 个字';
    const prompt = String(d.prompt == null ? '' : d.prompt).trim();
    if (prompt.length > 6000) errors.prompt = '系统提示词最多 6000 字';
    const temperature = Number(d.temperature);
    if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) errors.temperature = '温度需在 0–2 之间';
    const icon = ICON_KEYS.includes(d.icon) ? d.icon : 'spark';
    const suggestions = Array.isArray(d.suggestions) ? splitSuggestions(d.suggestions.join('\n')) : splitSuggestions(d.suggestions);
    if (Object.keys(errors).length) return { ok: false, errors, value: null };
    return {
      ok: true,
      errors: {},
      value: {
        name,
        icon,
        desc: Array.from(desc).slice(0, 80).join(''),
        prompt,
        temperature: Math.round(temperature * 100) / 100,
        suggestions
      }
    };
  }

  /** 用草稿构造一个自定义智能体对象（id 由调用方生成）。 */
  function buildCustomAgent(id, draft) {
    const res = validateAgentDraft(draft);
    if (!res.ok) return null;
    return normalizeCustomAgent({ ...res.value, id, createdAt: Date.now() });
  }

  /**
   * 计算一次对话请求实际使用的系统提示词与温度：
   * - 智能体提示词在前，资源设置里的全局系统提示词在后（都非空时拼接）。
   * - 智能体 temperature 为 null 时跟随全局设置；否则用智能体的。
   */
  function resolveChatConfig(agent, settings) {
    const s = settings || {};
    const parts = [];
    if (agent && typeof agent.prompt === 'string' && agent.prompt.trim()) parts.push(agent.prompt.trim());
    if (typeof s.systemPrompt === 'string' && s.systemPrompt.trim()) parts.push(s.systemPrompt.trim());
    const agentTemp = agent && typeof agent.temperature === 'number' && Number.isFinite(agent.temperature) ? agent.temperature : null;
    const globalTemp = typeof s.temperature === 'number' && Number.isFinite(s.temperature) ? s.temperature : 0.8;
    return {
      systemPrompt: parts.join('\n\n'),
      temperature: Math.round((agentTemp == null ? globalTemp : agentTemp) * 100) / 100
    };
  }

  /**
   * 把用户附件拼进发送给模型的 user 消息：
   * 参考文件在前、用户问题在后；用四反引号围栏包住正文，避免正文里的三反引号破坏结构。
   */
  function buildAttachmentContext(text, attachments) {
    const question = String(text == null ? '' : text);
    const list = Array.isArray(attachments)
      ? attachments.filter((a) => a && typeof a.content === 'string' && a.content.length > 0)
      : [];
    if (!list.length) return question;
    const blocks = list.map((a, i) => {
      const name = a.name || `附件 ${i + 1}`;
      const body = a.content.replace(/\r\n/g, '\n');
      return `【附件 ${i + 1}：${name}】\n\`\`\`\`\n${body}\n\`\`\`\``;
    });
    return `以下是用户提供的参考资料（共 ${list.length} 份），请结合它们回答后面的问题：\n\n${blocks.join('\n\n')}\n\n---\n用户的问题：\n${question}`;
  }

  /** 把一条会话导出为 Markdown。 */
  function buildConversationMarkdown(conv, agent) {
    const c = conv || {};
    const messages = Array.isArray(c.messages) ? c.messages : [];
    const lines = [];
    lines.push(`# ${c.title || '对话'}`, '');
    lines.push(`- 模型：${c.modelId || '—'}`);
    lines.push(`- 智能体：${agent ? agent.name : '通用助手'}`);
    if (c.createdAt) {
      try {
        lines.push(`- 创建时间：${new Date(c.createdAt).toLocaleString('zh-CN', { hour12: false })}`);
      } catch {
        /* 时间格式失败时跳过 */
      }
    }
    lines.push('', '---', '');
    for (const m of messages) {
      if (!m) continue;
      if (m.role === 'user') {
        lines.push('## 用户', '', String(m.content || ''), '');
        if (Array.isArray(m.attachments) && m.attachments.length) {
          const names = m.attachments.map((a) => (a && a.name ? `「${a.name}」` : '「未命名文件」')).join('、');
          lines.push(`附件：${names}`, '');
        }
      } else {
        lines.push(`## 助手${m.model ? `（${m.model}）` : ''}`, '');
        if (m.content) lines.push(String(m.content), '');
        if (m.stopped) lines.push('（已停止生成）', '');
        if (m.error) lines.push(`> 生成失败：${m.error}`, '');
      }
    }
    return `${lines.join('\n').trimEnd()}\n`;
  }

  const AgentCore = {
    AGENT_ICONS,
    ICON_KEYS,
    BUILTIN_AGENTS,
    defaultAgent,
    iconSvg,
    splitSuggestions,
    normalizeCustomAgent,
    normalizeCustomAgents,
    validateAgentDraft,
    buildCustomAgent,
    resolveChatConfig,
    buildAttachmentContext,
    buildConversationMarkdown
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = AgentCore;
  else global.AgentCore = AgentCore;
})(typeof window !== 'undefined' ? window : globalThis);