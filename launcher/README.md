# Llama 启动台（launcher）· 开发者文档

项目总览、安装包下载、功能说明与常见问题请见仓库根目录的 [README.md](../README.md)。  
本文档面向源码开发、打包与测试：说明模块职责、启动参数契约、关键状态字段与本地验证方式。

当前版本：`v4.8.0`（架构评审与重构 P0–P8 已完成，已更新 GitHub Release v4.8.0；开发版与最终打包版验证通过）。v4.8.0 在既有发布能力（深浅色双主题、视频增强与缓存治理、v4.7.0 Agent 工具编排与网页助手等）之上，按《v4.8.0 系统架构评审与设计》完成 P0–P8 分层重构：设置/进程/媒体/网络/渲染切片/编排账本治理/一键备份，以及 P8 模型能力门控多步 Agent 循环与引擎后端描述符预留。P8 要点：① 主进程 `engine-backends.js` 描述符预留（当前 Windows x64 Vulkan，后续再适配其他后端）；② `shared/model-capabilities.js` 静态模板解析 + 最小动态探测，`model-capability-service.js` 提供 `models:capabilities` IPC 与持久化缓存；③ 底栏按当前模型能力门控——`supported` 显示「多步 Agent」开关并可直接执行，`unsupported` 不显示不操作，`unknown` 仅显示「检测 Agent 能力」重新检测；④ 多步循环（最多 8 步 / 12 次工具调用 / 180 秒）复用编排账本与写工具审批卡，支持重复调用熔断、停止任务、切换模型中止。Electron 45.6.1 + electron-builder 26.18.0，无前端框架，原生 HTML / CSS / JS，零运行时依赖。修订安装包：`dist/LlamaLauncher-Setup-4.8.0.exe`（148,467,306 字节 / 141.6 MB，SHA256 `47B6B5DF2A398B4D31A1429DABAFF1069BC106AEC7F50BFE3BE7E464DA317004`）；详细验收见 `docs/v4.8.0-验收记录.md` 与 `docs/v4.8.0-架构基线记录.md`。

---

## 一、目录结构

```text
launcher/
├─ package.json              版本、依赖、electron-builder 配置（NSIS oneClick）
├─ build/                    icon.ico / icon-source.png
├─ docs/                     方案文档、QA 测试报告、历史文档与 screenshots/
├─ src/
│  ├─ main.js                主进程入口：窗口、日志、服务单例、IPC 上下文与注册接线、冒烟（v4.8.0 P1 起设置存储与 IPC 适配层、P2 起 llama 进程监控与聊天媒体存储已拆出）
│  ├─ preload.js             contextBridge 暴露 window.launcher（含 engine 命名空间；无 Node 集成）
│  ├─ main/
│  │  ├─ settings-store.js   v4.8.0 P1a 设置 schema / 白名单原子校验 / 读盘容错归一化 / 变更提示 / 读写（纯 Node，可单测）
│  │  ├─ llama-supervisor.js v4.8.0 P2a llama 进程监控：exe 定位/版本探测、serve 参数拼装、启停重启状态机、/health 轮询、进程树清理、mlock 回退识别（纯 Node，可注入假子进程单测）
│  │  ├─ chat-media-store.js v4.8.0 P2b 聊天媒体存储：图片/视频魔数识别、chat-images/chat-videos 落盘读回、媒体统计与清理（委托 media-gc；纯 Node，可注入 fs 单测）
│  │  ├─ net/                v4.8.0 P3 共享网络层（纯 Node）：proxy-resolver（代理选择/解析/掩码/错误分类）、http-client（直连/正向代理/CONNECT 隧道/重定向/gzip/超时/限额）、downloader（.part 续传/停滞/低速/退避重试/SHA256/取消）、github-client（GitHub API 查询/状态码映射/系统代理失败回退直连）
│  │  ├─ ipc/                v4.8.0 P1b/P7 IPC 适配层：theme / app / skills / media / llama / settings / hf / orchestrator / engine / window / backup，各导出一个 register(ctx)
│  │  ├─ backup-service.js   v4.8.0 P7 一键备份/恢复（纯 Node 零依赖）：最小 ZIP 读写、manifest/校验和、敏感字段剔除、整包校验与事务式写回
│  │  ├─ engine-backends.js v4.8.0 P8 引擎后端描述符（当前 win-vulkan-x64）：资产命名、必需文件、打包文件过滤、内置 exe 候选路径（纯 Node 零依赖）
│  │  ├─ model-capability-service.js v4.8.0 P8 模型工具调用能力服务：静态模板判定 + 最小动态探测 + `userData/model-capabilities.json` 缓存（纯 Node，依赖注入可单测）
│  │  ├─ engine-updater.js   v3.7–v3.9 / v4.8.0 P3 引擎更新（下载/续传/SHA256 与 GitHub 查询委托 net 层）：版本解析/检查更新/多自定义源（最多 3 个）/测速优选/暂存解压/备份替换/自动回滚/手动导入/回滚与备份上限
│  │  ├─ hf-service.js       Hugging Face 搜索 / 镜像 / 预检 / 断点续传下载（v4.8.0 P3 传输与续传委托 net 层）
│  │  ├─ media-gc.js         v4.4 聊天媒体引用分析与孤儿清理计划
│  │  ├─ media-tools.js      v4.5 ffmpeg 探测 / 视频探测 / 抽帧 / 音轨提取（16k 单声道 WAV）
│  │  ├─ whisper-runner.js   v4.6 whisper.cpp 模型清单 / JSON 解析 / 切片合并 / whisper-cli 调用
│  │  ├─ browser-service.js  v4.7.0 浏览器自动化托管：Chrome/Edge 无头启动、串行队列、空闲回收、代理、提交/对账状态机、搜索/正文读取/页内检索
│  │  ├─ browser-tools.js    v4.7.0 浏览器工具契约：web-search / browser-read / browser-find / browser-open / browser-observe（读，正文不落账本）与 browser-submit（写，需审批）
│  │  └─ skill-store.js      聊天技能存储：读取 catalog、从 URL/文本导入 SKILL.md、去重与移除（不执行脚本）
│  ├─ shared/
│  │  ├─ model-doctor.js     GGUF 头解析、架构白名单、分片合并、PLE/mmproj 诊断
│  │  ├─ browser-automation.js v4.7.0 浏览器 CDP 能力层（安全快照、正文抽取、搜索结果解析、唯一性定位、点击/填写、页面状态与聚焦）
│  │  ├─ web-assistant.js   v4.7.0 网页助手纯函数（意图规划、查询清洗、来源裁剪、离线摘录/引用答案、总结与追问 Prompt）
│  │  ├─ model-capabilities.js v4.8.0 P8 模型能力纯函数（UMD）：模板工具语法分析、探测请求构造、响应/正文工具调用分类、门控视图与缓存 key
│  │  ├─ agent-loop-core.js v4.8.0 P8 多步 Agent 纯函数（UMD）：预算上限、工具定义、流式 tool_calls 累积、重复调用按 name|canonicalArgs 熔断、结果截断
│  │  └─ skill-pack.js       SKILL.md frontmatter 解析、字段归一化、GitHub raw URL 解析与限制
│  ├─ skills/
│  │  └─ catalog.js          30 个内置精选技能（中文蒸馏聊天指令、来源/许可/建议/图标）与 6 个技能分类
│  ├─ renderer/
│  │  ├─ index.html          白瓷书桌外壳：标题栏、四入口顶栏（对话 / 智能体 / 模型 / 设置）、三工作区、设置 7 节、全局搜索、抽屉与弹窗
│  │  ├─ porcelain.css       v4.0.0 白瓷书桌主样式（白瓷底 + 纸面卡片 + 青瓷深绿主按钮 + 中性墨色文字）
│  │  ├─ tokens.css          设计 token（颜色 / 字体 / 圆角 / 阴影 / 间距）
│  │  ├─ icons.svg           内置 SVG 图标精灵
│  │  ├─ style.css           历史主题兼容层与弹窗 / 抽屉 / 设置组件样式（白瓷变量覆盖）
│  │  ├─ app.js              渲染层 bootstrap（12 行）：LT.start(LT.runtime('app')) + DOMContentLoaded 触发 chat.init；v4.8.0 P5 起不再承载业务逻辑
│  │  ├─ kernel.js           v4.8.0 P4a/P5a 渲染层内核 window.LT：registerFeature / registerRuntime / runtime / start / store / bus / command / call / 错误收集（无打包器，原生脚本）
│  │  ├─ features/           v4.8.0 P4–P5 渲染层切片（window.LT.registerFeature 注册，经 ctx 与 app 协作）
│  │  │  ├─ chat.js          v4.8.0 P5a 会话/流式/消息渲染/模型书架核心运行时（原 app.js 主体迁入，保留共享 ctx 与薄 wrapper）
│  │  │  ├─ engine.js        引擎更新中心切片（版本/下载/回滚/手动导入/更新提示，自订阅进度）
│  │  │  ├─ settings.js      设置/主题/日志/运行参数抽屉切片（分区状态镜像 LT.store('settings.section')）
│  │  │  ├─ agents.js        技能库弹窗 + 智能体新建/编辑/复制弹窗 + 提示词离线/在线优化与恢复出厂
│  │  │  ├─ models.js        HF 仓库详情弹窗（挑选/尺寸/最大化）+ 下载任务悬浮面板
│  │  │  ├─ orchestrator.js  v4.8.0 P5b 工具编排切片：executeToolTurn / 审批卡 / 恢复入口 / 工具响应卡 / 浏览器与网页助手对话链路
│  │  │  ├─ input.js         v4.8.0 P5c 输入体验切片：附件拖拽/粘贴/右键菜单/侧栏右栏拖拽/输入框体验
│  │  │  ├─ media.js         v4.8.0 P5d 媒体切片：图片视频附件/抽帧/whisper 转写状态与 UI/媒体设置/缓存治理
│  │  │  ├─ shell.js         v4.8.0 P5e 壳层切片：视图切换/对话·模型·智能体便签/全局搜索/焦点陷阱/窗口控制
│  │  │  ├─ backup.js        v4.8.0 P7 一键备份/恢复切片：设置 → 通用入口、导出/预览/二次确认恢复、localStorage 会话与智能体回写重载
│  │  │  └─ agent-loop.js    v4.8.0 P8 多步 Agent 切片：能力门控底栏入口、多步循环、只读工具/审批卡编排复用、停止与切换模型中止、轨迹装饰
│  │  ├─ chat-core.js        纯函数：SSE 解析、安全 Markdown 渲染
│  │  ├─ agent-core.js       纯函数：13 个内置智能体（4 分类，含网页助手 browser-pilot）、覆盖合并、附件上下文、导出
│  │  ├─ browser-command.js  v4.7.0 P1-B 网页助手指令解析（打开网址 / 重新观察 / 提交表单模板）与安全提示文案
│  │  └─ prompt-studio.js    已停用保留兼容：旧提示词工坊纯函数，界面不加载入口
│  └─ assets/                应用图标各尺寸 PNG / ICO
├─ scripts/
│  ├─ build.js               一键打包：同步 vendor → electron-builder --dir → NSIS → SHA256
│  ├─ run-unit-tests.js      v4.8.0 P5f–P8 `npm run test:unit` 聚合入口：串行跑 2 条棘轮 + 37 个纯 Node 单测（共 39 项）
│  ├─ check-ratchet-main.js  v4.8.0 P5f 防回流棘轮①：main.js 零 ipcMain 注册、IPC 注册仅限 src/main/ipc/、main.js 行数只减不增
│  ├─ check-ratchet-renderer.js v4.8.0 P5f 防回流棘轮②：app.js ≤600 行且只减不增、features 行数快照、registerFeature 契约、index.html 加载顺序
│  ├─ make-icon.ps1          PNG → 多尺寸 ICO
│  ├─ bench-perf-v313.js     A/B 推理性能基准（旧参数 vs 提速参数）
│  ├─ test-*.js              单元测试与 Electron CDP 端到端测试（见第五节）
└─ vendor/                   打包前同步的 llama.cpp 二进制（不入 git）
```

根目录（与 `launcher/` 同级）放置上游 llama.cpp b13800 的 `llama.exe`、`*.dll` 与 `LICENSE-LLVM-OpenMP`，这些二进制不入 git。

---

## 二、运行架构

```text
渲染层 renderer/*  ──(preload contextBridge)──▶  主进程 main.js
                                                   │
                                                   ├─ spawn: llama.exe serve --host 127.0.0.1 --port <port> --models-dir <dir> ...
                                                   │    （router 模式：/v1/models、/models/load、/models/unload、/v1/chat/completions）
                                                   ├─ 本地设置 settings.json / 日志 logs/llama-server.log
                                                   ├─ model-doctor.js（只读 GGUF 头 + 白名单 + 日志归因）
                                                   └─ hf-service.js（HF 搜索、镜像/代理、下载预检、断点续传）
```

- 客户端所有请求只走 router 端口（`127.0.0.1:<port>`），不直连模型子实例（llama 子实例拒绝带浏览器 `Origin` 的请求）。
- 渲染层受 CSP 限制，仅可连接本机 `127.0.0.1` / `localhost`；`contextIsolation: true`、`sandbox: true`。
- 子进程停止与窗口关闭使用整棵进程树清理，避免 `llama.exe` 残留。
- **v4.8.0 P6 编排账本治理**（架构设计 §3.5 / ADR-005）：`userData/orchestrator-ledger.json` 为 `schemaVersion:2`（数据 `version:1`）。v1 旧账本只读兼容：加载时内存升级并自动备份 `orchestrator-ledger.v1.bak`（既有备份不覆盖），下次写入落 v2；未知版本、字段白名单外字段或损坏 JSON 一律 `LEDGER_CORRUPT` fail-closed 且不改原文件。终态 `verified / failed / rejected` 且 `updatedAt` 超过 7 天（严格 `>`）的操作，按 `updatedAt` 的 UTC 月份追加写入 `userData/ledger-archive/YYYY-MM.jsonl` 后移出主账本；`handoff`（待人工）与 `ambiguous / awaiting-approval / planned / dispatched / observed` 永不自动清理。归档写失败或主账本写回失败 fail-safe（返回 `ARCHIVE_FAILED` / `LEDGER_PERSIST_FAILED`，保留原账本，下次再试）。触发时机：启动 `recover()` 之后 + `operations` 数超过阈值（默认 500）；写工具参数仍明文保存在本机账本，恢复面板与设置「关于」已披露保留期与明文事实。
- **v4.8.0 P7 一键备份 / 恢复**（架构设计 §3.8.3）：入口在 设置 → 通用 →「一键备份与恢复」。备份是单个 `.zip`（`manifest.json` + 内容，manifest `{schemaVersion:1, appVersion, createdAt, includeSecrets, files:{name:sha256}}`），包含 `settings.json`、`skills.json`、`orchestrator-ledger.json`、`ledger-archive/YYYY-MM.jsonl`，以及渲染层收集后经 IPC 交给主进程的 `conversations.json / agents.json / agentOverrides.json`；不含模型文件、聊天媒体、引擎备份、日志与缓存。**默认剔除 `hfToken`、`hfProxy`、`netProxy`**，仅显式勾选「同时包含 HF Token 与代理设置」才明文写入并在 manifest 标注 `includeSecrets:true`。恢复流程：选择备份 → `backup:importPreview` 校验 manifest/schemaVersion/白名单/SHA256 并展示将覆盖的条目与条数 → 用户点「确认恢复」→ `backup:import`（必须 `confirm:true`）重新整包校验 → 事务式写回设置（过 `validateSettingsPatch`）/技能/账本/归档（失败回滚，不改现有文件）；未知 schemaVersion、校验和不符、非法/越界条目均整包拒绝。恢复无密钥备份时保留本机当前 Token 与代理；备份不含账本时保留本机现有账本与归档；恢复后主进程同步内存设置、按需应用主题/重启服务，并热重载编排账本；会话/智能体数据返回渲染层写回 localStorage 并刷新视图。日常存储位置不变（会话/智能体仍在 localStorage）。
- **v4.8.0 P8 模型能力门控多步 Agent 循环**（架构设计 §3.7 / P8）：① 引擎后端描述符 `main/engine-backends.js`（当前 `win-vulkan-x64`：资产 `llama-{tag}-bin-win-vulkan-x64.zip`、必需文件 `llama.exe/llama-server.exe`、打包文件过滤、系统 DLL、内置 exe 候选路径）接入引擎更新器、进程守护与打包脚本，行为保持等价；② `shared/model-capabilities.js` 静态解析 GGUF `tokenizer.chat_template` 是否声明工具语法（明确无语法 → `unsupported`；模板缺失/截断 → `unknown`），候选模型向本地服务发 1 次带 `tools` 的非流式极短探测并按结构化 `tool_calls` 或模板正文语法判定；`main/model-capability-service.js` 缓存至 `userData/model-capabilities.json`（key = 路径 + size + mtime + 引擎版本/后端；仅在 completed 探测后写入，服务未启动/超时/网络错误不缓存；`refresh:true` 强制重探）；③ IPC `models:capabilities` 与 `orchestrator:listToolDefinitions`（主进程 handle 总数 87）；④ 渲染层 `features/agent-loop.js` 在对话底栏门控入口：`supported` 显示「多步 Agent」开关（状态持久化到 localStorage，开启后模型 supported 才走多步循环），`unsupported` 隐藏入口，`unknown` 仅显示「检测 Agent 能力」；多步循环预算默认 8 步 / 12 次工具调用 / 180 秒，只读工具自动走编排账本，写工具必须出审批卡并等待批准，重复调用按 `工具名 + 规范化参数` 熔断、停止按钮中止请求且保留审批卡、切换模型立即停止循环并刷新门控；每条助手消息记录 `loopRan / loopTrace / loopReason`，界面以 `.loop-trace` 展示工具轨迹。普通对话（开关关闭、模型不支持或非对话型智能体）保持原 `runCompletion` 路径完全不变。

---

## 三、启动参数与设置契约（`src/main.js`）

### 1. 默认设置（`DEFAULT_SETTINGS`）

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `port` | `9931` | llama router 监听端口（1024–65535） |
| `modelsDir` | `''` | GGUF 模型目录（只读扫描） |
| `llamaExe` | `''` | 自定义 `llama.exe` 路径；空 = 使用内置 `resources/llama/llama.exe` |
| `ctxSize` | `16384` | 上下文长度；`0` = 跟随模型原生（读取 GGUF 原生长度并传正整数 `-c`，失败回退 16384） |
| `gpuLayers` | `'auto'` | `auto` / `all` / `0–9999`；`auto` 不传 `-ngl`，交给引擎自动分配 |
| `parallelSlots` | `1` | 并发槽位（`-1` 自动，或 `1–64`）；默认 1 独占 KV 缓存，避免默认 4 槽均分 4096 |
| `flashAttn` | `'on'` | Flash Attention：`on` / `auto` / `off` |
| `kvCacheType` | `'f16'` | KV 缓存精度：`f16` / `q8_0` / `q4_0` |
| `threads` | `-1` | 生成线程（-1 自动，或 1–128） |
| `threadsBatch` | `0` | 批处理线程（0 默认，或 1–256） |
| `batchSize` | `2048` | 逻辑批大小（32–32768） |
| `ubatchSize` | `512` | 物理批大小（16–16384） |
| `reasoningPreserve` | `false` | 是否把历史思考保留进后续上下文（默认关闭，减少 token 膨胀） |
| `temperature` | `0.7` | 每次请求透传的采样温度（0–2） |
| `topP` | `0.95` | nucleus 采样（0.01–1） |
| `topK` | `20` | top-k 采样（0–200，0 = 不限） |
| `repeatPenalty` | `1.05` | 重复惩罚（0.5–2） |
| `maxTokens` | `2048` | 单次最大回复 tokens（0 = 不限 → 请求传 `-1`） |
| `thinkingLevel` | `'auto'` | 思考强度：`auto`（跟随模板）/ `off` / `low` / `medium` / `high`；读 GGUF `tokenizer.chat_template` 生成能力画像并映射到顶层 `reasoning_effort` 或 `chat_template_kwargs.enable_thinking:false`，不发送 `reasoning_budget`。旧 `thinkingMode` / `reasoningBudget` 仅兼容加载（分别映射/忽略），不再写盘或发送 |
| `systemPrompt` | `''` | 全局系统提示词（与智能体系统提示词合并） |
| `autoStart` | `true` | 启动客户端时自动拉起 llama 服务 |
| `hfRoute` / `hfCustomMirror` / `hfProxy` / `hfToken` | `auto` / `''` | Hugging Face 下载线路、自定义镜像、HTTP 代理、访问 Token |

### 2. 服务端参数与采样参数分离

- `SERVER_SETTING_KEYS = ['ctxSize', 'parallelSlots', 'gpuLayers', 'flashAttn', 'kvCacheType', 'threads', 'threadsBatch', 'batchSize', 'ubatchSize', 'reasoningPreserve']`
- 只有以上键变化且子进程正在运行时才重启 llama 服务；采样与思考类参数（`temperature` / `topP` / `topK` / `repeatPenalty` / `maxTokens` / `thinkingLevel`）随每次 `/v1/chat/completions` 请求透传，保存后立即生效，**不重启模型**。
- 保存设置前经 `validateSettingsPatch` 原子校验：任一键非法整包拒绝，不写 `settings.json`、不改运行中进程。

### 3. llama 启动参数拼装要点

```text
llama.exe serve --host 127.0.0.1 --port <port> [--models-dir <dir>]
  -c <正整数上下文> -np <槽位> [-ngl <层数>] -fa <on|auto|off>
  [-ctk <kv> -ctv <kv>] [-t <threads>] [-tb <threadsBatch>] [-b <batch>] [-ub <ubatch>]
  --no-reasoning-preserve | --reasoning-preserve
```

- 始终显式传正整数 `-c` 与 `-np`（`ctxSize=0` 时先解析 GGUF 原生上下文）。
- `gpuLayers='auto'` 不传 `-ngl`；否则传 `-ngl <值>`。
- `buildInfo()` 向渲染层返回 `systemMemory: { totalBytes, freeBytes }`，用于等待区内存换页提示。

### 4. 请求与流式

- `/v1/chat/completions` 请求体透传：`temperature / top_p / top_k / repeat_penalty / max_tokens / cache_prompt`，并按档位发送思考字段（`reasoning_effort` 或 `chat_template_kwargs.enable_thinking`，二者不混发、不发 `reasoning_budget`），另带 `timings_per_token: true` 与 `stream_options: {include_usage: true}`。
- 三类新字段（思考字段 / `timings_per_token` / `stream_options`）互不干扰：旧对话模板返回 HTTP 400 时各自去掉对应字段重试恰好一次并写降级标记（`thinkingDegraded` / `timingsDegraded` / `usageDegraded`）。
- 渲染层 80ms 节流刷新流式预览，最终完整渲染 Markdown；等待提示位于独立兄弟容器 `.msg-stream-wait`，`.msg-content` 只放真实正文。
- `finish_reason = length` 时显示截断提示条，支持在同一 assistant 气泡追加续写。

---

## 四、渲染层要点

- **v4.8.0 P5 渲染层切片完成**（架构设计 §3.4 / ADR-002）：保持无打包器、原生脚本、零运行时依赖。`index.html` 在 `app.js` 之前依次加载 `kernel.js`、`features/engine.js`、`features/settings.js`、`features/agents.js`、`features/models.js`、`features/chat.js`、`features/orchestrator.js`、`features/input.js`、`features/media.js`、`features/shell.js`；`app.js` 仅剩 12 行 bootstrap。
  - `window.LT` 提供 `registerFeature` / `registerRuntime` / `runtime` / `start` / `store` / `bus` / `command` / `call` / `hasCommand` / `util.formatSpeed` / `errors`；命令自动命名空间为 `<feature>.<fn>`。
  - 各切片通过 `LT.registerFeature(name, fn)` 注册，接收共享 ctx（`els` / `api` / `core` 等常量与桥接函数、`ctx.state` 为 chat.js 的 live accessor 状态对象）；chat.js 保留同名薄 wrapper 经 `LT.call('<slice>.<fn>')` 转发。
  - 状态归属：需跨切片读写的顶层 `let` 统一经 `ctx.state`（`S.<name>`）读写；切片内部私有 `let` 仅在本文件使用，若 chat.js 仍需读取（如 `media.isTranscribing`）以切片 API 暴露，不允许跨文件直读内部变量。
  - 边界：切片内不直接访问 app 私有变量，只走 `ctx.*`；会话/智能体数据仍保存在 `localStorage`（ADR-003）；P5 全部为行为等价搬移，不改交互与数据格式。
  - 防回流：`npm run test:unit` 串行执行 `check-ratchet-main.js`、`check-ratchet-renderer.js` 与 37 个纯 Node 单测（共 39 项）；确需增行须显式上调棘轮快照并在提交中说明。
- **v4.8.0 P8 多步 Agent 与模型能力门控**：`index.html` 加载 `shared/model-capabilities.js`、`shared/agent-loop-core.js` 与 `features/agent-loop.js`（位于 `backup.js` 后、`app.js` 前）；底栏 `#btnAgentLoop`（supported 时显示开关）/ `#btnAgentLoopProbe`（unknown 时显示检测按钮）由 `agent-loop.js` 控制显隐。chat.js 在 `setSelectedModel` 通知 `agent-loop.onModelChanged`，`sendMessage` 末尾在开关开启且模型 supported 时改走 `agent-loop.run`，否则仍走 `runCompletion`。轨迹通过 MutationObserver 在重绘后补回 `.loop-trace`，复用 chat 的停止按钮、渲染、会话保存与 composer 状态。
- **运行参数抽屉**：`#runParamsDrawer` 由顶栏「运行参数」与模型卡「调参」共用；预设「极速秒回 / 深度思考」只填表单，取消不写盘；滑块 step 精度吸附（温度 0.01 等）。
- **智能体覆盖**：内置智能体调优保存在 `localStorage` 的 `agentOverrides.v1`，只允许覆盖名称 / 简介 / 提示词 / 采样参数，`id / tools / category / builtin` 结构字段锁定；恢复默认需二次确认且不影响自定义智能体。
- **v4.7.0 网页助手与浏览器自动化**：内置智能体「网页助手」（`browser-pilot`，ops，工具 `browser`）用本机无头 Chrome/Edge 执行：
  - **自然语言用法**：直接提问（搜索 / 最新…）→ `web-search` 真实加载搜索结果页（bing → cn-bing → duckduckgo → baidu 回退）取前 3 条 → 逐条 `browser-read` 读正文（单页失败记录并继续）→ 本机模型在线时非流式总结（`max_tokens=900`、90s 超时、安全提示声明网页是不可信数据）并附 `[1]` 来源；无模型/失败时明确标注未调用模型，展示搜索摘要 + 原文摘录；「总结 https://…」或「打开 https://…」→ `browser-read`（打开同时保留页面快照卡）；「总结当前页面」→ 读当前页；「页面里有没有提到 X」→ `browser-find` 返回命中片段或明确未命中；随后续问（如「它具体说了什么？」）基于上一轮已读来源回答；无法识别意图时展示自然语言帮助与提交表单模板。
  - **卡片**：网页卡（`.wr-card`）顶部直接显示答案区 `.wr-answer` 与状态行（如「已用本地模型 … 总结」/离线降级原因），其下是来源列表与安全说明；`打开 URL` 仍出 `.bw-card` 页面快照并追加 `.wr-card` 正文总结。
  - **提交表单**：发送以「提交表单」开头的块（页面 / 字段 / 下拉 / 按钮 / 成功标记 / 等待毫秒 / 对账页 / 对账标记）→ `browser-submit` 必须先在危险徽标审批卡点「批准并提交」才执行一次，点击后不自动重试，结果未知转「待核对」只读对账 / 交人工，未看到成功标记转「已转人工」；裸「提交表单」只显示模板，不写账本、不启动浏览器、不触发联网搜索。
  - **模型猎手追问**：推荐/仓库详情后说「下载第一个 / 就下推荐的」解析上一轮目标仓库并进入 `hf-download` 审批卡，批准前零下载。
  - **隐私与安全**：页面正文只在本机内存/会话摘录中处理，**不写入编排账本**（5 个浏览器只读工具均 `persistResult:false` + `ledgerSummary`，完整结果仅进程内临时保存、重启后回退摘要）；不上传云端；快照与正文抽取不读取密码框、隐藏域、Cookie 或本地存储，不读取预填值；仅支持 http/https（含 localhost），带账号密码或非法代理拒绝启动（`BROWSER_PROXY_UNSUPPORTED`），缺失浏览器 fail-closed（`BROWSER_UNAVAILABLE`）。
- **AI 优化提示词**：离线五段式（角色与定位 / 核心任务 / 工作流程 / 约束与边界 / 输出格式）与在线润色共用预览态；「采用此版本」只回填不自动保存；每次异步请求递增 `seq`，并结合弹窗生命周期丢弃迟到响应。
- **v4.1.0 输入体验与技能**：`app.js` 新增 `bindInputExperience()`（capture 阶段处理聊天页文件拖拽、`paste` 图片、`#inputCtxMenu` 右键中文菜单 `剪切 / 复制 / 粘贴 / 粘贴图片 / 全选`；`#chatDropOverlay` 为投放遮罩）；`preload.js` 引入 `webUtils` 并暴露 `readFiles` / `clipboardInfo` / `readClipboardText` / `readClipboardImage` / `importImageData` / `getPathForFile`；`main.js` 新增 IPC `app:readFiles`、`app:clipboardInfo`、`app:readClipboardText`、`app:readClipboardImage`、`app:importImageData`，`app:copyText` 改为 async，粘贴图片落入 `userData/chat-images`（附件名 `粘贴图片-<时间戳>.png`）。注意 Electron 45 的 `clipboard` 是异步 Web 风格 API（`read()` → `ClipboardItem.getType()` → `Blob.arrayBuffer()`），没有旧 `readImage/writeImage`。技能导入正文上限 `MAX_PROMPT_CHARS=8000`（`shared/skill-pack.js` 与 `renderer/agent-core.js` 同步），真实技能库已安装 `image-prompt` 与 `seedance-prompt-zh`（共 32 个 = 内置 30 + 导入 2），安装脚本 `scripts/install-v41-skills.js`。
- **v4.0.0 白瓷书桌**：`porcelain.css` + `tokens.css` 落地全站浅色视觉；顶栏四入口（对话 / 智能体 / 模型 / 设置），独立「引擎」页并入「设置 → 引擎更新」，去掉右上角风格切换器、生图 / 剧本 / 分镜 / 提示词工坊与项目记忆；`Ctrl K` 全局搜索覆盖会话 / 智能体 / 模型；设置 7 节（服务与目录 / 推理参数 / 通用 / 下载与网络 / 运行日志 / 引擎更新 / 关于）；1440×900 / 1280×800 / 1180×720 三档响应式。
- **历史遗留**：`prompt-studio.js` 仅保留纯函数与历史单测，界面不再提供入口。
- **v3.5 思考自动保护**：`chat-core.js` 新增 `detectDegenerateReasoning`（连续同字符 ≥60 / 最近 160+ 字符 ≤3 种 / 2–8 字符循环 ≥24 次；去空白后 ≥100 字符才判定）、`shouldAutoRecoverTurn`、`recoveryNoteText`；`app.js` 的 `runCompletion` 最多尝试 2 次，第 2 次移除原思考字段并优先发 `enable_thinking:false`（不支持再 `low`/auto），重置正文/思考/usage/finishReason/统计/计时器，展示「思考 已自动关闭」与 `.msg-recovery-note`；`stopGeneration` 先置 `msg.stopped=true` 再 `reader.cancel()` + `controller.abort()`，避免取消与 `AbortError` 竞态。
- **v3.5 聊天技能库**：`catalog.js` + `skill-pack.js` + `skill-store.js` + IPC `skills:list/importUrl/importText/remove`；`#skillModal` 提供分类筛选、查看指令/来源、URL 或粘贴导入、二次确认移除；聊天菜单按 `AgentCore.SKILL_CATEGORIES` 分组（通用助手置顶 + 6 个类目，共 43 项）。所有技能只作为提示词注入，不执行外部脚本；导入写入 `userData/skills.json`。
- **v3.6 学习与创作技能**：新增 `study` 分类与 8 个权威开源技能（学习教练、批判性思维与证据评估、文献综述与论文精读、文章成稿打磨、中文写作润色、商业文案写作、剧本结构诊断、剧本对白打磨），内置技能 30 个、skill 徽标 30。
- **v3.6 加载/预热与性能提示**：首次发送前若模型未就绪先显式加载，再以同 system prompt 的 283 字长 prefill（`max_tokens=1`、`cache_prompt=true`、header `X-Launcher-Warmup: 1`）预热一次；气泡实时显示「正在加载模型…」/「正在预热模型…」与说明，可点停止中断；加载/预热耗时单列，不计入首字与 tok/s；`probeHardware` 返回 `physicalCores`，线程数超过物理核心时警示并阻止保存；运行参数抽屉展示本机模型/显存/内存/核心参考。
- **v3.2 对话底栏与元信息**：思考强度四档 + 跟随常驻底栏/抽屉/智能体弹窗；思考/正文分段实时 tok/s（服务端 `timings_per_token` 优先，2s 无值切 `≈` 滑窗，结束校准）；上下文用量条（`conv.ctxBaseline`、80% 黄 / 95% 或预留超限红、四段 tooltip）；宽屏单行、`<1100px` 两行，警告条独立换行不隐藏；`#genParams` 为 sr-only 保留更新与读屏。
- **HF 预览弹窗**：`#repoModal` 默认放大、手柄拖拽、双击/按钮最大化还原、按视口夹紧持久化（`llamaLauncher.modalSize.repoModal`）与键盘调整；`#diagModal` 保持原尺寸边界。

---

## 五、开发、打包与测试

### 开发运行

```powershell
cd launcher
npm install                 # 安装 Electron 45.6.1 与 electron-builder 26.18.0
npm start                   # 开发模式启动
npm run smoke               # 无界面冒烟（--smoke-test）
```

### 打包

```powershell
# 前提：仓库根目录已放入 llama.cpp b13800 的 llama.exe + 全部 *.dll + LICENSE-LLVM-OpenMP
$env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'
node scripts\build.js
```

输出：`dist\win-unpacked\`、`dist\LlamaLauncher-Setup-<version>.exe`、`dist\SHA256SUMS.txt`。  
NSIS 为 `oneClick: true`、`perMachine: false`：双击或 `/S` 默认装到 `%LOCALAPPDATA%\Programs\llama-launcher`，不卸载旧版即可覆盖，`deleteAppDataOnUninstall: false` 保留用户数据；oneClick 模式不支持 `/D` 自定义目录。

### 测试脚本

| 脚本 | 类型 | 说明 |
| --- | --- | --- |
| `npm run test:unit` | 聚合入口 | v4.8.0 P5f–P8：`node scripts/run-unit-tests.js` 串行执行 2 条防回流棘轮 + 37 个纯 Node 单测（共 39 项，不含 Electron E2E / 真实模型 / 真实网络），任一失败即非零退出并输出日志；P8 实测 39/39 通过（约 220s） |
| `check-ratchet-main.js` | 棘轮 | v4.8.0 P5f：`src/main.js` `ipcMain.handle/on` = 0、IPC 注册仅允许在 `src/main/ipc/`、`main.js` 行数 ≤1950（只减不增） |
| `check-ratchet-renderer.js` | 棘轮 | v4.8.0 P5f：`app.js` ≤600 行且 ≤12 行快照、`features/*.js` 行数快照、每个切片必须 `LT.registerFeature`、`index.html` 按 kernel → features → app 加载 |
| `test-unit-formal-v313.js` | 单测 | v3.1.3 正式契约 7 组（启动参数、原子校验、采样合并、工坊、覆盖层、五段模板等） |
| `test-prompt-studio.js` | 单测（历史遗留） | `prompt-studio.js` 纯函数（界面入口已移除） |
| `test-chat-core.js` | 单测 | SSE 解析、Markdown 渲染、分段速度、usage/上下文估算与预警（33 项） |
| `test-thinking-v32.js` | 单测 | v3.2 思考模板画像、档位优先级、请求字段与旧配置迁移（16 项） |
| `test-agent-core.js` | 单测 | 智能体核心、分类、覆盖锁定、附件、导出 |
| `test-agent-orchestrator.js` | 单测 + 真实浏览器 | v4.7.0 预研：Agent 工具编排（审批白名单/状态机/崩溃恢复/对账/幂等）与浏览器自动化（真实 Chrome CDP、旧句柄失效、语义重定位、tab 策略）+ 端到端，36 项；需本机 Chrome/Edge，或设 `CHROME_PATH` |
| `test-orchestrator-wiring.js` | 单测 | v4.7.0 P0-① 只读工具接账本：主进程编排服务契约（三工具注册/跨字段参数校验/verified 落账/失败终态/账本重开/启动 recover 不重发/损坏账本 fail-closed），32 项 |
| `test-orchestrator-ledger.js` | 单测 | v4.8.0 P6 编排账本治理（19 项：schemaVersion 2 写入、v1 只读兼容/内存升级/自动备份 `.v1.bak`/已有备份不覆盖/备份失败 fail-closed、v2 顶层与操作字段白名单、损坏 JSON、7 天边界严格 `>`、仅 verified/failed/rejected 归档且 handoff 与全部非终态永不清理、按 UTC 月份分片 `YYYY-MM.jsonl` 只追加、无操作零写入、归档写失败与主账本写回失败 fail-safe、启动 `recover()` 自动归档、阈值触发失败不影响主流程、service 层 `lastRecover.retention` 集成） |
| `test-backup-service.js` | 单测 | v4.8.0 P7 一键备份/恢复（22 项：导出 manifest/校验和/默认剔除 `hfToken` 与代理凭据/显式 `includeSecrets` 才写入/源数据损坏拒绝；预览只读、未知 schemaVersion / 校验和不符 / 缺 manifest / 密钥泄漏 / 路径穿越 / 非法设置/技能/账本/归档/会话/智能体结构整包拒绝；导出→清空→导入回环逐项比对、无密钥备份保留本机密钥、无账本备份不删本机账本、写入失败不改现有文件、`Orchestrator.reloadFromDisk` 热加载；ZIP 往返/CRC/重复名） |
| `test-engine-backends.js` | 单测 | v4.8.0 P8 引擎后端描述符（6 项：win-vulkan-x64 必需文件/资产命名、`engineCacheTag`、打包文件过滤、内置 exe 候选顺序、未知后端回退） |
| `test-model-capabilities.js` | 单测 | v4.8.0 P8 模型能力服务（18 项：模板工具语法/截断/缺失分析、静态判定、探测请求与响应分类、正文工具调用解析、能力门控视图、缓存 key；假 fetch/临时文件验证 supported/unsupported/unknown、缓存命中与 `refresh` 重探、服务未运行/超时不缓存、截断模板不探测、缓存文件落盘） |
| `test-agent-loop-core.js` | 单测 | v4.8.0 P8 多步 Agent 核心纯函数（12 项：预算步数/工具次数/墙钟检查、工具 schema 构建、流式 tool_calls 片段累积与重复 name 去重、规范化参数与重复调用熔断、工具结果 12k 截断、参数摘要） |
| `test-e2e-agent-loop.js` | Mock E2E | v4.8.0 P8 Electron 端到端（8 项：T1 能力门控 unsupported 隐藏 / supported 显示开关 / unknown 重新检测与缓存；T3 只读工具多步循环经编排账本并回传最终答复；T4 写工具审批拒绝零下载；T5 审批批准核验落盘且卡片前移；T6 重复调用熔断不重复执行；T7 等待审批时停止任务保留审批卡；T8 切换模型中止循环并刷新门控；T9 关闭开关回退普通对话无 tools/无轨迹；隔离 userData + 内置 Mock llama + Harness Mock HF，支持 `--out` / `--shots`，可用 `LLAMA_E2E_EXE` 指向打包版 exe 复跑，开发版与打包版均 8/8 通过） |
| `test-e2e-ui-theme-chat.js` | Mock E2E | v4.8.0 对话气泡双主题（7 项：B0 深色+Mock 服务、B1 图片附件+富 Markdown 流式回复、B2 深色用户气泡、B3 深色助手 Markdown/代码块、B4 深色 `#msgStream` 全量文本对比度扫描、B5 浅色截图+扫描、B6 无异常；消息操作按钮对比度修复后 B4/B5 各扫描 23 个文本节点 0 不达标、0 接近阈值，实测 7/7，支持 `--out` / `--shots`） |
| `test-e2e-backup.js` | Mock E2E | v4.8.0 P7 Electron 端到端（9 项：入口可见；设置/技能/真实编排只读操作账本/归档/localStorage 种子；UI 默认导出校验 manifest 与密钥剔除；清空现场并刷新页面；缺 confirm 与篡改包拒绝不改文件；UI 预览→取消不改→确认恢复设置/技能/账本/归档/会话/智能体并保留本机无密钥备份的当前密钥；含密钥备份导出并覆盖恢复；账本热重载；无异常；隔离 userData，支持 `--out` / `--shots`，可用 `LLAMA_BACKUP_EXPORT_PATH` / `LLAMA_BACKUP_IMPORT_PATH` 注入路径） |
| `test-e2e-orchestrator-readtools.js` | Mock E2E | v4.7.0 P0-① Electron 端到端（8 项：status 注册与隔离账本、直调 hf-search detail / model-doctor diagnose 落账、参数拒绝不落账、模型猎手详情卡与模型医生全库体检卡经编排层落账、重启无副作用、dispatched 强杀后恢复 ambiguous 不重发；隔离 userData + Mock HF，3 张截图；支持 `--out` / `--shots`） |
| `test-orchestrator-writes.js` | 单测 | v4.7.0 P0-② 写工具审批门禁：`hf-download` 参数校验（B1–B15）、planWrite 审批落账与 TTL 定时器真实过期、白名单决定/防重放/绑定失效、跨重启 pending 可批但只执行一次、逾期/僵尸/planned 转 handoff、reconcile 三态、状态投影脱敏、账本损坏 fail-closed、写工具定义独立构造，45 项 |
| `test-e2e-orchestrator-approval.js` | Mock E2E | v4.7.0 P0-② Electron 端到端（8 项：A1 下载意图出审批卡且零副作用、A2 点击批准→落盘/下载面板/账本 verified、A3 重放决定 already-settled、A4 拒绝→rejected 且文件请求 0、A5 短 TTL（`LLAMA_APPROVAL_TTL_MS`）自动超时、A6 强杀重启待确认仍可批准且只执行一次、A7 重启已过期转 handoff、A8 非法 decision 与账本损坏后编排层不可用且不直连；隔离 userData + Mock HF（新增 8KB 迷你 GGUF 与 `/resolve/main` Range 字节响应），6 张截图；支持 `--out` / `--shots`） |
| `test-orchestrator-recovery.js` | 单测 | v4.7.0 P1-A 恢复入口：账本权威找回（`listRecoveryItems` 三区投影 + 白名单预览脱敏 + 过期 pending 自愈 + `describe` 抛错降级）、手动对账三分支（unknown / committed→verified / not_committed 用尽→failed）、交人工幂等与只读、fail-closed（awaiting 对账/交人工被拒且账本不变、planned 被拒且零执行、对账转 planned 立即转手人工）、审批超时定时器瞬时异常退避重试收敛 handoff，14 项；支持 `--out` |
| `test-e2e-orchestrator-recovery.js` | Mock E2E | v4.7.0 P1-A Electron 端到端（6 项：P1 重启落新对话 DOM 0 卡由侧栏「待处理操作」入口从账本找回并批准→verified + 8192B + 会话卡回填；P2 账本待确认直调对账/交人工被拒→面板拒绝 rejected 且 0 请求；P3 ambiguous 重启不重发、面板与卡片「对账/交人工」→对账 unknown 仍 ambiguous；P4 交人工 handoff 只读原因、卡片同步、重启仍只读且幂等；P5 对账 not_committed 用尽→failed 并从入口/面板移除；P6 账本损坏→入口错误态+面板仅重试无执行入口且字节不变；隔离 userData + 临时 modelsDir + 随机 Mock HF，6 张截图；支持 `--out` / `--shots`） |
| `test-orchestrator-browser.js` | 单测 + 真实 Chrome | v4.7.0 P1-B 浏览器自动化工具接入（26 项：URL/参数/describe 契约、缺浏览器 fail-closed、代理参数与不启动拒绝、懒启动/空闲回收/dispose/自愈/串行队列、快照排除 password/hidden 与预填值、字段与按钮唯一性预检拒绝、正常提交 1 POST、慢页面轮询、无标记 matched:false、只读对账 probe、真实本地代理通道、读工具落账、审批门禁与跨实例恢复、对账命中 committed、无对账规格 unknown 保持 ambiguous→交人工、无标记 handoff(VERIFY_FAILED) 不重试、预检失败 sent:false、点击异常 sent:true→ambiguous 不重试）；需本机 Chrome/Edge，或设 `CHROME_PATH`；支持 `--out` |
| `test-e2e-orchestrator-browser.js` | 真实 E2E | v4.7.0 P1-B Electron 端到端（10 项：E2E-1 打开网页快照卡且不含密码/隐藏/预填值、E2E-2 重新观察、E2E-3 提交表单审批 awaiting→批准 verified 恰 1 POST 字段正确、E2E-4 拒绝 0 POST、E2E-5 无成功标记 handoff(VERIFY_FAILED) 不重试、E2E-6 awaiting 关窗重启落新对话从面板批准只执行一次、E2E-7 伪造 ambiguous 对账命中 committed→verified 0 新 POST、E2E-8 无对账规格 unknown→交人工只读、E2E-9 账本损坏 fail-closed 不访问页面、E2E-10 缺按钮指令与裸「提交表单」纯文本模板不写账本；隔离 userData + 随机 Mock HF + 本地 fixture + 真实 Chrome，11 张截图；支持 `--out` / `--shots` / `--only=`；可用 `LLAMA_E2E_EXE` 指向打包版 exe 复跑） |
| `test-web-assistant.js` | 单测 | v4.7.0 修订：网页助手纯函数（意图规划、查询清洗、来源裁剪、离线摘录/引用、总结与追问 Prompt、工具 schema 与账本不落正文），21 项；支持 `--out` |
| `test-e2e-web-assistant.js` | 真实 E2E | v4.7.0 修订：网页助手可用性 11 项（离线总结网址、页内检索命中/未命中、打开保留快照并追加正文卡、无正文页 `READ_EMPTY`、自然语言搜索取前 3 条 1 失败继续、离线追问、帮助文案、模型猎手「下载第一个」→审批拒绝 0 下载、模型在线总结、模型在线追问）；Electron + 真实 Chrome + 本地 fixture + Mock HF + Mock llama，隔离 userData；支持 `--out` / `--shots` / `LLAMA_E2E_EXE` 打包版复跑（打包版 11/11 通过） |
| `smoke-web-assistant-real.js` | 真实联网冒烟 | v4.7.0 修订：真实 Bing 搜索 `OpenAI`（3 条）+ 读取 `https://example.com` 正文 + 页内检索 `domain` 命中，输出结果 JSON；支持 `--out` |
| `test-unit-v37-engine-updater.js` | 单测 | v3.7 引擎更新器单元/集成（20 项：版本/检查更新分页与 gzip、说明清洗、下载取消 Range 续传、SHA256 拒绝、暂存解压、停服失败中止、自动回滚、手动导入与空 asset 保护、备份上限、客户端更新持久化、U19/U20 网络健壮性与 20s 总时限） |
| `test-unit-v39-sources.js` | 单测 | v3.9 多自定义加速源与测速单元/集成（10 项：S1–S10 规范化/多源顺序/404/500 回退/摘要不符切源/全失败汇总/旧单源兼容/测速排序与推荐/测速全失败安全/测速走统一代理） |
| `test-e2e-v39-sources.js` | Mock E2E | v3.9 设置与测速界面专项（7 项：W1 旧单源迁移/W2 三源保存与摘要 ×3/W3 拒绝 4 源与非法源/W4 测速自动重排/W5 全失败不阻塞保存/W6 首源 404 切次源升级/W7 无异常；6 张截图） |
| `test-e2e-v39-real-proxy.js` | 真实代理 E2E | v3.9 真实 HTTP 代理端到端（6 项：R1–R6；内置 `--proxy-child` 独立 Node HTTP 正向代理子进程，转发附加 `X-Via-Test-Proxy: 1`，Mock 上游拒绝直连；覆盖模型检索/下载、引擎检查/下载升级、代理不可用中文提示；3 张截图） |
| `test-real-v39-autorollback-fault.js` | 真机故障注入 | v3.9 扩展自动回滚故障注入（6 项：F0 基线/F1 缺 `ggml-vulkan.dll` 自动回滚/F2 版本输出异常替换前拦截/F2b 空输出拦截/F3 真实端口占用子进程自动回滚/F4 隔离校验；8 张截图） |
| `test-e2e-v37-engine-center.js` | Mock E2E | v3.7 引擎更新中心专项（14 项：状态卡/检查更新/下载取消/SHA 拒绝/升级成功/回滚/手动导入/客户端更新与关于/预检拦截；隔离 userData + Mock GitHub API，输出 16 张截图） |
| `test-real-v37-engine-upgrade.js` | 真实升级/回滚 E2E | v3.7 真机升级/回滚（7 项：内置 b13605 → 真实 GitHub 检查 → 升级 b13721/备份/重启探活 → 真实 Q4_K_M 对话 → 两步确认回滚 b13605 → 隔离清理；支持 `LLAMA_REAL_PRESEED_ZIP` 预置已校验官方缓存） |
| `test-v35-recovery.js` | 单测 | v3.5 思考退化检测、自动恢复决策与恢复提示文案（8 项） |
| `test-v35-skills.js` | 单测 | v3.5/v3.6 内置技能目录、字段归一化、SKILL.md 解析/限长/GitHub raw 解析、技能存储导入/去重/持久化/移除/安全拒绝（9 项，含 study=8 与 30 技能；v4.1.0 更新为 8000 字上限并新增 7,290 字渲染层不截断断言） |
| `test-unit-v36-skill-import.js` | 单测 | 技能导入边界（9 项；v4.1.0 越界正文 10000 字期望截为 8000 字） |
| `test-e2e-v43-features.js` | Mock E2E | v4.3.0 专项（17 项：左上角侧栏常驻开关、左栏拖拽/键盘/复位/持久化/切页保持、右侧四功能归属与收起展开、右栏拖拽/键盘/复位/运行参数、技能菜单 6 分类默认收起/展开/搜索/持久化、关键词自动加载技能、显式 `/技能名`、手动技能保护、资源管理器图片右键「粘贴图片」、位图右键回归、视频右键/Ctrl+V/拖拽抽 6 帧发送 6 张 image_url、纯文本模型边界、新对话空态与 1180×720 响应式、刷新后视频历史恢复；隔离 userData + 随机 Mock 端口 + 剪贴板夹具；支持 `--out` / `--shots`） |
| `test-e2e-v42-fullflow.js` | Mock E2E | v4.2.0 全流程系统测试（24 项：启动首屏、仅文本附件发送、发送/停止/重新生成、视觉模型边界、右键键盘、伪装 PDF 拒绝、侧栏展开、会话切换无残留、会话/智能体/模型全局搜索定位、工具执行锁会话、弹窗快捷键隔离、自定义智能体 CRUD、技能导入/预览/搜索/移除、Mock HF 寻模、本地模型页、设置 7 分区与校验、响应式、内置工具拒附件、异常边界；自带 Mock llama/HF，支持 `--out` / `--shots`；v4.3.0 回归时版本断言更新为 4.3.0） |
| `test-e2e-v41-input.js` | Mock E2E | v4.1.0 输入体验专项（12 项：拖入图片 / 混合文件 / 坏图拒绝、模型页不误投放、Ctrl+V 文本与图片、右键菜单状态与关闭、右键粘贴文本/图片、带粘贴图片发送、6 附件上限、右键复制/剪切/全选；隔离 userData + 随机 Mock 端口；支持 `--out` / `--shots`） |
| `test-e2e-v362-chat-image-boundary.js` | Mock E2E | 聊天图片边界回归（6 项；v4.1.0 复验通过） |
| `install-v41-skills.js` | 安装脚本 | 通过真实 `createSkillStore({ userDataDir }).installFromUrl()` 安装 `image-prompt` 与 `seedance-prompt-zh` 到真实技能库（默认 `%APPDATA%\Llama 启动台`，先备份 `skills.json`；支持 `--user-data=`） |
| `test-e2e-v35.js` | Mock E2E | v3.5 专项：思考预算/斜杠退化自动重试、正常不重试、手动停止、技能菜单分组、技能注入、技能库弹窗、URL 导入/移除回退、900×760 窄屏（10 项，隔离 userData + 随机 Mock 端口） |
| `test-e2e-v36.js` | Mock E2E | v3.6 专项：学习与创作菜单/技能库、线程超物理核心警示与保存拦截、首轮预热一次、未加载模型显式加载→预热→回复、加载等待可停止（7 项，隔离 userData + Mock 状态机） |
| `test-e2e-v35-real.js` | 真实模型 E2E | 隔离 userData 连接本机 19931 的真实 Q4_K_M，验证 `auto / maxTokens=2048` 问候请求与界面（运行前需自行启动隔离 router） |
| `test-hf-service.js` | 单测 | HF 镜像 / 代理 / 预检 / 断点续传（13 项；v4.8.0 P3 起下载续传与重试委托 net/downloader） |
| `test-net-http-client.js` | 单测 | v4.8.0 P3 共享网络层：proxy-resolver 前缀/优先级/解析/掩码/错误分类 + http-client 直连/正向代理/CONNECT 隧道/重定向镜像改写/requestJson（6 项） |
| `test-net-downloader.js` | 单测 | v4.8.0 P3 共享网络层：downloader 断点续传/200 覆盖写/416 重下/429 退避/停滞/持续低速/断流续传/SHA256/取消/verify 钩子 + github-client 查询与系统代理回退（12 项） |
| `test-model-doctor.js` | 单测 | GGUF 头解析、架构识别、PLE / mmproj / 分片（12 项） |
| `test-e2e-thinking-v32.js` / `speed` / `context` / `repo-modal` / `layout` | Mock E2E | v3.2 T1-1～T1-5 隔离 Mock E2E（临时 userData + 随机 Mock 端口，不触碰 9931 / 真实配置） |
| `test-smoke-isolated-v32.js` | 隔离冒烟 | 等价 `--smoke-test` 全生命周期：临时 userData、空模型目录、随机端口、真实 bundled llama router，结束校验端口释放与真实 settings 未变 |
| `test-smoke-installed-v32.js` | 安装版冒烟 | 启动已安装的 `Llama 启动台.exe --smoke-test`（临时 userData、空模型目录、随机 llama/CDP 端口），经 CDP 读取 `appVersion` / `isPackaged` / 关于面板并验证完整生命周期与真实数据零污染 |
| `run-v32-regression.js` | 回归批跑 | 顺序运行 18 个 v3.2 回归套件，输出 `qa-results/v3.2/t1-6/regression-summary.json` 与 `logs/` |
| `test-e2e-v313.js <suite>` | E2E | 真实 Electron + CDP 专项回归：`ui` / `chat` / `agentsPersist` / `realSpawn` / `realmodel` / `all` |
| `test-e2e-v312.js` | E2E | v3.1.2 智能体类目、输入法、模型医生、HF 兼容回归（A7 版本断言动态读取 `package.json`） |
| `test-e2e-mock.js` | E2E | 旧版对话 / 附件 / 会话可靠性回归（**注意：会读写真实 APPDATA 并使用 9931，非隔离，勿在用户环境直接运行**） |
| `test-e2e-chat.js` / `test-e2e-real-models.js` | E2E | 真实 `llama-server` 流式对话 / 模型加载卸载（同样面向真实配置与 9931，需本机模型目录，运行前先确认隔离与 GPU 占用） |
| `bench-perf-v313.js` | 基准 | 旧默认参数 vs v3.1.3 提速参数的 A/B 推理耗时对比 |

> 测试脚本使用临时 `--user-data-dir` 与随机空闲端口，不会写入用户的 `%APPDATA%\Llama 启动台`（`test-e2e-mock.js` / `test-e2e-chat.js` / `test-e2e-real-models.js` 为早期非隔离脚本，见上表提醒）；`test-e2e-v313.js` 中 `REAL_MODELS_DIR` 默认指向作者本机模型路径，运行真实模型套件前请改为你的本地路径。T1-6 的隔离冒烟已通过 `test-smoke-isolated-v32.js` 等价完成，直接 `npm run smoke` 会使用真实 userData 与默认端口。

---

## 六、相关文档

- [v4.8.0 系统架构评审与设计](docs/v4.8.0-系统架构评审与设计.md)（现状架构 As-Is / 目标架构 To-Be / 备选对比 / ADR / 迁移路线 P0–P8 / 已确认约束 §9：Windows 优先、无打包器原生 JS、localStorage 不迁、账本 7 天保留、模型能力门控多步循环、一键备份）
- [v4.8.0 架构基线记录](docs/v4.8.0-架构基线记录.md)（P0–P8 实施记录：模块行数、提交哈希、接口边界、测试矩阵、打包校验与未做项；P8 记录见 §13）
- [v4.8.0 验收记录](docs/v4.8.0-验收记录.md)（深浅色双主题 + 真实会话气泡实测修复 + 交互状态与键盘打磨；安装包 `LlamaLauncher-Setup-4.8.0.exe` 148,420,161 字节 SHA256 `6694EAFF…78B1B9A`；已推 GitHub 发布 Release v4.8.0）
- [v4.8.0 Release 正文](docs/v4.8.0-Release正文.md)
- [v4.7.0 预研 · Agent 工具编排与浏览器自动化设计与发布评审](docs/v4.7.0-Agent工具编排与浏览器自动化-设计与发布评审.md)（参考实现 `src/shared/agent-orchestrator.js`、`src/shared/browser-automation.js`；`agent-orchestrator` 已按 P0-① / P0-② / P1-A 接入只读、写审批与恢复入口，`browser-automation` 已按 P1-B 接入主流程（BrowserService + browser-open/browser-observe/browser-submit + 网页助手）；预研阶段 36 项实跑通过，含发布门禁与风险登记）
- [v4.7.0 P0-① · 只读工具接账本接线记录](docs/v4.7.0-P0-①-只读工具接账本-接线记录.md)（`model-doctor` / `hf-search` / `prompt-studio` 经主进程编排账本执行；接线单测 32/32、Electron E2E 8/8、回归 36/36 + 19/19；未改版本号、未接写工具审批卡）
- [v4.7.0 P0-② · 写工具审批门禁任务清单与审批卡交互稿](docs/v4.7.0-P0-②-写工具审批门禁-任务清单与审批卡交互稿.md)（设计稿：试点写工具 `hf-download` 契约、`planWrite / decideApproval / operationState` IPC、审批卡 8 态与视觉规范、意图路由、威胁模型、WBS 与测试矩阵；D1–D4 已确认，已按 W1–W5 实施）
- [v4.7.0 P0-② · 写工具审批门禁接线记录](docs/v4.7.0-P0-②-写工具审批门禁-接线记录.md)（`hf-download` 经 `planWrite → awaiting-approval → decideApproval → execute` 门禁；模型猎手下载意图改出审批卡；写门禁单测 45/45、Electron E2E 8/8、回归 wiring 32/32 + readtools E2E 8/8 + agent-orchestrator 36/36 + agent-core 19/19、3 项变异抽检全部捕获；未改版本号、未推送远端）
- [v4.7.0 P1-A · 恢复入口与 UI 任务清单与设计稿](docs/v4.7.0-P1-A-恢复入口与UI-任务清单与设计稿.md)（设计稿：D1 侧栏「待处理操作」常驻入口、D2 三分区面板、D3 对账 / 交人工 fail-closed 网关、D4 会话审批卡统一入口、D5 事件驱动刷新；WBS R1–R5）
- [v4.7.0 P1-A · 恢复入口与 UI 接线记录](docs/v4.7.0-P1-A-恢复入口与UI-接线记录.md)（账本权威找回待确认 / 待核对 / 已转人工；对账只对 `ambiguous` 且只读 reconcile，绝不重放，对账转 `planned` 立即转人工；恢复单测 14/14、Electron E2E 6/6、回归 写门禁 45/45 + 审批 E2E 8/8 + 只读 E2E 8/8 + wiring 32/32 + agent-orchestrator 36/36 + agent-core 19/19、5 项变异抽检全部捕获；未改版本号、未推送远端）
- [v4.7.0 P1-B · 浏览器自动化接入任务清单与设计稿](docs/v4.7.0-P1-B-浏览器自动化接入-任务清单与设计稿.md)（设计稿：读 2 写 1 工具收敛（browser-open / browser-observe / browser-submit）、内置网页助手 browser-pilot、审批卡危险徽标与浏览器文案、系统 Chrome/Edge headless 与代理边界、打包态复跑分级；7 项推荐已确认）
- [v4.7.0 验收记录](docs/v4.7.0-验收记录.md)（版本 4.7.0；**2026-12-30 第二轮真实可用性审计后同版本重打包**：安装包 `LlamaLauncher-Setup-4.7.0.exe` **148,405,849 字节** SHA256 `6C9CEF44…094B226`；真实审计 E2E 开发版 12/12 + 打包版 12/12、开发版回归单测/E2E 全通过、打包冒烟 PASS、asar 修复一致性 PASS；修复模型医生缺模型顶替/误报 failed/坏文件替代搜索、HF 预检提示与文案；提示词工坊更正为无界面入口的历史兼容注册；已推送 GitHub 并发布 Release v4.7.0，附件含该安装包与 SHA256SUMS.txt）
- [v4.7.0 网页助手可用性与新功能审计 · 任务清单与设计稿](docs/网页助手可用性与v4.7.0新功能审计-任务清单与设计稿.md)（v4.7.0 新功能审计结论、P0-1~P1-3 问题清单、设计、A1–A13 任务完成状态与最终测试/打包证据）
- [v4.7.0 Release 正文](docs/v4.7.0-Release正文.md)
- [v4.7.0 P1-B · 浏览器自动化接入接线记录](docs/v4.7.0-P1-B-浏览器自动化接入-接线记录.md)（BrowserService + 3 工具 + 网页助手 + 快照卡/审批/恢复面板文案；浏览器单测 26/26、Electron E2E 10/10、回归 8 套全过、8 项变异全部捕获；打包 --dir 成功且打包版 exe 实跑核心子集 E2E-1~7 干净 7/7 并已归档（E2E-8/9/10 正确 skip）；未改版本号、未推送远端）
- [v4.6.1 验收记录](docs/v4.6.1-验收记录.md)（系统代理自动跟随 + 引擎 b13800；单测 10/10、代理 UI E2E 4/4、全量回归与打包冒烟通过；暂不推送 GitHub）
- [v4.6.0 验收记录](docs/v4.6.0-验收记录.md)（视频增强与缓存治理专项 E2E 7/7 + 全量回归 + 打包冒烟；暂不推送 GitHub）
- [v4.3.0 需求整理与专业方案](docs/v4.3.0-需求整理与专业方案.md)
- [v4.3.0 Release 正文](docs/v4.3.0-Release正文.md)
- [v4.3.0 验收记录](docs/v4.3.0-验收记录.md)（专项 E2E 17/17 + 全流程回归 24/24 + 输入 12/12 + 图片边界 6/6 + 11 个单测 + 构建一致性与安装卸载验证；暂不推送 GitHub）
- [v4.3.0 界面截图归档](docs/screenshots/v4.3.0/)
- [v4.2.0 Release 正文](docs/v4.2.0-Release正文.md)
- [v4.2.0 验收记录](docs/v4.2.0-验收记录.md)（全流程系统测试 24/24 + 10 类缺陷与设置页视觉修复 + 本地构建安装验证；暂不推送 GitHub）
- [v4.1.0 Release 正文](docs/v4.1.0-Release正文.md)
- [v4.1.0 验收记录](docs/v4.1.0-验收记录.md)（输入体验 + 生图/生视频技能 + 本地构建安装验证；待截图核验后发布）
- [v4.0.0 Release 正文](docs/v4.0.0-Release正文.md)
- [v4.0.0 验收记录](docs/v4.0.0-验收记录.md)（白瓷书桌全站 UI 重构 + 发布验证；已发布）
- [v4.0 界面截图归档](docs/screenshots/v4.0/) / [白瓷书桌参考实现](docs/porcelain-desk-reference.html)
- [v3.9.0 Release 正文](docs/v3.9.0-Release正文.md)
- [v3.9.0 验收记录](docs/v3.9.0-验收记录.md)（下载源优选与引擎更新可靠性补完；已并入 v4.0.0 发布）
- [v3.8.0 Release 正文](docs/v3.8.0-Release正文.md)
- [v3.8.0 验收记录](docs/v3.8.0-验收记录.md)（引擎下载韧性与升级可靠性；已发布）
- [v3.7.0 Release 正文](docs/v3.7.0-Release正文.md)
- [v3.7.0 验收记录](docs/v3.7.0-验收记录.md)（引擎更新中心；在线 QA 报告与追踪表链接见文内）
- [v3.6 方案（性能优化与学习创作技能库）](docs/v3.6-性能优化与学习创作技能库方案.md)
- [v3.6 验收记录](docs/v3.6-验收记录.md)
- [v3.5 方案与测试清单](docs/v3.5-思考退化保护与聊天技能库方案.md)
- [v3.5 验收记录](docs/v3.5-验收记录.md)
- [v3.4 验收记录](docs/v3.4-智能体体验优化验收记录.md)
- [QA 测试报告 v3.2.0](docs/QA测试报告-v3.2.0.md)
- [v3.2 功能完善任务清单](docs/v3.2-功能完善任务清单.md)（含 T1-1～T1-5 验收记录、T0 PoC 记录）
- [v3.1.3 推理提速与参数调节及提示词工坊方案](docs/v3.1.3-推理提速与参数调节及提示词工坊方案.md)
- [QA 测试报告 v3.1.3](docs/QA测试报告-v3.1.3.md)
- [v3.1.2 智能体工具平台方案与四方协同流程](docs/v3.1.2-智能体工具平台方案与四方协同流程.md)
- [v3.1.1 体验补丁方案](docs/v3.1.1-体验补丁方案.md)
- [v3.1 升级方案与四方协同流程](docs/v3.1-升级方案与四方协同流程.md)
- [v3 专业提示词（UI 设计 / 前端开发 / QA）](docs/v3-专业提示词-UI设计-前端开发-QA.md)