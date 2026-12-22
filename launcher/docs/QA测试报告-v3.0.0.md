# QA 测试报告 · Llama 启动台 v3.0.0

| 项目 | 内容 |
| --- | --- |
| 被测版本 | 3.0.0（Electron 45.6.1 / electron-builder 26.18.0 / llama.cpp b13605 Vulkan x64） |
| 被测对象 | 源码态（`launcher\src\**`）、win-unpacked 打包版、NSIS 安装版 |
| 测试环境 | Windows 11 x64 本机；Node v22.23.2；测试模型 Qwen2.5-0.5B-Instruct Q4_K_M（468.6 MB） |
| 测试方法 | 纯函数单测 + 内置 mock 协议端到端（CDP 驱动真实渲染层）+ 真实 llama-server router 端到端 + 自动冒烟（源码 / 打包 / 安装）+ 截图人工复核 |
| 测试轮次 | 6 轮「测试 → 缺陷 → 修复 → 回归」+ 1 轮全量收尾重跑 |
| 发布判断 | **通过**（无未关闭的 P0 / P1 缺陷；残余风险见第 6 节） |

---

## 1. 自动化套件与最终结果

| 套件 | 命令 | 覆盖 | 结果 |
| --- | --- | --- | --- |
| chat-core 单测（v2） | `node scripts\test-chat-core.js` | SSE 解析、跨 chunk 断行、Markdown、HTML 注入防护 | **15 / 15 通过** |
| agent-core 单测（v3 新增） | `node scripts\test-agent-core.js` | 内置智能体、自定义校验、配置合并、状态映射、导出 Markdown | **14 / 14 通过** |
| mock 协议端到端（v3 新增） | `node scripts\test-e2e-mock.js` | 三工作区 UI + 模型加载 / 卸载 / 失败重试 + 智能体 CRUD + 对话全链路 + 导出 + 设置合并 | **PASS（`E2E_MOCK_PASS`）** |
| v2 真实模型回归 | `node scripts\test-e2e-chat.js <modelsDir>` | v2 全链路在 v3 渲染层上重跑 | **PASS（`E2E PASS`）** |
| v3 真实模型 e2e（新增） | `node scripts\test-e2e-real-models.js <modelsDir>` | 真实 router：加载 / 卸载 / 用它对话 / 进程回收 | **PASS（`E2E-REAL PASS`）** |
| 开发版冒烟 | `node node_modules\electron\cli.js . --smoke-test --smoke-shot=dist\smoke\v3-dev.png` | 三工作区、弹窗、抽屉、服务启停、无残留、运行中退出 | **PASS（exit 0）** |
| 打包版冒烟（win-unpacked） | `dist\win-unpacked\Llama 启动台.exe --smoke-test --smoke-shot=…\v3-packaged.png` | 同冒烟，走 `resources\llama\llama.exe` | **PASS（exit 0）** |
| 安装版冒烟 | `%LOCALAPPDATA%\Programs\llama-launcher\Llama 启动台.exe --smoke-test …` | 同冒烟 | **PASS（exit 0）** |
| 安装版正常打开 | 双击启动 → `/health` → 关闭窗口 | 自动启动、升级保留旧设置、退出清理 | **PASS（904 ms 就绪，退出后 0 残留）** |

最终收尾重跑（第 7 轮）：`test-chat-core`、`test-agent-core`、`test-e2e-mock` 均通过，mock 报告见 `dist\smoke\v3-mock.report.txt`。

---

## 2. 用例矩阵与执行证据

| # | 领域 | 操作 / 场景 | 期望 | 结果 | 证据 |
| --- | --- | --- | --- | --- | --- |
| N1 | 导航 | 启动后初始视图 | `view=chat`，顶部 3 个导航 tab，`#viewChat` 可见 | 通过 | `v3-dev.report.txt` 第 1 行 `view:"chat",navTabs:3` |
| N2 | 导航 | 切到「模型」 | `#viewModels` 显示、对话视图隐藏、统计条存在 | 通过 | `modelsView={…shown:true,chatHidden:true,hasStats:true}` |
| N3 | 导航 | 切到「智能体」 | 6 张 `.agent-card`、侧栏 6 项 | 通过 | `agentsView cards:6 sidebarItems:6` |
| N4 | 导航 | 回到「对话」 | 智能体 chip 显示「通用助手」、3 张建议卡 | 通过 | `backChat agentChip:"通用助手",suggestions:3` |
| M1 | 模型中心 | 服务未启动进入模型视图 | 空状态标题「模型服务未启动」，步骤指引隐藏，主按钮为「选择模型目录」 | 通过 | `v3-dev-models.png` / `v3-packaged-models.png` |
| M2 | 模型中心 | mock 服务启动后自动发现 3 个模型 | 卡片 3 张、统计「已发现 3 个模型」「已加载 0 个」 | 通过 | `v3-mock-models.png` |
| M3 | 模型中心 | 点「加载到 GPU」（mock-alpha） | toast「已开始加载 mock-alpha」→ 快速轮询 → chip「已加载」、元信息出现「实例端口 9960」「当前对话模型」、按钮变「卸载 / 当前使用中」 | 通过 | `v3-mock-models-loaded.png`（视觉复核通过） |
| M4 | 模型中心 | 加载 mock-fail（mock 返回失败） | toast「已开始加载 mock-fail」→ chip「加载失败」、按钮变「重试加载 / 用它对话」 | 通过 | `v3-mock-models-failed.png`；`mock-fail failed` 行 |
| M5 | 模型中心 | 点「重试加载」mock-fail | 再次发出 `POST /models/load`（mock 侧计数 loads=2），状态仍为失败，卡片不卡在加载中 | 通过 | `mock-fail retry -> failed again (loads=2)` 行 |
| M6 | 模型中心 | 卸载 mock-alpha | chip 回「未加载」、统计「已加载 0 个」 | 通过 | `v3-mock.report.txt` |
| M7 | 模型中心 | 真实 router 加载 Qwen2.5-0.5B | `loading → loaded`；显示「已加载」、实例端口 64771；`llama.exe` 进程 1 → 2；实例端口 TCP 可连；统计「已加载 1 个」 | 通过（3050 ms） | `v3-real-models-loaded.png`；`v3-real.report.txt` |
| M8 | 模型中心 | 「用它对话」→ 发送「用一句话介绍你自己。」 | 回到对话视图、picker 为 qwen 模型、`modelDot=loaded`、收到真实回复 16 字、19.7 tok/s、无错误 | 通过 | `v3-real-chat.png`；`reply: len=16 error="" meta="…19.7 tok/s"` |
| M9 | 模型中心 | 真实 router 卸载 | 回「未加载」、统计 0；实例端口 TCP 不可连；`llama.exe` 回到 1 个（仅 router） | 通过 | `v3-real.report.txt` |
| A1 | 智能体 | 内置 6 个齐全 | 通用助手 / 代码搭子 / 文案润色 / 中英翻译 / 会议纪要 / 思路教练；徽标「内置」，无编辑 / 删除，按钮为「开始对话 / 复制为我的」 | 通过 | `v3-mock-agents.png`（修复 D1 后复核） |
| A2 | 智能体 | 打开新建弹窗 | 标题「新建智能体」、8 个图标选项、焦点落在名称框 | 通过 | `agentModal={open:true,icons:8,focused:"inputAgentName"}`；`v3-dev-agent-modal.png` |
| A3 | 智能体 | Esc / 遮罩 / 取消关闭 | 弹窗消失、焦点恢复 | 通过（Esc 断言） | `agent modal closed=true` |
| A4 | 智能体 | 空名称保存 | 显示表单错误并聚焦名称框，不创建 | 通过 | `v3-mock.report.txt` 校验行 |
| A5 | 智能体 | 新建「周报小助手」（图标 / 简介 / 提示词 / 温度 0.35 / 建议 2 条） | 保存后成为当前智能体并出现在列表（自定义徽标），id 前缀 `u_` | 通过 | `v3-mock-agents.png`（列表 7 项）；请求 `systemLen=59`、`temp=0.35` |
| A6 | 智能体 | 复制为我的 | 复制出独立自定义项，可编辑 | 通过 | `v3-mock.report.txt` |
| A7 | 智能体 | 编辑名称与温度 | 列表与卡片即时更新（「测试代码助手2」temp 0.5） | 通过 | `after edit` 行 |
| A8 | 智能体 | 两步删除 | 第一次点变「再点一次确认」；第二次删除并 toast「已删除「测试代码助手2」」，卡片 8 → 7 | 通过 | `delete first/second click` 行 |
| C1 | 对话 | 「开始对话」进入欢迎页 | chip「周报小助手」、标题「和「周报小助手」聊聊吧」、副标题与 2 张建议卡、底部参数 `温度 0.35 · 上下文 默认 · 智能体 周报小助手` | 通过 | `chat with agent` 行；`v3-mock-chat-welcome.png` |
| C2 | 对话 | 建议卡发送「帮我整理这周的周报」 | 流式回复完整、`temperature=0.35`、system 同时含智能体提示词与全局提示词、meta 含 tok/s、操作按钮出现、会话项带智能体 glyph | 通过 | `turn1` / `req1: model=mock-beta temp=0.35 systemLen=59` |
| C3 | 对话 | 错误分支（含「触发错误」） | 消息显示朱砂错误「模拟推理失败：上游引擎报错」、toast 同文案且为错误样式、输入框恢复发送态 | 通过 | `error turn` 行；`v3-mock-chat-error.png` |
| C4 | 对话 | 慢速流中途停止 | 显示「已停止生成」、发送按钮恢复、行数 3 | 通过 | `stopped turn {stopped:true,len:21}`；`v3-mock-chat-stopped.png` |
| C5 | 对话 | 流式中尝试切智能体 | toast「正在生成回复，请先停止生成再切换智能体」，chip 不变，仍在流式 | 通过 | `during stream agent switch` 行 |
| C6 | 对话 | 导出 Markdown | 314 字；头部含 `# 帮我整理这周的周报`、模型 mock-beta、智能体 周报小助手、创建时间；含错误与停止标记 | 通过 | `export: 314 chars` 行 |
| C7 | 对话 | 设置抽屉改全局温度 0.90 | 固定温度智能体（周报小助手）仍为 0.35；通用助手跟随为 0.90；通用助手请求体 `temperature=0.9`，system = 内置提示词 + 空行 + 全局提示词（`sysMatch=true`） | 通过 | `req2: temp=0.9 sysMatch=true sysLen=65` |
| C8 | 对话 | 切回旧会话（周报助手） | chip / 底部参数 / 6 条消息 / 会话项标记全部恢复，`emptyHidden=true` | 通过 | `restored weekly conv` 行 |
| S1 | 设置 | 接管外部服务时改端口 | 被拒 toast「当前接管的是外部 llama 服务，无法自动切换端口」（错误样式） | 通过 | `port rejected` 行 |
| S2 | 设置 | 抽屉字段与关闭 | 端口 / 温度 / 系统提示词回显正确；Esc 关闭 | 通过 | `drawer` 行；`v3-dev-settings.png` |
| L1 | 生命周期 | 开发版冒烟：启动 → 健康 → 渲染层直连 `/v1/models` → 停止无残留 → 运行中退出重启 | 运行中 823 ms；停止 312 ms；残 0；`QUIT_WITH_RUNNING` | 通过 | `v3-dev.report.txt` |
| L2 | 生命周期 | 打包版冒烟 | 同上 | 通过 | `v3-packaged.report.txt` |
| L3 | 生命周期 | 静默安装 `/S` 覆盖 2.0.0 | ExitCode 0；`Llama 启动台.exe` 文件版本 3.0.0；`resources\llama\llama.exe` 存在；安装后未自动残留进程 | 通过 | 安装命令输出 |
| L4 | 生命周期 | 安装版冒烟 | 通过（停止 157 ms，残 0） | 通过 | `v3-installed.report.txt` |
| L5 | 生命周期 | 安装版正常打开 → 关闭窗口 | 904 ms `/health` 200（沿用升级前 `autoStart` 与模型目录设置）；主窗口 `CloseMainWindow()` 后 `Llama 启动台` 进程 0、`llama.exe` 0 | 通过 | 命令输出 |
| R1 | 兼容回归 | v2 真实模型 e2e（`test-e2e-chat.js`） | 自动启动发现模型 → 建议卡流式回复（35.9 tok/s）→ 中途停止 → 新对话 / 切回 4 行 → 温度 0.90 落盘且 `genParams` 含「温度 0.90 · 上下文 默认 · 智能体 通用助手」→ 退出无残留 | 通过 | `E2E PASS` 输出 |
| V1 | 视觉 | 逐张复核 `v3-dev-*` / `v3-mock-*` / `v3-real-*` / `v3-packaged-*` / `v3-installed-*` | 深墨 / 月白 / 朱砂比例稳定、磨砂玻璃面板、无 emoji、无半行截断、徽标与按钮不重叠、禁用态可辨 | 通过（修复 D1–D5 后） | `dist\smoke\*.png` |

---

## 3. 测试轮次

| 轮次 | 内容 | 发现的缺陷 | 回归结果 |
| --- | --- | --- | --- |
| R1 | 单测 + 开发版冒烟首跑 + 截图复核 | D1、D2、D3、D4、D5 | 修复后复跑冒烟通过 |
| R2 | mock 协议 e2e 首跑 | T1、T2（测试脚本自身问题） | 修脚本后复跑 `E2E_MOCK_PASS` |
| R3 | v2 真实模型回归 `test-e2e-chat.js` | 无产品缺陷 | `E2E PASS` |
| R4 | 新增 v3 真实模型 e2e | T3（探针方式不对，并确认 llama.cpp 安全特性） | 改探针后 `E2E-REAL PASS` |
| R5 | 修复后重拍开发版冒烟截图并逐张复核 | 无新增 | 通过 |
| R6 | 打包 → win-unpacked 冒烟 → 静默安装 → 安装版冒烟 → 安装版正常打开关闭 | 无新增 | 全部通过 |
| R7 | 收尾全量重跑（chat-core / agent-core / mock e2e） | 无 | 全绿 |

---

## 4. 缺陷台账

| 编号 | 级别 | 现象 | 根因 | 修复 | 回归 |
| --- | --- | --- | --- | --- | --- |
| D1 | P1 / S2 | 智能体视图里 6 个内置智能体被标为「自定义」，并出现「编辑 / 删除」按钮 | `allAgents()` 给内置项补 `builtin` 标记时遗漏，模板按 `!builtin` 判定自定义 | `allAgents()` 中内置项 `map` 时加 `builtin: true` | `v3-mock-agents.png` 显示「内置」徽标与「开始对话 / 复制为我的」；mock e2e 内置不可编辑断言通过 |
| D2 | P2 / S3 | 模型视图空状态中央徽记空白，只剩标题与说明 | `renderModelsView()` 的空状态分支未写入徽记 SVG | 渲染前设置 `els.modelsEmptyGlyph.innerHTML = MODEL_GLYPH_SVG` | `v3-dev-models.png` / `v3-packaged-models.png` 徽记正常 |
| D3 | P3 / S4 | 空状态主按钮紧贴说明文字 | 空状态容器缺少按钮上间距 | CSS `.models-empty > .btn { margin-top: 20px }` | 同上截图 |
| D4 | P2 / S3 | 智能体卡片系统提示词预览出现半行截断 | `-webkit-line-clamp` 在固定高度下切到第二行中部 | `.ac-prompt` 改为固定两行高度（54px）并统一行高 | `v3-mock-agents.png` / `v3-dev-agents.png` 两行完整 |
| D5 | P3 / S4 | 长模型名在顶部选择器与模型名区域可能挤压相邻元素 | v2 宽度上限偏宽 | `.model-picker` max-width 300、`.model-name` max-width 196 | `v3-real-chat.png` 选择器省略号显示正常 |
| T1 | 测试脚本 | mock e2e 回退会话断言期望 8 行，实际应 6 行（3 轮 × 2） | 测试期望值写错 | 改为 `rows === 6` | 复跑通过 |
| T2 | 测试脚本 | mock 报告里 `sysMatch=false` 但断言通过 | 报告模板中 `'\\n\\n'` 被当成两字符字面量比较；真实断言用的模板字符串是正确的 | 抽出 `generalSysExpected` 变量，报告与断言共用 | 复跑 `req2: temp=0.9 sysMatch=true` |
| T3 | 测试脚本 | v3 真实模型 e2e 用渲染层 `fetch` 探测子实例 `/health` 超时 | 实测 llama.cpp b13605 子实例对带浏览器 `Origin` 的请求返回 `403 Browser requests must go through the router`（引擎自身的安全隔离，不是产品缺陷——客户端所有请求都走 router 端口） | 改用 TCP 端口探测 + `tasklist` 进程数验证（加载后 2 个 → 卸载后 1 个 → 退出后 0 个） | `E2E-REAL PASS` |

> 说明：T1–T3 属测试资产自身问题，按 QA 规范如实记录，不计入产品缺陷。

---

## 5. 关键实测数据

- 真实 router 加载 Qwen2.5-0.5B-Instruct Q4_K_M：**3050 ms** 到 `loaded`；卸载后子进程与监听端口均释放。
- 真实模型对话：16 字回复，**19.7 tok/s**（v3 新 e2e）；v2 回归 35.9 tok/s（样本短，仅作连通性参考）。
- 服务启停：开发版启动 **823 ms**、停止 **312 ms**；安装版停止 **157 ms**；均无 `llama.exe` 残留。
- 安装版正常打开：**904 ms** `/health` 200；关闭主窗口后进程归零。
- 安装包：`LlamaLauncher-Setup-3.0.0.exe`，138.4 MB，SHA256 见 `dist\SHA256SUMS.txt`。
- mock e2e 首次对话请求：`model=mock-beta`、`temperature=0.35`、`systemLen=59`（智能体提示词 + 空行 + 全局提示词）；全局温度 0.90 后通用助手请求 `temperature=0.9`、`sysLen=65`、`sysMatch=true`；导出 Markdown 314 字。

---

## 6. 未验证项与残余风险

| 项 | 说明 | 建议 |
| --- | --- | --- |
| 多模型同时加载 | router 支持最多 4 个实例，本客户端 UI 允许逐个加载，但未对「同时加载 2 个以上」做真实模型验证 | 后续如需并行多模型，再补用例 |
| 真实 router 的加载失败分支 | 真实环境未构造损坏 gguf；失败 / 重试链路由 mock 状态机覆盖 | 可放入一个损坏的 `.gguf` 手工验证一次 |
| 高 DPI（125% / 150%）缩放 | 截图均在 100% 缩放下采集 | 在缩放屏幕上目检一次 |
| Tab 焦点环循环 | 已断言打开时焦点落名称框、Esc 关闭；焦点在弹窗内循环切换未做程序化断言 | 手工 Tab 巡检 |
| 温度滑杆键盘操作 | 依赖原生 `input[type=range]` | 手工方向键验证 |

---

## 7. 发布判断

**通过。** P0 / P1 缺陷已清零；单测 29 项全绿；mock 协议端到端、v2 真实模型回归、v3 真实模型加载 / 卸载 / 对话端到端、源码 / 打包 / 安装三层冒烟与安装版正常启停均通过；v2 的回退用例与 localStorage 键保持兼容。残余风险均为低概率场景或手工巡检项，不阻塞发布。

**产物位置**

- 安装包：`launcher\dist\LlamaLauncher-Setup-3.0.0.exe`（+ `SHA256SUMS.txt`）
- 截图与报告：`launcher\dist\smoke\v3-*.png`、`v3-*.report.txt`
- 专业提示词手册：`launcher\docs\v3-专业提示词-UI设计-前端开发-QA.md`
- 冒烟报告中的关键行：`v3-dev.report.txt` / `v3-packaged.report.txt` / `v3-installed.report.txt`（各 25 行，末行 `QUIT_WITH_RUNNING`）