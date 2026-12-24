# Llama 启动台 v3.2.0 增量迭代 QA 测试报告

> **测试结论：通过（源码、功能与安装验证 GO；可交付本地 v3.2.0 安装包）**
> - 版本线：`v3.1.3 → v3.2.0`（阶段 1 五项体验收口：思考强度、分段速度、上下文用量、预览弹窗、底栏布局）。
> - 回归对账：T1-6 全量回归 **18 / 18 个套件通过、0 失败**；其中隔离冒烟 **PASS**、模块单测 **105 项断言通过**、正式契约单测 **7 / 7**、专项 E2E **95 / 95**（T1 系列 46 + v3.1.2 兼容 26 + v3.1.3 兼容 23），全部 0 未捕获 JS 异常。
> - 真机证据：T1-6 未重新占用 GPU/32.8GB 模型；引用本轮同日 T1-1 / T1-2 / T1-3 在隔离端口 **19931** 完成的真实 Qwen4 验收（5 档 8/8、分段速度 2/2、上下文 6/6），详见各验收记录。
> - 数据安全：用户真实 `%APPDATA%\Llama 启动台\settings.json` 与 `D:\AISHEN\Model` 基线前后完全一致；9931 / 19931 / 9333 无监听、无 `electron` / `llama` 残留进程。
> - 安装包与安装验证：`npm run dist` 产出 `LlamaLauncher-Setup-3.2.0.exe`（145,258,783 bytes / 138.5 MB，SHA256 `4E7DDC1EA7BFC91BC6DA864D01772008A371E6595F35EFF1E3E887B74FBC4243`），`/S` 静默覆盖安装 exit 0，安装版版本 `3.2.0` / `3.2.0.0`，内置 llama 与源码 SHA256 一致；安装版隔离冒烟 **PASS**（`isPackaged=true`、关于面板 `v3.2.0`、带服务退出、端口释放、真实配置与模型未变）。
> - 发布结果：版本号、静态占位、脚本断言、CHANGELOG 与 README 已同步 `3.2.0`；已提交 `main`、打 tag `v3.2.0` 并发布 GitHub Release（2026-12-24）：[v3.2.0](https://github.com/liaiden2020/llama-cpp-client/releases/tag/v3.2.0)。

---

## 一、本轮变更与字段契约结论

### 1.1 阶段 1 五项任务落地

| 任务 | 交付结果 | 关键契约 / 字段 | 验收记录 |
| --- | --- | --- | --- |
| T1-1 思考强度四档 + 跟随 | 底栏常驻「跟随 / 不思考 / 低 / 中 / 高」；GGUF 模板能力画像（`effort / bool / none / unknown`）；抽屉与智能体弹窗统一入口；移除数字预算 | `settings.thinkingLevel`、`conv.thinkingLevel`；`effort` 档仅发顶层 `reasoning_effort`，`off` 仅发 `chat_template_kwargs.enable_thinking:false`，绝不混发、不发 `reasoning_budget`；400 降级恰好重试一次并标 `thinkingDegraded=true` | [v3.2-T1-1验收记录.md](v3.2-T1-1验收记录.md) |
| T1-2 实时分段速度 | 思考块标题与消息元信息显示思考/正文 tok/s、思考 token 数、首字/思考首字/用时；服务端 per-token timings 优先，2s 无有效值切 `≈` 滑窗，结束用最终 timings 校准 | 请求加 `timings_per_token:true`（400 降级 `timingsDegraded`）；`msg.reasoningTps / contentTps / reasoningTokens / contentApprox / ttftMs / thinkingFirstMs` 等；冷加载按最早首 token ≥15s 判断 | [v3.2-T1-2验收记录.md](v3.2-T1-2验收记录.md) |
| T1-3 上下文用量条 | 底栏常驻 `上下文 ≈ X / Y · 剩余 Z（已用 P%）` + 3px 进度条；80% 黄色预警、95% 或 `used+maxTokens` 超限红色危险提示；tooltip 四段拆分 | 请求加 `stream_options:{include_usage:true}`（400 降级 `usageDegraded`）；`conv.ctxBaseline`、`msg.usage`；上限解析 `/v1/models meta.n_ctx → /props?model= → 本地 effectiveCtxSize`；估算系数 CJK 0.65 / ASCII 0.28 / 每条 +8 / 无基线模板 +12 | [v3.2-T1-3验收记录.md](v3.2-T1-3验收记录.md) |
| T1-4 HF 预览弹窗放大 + 拖拽 | `#repoModal` 默认放大（1920 实测 1080×928.8）、右下角手柄拖拽、标题栏双击/按钮最大化还原、关闭重开保持尺寸并按视口夹紧、键盘可达 | `localStorage["llamaLauncher.modalSize.repoModal"] = {w,h,maximized}`；普通尺寸夹紧 `[640×420, 视口-24px]`，最大化 `视口-48px` | [v3.2-T1-4验收记录.md](v3.2-T1-4验收记录.md) |
| T1-5 底栏与消息元信息统一布局 | `.composer-foot` 收口为左侧提示语、右侧思考开关 + 上下文条；`≥1100px` 单行、`<1100px` 两行；警告条独立可换行不隐藏不省略；小屏长模型名/性能文案完整换行不挤压正文 | `#genParams` 改 sr-only（保留更新与读屏）；`.m-model` 补 `title`；删除重复旧 CSS 规则 | [v3.2-T1-5验收记录.md](v3.2-T1-5验收记录.md) |

### 1.2 对 v3.2 字段契约的总体结论

- **设置契约**：`settings.json` 只落 `thinkingLevel`（`auto / off / low / medium / high`），旧 `thinkingMode` / `reasoningBudget` 仅加载兼容、不再写盘或发送；非思考设置结构未变。
- **请求契约**：三类新增字段彼此独立降级——思考字段、`timings_per_token`、`stream_options.include_usage` 各自遇 400 只删自己并恰好重试一次，不误触其他降级路径。
- **持久化契约**：会话新增 `conv.thinkingLevel / conv.ctxBaseline`、消息新增 `msg.usage / timings / 分段速度 / 降级标记`；弹窗仅新增 `localStorage["llamaLauncher.modalSize.repoModal"]`；均不破坏 v3.1.3 旧会话与旧设置读取。
- **展示契约**：思考中/思考完成/思考已停止、`≈` 估算、预警/危险、底栏两行、元信息换行与键盘焦点环均有真实 Electron DOM 与人工截图复核。

---

## 二 受影响集合与隔离边界

### 2.1 改动模块

| 层 | 文件 | 变化 |
| --- | --- | --- |
| 主进程 / 共享 | `launcher/src/main.js`、`launcher/src/shared/model-doctor.js` | 读取 GGUF `tokenizer.chat_template`、思考模板画像、`thinkingLevel` 校验与迁移；未改聊天请求主链路以外的 IPC 结构 |
| 渲染层纯函数 | `launcher/src/renderer/chat-core.js`、`agent-core.js` | 分段速度/usage/上下文估算、思考字段拼装与降级、模板画像与优先级 |
| 渲染层 UI | `launcher/src/renderer/app.js`、`index.html`、`style.css` | 思考开关、分段速度/元信息、上下文条、弹窗几何、底栏与响应式；静态版本占位更新为 `v3.2.0` |
| 版本 / 文档 | `launcher/package.json`、`CHANGELOG.md`、`launcher/README.md`、`README.md`、本报告 | 版本 `3.2.0`、变更日志、契约与测试脚本说明 |
| 测试资产 | `launcher/scripts/test-*.js`、`test-smoke-isolated-v32.js`、`run-v32-regression.js` | T1-1～T1-5 专项测试 + T1-6 隔离冒烟包装与回归批跑器；`test-e2e-v312.js` A7 版本断言改为读取 `package.json` 动态值 |

### 2.2 用户数据与隔离红线复核

- 全部 T1-6 回归使用临时 `--user-data-dir` 与随机空闲端口；隔离冒烟使用临时空 `modelsDir` 与随机端口，**不读写真实 settings、不触碰 9931、不加载用户 32.8GB 模型**。
- 基线复核（T1-6 前后一致）：
  - `%APPDATA%\Llama 启动台\settings.json`：SHA256 `A55081A3B5A238D4C262C4149D807079DA817E03D152AFD00988DC0A1AE48559`，602 bytes，mtime `2026-12-24T01:42:00.5839383+08:00`。
  - `D:\AISHEN\Model`：3 个文件，共 `36,087,409,184` bytes。
- 进程与端口：结束时 `electron / llama-server / llama` 进程数 0；9931、19931、9333 均无监听；隔离冒烟临时目录已删除（`tempRemoved=true`）。
- **如实说明**：旧的 `test-e2e-v312.js` / `test-e2e-v313.js` 调试脚本会按历史行为在 `%TEMP%` 留下 `llama-v312-e2e-*` / `llama-v313-e2e-*` 临时 userData 与截图目录；它们与真实 `%APPDATA%` 无关，本轮未做批量清理，避免误删历史证据。

---

## 三 测试执行对账（T1-6 全量回归）

执行入口：`node launcher/scripts/run-v32-regression.js`（产物 `qa-results/v3.2/t1-6/regression-summary.json` 与 `logs/<suite>.log`）。18 个套件全部 exit 0。

| # | 套件 | 类型 | 结果 | 关键证据 |
| --- | --- | --- | --- | --- |
| 1 | `smoke-isolated` | 隔离主进程冒烟 | **PASS**（15.4s） | 临时 userData/空模型目录/随机端口 59736；UI、启动、`/health`、`/v1/models`、停止释放端口、带服务退出 `QUIT_WITH_RUNNING`；`realSettingsUnchanged=true`、`tempRemoved=true`；7 张截图见 `smoke/` |
| 2 | `unit-chat-core` | 单测 | **33 passed** | 含 usage/timings/上下文估算/预警/钳制/降级 |
| 3 | `unit-thinking-v32` | 单测 | **16 passed** | 模板画像、旧配置迁移、五档请求字段、bool/none 降级、main 校验 |
| 4 | `unit-agent-core` | 单测 | **19 passed** | 智能体核心、覆盖锁定、采样合并、附件、导出 |
| 5 | `unit-prompt-studio` | 单测 | **12 passed** | 6 领域识别、3×5 提问、合成与去 AI 味 |
| 6 | `unit-model-doctor` | 单测 | **12 passed** | GGUF 头解析、架构、PLE/mmproj/分片、多模型日志归属 |
| 7 | `unit-hf-service` | 单测 | **13 passed** | 镜像/代理/预检/取消保留 `.part`/断点续传/推荐 |
| 8 | `unit-formal-v313` | 正式契约单测 | **7 通过 / 0 失败** | 启动参数、原子校验、采样合并、工坊、覆盖层、五段模板等 |
| 9 | `t1-1-thinking-mock` | Mock E2E | **10 / 0** | 旧配置→五档连续请求、重启保留、全局/会话覆盖、长按菜单、抽屉免重启、maxTokens 提示、plain 置灰、400 降级、0 异常 |
| 10 | `t1-2-speed-mock` | Mock E2E | **7 / 0** | 服务端 timings、2s 滑窗 `≈`、off 无思考块、`timings_per_token` 400 降级、停止/报错/空回答、80ms 节流、0 异常 |
| 11 | `t1-3-context-mock` | Mock E2E | **9 / 0** | 停止态 `—`、三来源上限、180ms 草稿 debounce、usage 基线、刷新持久化、80%/95% 预警、stream_options 400 降级、0 异常 |
| 12 | `t1-4-repo-modal-mock` | Mock E2E | **11 / 0** | 1920/1366 默认与最大化、双击、真实鼠标拖拽、上下限夹紧、重开持久化、ESC/遮罩/关闭、键盘调整、resize 跟随、0 异常 |
| 13 | `t1-5-layout-mock` | Mock E2E | **9 / 0** | 1920/1440/1280 单行、1024 两行、820 长元信息、真实 Tab/Space/Enter 与青瓷焦点环、hover、95% 危险提示独立第二行、0 异常 |
| 14 | `v312-agents` | 兼容 E2E | **8 / 0** | 智能体类目/选择；A7 实测关于面板显示 `v3.2.0`，副标题单行 |
| 15 | `v312-ime` | 兼容 E2E | **5 / 0** | 中文输入法组合态与列表重绘不打断输入 |
| 16 | `v312-doctor` | 兼容 E2E | **5 / 0** | 模型医生体检与在线替代模型检索 |
| 17 | `v312-hf` | 兼容 E2E | **8 / 0** | HF 搜索/线路切换/保存不重启推理服务；含既有真实 `hf-mirror` 搜索成功 5 条、测速 `mirror=true official=false` |
| 18 | `v313-ui-chat-persist` | 兼容 E2E | **23 / 0** | UI 9 + chat 11 + agentsPersist 3；含 0 未捕获 JS 异常；新版本自动启动回归 |

**合计**：18 / 18 套件通过；模块单测 105 项断言通过（另正式契约 7/7）；专项 E2E 95 / 95（T1 系列 46 + v312 26 + v313 23）；0 失败。

### 3.1 T1-6 隔离冒烟细节

`node launcher/scripts/test-smoke-isolated-v32.js` 等价复现 `npm run smoke` 的完整主进程流程（但不触碰真实配置）：

- 启动参数：`electron . --smoke-test --user-data-dir=<temp> --smoke-shot=<qa-results/v3.2/t1-6/smoke/smoke.png>`；临时 `settings.json` 指向随机端口 59736 与空临时 `modelsDir`，`autoStart:false`。
- 主进程日志：UI 检查（导航/设置抽屉/智能体类目/弹窗）→ 启动真实 bundled llama router → `status=running`、`/health={"reachable":true,"code":200,"ok":true,"status":"ok"}`、`/v1/models count=0`（空目录属预期）→ 停止服务 `6079ms` 后端口不响应、子进程 `alive=false` → 再次启动并 `QUIT_WITH_RUNNING` 退出。
- 结果：exit code 0；`quitWithRunning=true`；`ownPortReachableAfter=false`；真实 `settings.json` 指纹前后一致；临时目录已删除。截图 `smoke-idle.png` / `smoke-running.png` 等 7 张已人工抽检，底栏为新版单行布局、停止/运行态与提示正常。

### 3.2 真实模型证据引用（不重复占用 GPU）

本轮 T1-6 回归全部为 Mock / 单元 / 隔离冒烟，未重新启动 19931 真实模型；以下为同日阶段 1 各任务在隔离端口 19931 的真机留档（`Qwen4-35B-A3B-UD-Q4_K_M`，`-c 16384 -np 1 -fa on --no-reasoning-preserve`，temp userData，结束已 `taskkill /T /F` 清进程树）：

| 来源 | 真机结果 | 关键结论 |
| --- | --- | --- |
| T1-1 真实 Qwen4 | 短题五档 **5/5** + 固定容斥题三档 **3/3** | auto 无思考字段；off 0 思考 token；low→`reasoning_effort:"low"`、medium→`"high"`、high→`"xhigh"`；无混发、无 `reasoning_budget`；高/中档思考 token 明显高于低档，映射与字段契约一致 |
| T1-2 真实 Qwen4 | **2/2** 场景 PASS | 短问题 off：流式 33 种正文速度，结束 6.1 与 `round1(6.063841)=6.1` 偏差 0.0%；思考题 medium：思考 174 tokens 与 `/tokenize` 完全一致、正文 10.8 偏差 0.0%、思考速度 9.7 偏差 10.2%（≤15%）；热机思考题不再误标冷加载 |
| T1-3 真实 Qwen4 | **6/6** 通过 | 空会话纯草稿 UI 110 vs usage 107（+2.80%）；长文本 626 vs 680（-7.94%）；12 轮长历史第 14 轮 1537 vs 1539（-0.13%）；刷新/整应用重开数值保留、停止服务降级 `上下文 —` |
| T1-4 / T1-5 | Mock E2E + 人工截图 | 纯渲染层布局/弹窗交互，不依赖真实模型，无需占用 GPU |

### 3.3 如实声明的未运行项与原因

| 未运行项 | 原因 | 替代覆盖 |
| --- | --- | --- |
| 直接执行 `npm run smoke`（`electron . --smoke-test`） | 会使用真实 `%APPDATA%\Llama 启动台\settings.json` 与默认 9931 端口，违反隔离红线 | `test-smoke-isolated-v32.js` 等价流程（临时 userData + 空模型目录 + 随机端口 + 真实 bundled llama router），PASS |
| `test-e2e-mock.js` / `test-e2e-chat.js` | 旧脚本写真实 APPDATA、使用 9931/9333 与真实配置还原，设计上不隔离 | T1-1～T1-5 隔离 Mock E2E 46 项 + v3.1.3 隔离 E2E 23 项 |
| `test-e2e-real-models.js`、`test-e2e-v313.js realSpawn / realmodel` | 需占用 GPU / 32.8GB 模型；本轮未收到用户明确的 GPU 占用确认 | 引用同日 T1-1/T1-2/T1-3 隔离 19931 真机验收；真实 llama 子进程参数边界沿用 v3.1.3 既有验收证据 |
| git commit / tag / push | 本轮已补做：使用用户目录 MinGit 便携版完成 commit / tag `v3.2.0` / push，并发布 GitHub Release（2026-12-24） | 发布链接：https://github.com/liaiden2020/llama-cpp-client/releases/tag/v3.2.0 |

### 3.4 打包、静默覆盖安装与安装版隔离冒烟（已补做）

`npm run dist`（`CSC_IDENTITY_AUTO_DISCOVERY=false`）exit 0，构建日志与验证 JSON 见 `qa-results/v3.2/t1-6/packaging/`。

| 项目 | 实测结果 |
| --- | --- |
| 安装包 | `launcher/dist/LlamaLauncher-Setup-3.2.0.exe`，`145,258,783` bytes（138.5 MB），mtime `2026-12-24T14:04:33.6989951+08:00` |
| SHA256 | `4E7DDC1EA7BFC91BC6DA864D01772008A371E6595F35EFF1E3E887B74FBC4243`，与 `dist/SHA256SUMS.txt` 一致 |
| 解包目录 | `launcher/dist/win-unpacked/Llama 启动台.exe` FileVersion `3.2.0` / ProductVersion `3.2.0.0`；内置 `resources/llama/llama.exe` SHA256 `C5F7594C564C61D5A9B1C94F6B649D13BB3642E6A2F64BC988780D4535F252D8` 与仓库根 `llama.exe` 一致；版本 `1.2.0-dev (build 13605, commit 2cd6e67b0)` |
| 静默覆盖安装 | `LlamaLauncher-Setup-3.2.0.exe /S` exit 0；安装到 `%LOCALAPPDATA%\Programs\llama-launcher`；`Llama 启动台.exe` FileVersion `3.2.0` / ProductVersion `3.2.0.0`（250,904,064 bytes）；未卸载旧版、未删除用户数据 |
| 安装版隔离冒烟 | `node scripts/test-smoke-installed-v32.js` **PASS**（11.2s）：安装版 exe 以 `--smoke-test --user-data-dir=<temp> --smoke-shot=<qa-results/v3.2/t1-6/install/installed.png> --remote-debugging-port=<random>` 启动；临时空模型目录 + 随机 llama 端口 49602；CDP 读取 `appVersion="3.2.0"`、`isPackaged=true`、`aboutVersion="v3.2.0"` / `aboutVersion2="v3.2.0"`、llama `source="bundled"`；UI/模型/智能体/弹窗/设置抽屉检查通过；启动→`/health` 200→停止（155ms，端口 49602 不响应、router PID 22508 `alive=false`）→再次启动带服务退出 `QUIT_WITH_RUNNING`；结束 llama 端口与 CDP 端口均不响应，临时目录已删 |
| 用户数据零污染 | 安装与安装版冒烟前后真实 `settings.json` SHA256 `A55081A3B5A238D4C262C4149D807079DA817E03D152AFD00988DC0A1AE48559` / 602 bytes / mtime `2026-12-24T01:42:00.5839383+08:00` 一致；`D:\AISHEN\Model` 3 文件 / `36,087,409,184` bytes 不变；无残留 electron/llama 进程，9931/19931/9333 无监听 |
| 证据文件 | `packaging/build-3.2.0.log`、`packaging/baseline-before-build.json`、`packaging/install-verification.json`；`install/install-smoke.json`、`install/installed.report.txt`、7 张 `installed-*.png`（已抽检 idle/running 截图：新版底栏、待机/运行态正常） |

> 说明：安装版冒烟使用空模型目录，只验证安装包完整性、版本、打包资源与主进程生命周期，不加载用户 32.8GB 模型；真实模型逻辑证据见第 3.2 节各 T1 真机留档。

---

## 四 缺陷闭环与测试修正

### 4.1 阶段 1 发现并修复的产品问题（全部已复测关闭）

| 编号 | 模块 | 现象与根因 | 修复与复测 |
| --- | --- | --- | --- |
| BUG-V32-001 | T1-2 性能元信息 | `ttftMs` 改为“首个正文 token”后，热机思考题仍按 `ttftMs≥15s` 误标「含模型冷加载」 | 按最早首 token（`thinkingFirstMs > 0 ? thinkingFirstMs : ttftMs`）判断；真实 Qwen4 复测首轮冷加载保留标注、热机思考题不再误标 |
| BUG-V32-002 | T1-3 草稿估算 | 初版估算系数（CJK 1 / ASCII 0.25）在真机中文场景空会话 +24.30%、长文本 +18.38%，超 ±15% 验收线 | 用隔离 19931 `/tokenize` 探针校准为 CJK 0.65 / ASCII 0.28 / 每条 +8 / 模板 +12；复测 +2.80% / -7.94% / 长历史 -0.13% |
| BUG-V32-003 | T1-3 底栏预警 | 1440×900 下 `ctx-warn` 被挤到只剩小点，随后 T1-5 删除旧隐藏/省略规则 | T1-5 统一收口为独立可换行信息条；95% 状态 `w=306.4 / scrollWidth=304<=304` 完整显示 |
| BUG-V32-004 | T1-4 视口夹紧 | `.modal-root` 的 24px padding 二次压缩，1366 下存储 1600×1100 只能到 1558×862，达不到契约 `1342×744` | `#repoModal` 专属 `padding:12px`、弹窗 `flex:0 0 auto` 与 `max-width/max-height:视口-24px`；复测 1366 夹紧 1342×744、1920 上限 1896×1056 可达 |
| BUG-V32-005 | T1-4 拖拽 | Chromium 在弹窗由 flex 居中切到 fixed 后触发 `lostpointercapture`，手柄收不到后续 `pointermove`，真实鼠标拖不动 | 保留 `setPointerCapture` 同时在 `window` 挂 `pointermove / pointerup / pointercancel / blur` 兜底并有 `buttons===0` 自动结束；复测真实鼠标 1080×929→1220×969、松手 260ms 无漂移 |
| BUG-V32-006 | T1-4 无障碍文案 | 拖拽手柄实际支持 Enter/Space 放大还原，但 `aria-label/title` 未说明 | 补齐「Shift 加速 / Enter 放大或还原」；E2E 11/11 复跑 |
| BUG-V32-007 | T1-5 旧布局冲突 | 旧 `<1240px` 隐藏思考警告、`<1100px` 隐藏上下文危险提示、`has-ctx-warn` 隐藏提示语与 `#genParams`、危险文案固定 236px 省略号，与“完整显示”契约冲突；另有两套 `.composer-foot` 旧规则并存 | 重构底栏 DOM 与 `@media (max-width:1099.98px)` 两行布局，警告条独立换行；`#genParams` 改 sr-only 保留更新与读屏；删除原 1486–1501 行重复 CSS；E2E 9/0，95% 危险与高档思考提示均完整显示 |

> 阶段 1 未发现未关闭的 S1 / S2 缺陷；以上均已在对应 T1 验收记录中逐项复测关闭。

### 4.2 测试工具修正（不混入产品缺陷）

- T1-2：Electron 后台节流导致页内采样只抓到 1 条 → 启动参数加 `--disable-background-timer-throttling` 等并 `Page.bringToFront`；速度断言改数值解析。
- T1-3：长历史用例误用 `latestConv()` 取到刚测会话 → 改 `convById('c_t13_seeded_long')`；真机脚本 `taskkill` 未生效 → 改用 `%SystemRoot%\System32\taskkill.exe` 绝对路径并轮询端口释放。
- T1-4：最大化后脚本仍用旧标题坐标双击 → 每次重读 `#repoModalHead` rect。
- T1-5：`reload` 后注入的 `window.__t15` 丢失 → reload 后重新注入；CDP 对按钮发送 Enter 需带 `text:'\\r'` 的 `keyDown` → 修正后 Space/Enter 均真实触发。
- T1-6：v3.1.2 回归 A7 硬编码 `3.1.3` → 改为读取 `launcher/package.json` 动态版本，避免后续版本升级重复改断言；`npm run smoke` 非隔离 → 新增 `test-smoke-isolated-v32.js`。

---

## 五 版本与文档对账

| 文件 | 更新内容 |
| --- | --- |
| `launcher/package.json` | `version: 3.1.3 → 3.2.0` |
| `launcher/src/renderer/index.html` | 关于面板两处静态占位 `v3.1.3 → v3.2.0`（运行时仍由 `app.getVersion()` 覆盖写入） |
| `launcher/scripts/test-e2e-v312.js` | 新增 `APP_VERSION = require('../package.json').version`，A7 断言与汇总标签动态使用当前版本 |
| `CHANGELOG.md` | 新增 `## [v3.2.0] — 2026-12-24` 条目：思考四档、分段速度、上下文用量条、预览弹窗、底栏/元信息收口、回归质量验证；底部 `[Unreleased]` 改为 `compare/v3.2.0...HEAD` 并新增 `[v3.2.0]` 标签链接 |
| `launcher/README.md` | 当前版本改 `v3.2.0`；设置契约补 `thinkingLevel` 并标注旧 `thinkingMode/reasoningBudget` 兼容项；请求与流式说明补新字段与降级；测试表新增 v3.2 隔离冒烟 / 回归脚本并更新单测项数；文档链接新增 v3.2 验收记录与本报告 |
| 根 `README.md` | Release 徽章与下载链接指向 v3.2.0；新增 v3.2.0 功能、测试与安装包校验；更新动态表新增 v3.2.0 行；保留 v3.1.3 历史校验信息 |
| `launcher/scripts/test-smoke-installed-v32.js` | 新增安装版隔离冒烟脚本：临时 userData + 空模型目录 + 随机 llama/CDP 端口，读取安装版版本/打包态与关于面板并验证完整生命周期 |
| `launcher/docs/v3.2-功能完善任务清单.md` | 回写 T1-6 完成记录、勾选总览与详情、补齐进度总账（含打包与安装版冒烟结果） |

---

## 六 发布判断与下一步

**当前判断：源码、功能与安装验证全部 GO；v3.2.0 已提交 `main`、打 tag 并发布 GitHub Release，`LlamaLauncher-Setup-3.2.0.exe` 可由 Release 下载。**

- **已验证**：T1-1～T1-5 全部验收通过；18/18 回归套件通过；真实 Qwen4 的思考契约、分段速度、上下文估算已在隔离 19931 留档；安装包构建、`/S` 静默覆盖安装、安装版隔离冒烟全部通过；用户真实配置与模型文件零污染。
- **已发布**：2026-12-24 提交 `main`、打 tag `v3.2.0`、推送并发布 GitHub Release（4 个资产：安装包、`SHA256SUMS.txt`、`.blockmap`、`latest.yml`）；v3.1.3 Release 保留。
- **可选补充**：
  1. **GPU 真机回归**：若需在关闭后台大型程序后补跑 `test-e2e-v313.js realSpawn` 与 `test-e2e-v312.js realmodel` / `test-e2e-real-models.js`（均须隔离 19931 与临时 userData），可再安排；本轮以同日 T1-1/T1-2/T1-3 真机证据为准。
  2. **后续版本**：v3.3 技能中心 / 技能导入等任务见 `launcher/docs/v3.2-功能完善任务清单.md` T2 系列。
- **建议**：可直接从 GitHub Release 下载 `LlamaLauncher-Setup-3.2.0.exe` 分发（SHA256 见上）；若需要安装版加载真实模型实测，先关闭后台大型程序再在隔离配置下补跑一轮。

---

## 附：T1-6 原始证据清单

- `qa-results/v3.2/t1-6/regression-summary.json`：18 套件 exit code、耗时、日志路径与末段输出。
- `qa-results/v3.2/t1-6/logs/*.log`：18 个套件完整 stdout/stderr（含 T1-5 9/0、T1-4 11/0、T1-3 9/0、T1-2 7/0、T1-1 10/0、v312 26/0、v313 23/0、单测 105 项断言、正式契约 7/0）。
- `qa-results/v3.2/t1-6/smoke-isolated.json` 与 `smoke/`：隔离冒烟结果、7 张截图（`smoke-idle.png`、`smoke-models.png`、`smoke-agents.png`、`smoke-agent-modal.png`、`smoke-settings.png`、`smoke-running.png`、`smoke-stopped.png`）与 `smoke.report.txt`。
- `qa-results/v3.2/t1-6/packaging/`：`build-3.2.0.log`、`baseline-before-build.json`、`install-verification.json`（安装包大小/哈希、安装后版本、内置 llama 哈希、数据零污染）。
- `qa-results/v3.2/t1-6/install/`：`install-smoke.json`、`installed.report.txt`、7 张 `installed-*.png` 与安装版 CDP 探针结果。
- 阶段 1 专项证据：`qa-results/v3.2/t1-1/` ～ `t1-5/`（Mock/真机结果 JSON、路由器日志、截图）；PoC 证据：`qa-results/v3.2/poc/`。
- 兼容回归原始汇总：`qa-results/v3.1.3/e2e-v313-summary-t16-reg.json`、`e2e-v313-*-t16-reg-*.json`。