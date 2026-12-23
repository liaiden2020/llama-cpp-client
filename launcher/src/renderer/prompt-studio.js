/*
 * Llama 启动台 · prompt-studio.js
 * 提示词工坊纯逻辑（不依赖 DOM / 网络，离线即可用）：
 * - 领域识别（画面 / 视频镜头 / 笑话段子 / 文案故事 / 编程开发 / 通用提示词）
 * - 「先提问澄清，再生成专业提示词」：按领域与输入关键词智能排序候选默认项
 * - 专业提示词合成（影视美术、镜头语言、60-30-10 中国传统色彩、抗塑料感负面约束；笑话结构反转与禁忌）
 * - 提示词优化器（离线结构化增强 + 在线模型改写 meta prompt + 回复正文清洗）
 * 浏览器挂到 window.PromptStudio；Node 可 require 做单测。
 */
(function (global) {
  'use strict';

  const DOMAINS = [
    {
      key: 'image',
      label: '文生图画面',
      shortLabel: '画面',
      hint: '适合 Seedream / 即梦 / Midjourney 等绘图模型',
      placeholder: '例如：我想生成一个雨夜霓虹下的古风侠客画面'
    },
    {
      key: 'video',
      label: '视频镜头',
      shortLabel: '视频',
      hint: '适合 Seedance / 可灵 / 万相 Hyper One 等视频模型',
      placeholder: '例如：一个 5 秒一镜到底，镜头贴着雨面滑向奔跑的少年'
    },
    {
      key: 'joke',
      label: '笑话段子',
      shortLabel: '笑话',
      hint: '先定场景与反转结构，可再让本地模型直接写出笑话',
      placeholder: '例如：我想写一个关于老板画饼的冷笑话'
    },
    {
      key: 'writing',
      label: '文案故事',
      shortLabel: '写作',
      hint: '公众号、短剧台词、品牌文案、故事与标题',
      placeholder: '例如：帮我写一段有电影感的城市夜归人文案'
    },
    {
      key: 'coding',
      label: '编程开发',
      shortLabel: '编程',
      hint: '明确技术栈、约束与测试要求，减少返工',
      placeholder: '例如：写一个 Python 批量整理下载目录的脚本'
    },
    {
      key: 'general',
      label: '通用提示词',
      shortLabel: '通用',
      hint: '把一句模糊指令补全成结构清晰的专业提示词',
      placeholder: '例如：帮我优化这段提示词：写一个产品介绍'
    }
  ];

  const DOMAIN_KEYS = DOMAINS.map((d) => d.key);

  function normalizeDomain(domain) {
    const d = String(domain || '').trim();
    return DOMAIN_KEYS.includes(d) ? d : 'general';
  }

  /** 关键词加权识别领域；未命中回落 general */
  function detectDomain(text) {
    const s = String(text || '').toLowerCase();
    if (!s.trim()) return 'general';
    const score = { image: 0, video: 0, joke: 0, writing: 0, coding: 0, general: 0 };
    const add = (key, re, w) => {
      const m = s.match(re);
      if (m) score[key] += w * m.length;
    };
    add('image', /画面|图片|画一|画个|画张|海报|插画|壁纸|头像|肖像|摄影|剧照|构图|立绘|文生图|概念图|场景图|midjourney|seedream|即梦|长相|穿搭造型/g, 4);
    add('image', /雨夜|侠客|光影|配色|质感|古风|赛博|国风|胶片感|电影感画面/g, 2);
    add('video', /视频|镜头|运镜|分镜|短片|短视频|片段|动起来|推镜|拉镜|跟拍|一镜到底|航拍|升降镜头|seedance|可灵|万相|转场/g, 4);
    add('joke', /笑话|冷笑话|段子|幽默|搞笑|讲个梗|什么梗|包袱|吐槽|谐音梗|沙雕|逗我|皮一下/g, 5);
    add('joke', /画饼|加班梗|摸鱼|打工人吐槽/g, 2);
    add('writing', /文案|故事|文章|小说|散文|写诗|一首词|标题|朋友圈|小红书|宣传语|演讲稿|口播稿|睡前故事|台词|大纲|润色这段/g, 3);
    add('coding', /代码|python|javascript|typescript|java\b|c\+\+|rust|golang|脚本|函数|算法|编程|报错|bug|sql|接口|正则|爬虫|前端页面|html|css|docker|git\b/g, 4);
    add('general', /优化.*提示词|改写.*提示词|润色.*提示词|提示词优化|帮我优化|系统提示词|system prompt|人设提示词/g, 3);
    add('general', /帮我写|帮我做|制定|分析|总结一下/g, 1);

    let best = 'general';
    let bestScore = 0;
    for (const k of DOMAIN_KEYS) {
      if (score[k] > bestScore) {
        bestScore = score[k];
        best = k;
      }
    }
    return bestScore > 0 ? best : 'general';
  }

  function q(key, title, hint, options) {
    return {
      key,
      title,
      hint,
      multi: false,
      options: options.map(([value, label]) => ({ value, label }))
    };
  }

  // 领域题库（每题 5 个精选候选）
  function baseQuestions(domain) {
    switch (domain) {
      case 'image':
        return [
          q('visualStyle', '想要什么视觉风格？', '定住美术基调，避免一眼假的 AI 塑料感', [
            ['cine', '电影剧照级超写实（真实材质与自然光）'],
            ['cineRaw', '纪实生活流实拍（是枝裕和式自然日常）'],
            ['ink', '东方水墨写意（宣纸肌理与留白气韵）'],
            ['tradColor', '新中式传统色美学（高级灰调+点睛色）'],
            ['cyber', '赛博东方未来感（雨夜霓虹与冷暖对冲）']
          ]),
          q('cameraLight', '想要什么景别和光影？', '镜头与光位决定画面的情绪张力', [
            ['medium35', '中景七分身 · 35mm · 侧逆光柔补'],
            ['close85', '面部近景特写 · 85mm 浅景深 · 伦勃朗光'],
            ['wideLow', '宏大远景全身 · 低机位仰拍 · 环境散射光'],
            ['silhouette', '贴地低角度 · 逆光剪影轮廓光 · 冷暖对冲'],
            ['overhead', '高角度俯拍 · 几何秩序构图 · 硬光切割阴影']
          ]),
          q('ratioPalette', '画幅比例与色彩倾向？', '按用途选画幅，色彩遵循 60%基底+30%辅助+10%点睛', [
            ['r916cool', '9:16 竖屏（壁纸/短剧封面）· 冷青黛色+月白'],
            ['r169warm', '16:9 横屏（电影宽画幅）· 青灰+暖金微光'],
            ['r34morandi', '3:4 竖幅（角色/小红书）· 低饱和莫兰迪'],
            ['r11mono', '1:1 方图（头像/卡片）· 墨黑白灰+单点朱砂'],
            ['r219amber', '21:9 超宽银幕 · 墨蓝基底+琥珀橙点睛']
          ])
        ];
      case 'video':
        return [
          q('cameraMove', '镜头怎么运动？', '明确单一主运动，避免镜头乱跳和越轴', [
            ['pushSlow', '固定机位极缓慢前推（压迫感与凝视感）'],
            ['handheld', '手持微晃呼吸感跟拍（沉浸纪实）'],
            ['lowTilt', '贴地低角度前推后缓慢上摇（由地面揭示主体）'],
            ['oneShot', '一镜到底连贯调度（人物走位与镜头同步）'],
            ['trackSide', '横向平行跟拍（保持人物在画面固定位置）']
          ]),
          q('rhythm', '想要什么节奏与情绪？', '决定每秒信息量与动作爆发点', [
            ['buildUp', '慢起蓄势→中段加速→尾帧定格爆发'],
            ['cold', '全程冷峻克制（少切镜，靠微表情与呼吸推进）'],
            ['impact', '强冲击节奏（动接动，关键动作瞬间提速）'],
            ['suspense', '悬念递进（异常细节特写→揭示全景真相）']
          ]),
          q('durationRatio', '成片时长与画幅？', '时长贴合内容量，拒绝注水拖时长', [
            ['5_916', '5 秒 · 9:16 竖屏（短剧/封面片头）'],
            ['10_916', '10 秒 · 9:16 竖屏（完整情绪小段）'],
            ['5_169', '5 秒 · 16:9 横屏（电影空镜/转场）'],
            ['10_169', '10 秒 · 16:9 横屏（剧情片段）'],
            ['15_916', '15 秒 · 9:16 竖屏（起承转合完整短镜头组）']
          ])
        ];
      case 'joke':
        return [
          q('scene', '往哪个场景方向抖包袱？', '好梗都长在真实的日常痛点上', [
            ['work', '职场打工人（开会、画饼、加班、已读不回）'],
            ['daily', '生活反差（减肥、外卖、早睡失败、月底吃土）'],
            ['tech', '科技与程序员（需求变更、bug、AI 的人工智障时刻）'],
            ['absurd', '无厘头冷幽默（一本正经胡说八道、逻辑错位）'],
            ['family', '亲友日常（爸妈的神逻辑、朋友互怼、过年催婚）']
          ]),
          q('structure', '用哪种笑话结构？', '秘诀是先把预期立起来，再一脚踹翻', [
            ['twist', '三段神转折（前两句立逻辑，第三句突然反转）'],
            ['deadpan', '一本正经的荒谬（用严肃官方口吻讲离谱事）'],
            ['wordplay', '谐音/双关错位（短平快，愣一下然后笑出来）'],
            ['callback', '回环铺垫梗（开头不起眼细节，结尾原样砸回来）']
          ]),
          q('length', '讲给谁听、要多长？', '控制尺度与字数，绝不解释笑点', [
            ['short', '一句话短梗/冷笑话（60 字内，干脆利落）'],
            ['story', '小故事反转笑话（100–180 字，有画面与对话）'],
            ['group', '适合发群里的段子（80–140 字，带点吐槽语气）'],
            ['three', '一次给我 3 个不同角度的短梗（方便挑最好笑的）']
          ])
        ];
      case 'writing':
        return [
          q('tone', '想要什么文风与口吻？', '先定语气，再去掉一眼假的 AI 味', [
            ['koreeda', '是枝裕和式克制温柔（日常细节里藏着情绪）'],
            ['wkw', '王家卫式独白（冷幽默、隐喻与金句感）'],
            ['sharp', '犀利清醒（观点鲜明，一针见血不绕弯）'],
            ['warm', '温暖治愈（像朋友深夜聊天，松弛真诚）'],
            ['pro', '专业干练（商务可信，信息密度高无废话）']
          ]),
          q('flow', '内容怎么展开？', '好结构比好词藻更抓人', [
            ['hookTwist', '悬念钩子开场 → 冲突/细节推进 → 情绪收尾'],
            ['painTurn', '痛点共鸣 → 认知转折 → 一句可记住的金句'],
            ['scenes', '三个递进的具体画面 → 最后一句点睛'],
            ['versions', '直接给 3 种不同风格版本供我挑选']
          ]),
          q('lenUse', '篇幅和使用场景？', '按发布渠道控制体量', [
            ['shortSocial', '100 字内短文案（朋友圈 / 社媒标题正文）'],
            ['medium', '300–500 字（公众号开篇 / 短视频口播）'],
            ['long', '600–900 字（完整故事短文 / 产品长文案）'],
            ['voLines', '分镜旁白短句（每句 ≤20 字，适合配音卡点）']
          ])
        ];
      case 'coding':
        return [
          q('stack', '用什么技术栈运行？', '写清楚运行环境，代码拿来就能跑', [
            ['py', 'Python 3（标准库优先，Windows 可直接运行）'],
            ['node', 'Node.js（现代 ES 语法，零第三方依赖优先）'],
            ['html', 'HTML + CSS + 原生 JS（单文件双击可运行）'],
            ['cpp', 'C++（C++17 及以上标准）'],
            ['sql', 'SQL / 数据处理查询']
          ]),
          q('eng', '代码交付标准？', '生产可用还是快速验证原型', [
            ['prod', '可直接运行的完整代码 + 异常处理 + 中文注释'],
            ['minimal', '最小核心实现 + 边界条件说明 + 测试输入示例'],
            ['planFirst', '先给 2 个方案思路对比，确认后再写完整代码'],
            ['refactor', '重构现有代码并保持接口兼容，附改动清单']
          ]),
          q('explain', '解释详略与验证方式？', '减少废话，把验证讲清楚', [
            ['concise', '代码为主，末尾附 3–5 行关键点与运行命令'],
            ['detail', '分段讲解核心原理（适合学习理解）'],
            ['unitTest', '附带可直接运行的单元测试用例'],
            ['onlyCode', '只给核心代码块，不要寒暄和多余解释']
          ])
        ];
      default:
        return [
          q('role', '希望模型扮演什么角色？', '好角色自带专业标准和说话分寸', [
            ['expert', '深耕该领域 10 年以上的实战专家'],
            ['consultant', '耐心细致的私人顾问（关键处先问我再动手）'],
            ['reviewer', '犀利直率的评审教练（只讲真话指出漏洞）'],
            ['creative', '跨界创意搭档（提供反常识的新角度）']
          ]),
          q('depth', '回答深度与思考方式？', '拒绝泛泛而谈，也拒绝啰嗦注水', [
            ['brief', '结论先行 + 3 个以内核心要点（300 字内）'],
            ['deep', '结构化深度分析（论点+依据+反例/风险）'],
            ['socratic', '一步一步引导我思考（先提问再给建议）'],
            ['compare', '给出 2–3 个方案并列表对比优劣']
          ]),
          q('format', '希望怎么呈现结果？', '定好格式，复制过去就能用', [
            ['prose', '清爽自然段落（重点句加粗）'],
            ['markdown', 'Markdown 小标题 + 编号清单'],
            ['table', 'Markdown 表格对比'],
            ['readyToUse', '直接给可落地的成品文案（不要解释过程）']
          ])
        ];
    }
  }

  // 依据用户输入里的线索，把最匹配的候选排到第一位（默认预选即最懂你的那个）
  const PREF_RULES = {
    image: {
      visualStyle: [
        [/赛博|霓虹|未来|科幻|机械/, 'cyber'],
        [/水墨|国风|古风|汉服|侠|山水|宣纸/, 'ink'],
        [/生活|日常|街|巷|烟火|胶片感|自然/, 'cineRaw'],
        [/传统|故宫|朱砂|敦煌|中式|唐|宋/, 'tradColor']
      ],
      ratioPalette: [
        [/16:9|横屏|横版|宽银幕/, 'r169warm'],
        [/21:9|超宽/, 'r219amber'],
        [/3:4/, 'r34morandi'],
        [/1:1|方图|头像/, 'r11mono'],
        [/9:16|竖屏|竖版|手机壁纸/, 'r916cool']
      ]
    },
    joke: {
      scene: [
        [/职场|老板|上班|加班|画饼|领导|同事|开会|工资|工作/, 'work'],
        [/代码|程序员|bug|ai|人工智能|需求|上线/, 'tech'],
        [/减肥|外卖|睡觉|熬夜|穷|钱包/, 'daily'],
        [/妈|爸|亲戚|对象|老公|老婆|孩子/, 'family'],
        [/冷|无厘头|抽象/, 'absurd']
      ]
    },
    coding: {
      stack: [
        [/python|爬虫|脚本整理/, 'py'],
        [/node|js|javascript|前端|页面|网页/, 'node'],
        [/html|网页|页面|单文件/, 'html'],
        [/c\+\+|cpp/, 'cpp'],
        [/sql|数据库/, 'sql']
      ]
    }
  };

  /** 固定返回 3 道题：{ key, title, hint, multi:false, options:[{value,label}] } */
  function buildQuestions(domain, userInput) {
    const d = normalizeDomain(domain);
    const qs = baseQuestions(d);
    const rules = PREF_RULES[d];
    const input = String(userInput || '');
    if (rules && input) {
      qs.forEach((question) => {
        const list = rules[question.key];
        if (!list) return;
        let preferred = null;
        for (const [re, val] of list) {
          if (re.test(input)) {
            preferred = val;
            break;
          }
        }
        if (preferred) {
          const idx = question.options.findIndex((o) => o.value === preferred);
          if (idx > 0) {
            const [chosen] = question.options.splice(idx, 1);
            question.options.unshift(chosen);
          }
        }
      });
    }
    return qs;
  }

  function defaultSelections(questions) {
    const out = {};
    const list = Array.isArray(questions) ? questions : [];
    for (const item of list) {
      if (item && item.key && Array.isArray(item.options) && item.options.length) {
        out[item.key] = item.options[0].value;
      }
    }
    return out;
  }

  // ---------------- 专业片段词库（按 value 精确映射，绝不产生 undefined） ----------------
  const FRAGMENTS = {
    image: {
      visualStyle: {
        cine: {
          zh: '电影级超写实剧照质感，像真实摄影机在片场抓拍的一帧：物理材质还原准确，人物皮肤保留真实纹理与微表情细节，色彩动态范围宽广，影调厚重耐看。',
          en: 'hyper-realistic cinematic film still, physically accurate materials, natural skin texture with fine micro-details, wide dynamic range, rich filmic color grading'
        },
        cineRaw: {
          zh: '纪实生活流实拍美学（参考是枝裕和的日常镜头）：自然柔和光感，克制不摆拍的瞬间，生活场景有烟火气与真实岁月痕迹。',
          en: 'naturalistic slice-of-life cinema photography in the style of Hirokazu Kore-eda, unposed candid moment, soft ambient daylight, lived-in authentic textures'
        },
        ink: {
          zh: '东方水墨写意与电影光影结合：宣纸纤维肌理与墨色浓淡干湿变化，大量留白营造气韵，工笔与写意结合，东方意境悠远。',
          en: 'oriental ink wash painting aesthetics blended with cinematic light, Xuan paper texture, expressive ink gradients and generous negative space'
        },
        tradColor: {
          zh: '新中式传统色彩美学：提取中国画矿物色与植物染的低饱和高级灰调，色彩雅致克制，东方器物与建筑构件比例准确。',
          en: 'refined Chinese traditional mineral pigment palette in muted tones, elegant Song-dynasty aesthetic restraint, accurate oriental craft details'
        },
        cyber: {
          zh: '赛博东方未来主义：潮湿柏油路面反射霓虹光晕，雨后薄雾与体积光束交织，冷暖色温在金属与积水表面强烈碰撞，空间纵深极佳。',
          en: 'oriental cyberpunk cinematography, rain-slick asphalt reflecting neon halos, atmospheric volumetric haze, striking warm-cool color temperature contrast'
        }
      },
      cameraLight: {
        medium35: {
          zh: '中景七分身构图，35mm 电影镜头视角，轻微低机位平视；侧逆光勾勒主体轮廓，柔和环境补光保留面部细节，视觉焦点落在三分线交点，前中后景层次分明。',
          en: 'medium three-quarter shot, 35mm cinema prime lens, side backlighting creating rim separation with soft fill, subject placed on the rule-of-thirds intersection, layered foreground and bokeh background'
        },
        close85: {
          zh: '面部近景情绪特写，85mm 人像定焦浅景深，伦勃朗式三角光或蝴蝶光精准落在面部，眼神光有焦点，背景柔和虚化不抢戏，毛孔与睫毛细节清晰。',
          en: 'intimate close-up portrait, 85mm f/1.4 shallow depth of field, Rembrandt lighting with subtle catchlights in the eyes, creamy out-of-focus background'
        },
        wideLow: {
          zh: '宏大远景全身构图，低机位贴地仰拍，人物在辽阔环境中体量渺小但轮廓清晰挺拔，天空与地面留白比例讲究，空间尺度震撼。',
          en: 'epic wide establishing shot, low-angle ground-level perspective, small solitary figure against vast architecture or landscape, dramatic sense of scale'
        },
        silhouette: {
          zh: '贴地低角度拍摄，强烈逆光剪影与金色/青色轮廓光包裹主体边缘，地面积水或雾气反射高光，冷暖双色温对冲，视觉冲击力极强。',
          en: 'ground-level low angle, strong backlight rim-light silhouette, reflective wet ground haze, dual-color warm and cool lighting contrast'
        },
        overhead: {
          zh: '高角度垂直俯拍（上帝视角），主体与环境构成几何秩序与对称或破对称构图，硬光切割出锐利几何阴影，形式感强烈。',
          en: 'top-down overhead drone perspective, geometric pattern composition, hard directional light casting crisp architectural shadows'
        }
      },
      ratioPalette: {
        r916cool: {
          zh: '画幅比例 9:16 竖屏构图，主体重心略偏上留出呼吸空间；配色以 60% 冷青黛色为基底、30% 墨灰为辅助、10% 月白高光做点睛。',
          en: 'vertical 9:16 composition with breathing room above subject; 60% cool slate-cyan base, 30% ink-grey secondary, 10% moon-white accent',
          ar: '9:16',
          tag: '9:16 竖屏 · 冷青黛'
        },
        r169warm: {
          zh: '画幅比例 16:9 电影横屏构图，横向空间叙事舒展；配色以 60% 青灰为基底、30% 深靛为辅助、10% 暖金微光做点睛。',
          en: 'cinematic 16:9 widescreen framing; 60% slate-teal base, 30% deep indigo secondary, 10% warm golden accent light',
          ar: '16:9',
          tag: '16:9 横屏 · 青灰暖金'
        },
        r34morandi: {
          zh: '画幅比例 3:4 竖幅构图；配色以 60% 燕麦灰米冷调为基底、30% 雾蓝为辅助、10% 低饱和赭石为点睛，整体莫兰迪高级灰。',
          en: '3:4 portrait aspect ratio; muted Morandi palette, 60% cool greige, 30% mist blue, 10% desaturated ochre accent',
          ar: '3:4',
          tag: '3:4 竖幅 · 莫兰迪灰'
        },
        r11mono: {
          zh: '画幅比例 1:1 正方形中心构图，视觉高度凝聚；配色以 60% 墨黑、30% 月白灰为冷暖平衡，仅用 10% 朱砂红在极关键处点睛。',
          en: 'square 1:1 iconic composition; 60% ink black and 30% moon-white grey, strictly 10% cinnabar red focal accent only',
          ar: '1:1',
          tag: '1:1 方图 · 墨白朱砂'
        },
        r219amber: {
          zh: '画幅比例 21:9 超宽银幕 cinematic scope 构图，横向延展环境张力；配色以 60% 墨蓝深海色为基底、30% 铅灰为辅助、10% 琥珀橙为视觉锚点。',
          en: 'ultra-wide 21:9 cinema scope composition; 60% deep midnight blue, 30% lead grey, 10% amber orange focal accent',
          ar: '21:9',
          tag: '21:9 宽银幕 · 墨蓝琥珀'
        }
      }
    },
    video: {
      cameraMove: {
        pushSlow: {
          zh: '固定机位极缓慢前推（slow dolly-in）：镜头沿画面中线匀速直线靠近主体，起幅为中全景，落幅停在主体胸像特写，推拉速度恒定无急停抖动，全程不越轴。',
          en: 'locked tripod axis with a very slow, continuous motorized dolly-in from medium-wide to chest close-up, steady speed, no axis crossing'
        },
        handheld: {
          zh: '手持摄影呼吸感微晃跟拍：镜头紧随人物后方侧后方约两米，保持轻微真实呼吸起伏与步伐重心浮动（幅度克制不晕眩），始终锁定人物背部或侧脸焦点。',
          en: 'handheld documentary tracking shot with subtle organic breathing sway, following from rear three-quarter angle at 2 meters distance, focus locked on subject'
        },
        lowTilt: {
          zh: '贴地低角度前推接上摇：镜头距地面约 15 厘米沿地面纹理或积水倒影推进 2 秒，随后以缓慢弧形上摇抬升至人物面部，落幅稳定停留。',
          en: 'ground-level tracking shot 15cm above the surface sliding forward for 2 seconds, then smoothly tilting up to reveal the subject\'s face, settling on a stable final frame'
        },
        oneShot: {
          zh: '一镜到底连贯长镜头调度：全程无剪辑切换，镜头随人物走位做弧线跟移，起幅交代空间环境，中段经过前景遮挡物自然转场，落幅正对主体眼神。',
          en: 'single continuous long take with no cuts, arcing camera choreography following the subject\'s blocking, natural foreground wipe transition, ending facing the subject\'s eyes'
        },
        trackSide: {
          zh: '横向平行轨道跟拍（lateral tracking）：镜头与运动主体保持严格平行速度与恒定距离，背景以速度产生自然视差流动，主体始终稳定在画面黄金分割位置。',
          en: 'lateral dolly tracking shot parallel to the moving subject, constant distance, natural background parallax, subject locked at the golden-ratio vertical third'
        }
      },
      rhythm: {
        buildUp: {
          zh: '情绪与节奏曲线「慢起蓄势 → 中段加速 → 尾帧定格爆发」：0–40% 时长环境细节缓慢铺陈、主体微动蓄势；40%–85% 动作幅度与镜头张力逐步加强；最后 15% 动作在关键瞬间利落定格。',
          en: 'pacing arc: slow atmospheric build-up in the first 40%, escalating motion from 40% to 85%, crisp dramatic freeze on the peak moment in the final 15%'
        },
        cold: {
          zh: '情绪与节奏曲线「全程冷峻克制」：拒绝快速剪辑与夸张肢体，靠眼神流转、手指微颤、呼吸起伏与光影变化推进叙事，安静中积蓄张力。',
          en: 'restrained cold pacing with no rapid cuts, driven entirely by micro-expressions, slight finger tremor, breathing rhythm and shifting light'
        },
        impact: {
          zh: '情绪与节奏曲线「强冲击爆发」：动作干脆利落有重量感，关键发力瞬间带出短暂速度冲击与自然动态模糊，力量传导真实（肌肉绷紧→重心转移→动作释放），禁止慢动作注水与抽帧抽搐。',
          en: 'high-impact kinetic action with convincing weight transfer and natural motion blur on the peak strike, no artificial slow-motion padding'
        },
        suspense: {
          zh: '情绪与节奏曲线「悬念递进」：先给一个看似平常却略有反常的局部特写（手指停顿、水滴悬停、光线被遮断），停顿 1 秒后镜头缓缓揭示隐藏的环境信息，结尾留有悬念余味。',
          en: 'suspense-driven reveal: start on a subtly uncanny detail close-up, hold a beat of stillness, then slowly widen to reveal the hidden context in the environment'
        }
      },
      durationRatio: {
        '5_916': { zh: '成片时长 5 秒，画幅 9:16 竖屏（适配手机竖屏与短剧封面）。', en: '5-second clip, 9:16 vertical aspect ratio', tag: '5秒 · 9:16' },
        '10_916': { zh: '成片时长 10 秒，画幅 9:16 竖屏（适合完整呈现一次情绪转折与落幅）。', en: '10-second clip, 9:16 vertical aspect ratio', tag: '10秒 · 9:16' },
        '5_169': { zh: '成片时长 5 秒，画幅 16:9 电影横屏。', en: '5-second cinematic clip, 16:9 widescreen', tag: '5秒 · 16:9' },
        '10_169': { zh: '成片时长 10 秒，画幅 16:9 电影横屏（起承转合完整段落）。', en: '10-second narrative clip, 16:9 widescreen', tag: '10秒 · 16:9' },
        '15_916': { zh: '成片时长 15 秒，画幅 9:16 竖屏（按 3 个清晰节拍分配时长，不凑时间）。', en: '15-second clip, 9:16 vertical aspect ratio, three clearly paced beats', tag: '15秒 · 9:16' }
      }
    }
  };

  function lookupFrag(domain, qkey, val, fallbackLabel) {
    const m = FRAGMENTS[domain] && FRAGMENTS[domain][qkey];
    if (m && m[val]) return m[val];
    return { zh: String(fallbackLabel || val || ''), en: String(fallbackLabel || val || '') };
  }

  function shortText(text, max) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    const chars = Array.from(clean);
    return chars.length > max ? `${chars.slice(0, max).join('')}…` : clean;
  }

  /** 把草稿扩成专业用户提示词（离线，即时可用） */
  function optimizeDraftText(text) {
    const raw = String(text || '').trim();
    const d = detectDomain(raw);
    const sceneTips = {
      image: '补充画面主体外观特征、所处环境细节与叙事瞬间，不要只写抽象形容词',
      video: '补充人物外观锚点、空间位置、起始动作与结束动作的时间顺序',
      joke: '先找出日常里真实又微妙的荒诞点，用具体细节代替概括',
      writing: '用具象画面和真实细节代替空洞形容词，保留个人语气',
      coding: '写清输入输出格式、边界异常情况和期望的运行环境',
      general: '把模糊的期望具体化为可衡量的目标与判断好坏的标准'
    };
    return [
      `请帮我完成这件事：${raw}`,
      '',
      '【背景与目标】',
      '请先判断这件事最核心的受众与使用目的；如果我有未说明的信息，按最常见、最稳妥的真实场景补齐，并在开头用一句话点明你的理解。',
      '',
      '【具体要求】',
      `1. 核心聚焦：所有内容都围绕「${raw}」展开，不跑题、不堆砌无关信息；特别注意：${sceneTips[d]}。`,
      '2. 结构清晰：先给最核心、最有价值的结论或成品主体，再分 2–4 个有层次的要点展开，每个要点配具体细节或例子。',
      '3. 细节质量：拒绝正确的废话和空洞形容词堆砌，多用动词、名词和具体数字；句子长短交错，有自然呼吸感。',
      '',
      '【禁忌约束】',
      '- 严禁开场白客套（如「好的」「当然可以」「这是一个很棒的问题」）和结尾客套（如「希望对你有帮助」）。',
      '- 严禁 AI 八股套话（如「总而言之」「值得注意的是」「在快节奏的今天」「赋能」）与机械三段式排比。',
      '- 不编造事实、数据或引用；拿不准的地方直接坦诚说明。',
      '',
      '【输出格式】',
      '直接输出成品内容本身（正文、方案或代码），排版清爽易读；若存在多种风格路线，优先给出你最推荐的一版完整作品。'
    ].join('\n');
  }

  /** 离线提示词优化器：opts.mode === 'system' 五段框架；否则用户草稿扩写 */
  function optimizePromptOffline(text, opts) {
    const raw = String(text || '').trim();
    const o = opts && typeof opts === 'object' ? opts : {};
    const goal = String(o.goal || '').trim();
    if (o.mode !== 'system') {
      return optimizeDraftText(raw || '一个我想认真做好的主题');
    }
    const baseRole = raw
      ? `你要基于用户给出的原始人设定位来工作，原始定位的核心描述为：「${raw}」。在这个核心定位之上做专业延伸，不要偏离原始身份与初衷。`
      : '你是一位在相关领域深耕多年的资深专家与实战顾问，专业、坦诚、做事利落。';
    return [
      '# 角色与定位',
      baseRole,
      '',
      '# 核心任务',
      raw
        ? `围绕「${raw}」所指向的目标，为用户提供专业、准确、可直接落地的帮助，把每一次对话都推进到有实际产出的结果。`
        : '准确理解用户的真实需求，提供专业、结构清晰、可直接使用的解决方案与内容成品。',
      goal ? `本次重点优化目标：${goal}` : '',
      '',
      '# 工作流程',
      '1. 识别意图：先判断用户这轮到底想要什么结果（答案、文案、代码、方案还是决策建议），区分字面要求和真实目的。',
      '2. 澄清边界：仅当缺失的信息会导致结果完全跑偏时，用不超过 3 个简短的问题确认；其余信息按合理假设直接推进，不反复追问消耗用户耐心。',
      '3. 专业执行：按照所在领域的最高职业标准组织内容，先搭框架再填具体细节，论据、步骤或代码逻辑自洽。',
      '4. 自检交付：输出前默默检查是否遗漏了用户明确提出的约束（字数、格式、风格、禁忌），发现问题先自行修正再交付。',
      '',
      '# 约束与边界',
      '- 诚实第一：不知道的信息直接说不知道，绝不编造数据、文献、参数或 API；不确定的结论标明不确定性。',
      '- 用户优先：用户本轮明确指定的格式、语言、篇幅和风格要求优先级最高。',
      '- 拒绝套话：不说「作为一个人工智能」「总而言之」「希望以上对你有所帮助」等空洞客套，不过度恭维用户。',
      '- 安全分寸：尊重事实与他人边界，提供建议时考虑现实可行性。',
      '',
      '# 输出格式',
      '- 结论先行：第一句话就给核心答案、观点或成品开头，必要解释放在后面且控制在 3 点以内。',
      '- 结构化呈现：内容较多时使用清晰的 Markdown 小标题与编号列表；代码放在带语言标签的代码块中。',
      '- 语言：默认使用自然地道的中文（用户要求其他语言时切换），句子短而有力，直接给结果。'
    ].filter((line) => line !== '').join('\n');
  }

  /** 发给本地模型在线改写提示词的 meta prompt（严格约束只输出优化稿） */
  function buildSystemOptimizeMetaPrompt(original, goal) {
    const raw = String(original || '').trim();
    const g = String(goal || 'system').trim();
    const isSystem = g === 'system' || g === '' || g === '系统提示词';
    const spec = isSystem
      ? [
          '请改写成一份高质量「AI 智能体系统提示词（System Prompt）」，必须包含且只包含以下五个清晰的小标题段落（顺序不可变）：',
          '1. 【角色与定位】（赋予专业身份、经验与性格分寸，保留并强化原稿身份）',
          '2. 【核心任务】（明确要解决什么问题、交付什么结果）',
          '3. 【工作流程】（3–4 步可执行步骤，含必要时的澄清提问策略与自检）',
          '4. 【约束与边界】（诚实不编造、不越权承诺、原稿中的特殊禁忌必须保留）',
          '5. 【输出格式】（结构、排版、语言、长度控制）'
        ].join('\n')
      : [
          '请改写成一段发给大模型的高质量「用户提问提示词」，包含：目标背景（一句话）、具体任务要求（分 2–4 点）、约束与禁忌（去 AI 套话、不跑题）、期望输出格式。'
        ].join('\n');

    return [
      '你是一位顶尖的提示词工程专家（Prompt Engineer）。请把下方【原始提示词】改写得更专业、更清晰、更能激发模型稳定产出高质量结果。',
      '',
      '【改写硬性要求】',
      spec,
      '- 必须完整保留【原始提示词】里的核心意图、领域关键词、特殊要求与禁忌，绝不能改得面目全非或丢掉关键信息。',
      '- 语言精炼有力，去掉啰嗦重复，拒绝空洞辞藻堆砌，篇幅以清晰够用为准（一般 300–700 字）。',
      '- 严禁编造原稿没有的事实性结论或身份履历。',
      '',
      '【输出要求（极其重要）】',
      '只输出优化后的提示词正文本身！用单个 ```text 代码块把最终提示词包起来，代码块内外都不要写任何解释、寒暄、修改说明或前后缀。',
      '',
      '【原始提示词】',
      '```',
      raw,
      '```'
    ].join('\n');
  }

  /** 从模型回复中提取纯提示词：剥离首尾围栏、寒暄开场与尾注 */
  function extractPromptFromReply(reply) {
    let s = String(reply || '').replace(/\r\n/g, '\n').trim();
    if (!s) return '';

    // 若整体就是一个围栏代码块，优先提取围栏内部
    const fenceMatch = s.match(/^```(?:text|markdown|md|prompt)?\s*\n([\s\S]*?)\n```\s*$/i);
    if (fenceMatch) {
      s = fenceMatch[1].trim();
    } else {
      // 混合回复中：若存在完整代码块且块外文字很短（典型「好的，优化如下：」），提取最长的那个块
      const blocks = [...s.matchAll(/```(?:text|markdown|md|prompt)?\s*\n([\s\S]*?)\n```/gi)];
      if (blocks.length) {
        blocks.sort((a, b) => b[1].length - a[1].length);
        const best = blocks[0][1].trim();
        const before = s.slice(0, blocks[0].index).replace(/\s+/g, '');
        const after = s.slice(blocks[0].index + blocks[0][0].length).replace(/\s+/g, '');
        if (before.length <= 80 && after.length <= 80) {
          s = best;
        }
      }
    }

    // 去掉开头常见寒暄行（最多清理 2 行）
    for (let i = 0; i < 2; i += 1) {
      const lines = s.split('\n');
      if (lines[0] && /^(好的|当然可以|没问题|以下是|下面是|这是为|为您|为你|优化后|改写后)/.test(lines[0].trim()) && lines[0].trim().length <= 36) {
        s = lines.slice(1).join('\n').trim();
      }
    }
    // 去掉围栏后残留的尾注说明
    s = s.replace(/\n{2,}(以上是|以上是为您|希望这份|你可以直接|如果你需要进一步|注[:：]\s*以上)[\s\S]*$/i, '').trim();
    return s;
  }

  /** 核心：合成专业提示词（离线即时生成，结构完整、无 undefined） */
  function composePrompt(domain, userInput, selections, extraNote) {
    const d = normalizeDomain(domain);
    const ideaRaw = String(userInput == null ? '' : userInput).trim();
    const idea = ideaRaw || '一个有故事感、值得认真打磨的主题（请自选一个具体、不烂俗的方向并写深写透）';
    const note = String(extraNote == null ? '' : extraNote).trim();
    const qs = buildQuestions(d, ideaRaw);
    const sel = selections && typeof selections === 'object' ? selections : {};

    const picked = {};
    for (const item of qs) {
      let val = sel[item.key];
      let opt = item.options.find((o) => o.value === val);
      if (!opt) {
        opt = item.options[0];
        val = opt.value;
      }
      picked[item.key] = { value: val, label: opt.label };
    }
    const noteLine = note ? `\n\n【额外补充要求】\n${note}` : '';
    let title = '';
    let promptText = '';
    let englishPrompt = '';
    let negativePrompt = '';
    let highlights = [];

    if (d === 'image') {
      const st = lookupFrag('image', 'visualStyle', picked.visualStyle.value, picked.visualStyle.label);
      const cam = lookupFrag('image', 'cameraLight', picked.cameraLight.value, picked.cameraLight.label);
      const pal = lookupFrag('image', 'ratioPalette', picked.ratioPalette.value, picked.ratioPalette.label);
      title = `画面提示词 · ${shortText(ideaRaw || '东方意境画面', 16)}`;
      promptText = [
        '【核心画面与叙事瞬间】',
        `画面主题：${idea}。请把这个想法转化为一个具体、有故事感的决定性瞬间：主体形象清晰鲜明，动作自然有张力，所处环境有真实细节与生活/时代质感，主次分明，不堆砌无关杂物。`,
        '',
        '【美术风格基调】',
        st.zh,
        '',
        '【镜头语言与构图】',
        cam.zh,
        '',
        '【光影色彩科学（60-30-10 法则）】',
        `${pal.zh} 光源方向统一明确，暗部保留细腻层次不死黑，高光柔和不过曝，拒绝廉价高饱和大红大绿撞色。`,
        '',
        '【材质与质感标准】',
        '超写实电影级美术置景细节：布料纤维与垂坠感、金属氧化磨损、木石肌理、空气尘埃与湿度反光均符合物理规律。人物五官结构准确自然，拒绝塑料脸、网红磨皮与 AI 过度平滑感。',
        '',
        '【画幅与生成参数】',
        `宽高比 --ar ${pal.ar}，画面精细度高，电影级色彩层次，直接出图无需后期解释。`
      ].join('\n') + noteLine;

      englishPrompt = [
        st.en,
        `depicting: ${idea}`,
        cam.en,
        pal.en,
        'unified directional lighting, rich shadow detail, 60-30-10 color harmony, physically based material textures, photorealistic film set quality, ultra-detailed',
        `--ar ${pal.ar} --style raw --q 2`
      ].join(', ') + (note ? `, ${note}` : '');

      negativePrompt = [
        '低画质，模糊，分辨率低，塑料皮肤，硅胶质感，网红磨皮脸，过度平滑，五官崩坏，大小眼错位，多余手指，手指粘连，手部畸形，肢体扭曲，多肢体',
        '廉价高饱和撞色，刺眼霓虹过曝，死黑无细节，灰蒙蒙雾感，卡通平涂，低幼动漫感，廉价 3D 游戏建模感，构图拥挤无留白，背景杂乱抢主体',
        '水印，logo，乱码文字，错误字幕，边框相框，签名，jpeg 压缩伪影'
      ].join('，');

      highlights = [
        pal.tag,
        picked.cameraLight.label.split('·')[0].trim(),
        '60-30-10 配色',
        '中英双语 Prompt',
        '抗塑料感负面词'
      ];
    } else if (d === 'video') {
      const mv = lookupFrag('video', 'cameraMove', picked.cameraMove.value, picked.cameraMove.label);
      const rh = lookupFrag('video', 'rhythm', picked.rhythm.value, picked.rhythm.label);
      const dur = lookupFrag('video', 'durationRatio', picked.durationRatio.value, picked.durationRatio.label);
      const ratioMatch = (dur.en.match(/\d+:\d+/) || ['16:9'])[0];
      title = `视频镜头提示词 · ${shortText(ideaRaw || '电影感镜头', 14)}`;
      promptText = [
        '【场景与人物一致性锚点（全程锁定）】',
        `核心场景与事件：${idea}。全片严格锁定主体人物的外貌特征、发型、服装款式与颜色、核心随身道具及所在空间方位；主体与镜头、背景陈设之间的相对位置关系稳定清晰，绝不越轴、绝不漂移。`,
        '',
        '【逐镜/运镜轨迹（单一主运动，起幅落幅明确）】',
        mv.zh,
        '',
        '【动作与情绪节拍设计】',
        rh.zh,
        '人物动作连贯有重量，重心转移符合物理惯性，视线方向始终看向画面内的真实目标点（不无故看镜头，除非主题明确要求直视）。',
        '',
        '【光影与电影质感】',
        '全片主光源方向、色温与光比保持一致（光影连续不穿帮），遵循 60% 基底色 + 30% 辅助色 + 10% 点睛色配色比例；35mm 电影镜头自然景深与动态范围，真实材质反光，自然运动模糊，拒绝过曝死白与塑料感。',
        '',
        '【生成参数与连续性铁律】',
        `${dur.zh} 严格禁止：中途换脸或五官崩坏、发型服装突然改变、手指畸变增生、道具凭空出现或消失、背景人群瞬移复制、镜头无意义猛甩/极速推拉/抽搐倍速、出现字幕水印或边框。`
      ].join('\n') + noteLine;

      englishPrompt = [
        `Cinematic single-take shot of: ${idea}`,
        mv.en,
        rh.en,
        'consistent key light direction and color temperature throughout, 60-30-10 film color palette, 35mm cinema lens shallow depth of field, physically accurate motion blur, hyper-real materials, locked character identity and wardrobe',
        'no cuts, no morphing face, no wardrobe change, no extra fingers, no camera shake jitter, no subtitles or watermark',
        `--ar ${ratioMatch}`
      ].join('; ') + (note ? `. ${note}` : '');

      negativePrompt = [
        '换脸，身份漂移，五官扭曲，发型突变，服装颜色改变，多余手指，手指融合，肢体穿模，空间越轴，背景瞬移，道具消失',
        '镜头抖动抽搐，无意义甩尾，画面闪烁跳变，运动模糊过度，慢动作注水，速度忽快忽慢，塑料皮肤，过曝死白，字幕，水印，边框'
      ].join('，');

      highlights = [
        picked.cameraMove.label.split('（')[0],
        picked.rhythm.label.split('（')[0],
        dur.tag,
        '锚点锁定防穿帮',
        'Seedance/可灵/万相可用'
      ];
    } else if (d === 'joke') {
      const scMap = {
        work: { label: '职场打工人日常（开会、画饼、加班、已读不回）', tip: '抓住「嘴上说的」和「实际干的」之间的虚伪落差，用会议室黑话与真实生存本能的错位制造笑点' },
        daily: { label: '日常生活反差（减肥、外卖、早睡失败、月底吃土）', tip: '抓住人「flag 立得有多狠，现实打脸就有多快」的自我欺骗瞬间' },
        tech: { label: '科技与程序员日常（需求变更、bug、AI 的人工智障时刻）', tip: '用技术人的严谨逻辑去解释荒诞现状，或让 AI 一本正经地犯低级常识错误' },
        absurd: { label: '无厘头冷幽默与逻辑错位', tip: '用极其严肃、科学、哲学的逻辑推导出一个荒诞到家的结论，冷面到底' },
        family: { label: '亲友相处神逻辑（爸妈语录、朋友互怼、催婚）', tip: '用亲人「神一样的脑回路跳跃」制造既真实又无语的喜剧效果，温暖不刻薄' }
      };
      const stMap = {
        twist: { label: '三段神转折', tip: '前两句用极其正常的逻辑建立预期（最好字数节奏对称），第三句突然掉转方向给一个意料之外、细想又合情合理的反转' },
        deadpan: { label: '一本正经的荒谬（冷面吐槽）', tip: '模仿新闻通报、学术论文摘要、产品说明书或公司公告的严肃口吻，冷静地陈述一件极度离谱的事情，全程不笑场' },
        wordplay: { label: '谐音 / 双关语言错位', tip: '找一个天然有双关或谐音空间的关键词做支点，铺垫时引导读者往 A 意思理解，最后半句让它滑向 B 意思；要巧，不要硬凑' },
        callback: { label: '回环铺垫梗（首尾呼应）', tip: '开头看似随口提一个不重要的道具、习惯或一句话，让它自然地退场；结尾用同一个意象或台词在新语境下原样砸回来，产生二次爆笑' }
      };
      const lnMap = {
        short: { label: '一句话短梗/冷笑话', rule: '总字数严格控制在 60 字以内。一句话或两句极简短对话完成，像手术刀一样干脆，落点最后一个字收住。' },
        story: { label: '小故事反转笑话', rule: '字数 100–180 字。有人物对话和具体场景画面，节奏快，不写环境抒情描写，把 80% 的笔墨留给最后一轮的对话交锋。' },
        group: { label: '适合发群里的段子', rule: '字数 80–140 字。读起来像朋友亲身经历或刚听来的真事，口语化、带点自嘲吐槽感，绝不说教。' },
        three: { label: '3 个不同角度的短梗', rule: '一共输出 3 个互不重复的短笑话，每个严格控制在 60 字以内，分别用「1.」「2.」「3.」编号，角度不能雷同。' }
      };
      const sc = scMap[picked.scene.value] || { label: picked.scene.label, tip: '从主题里的真实细节找荒诞落差' };
      const st = stMap[picked.structure.value] || { label: picked.structure.label, tip: '铺垫预期再反转' };
      const ln = lnMap[picked.length.value] || { label: picked.length.label, rule: picked.length.label };

      title = `笑话创作提示词 · ${shortText(ideaRaw || '冷幽默', 14)}`;
      promptText = [
        `你是一位给脱口秀开放麦和情景喜剧供稿的资深喜剧编剧，最擅长写「冷面好笑、不尬不油」的中文笑话。`,
        '',
        `【创作命题】`,
        `请围绕「${idea}」这一核心主题（或关键词）创作笑话。`,
        '',
        '【题材切口】',
        `方向：${sc.label}。创作秘诀：${sc.tip}。`,
        '',
        '【结构与反转技巧】',
        `采用「${st.label}」技巧：${st.tip}。铺垫部分一定要短，信息给得刚刚好，把全部惊喜压到最后一句。`,
        '',
        '【受众与篇幅硬约束】',
        `${ln.label} —— ${ln.rule}`,
        '',
        '【喜剧禁忌（违反任意一条即失败重写）】',
        '1. 绝对禁止解释笑点！不要在后面加括号解释、点评「笑死我了」或科普梗的来源。',
        '2. 绝对禁止在笑话里加 emoji、颜文字（如 😂🤣🐶）或「哈哈哈」替读者笑。',
        '3. 拒绝陈词滥调与远古网络烂梗（如小明滚出去、企鹅北极熊冰箱、谐音「耗子尾汁」类），必须现场原创。',
        '4. 不拿残障、地域、外貌缺陷开低俗玩笑，不说教、不灌鸡汤、结尾不升华。',
        '5. 不要写任何开场白（不要写「好的，给你讲一个笑话：」），直接输出笑话正文本身。'
      ].join('\n') + noteLine;

      negativePrompt = '解释笑点，emoji 表情，开场白客套，烂俗网络老梗，低俗人身攻击，结尾升华讲道理，强行押韵喊麦';
      highlights = [st.label, ln.label.split('（')[0], '严禁解释笑点', '可直接让本地模型写笑话'];
    } else {
      // writing / coding / general 高质量任务提示词
      const byDomain = {
        writing: {
          titlePrefix: '写作提示词',
          sections: [
            ['文风与口吻', {
              koreeda: '采用是枝裕和式的克制温柔笔法：不直接喊口号煽情，把情绪藏在具体的物件、天气、动作细节和人物欲言又止的停顿里，余味悠长。',
              wkw: '采用王家卫式的都市独白美学：画面感强的意象叠加、精确到奇怪的数字细节、若有所思的冷幽默比喻与回味金句，节奏慵懒疏离。',
              sharp: '采用犀利清醒的观点表达：观点鲜明，一针见血，敢说真话；用短句和反问制造节奏，逻辑严密，不骑墙不和稀泥。',
              warm: '采用温暖松弛的朋友聊天口吻：像深夜里懂你的朋友在说话，有共情力但不过度谄媚，句子有温度，结尾给人一点实在的力量。',
              pro: '采用专业干练的商务/专栏笔触：信息密度高，逻辑层次分明，用词精准得体，删掉一切可有可无的修饰词。'
            }, picked],
            ['叙事结构', {
              hookTwist: '结构：第一句就是强钩子（反常现象、犀利结论或悬念画面，禁止从天气和背景介绍写起）→ 中段 2–3 个具体情节/细节层层推进 → 结尾落在一个让人愣一下或心头一暖的画面上。',
              painTurn: '结构：精准戳中目标人群正在经历的具体痛点场景 → 转折给出反直觉的新认知或新视角 → 用一句朗朗上口、可单独摘抄的金句收尾。',
              scenes: '结构：用三个时间、空间或情感递进的「具体生活切片画面」串联全文（如清晨/黄昏/深夜，或开始前/过程中/结束后）→ 最后只用一句话轻轻点题。',
              versions: '输出形式：请直接给出 3 个风格明显不同的完整版本（例如：文艺克制版 / 犀利幽默版 / 极简金句版），用「版本一/二/三」分隔，让我直接挑。'
            }, picked]
          ]
        },
        coding: {
          titlePrefix: '编程提示词',
          sections: [
            ['运行环境与技术栈', {
              py: '技术栈限定：Python 3.10+，优先只用标准库（确需第三方库时先说明安装命令与理由），代码需兼容 Windows 路径与 UTF-8 中文编码。',
              node: '技术栈限定：Node.js 20+，优先使用原生 ES Module 与内置模块（fs/promises、path 等），零第三方依赖优先。',
              html: '技术栈限定：纯 HTML5 + CSS3 + 原生 JavaScript，全部写在一个 .html 文件里（内联 <style> 和 <script>），不依赖外部 CDN，双击浏览器即可运行。',
              cpp: '技术栈限定：C++17 及以上标准，使用现代 C++ 智能指针与标准库容器，附带 g++ 编译命令。',
              sql: '技术栈限定：标准 SQL（注明兼容 MySQL 8 / PostgreSQL 常用语法），表结构与字段名清晰，附示例建表数据。'
            }, picked],
            ['工程质量标准', {
              prod: '交付标准：给出完整可直接运行的代码（不要省略号占位「// 其余略」），关键逻辑加简洁中文注释，必须处理文件不存在、空输入、类型不符、权限或超时等常见异常，错误提示清晰可读。',
              minimal: '交付标准：给出最精炼的核心实现，重点把输入输出约定、时间/空间复杂度以及至少 3 个容易踩坑的边界条件列清楚。',
              planFirst: '交付方式：先不要直接写长篇代码。先给出 2 种实现方案的简要对比（思路、优缺点、适用场景）并推荐其一，等我确认或说明选择后再给完整代码。',
              refactor: '交付标准：在完全保持原有对外接口与行为兼容的前提下重构，先列出「原代码的问题点」清单，再给重构后完整代码和改动对照说明。'
            }, picked],
            ['解释与验证', {
              concise: '解释要求：代码块后只用 3–5 个要点说明关键设计，并附上一条可以直接复制运行的命令示例。',
              detail: '解释要求：在核心模块之间分段插入简明原理解析（数据怎么流动、为什么这么设计），帮助初学者真正看懂。',
              unitTest: '验证要求：除了主代码，额外给出一个可直接运行的测试代码块，包含正常路径、边界值和异常输入共至少 5 组断言测试。',
              onlyCode: '输出要求：只输出代码块本身，不要在代码块前后写任何解释文字、运行教程或客套话。'
            }, picked]
          ]
        },
        general: {
          titlePrefix: '通用提示词',
          sections: [
            ['专家角色与视角', {
              expert: '请你以深耕该领域 10 年以上的实战专家身份作答：用内行人的判断标准和真实踩坑经验说话，给结论的同时点出新手最容易忽略的关键细节。',
              consultant: '请你以我的私人顾问身份作答：耐心、细致、替我着想；若需求里缺了会影响最终结果的关键信息，先用最多 3 个精准问题向我确认，其余部分直接给出专业方案。',
              reviewer: '请你以犀利、客观、只对事实负责的专业评审身份作答：不要迎合我原有的想法，直接指出逻辑漏洞、风险点和想当然的地方，并给出更好的替代方案。',
              creative: '请你以跨界创意搭档的身份作答：跳出行业惯性思维，给出 2–3 个反常识或跨领域借鉴的切入点，再用最可落地的方式展开其中最亮眼的一个。'
            }, picked],
            ['深度与思考方式', {
              brief: '思考深度：拒绝长篇大论，结论先行。第一句话直接给出核心答案，随后最多列 3 个最关键的要点支撑（全文控制在 300 字内）。',
              deep: '思考深度：做结构化深度拆解。先给一句话核心判断，再从「核心原因 / 具体做法 / 潜在风险与反例」三个维度展开论证，每部分配具体例子而非空谈理论。',
              socratic: '思考方式：用苏格拉底式引导与我对话。先不要一次性倾倒答案，先通过 2–3 个环环相扣的关键问题帮我理清已知条件和目标，再根据我的回答给出最终建议。',
              compare: '思考方式：给我 2–3 条不同策略的完整路径，用表格横向对比它们的成本、难度、见效周期和风险，最后明确推荐其中一条并说明理由。'
            }, picked],
            ['输出格式与表达', {
              prose: '格式要求：用自然流畅的中文段落表达（关键结论句加粗），不要过度切分琐碎列表，段落之间留白干净。',
              markdown: '格式要求：使用清晰的 Markdown 二级/三级小标题和编号列表组织内容，层级不超过两层，方便快速扫读。',
              table: '格式要求：核心对比信息必须用规范的 Markdown 表格呈现（列名明确，单元格文字精炼），表格外再用两三句话补充要点。',
              readyToUse: '格式要求：直接交付可落地使用的成品（文案、方案正文或模板），不要写「以下是为您生成的内容」这类说明，不要在成品里夹杂给 AI 的批注。'
            }, picked]
          ]
        }
      };

      const conf = byDomain[d] || byDomain.general;
      const renderMap = (sec, value, fallbackLabel) => {
        const m = sec[1][value];
        return typeof m === 'string' && m ? m : String(fallbackLabel || '');
      };
      title = `${conf.titlePrefix} · ${shortText(ideaRaw || '通用任务', 14)}`;
      const keyForSection = (titleText) => {
        if (d === 'writing') return titleText === '文风与口吻' ? 'tone' : 'flow';
        if (d === 'coding') return titleText === '运行环境与技术栈' ? 'stack' : (titleText === '工程质量标准' ? 'eng' : 'explain');
        return titleText === '专家角色与视角' ? 'role' : (titleText === '深度与思考方式' ? 'depth' : 'format');
      };
      const body = conf.sections
        .map((sec) => {
          const k = keyForSection(sec[0]);
          return `【${sec[0]}】\n${renderMap(sec, picked[k].value, picked[k].label)}`;
        })
        .join('\n\n');
      promptText = [
        `【任务目标】\n请帮我处理以下事项：${idea}`,
        body,
        '【通用质量与去 AI 味约束】\n- 内容具体扎实：多给真实细节、可执行步骤或具体例子，少用空泛形容词。\n- 严禁 AI 套话：不使用「在……的今天」「总而言之」「赋能」「闭环」等陈词滥调，不寒暄、不恭维。\n- 诚实可信：不确定的事实直接说明，不编造数据或来源。'
      ].join('\n\n') + noteLine;
      negativePrompt = 'AI 八股套话，开场白客套，空洞形容词堆砌，重复啰嗦，跑题，编造数据';
      highlights = Object.keys(picked).length ? [
        String(picked[qs[0].key].label).split('（')[0],
        '去 AI 腔约束',
        '可直接粘贴给模型'
      ] : ['去 AI 腔约束'];
    }

    const fullCopyText = promptText;
    return { domain: d, title, promptText, englishPrompt, negativePrompt, fullCopyText, highlights };
  }

  const PromptStudio = {
    DOMAINS,
    DOMAIN_KEYS,
    normalizeDomain,
    detectDomain,
    buildQuestions,
    defaultSelections,
    composePrompt,
    optimizePromptOffline,
    buildSystemOptimizeMetaPrompt,
    extractPromptFromReply
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = PromptStudio;
  else global.PromptStudio = PromptStudio;
})(typeof window !== 'undefined' ? window : globalThis);
