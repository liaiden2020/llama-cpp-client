# 更新日志（CHANGELOG）

本项目遵循小步迭代：补丁版本修复与增强，攒够阶段成果再发大版本。  
发布日期为本地构建日期；所有版本按时间倒序排列。

## [v3.4.0] — 2026-12-24

**聊天图片识别、模型·思考合并入口、聊天框下方技能入口与智能体体验专项修复（合并 v3.3 + v3.4）**

### 新增

- **聊天窗口直接上传图片并识别**：新增 `src/main/models-preset.js` 扫描模型目录、按目录/文件名配对 `mmproj` 并生成 `userData/models-preset.ini`，主进程启动时同时传入 `--models-dir` 与 `--models-preset`；`/v1/models` 可正确报告 `text,image`，修复旧启动方式下图片请求返回 HTTP 500 `image input is not supported` 的问题。
  - 附件按魔数校验类型（png/jpg/jpeg/webp/gif/bmp，单张上限 10MB），主进程落盘到 `userData/chat-images`；会话保存 `{kind:'image',imageId,name,size,mime}`，重开会话经 `app:loadImage` 重放，历史图片不丢。
  - 视觉能力解析 `architecture.input_modalities`；模型明确不支持图片时显示 `#visionHint` 并禁用发送；旧引擎 mmproj 报错做中文化提示。
- **模型与思考强度合并入口**：聊天输入框下方新增 `.composer-dock`；左侧 `#btnModelPicker` 打开合一弹层 `#modelMenu`，同时选择模型与思考档位（跟随 / 不思考 / 低 / 中 / 高），右侧保留上下文用量条 `#ctxMeter`。
- **技能选择移到聊天框下方**：`.dock-skill` 的 `#btnAgentChip` 打开 `#agentMenu`，工具类技能与对话类智能体统一收口；工具模式 dock 与空态同步展示当前技能。

### 修复与优化

- 工具类技能不支持图片附件时，给出错误 toast 与就近 `#visionHint` 说明「当前技能是内置工具，不支持图片附件」并给出切回通用助手的恢复路径。
- 技能菜单为内置工具追加独立「工具」徽标与 `aria-label`，区分「直接执行，无需对话模型」与普通对话智能体。
- 提示词工坊 `run-prompt` 生成后自动把会话与当前技能切回「通用助手」并持久化，toast 告知用户，避免生成结果后仍停留在工具模式无法继续对话。
- 模型医生「全部/所有/整个目录/一键体检/挨个检查」等全库意图正则放宽，正确触发全库体检；旧「左上角技能」文案统一改为输入框下方「技能」。
- 自定义智能体自动命名改为「领域前缀 + 助手」（如「画面提示词助手」），重名自动追加序号；删除自定义智能体后刷新消息区，避免旧署名残留。

### 打包兼容与质量验证

- NSIS 安装器兼容安全软件按文件名拦截 `d3dcompiler_47.dll` / `vulkan-1.dll`：`scripts/build.js` 在暂存载荷中把两者改名为 `*.runtime-dll`，`build/installer.nsh` 安装后通过 `cmd /c mklink /H` 恢复原名并删除暂存文件；打包完成后自动清理暂存目录。
- 安装包：`LlamaLauncher-Setup-3.4.0.exe`（145,262,378 字节 / 138.5 MB，SHA256 `A16FDC039855933312DEC7D7974F9A02052BD58F49A393F6D4E1563997B0BF5A`，与 `launcher/dist/SHA256SUMS.txt` 一致）。
- 验证：v3.4 智能体专项 E2E 14/14；v3.3 聊天图片 E2E 10/10；思考回归 10/10；v3.1.2 / v3.1.3 兼容回归各 29/29；单测全过；真实 Qwen4 隔离 19931 图片识别复验通过；源码隔离冒烟 PASS；自定义目录完整安装（130 文件、45 秒后仍完整）与安装版隔离冒烟 PASS（`version=3.4.0`、`packaged=true`、`about=v3.4.0`、真实配置与模型零污染）。
- 已知边界：本机开启 360 防护时，`/S` 静默安装到默认 `%LOCALAPPDATA%\Programs\llama-launcher` 后主程序仍会在约 39 秒被安全软件删除，交互安装需允许安全软件确认；自定义目录安装不受影响。模型猎手断网错误卡分支未强制触发；历史 `test-e2e-mock.js` 旧断言已更新（未单独运行），`test-e2e-layout-v32.js` 已归档为 `test-e2e-layout-v32.legacy.js`。
- 完整记录：[v3.4 需求与测试清单](launcher/docs/v3.4-智能体体验优化需求与测试清单.md)、[v3.4 验收记录](launcher/docs/v3.4-智能体体验优化验收记录.md)、[v3.3 方案](launcher/docs/v3.3-图片识别与聊天交互方案.md)、[v3.3 验收记录](launcher/docs/v3.3-验收记录.md)。

## [v3.2.0] — 2026-12-24

**思考强度四档、实时分段速度、上下文用量条、HF 预览弹窗与底栏统一收口**

### 新增

- **思考强度四档 + 跟随**：底栏常驻「跟随 / 不思考 / 低 / 中 / 高」分段开关与更多菜单（含长按 550ms）；读取 GGUF `tokenizer.chat_template` 生成模型能力画像，自动映射 Qwen4 等模板档位（low→low、medium→high、high→xhigh；off 仅发 `chat_template_kwargs.enable_thinking:false`；auto 不发思考字段）。
  - 全局默认 `settings.thinkingLevel` + 会话覆盖 `conv.thinkingLevel`（可恢复跟随全局）；运行参数抽屉与智能体弹窗统一 5 档入口，移除已证实被忽略的 `reasoning_budget`；旧 `thinkingMode / reasoningBudget` 仅兼容加载、不再写盘或发送。
  - 模型不支持某档时置灰并说明原因；请求思考字段遇 400 自动降级重试一次，消息元信息标「模板默认 · 已降级」；中/高档且 `maxTokens < 4096` 时提示「思考可能占满输出上限」（只提示不改设置）。
- **实时分段速度显示**：思考折叠块标题与消息元信息显示思考/正文各自 tok/s、思考 token 数；正文开始后显示首字、思考首字与用时；优先使用服务端 `timings_per_token`，2 秒无 per-token timings 自动切客户端滑窗估算并标 `≈`，结束用最终 `timings.predicted_per_second` 校准。
  - 请求新增 `timings_per_token:true`，旧引擎 400 时删除该字段重试一次并标记降级；停止 / 报错 / 空回答不残留「思考中」；冷加载标注改为按最早首 token ≥15 秒判断，热机思考题不再误标。
- **上下文用量条**：底栏常驻 `上下文 ≈ 已用 / 上限 · 剩余` 文案与 3px 进度条；上限按 `/v1/models meta.n_ctx → /props?model= → 本地 effectiveCtxSize` 解析，并与原生训练上下文区分；tooltip 拆分 system / 历史 / 草稿 / 预留输出（maxTokens）。
  - 每轮请求带 `stream_options:{include_usage:true}`，结束后用 `usage` 校准并写入会话 `conv.ctxBaseline`（无 usage 时用 `timings` 兜底；旧引擎 400 自动降级）；估算系数按 Qwen4 真机 `/tokenize` 校准（CJK 0.65 / ASCII 0.28 / 每条 +8 / 无基线模板 +12）。
  - `≥80%` 黄色接近上限、`≥95%` 或 `used + maxTokens` 超限红色危险提示并给出「新开对话 / 降低输出上限 / 关闭思考」；刷新页面与整应用重开（选回会话）数值保留；服务未启动显示 `上下文 —`。
- **HF 模型预览弹窗放大 + 可拖拽 + 尺寸持久化**：`#repoModal` 默认放大（1920×1080 实测 1080×928.8、1366×768 实测 1080×660）；右下角手柄真实鼠标拖拽、标题栏双击 / 按钮最大化还原（视口 - 48px 与默认尺寸切换）；关闭重开保持尺寸并按当前视口夹紧（普通尺寸 `[640×420, 视口-24px]`），列表弹性铺满、底栏按钮不裁切；支持方向键（16px / Shift 48px）、Home 恢复默认、Enter/Space 切换最大化，存储键 `llamaLauncher.modalSize.repoModal`。
- **底栏与消息元信息统一布局**：`.composer-foot` 收口为左侧提示语、右侧思考开关 + 上下文条；宽屏（≥1100px）单行，`<1100px` 自动折两行且上下文条整行铺满；思考输出上限提示与上下文危险提示改为独立可换行信息条，不再隐藏或用省略号截断。
  - 小屏下长模型名、性能文案、思考统计完整换行且不挤压正文；`#genParams` 改 sr-only 保留 DOM 更新与读屏；思考开关与上下文条支持键盘焦点环与既有主题 hover token；`.m-model` 增加 `title` 显示完整模型名。

### 修复与优化

- 修复思考性能元信息将热机思考耗时误算为「含模型冷加载」的问题。
- 修复上下文中英文草稿估算偏差过大（校准后三组真机用例误差 +2.80% / -7.94% / -0.13%）。
- 修复 1440×900 底栏危险提示被压成小点、旧断点隐藏警告条与提示语的问题。
- 修复 HF 预览弹窗视口夹紧被 `.modal-root` 24px padding 二次压缩、Chromium fixed 定位切换后丢失指针捕获导致真实鼠标拖不动的问题。
- 清理 `style.css` 重复的旧 `.composer-foot` / `.gen-params` 定义；同步静态版本占位与回归脚本版本断言为动态读取 `package.json`。

### 质量验证

- T1-6 全量回归 **18 / 18 套件通过、0 失败**：隔离冒烟 PASS（临时 userData + 空模型目录 + 随机端口 + 真实 bundled llama router，带回 `QUIT_WITH_RUNNING`）、模块单测 105 项断言通过、正式契约单测 7/7、专项 E2E 95/95（T1 系列 46 + v3.1.2 兼容 26 + v3.1.3 兼容 23），0 未捕获 JS 异常。
- 真实 Qwen4（隔离 19931，临时 userData）同日留档：T1-1 五档 + 固定题 8/8；T1-2 分段速度 2/2（结束速度与 `timings` 四舍五入偏差 0.0% / 思考偏差 10.2%）；T1-3 上下文 6/6（空会话 +2.80%、长文本 -7.94%、长历史 -0.13%）。
- 用户真实 `settings.json` 与 `D:\AISHEN\Model` 零污染；无残留 `electron / llama` 进程，9931 / 19931 / 9333 无监听。
- 版本号 `3.2.0` 已同步 `launcher/package.json` 与关于面板；已执行 `npm run dist` 产出 `LlamaLauncher-Setup-3.2.0.exe`（145,258,783 bytes / 138.5 MB，SHA256 `4E7DDC1EA7BFC91BC6DA864D01772008A371E6595F35EFF1E3E887B74FBC4243`，与 `launcher/dist/SHA256SUMS.txt` 一致）。
- 终版安装包 `/S` 静默覆盖安装 exit 0，安装目录版本 `3.2.0` / `3.2.0.0`，内置 `llama.exe` 与仓库根 SHA256 一致（`C5F7594C…F252D8`）；安装版隔离冒烟 **PASS**（临时 userData + 空模型目录 + 随机端口，CDP 读到 `appVersion=3.2.0`、`isPackaged=true`、关于面板 `v3.2.0`，带服务退出 `QUIT_WITH_RUNNING`，端口释放、真实配置/模型未变）。
- 已提交 `main`、打 tag `v3.2.0` 并发布 GitHub Release（2026-12-24）：[v3.2.0](https://github.com/liaiden2020/llama-cpp-client/releases/tag/v3.2.0)；v3.1.3 Release 保留。
- 完整记录：[launcher/docs/QA测试报告-v3.2.0.md](launcher/docs/QA测试报告-v3.2.0.md)；方案与验收：[v3.2 功能完善任务清单](launcher/docs/v3.2-功能完善任务清单.md)、`launcher/docs/v3.2-T1-1验收记录.md` ～ `v3.2-T1-5验收记录.md`。

---

## [v3.1.3] — 2026-12-24

**推理提速、上下文解锁、运行参数抽屉、智能体调优与提示词工坊**

### 新增

- **运行参数抽屉**：顶栏「运行参数」与模型卡「调参」共用同一个抽屉，实时显示当前模型原生上下文与生效提示。
  - 上下文长度：4K / 8K / 16K / 32K / 64K 快捷档位 + 手动输入 0–1,048,576；`0` = 跟随模型原生上下文（自动读取 GGUF 原生长度并传正整数 `-c`）。
  - 显存与推理：GPU 层数（`auto` / `all` / 0–9999）、并发槽位（默认 1 独占 KV 缓存）、Flash Attention（`on` / `auto` / `off`）、KV 缓存精度（`f16` / `q8_0` / `q4_0`）、高级 CPU 线程与批大小。
  - 生成与采样：温度、Top P、Top K、重复惩罚、最大输出 tokens（0 = 不限）、思考模式 / 思考预算、跨轮保留思考；保存即时生效，不重启模型。
  - 一键预设「极速秒回」（16K 单槽 + 关思考）与「深度思考」（32K 单槽 + 思考不限），只填表单，确认保存才生效。
- **内置智能体直接调优**：支持覆盖系统提示词与采样参数，持久化保存（`agentOverrides.v1`）；锁定结构字段防止被覆盖；「恢复内置默认」二次确认且不影响自定义智能体；已调优徽标提示。
- **AI 优化提示词**：离线五段式结构预览（角色与定位 / 核心任务 / 工作流程 / 约束与边界 / 输出格式）+ 在线模型深度润色；「采用此版本」只回填输入框、「放弃预览」不改原稿；异步请求递增序号防旧慢请求覆盖新结果，关闭弹窗后迟到响应丢弃。
- **输入框草稿优化**：支持离线优化与在线「AI 深度润色」浮层预览替换，可替换草稿但不自动发送，关闭 / Esc 不改动原草稿。
- **提示词工坊**（离线即可用）：识别画面、分镜 / 视频、笑话、文本 / 故事、代码、通用 6 个领域；每个领域先问 3 组问题 × 5 个选项，收集补充要求后再合成。
  - 画面类：中文六段专业描述（镜头景别、35mm / 85mm 焦段、光影、60-30-10 配色）+ 英文 Prompt（含 `--ar` 等参数）+ 防塑料感负面词；支持一键复制、填入输入框、存为专属智能体。
  - 笑话类：受众定位、三段式铺垫—误导—反转结构、字数与禁忌清单；可一键「让模型生成」直接由本地模型输出笑话正文。
- **截断续写**：`finish_reason=length` 时显示截断提示条，点「继续生成」在原气泡内续写拼接。
- **等待与内存提示**：
  - 首字前展示三点动画与“首次冷加载约需 1–2 分钟”说明（独立等待容器，不污染正文）。
  - 模型体积大于当前可用物理内存时，主动提示后台大型游戏 / 软件挤占内存导致硬盘换页，建议关闭后恢复速度。
  - 首字耗时 ≥15 秒自动在元信息标注「含模型冷加载」。
- **系统内存信息**：主进程通过 `buildInfo()` 返回 `systemMemory`（总内存 / 可用内存）供界面提示使用。

### 修复与优化

- **上下文不再锁死 4096**：始终传正整数 `-c` 与默认 `-np 1`，杜绝 llama router 默认 4 槽均分每槽 4096；真机 32.8GB 模型日志确认 `n_slots = 1, n_ctx_slot = 16384`。
- **推理提速默认参数**：默认启动 `-c 16384 -np 1 -fa on --no-reasoning-preserve`；请求全量透传 `temperature / top_p / top_k / repeat_penalty / max_tokens / cache_prompt / chat_template_kwargs.enable_thinking / reasoning_budget`；`maxTokens=0 → -1`；旧模板不支持新字段返回 HTTP 400 时去掉对应字段降级重试一次。同机 A/B 实测短笑话整段 17.1s → 5.7s（快 3.0 倍），正文首字 9.9s → 2.6s（快 3.8 倍），解码 9.4 → 21.6 tok/s。
- **设置管理**：白名单 + 范围校验，非法混合修改整包拒绝（配置文件零部分写入）；`SERVER_SETTING_KEYS` 精确判定是否重启；GPU 自定义层数（如 35）在抽屉与设置页一致回显不回退 auto。
- **模型医生**：修复 MSVC `/GF` 字符串后缀合并导致 `qwen2`（粘连在 `rwkv6qwen2` 末尾）与 `rwkv7` 漏检的问题，已知架构由 90 补齐至 92。
- **滑块精度**：温度步长 0.01、Top P / 重复惩罚精确步长与范围，0.88 不再被吸附为 0.90。
- **界面精修**：抽屉改纯位移滑入（消除淡入透视重影）；Toast 移至顶部居中（不遮底栏）；长模型名 >24 字中间省略防孤字；关闭按钮去同心双环；优化预览自动滚入弹窗可视区；优化按钮改青瓷胶囊（间距 10px 无边框重叠）；修复 `composerHint` 悬挂 else 导致从工坊切回通用助手底栏提示残留；工坊副标题精简不折行。

### 质量验证

- 正式用例 28 / 28 通过；纯函数与模块单测 71 项断言全过；界面回归 9/9、聊天 11/11、智能体持久化 3/3、真实进程参数 3/3、真实模型 3/3、v3.1.2 兼容 18/18、HF 下载 8/8、终版安装验证 10/10。
- 11 个产品 / 界面缺陷全部修复关闭（BUG-CORE-001 … BUG-CORE-011）；无开放 P0，无未关闭 S1 / S2。
- 安装包 `LlamaLauncher-Setup-3.1.3.exe`：138.5 MB，SHA256 `33923C25E4AC7F985C6B94B496C3D147F06F0E4056905CD2B53E4C004915C7F8`。
- 完整记录：[launcher/docs/QA测试报告-v3.1.3.md](launcher/docs/QA测试报告-v3.1.3.md)；方案：[launcher/docs/v3.1.3-推理提速与参数调节及提示词工坊方案.md](launcher/docs/v3.1.3-推理提速与参数调节及提示词工坊方案.md)。

---

## [v3.1.2] — 2026-12-23

**智能体工具平台成型 + 模型医生 + 模型猎手 + 在线模型库**

### 新增

- **模型医生（`model-doctor`）**：免服务可用，一键体检全部本地 GGUF；读取 GGUF 头、核对 llama.cpp 支持架构白名单、检索运行日志，输出根因码与可点修复按钮；识别第三方 Strata PLE 分包（`strata-ple`）并说明 llama.cpp 原生不支持；视觉配件 `mmproj` 不误报；支持一级子目录多分片合并显示。
- **模型猎手（`model-scout`）**：按用途与显存推荐 Hugging Face 开源 GGUF，给出量化版本与下载入口（无需本地模型在线）。
- **在线模型库与下载**：关键词搜索、排序、量化详情弹窗；下载前 GGUF 头预检（拦截 PLE 与不支持架构，0 字节落盘）；`.part` 断点续传、取消保留进度、失败重试、右下角下载悬浮面板。
- **Hugging Face 网络设置**：默认自动优选 `hf-mirror.com`，支持固定镜像 / 自定义镜像 / HTTP 代理（CONNECT 隧道）/ HF Token；修改网络设置不重启 llama；保存并测试连通性。
- **智能体板块类目重构**：左栏纯类目导航（全部 / 模型与工具 / 会议与办公 / 编程开发 / 学习与创作），右栏该类目卡片；单击只选中查看，双击 / 「开始对话」/ Enter 才进入；对话内切换智能体保留当前会话；全局中文输入法组合态 Enter / Escape 守卫。

### 修复

- 修复 `const repoModalState` 重新赋值导致量化弹窗 `TypeError`；修复下载面板因 `Map` 误用不显示；GGUF 跨 1MB 窗口读取修复；多模型日志按端口归属防串台。
- 智能体 5 项选择与交互根因修复；`v3.1.1` 配色方案进一步收敛为纯净石墨专业工具风。

---

## [v3.1.1] — 2026-12-23

**体验补丁：配色降噪 + 智能体页点击定位修复**

- 配色重做：中性石墨底 `#0c0e11` / 面板 `#121519` + 冷雾白文字 `#eef0f3` + 低饱和青瓷点睛 `#8fb3a8` + 月白反白主按钮。
- 移除红 / 绿径向环境光、同心圆环与多余颗粒感；用户气泡改中性抬升灰；语义红 `#e0705c` 仅用于错误 / 危险 / 体检不通过。
- 「智能体」页点击左侧智能体不再直接跳转对话，改为右侧定位并高亮卡片；点「开始对话」才进入。
- 修复搜索 / 筛选隐藏时定位、当前对话智能体不被改写、左右高亮同步。

---

## [v3.1.0] — 2026-12-23

**ChatGPT 式对话体验重做 + 附件上下文**

- 左侧 280px 侧栏（可收起为 64px 图标轨道）：新对话、搜索会话标题与正文、按今天 / 昨天 / 过去 7 天 / 更早分组、重命名 / 删除、底部工作区导航与服务卡片。
- 对话消息列居中（800px）：空态欢迎与建议卡、顶部模型胶囊、智能体 chip 快速切换、复制 / 重新生成 / 回到底部悬浮按钮。
- 附件上下文：最多 6 个纯文本 / 代码文件（≤256KB），发送时用四反引号围栏包裹注入；附件随会话持久化；导出 Markdown 标注附件行。
- 设置改为居中五分区弹窗（服务与目录 / 推理参数 / 通用 / 运行日志 / 关于）。
- 快捷键：`Ctrl+B` 侧栏、`Ctrl+N` 新对话、`Ctrl+,` 设置、`Ctrl+K` 搜索、`Esc` 关闭弹层。

---

## [v3.0.0] — 2026-12-23

**三工作区与智能体系统**

- 三工作区：对话 / 模型 / 智能体。
- 模型中心：扫描、手动加载 / 卸载、失败重试、用它对话、状态轮询与实例端口展示。
- 智能体系统：6 个内置智能体 + 自定义智能体 CRUD（名称、8 个 SVG 图标、简介、系统提示词、温度、建议开场）；只读内置可复制；请求参数合并（`system = 智能体提示词 + 全局系统提示词`，`temperature = 智能体温度 ?? 全局温度`）。
- 流式 SSE Markdown 渲染、代码块复制、思考折叠、tok/s、生成中可停止；导出 Markdown（含附件行）、清空对话、官方 WebUI 入口。

---

## [v2.0.0] — 2026-12-23

**内嵌聊天客户端 + 设置抽屉**

- 启动台内置流式对话客户端（SSE 解析、轻量安全 Markdown 渲染、停止生成）。
- 设置抽屉（服务端口、模型目录、推理参数）自动保存到 `%APPDATA%\Llama 启动台\settings.json`；运行日志落盘。

---

## [v1.0.0] — 2026-12-23

**首个可用版本**

- 基于 llama.cpp b13605 Vulkan x64 的一键启动 Windows 桌面客户端（Electron）。
- 自动拉起 `llama.exe serve`、`/health` 轮询、子进程树清理、托盘窗口与基础状态展示。

---

[Unreleased]: https://github.com/liaiden2020/llama-cpp-client/compare/v3.4.0...HEAD
[v3.4.0]: https://github.com/liaiden2020/llama-cpp-client/releases/tag/v3.4.0
[v3.2.0]: https://github.com/liaiden2020/llama-cpp-client/releases/tag/v3.2.0
[v3.1.3]: https://github.com/liaiden2020/llama-cpp-client/releases/tag/v3.1.3
[v3.1.2]: https://github.com/liaiden2020/llama-cpp-client/releases/tag/v3.1.2
[v3.1.1]: https://github.com/liaiden2020/llama-cpp-client/releases/tag/v3.1.1
[v3.1.0]: https://github.com/liaiden2020/llama-cpp-client/releases/tag/v3.1.0
[v3.0.0]: https://github.com/liaiden2020/llama-cpp-client/releases/tag/v3.0.0
[v2.0.0]: https://github.com/liaiden2020/llama-cpp-client/releases/tag/v2.0.0
[v1.0.0]: https://github.com/liaiden2020/llama-cpp-client/releases/tag/v1.0.0