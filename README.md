# Llama 启动台 · llama-cpp-client

**基于 llama.cpp（b13605 · Vulkan ×64）的 Windows 本地智能体与模型管理客户端**

本地优先 · 数据不出本机 · 一键启动 · 对话 / 智能体 / 提示词工坊 / 模型体检 / 在线模型库

[![Release](https://img.shields.io/badge/release-v3.2.0-8fb3a8?style=flat-square)](https://github.com/liaiden2020/llama-cpp-client/releases/tag/v3.2.0)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-4b5563?style=flat-square)](#安装与快速开始)
[![llama.cpp](https://img.shields.io/badge/llama.cpp-b13605%20Vulkan-4b5563?style=flat-square)](https://github.com/ggml-org/llama.cpp)
[![License](https://img.shields.io/badge/license-MIT-4b5563?style=flat-square)](LICENSE)

> **最新版本 v3.2.0 已发布**：思考强度四档 + 跟随（GGUF 模板能力画像）、思考/正文实时分段速度、上下文用量条与 80%/95% 预警、HF 预览弹窗放大/拖拽/尺寸持久化、底栏与消息元信息统一布局。  
> 安装包下载：[Releases · v3.2.0](https://github.com/liaiden2020/llama-cpp-client/releases/tag/v3.2.0)  
> 更新记录：[CHANGELOG.md](CHANGELOG.md) ｜ v3.2.0 测试报告：[QA测试报告-v3.2.0.md](launcher/docs/QA测试报告-v3.2.0.md) ｜ v3.1.3 测试报告：[QA测试报告-v3.1.3.md](launcher/docs/QA测试报告-v3.1.3.md)

---

## 界面预览

| 运行参数抽屉（上下文 / 显存 / 采样） | 智能体 AI 优化提示词（离线五段预览） |
| :---: | :---: |
| ![运行参数抽屉](launcher/docs/screenshots/run-params-drawer.png) | ![智能体优化预览](launcher/docs/screenshots/agent-optimize-preview.png) |
| **提示词工坊 · 画面专业提示词** | **提示词工坊 · 笑话提示词与模型生成** |
| ![提示词工坊画面](launcher/docs/screenshots/prompt-studio-image.png) | ![提示词工坊笑话](launcher/docs/screenshots/prompt-studio-joke.png) |
| **冷加载 / 内存换页等待提示** | **思考折叠与性能标签** |
| ![等待提示](launcher/docs/screenshots/chat-waiting-hint.png) | ![思考与性能](launcher/docs/screenshots/chat-reasoning-perf.png) |
| **长度截断提示与同气泡续写** | **真实模型热对话（Q4_K_M · 16K 上下文）** |
| ![截断续写](launcher/docs/screenshots/chat-truncated-continue.png) | ![真实模型对话](launcher/docs/screenshots/realmodel-warm-chat.png) |

---

## 这个项目是什么

**Llama 启动台**（仓库名 `llama-cpp-client`）把你本机的 [llama.cpp](https://github.com/ggml-org/llama.cpp) 推理引擎包装成一个“打开就能用”的 Windows 桌面客户端。它不重新发明推理引擎，而是负责把 `llama.exe serve` 的启动参数、进程生命周期、模型目录、设置持久化管好，并在上面提供一套真正顺手的本地 AI 工作台：

- **不锁上下文**：默认单槽 16K（16384），支持 4K / 8K / 16K / 32K / 64K 一键档位、手动 0–1,048,576、以及“跟随模型原生上下文”。
- **不慢吞吞**：默认 `-c 16384 -np 1 -fa on --no-reasoning-preserve`；采样参数与思考开关逐次请求透传，短问题不再被长篇“内心独白”拖慢。
- **不只是聊天框**：对话工作区 + 类目化智能体 + 提示词优化 + 提示词工坊 + 模型医生 + Hugging Face 在线模型库一键下载。
- **本地优先**：设置、会话、日志都在本机，无遥测；模型权重完全由你自己掌控。
- **界面克制**：中性石墨底 + 冷雾白文字 + 低饱和青瓷点睛 + 月白反白主按钮，语义红只留给错误和危险。

---

## 核心功能

### 1. 对话工作区

- ChatGPT 式三栏布局：可折叠侧栏（280px ↔ 64px）、按时间分组的会话列表、搜索会话标题与正文、重命名 / 删除、新对话。
- 顶部模型胶囊与智能体 chip：随时切换模型与当前会话绑定角色，不丢会话历史。
- 流式回复、Markdown 渲染、代码块一键复制、思考过程折叠、首字耗时 / 生成速度（tok/s）/ 总用时标签。
- 长度截断提示条：`finish_reason=length` 时提示“已达单次回复长度上限”，可点「继续生成」在原气泡内续写拼接。
- 支持添加最多 6 个文本 / 代码附件（单文件 ≤256KB）作为上下文、重新生成、停止生成、导出 Markdown、回到底部按钮。
- 中文输入法保护：组合态（`isComposing` / `keyCode=229`）下 Enter 不误发送、Esc 不误关弹窗。
- 快捷键：`Ctrl+N` 新对话 · `Ctrl+K` 搜索 · `Ctrl+B` 收起/展开侧栏 · `Ctrl+,` 设置 · `Esc` 关闭弹层。

### 2. 推理参数与速度（v3.1.3 重点）

- **双入口抽屉**：顶栏「运行参数」与模型卡「调参」打开同一个抽屉；随时看到当前模型名、原生上下文与生效提示。
- **上下文长度**：4K / 8K / 16K / 32K / 64K 快捷档位 + 手动输入（0–1,048,576）；填 `0` 或点「用模型原生」= 自动读取 GGUF 原生上下文并传正整数 `-c`，不再出现“永远 4096”。
- **显存与推理**：GPU 层数（`auto` / `all` / 0–9999，不再被悄悄回退成 auto）、并发槽位（默认 1 独占 KV 缓存，解决旧版 4 槽均分 4096）、Flash Attention（`on / auto / off`）、KV 缓存精度（`f16 / q8_0 / q4_0`）、高级 CPU 线程 / 批大小。
- **生成与采样**：温度、Top P、Top K、重复惩罚、最大输出 tokens（0 = 不限制）、思考模式 / 思考预算、跨轮保留思考——这些参数保存即刻生效，**不会重启模型**。
- **两个一键预设**：「极速秒回」（16K 单槽 + 关思考）与「深度思考」（32K 单槽 + 思考不限）；预设只填入表单，点「保存」才生效，取消不改动。
- **重启边界清晰**：只有上下文 / GPU 层数 / Flash Attention / KV 精度 / 槽位 / 线程 / 批大小等“服务端参数”变化才重启 llama；底部按钮会明确显示「保存（即时生效）」或「保存并重启服务」。
- **原子校验**：任何非法值整包拒绝，不写设置、不重启进程；滑块精度经过修正（温度 0.01 步进、Top P 0.88 不再被吸附成 0.90）。
- **等待体验**：首字前展示三点动画和“冷加载约需 1–2 分钟”说明；当模型体积大于当前可用物理内存时，主动提示“后台大型游戏/软件挤占内存会导致硬盘换页变慢”；首字耗时 ≥15 秒自动标注「含模型冷加载」。

**同机 A/B 实测（同一台机器、同一个 32.8GB 模型：`Qwen4-35B-A3B-UD-Q4_K_M`）**

| 指标 | 旧默认参数 | v3.1.3 默认提速参数 | 变化 |
| --- | --- | --- | --- |
| 服务端槽位 / 单槽上下文 | 4 槽，每槽 4096 | **1 槽，16384** | 单用户独占，不再均分 |
| 短问题：整段耗时 | 17,068 ms | **5,690 ms** | **快 3.0 倍** |
| 短问题：正文首字 | 9,936 ms | **2,635 ms** | **快 3.8 倍** |
| 短问题：解码速度 | 9.4 tok/s | **21.6 tok/s** | 约 2.3 倍 |
| 多轮长历史：整段耗时 | 47,429 ms | **21,396 ms** | **快 2.2 倍** |
| 多轮长历史：思考字符数 | 619 字 | **0 字（按需关闭）** | 不再阻塞正文 |

> 说明：首次冷加载权重取决于硬盘和内存状态，B 组 19.7s 的加载发生在 A 组刚把模型读入系统页缓存的条件下，不与 A 组 113.3s 冷加载直接等口径比较。真实瓶颈与排查细节见下方 [速度与内存 FAQ](#常见问题与注意事项)。

### 3. 智能体与提示词共创

- **13 个内置智能体，5 大分类**：全部智能体 / 模型与工具 / 会议与办公 / 编程开发 / 学习与创作。
  - 内置：通用助手、模型医生、模型猎手、提示词工坊、编程助手、代码评审、调试排错、文案润色、中英翻译、会议纪要、公文写作、学习辅导、创意策划等。
- **内置智能体可直接调优**：名称 / 简介 / 系统提示词 / 温度 / Top P / Top K / 重复惩罚 / 最大输出都能改，保存后写入本地覆盖层 `agentOverrides.v1`，重启软件仍保留；结构字段（`id` / `tools` / `category` / `builtin`）锁定不被覆盖篡改；「恢复内置默认」二次确认后只清除该智能体的覆盖，不影响你自建的智能体。
- **AI 优化提示词**：
  - 编辑弹窗内提供「AI 优化提示词」：离线即可把一句话扩成“角色与定位 / 核心任务 / 工作流程 / 约束与边界 / 输出格式”五段式结构化预览；连上模型后还可用在线深度润色。
  - 先预览，满意点「采用此版本」只回填输入框（不自动保存），不满意点「放弃预览」原稿一字不动。
  - 输入框草稿也支持离线优化与在线「AI 深度润色」浮层预览替换，不自动发送。
  - 异步请求带递增序号与弹窗生命周期守卫，旧慢请求不会覆盖新结果，关闭弹窗后迟到响应直接丢弃。
- **提示词工坊（离线可用，不依赖模型在线）**：
  - 识别 6 类创作领域：**画面、分镜 / 视频、笑话、文本 / 故事、代码、通用**。
  - 先提问：每个领域自动生成 **恰好 3 组关键问题 × 每组 5 个选项**，可自由补充自定义要求；回答后再合成，而不是直接甩一段泛泛模板。
  - **画面类**：输出中文六段专业描述（主体与叙事瞬间、材质细节、美术风格、镜头语言与 35mm / 85mm 等焦段、光影与 **60-30-10 配色**、画幅比例与生成参数）+ **可直接粘贴的英文 Prompt**（含 `--ar 16:9` 等参数）+ **防塑料感负面词**。按钮如实标注为「复制提示词 / 填入输入框 / 让模型润色画面描述 / 复制英文 / 复制负面词」，不谎称客户端直接生成位图。
  - **笑话类**：生成包含受众定位、三段式铺垫—误导—反转结构、字数 / 节奏与禁忌清单（不解释笑点、不加 emoji 替代笑点、不堆烂梗、不低俗冒犯）的提示词；点「让模型生成」可一键把提示词发给本地模型，在普通对话流里输出笑话正文。

### 4. 模型中心、模型医生与在线模型库

- **本地模型**：只读扫描模型目录、自动合并多分片（如 `00001-of-00002`）显示总体积、识别 `mmproj` 视觉配件不报错、展示原生上下文、大小与显存 / 内存适配提示。
- **模型医生（免服务可用）**：一键体检全部模型；读取 GGUF 头并核对 llama.cpp 支持的架构白名单（v3.1.3 修复编译器字符串后缀合并导致 `qwen2` / `rwkv7` 漏检，已知架构补齐至 92 个）；对第三方 Strata PLE 分包、缺失分片、不支持的架构给出人话诊断与修复按钮（如“找兼容替代模型”）。对话内切换到「模型医生」也可以直接用自然语言问“帮我体检整个模型目录”。
- **模型加载 / 卸载**：通过 llama router 的 `/models/load`、`/models/unload` 手动预热到 GPU 或释放显存，显示实例端口，首次对话也会按需自动加载。
- **Hugging Face 在线模型库**：关键词搜索、排序、量化版本详情卡（主模型单选 / `mmproj` 勾选 / PLE 禁用并警告）；下载前 GGUF 头预检（拦截不支持的架构，预检不过 0 字节落盘）；`.part` 断点续传、取消保留进度、失败重试、右下角悬浮下载面板。
- **特殊网络方案**：默认自动优选国内镜像 `hf-mirror.com`，支持固定镜像 / 自定义镜像站 / HTTP 代理（CONNECT 隧道）/ HF Token；修改下载与网络设置不会重启本地推理服务。
- **模型猎手智能体**：按用途和显存推荐开源 GGUF 并给出下载入口（无需本地模型在线）。

### 5. 服务管理与本地安全

- 内置完整 **llama.cpp b13605 Vulkan x64** 二进制，安装即可用，无需单独安装推理引擎。
- 自动拉起 `llama.exe serve`（router 模式，默认 `127.0.0.1:9931`），实时状态与运行日志，可一键打开官方 WebUI；关闭窗口时结束整棵子进程树，不留残留。
- Electron 安全基线：`contextIsolation: true`、`sandbox: true`、渲染进程无 Node 集成；CSP 仅允许访问本机 `127.0.0.1` / `localhost` 端口。
- 数据位置：设置与日志在 `%APPDATA%\Llama 启动台`，会话 / 智能体覆盖在本地浏览器存储；**没有账号体系，没有云端上传，没有遥测**。

---

## 安装与快速开始

### 方式一：下载安装包（推荐）

1. 打开 [Releases · v3.2.0](https://github.com/liaiden2020/llama-cpp-client/releases/tag/v3.2.0)，下载 **`LlamaLauncher-Setup-3.2.0.exe`**。
2. 双击安装。NSIS 一键安装，默认装到当前用户目录 `%LOCALAPPDATA%\Programs\llama-launcher`，自动创建桌面快捷方式「Llama 启动台」。
3. 启动后在「**设置 → 服务与目录 → 模型目录**」选择存放 `.gguf` 的文件夹；没有模型可去「**模型 → 在线模型库**」搜索并下载（也可用 Hugging Face 镜像 / 代理）。
4. 可选：在「**模型**」页点「加载到 GPU」预热（不点也行，首次对话会自动加载）。
5. 回到「**对话**」，顶部选择模型和智能体，发送消息即可。

**v3.2.0 安装包校验**

- 文件名：`LlamaLauncher-Setup-3.2.0.exe`
- 大小：138.5 MB（`145,258,783` 字节）
- SHA256：`4E7DDC1EA7BFC91BC6DA864D01772008A371E6595F35EFF1E3E887B74FBC4243`（与 Release 附件 `SHA256SUMS.txt` 一致）
- 静默安装：`LlamaLauncher-Setup-3.2.0.exe /S`（当前为 oneClick 模式，不支持 `/D` 自定义目录）
- 覆盖升级：直接运行新版安装包即可，**不需要卸载**，保留你的设置、会话和模型目录配置（卸载默认也不删除用户数据）。
- 安装与验证：`/S` 静默覆盖安装 exit 0；安装后版本 `3.2.0.0`，内置 `llama.exe` 与仓库根哈希一致；安装版隔离冒烟 PASS（临时 userData、随机端口、`isPackaged=true`、关于面板 `v3.2.0`、用户配置与模型零污染）。
- 历史版本校验：v3.1.3 安装包（`145,239,332` 字节，SHA256 `33923C25E4AC7F985C6B94B496C3D147F06F0E4056905CD2B53E4C004915C7F8`）可在其 GitHub Release 页面下载核对。

### 系统要求

| 项目 | 要求 |
| --- | --- |
| 系统 | Windows 10 / 11 x64 |
| 显卡 | 支持 Vulkan 的 GPU（Intel Arc / NVIDIA / AMD 均可；本项目真机实测平台为 Intel Arc A770 16GB + 31.9GB 内存）。纯 CPU 也可运行但速度较慢。 |
| 内存 | 建议物理内存 ≥ 模型文件体积 + 2–4GB；超大模型超出内存时可用但会触发硬盘换页，速度明显下降 |
| 模型 | 自备 GGUF 模型，或在客户端「在线模型库」下载（模型权重不随仓库分发） |

> 安装包已内置 `llama.cpp b13605` Vulkan x64 全部二进制（安装目录 `resources/llama/`），无需另装 llama.cpp。

---

## 使用指南

### 调上下文与速度

- **日常闲聊 / 写作**：保持默认 **16K（16384）** 即可，KV 缓存占用小、速度稳。
- **长文档 / 超长上下文**：打开顶栏「运行参数」，点 32K / 64K 或「用模型原生」（`0` = 跟随模型原生上下文，本机 32.8GB 模型原生为 1,048,576）；注意上下文越大越吃显存/内存。
- **想最快出字**：预设点「极速秒回」→ 保存（16K 单槽 + 关闭思考）。
- **复杂推理 / 写代码**：预设点「深度思考」→ 保存（32K 单槽 + 思考不设限）。
- **只改温度 / Top P**：直接调「生成与采样」→ 保存即时生效，不会重启模型、不会重新加载权重。
- 底部提示条「保存（即时生效）」与「保存并重启服务」会明确告诉你本次保存的实际行为。

### 用提示词工坊创作画面或笑话

1. 侧栏进入「**智能体 → 模型与工具 → 提示词工坊**」，或从对话顶部智能体 chip 切换。
2. 直接说想法，例如：
   - “我想生成一张雨夜霓虹下古风侠客站在城墙上的画面”
   - “我想要一个职场冷笑话，要能发朋友圈”
3. 按提示点选 **3 组问题**（每组 5 个选项），可补充自定义要求（如“冷青色调、王家卫电影感、不要出现现代汽车”）。
4. 点「合成专业提示词」获得结果：
   - 画面：中文六段描述 + 英文 Prompt + 负面词；用「复制提示词 / 复制英文 / 复制负面词」拿到绘图工具使用。
   - 笑话：受众、三段反转结构、字数与禁忌清单；点「让模型生成」让本地模型直接写出笑话正文。

> 提示词工坊是**离线**的提示词与创意工具，画面类产出的是给绘图/视频模型用的专业提示词，不是在本客户端内生成图片；笑话和文本类可以直接由本地模型生成正文。

### 调优智能体

1. 进入「**智能体**」页，选择内置或自定义智能体。
2. 内置智能体点「**调优**」，修改提示词或参数并保存；重启软件后依然生效（卡片显示已调优徽标）。
3. 提示词编辑框上方的「**AI 优化提示词**」：离线五段式预览或在线深度润色 → 满意点「采用此版本」，不满意点「放弃预览」，不会自动保存。
4. 想还原：点「**恢复内置默认**」，经过两次确认后仅恢复该内置智能体的原始配置，不影响你的自定义智能体。

---

## 常见问题与注意事项

### 为什么模型已经加载了，客户端有时还是慢？

先区分三种情况：

1. **旧版客户端的参数问题（v3.1.3 已修复）**：旧版没有显式传 `-c` / `-np`，llama router 默认开 4 个槽位把上下文均分成 4096；同时请求没有关闭冗长思考，导致单次回复前先生成大量不可见推理。v3.1.3 改为默认单槽 16K + Flash Attention 开启 + 跨轮不保留思考，并全量透传采样与思考开关。同机 A/B 实测短问题整段耗时从 17.1s 降到 5.7s（3.0 倍）、正文首字从 9.9s 降到 2.6s（3.8 倍）。
2. **模型体积大于可用物理内存导致的硬盘换页**：当模型文件（例如 32.8GB）超过物理内存（例如 31.9GB），或后台有大型游戏 / 软件占用大量内存时，模型权重放不进内存，推理时只能反复从 SSD 换页读取，速度会降到每秒几个 token。这是操作系统与硬件物理约束，不是客户端链路造成的——绕开客户端直接裸调官方 llama 引擎，在同样内存压力下也只有约 2.5–3.2 tok/s。**运行大模型时请尽量关闭占内存的大型游戏 / 软件**；模型加载完成后，同一进程的后续对话会明显变快。
3. **首次冷加载**：模型第一次从硬盘加载可能需要 1–2 分钟（取决于模型大小和硬盘速度）。客户端会在等待区提示「首次冷加载约需 1–2 分钟」，并在首字耗时 ≥15 秒时在消息下方标注「含模型冷加载」，不要把首次读盘时间当成日常生成速度。热模型加载完成后，后续对话会快很多。

### 为什么官方网页有时看起来更快？

官方网页通常在你已经打开或后台已加载好模型时测试，或者当时没有其他程序占用内存 / 显存；而客户端如果刚启动，首次对话要付一次权重加载成本。客户端和官方网页调用的是同一个 llama 引擎，v3.1.3 已用控制变量实验确认客户端链路本身无额外减速（详见 [QA 测试报告 v3.1.3](launcher/docs/QA测试报告-v3.1.3.md)）。

### 我的数据和设置存在哪里？

- 设置：`%APPDATA%\Llama 启动台\settings.json`
- 运行日志：`%APPDATA%\Llama 启动台\logs\llama-server.log`
- 会话 / 自定义智能体 / 调优覆盖：Electron 本地存储（`%APPDATA%\Llama 启动台\Local Storage`）
- 模型文件：你自己指定的模型目录（只读扫描，客户端不移动、不修改、不删除你的 GGUF）

设置修改做原子校验：非法值整包拒绝，不写配置、不重启服务；改采样类设置不重启模型；仅服务端服务参数变动才重启。

### 使用注意事项

- **模型许可**：仓库与安装包不包含任何模型权重；你下载或使用模型时需遵守对应模型提供方的许可协议（如 Qwen License、Llama License、Apache-2.0、MIT 等）。
- **显卡平台**：本版安装包只提供 Windows x64 + Vulkan 引擎；其他后端（CUDA / ROCm / SYCL）需要自行替换 `llama.exe` 与 DLL 或重新打包。本轮真机测试只在 Intel Arc A770（Vulkan）+ 31.9GB 内存上完成。
- **网络与代理**：Hugging Face 在线库默认走国内镜像 `hf-mirror.com`；访问受限的网络请自行在「设置 → 下载与网络」配置代理或镜像。
- **端口冲突**：默认端口 9931；如果手动起过另一个 llama 服务，请在「设置 → 服务与目录」改端口，避免冲突。
- **中文输入法保护**：Windows 不同输入法在组合态下的按键事件可能有细微差异；如遇到回车误发送请反馈。
- **客户端不直接出图**：提示词工坊产出专业提示词，可用于 Midjourney、即梦 / Seedream、可灵等绘图/视频工具；冷笑话与故事文本可直接由本地模型生成。

---

## 更新动态

完整记录见 [CHANGELOG.md](CHANGELOG.md)。

| 版本 | 日期 | 更新亮点 |
| --- | --- | --- |
| **v3.2.0**（已发布） | 2026-12-24 | 思考强度四档 + 跟随（`thinkingLevel`、GGUF 模板能力画像、400 降级标注）；思考/正文分段实时 tok/s 与 `timings_per_token`；上下文用量条（`ctxBaseline`、usage 校准、80%/95% 预警、四段 tooltip）；HF 预览弹窗放大/拖拽/最大化/尺寸持久化；底栏与消息元信息统一布局（宽屏单行、窄屏两行、警告条不隐藏不截断）；18/18 回归套件通过；安装包已完成静默覆盖安装与安装版冒烟 |
| **v3.1.3** | 2026-12-24 | 推理提速（单槽 16K、Flash Attention、透传采样与思考开关）；上下文解锁（4K–64K / 模型原生 / 0=原生）；运行参数抽屉 + 极速秒回/深度思考预设；内置智能体调优与恢复默认；AI 优化提示词（离线五段 + 在线润色 + 预览采用/放弃）；提示词工坊（6 领域、先问 3 题再出专业提示词，画面/笑话等）；模型医生架构识别修复；冷加载与内存换页提示；截断提示与续写；11 个缺陷闭环 |
| v3.1.2 | 2026-12-23 | 模型医生（免服务体检 + 架构/日志诊断）、模型猎手、Hugging Face 在线模型库与下载（镜像/代理/Token、预检、断点续传）；智能体类目重构；输入法 Enter 守卫；模型中心与下载面板修复 |
| v3.1.1 | 2026-12-23 | 界面配色与降噪（石墨 / 冷雾白 / 青瓷 / 月白）；智能体页左侧点击定位不跳对话 |
| v3.1.0 | 2026-12-23 | ChatGPT 式对话体验重做（侧栏、搜索、重命名、附件上下文、重新生成、回到底部、导出）；设置五分区弹窗 |
| v3.0.0 | 2026-12-23 | 三工作区（对话 / 模型 / 智能体）；模型加载卸载；内置 + 自定义智能体系统；导出 Markdown |
| v2.0.0 | 2026-12-23 | 内嵌聊天客户端 + 设置抽屉 |
| v1.0.0 | 2026-12-23 | 首个可用版本：llama.cpp b13605 Vulkan x64 一键启动桌面客户端 |

**v3.2.0 测试与质量摘要**：T1-6 全量回归 18/18 套件通过（0 失败）；隔离冒烟 PASS；模块单测 105 项断言通过 + 正式契约单测 7/7；专项 E2E 95/95（T1 系列 46 + v3.1.2 兼容 26 + v3.1.3 兼容 23）；真实 Qwen4 隔离 19931 同日留档（思考五档 8/8、分段速度 2/2、上下文 6/6）；`LlamaLauncher-Setup-3.2.0.exe` 已构建并通过 `/S` 静默覆盖安装与安装版隔离冒烟（版本 3.2.0、`isPackaged=true`、内置 llama 哈希一致）；用户真实配置与模型零污染。详见 [QA 测试报告 v3.2.0](launcher/docs/QA测试报告-v3.2.0.md)。

**v3.1.3 测试与质量摘要**：正式用例 28/28 通过；纯函数与模块单测 71 项断言全部通过；界面回归 9/9、聊天与提示词 11/11、智能体持久化 3/3、真实进程参数 3/3、真实 32.8GB 模型 3/3；旧版兼容回归 18/18、在线下载回归 8/8；终版安装包静默覆盖安装与用户数据零污染验证 10/10 通过。详见 [QA 测试报告 v3.1.3](launcher/docs/QA测试报告-v3.1.3.md)。

---

## 从源码构建与开发

### 环境要求

- Windows 10 / 11 x64
- Node.js ≥ 20（本项目在 Node 22 下开发与打包）
- npm（安装 Electron 45.6.1 与 electron-builder 26.18.0，作为 devDependencies）
- 上游 llama.cpp 二进制：`llama.cpp` release **b13605** 的 `llama-b13605-bin-win-vulkan-x64.zip`

### 目录结构

```text
llama-cpp-client/
├─ README.md                 项目总览（本文件）
├─ CHANGELOG.md              版本更新记录
├─ LICENSE                   MIT 许可
├─ .gitignore
├─ launcher/                 Electron 客户端源码与构建脚本
│  ├─ package.json           版本、依赖、electron-builder 配置
│  ├─ README.md              开发与架构说明
│  ├─ src/                   主进程 / preload / 渲染层 / 共享模块
│  ├─ scripts/               打包、基准与自动化测试脚本
│  ├─ build/                 图标资源（icon.ico / icon-source.png）
│  └─ docs/                  方案文档、QA 报告与界面截图
└─ llama.exe / *.dll         上游 llama.cpp b13605 Vulkan 二进制（不入 git）
```

> 仓库不提交 llama.cpp 二进制（根目录 `*.exe` / `*.dll`、`launcher/vendor/`）、`launcher/node_modules/`、打包产物 `launcher/dist/` 以及本地测试证据 `qa-results/`；`launcher/scripts/build.js` 会在打包前自动把根目录中的 `*.exe` / `*.dll` / `LICENSE-LLVM-OpenMP` 同步到 `launcher/vendor/llama`。

### 获取 llama.cpp 二进制

从 [llama.cpp Releases](https://github.com/ggml-org/llama.cpp/releases/tag/b13605) 下载 `llama-b13605-bin-win-vulkan-x64.zip`，解压后把其中的 `llama.exe`、`llama-server.exe`、全部 `*.dll` 与 `LICENSE-LLVM-OpenMP` 放到本仓库根目录（与 `README.md` 同级）。

### 运行与打包

```powershell
# 1. 安装依赖
cd launcher
npm install

# 2. 开发模式启动
npm start

# 3. 一键打包（产出 launcher\dist\LlamaLauncher-Setup-<version>.exe 与 SHA256SUMS.txt）
$env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'
npm run dist

# 4. 静默安装（默认装到当前用户目录，不卸载旧版即可覆盖；oneClick 模式不支持 /D）
dist\LlamaLauncher-Setup-<version>.exe /S
```

> `npm run dist` 等价于 `node scripts/build.js`：同步 `vendor/llama` → `electron-builder --dir` 解包 → NSIS 安装包 → 生成 `SHA256SUMS.txt`。  
> 当前开发机可能用目录联接复用外部 `node_modules`；克隆到新机器时直接执行 `npm install` 即可。

### 本地测试脚本

```powershell
cd launcher

# 纯函数与模块单测
node scripts\test-unit-formal-v313.js   # v3.1.3 正式契约单测（7 组）
node scripts\test-thinking-v32.js       # v3.2 思考模板画像 / 档位 / 请求字段（16 项）
node scripts\test-prompt-studio.js      # 提示词工坊（12 项）
node scripts\test-chat-core.js          # SSE 解析 / Markdown / 分段速度 / 上下文估算（33 项）
node scripts\test-agent-core.js         # 智能体核心 / 附件 / 导出（19 项）
node scripts\test-hf-service.js         # HF 下载 / 预检 / 续传（13 项）
node scripts\test-model-doctor.js       # 模型医生（12 项）

# v3.2 隔离冒烟与全量回归（临时 userData + 随机端口，不触碰真实配置 / 9931）
node scripts\test-smoke-isolated-v32.js
node scripts\run-v32-regression.js      # 18 套件，产物 qa-results\v3.2\t1-6\
node scripts\test-e2e-thinking-v32.js   # T1-1 思考四档 Mock E2E（10 项）
node scripts\test-e2e-speed-v32.js      # T1-2 分段速度 Mock E2E（7 项）
node scripts\test-e2e-context-v32.js    # T1-3 上下文用量条 Mock E2E（9 项）
node scripts\test-e2e-repo-modal-v32.js # T1-4 预览弹窗 Mock E2E（11 项）
node scripts\test-e2e-layout-v32.js     # T1-5 底栏布局 Mock E2E（9 项）

# Electron 真实界面端到端（CDP + Mock OpenAI / 真实 llama.exe）
node scripts\test-e2e-v313.js ui               # 界面、抽屉、工坊、像素回归
node scripts\test-e2e-v313.js chat             # 请求透传、流式、优化、输入法
node scripts\test-e2e-v313.js agentsPersist    # 智能体调优持久化与恢复默认
node scripts\test-e2e-v313.js realSpawn        # 真实 llama 子进程参数与重启边界
node scripts\test-e2e-v313.js realmodel        # 真实大模型冷加载 + 热对话（需按本机修改模型路径）

# 兼容性回归
node scripts\test-e2e-v312.js
node scripts\bench-perf-v313.js
```

> 测试脚本使用隔离临时数据目录与随机空闲端口；`test-e2e-v313.js` 中 `REAL_MODELS_DIR` 默认指向作者的本地模型路径，如运行真实模型用例请改为你自己的模型目录。详细测试结果见 [QA 测试报告 v3.1.3](launcher/docs/QA测试报告-v3.1.3.md)。

### 进一步文档

- 开发与架构说明：[launcher/README.md](launcher/README.md)
- v3.2 功能完善任务清单与验收记录：[launcher/docs/v3.2-功能完善任务清单.md](launcher/docs/v3.2-功能完善任务清单.md)
- v3.2 QA 测试报告：[launcher/docs/QA测试报告-v3.2.0.md](launcher/docs/QA测试报告-v3.2.0.md)
- v3.1.3 四方协同与提示词共创方案：[launcher/docs/v3.1.3-推理提速与参数调节及提示词工坊方案.md](launcher/docs/v3.1.3-推理提速与参数调节及提示词工坊方案.md)
- v3.1.3 QA 测试报告：[launcher/docs/QA测试报告-v3.1.3.md](launcher/docs/QA测试报告-v3.1.3.md)
- 历史方案与测试报告：[launcher/docs/](launcher/docs/)

---

## 许可与致谢

- 本项目代码采用 [MIT License](LICENSE) 开源。
- 推理引擎：[llama.cpp](https://github.com/ggml-org/llama.cpp)（MIT License）与 ggml；其发行二进制随包附带 `LICENSE-LLVM-OpenMP`（Intel LLVM OpenMP 运行时许可）。
- 桌面框架：[Electron](https://www.electronjs.org/)；打包：[electron-builder](https://www.electron.build/)。
- 模型下载：Hugging Face 及其公共镜像 `hf-mirror.com`。
- 界面设计：中性石墨底 + 冷雾白文字 + 低饱和青瓷点睛 + 月白反白主按钮。

> 本客户端为个人开发的开源本地工具，与 llama.cpp 官方、Hugging Face、模型提供方无隶属关系。模型输出内容由模型本身决定，请自行甄别并遵守相关法律法规与模型许可。