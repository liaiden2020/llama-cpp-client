# Llama 启动台（launcher）· 开发者文档

项目总览、安装包下载、功能说明与常见问题请见仓库根目录的 [README.md](../README.md)。  
本文档面向源码开发、打包与测试：说明模块职责、启动参数契约、关键状态字段与本地验证方式。

当前版本：`v3.1.3`（Electron 45.6.1 + electron-builder 26.18.0，无前端框架，原生 HTML / CSS / JS）。

---

## 一、目录结构

```text
launcher/
├─ package.json              版本、依赖、electron-builder 配置（NSIS oneClick）
├─ build/                    icon.ico / icon-source.png
├─ docs/                     方案文档、QA 测试报告、历史文档与 screenshots/
├─ src/
│  ├─ main.js                主进程：窗口、设置校验与持久化、llama 子进程管理、日志、IPC、冒烟
│  ├─ preload.js             contextBridge 暴露 window.launcher（无 Node 集成）
│  ├─ main/
│  │  └─ hf-service.js       Hugging Face 搜索 / 镜像 / 代理 / 预检 / 断点续传下载
│  ├─ shared/
│  │  └─ model-doctor.js     GGUF 头解析、架构白名单、分片合并、PLE/mmproj 诊断
│  ├─ renderer/
│  │  ├─ index.html          标题栏、可折叠侧栏、对话 / 智能体 / 模型三工作区、抽屉与弹窗
│  │  ├─ style.css           石墨 / 冷雾白 / 青瓷 / 月白主题与各组件样式
│  │  ├─ app.js              渲染层主逻辑：会话、流式、附件、智能体、模型、运行参数、设置
│  │  ├─ chat-core.js        纯函数：SSE 解析、安全 Markdown 渲染
│  │  ├─ agent-core.js       纯函数：内置智能体、分类、覆盖合并、附件上下文、导出
│  │  └─ prompt-studio.js    纯函数：6 领域提示词工坊的领域识别、3×5 提问、合成模板
│  └─ assets/                应用图标各尺寸 PNG / ICO
├─ scripts/
│  ├─ build.js               一键打包：同步 vendor → electron-builder --dir → NSIS → SHA256
│  ├─ make-icon.ps1          PNG → 多尺寸 ICO
│  ├─ bench-perf-v313.js     A/B 推理性能基准（旧参数 vs 提速参数）
│  ├─ test-*.js              单元测试与 Electron CDP 端到端测试（见第五节）
└─ vendor/                   打包前同步的 llama.cpp 二进制（不入 git）
```

根目录（与 `launcher/` 同级）放置上游 llama.cpp b13605 的 `llama.exe`、`*.dll` 与 `LICENSE-LLVM-OpenMP`，这些二进制不入 git。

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
| `thinkingMode` | `'default'` | `default` / `off`（`off` 传 `chat_template_kwargs.enable_thinking=false`） |
| `reasoningBudget` | `-1` | 思考 token 预算（-1 不限，或 64–32768） |
| `systemPrompt` | `''` | 全局系统提示词（与智能体系统提示词合并） |
| `autoStart` | `true` | 启动客户端时自动拉起 llama 服务 |
| `hfRoute` / `hfCustomMirror` / `hfProxy` / `hfToken` | `auto` / `''` | Hugging Face 下载线路、自定义镜像、HTTP 代理、访问 Token |

### 2. 服务端参数与采样参数分离

- `SERVER_SETTING_KEYS = ['ctxSize', 'parallelSlots', 'gpuLayers', 'flashAttn', 'kvCacheType', 'threads', 'threadsBatch', 'batchSize', 'ubatchSize', 'reasoningPreserve']`
- 只有以上键变化且子进程正在运行时才重启 llama 服务；采样类参数（`temperature` / `topP` / `topK` / `repeatPenalty` / `maxTokens` / `thinkingMode` / `reasoningBudget`）随每次 `/v1/chat/completions` 请求透传，保存后立即生效，**不重启模型**。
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

- `/v1/chat/completions` 请求体透传：`temperature / top_p / top_k / repeat_penalty / max_tokens / cache_prompt / chat_template_kwargs.enable_thinking / reasoning_budget`。
- 旧对话模板不支持 `chat_template_kwargs` 或 `reasoning_budget` 并返回 HTTP 400 时，去掉对应字段降级重试一次。
- 渲染层 80ms 节流刷新流式预览，最终完整渲染 Markdown；等待提示位于独立兄弟容器 `.msg-stream-wait`，`.msg-content` 只放真实正文。
- `finish_reason = length` 时显示截断提示条，支持在同一 assistant 气泡追加续写。

---

## 四、渲染层要点

- **运行参数抽屉**：`#runParamsDrawer` 由顶栏「运行参数」与模型卡「调参」共用；预设「极速秒回 / 深度思考」只填表单，取消不写盘；滑块 step 精度吸附（温度 0.01 等）。
- **智能体覆盖**：内置智能体调优保存在 `localStorage` 的 `agentOverrides.v1`，只允许覆盖名称 / 简介 / 提示词 / 采样参数，`id / tools / category / builtin` 结构字段锁定；恢复默认需二次确认且不影响自定义智能体。
- **AI 优化提示词**：离线五段式（角色与定位 / 核心任务 / 工作流程 / 约束与边界 / 输出格式）与在线润色共用预览态；「采用此版本」只回填不自动保存；每次异步请求递增 `seq`，并结合弹窗生命周期丢弃迟到响应。
- **提示词工坊**：`prompt-studio.js` 纯函数识别 6 个领域并生成恰好 3 组 × 5 选项；画面 / 视频类输出中文分镜描述、60-30-10 配色、英文 Prompt 与负面词；笑话类输出受众 / 三段反转 / 禁忌清单，并可由用户点击「让模型生成」调用本地模型输出正文。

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
# 前提：仓库根目录已放入 llama.cpp b13605 的 llama.exe + 全部 *.dll + LICENSE-LLVM-OpenMP
$env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'
node scripts\build.js
```

输出：`dist\win-unpacked\`、`dist\LlamaLauncher-Setup-<version>.exe`、`dist\SHA256SUMS.txt`。  
NSIS 为 `oneClick: true`、`perMachine: false`：双击或 `/S` 默认装到 `%LOCALAPPDATA%\Programs\llama-launcher`，不卸载旧版即可覆盖，`deleteAppDataOnUninstall: false` 保留用户数据；oneClick 模式不支持 `/D` 自定义目录。

### 测试脚本

| 脚本 | 类型 | 说明 |
| --- | --- | --- |
| `test-unit-formal-v313.js` | 单测 | v3.1.3 正式契约 7 组（启动参数、原子校验、采样合并、工坊、覆盖层、五段模板等） |
| `test-prompt-studio.js` | 单测 | 提示词工坊领域识别、3×5 提问、合成结构 |
| `test-chat-core.js` | 单测 | SSE 解析、Markdown 渲染（15 项） |
| `test-agent-core.js` | 单测 | 智能体核心、分类、覆盖锁定、附件、导出 |
| `test-hf-service.js` | 单测 | HF 镜像 / 代理 / 预检 / 断点续传（13 项） |
| `test-model-doctor.js` | 单测 | GGUF 头解析、架构识别、PLE / mmproj / 分片（12 项） |
| `test-e2e-v313.js <suite>` | E2E | 真实 Electron + CDP 专项回归：`ui` / `chat` / `agentsPersist` / `realSpawn` / `realmodel` / `all` |
| `test-e2e-v312.js` | E2E | v3.1.2 智能体类目、输入法、模型医生兼容回归 |
| `test-e2e-mock.js` | E2E | 早期对话 / 附件 / 会话可靠性回归 |
| `test-e2e-chat.js` / `test-e2e-real-models.js` | E2E | 真实 `llama-server` 流式对话 / 模型加载卸载（需本机模型目录） |
| `bench-perf-v313.js` | 基准 | 旧默认参数 vs v3.1.3 提速参数的 A/B 推理耗时对比 |

> 测试均使用临时 `--user-data-dir` 与随机空闲端口，不会写入用户的 `%APPDATA%\Llama 启动台`；`test-e2e-v313.js` 中 `REAL_MODELS_DIR` 默认指向作者本机模型路径，运行真实模型套件前请改为你的本地路径。

---

## 六、相关文档

- [v3.1.3 推理提速与参数调节及提示词工坊方案](docs/v3.1.3-推理提速与参数调节及提示词工坊方案.md)
- [QA 测试报告 v3.1.3](docs/QA测试报告-v3.1.3.md)
- [v3.1.2 智能体工具平台方案与四方协同流程](docs/v3.1.2-智能体工具平台方案与四方协同流程.md)
- [v3.1.1 体验补丁方案](docs/v3.1.1-体验补丁方案.md)
- [v3.1 升级方案与四方协同流程](docs/v3.1-升级方案与四方协同流程.md)
- [v3 专业提示词（UI 设计 / 前端开发 / QA）](docs/v3-专业提示词-UI设计-前端开发-QA.md)