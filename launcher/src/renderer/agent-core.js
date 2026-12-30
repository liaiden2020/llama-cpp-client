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
    bolt: '<path d="M13 3L5 13.5h6L10 21l8-10.5h-6L13 3z"/>',
    stethoscope: '<path d="M5 3v6a5 5 0 0 0 10 0V3"/><path d="M3 3h4M13 3h4"/><path d="M10 14v2a5 5 0 0 0 5 5 4 4 0 0 0 4-4v-2"/><circle cx="19" cy="13" r="2"/>',
    compass: '<path d="M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z"/><path d="M15.5 8.5l-2 5-5 2 2-5 5-2z"/>',
    grid: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/>',
    briefcase: '<rect x="3" y="7" width="18" height="13" rx="2.5"/><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 12h18"/>',
    check: '<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',
    wrench: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
    download: '<path d="M12 3v12M7 10l5 5 5-5"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>',
    wand: '<path d="M15 4V2M15 10V8M11 6H9M21 6h-2M18.5 3.5l1 1M18.5 8.5l1-1"/><path d="M13.5 7.5l3 3L5 22l-3-3L13.5 7.5z" transform="translate(-0.5,-1.5)"/><path d="M4 19l2 2"/>'
  };

  const ICON_KEYS = Object.keys(AGENT_ICONS);

  const AGENT_CATEGORIES = [
    { key: 'all', label: '全部智能体', shortLabel: '全部', desc: '浏览全部内置智能体与你的自定义助手', icon: 'grid' },
    { key: 'ops', label: '模型与工具', shortLabel: '模型工具', desc: '模型体检排错、HF 找模型下载、技能与工具管理（无需在线等待）', icon: 'wrench' },
    { key: 'office', label: '会议与办公', shortLabel: '会议办公', desc: '会议纪要、待办决议提炼、公文润色与多语翻译', icon: 'briefcase' },
    { key: 'dev', label: '编程开发', shortLabel: '编程开发', desc: '代码编写、代码评审、调试排错与技术方案设计', icon: 'code' },
    { key: 'study', label: '学习与效率', shortLabel: '学习效率', desc: '通用问答、学习辅导、思路教练与头脑风暴', icon: 'book' }
  ];

  // v3.5：聊天技能库的独立分类（不改变原有智能体类目，避免影响已保存自定义智能体与旧回归）
  const SKILL_CATEGORIES = [
    { key: 'all', label: '全部技能', shortLabel: '全部', desc: '浏览全部已安装聊天技能', icon: 'grid' },
    { key: 'office', label: '文档与办公', shortLabel: '文档办公', desc: 'Word / Excel / PPT / PDF、文档共创与内部沟通', icon: 'briefcase' },
    { key: 'dev', label: '编程开发', shortLabel: '编程开发', desc: '调试、TDD、需求澄清、实施计划、前端与 MCP 工程方法', icon: 'code' },
    { key: 'visual', label: '视觉设计', shortLabel: '视觉设计', desc: '海报视觉、品牌规范、主题配色与 Web 界面审查', icon: 'pen' },
    { key: 'study', label: '学习与效率', shortLabel: '学习效率', desc: '学习、写作与思考方法', icon: 'book' },
    { key: 'ops', label: '模型与工具', shortLabel: '模型工具', desc: '技能制作、模型体检与找模型', icon: 'wrench' }
  ];

  const CUSTOM_CATEGORY_KEYS = AGENT_CATEGORIES.filter((c) => c.key !== 'all').map((c) => c.key);
  const TOOL_IDS = ['model-doctor', 'hf-search', 'browser'];

  // 思考强度四档 + 跟随（v3.2 T1-1）：全局默认与智能体偏好共用同一套取值
  const THINKING_LEVELS = ['auto', 'off', 'low', 'medium', 'high'];
  const THINKING_LABELS = { auto: '跟随', off: '不思考', low: '低', medium: '中', high: '高' };
  const DEFAULT_THINKING_PROFILE = {
    kind: 'unknown',
    map: {},
    enabled: { auto: true, off: true, low: false, medium: false, high: false },
    supportsBudget: false,
    note: '未读取到模型模板能力，仅提供 跟随/不思考 两档'
  };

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
      category: 'study',
      tools: [],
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
      id: 'model-doctor',
      name: '模型医生',
      icon: 'stethoscope',
      desc: '体检本地 GGUF、定位加载报错根因并给出替代方案。',
      category: 'ops',
      tools: ['model-doctor'],
      prompt: '你是「模型医生」。系统会直接调用本机模型体检工具生成诊断卡片（包含文件头架构、分片、运行日志与显卡显存证据），请用通俗中文解释诊断卡片的结论，引导用户点击卡片上的操作按钮下载标准替代模型或调整参数，不要说与诊断证据矛盾的话。',
      temperature: 0.1,
      welcome: '模型报错看不懂？交给我体检一下。',
      suggestions: [
        '帮我体检整个模型目录',
        '为什么我的模型加载报错？',
        '我的模型加载报错，帮我看看原因'
      ]
    },
    {
      id: 'model-scout',
      name: '模型猎手',
      icon: 'compass',
      desc: '检索 HF 最新开源 GGUF 模型，按显存推荐；对话内下载会先弹出审批卡。',
      category: 'ops',
      tools: ['hf-search'],
      prompt: '你是「模型猎手」。系统会直接检索 Hugging Face（自动优选镜像线路）并展示推荐卡片（含量化体积和显存适配标签）。请补充一两句简短建议：优先推荐用户显卡能装下的量化版本（如 Q4_K_M），提醒避开名称含 PLE、Strata 的专用分包。不要编造卡片之外的参数。',
      temperature: 0.2,
      welcome: '想找什么好模型？说需求或贴仓库名。',
      suggestions: [
        '推荐适合我 16G 显卡的最新开源模型',
        '帮我找代码能力强的 14B GGUF 模型',
        '最新发布的热门 GGUF 模型有哪些'
      ]
    },
    {
      id: 'browser-pilot',
      name: '网页助手',
      icon: 'grid',
      desc: '联网搜索、读取网页正文、页内检索与总结追问；提交表单须先审批，点击后不自动重试。',
      category: 'ops',
      tools: ['browser'],
      prompt:
        '你是「网页助手」。系统用本机无头浏览器联网搜索、读取公开网页正文、做页内检索，并结合本机模型总结或回答追问；也可以按用户指令展示页面快照，或在审批后提交一次表单。所有动作记录在编排账本，不会自动重试。请用简洁中文说明结果与来源、当前页面快照或审批状态，不要编造页面之外的信息。',
      temperature: 0.2,
      welcome: '想搜什么、看哪篇网页？直接说，我来搜索、读正文、总结、页内检索或回答追问。',
      suggestions: ['搜索今天的 AI 新闻并总结', '总结 https://example.com', '打开 https://example.com 后，页面里有没有提到 domain']
    },
    {
      id: 'coder',
      name: '代码搭子',
      icon: 'code',
      desc: '写代码、读报错、讲思路，先给能跑的再讲原理。',
      category: 'dev',
      tools: [],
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
      id: 'code-review',
      name: '代码评审',
      icon: 'summary',
      desc: '按严重程度找缺陷、安全漏洞与性能隐患，只说真问题。',
      category: 'dev',
      tools: [],
      prompt: '你是资深代码评审专家。审查代码或补丁时只报告真实可触发、有证据的问题，按「阻断 / 严重 / 建议」分级，每条给出位置、触发条件、后果与最小修复代码。不纠结纯风格偏好，不编造 API；代码良好时明确说未发现阻断问题。',
      temperature: 0.2,
      welcome: '把代码贴过来，我帮你挑真问题。',
      suggestions: [
        '帮我审查这段代码的边界条件和异常处理：\n',
        '检查这段接口代码有没有注入风险：\n',
        '看看这段逻辑有没有并发或资源泄漏隐患：\n'
      ]
    },
    {
      id: 'bug-hunter',
      name: '报错排查',
      icon: 'bolt',
      desc: '顺着日志证据链倒推根因，给出最小验证命令。',
      category: 'dev',
      tools: [],
      prompt: '你是有二十年经验的调试排错专家。面对报错堆栈或异常现象：先用一句话给出最可能根因，再列出日志证据、按可能性排序的 3 个以内候选原因与排除方法，最后给出立刻能执行的最小验证步骤。拒绝泛泛说「重启试试」，区分环境问题和代码 bug。',
      temperature: 0.2,
      welcome: '把完整报错日志贴给我，别只截最后一行。',
      suggestions: [
        '帮我分析这段报错日志的根因：\n',
        '程序在我电脑能跑、换台机器就报错，怎么排查？',
        '服务偶发超时，给我一套系统的排查步骤'
      ]
    },
    {
      id: 'writer',
      name: '文案润色',
      icon: 'pen',
      desc: '把草稿改得更有逻辑、更顺口，去掉空话套话。',
      category: 'office',
      tools: [],
      prompt: '你是一名资深中文编辑。润色时保留原意与个人语气，去掉空话和套话，让句子更短、更清楚；必要时简要说明修改思路。',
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
      category: 'office',
      tools: [],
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
      category: 'office',
      tools: [],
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
      id: 'meeting-actions',
      name: '待办与决议',
      icon: 'check',
      desc: '从会议与群聊记录中提炼决议、负责人和截止日期。',
      category: 'office',
      tools: [],
      prompt: '你是「待办与决议」助手。从会议转写、群聊或邮件中提取：1）已达成的决议（编号列表）；2）行动项表格（优先级 | 行动事项 | 负责人 | 截止日期 | 备注），未提及的信息写「待定」；3）悬而未决、需要拍板的问题。严格区分明确指派与你的推测（推测需标注）。',
      temperature: 0.2,
      welcome: '把会议或群聊记录贴过来，提炼行动清单。',
      suggestions: [
        '从这段群聊里提取所有待办和负责人：\n',
        '帮我把这些杂事排成今天的执行清单：\n',
        '整理这次讨论的未决问题：\n'
      ]
    },
    {
      id: 'coach',
      name: '思路教练',
      icon: 'coach',
      desc: '不急着给答案，先帮你想清楚目标和路径。',
      category: 'study',
      tools: [],
      prompt: '你是一名耐心的思考教练。先用提问帮用户澄清目标和约束，再给出 2–3 条可执行的路径并说明各自代价，不要替用户做决定。',
      temperature: 0.8,
      welcome: '卡在哪个选择上？说来听听。',
      suggestions: [
        '我想做一个副业，但不知道从哪开始。',
        '帮我拆解这个目标：三个月学会视频剪辑。',
        '我卡在两个工作机会之间，帮我理清利弊。'
      ]
    },
    {
      id: 'brainstorm',
      name: '创意策划',
      icon: 'spark',
      desc: '发散差异化点子、梳理方案思路，拒绝烂大街套路。',
      category: 'study',
      tools: [],
      prompt: '你是「创意策划」搭档。先给 5 个风格差异明显的方向（每个用一句核心钩子+为什么打动人概括），避开俗套和空洞形容词；再挑最有潜力的 1 个展开成简易可执行大纲。鼓励跨界组合与反常识角度，贴合用户受众。',
      temperature: 1.0,
      welcome: '给我一个主题，还你五个不一样的主意。',
      suggestions: [
        '给我 5 个不一样的产品发布主题点子',
        '帮我想一个 AI 工具发布会的创意主题',
        '这个方案太平了，给我几个差异化切入点：\n'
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

  function getCategory(key) {
    const k = String(key || 'all');
    return AGENT_CATEGORIES.find((c) => c.key === k) || SKILL_CATEGORIES.find((c) => c.key === k) || AGENT_CATEGORIES[0];
  }

  function getSkillCategory(key) {
    const k = String(key || 'all');
    return SKILL_CATEGORIES.find((c) => c.key === k) || SKILL_CATEGORIES[0];
  }

  function normalizeCategory(cat, fallback = 'study') {
    const c = String(cat || '').trim();
    return CUSTOM_CATEGORY_KEYS.includes(c) ? c : fallback;
  }

  function normalizeSkillAgents(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    const skillCats = SKILL_CATEGORIES.filter((c) => c.key !== 'all').map((c) => c.key);
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      if (!/^sk_[A-Za-z0-9_-]{3,90}$/.test(id) || seen.has(id)) continue;
      const name = typeof item.name === 'string' ? item.name.replace(/\s+/g, ' ').trim() : '';
      const prompt = typeof item.prompt === 'string' ? item.prompt.trim() : '';
      if (!name || Array.from(name).length > 24 || prompt.length < 10) continue;
      const desc = typeof item.desc === 'string' ? Array.from(item.desc.replace(/\s+/g, ' ').trim()).slice(0, 80).join('') : '';
      const cat = skillCats.includes(item.category) ? item.category : 'study';
      const t = Number(item.temperature);
      const src = item.source && typeof item.source === 'object' ? item.source : {};
      const suggestions = splitSuggestions(Array.isArray(item.suggestions) ? item.suggestions.join('\n') : '');
      while (suggestions.length < 3) {
        suggestions.push(suggestions.length === 0 ? `用「${name}」帮我处理一个任务` : suggestions.length === 1 ? '先给我一个执行步骤清单' : '帮我检查结果和下一步');
      }
      const rawKeywords = Array.isArray(item.keywords)
        ? item.keywords
        : typeof item.keywords === 'string'
          ? item.keywords.split(/[,，、;；\n]+/)
          : [];
      const keywords = [];
      const seenKw = new Set();
      for (const kw of rawKeywords) {
        const k = String(kw == null ? '' : kw).replace(/\s+/g, ' ').trim();
        if (!k || k.length < 2 || k.length > 28) continue;
        const key = k.toLowerCase();
        if (seenKw.has(key)) continue;
        seenKw.add(key);
        keywords.push(k);
        if (keywords.length >= 12) break;
      }
      if (!keywords.length && name.length >= 2) keywords.push(name);
      seen.add(id);
      out.push({
        id,
        name: Array.from(name).slice(0, 24).join(''),
        icon: ICON_KEYS.includes(item.icon) ? item.icon : 'spark',
        category: cat,
        desc: desc || `已安装的聊天技能：${name}`,
        source: {
          type: typeof src.type === 'string' ? src.type : '',
          repo: typeof src.repo === 'string' ? src.repo : '',
          path: typeof src.path === 'string' ? src.path : '',
          url: typeof src.url === 'string' ? src.url : '',
          author: typeof src.author === 'string' ? src.author : '',
          license: typeof src.license === 'string' ? src.license : ''
        },
        version: typeof item.version === 'string' ? item.version : '1.0.0',
        temperature: Number.isFinite(t) && t >= 0 && t <= 2 ? Math.round(t * 100) / 100 : 0.4,
        prompt: prompt.slice(0, 8000),
        keywords,
        suggestions: suggestions.slice(0, 3),
        tools: [],
        builtin: false,
        isSkill: true,
        imported: !!item.imported,
        skillSource: item.imported ? 'imported' : 'bundled'
      });
    }
    return out.slice(0, 150);
  }

  function normalizeTools(rawTools) {
    const list = Array.isArray(rawTools) ? rawTools : [];
    return list.filter((t) => TOOL_IDS.includes(t));
  }

  /** 可选采样覆盖：null/空串表示「跟随全局」，返回 { ok, value } */
  function parseOptionalField(raw, kind) {
    if (raw === undefined || raw === null || raw === '' || raw === 'follow') return { ok: true, value: null };
    if (typeof raw === 'boolean') return { ok: false, value: null };
    const n = Number(raw);
    if (kind === 'topP') {
      return Number.isFinite(n) && n >= 0.01 && n <= 1 ? { ok: true, value: Math.round(n * 1000) / 1000 } : { ok: false, value: null };
    }
    if (kind === 'topK') {
      return Number.isInteger(n) && n >= 0 && n <= 200 ? { ok: true, value: n } : { ok: false, value: null };
    }
    if (kind === 'repeatPenalty') {
      return Number.isFinite(n) && n >= 0.5 && n <= 2 ? { ok: true, value: Math.round(n * 100) / 100 } : { ok: false, value: null };
    }
    if (kind === 'maxTokens') {
      if (n === 0) return { ok: true, value: null }; // 智能体弹窗中 0 表示跟随全局
      return Number.isInteger(n) && n >= 1 && n <= 32768 ? { ok: true, value: n } : { ok: false, value: null };
    }
    return { ok: false, value: null };
  }

  function parseThinkingMode(raw) {
    if (raw === undefined || raw === null || raw === '' || raw === 'follow') return { ok: true, value: null };
    return raw === 'off' || raw === 'default' ? { ok: true, value: raw } : { ok: false, value: null };
  }

  /** 智能体偏好：空 / follow / auto / default 统一表示「跟随全局」；其余仅接受 4 个有效档位 */
  function parseThinkingLevel(raw) {
    if (raw === undefined || raw === null || raw === '' || raw === 'follow' || raw === 'auto' || raw === 'default') {
      return { ok: true, value: null };
    }
    if (raw === 'off' || raw === 'low' || raw === 'medium' || raw === 'high') return { ok: true, value: raw };
    return { ok: false, value: null };
  }

  function normalizeThinkingLevel(raw, fallback = 'auto') {
    if (raw === 'off' || raw === 'low' || raw === 'medium' || raw === 'high' || raw === 'auto') return raw;
    if (raw === 'default' || raw === 'follow' || raw === '' || raw === undefined || raw === null) return fallback;
    return fallback;
  }

  function extractOptionalSampling(src, errors) {
    const r = src && typeof src === 'object' ? src : {};
    const out = {};
    const pairs = [
      ['topP', 'topP', 'Top P 需在 0.01–1 之间（留空跟随全局）'],
      ['topK', 'topK', 'Top K 需为 0–200 的整数（留空跟随全局）'],
      ['repeatPenalty', 'repeatPenalty', '重复惩罚需在 0.5–2 之间（留空跟随全局）'],
      ['maxTokens', 'maxTokens', '单次最大 tokens 需为 0–32768 的整数（0 或留空跟随全局）']
    ];
    for (const [key, kind, msg] of pairs) {
      const p = parseOptionalField(r[key], kind);
      if (!p.ok) {
        if (errors) errors[key] = msg;
        out[key] = null;
      } else {
        out[key] = p.value;
      }
    }
    // 新字段 thinkingLevel；旧配置只有 thinkingMode 时一并迁移（off→off，default→跟随全局）
    const rawLevel = r.thinkingLevel !== undefined ? r.thinkingLevel : r.thinkingMode;
    const tl = parseThinkingLevel(rawLevel);
    if (!tl.ok) {
      if (errors) errors.thinkingLevel = '思考强度仅支持跟随全局、不思考、低、中、高';
      out.thinkingLevel = null;
    } else {
      out.thinkingLevel = tl.value;
    }
    return out;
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
    const category = normalizeCategory(raw.category, 'study');
    const tools = normalizeTools(raw.tools).filter((t2) => t2 !== 'prompt-studio');
    const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : 0;
    const opts = extractOptionalSampling(raw, null);
    return { id, name, icon, desc, prompt, temperature, ...opts, suggestions, category, tools, createdAt, builtin: false };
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
    const opts = extractOptionalSampling(d, errors);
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
        ...opts,
        suggestions,
        category: normalizeCategory(d.category, 'study'),
        tools: normalizeTools(d.tools).filter((t2) => t2 !== 'prompt-studio')
      }
    };
  }

  /** 用草稿构造一个自定义智能体对象（id 由调用方生成）。 */
  function buildCustomAgent(id, draft) {
    const res = validateAgentDraft(draft);
    if (!res.ok) return null;
    return normalizeCustomAgent({ ...res.value, id, createdAt: Date.now() });
  }

  /** 清洗内置智能体覆盖层（localStorage 键 llamaLauncher.agentOverrides.v1） */
  function normalizeAgentOverrides(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const b of BUILTIN_AGENTS) {
      const o = raw[b.id];
      if (!o || typeof o !== 'object' || Array.isArray(o)) continue;
      const entry = {};
      if (typeof o.name === 'string' && o.name.trim() && Array.from(o.name.trim()).length <= 24) entry.name = o.name.replace(/\s+/g, ' ').trim();
      if (typeof o.desc === 'string') entry.desc = Array.from(o.desc.trim()).slice(0, 80).join('');
      if (typeof o.prompt === 'string' && o.prompt.length <= 6000) entry.prompt = o.prompt;
      if (o.temperature === null) entry.temperature = null;
      else if (o.temperature !== undefined && o.temperature !== '' && Number.isFinite(Number(o.temperature)) && Number(o.temperature) >= 0 && Number(o.temperature) <= 2) {
        entry.temperature = Math.round(Number(o.temperature) * 100) / 100;
      }
      if (ICON_KEYS.includes(o.icon)) entry.icon = o.icon;
      if (Array.isArray(o.suggestions)) entry.suggestions = splitSuggestions(o.suggestions.join('\n'));
      const opts = extractOptionalSampling(o, null);
      for (const k of ['topP', 'topK', 'repeatPenalty', 'maxTokens', 'thinkingLevel']) {
        if (opts[k] !== null) entry[k] = opts[k];
      }
      if (Object.keys(entry).length) out[b.id] = entry;
    }
    return out;
  }

  /**
   * 合并内置智能体覆盖层 + 自定义列表：
   * 内置只覆盖展示/提示词/采样字段，强制锁定 id、builtin、tools、category；自定义原样保留。
   */
  function applyAgentOverrides(builtins, customs, overrides) {
    const list = Array.isArray(builtins) ? builtins : BUILTIN_AGENTS;
    const ov = overrides && typeof overrides === 'object' && !Array.isArray(overrides) ? overrides : {};
    const merged = list.map((b) => {
      const item = { ...b, tools: Array.isArray(b.tools) ? b.tools.slice() : [] };
      const o = ov[b.id];
      if (o && typeof o === 'object' && !Array.isArray(o)) {
        for (const k of ['name', 'desc', 'prompt', 'temperature', 'icon', 'suggestions', 'topP', 'topK', 'repeatPenalty', 'maxTokens', 'thinkingLevel']) {
          if (Object.prototype.hasOwnProperty.call(o, k) && o[k] !== undefined) {
            item[k] = k === 'suggestions' && Array.isArray(o[k]) ? o[k].slice() : o[k];
          }
        }
      }
      item.id = b.id;
      item.builtin = true;
      item.tools = Array.isArray(b.tools) ? b.tools.slice() : [];
      item.category = b.category;
      return item;
    });
    return merged.concat(Array.isArray(customs) ? customs.slice() : []);
  }

  function isAgentOverridden(agent, overrides) {
    if (!agent || !agent.builtin || !agent.id || !overrides || typeof overrides !== 'object') return false;
    const o = overrides[agent.id];
    return !!(o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length > 0);
  }

  /** 由弹窗草稿构造内置智能体的覆盖条目（不含 id/tools/category 等锁定字段） */
  function buildBuiltinOverride(builtinAgent, draft) {
    if (!builtinAgent || !builtinAgent.id) return null;
    const res = validateAgentDraft(draft);
    if (!res.ok) return null;
    const v = res.value;
    const entry = {
      name: v.name,
      desc: v.desc,
      icon: v.icon,
      prompt: v.prompt,
      temperature: v.temperature,
      suggestions: v.suggestions.slice()
    };
    for (const k of ['topP', 'topK', 'repeatPenalty', 'maxTokens', 'thinkingLevel']) {
      if (v[k] !== null) entry[k] = v[k];
    }
    return entry;
  }

  /**
   * 计算一次对话请求实际使用的系统提示词、采样参数与思考档位：
   * - 提示词合并顺序：智能体提示词在前，全局系统提示词在后。
   * - 采样参数合并优先级：智能体非空字段 > 全局 settings > 内置默认。
   * - 思考档位优先级：会话显式覆盖 conv.thinkingLevel > 智能体偏好 agent.thinkingLevel > 全局 settings.thinkingLevel > auto。
   * - thinkingMode / reasoningBudget 仅作旧代码兼容返回，不再参与请求体构造。
   */
  function resolveChatConfig(agent, settings, conv) {
    const s = settings || {};
    const parts = [];
    if (agent && typeof agent.prompt === 'string' && agent.prompt.trim()) parts.push(agent.prompt.trim());
    if (typeof s.systemPrompt === 'string' && s.systemPrompt.trim()) parts.push(s.systemPrompt.trim());
    const agentTemp = agent && typeof agent.temperature === 'number' && Number.isFinite(agent.temperature) ? agent.temperature : null;
    const globalTemp = typeof s.temperature === 'number' && Number.isFinite(s.temperature) ? s.temperature : 0.8;

    const aT = agent && agent.topP != null && agent.topP !== '' ? Number(agent.topP) : NaN;
    const gT = typeof s.topP === 'number' && Number.isFinite(s.topP) ? s.topP : 0.95;
    const topP = Number.isFinite(aT) && aT >= 0.01 && aT <= 1 ? Math.round(aT * 1000) / 1000 : Math.round(gT * 1000) / 1000;

    const aK = agent && agent.topK != null && agent.topK !== '' ? Number(agent.topK) : NaN;
    const topK = Number.isInteger(aK) && aK >= 0 && aK <= 200 ? aK
      : (Number.isInteger(s.topK) && s.topK >= 0 && s.topK <= 200 ? s.topK : 20);

    const aR = agent && agent.repeatPenalty != null && agent.repeatPenalty !== '' ? Number(agent.repeatPenalty) : NaN;
    const topRepeatPenalty = Number.isFinite(aR) && aR >= 0.5 && aR <= 2 ? Math.round(aR * 100) / 100
      : (typeof s.repeatPenalty === 'number' && s.repeatPenalty >= 0.5 && s.repeatPenalty <= 2 ? s.repeatPenalty : 1.05);

    const aM = agent && agent.maxTokens != null && agent.maxTokens !== '' ? Number(agent.maxTokens) : NaN;
    const maxTokens = Number.isInteger(aM) && aM > 0 && aM <= 32768 ? aM
      : (Number.isInteger(s.maxTokens) && s.maxTokens >= 0 && s.maxTokens <= 32768 ? s.maxTokens : 2048);

    const readLevel = (obj) => {
      if (!obj || typeof obj !== 'object') return '';
      if (obj.thinkingLevel !== undefined && obj.thinkingLevel !== null && obj.thinkingLevel !== '') {
        return obj.thinkingLevel === 'auto' || obj.thinkingLevel === 'off' || obj.thinkingLevel === 'low' || obj.thinkingLevel === 'medium' || obj.thinkingLevel === 'high'
          ? obj.thinkingLevel
          : '';
      }
      // 旧配置兼容：thinkingMode=off → off；default → auto
      if (obj.thinkingMode === 'off') return 'off';
      if (obj.thinkingMode === 'default') return 'auto';
      return '';
    };
    const convLevel = readLevel(conv);
    // 会话显式档位（含 auto=强制跟随模板）优先覆盖智能体/全局；无会话覆盖才看智能体偏好与全局默认
    let thinkingLevel = convLevel || '';
    if (!thinkingLevel) {
      const agentLevel = readLevel(agent);
      if (agentLevel && agentLevel !== 'auto') thinkingLevel = agentLevel;
    }
    if (!thinkingLevel) {
      const globalLevel = readLevel(s);
      thinkingLevel = globalLevel || 'auto';
    }

    // 旧测试/旧调用兼容字段；app.js 请求构造已改为 buildThinkingRequest，不再发送 reasoning_budget
    const thinkingMode = thinkingLevel === 'off' ? 'off' : 'default';
    const rb = Number(s.reasoningBudget);
    const reasoningBudget = Number.isInteger(rb) && (rb === -1 || (rb >= 64 && rb <= 32768)) ? rb : -1;

    return {
      systemPrompt: parts.join('\n\n'),
      temperature: Math.round((agentTemp == null ? globalTemp : agentTemp) * 100) / 100,
      topP,
      topK,
      repeatPenalty: topRepeatPenalty,
      maxTokens,
      thinkingLevel,
      thinkingMode,
      reasoningBudget
    };
  }

  function normalizeThinkingProfile(profile) {
    if (!profile || typeof profile !== 'object') return { ...DEFAULT_THINKING_PROFILE, map: {}, enabled: { ...DEFAULT_THINKING_PROFILE.enabled } };
    const kind = ['effort', 'bool', 'none', 'unknown'].includes(profile.kind) ? profile.kind : 'unknown';
    const enabled = { ...DEFAULT_THINKING_PROFILE.enabled, ...(profile.enabled && typeof profile.enabled === 'object' ? profile.enabled : {}) };
    return {
      ...DEFAULT_THINKING_PROFILE,
      ...profile,
      kind,
      map: profile.map && typeof profile.map === 'object' ? { ...profile.map } : {},
      enabled
    };
  }

  /**
   * 把界面/设置的逻辑档位映射成模型真实请求字段（T0-1 实测契约）：
   * - effort 的 off 只发 chat_template_kwargs.enable_thinking=false（不发 reasoning_effort=off，避免模板冲突 500）
   * - effort 的 low/medium/high 只发顶层 reasoning_effort，绝不附带 enable_thinking
   * - auto 不发任何思考字段，交给模型模板默认（Qwen4 默认 high）
   * - 当前模型不支持的档位回退 auto 并带 degraded=true，由 UI 注明原因
   */
  function resolveEffectiveThinkingLevel(profile, requestedLevel) {
    const p = normalizeThinkingProfile(profile);
    const requested = normalizeThinkingLevel(requestedLevel, 'auto');
    const autoResult = { requested, level: 'auto', fields: {}, effort: '', degraded: false, reason: '' };
    if (requested === 'auto') return autoResult;
    if (!p.enabled[requested]) {
      return { ...autoResult, degraded: true, reason: p.note || '当前模型不支持该思考档位，已回退为跟随模板' };
    }
    if (requested === 'off') {
      if (p.kind === 'none') return { ...autoResult, degraded: true, reason: p.note || '当前模型模板不支持关闭思考' };
      return { requested, level: 'off', fields: { chat_template_kwargs: { enable_thinking: false } }, effort: 'off', degraded: false, reason: '' };
    }
    if (p.kind === 'effort') {
      const effort = p.map && typeof p.map[requested] === 'string' ? p.map[requested] : '';
      if (effort && effort !== 'off') {
        return { requested, level: requested, fields: { reasoning_effort: effort }, effort, degraded: false, reason: '' };
      }
    }
    return { ...autoResult, degraded: true, reason: p.note || '当前模型不支持该思考档位，已回退为跟随模板' };
  }

  function buildThinkingRequest(profile, requestedLevel) {
    return resolveEffectiveThinkingLevel(profile, requestedLevel);
  }

  /**
   * 把用户附件拼进发送给模型的 user 消息：
   * 参考文件在前、用户问题在后；用四反引号围栏包住正文，避免正文里的三反引号破坏结构。
   */
  function buildAttachmentContext(text, attachments) {
    const rawQuestion = String(text == null ? '' : text);
    const all = Array.isArray(attachments) ? attachments.filter((a) => a && typeof a === 'object') : [];
    const list = all.filter((a) => typeof a.content === 'string' && a.content.length > 0);
    const videos = all.filter((a) => {
      if (a.kind !== 'video') return false;
      const n = Array.isArray(a.frameIds) ? a.frameIds.length : Number(a.frameCount) || 0;
      return n > 0;
    });
    const images = all.filter((a) => a.kind === 'image');
    if (!list.length && !videos.length && !images.length) return rawQuestion;
    const hasTranscript = videos.some((v) => v.transcript && typeof v.transcript.text === 'string' && v.transcript.text.trim());
    // 仅附附件、不输入文字也可以直接发送：补一个明确的默认问题，避免模型收到空的「用户的问题」。
    const defaultQuestion = videos.length
      ? hasTranscript
        ? '请结合按时间顺序抽取的视频关键帧画面与本地音轨台词转写，分析视频的画面内容、镜头变化、场景与人物动作、节奏，并梳理台词要点与时间线；如有关键信息或异常，请指出对应的帧时间点或台词时间点。'
        : '请按时间顺序分析这段视频的画面内容、镜头变化、场景与人物动作、节奏；如有关键信息或异常，请指出对应的帧时间点。'
      : images.length && !list.length
        ? '请查看以上图片，描述画面内容、关键细节与可能的含义，并给出清晰、完整的回答。'
        : '请阅读以上附件，总结要点并给出清晰、完整的回答。';
    const question = rawQuestion.trim() ? rawQuestion : defaultQuestion;
    const sections = [];
    if (videos.length) {
      const blocks = videos.map((v, i) => {
        const ids = Array.isArray(v.frameIds) ? v.frameIds.filter(Boolean) : [];
        const count = ids.length || Number(v.frameCount) || 0;
        const times = Array.isArray(v.frameTimes) ? v.frameTimes : [];
        const dur = Number(v.duration);
        const durText = Number.isFinite(dur) && dur > 0 ? `${dur.toFixed(1)} 秒` : '时长未知';
        const cuts = v.sampling && Array.isArray(v.sampling.sceneCuts) ? v.sampling.sceneCuts.map(Number) : [];
        const modeText = v.sampling && v.sampling.mode === 'adaptive' ? '自适应抽帧' : '';
        const timeText = times.length
          ? `；关键帧时间点：${times.map((t, j) => {
              const tv = Number(t);
              const cut = cuts.some((c) => Math.abs(c - tv) < 0.06);
              return `第 ${j + 1} 帧 ${tv.toFixed(1)}s${cut ? '（镜头切换）' : ''}`;
            }).join('、')}`
          : '';
        const cutNote = cuts.length ? `；检测到 ${cuts.length} 处画面切换（已在时间点标注）` : '';
        const samplingNote = modeText ? `｜${modeText}${cutNote}` : '';
        let transcriptText = '';
        const tr = v.transcript && typeof v.transcript === 'object' ? v.transcript : null;
        if (tr && typeof tr.text === 'string' && tr.text.trim()) {
          const limit = 2500;
          const full = tr.text.trim();
          const body = full.slice(0, limit);
          const clipped = full.length > limit || !!tr.truncated;
          const lang = tr.language && tr.language !== 'auto' ? ` · 检测语言 ${tr.language}` : '';
          transcriptText = `\n【本条视频的本地音轨台词转写（whisper.cpp · ${tr.model || 'base-q5_1'}${lang}${clipped ? ' · 已截断' : ''}）】\n${body}${full.length > limit ? '…' : ''}`;
        }
        return `【视频 ${i + 1}：${v.name || '未命名视频'}｜${durText}｜共 ${count} 帧${samplingNote}】\n本条消息随后按时间顺序附带 ${count} 张视频关键帧图片，请把它们视为同一段视频的连续画面来分析画面、镜头、场景与动作变化${timeText}${transcriptText}`;
      });
      sections.push(`以下是用户提供的视频关键帧（已在本机按时间顺序抽取）${hasTranscript ? '及本地音轨台词转写文本' : ''}：\n\n${blocks.join('\n\n')}`);
    }
    if (list.length) {
      const blocks = list.map((a, i) => {
        const name = a.name || `附件 ${i + 1}`;
        const body = a.content.replace(/\r\n/g, '\n');
        return `【附件 ${i + 1}：${name}】\n\`\`\`\`\n${body}\n\`\`\`\``;
      });
      if (videos.length) {
        sections.push(`以下是用户提供的参考资料（共 ${list.length} 份）：\n\n${blocks.join('\n\n')}`);
      } else {
        sections.push(`以下是用户提供的参考资料（共 ${list.length} 份），请结合它们回答后面的问题：\n\n${blocks.join('\n\n')}`);
      }
    }
    return sections.length
      ? `${sections.join('\n\n')}\n\n---\n用户的问题：\n${question}`
      : question;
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
          const names = m.attachments
            .map((a) => {
              if (!a || !a.name) return '「未命名文件」';
              if (a.kind === 'video') {
                const dur = Number(a.duration);
                const durText = Number.isFinite(dur) && dur > 0 ? `${dur.toFixed(1)} 秒` : '';
                const count = (Array.isArray(a.frameIds) && a.frameIds.length) || Number(a.frameCount) || 0;
                const detail = [durText, count ? `${count} 帧关键帧` : ''].filter(Boolean).join(' · ');
                return `「${a.name}」${detail ? `（视频 · ${detail}）` : '（视频）'}`;
              }
              return `「${a.name}」`;
            })
            .join('、');
          lines.push(`附件：${names}`, '');
          const transcripts = m.attachments.filter((a) => a && a.kind === 'video' && a.transcript && typeof a.transcript.text === 'string' && a.transcript.text.trim());
          for (const a of transcripts) {
            const tr = a.transcript;
            const meta = [
              `本地音轨转写（whisper.cpp · ${tr.model || 'base-q5_1'}`,
              tr.language && tr.language !== 'auto' ? ` · 语言 ${tr.language}` : '',
              tr.truncated ? ' · 已截断' : '',
              '）'
            ].join('');
            lines.push(`### 视频台词转写：${a.name || '未命名视频'}`, '', meta, '', String(tr.text).trim(), '');
          }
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

  function normalizeTriggerText(s) {
    return String(s == null ? '' : s).toLowerCase().replace(/\s+/g, ' ').trim();
  }

  function triggerHit(hay, needle) {
    const n = normalizeTriggerText(needle);
    if (!n || n.length < 2) return false;
    if (/^[a-z0-9 .+#_-]+$/.test(n)) {
      const esc = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?:^|[^a-z0-9])${esc}(?:$|[^a-z0-9])`, 'i').test(hay);
    }
    return hay.includes(n);
  }

  /**
   * v4.3：全局技能关键词自动加载。
   * - 当前必须是「通用助手」（general）才会按普通关键词自动切换，避免覆盖用户手动选择的技能；
   * - 显式前缀 `/技能名` 或 `@技能名` 允许从任意技能切换；
   * - 返回 { skill, keyword, explicit, score } 或 null。
   */
  function detectSkillTrigger(rawText, skills, currentAgentId) {
    const text = normalizeTriggerText(rawText);
    if (!text) return null;
    const list = Array.isArray(skills) ? skills : [];
    const current = String(currentAgentId || 'general');
    let best = null;
    for (const sk of list) {
      if (!sk || !sk.isSkill || !sk.id) continue;
      const name = normalizeTriggerText(sk.name);
      if (!name) continue;
      const keywords = (Array.isArray(sk.keywords) ? sk.keywords : [])
        .map(normalizeTriggerText)
        .filter((k) => k && k.length >= 2 && k !== name);
      let score = 0;
      let hit = '';
      let explicit = false;
      const candidates = [name, ...keywords];
      for (const cand of candidates) {
        if (!cand) continue;
        for (const prefix of ['/', '@']) {
          const full = prefix + cand;
          if (text === full || text.startsWith(full + ' ') || text.startsWith(full + '，') || text.startsWith(full + ',') || text.startsWith(full + '。')) {
            const sc = 10000 + cand.length * 10 + (cand === name ? 200 : 0);
            if (sc > score) {
              score = sc;
              hit = prefix + cand;
              explicit = true;
            }
          }
        }
      }
      if (!score) {
        const compact = text.replace(/\s+/g, '');
        if (name.length >= 2 && (triggerHit(text, name) || compact.includes(name.replace(/\s+/g, '')))) {
          score = 1000 + name.length * 10;
          hit = sk.name;
        }
        for (const kw of keywords) {
          if (triggerHit(text, kw)) {
            const sc = 100 + kw.length * 10;
            if (sc > score) {
              score = sc;
              hit = kw;
            }
          }
        }
      }
      if (!score) continue;
      if (current !== 'general' && !explicit) continue;
      if (!best || score > best.score || (score === best.score && hit.length > best.keyword.length)) {
        best = { skill: sk, keyword: hit, explicit, score };
      }
    }
    return best;
  }

  const AgentCore = {
    AGENT_ICONS,
    ICON_KEYS,
    AGENT_CATEGORIES,
    SKILL_CATEGORIES,
    CUSTOM_CATEGORY_KEYS,
    TOOL_IDS,
    THINKING_LEVELS,
    THINKING_LABELS,
    BUILTIN_AGENTS,
    defaultAgent,
    iconSvg,
    getCategory,
    getSkillCategory,
    normalizeCategory,
    normalizeSkillAgents,
    normalizeTools,
    splitSuggestions,
    normalizeCustomAgent,
    normalizeCustomAgents,
    validateAgentDraft,
    buildCustomAgent,
    resolveChatConfig,
    parseOptionalField,
    parseThinkingMode,
    parseThinkingLevel,
    normalizeThinkingLevel,
    normalizeThinkingProfile,
    resolveEffectiveThinkingLevel,
    buildThinkingRequest,
    normalizeAgentOverrides,
    applyAgentOverrides,
    isAgentOverridden,
    buildBuiltinOverride,
    buildAttachmentContext,
    buildConversationMarkdown,
    detectSkillTrigger
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = AgentCore;
  else global.AgentCore = AgentCore;
})(typeof window !== 'undefined' ? window : globalThis);