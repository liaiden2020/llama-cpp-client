# Llama 启动台 v2.0.0

把 llama.cpp（build 13605 · Vulkan x64）包装成可一键启动的 Windows **桌面聊天客户端**：打开就是一个客户端界面，左边是会话与服务状态，右边直接和本地模型对话；端口、模型目录、llama.exe、推理参数全部收进了「设置」抽屉。

## 它启动了 llama.cpp 的什么？

llama.cpp 这个发行包的主入口是 `llama.exe`，它自带一个统一启动器：

- `llama.exe serve` —— 启动 HTTP API 服务（**router 模式**：监听 `127.0.0.1:9931`，自动扫描模型目录、按需加载 `.gguf` 模型，内置 Llama Chat WebUI 页面）
- `llama.exe --version` → `1.2.0-dev (build 13605, commit 2cd6e67b0)`
- 另有 `cli / download / service / bench / quantize …` 等子命令，本客户端只封装了「一键启动 serve」。

客户端做的事，等价于在 llama 目录下执行：

```
llama.exe serve --host 127.0.0.1 --port 9931 [--models-dir <模型目录>] [-c <上下文>] [-ngl <GPU 层数>]
```

## v2.0.0 功能

**客户端界面（内嵌聊天，不再依赖浏览器）**

- 打开客户端即自动拉起 llama 服务（可在设置里关掉「启动时自动启动服务」），就绪后直接进入对话界面
- 通过 llama-server 的 OpenAI 兼容接口 `POST /v1/chat/completions`（`stream: true`）**流式**输出，逐字渲染 Markdown（标题 / 列表 / 引用 / 表格外常用语法 / 代码块带语言与「复制」按钮）
- 模型下拉选择器：实时读取 `GET /v1/models`（每 4 秒轮询一次加载状态），显示「未加载 / 加载中 / 已加载 / 加载失败」，首次对话时由 router 自动加载模型
- 生成中可随时点击**停止**（AbortController 中断流）；支持 `reasoning_content` 思考过程折叠显示，回复完成后显示 `tok/s`
- 会话列表保存在本机 `localStorage`（键 `llamaLauncher.conversations.v2`）：新建对话、切换、删除、清空当前对话、自动取首句为标题
- 欢迎页 3 张建议卡（服务与模型就绪后可点），顶部提示条按状态给出「启动服务 / 打开设置 / 重试启动」入口
- 侧边栏服务卡片：状态（待机 / 启动中 / 运行中 / 停止中 / 异常）、运行计时、服务地址、启动/停止、日志入口
- 顶部状态胶囊 + 「设置」按钮；无边框窗口（最小化 / 最大化 / 关闭）；保留「官方 WebUI ↗」作为浏览器入口

**设置抽屉（右上角「设置」或 Esc 关闭）**

| 分组 | 可设置项 | 说明 |
| --- | --- | --- |
| 服务 | 服务端口 | 默认 9931（1024–65535）；运行中修改会自动重启服务；接管的外部服务不允许改端口 |
| 服务 | 模型目录 | 选择存放 `.gguf` 的文件夹，显示模型数量（悬停看文件名与大小）；服务运行中修改会自动重启 |
| 服务 | llama.exe | 默认内置（`resources\llama\llama.exe`），可更换为任意位置的 llama.exe；可打开所在位置 |
| 推理参数 | 上下文长度 `-c` | 0 = 跟随模型默认；改动后自动重启服务生效 |
| 推理参数 | GPU 层数 `-ngl` | 自动（`auto`）/ 全部（`all`）/ 0（仅 CPU）；改动后自动重启服务生效 |
| 推理参数 | 温度 | 0–1.5 滑杆，随每次请求的 `temperature` 发送 |
| 推理参数 | 系统提示词 | 每次对话作为 `system` 消息发送 |
| 通用 | 启动时自动启动服务 | 默认开启 |
| 运行日志 | 实时日志 + 清空 | llama-server stdout/stderr 带级别着色；落盘 `%APPDATA%\Llama 启动台\logs\llama-server.log` |
| 关于 | 客户端 / 引擎版本 | 以及「在浏览器打开官方 WebUI」 |

**其它**

- 停止服务使用 `taskkill /T /F` 结束整棵进程树；关闭客户端窗口时也会同步清理 llama 进程（`before-quit`）
- 设置自动保存到 `%APPDATA%\Llama 启动台\settings.json`
- CSP 仅允许 `connect-src` 访问本机 `127.0.0.1` / `localhost` 任意端口；渲染层 `contextIsolation: true`、`sandbox: true`、无 Node 集成
- 单实例运行；二次启动会聚焦已有窗口

## 使用

1. 双击桌面快捷方式 **Llama 启动台**（或安装目录下的 `Llama 启动台.exe`），服务会自动启动
2. 在「设置 → 模型目录」选中存放 `.gguf` 模型的文件夹（还没有模型时顶部会有提示条）
3. 回到主界面，在左上角选择模型，直接在下方输入框对话（Enter 发送 · Shift+Enter 换行）
4. 需要改端口 / GPU 层数 / 上下文 / 温度 / 系统提示词，都在右上角「设置」里

## 产物

- 安装包：`launcher\dist\LlamaLauncher-Setup-2.0.0.exe`（NSIS 一键安装，内置完整 llama.cpp Vulkan 二进制）
- 解包目录：`launcher\dist\win-unpacked\`
- 已安装位置：`%LOCALAPPDATA%\Programs\llama-launcher`（桌面快捷方式 + 开始菜单 + 卸载入口）
- 冒烟测试截图与报告：`launcher\dist\smoke\`

## 工程结构

```
launcher/
├─ package.json          # Electron 45.6.1 + electron-builder 26.18.0，build 配置（nsis / extraResources）
├─ src/
│  ├─ main.js            # 主进程：窗口、设置、spawn llama.exe serve、/health 轮询、日志、IPC、冒烟测试
│  ├─ preload.js         # contextBridge 暴露 window.launcher
│  ├─ renderer/
│  │  ├─ index.html      # 客户端界面结构（标题栏 / 侧边栏 / 聊天区 / 设置抽屉）
│  │  ├─ style.css       # 深墨 60% · 月白 30% · 朱砂 10%，磨砂玻璃面板 + 胶片颗粒
│  │  ├─ chat-core.js    # 纯函数：SSE 解析、轻量 Markdown 渲染（先转义再格式化，防注入）
│  │  └─ app.js          # 渲染层逻辑：状态、会话、模型轮询、流式聊天、设置抽屉、日志
│  └─ assets/            # 应用图标（由 build/icon-source.png 派生的各尺寸 PNG/ICO）
├─ build/                # icon.ico、icon-source.png（打包用）
├─ scripts/
│  ├─ build.js           # 一条命令打包：同步 vendor → --dir → nsis → SHA256
│  ├─ make-icon.ps1      # PNG → 多尺寸 ICO
│  ├─ test-chat-core.js  # chat-core 单测（node scripts/test-chat-core.js）
│  └─ test-e2e-chat.js   # 端到端：真实 llama-server + CDP 驱动渲染层完成一轮对话
├─ vendor/llama/         # 打包前从项目根同步来的 llama.cpp 二进制（*.exe / *.dll）
└─ dist/                 # 打包产物
```

> `launcher\node_modules` 是指向 `D:\Programs\ASHTV\node_modules` 的目录联接（复用已装好的 electron / electron-builder，零拷贝）。

## 开发与验证

```powershell
cd D:\AISHEN\llama-b13605-bin-win-vulkan-x64\launcher

# 开发模式运行
node_modules\.bin\electron.cmd .

# chat-core 单测（SSE / Markdown / 转义）
node scripts\test-chat-core.js

# 自动冒烟：界面 → 设置抽屉 → 启动 → 运行中状态 + 渲染层 fetch /v1/models → 停止 → 无残留 → 运行中退出
node node_modules\electron\cli.js . --smoke-test --smoke-shot=dist\smoke\v2-dev.png

# 端到端对话验证（需一个测试 .gguf，脚本会临时改 settings.json 并在结束后还原、清理测试会话）
node scripts\test-e2e-chat.js "<存放测试模型的目录>"

# 打包（产出 dist\LlamaLauncher-Setup-<version>.exe 与 SHA256SUMS.txt）
$env:CSC_IDENTITY_AUTO_DISCOVERY='false'; node scripts/build.js

# 静默安装
dist\LlamaLauncher-Setup-2.0.0.exe /S
```

### 2026-12-23 验证记录

| 场景 | 结果 |
| --- | --- |
| chat-core 单测 | 15 / 15 通过（SSE 解析、跨 chunk 断行、Markdown、HTML 注入防护） |
| 开发版冒烟（`--smoke-test`） | 通过：抽屉开合、825 ms 到 running、`/v1/models` 渲染层直连可达、停止无残留、运行中退出清理 |
| 真实模型端到端（`test-e2e-chat.js`） | 通过：Qwen2.5-0.5B-Instruct Q4_K_M，自动启动 1 s 内 running 并发现模型 → 点建议卡流式回复 95 字 · 28.0 tok/s → 第二轮中途停止显示「已停止生成」→ 新对话/切回 → 改温度 0.90 落盘并更新底部参数 → 关闭后无 llama.exe 残留（测试结束已还原 settings 并清空测试会话） |
| win-unpacked 打包版冒烟 | 通过（ExitCode 0，816 ms 到 running，走 `resources\llama\llama.exe`） |
| 静默安装 `/S` | ExitCode 0，约 15 s；覆盖 1.0.0，`Llama 启动台.exe` 版本 2.0.0.0 |
| 安装版冒烟 | 通过：抽屉 / 启动 / 模型接口 / 停止无残留 / 运行中退出清理 |
| 安装版正常打开（一键启动） | 1.1 s 内 `http://127.0.0.1:9931/health` 返回 200（autoStart 生效）；点关闭按钮后窗口退出且 llama.exe 随之清理、无残留 |

#### 端到端记录

```
modelsDir=%TEMP%\llama-e2e-models (1 个 gguf: qwen2.5-0.5b-instruct-q4_k_m.gguf)
auto-start ok: service=running models=1 picker="qwen2.5-0.5b-instruct-q4_k_m"
streaming: st=true stop=true
turn1: len=95 error="" stopped=false actions=true meta="qwen2.5-0.5b-instruct-q4_k_m 01:30 28.0 tok/s"
after turn1: convs=1 msgs=2 title="你好，请用三句话介绍一下你自己。" genParams="温度 0.70 · 上下文 默认"
turn2 stop: stopped=true error="" stopBtn=false rows=2
new chat → emptyHidden=false；switch back → rows=4
drawer: port=9931 ctx=0 gpu=auto temp=0.7 autoStart=true logCount="52 行"
temp saved: gen="温度 0.90 · 上下文 默认" toast="温度已设为 0.90"
app exited (code=0), leftover llama.exe=false → E2E PASS
```