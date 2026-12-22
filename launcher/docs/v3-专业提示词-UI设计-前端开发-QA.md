# Llama 启动台 v3.0.0 · 专业提示词手册（UI 设计 / 前端开发 / QA 系统测试）

> 这份文档把「我想做一个好看的 llama.cpp 桌面智能体工具」这个想法，翻译成三份可以直接复制给对应角色（或模型 / 协作者）的专业提示词，并附上每份提示词在 v3.0.0 里的落地对照。
> 用法：三段提示词可以独立粘贴，也可以按 **UI 设计 → 前端开发 → QA 系统测试** 的顺序串联；第 0 节是三方共用的背景与约束，粘贴任一段时建议一并带上。

---

## 0. 三方共用背景（Common Brief）

```text
【项目】Llama 启动台（Llama Launcher）—— llama.cpp build 13605 · Vulkan x64 的 Windows 桌面客户端（Electron 45.6.1，渲染层无框架：index.html + style.css + chat-core.js + agent-core.js + app.js）。
【现状】v2.0.0 已交付：深墨 / 月白 / 朱砂 60/30/10 磨砂玻璃风，会话列表 + 设置抽屉 + 流式聊天 + 模型下拉选择器（每 4 秒轮询 /v1/models）。
【目标】v3.0.0 升级为「llama.cpp 本地智能体工作台」：能加载 / 卸载模型，能用不同智能体对话，能导出会话。
【技术事实（不得臆造）】
- 后端是 llama.cpp 的 router 模式：GET /v1/models（= /models）返回 {data:[{id, status:{value:"unloaded"|"loading"|"loaded"|"failed", args:[... --port N]}}]}；
  POST /models/load {"model":id} → {"success":true}（异步：loading → loaded；不存在 404）；POST /models/unload {"model":id} → {"success":true}（未知 400）。
  llama.cpp 子实例会拒绝带浏览器 Origin 的请求（403 "Browser requests must go through the router"），所有请求必须走 router 端口。
- 渲染层安全边界：contextIsolation + sandbox，无 Node 集成；只通过 window.launcher（preload）与主进程通信，以及 fetch http://127.0.0.1:<port>（CSP connect-src 白名单）。
- 主进程会「接管」外部已在运行的 llama 服务（此时不负责停止、不允许自动改端口）。
【硬约束】
- 保留 v2 全部元素 id / 类名 / data-* / localStorage 键（llamaLauncher.conversations.v2、llamaLauncher.model.v2）以保证回归脚本不破。
- 不引入前端框架与构建链；不新增 npm 运行时依赖；中文界面；Windows 10/11 x64。
- 图标一律内联 SVG，禁止 emoji；禁止刺眼全屏渐变、塑料质感、AI 廉价感；正文 ≥ 12px，说明文字 ≥ 11px。
- 产物路径：源码 launcher\src\...；测试脚本 launcher\scripts\...；截图与报告 launcher\dist\smoke\。
- 回复语言：中文，结论先行；优先级 P0（必须）→ P3（可选）分批次连续执行，不中途反问。
```

---

## 1. UI 设计提示词

```text
你是资深桌面端 UI / 视觉设计师（服务过工具类 SaaS 与专业创作软件）。请为「Llama 启动台 v3.0.0」输出一套信息架构 + 视觉规范，交付物是可以直接交给前端开发的「设计说明」，不是空泛形容词。

【设计基调】
- 延续「深墨 60% · 月白 30% · 朱砂 10%」：深墨为底，月白做文字与描边，朱砂只给了「主操作 / 当前项 / 强调」。可以参考东方美学里的朱泥印章与宣纸留白，但不要出现任何直白的古风装饰。
- 磨砂玻璃面板、胶片颗粒、柔和高光边缘；不要大面积高饱和渐变，不要紫色科幻霓虹，不要 emoji。
- 字体层级：页面标题 24–28px 半粗、卡片标题 15–16px、正文 13px、辅助说明 12px、微标签 11px 且只给不关键的状态信息。中文行高 1.5–1.7。

【信息架构（三工作区）】
- 左侧栏固定 280px：顶部 3 个导航 tab「对话 / 模型 / 智能体」（带 SVG 图标 + 文案，当前项朱砂描边 + 浅朱砂底），中间内容按 tab 切换（对话=会话列表+新建对话；模型=模型目录路径+选择目录/打开目录+模型数；智能体=新建智能体+全部智能体列表，标出「当前 / 内置 / 自定义」），底部固定「服务卡片」（状态点、运行计时、地址、启动/停止、日志）。
- 右侧主区同一时刻只显示一个视图：
  1) 对话：顶部工具条（模型选择器胶囊 + 当前智能体 chip + 导出 / 清空 / 官方 WebUI），会话区，底部输入区（输入框 + 发送/停止，下方一行「温度 0.70 · 上下文 默认 · 智能体 通用助手」）。欢迎页 = 智能体图标徽记 + 标题 + 3 张建议卡。
  2) 模型：页面头（标题 + 一句说明 + 右侧「选择目录 / 打开目录 / 刷新」），4 格统计条（模型目录 / 已发现 / 已加载 / 推理后端），模型卡片网格（≥300px 自适应两列）。卡片 = 图标 + 模型名 + 文件名 + 状态 chip（未加载灰 / 加载中琥珀 / 已加载竹绿 / 加载失败朱砂）+ 元信息（磁盘大小 · 实例端口 · 当前对话模型）+ 按钮行（主按钮朱砂描边：加载到 GPU / 卸载 / 重试加载 / 用它对话）。空状态 = 徽记 + 标题 + 说明 + 主按钮，服务未启动与无模型两种文案要区分。
  3) 智能体：页面头（标题 + 说明 + 「+ 新建智能体」），卡片网格：图标 + 名称 + 徽标（当前 / 内置 / 自定义）+ 一句话简介 + 系统提示词预览（固定两行高度，不许出现半行截断）+ 温度与建议开场数 + 按钮（开始对话 / 复制为我的 / 编辑 / 删除）。内置智能体不可编辑删除，只可「复制为我的」。
- 弹窗（新建/编辑智能体）：磨砂遮罩 + 居中面板（宽 560px 内），标题、名称、8 个图标单选行、简介、系统提示词多行、温度滑杆 + 数值、建议开场（每行一条最多 3 条）、错误提示行、底部「取消 / 保存」。键盘：Tab 焦点环、Esc / 遮罩 / 取消关闭并把焦点还给触发按钮、打开时焦点落在名称框。
- Toast 提示位于底部居中、浮于输入区上方；错误用朱砂色，成功用竹绿色。

【状态与细节】
- 按钮都有 hover / active / focus-visible / disabled 四态；禁用要看得懂为什么（title 说明「服务未启动」等）。
- 加载中、流式生成中要有明确的进行中文案与进度感（如「加载中…」），但动效只用来解释状态，不做无意义漂浮动画。
- 长文件名、长路径、长模型名用省略号 + title 全文；模型目录路径允许换行但不要拆得难看。

【请输出】
1) 信息架构图（文字树状）；
2) 每个视图的组件清单 + 尺寸 / 间距 / 圆角 / 描边 token（用 CSS 变量表：颜色、间距 4/8/12/16/20/24、圆角 8/12/16/20、阴影、字阶）；
3) 三种可选的布局变体（例如：左侧栏三 tab / 顶部三 tab / 图标窄栏）并各给一句取舍结论，推荐其中一个；
4) 自检清单：列出 6 条「如果出现就算不合格」的反例（例如 emoji 图标、过小字体、半行截断、主按钮泛滥、空状态无引导、不区分服务未启动与无模型）。
```

**在 v3.0.0 里的落地**：采用「左侧栏三 tab」方案；token 全部写进 `style.css` 顶部变量与 v3 追加段；徽记 / 图标用 `agent-core.js` 的 8 个 SVG glyph 与 `MODEL_GLYPH_SVG`；三种空/异常状态（服务未启动、无模型、加载失败）分别给文案与操作；`ac-prompt` 固定两行高度修掉半行截断。

---

## 2. 前端开发提示词

```text
你是资深 Electron 桌面应用前端工程师。请把上一节的设计落地到「Llama 启动台 v3.0.0」，要求代码可直接运行、可回归、可打包。

【实现范围】
A. 三工作区与导航
   - index.html 保留 v2 的 #chatPanel 结构，新增 #viewModels / #viewAgents 两个视图容器；body.dataset.view 表示当前视图（chat|models|agents）；侧栏 #sideChat / #sideModels / #sideAgents 随视图切换；导航 tab 用 data-view。
   - 视图切换要刷新对应数据（模型视图触发一次模型列表刷新；智能体视图重渲染列表与卡片）。
B. 模型中心（真 API，不 mock 假状态）
   - 进入页面或点击刷新时 GET /v1/models，解析 status.value 映射为 unloaded/loading/loaded/failed；从 status.args 里解析 --port 作为「实例端口」；磁盘大小来自主进程 llama:scanModels 返回的 files。
   - 点「加载到 GPU」→ POST /models/load {model:id}，请求发出后卡片进入「请求中…」，响应后 700ms 快速轮询直到没有任何模型处于 loading；失败给出 toast 并把卡片标为 failed（「重试加载」）。「卸载」同理 POST /models/unload。
   - 服务未启动时加载/卸载/用它对话按钮禁用并 title 说明。
   - 「用它对话」= 选中该模型 + 切回对话视图 + 欢迎页；若已选中则显示「当前使用中」。
C. 智能体系统（复用纯函数，便于单测）
   - 新建 agent-core.js（UMD 风格：window.AgentCore + module.exports），提供 8 个 SVG glyph、6 个内置智能体（general / coder / writer / translator / summarizer / coach；字段 id,name,icon,desc,prompt,temperature（general 为 null 表示跟随全局）,suggestions[≤3]）、自定义智能体的读写校验（localStorage 键 llamaLauncher.agents.v3，当前智能体键 llamaLauncher.agent.v3）、以及 buildConversationMarkdown(conv)。
   - 内置智能体加 builtin 标记：只显示「内置」徽标与「复制为我的」，不出现编辑 / 删除；自定义可编辑、删除走「两步确认」（第一次点变「再点一次确认」，约 3 秒后自动复位）。
   - 编辑器弹窗：#agentModal，校验空名称并聚焦名称框、名称/简介里回车保存、Esc / 遮罩 / 取消关闭并恢复焦点、Tab 焦点环；保存后自动设为当前智能体。
   - 「开始对话」：流式中禁止切换；设 activeAgentId、清空当前会话指针、切回对话视图并刷新欢迎页标题（内置用 welcome 字段，自定义用「和「名字」聊聊吧」）与建议卡。
D. 对话增强
   - 顶部加当前智能体 chip（点击回智能体视图）、导出按钮（生成 Markdown → window.launcher.saveText → 主进程保存对话框或环境变量 LLAMA_SAVE_TEXT_PATH 直写，返回 {saved,path} 或 {saved:false,canceled}）。导出内容含会话标题、模型、智能体、创建时间、每轮「用户 / 助手（含每个智能体的名字）」，错误与停止标记也要写入，不能丢。
   - 请求拼装 resolveChatConfig(agent, settings)：systemPrompt = agent.prompt + "\n\n" + settings.systemPrompt（各自 trim，空则跳过）；temperature = agent.temperature ?? settings.temperature。底部参数行实时显示最终温度与智能体名（沿用「温度 0.70 · 上下文 默认 · 智能体 通用助手」文案格式）。
   - 会话对象新增 agentId（键仍用 llamaLauncher.conversations.v2）；切换会话时同步 activeAgentId；会话列表项用小 glyph 标出所用智能体。流式生成中禁止切会话 / 删会话 / 切智能体 / 编辑智能体 / 导出。
E. 主进程与预加载
   - preload 暴露 saveText(payload)；main 注册 app:saveText，优先读环境变量 LLAMA_SAVE_TEXT_PATH（自动化测试用），否则 dialog.showSaveDialog；返回结构要稳定。
   - runSmokeTest 升级为覆盖三工作区、弹窗、抽屉、服务启停与无残留，并产出 v3-dev-*.png 截图与报告。

【工程与验收】
- 纯函数（状态映射、配置合并、Markdown 导出、自定义智能体校验）放 agent-core.js / chat-core.js，新写 scripts\test-agent-core.js 断言；现有 test-chat-core.js 必须保持全绿。
- 所有网络异常、非 2xx（读 error.message）、超时、用户停止都要走到确定的 UI 状态，不许卡在「生成中」。
- 禁用态不能替代逻辑守卫：处理函数内部仍要判断流式状态与可用性。
- 不引入框架、不引入新依赖；不修改 CSP 放行任意源；不删除 v2 任何 id / 类名 / data-*。
- 交付时列出：改动文件清单、关键函数、如何跑单测与冒烟、已知限制。
```

**在 v3.0.0 里的落地**：`agent-core.js`（新增，14 测）、`index.html`（重写，保留 v2 id）、`style.css`（追加 v3 段）、`app.js`（约 1900 行，三工作区 + 智能体 + 导出）、`preload.js`（+saveText）、`main.js`（+app:saveText、runSmokeTest 重写）、`scripts/test-agent-core.js`、`scripts/test-e2e-mock.js`。

---

## 3. QA 系统测试提示词

```text
你是高级软件评测师 + 系统测试老师傅。请对「Llama 启动台 v3.0.0」做上线前质量把关：像真实用户一样反复点每一处功能，不只跑一遍 happy path，还要主动找茬、定位、修完再回归。结论要可追踪、可复现。

【测试对象与入口】
- 源码态：node node_modules\electron\cli.js . --smoke-test --smoke-shot=dist\smoke\v3-dev.png（自动冒烟，产出报告与截图）
- 单测：node scripts\test-chat-core.js、node scripts\test-agent-core.js（纯 Node，无 Electron）
- 协议端到端（确定性）：node scripts\test-e2e-mock.js —— 内置 Node mock llama-server（127.0.0.1:9931，/health、/v1/models、/models/load|unload 状态机、/v1/chat/completions SSE，可模拟 500 错误与慢速流），经 CDP（9333）驱动真实渲染层；脚本自己备份 / 还原 settings.json、清理 localStorage 与临时目录。
- 真实模型回归：node scripts\test-e2e-chat.js <模型目录>（v2 用例保持兼容）；node scripts\test-e2e-real-models.js <模型目录>（v3 模型加载 / 卸载 / 对话，真实 router）。
- 打包态：dist\win-unpacked\Llama 启动台.exe --smoke-test；安装包静默安装后对 %LOCALAPPDATA%\Programs\llama-launcher\Llama 启动台.exe 再跑冒烟与正常打开关闭。

【必须覆盖的风险矩阵（每项写：用例、操作、期望、证据）】
1 导航与布局：三个 tab 切换、body.dataset.view、侧栏面板切换、当前项高亮、窗口关闭后再次打开保持用户设置。
2 模型中心：未启动服务时按钮禁用；加载 → 请求中 → loading → loaded（chip、统计「已加载 1 个」、实例端口显示）；重复点击；卸载后进程释放；加载失败 → 「重试加载」→ 成功；空目录 / 不存在的目录 / 未知模型 id（404）/ 未知卸载 id（400）的错误提示；目录切换后卡片刷新。
3 智能体：6 个内置齐全且显示「内置」徽标、无编辑/删除；新建（空名校验并聚焦、温度滑杆、8 图标单选、建议开场最多 3 条、回车保存）；复制为我的；编辑保存生效；两步删除超时自动复位；当前智能体切换、欢迎页标题与建议卡、会话列表 glyph、切回旧会话恢复 chip。
4 对话核心：建议卡发送、流式增量、停止生成（已停止标记）、错误分支（500 → 朱砂 toast + 消息错误条，可继续发送）、慢速流中禁止切智能体 / 切会话 / 删会话 / 编辑 / 导出、停止后可切换、多轮上下文、Markdown / 思考折叠、tok/s。
5 参数合并：全局温度改动后固定温度智能体保持自己的温度、跟随型（通用助手）跟随全局；systemPrompt 为「智能体提示词 + 空行 + 全局提示词」，全局为空时无多余空行；请求体里 model / temperature / messages 实际值；底部参数行文案与生效值一致。
6 导出：Markdown 结构（标题 / 模型 / 智能体 / 时间 / 角色前缀）、错误与停止标记保留、取消保存不报错、LLAMA_SAVE_TEXT_PATH 直写。
7 服务与生命周期：自动启动、手动启停耗时、外部服务接管（不允许改端口并 toast 提示，停止按钮禁用）、日志滚动与落盘、关闭窗口（含运行中）无 llama.exe 残留、单实例。
8 安装与升级：3.0.0 覆盖 2.0.0 静默安装、文件版本号、快捷方式、安装版冒烟、安装版正常打开健康检查。
9 视觉复核：逐张查看截图，查空状态无引导、徽标错位、半行截断、文字溢出、不可读对比度、禁用态含糊。
10 兼容回归：v2 的 test-chat-core 15 项、test-e2e-chat 全链路必须在新代码上通过。

【缺陷处理与发布判断】
- 每个 Bug 用固定模板：级别（S1 阻断 / S2 严重 / S3 一般 / S4 建议；或 P0–P3）、现象、证据（哪一行日志 / 哪张截图 / 哪个断言）、根因、修复、回归结果。
- 至少做 5 轮「测试 → 缺陷 → 修复 → 回归」，每轮增量补场景；测试脚本自身的问题也要如实记录并修正（例如期望值写错、比较字符串写错），不得把测试问题伪装成通过。
- 报告末尾给出明确发布判断：通过 / 有条件通过 / 不通过，并声明未验证项与残余风险。
- 测试结束后清理临时物（临时模型目录、临时导出文件、测试 localStorage），不动用户真实会话与设置。
```

**在 v3.0.0 里的落地**：`scripts\test-e2e-mock.js`（协议端到端，约 40 条断言）、`scripts\test-e2e-real-models.js`（真实 router 加载 / 卸载 / 对话）、`scripts\test-agent-core.js`（14 项）、`scripts\test-e2e-chat.js`（v2 回归）；缺陷清单与结论见《QA测试报告-v3.0.0.md》。

---

## 4. 三段提示词如何协同（工作流）

| 阶段 | 角色 | 产出 | 交给下一方的「准入条件」 |
| --- | --- | --- | --- |
| 1 | UI 设计 | 信息架构 + token 表 + 3 个布局方案 + 反例清单 | 每个视图都有空 / 加载 / 异常 / 禁用状态定义 |
| 2 | 前端开发 | 可运行代码 + 单测 + 冒烟脚本 | 单测全绿、冒烟通过、不改 v2 契约 |
| 3 | QA 系统测试 | 用例矩阵 + 缺陷清单 + 发布判断 | P0 / S1–S2 缺陷清零或有明确说明 |
| 4 | 回到 UI / 前端 | 按截图复核修视觉缺陷、按 QA 缺陷修逻辑 | 修完重跑第 3 阶段的全部脚本 |

> 小提示：给任何一个模型的提示词越接近「有具体技术事实 + 有验收标准 + 有禁止项」，产出越稳定；上面三段里的「技术事实」与「禁止项」不要删。