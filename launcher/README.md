# Llama 启动台 v3.0.0

把 llama.cpp（build 13605 · Vulkan x64）包装成可一键启动的 Windows **本地智能体工作台**：左侧三个工作区——**对话、模型、智能体**；能加载 / 卸载模型、用不同智能体聊天、导出会话为 Markdown。端口、模型目录、llama.exe、推理参数全部收进了「设置」抽屉。

> v3.0.0 = v2.0.0（内嵌聊天客户端）的整版升级，保留 v2 全部会话数据（`llamaLauncher.conversations.v2`）、模型记忆与设置，直接覆盖安装即可。

## 它启动了 llama.cpp 的什么？

llama.cpp 这个发行包的主入口是 `llama.exe`，本客户端封装的是它的 router 模式：

```
llama.exe serve --host 127.0.0.1 --port 9931 [--models-dir <模型目录>] [-c <上下文>] [-ngl <GPU 层数>]
```

- `GET /v1/models`（= `/models`）实时返回每个模型的 `status.value`（`unloaded / loading / loaded / failed`）与实例参数（含 `--port`）
- `POST /models/load {"model": id}` / `POST /models/unload {"model": id}` 手动加载 / 卸载模型（异步：`loading → loaded`）
- `POST /v1/chat/completions`（`stream: true`）流式对话
- 另有 `cli / download / service / bench / quantize …` 等子命令，本客户端未封装

> 已知引擎特性：llama.cpp 的模型子实例会拒绝带浏览器 `Origin` 的请求（`403 Browser requests must go through the router`），因此客户端的全部请求都走 router 端口，不会直连子实例。

## v3.0.0 功能

**① 三工作区**

- 侧边栏顶部 3 个导航 tab：**对话 / 模型 / 智能体**（SVG 图标），中间面板随 tab 切换，底部固定服务卡片（状态、运行计时、地址、启动/停止、日志）
- 顶部状态胶囊 + 「设置」；无边框窗口（最小化 / 最大化 / 关闭）；单实例

**② 对话**

- 内嵌流式聊天（SSE 逐字渲染 Markdown、代码块带复制、`reasoning_content` 思考折叠、回复完成显示 `tok/s`）；生成中可停止
- 顶部工具条：模型选择器胶囊 + **当前智能体 chip**（点击回智能体视图）+ 导出 Markdown + 清空 + 官方 WebUI ↗
- 欢迎页随智能体变化：图标徽记 + 标题 + 3 张建议卡
- 会话列表：新建 / 切换 / 删除 / 清空当前对话，会话项用小 glyph 标出所用智能体，自动取首句为标题
- 底部参数行：`温度 0.35 · 上下文 默认 · 智能体 周报小助手`（实时反映生效值）
- 导出：`AgentCore.buildConversationMarkdown` → 系统保存对话框（`.md`），含标题、模型、智能体、创建时间、每轮用户 / 助手内容、错误与停止标记

**③ 模型中心**

- 4 格统计条：模型目录 / 已发现 / 已加载 / 推理后端（Vulkan x64 · b13605）
- 模型卡片网格：模型名、文件名、磁盘大小（来自 `llama:scanModels`）、状态 chip（未加载 / 加载中 / 已加载 / 加载失败）、元信息（磁盘、实例端口、当前对话模型）
- 操作：「加载到 GPU」→ `POST /models/load`，随后 700 ms 快速轮询到无 loading；「卸载」→ `POST /models/unload`；失败显示「重试加载」；「用它对话」选中并切回对话
- 空状态区分「模型服务未启动」与「还没有发现模型」，带步骤指引与「选择模型目录」；服务未启动时按钮禁用并说明原因

**④ 智能体**

- 6 个内置智能体：通用助手（温度跟随设置）、代码搭子 0.3、文案润色 0.85、中英翻译 0.3、会议纪要 0.4、思路教练 0.8；每个含图标、简介、系统提示词、3 条建议开场
- 自定义智能体保存在 `localStorage`（`llamaLauncher.agents.v3`），当前智能体 `llamaLauncher.agent.v3`
- 内置只读（「内置」徽标，仅可「开始对话 / 复制为我的」）；自定义可「编辑 / 删除」（删除为两步确认，约 3 秒未确认自动复位）
- 新建 / 编辑弹窗：名称、8 个 SVG 图标单选、简介、系统提示词、温度滑杆、建议开场（每行一条，最多 3 条）；空名称校验并聚焦；Enter 保存；Esc / 遮罩 / 取消关闭并恢复焦点
- 请求参数合并：`system = 智能体提示词 + 空行 + 全局系统提示词`（各自为空则跳过）；`temperature = 智能体温度 ?? 全局温度`
- 流式生成中禁止切会话 / 删会话 / 切智能体 / 编辑 / 导出

**⑤ 设置抽屉（右上角「设置」或 Esc 关闭）**

| 分组 | 可设置项 | 说明 |
| --- | --- | --- |
| 服务 | 服务端口 | 默认 9931（1024–65535）；运行中修改会自动重启服务；接管的外部服务不允许改端口 |
| 服务 | 模型目录 | 选择存放 `.gguf` 的文件夹，显示模型数量；服务运行中修改会自动重启 |
| 服务 | llama.exe | 默认内置（`resources\llama\llama.exe`），可更换；可打开所在位置 |
| 推理参数 | 上下文长度 `-c` | 0 = 跟随模型默认 |
| 推理参数 | GPU 层数 `-ngl` | 自动 / 全部 / 0（仅 CPU） |
| 推理参数 | 温度 | 0–1.5 滑杆；对「跟随设置」的智能体生效 |
| 推理参数 | 系统提示词 | 作为全局补充，拼在智能体提示词之后 |
| 通用 | 启动时自动启动服务 | 默认开启 |
| 运行日志 | 实时日志 + 清空 | 落盘 `%APPDATA%\Llama 启动台\logs\llama-server.log` |
| 关于 | 客户端 / 引擎版本 | 以及「在浏览器打开官方 WebUI」 |

**其它**

- 停止服务使用 `taskkill /T /F` 结束整棵进程树；关闭窗口（含运行中）同步清理 llama 进程；卸载模型会释放子实例与端口
- 设置自动保存到 `%APPDATA%\Llama 启动台\settings.json`
- CSP 仅允许 `connect-src` 访问本机 `127.0.0.1` / `localhost` 任意端口；`contextIsolation: true`、`sandbox: true`、无 Node 集成

## 使用

1. 双击桌面快捷方式 **Llama 启动台**，服务自动启动
2. 在「设置 → 模型目录」或「模型」工作区右上角「选择目录…」选中存放 `.gguf` 的文件夹
3. 在「模型」工作区点「加载到 GPU」可手动预加载并查看实例端口（不点也行，首次对话时 router 会自动加载）
4. 在「智能体」工作区挑一个智能体点「开始对话」，或自己「+ 新建智能体」
5. 回到「对话」输入消息（Enter 发送 · Shift+Enter 换行）；右上角 ↓ 可把当前会话导出为 Markdown

## 产物

- 安装包：`launcher\dist\LlamaLauncher-Setup-3.0.0.exe`（NSIS 一键安装，内置完整 llama.cpp Vulkan 二进制，138.4 MB）
- 解包目录：`launcher\dist\win-unpacked\`
- 已安装位置：`%LOCALAPPDATA%\Programs\llama-launcher`（桌面快捷方式 + 开始菜单 + 卸载入口）
- 文档：`launcher\docs\v3-专业提示词-UI设计-前端开发-QA.md`、`launcher\docs\QA测试报告-v3.0.0.md`
- 冒烟截图与报告：`launcher\dist\smoke\`（`v3-dev-*` / `v3-mock-*` / `v3-real-*` / `v3-packaged-*` / `v3-installed-*`）

## 工程结构

```
launcher/
├─ package.json          # Electron 45.6.1 + electron-builder 26.18.0，build 配置（nsis / extraResources）
├─ docs/                 # v3 专业提示词手册、QA 测试报告
├─ src/
│  ├─ main.js            # 主进程：窗口、设置、spawn llama.exe serve、/health 轮询、日志、IPC（含 app:saveText）、冒烟测试
│  ├─ preload.js         # contextBridge 暴露 window.launcher（含 saveText）
│  ├─ renderer/
│  │  ├─ index.html      # 三工作区结构（标题栏 / 侧边栏 / 对话 / 模型 / 智能体 / 弹窗 / 设置抽屉）
│  │  ├─ style.css       # 深墨 60% · 月白 30% · 朱砂 10%，磨砂玻璃面板 + 胶片颗粒（v2 段 + v3 段）
│  │  ├─ chat-core.js    # 纯函数：SSE 解析、轻量 Markdown 渲染（先转义再格式化，防注入）
│  │  ├─ agent-core.js   # 纯函数：内置智能体、SVG glyph、自定义校验、配置合并、模型状态映射、Markdown 导出
│  │  └─ app.js          # 渲染层逻辑：三工作区、模型加载/卸载轮询、智能体 CRUD、流式聊天、设置抽屉、日志
│  └─ assets/            # 应用图标（由 build/icon-source.png 派生的各尺寸 PNG/ICO）
├─ build/                # icon.ico、icon-source.png（打包用）
├─ scripts/
│  ├─ build.js                 # 一条命令打包：同步 vendor → --dir → nsis → SHA256
│  ├─ make-icon.ps1            # PNG → 多尺寸 ICO
│  ├─ test-chat-core.js        # chat-core 单测（15 项）
│  ├─ test-agent-core.js       # agent-core 单测（14 项）
│  ├─ test-e2e-chat.js         # v2 端到端：真实 llama-server + CDP 驱动渲染层完成对话
│  ├─ test-e2e-mock.js         # v3 协议端到端：内置 mock llama-server（加载/卸载/失败/SSE/错误/慢速流）
│  └─ test-e2e-real-models.js  # v3 真实模型端到端：router 加载 → 用它对话 → 卸载 → 进程回收
├─ vendor/llama/         # 打包前从项目根同步来的 llama.cpp 二进制（*.exe / *.dll）
└─ dist/                 # 打包产物、冒烟截图与报告
```

> `launcher\node_modules` 是指向 `D:\Programs\ASHTV\node_modules` 的目录联接（复用已装好的 electron / electron-builder，零拷贝）。

## 开发与验证

```powershell
cd D:\AISHEN\llama-b13605-bin-win-vulkan-x64\launcher

# 开发模式运行
node_modules\.bin\electron.cmd .

# 纯函数单测
node scripts\test-chat-core.js          # 15 项
node scripts\test-agent-core.js         # 14 项

# 自动冒烟（三工作区 / 弹窗 / 抽屉 / 启停 / 无残留），产出 v3-dev-*.png 与报告
node node_modules\electron\cli.js . --smoke-test --smoke-shot=dist\smoke\v3-dev.png

# 协议端到端（确定性 mock，不消耗真实模型即可跑全链路；脚本自备份/还原 settings.json 并清理测试数据）
node scripts\test-e2e-mock.js

# 真实模型端到端（需一个测试 .gguf 所在目录）
node scripts\test-e2e-chat.js "<模型目录>"
node scripts\test-e2e-real-models.js "<模型目录>"

# 打包（产出 dist\LlamaLauncher-Setup-<version>.exe 与 SHA256SUMS.txt）
$env:CSC_IDENTITY_AUTO_DISCOVERY='false'; node scripts/build.js

# 静默安装（覆盖旧版）
dist\LlamaLauncher-Setup-3.0.0.exe /S
```

### 2026-12-23 v3.0.0 验证记录

| 场景 | 结果 |
| --- | --- |
| chat-core 单测 | 15 / 15 通过 |
| agent-core 单测 | 14 / 14 通过 |
| mock 协议端到端（`test-e2e-mock.js`） | PASS：模型发现 3 个 → 加载 / 卸载 / 失败 / 重试 → 用它对话 mock-beta → 智能体 6 内置（内置徽标、无编辑删除）+ 校验 + 新建「周报小助手」+ 复制 + 编辑 + 两步删除 → 智能体对话（temp 0.35、system 含全局与智能体提示词、42.5 tok/s）→ 500 错误分支 → 慢速流中禁止切智能体 + 中途停止 → 导出 314 字含错误与停止标记 → 外部服务改端口被拒 → 全局温度 0.90 后固定温度智能体仍 0.35、通用助手跟随 0.90 且 `sysMatch=true` → 切回旧会话恢复 6 条消息与 chip → 退出无残留 |
| 真实模型回归（`test-e2e-chat.js`） | PASS：Qwen2.5-0.5B-Instruct Q4_K_M，自动启动发现模型 → 流式回复 35.9 tok/s → 中途停止 → 新对话 / 切回 → 温度 0.90 落盘 → 退出无残留 |
| 真实模型 v3 e2e（`test-e2e-real-models.js`） | PASS：加载 **3050 ms** 到「已加载」（实例端口 64771，`llama.exe` 1 → 2 进程）→ 「用它对话」发送收到 16 字回复 19.7 tok/s → 卸载后实例端口不可连、进程回 1 → 退出后 0 残留 |
| 开发版冒烟 / 打包版冒烟 / 安装版冒烟 | 均 PASS（exit 0）：三工作区、智能体弹窗（8 图标、焦点在名称框）、抽屉、823 ms 到 running、渲染层直连 `/v1/models`、停止无残留（开发 312 ms / 安装 157 ms）、`QUIT_WITH_RUNNING` |
| 静默安装 `/S` 覆盖 2.0.0 | ExitCode 0，`Llama 启动台.exe` 文件版本 3.0.0.0 |
| 安装版正常打开 → 关闭 | 904 ms `/health` 200（沿用旧设置自动启动）；关闭主窗口后 `Llama 启动台` 与 `llama.exe` 均 0 残留 |
| 安装包 | `LlamaLauncher-Setup-3.0.0.exe` 138.4 MB，SHA256 `BEC6ED50699D45F1BC321EF9CCC658E95D5E7D0BD664CC8C66C5D5E307DC1574` |

> 详细用例矩阵、缺陷台账与未验证项见 `docs\QA测试报告-v3.0.0.md`。