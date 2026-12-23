# Llama 启动台 v3.1.1

把 llama.cpp（build 13605 · Vulkan x64）包装成可一键启动的 Windows **本地智能体工具平台**：ChatGPT 式对话工作区 + 智能体工作区 + 模型中心；支持会话搜索/分组/重命名、附件上下文、重新生成、智能体快速切换、模型加载/卸载与会话导出。本地优先，数据不出本机。

> v3.1 起进入「小步慢迭代」：功能批次升次位（v3.1 → v3.2），修补只升末位（v3.1.0 → **v3.1.1**）。本补丁只处理 v3.1.0 试用反馈的两件事：界面配色降噪重做 + 智能体页左侧点击不再误跳对话；不夹带 v3.2.0 功能。
>
> 流程与计划见 `docs/v3.1-升级方案与四方协同流程.md` 与 `docs/v3.1.1-体验补丁方案.md`；本轮测试证据见 `docs/QA测试报告-v3.1.1.md`。

## v3.1.1 修复（体验补丁）

**① 配色重做：中性石墨 · 冷雾白 · 低饱和青瓷点睛**

- 去掉暖米白 + 朱砂红主调，改为石墨中性底 `#0c0e11` / 面板 `#121519` / 冷雾白文字 `#eef0f3` / 青瓷点睛 `#8fb3a8`
- 移除 `body::before` 红/绿彩色径向环境光与 `.backdrop-art` 同心圆环；胶片颗粒从 0.045 降到 0.016
- 主按钮（新建智能体 / 保存 / 空态引导）与发送按钮改为月白实底反白 CTA；智能体卡片的「开始对话」收敛为青瓷细描边
- 用户气泡从红色半透明底改为中性抬升灰 `#23272d`；侧栏当前导航改中性浅底 + 青瓷细条
- 错误 / 失败 / 删除 / 关闭窗口恢复小面积语义红 `#e0705c`，状态色各司其职

**② 智能体页交互修复**

- 在「智能体」工作区点击左侧智能体，不再调用 `startWithAgent()` 跳进对话；改为右侧定位并高亮对应卡片（`.agent-card.is-focused`），全部候选卡片保留，方便继续挑
- 若该智能体正被搜索/筛选隐藏，自动清空筛选并定位；点卡片上的「开始对话」才进入对话并切换
- 预览定位不改写当前对话智能体（`is-active` 语义不变）；左侧「当前」标签与旧 E2E 契约不变

**保留的 v3.1.0 能力**（完整清单见下方原 v3.1.0 记录）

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

## v3.1.0 新增（对话体验重做 + 工具平台第一步）

**① 对话工作区（ChatGPT 式布局）**

- 左侧 280px 侧栏：**新对话** → **搜索对话** → 按「今天 / 昨天 / 过去 7 天 / 更早」分组的会话列表 → 底部工作区导航（对话 / 智能体 / 模型，带计数）→ 服务卡片
- 侧栏可收起为 64px 图标轨道（标题栏按钮或 `Ctrl+B`），状态持久化到 `llamaLauncher.sidebar.v31`
- 会话项悬停出现「重命名 / 删除」；重命名支持铅笔按钮或双击标题，Enter / 失焦保存、Esc 取消；搜索同时匹配标题与消息正文，无结果有空态
- 居中 800px 消息列：空态欢迎 + 输入壳 + 建议卡纵向居中；会话态顶部对齐、消息列居中
- 输入框支持**添加附件**：最多 6 个纯文本 / 代码文件（≤256KB），发送时作为上下文注入（四反引号围栏包裹、附件在前问题在后），用户消息显示附件标记并随会话持久化
- 助手消息操作区常显：复制、**重新生成**（原位替换最后一条助手消息，不追加）；长对话离开底部 >140px 出现**回到底部**悬浮按钮
- 顶部模型胶囊与智能体 chip：智能体 chip 点击弹出**快速切换下拉**（全部智能体 + 当前标识 + 「管理全部智能体」入口），无需离开对话
- 快捷键：`Ctrl+B` 侧栏、`Ctrl+N` 新对话、`Ctrl+,` 设置、`Ctrl+K` 搜索会话、`Esc` 关闭弹层

**② 智能体工作区增强**

- 搜索框（名称 / 简介）+ 筛选芯片（全部 / 内置 / 自定义）+ 无结果空态与「清空筛选」
- 卡片提示词预览 3 行截断（省略号），操作按钮底部对齐；1280 宽保持 3 列 6 卡同屏

**③ 设置居中弹窗**

- 改为居中磨砂弹窗 + 左侧五分区：服务与目录 / 推理参数 / 通用 / 运行日志 / 关于
- 关于页实时读取 package 版本；运行日志分区自动滚动到底部

**保留的 v3.0 能力**

- 6 个内置智能体 + 自定义智能体 CRUD（名称、8 个 SVG 图标、简介、系统提示词、温度、建议开场）；内置只读可复制，自定义两步删除
- 请求参数合并：`system = 智能体提示词 + 空行 + 全局系统提示词`；`temperature = 智能体温度 ?? 全局温度`
- 模型中心：发现 / 加载 / 卸载 / 失败重试 / 用它对话；状态轮询与实例端口展示
- 流式 SSE Markdown 渲染、代码块复制、思考折叠、tok/s、生成中可停止；流式中拦截切会话/切智能体/附件等冲突操作
- 导出 Markdown（新增 `附件：「文件名」` 行）、清空对话、官方 WebUI 入口

**其它**

- 停止服务使用 `taskkill /T /F` 结束整棵进程树；关闭窗口（含运行中）同步清理 llama 进程
- 附件读取在主进程完成：数量 ≤12（渲染层限制 6）、单文件 ≤256KB、扩展名白名单、前 4KB NUL 判二进制、去 BOM；读取成功写运行日志；`app:pickFiles` IPC
- 设置自动保存到 `%APPDATA%\Llama 启动台\settings.json`；日志落盘 `logs\llama-server.log`
- CSP 仅允许 `connect-src` 访问本机 `127.0.0.1` / `localhost` 任意端口；`contextIsolation: true`、`sandbox: true`、无 Node 集成

## 使用

1. 双击桌面快捷方式 **Llama 启动台**，服务自动启动
2. 在「设置 → 服务与目录 → 模型目录」或「模型」工作区右上角「选择目录…」选中存放 `.gguf` 的文件夹
3. 在「模型」工作区点「加载到 GPU」可手动预加载并查看实例端口（不点也行，首次对话时 router 会自动加载）
4. 在「对话」顶部模型胶囊选模型、智能体 chip 选角色；或到「智能体」工作区挑一个点「开始对话」/ 新建
5. 输入消息（Enter 发送 · Shift+Enter 换行），点回形针可添加文本附件作为上下文；右上角 ↓ 导出 Markdown
6. 侧栏可搜索、重命名会话；标题栏左上角按钮或 `Ctrl+B` 收起侧栏

## 产物

- 安装包：`launcher\dist\LlamaLauncher-Setup-3.1.1.exe`（NSIS 一键安装，内置完整 llama.cpp Vulkan 二进制，138.4 MB / 145,132,669 字节，SHA256 `59A71BB40F944FAB37B18AFCF521AC672A505185E40F05CCDEA5004BAC0DD8B0`）
- 校验文件：`launcher\dist\SHA256SUMS.txt`
- 解包目录：`launcher\dist\win-unpacked\`
- 已安装位置：`%LOCALAPPDATA%\Programs\llama-launcher`（文件版本 3.1.1；桌面快捷方式 + 开始菜单 + 卸载入口）
- 文档：
  - `launcher\docs\v3.1.1-体验补丁方案.md`（本轮四方流程 / 新色板 / 智能体页交互状态机）
  - `launcher\docs\v3.1-升级方案与四方协同流程.md`（路线图 / 四方流程 / 缺陷分级 / 可复用提示词话术）
  - `launcher\docs\QA测试报告-v3.1.1.md`
  - `launcher\docs\QA测试报告-v3.1.0.md`
  - `launcher\docs\v3-专业提示词-UI设计-前端开发-QA.md`（v3.0 基线）
  - `launcher\docs\QA测试报告-v3.0.0.md`
- 冒烟与测试截图：`launcher\dist\smoke\`（`v311-dev-*` / `v311-packaged-*` / `v311-installed-*` / `v3-mock-v311-agents-focus.png` 及 `.report.txt`；历史 `v31-*` 保留）

## 工程结构

```
launcher/
├─ package.json          # 3.1.1；Electron 45.6.1 + electron-builder 26.18.0，build 配置（nsis / extraResources）
├─ docs/                 # 升级方案与四方协同流程、QA 测试报告（v3.1.1 / v3.1.0 / v3.0）
├─ src/
│  ├─ main.js            # 主进程：窗口、设置、spawn llama.exe serve、/health 轮询、日志、IPC（saveText / pickFiles）、冒烟测试
│  ├─ preload.js         # contextBridge 暴露 window.launcher（含 saveText / pickFiles）
│  ├─ renderer/
│  │  ├─ index.html      # 标题栏 / 可折叠侧栏 / 对话工作区 / 模型 / 智能体 / 弹窗 / 设置弹窗
│  │  ├─ style.css       # v3.1.1 石墨中性 60% · 冷雾白 30% · 青瓷 10%；v2/v3/v3.1 基线 + v3.1.1 主题覆盖层
│  │  ├─ chat-core.js    # 纯函数：SSE 解析、轻量 Markdown 渲染（先转义再格式化，防注入）
│  │  ├─ agent-core.js   # 纯函数：内置智能体、SVG glyph、自定义校验、配置合并、附件上下文、Markdown 导出
│  │  └─ app.js          # 渲染层逻辑：会话/消息/附件/智能体/模型/设置/快捷键/滚动与弹层
│  └─ assets/            # 应用图标（由 build/icon-source.png 派生的各尺寸 PNG/ICO）
├─ build/                # icon.ico、icon-source.png（打包用）
├─ scripts/
│  ├─ build.js                 # 一条命令打包：同步 vendor → --dir → nsis → SHA256
│  ├─ make-icon.ps1            # PNG → 多尺寸 ICO
│  ├─ test-chat-core.js        # chat-core 单测（15 项）
│  ├─ test-agent-core.js       # agent-core 单测（18 项）
│  ├─ test-e2e-chat.js         # v2 真实 llama-server 流式对话端到端
│  ├─ test-e2e-mock.js         # v3.1.1 协议端到端（原 9 段 + 9.5–9.13 + 智能体页左侧点击定位用例）
│  └─ test-e2e-real-models.js  # 真实模型 router 加载 → 对话 → 卸载 → 进程回收
├─ vendor/llama/         # 打包前从项目根同步来的 llama.cpp 二进制（*.exe / *.dll）
└─ dist/                 # 打包产物、冒烟截图与报告
```

> `launcher\node_modules` 是指向 `D:\Programs\ASHTV\node_modules` 的目录联接（复用 electron / electron-builder，零拷贝）。

## 开发与验证

```powershell
cd D:\AISHEN\llama-b13605-bin-win-vulkan-x64\launcher

# 开发模式运行
node_modules\.bin\electron.cmd .

# 纯函数单测
node scripts\test-chat-core.js          # 15 项
node scripts\test-agent-core.js         # 18 项

# 开发版冒烟（产出 dist\smoke\v311-dev-*.png 与报告）
node node_modules\electron\cli.js . --smoke-test --smoke-shot=dist\smoke\v311-dev.png

# 协议端到端（确定性 mock；自备份/还原 settings.json，清理 5 个测试 localStorage key）
node scripts\test-e2e-mock.js

# 真实模型端到端（需测试 .gguf 所在目录）
node scripts\test-e2e-chat.js "<模型目录>"
node scripts\test-e2e-real-models.js "<模型目录>"

# 打包（产出 dist\LlamaLauncher-Setup-<version>.exe 与 SHA256SUMS.txt）
$env:CSC_IDENTITY_AUTO_DISCOVERY='false'; node scripts/build.js

# 静默安装（覆盖旧版）
dist\LlamaLauncher-Setup-3.1.1.exe /S
```

### 2026-12-23 v3.1.1 验证记录

| 场景 | 结果 |
| --- | --- |
| chat-core 单测 | PASS；15 / 15 |
| agent-core 单测 | PASS；18 / 18 |
| mock 协议端到端（`test-e2e-mock.js`） | **PASS**：旧 9 段 + 9.5–9.13 全回归；新增 v3.1.1 用例通过——智能体页搜索空态下点左侧「会议纪要」仍停留 `agents`、右侧 6 卡保留、自动清搜索、左右同步高亮且滚入视口、不改写当前对话智能体；点右卡「开始对话」才进 chat；返回后焦点清空。测试入口新增 `localStorage.clear()` + reload 隔离 |
| 截图评审（两轮） | 修复 1 项 S4：卡片提示词近黑贴片改轻抬升中性底；其余主界面截图无朱砂大色块、无红绿环境光/圆环；语义红仅用于错误/失败/删除 |
| 开发版冒烟 | PASS exit 0：三工作区、6 卡 3 列、弹窗 8 图标、无残留、`QUIT_WITH_RUNNING` |
| 打包（`build.js`） | exit 0：`LlamaLauncher-Setup-3.1.1.exe` 138.4 MB（145,132,669 字节），SHA256 `59A71BB40F944FAB37B18AFCF521AC672A505185E40F05CCDEA5004BAC0DD8B0` |
| 静默安装 `/S` 覆盖 3.1.0 | exit 0；安装版 exe FileVersion `3.1.1` / ProductVersion `3.1.1.0` |
| 打包版 / 安装版冒烟 | 均 PASS exit 0：ready 816 ms / 828 ms，stop 312 ms / 310 ms，无 llama.exe 残留；安装版截图确认新主题 |
| 未执行 | 真实 .gguf 回归（本轮未改协议/推理链路；本机无测试模型） |

> 本轮缺陷台账与证据见 `docs\QA测试报告-v3.1.1.md`；四方流程与色板规范见 `docs\v3.1.1-体验补丁方案.md`。

### 2026-12-23 v3.1.0 验证记录

| 场景 | 结果 |
| --- | --- |
| 语法检查 + chat-core 单测 | PASS；15 / 15 通过 |
| agent-core 单测 | 18 / 18 通过（新增附件上下文 4 项） |
| mock 协议端到端（`test-e2e-mock.js`） | **PASS**：v3.0 的 9 段用例全部回归通过；新增 9.5–9.13 全通过——会话重命名（Enter / Esc）、搜索正文与空态、Ctrl+K、侧栏折叠 280→64px 与 Ctrl+B 恢复、重新生成慢速流原位替换（6 条消息不变）、回到底部（余量 538→0）、智能体下拉 7 项 + 当前项 + 管理入口可见并切换通用助手、附件注入（朱雀-7 / 42 万元位于问题前且四反引号围栏、chips 清空、持久化 77B）、智能体搜索/筛选/重置、设置五分区切换与 v3.1.0 关于版本、日志含附件记录、退出无残留 |
| 截图走查与修复 | 发现并修复 5 项 S3/S4 观感问题：空态孤字、页头孤字、提示词框半行裁切（两轮定位到 padding-box 裁剪）、智能体卡片掉成 2 列、快速下拉管理入口被截断；均已复测关闭 |
| 开发版冒烟 | PASS exit 0：三工作区、6 张智能体卡 3 列、弹窗 8 图标、ready 820 ms、停止 158 ms、无残留、`QUIT_WITH_RUNNING` |
| 打包（`build.js`） | exit 0：`LlamaLauncher-Setup-3.1.0.exe` 138.4 MB，SHA256 `040E283B2496D25E007237F5F980674F1EB80F25D325AFDA083F2DD81D57ED84` |
| 静默安装 `/S` 覆盖 3.0.0 | exit 0；安装版 exe 文件版本 3.1.0 |
| 打包版 / 安装版冒烟 | 均 PASS exit 0：ready 824 ms / 820 ms，停止 157 ms / 158 ms，无 llama.exe 残留；安装版截图为 v3.1 新界面 |
| 未执行 | 真实 .gguf 模型回归（本机磁盘无测试模型）；附件超限/二进制拒绝分支自动化（代码审查通过，见 QA 报告遗留风险） |

> 详细用例矩阵、缺陷台账与遗留风险见 `docs\QA测试报告-v3.1.0.md`；升级路线与四方协同流程见 `docs\v3.1-升级方案与四方协同流程.md`。