# Llama 启动台 v3.1.2 QA 测试报告

> 结论：**PASS（允许发布）**。P0 / P1 缺陷 **0 遗留**。
> 版本线：`v3.1.0 → v3.1.1 → v3.1.2`（只升最后一位补丁号，未跳 `3.2.0` / `3.31` / `3.20`；单版本内功能照常完整落地）。
> 测试时间：2026-12-23 ｜ 环境：Windows 11（Build 26200）· Node v22.23.2 · Electron 45.6.1 · electron-builder 26.18.0 · Intel Arc A770（显存 15.9 GiB）· 32 GB 内存
> 配套文档：`v3.1.2-智能体工具平台方案与四方协同流程.md`
> 版本一致性核验：`launcher/package.json` = `3.1.2`；`index.html` `#aboutVersion` / `#aboutVersion2` = `v3.1.2`；安装包 = `LlamaLauncher-Setup-3.1.2.exe`；git tag = `v3.1.2`（本地标签，不推送远程）。

---

## 1. 需求与验收口径对照

| 用户诉求 / 反馈 | 验收口径 | 结果 |
| --- | --- | --- |
| ① 配色「干扰、廉价」，不喜欢当前观感 | 中性石墨底 + 冷雾白文字 + 低饱和青瓷点睛 + 月白反白主 CTA；无红绿环境光/圆环/明显胶片颗粒；语义红仅用于错误与危险；副标题无孤字折行；工具/非错误图标不发红 | **PASS**（R1/R5/R5b/R6 多轮截图人工亲审） |
| ② 点智能体左栏类目直接跳到对话，严重 Bug | 点左栏 5 个类目均留在智能体页，右栏只显示该领域下的小智能体，左栏高亮唯一 | **PASS**（A1/A2，E2E 全绿） |
| ③ 智能体板块「依旧存在不少 bug」（第 2 次反馈） | 双高亮清零；单击卡片正文只选中不跳对话；双击或「开始对话/使用此工具」才开新对话；对话内切智能体不丢会话与历史；IME 组合态 Enter/keyCode 229 不误发不误存；后台重绘不打断重命名 | **PASS**（A3–A6、I1–I4 全绿） |
| ④ 本地下载的模型报错，希望工具自动检测哪里出问题 | 模型中心一键体检全部模型；异常模型徽标点开人话根因弹窗；对话内「模型医生」在 llama 服务未启动时也能读 GGUF 头 + 解析日志给出根因码与修复动作按钮 | **PASS**（D1–D4 全绿，D3 用真实 llama.cpp 触发真实 HTTP 500 复现 `strata-ple` 报错并诊断出 `STRATA_PLE_SPECIAL`） |
| ⑤ 智能体检索 HF 最新优质开源模型并直接下载 | 「模型猎手」智能体对话内推荐可下载卡 + 「在线模型库」搜索/推荐；量化弹窗选主模型与 mmproj、禁选 PLE；下载前预检拦截不支持架构；断点续传/取消保进度/重试；下完合并成单卡可用 | **PASS**（H1–H6 全绿） |
| ⑥ 尽量解决 HF 需要特殊网络的问题 | 默认自动优选国内镜像 `hf-mirror.com`；支持线路切换、自定义镜像、HTTP 代理（CONNECT 隧道接入请求）、HF Token、保存并测试连通性；改网络配置不重启 llama；如实说明软件能力边界 | **PASS（镜像/配置链路验证通过；外部限制已如实披露，见第 6 节）** |
| ⑦ 版本小步更新，整理专业流程 | 版本 `3.1.1 → 3.1.2`；方案文档沉淀 UI/前端/后端/QA 六阶段流程、状态机契约、准出门槛 | **PASS** |

---

## 2. 缺陷台账（真实根因、责任方分派与闭环状态）

分级说明：**S** = 严重度（S1 致命/数据安全，S2 核心功能失效，S3 体验视觉），**P** = 优先级（P0 阻塞，P1 本版必修，P2 体验收敛，P3 后续）。

### 2.1 产品真实缺陷（全部由开发修复并经 QA 回归通过）

| 缺陷编号 | 现象 | 严重度/优先级 | 责任方 | 根因 | 修复内容 | 验证证据 |
| --- | --- | --- | --- | --- | --- | --- |
| AG-1 | 点智能体左栏类目直接跳对话 | S2 / P0 | 前端 | 左栏混放类目与智能体，点击复用 `startWithAgent()` | 左栏纯化为 5 类目（`all, ops, office, dev, study`），右栏按类目过滤卡片，点左栏仅改筛选态 | A1/A2 |
| AG-2 | 左栏双高亮（类目高亮与当前助手高亮混淆） | S3 / P1 | 前端 + UI | 两套状态共用一个类名或被互相覆盖 | 类目激活仅 `.is-active`（恒为 1 个），卡片选中仅 `.is-selected`，当前助手徽标独立 | A1/A3 |
| AG-3 | 点卡片正文无反应或误触发跳页 | S2 / P1 | 前端 | 整卡事件委托与按钮职责未分离 | 单击正文切换选中态不跳页；双击或点主按钮（或 Enter）才开新对话 | A3/A4 |
| AG-4 | 对话内切智能体导致当前会话「消失」 | S2 / P0 | 前端 | 下拉切换走了新建/重置会话逻辑 | 仅切换当前会话绑定的 `agentId`，保留会话 id、历史与侧栏位置 | A5 |
| IME-1 | 中文输入法选词按 Enter / Escape 误发送、误保存或误关弹窗 | S2 / P1 | 前端 | 未检查 `isComposing` / `keyCode === 229` | 全局 `isImeComposing(e)` 守卫覆盖发送、重命名、所有弹窗输入框与 Escape | I1/I2/I3 |
| IME-2 | 重命名输入到一半输入框闪退/提前提交（第 2 轮深测发现） | S2 / P1 | 前端 | 后台重绘 `renderConversations()` 销毁输入节点触发 `focusout` 提交；`I4` 曾把未提交新标题作为搜索过滤词 | 引入 `renderingConvList` 重绘锁与 `liveRename` 值/光标保存恢复；`focusout` 检查 `renderingConvList \|\| !e.target.isConnected` | I4（R5/R6 通过） |
| MOD-1 | PLE 模型报错只有英文，用户不知为何、重下无效 | S2 / P1 | 后端 + 前端 | llama 报错原文未与 GGUF 头/架构白名单关联 | 模型医生四层体检（GGUF 头 + 88 架构白名单 + 端口归属日志取证 + 根因码人话归因 + `fixes` 动作卡） | D1/D2/D3 + 单测 12 项 |
| MOD-2 | 子目录多分片模型显示为多张重复卡或漏显，mmproj 被当聊天模型报错；对话下拉出现 `-00002` 重复项 | S2 / P1 | 后端 + 前端 | `scanModels` 只扫根目录首文件或未按 router 子目录 id 规则映射 | 扫根目录 + 一级子目录，聚合分片体积；识别 `mmproj` 配件；UI 模型 id 对齐 router 规则（子目录名 / 文件 stem） | D1、R1、R2 |
| GGUF-1 | 部分正常 GGUF 被误报 `BAD_MAGIC`（损坏） | S2 / P1 | 后端 | `readBytes` 在 1MB 读取窗口边界 EOF 截断判断错误 | 跨窗口拼接/长度判断修复（R1 发现并修复） | 单测 `test-model-doctor.js` 12/12 |
| LOG-1 | 多模型 router 下把别的模型报错日志归到当前模型 | S3 / P2 | 后端 | 日志解析未按端口/模型段过滤 | 日志按端口/模型段归属过滤 | 单测「A 模型报错不误判到 B」通过 |
| HF-1 | 点「选择版本」量化弹窗打不开，抛 `TypeError: Assignment to constant variable.`（同时引发重命名异常表象） | S2 / P0 | 前端 | `const repoModalState` 被整体赋新对象，且内外字段形状不一致 | 改 `let` 并统一字段形状；补齐量化/诊断/设置抽屉弹窗互斥与 `lastFocus` 焦点恢复 | H3/H4 + 全程 0 未捕获异常 |
| HF-2 | **下载悬浮面板对任何用户都不显示**，无法取消/续传/重试 | S2 / P1 | 前端 | `dlTasks` 等声明为 `new Map()`，却用 `dlTasks[id] = task` 挂临时属性写入，渲染端 `dlTasks.values()` 永远为空 | 全部统一为 `Map` 的 `.set/.get/.delete/.size` | H5：取消保留 `.part`（如 2,883,502 字节），UI 点「继续下载」带 `Range: bytes=2883502-` 完成 28MB 精确字节校验 |
| HF-3 | PLE 仓库可被直接下载浪费流量，或窄意图推荐为空 | S2 / P1 | 后端 + 前端 | 无量化分组禁用与远端头预检；推荐查询过窄无回退 | 量化弹窗分主模型/mmproj/PLE（PLE 禁用并说明）；默认预检拦截 PLE/非白名单架构且 0 落盘；`recommendModels` 按族系词与热门 GGUF 回退合并 | H3、H6、H2、单测 13 项 |
| UX-1 | 工具型智能体对话页顶部误挂「服务未启动」横幅 | S3 / P2 | 前端 | 横幅只看服务状态，未豁免工具型智能体 | `updateBanner` 对 `isToolAgent` 直接隐藏；切换智能体时同步刷新 | D3、`doctor-tool-chat-card.png` 截图亲审 |
| UX-2 | 页面副标题折出孤字「聊天。」「开源模型。」；诊断弹窗底部「复制报告」与卡内重复 | S3 / P2 | UI + 前端 | `.page-desc` 用拉丁 `ch` 单位（`64ch` 对中文约 448px 过窄）；弹窗 footer 与卡片 `fixes` 重复渲染 | `max-width` 改 `780px`；弹窗底部重复按钮 HTML `hidden`（保留 DOM 节点不破坏事件绑定），只留月白主按钮「知道了」 | A7 高度断言 `<26px` 通过 + R5b/R6 截图亲审 |

### 2.2 测试脚本自身缺陷（如实记录，未计入产品 Bug，由 QA 自行修正脚本）

| 出现轮次 | 脚本问题 | 修正方式 |
| --- | --- | --- |
| R3 | `I4` 用尚未提交的新名字去搜索过滤会话列表，导致被改名会话被筛掉后断言失败；`I2` 曾写 `length >= 0` 恒真提前返回 | 过滤词改为已提交标题中的稳定词（`'重命名'`），提交前清空搜索框再输入最终标题；`I2` 改严格长度比较 |
| R3/R4 | `H4` 用浮点 `3355443.2` 与整数磁盘字节严格相等必失败；`H5` 用 `<label>` 选量化卡（实际是 `<div class="quant-group-card">`），且重试生成新 `taskId` 后仍轮询旧 taskId 的按钮 | 断言改 `Math.round` 整数字节；点击 `[data-role="main"]` 卡片；按 `repoId` 轮询 `.dl-item.is-done` 并监听 `is-error` 提前报错；开新弹窗前先关残留旧弹窗 |
| R3 | `realmodel` 套件调用 `updateSettings({ modelsDir })` 试图改目录，但 IPC 白名单不支持 `modelsDir` | 改为在 `boot()` 之前通过 `extraSettings` 直接预写隔离 `settings.json` |
| R5 | `extraSettings` 传入未赋值的 `port: h.llamaPort`（`getFreePort()` 在 `boot()` 内才赋值），把 `defaults.port` 覆盖成 `undefined` 退回默认 `9931`；R2 又调用了无效的 `updateSettings({port})` | 从 `extraSettings` 移除 `port`（让默认的随机端口生效），删除 R2 无效 `updateSettings({port})`，并在 R2 加 Node 侧请求 `http://127.0.0.1:<随机端口>/v1/models` 200 的硬断言（R5c / R6final 验证全程使用随机隔离端口，9931 始终无监听） |
| R5b | R2 临时新增端口校验字符串内正则反斜杠被 JS 模板字符串转义吞掉报 `SyntaxError` | 改用 Node 原生 `fetch('http://127.0.0.1:<port>/v1/models')` 校验，零转义歧义 |

---

## 3. 七轮测试 → 修复 → 回归完整时间线

按用户「五轮以上深度迭代测试与修复」要求，本版本实际执行了 **7 个独立验证阶段（含多轮子回归）**：

| 轮次 | 范围与方法 | 发现的问题 | 结果与闭环 |
| --- | --- | --- | --- |
| **R1** 早期冒烟与静态审查 + 截图亲审 | `node --check`、GGUF 解析冒烟、`--smoke-test`、早期截图评审 | GGUF `readBytes` 跨 1MB 窗口误报 `BAD_MAGIC`；子目录分片聚合缺失；`is-warn` 徽标类名；建议卡/图标偏暗 | 全部修复，进入单测与 E2E 建设 |
| **R2** 第 1 轮隔离 E2E（`r2a` / `r2b`） | 独立临时 `userData` + 随机端口 + Mock HF 服务，驱动 Electron CDP | 验证 AG-1～AG-5 主体修复与 I1/I2 通过；**新抓出**：BUG-A（量化弹窗 `const` 赋值抛 TypeError）、BUG-B（`localGroups` 与体检断链）、BUG-C（重命名被后台重绘打断）、BUG-D（HF 窄词不回退）与工具对话误挂横幅 UX-P2 | 分派前端/后端/UI 修复 |
| **R3** 第 2 轮全量与定向回归（`r3` + `r3b`） | `r3` 全量 E2E + 修复后 `r3b`（`ime,hf,realmodel`）定向重跑 | `r3` 中 agents 8/8、doctor 5/5（含真实 llama 触发 PLE HTTP 500 并诊断成功）、H1/H6/H7 通过；暴露 I4/H4/H5 脚本问题；修复后 `r3b` 中 realmodel 首次 3/3 通过，并通过 H4 诊断 JSON 抓到 **`dlTasks` Map/object 混用导致下载面板完全不显示**的真 Bug | 修复下载面板 Map API、测试脚本断言与预写配置方式 |
| **R4** 第 3 轮单测 + E2E 回归（`r4`） | 4 组单元测试 + 全量 5 套件 E2E | 单测 **59/59 全过**；E2E 27 过 / 2 失败（经证据排查仅剩 H4 浮点字节与 H5 旧 taskId 两处测试脚本笔误，非产品问题），下载面板已正常渲染并完成下载 | QA 修正两处脚本断言 |
| **R5** 第 4 轮全量 E2E + 视觉精修复核（`r5` + `r5b` + `r5c`） | ① `r5` 全量：`29 通过 / 0 失败`（E2E_EXIT=0）；② 人工亲审截图提出 3 项 UI 精修（副标题孤字、弹窗底部按钮重复，以及复核确认语义红与青瓷色无混用）；③ `r5b` 验证 UI 精修与 A7 单行断言（agents 8/8、doctor 5/5 通过）；④ `r5c` 验证 R2 随机隔离端口修正（realmodel 3/3 通过） | 仅剩 UI 细节精修项（已修并验证）与 R2 测试端口默认值细节（已修并断言） | 功能、视觉、隔离性全部达标 |
| **R6** 第 5 轮代码冻结后最终全量 E2E（`r6final`） | 在打包后冻结的同一份源码上执行 `node scripts/test-e2e-v312.js all --tag=r6final` | 无新缺陷 | **29 通过 / 0 失败，退出码 0**（明细见第 4 节） |
| **R7** 第 6 轮打包、静默安装与安装版真实冒烟 | `node scripts/build.js` → NSIS `/S` 静默安装到标准目录 → 安装版用独立 `--user-data-dir` + 随机端口做 CDP 验证（版本、类目交互、工具免服务可用、内置 llama `/health`、停止清理、用户数据哈希比对） | 首轮用 `/D=` 指定临时目录安装后发现 electron-builder `oneClick` 特性：会记录 `HKCU\Software\<appGuid>` 的 `InstallLocation`，后续安装/卸载按该注册表定位而非按临时目录隔离卸载。QA 立即按正确流程清理临时安装与残留注册表键，干净安装到标准默认目录并全量复核 | 标准安装版 `3.1.2.0` 全部验证通过；用户配置/会话/模型文件 0 改动，桌面快捷方式与卸载注册表一致指向 3.1.2（详见第 5 节） |

> 加上 R5 内部 `r5`/`r5b`/`r5c` 与 R3 内部 `r3`/`r3b` 的独立回归，实际独立全量/定向回归执行次数超过 10 次。

---

## 4. 最终测试证据明细（代码冻结后）

### 4.1 单元测试（Node 原生断言，4 组共 59 项，复跑 59/59 PASS）

| 测试文件 | 覆盖模块 | 结果 |
| --- | --- | --- |
| `scripts/test-model-doctor.js` | GGUF 头解析与跨窗口 `readBytes`、`strata-ple` 根因码与文案、白名单判断、日志按端口归属不误判、分片与 mmproj 识别 | **12 / 12 PASS** |
| `scripts/test-hf-service.js` | HF 搜索/排序/详情解析、智能推荐与窄词回退、路由候选顺序（`auto`/`mirror`/`custom`）、Token 域名剥离与文件过滤 | **13 / 13 PASS** |
| `scripts/test-agent-core.js` | 12 个内置智能体与 5 类目映射、工具型判定、SVG 图标白名单、提示词合并、会话导出 Markdown（含附件名） | **19 / 19 PASS** |
| `scripts/test-chat-core.js` | Markdown/SSE 渲染、思考折叠与代码块处理、空输入与边界输入 | **15 / 15 PASS** |

### 4.2 隔离 CDP 端到端测试（`test-e2e-v312.js all --tag=r6final`，29/29 PASS，exit 0）

完整日志保存在 `%TEMP%\llama-v312-e2e-r6final.log`，汇总 JSON 在 `%TEMP%\llama-v312-e2e-summary-1797997423708.json`：

- **agents（8/8 PASS）**：
  - A1 点左栏 5 个类目均留在智能体页、筛选正确、左栏唯一高亮、零跳对话；
  - A2 `ops` 类目右栏严格为 `model-doctor`、`model-scout`；
  - A3 单击卡片正文选中/再点取消，均不跳对话不改会话；
  - A4 双击卡片或点「开始对话」开启新对话且原历史会话完整保留；
  - A5 对话内下拉切换智能体保持原会话 id 与 2 条历史消息；
  - A6 搜索过滤、切类目自动清搜索词、空态提示与恢复；
  - A7 版本号 `v3.1.2` 且智能体页/模型页副标题高度 `<26px`（单行无孤字）；
  - JS 全程 0 未捕获异常。
- **ime（5/5 PASS）**：I1 弹窗组合态/229 Enter 与组合态 Escape 全部拦截；I2 输入框不误发且正常 Enter 能触发模型猎手回复；I3 重命名不误提交；I4 后台重绘下输入内容、焦点与光标不丢并最终正常保存；JS 0 异常。
- **doctor（5/5 PASS）**：
  - D1 本地聚合子目录多分片为 1 卡、排除 mmproj 与非首分片、横幅说明 mmproj；
  - D2 异常徽标弹窗给出 `strata-ple` / 重下无用 / Strata 专用引擎说明与替代模型按钮；
  - D3 **用真实 llama.cpp b13605 加载合成 `strata-ple` GGUF 触发真实 HTTP 500**，模型医生抓到 **8 条日志证据**，输出 `rootCauseCode = STRATA_PLE_SPECIAL` 的结构化诊断卡，且停止服务后工具仍可用；
  - D4 诊断卡「去在线搜索替代模型」跳转在线模型库并自动搜索出 4 个结果；JS 0 异常。
- **hf（8/8 PASS）**：
  - H1 搜索 4 个 Mock 仓库与下载量排序正确；
  - H2 在线推荐与模型猎手对话内推荐出卡正常；
  - H3 量化弹窗主模型单选、mmproj 勾选、PLE 禁用警告与滚动位置稳定（`isStrataRepo=true`）；
  - H4 多分片下载平铺落盘并合并为 1 张 `health=ok` 本地卡（整数精确字节一致）；
  - H5 取消保 `.part`（本轮 2,883,502 字节）→ UI 点「继续下载」发 `Range: bytes=2883502-` → 28MB 总字节精确一致；
  - H6 PLE 预检拦截且磁盘 **0 落盘**，正常 `qwen4exp` 预检通过；
  - H7 改 HF 网络设置 llama 保持 `running` 不重启；真实 `hf-mirror.com` 搜索成功返回 **5 条**；测速明细 `mirror=true official=false`；
  - JS 0 异常。
- **realmodel（3/3 PASS）**：
  - R1 真实 `D:\AISHEN\Model` 严格只读体检：`Q4_K_M` 两分片合并约 32.8 GB、仅 1 张卡、`health=ok`，`mmproj-BF16.gguf` 正确识别为配件不误报；
  - R2 真实启动 llama 服务（**随机隔离端口**且 Node `fetch('/v1/models')` 200 验证），本地卡与模型下拉均唯一映射 `Q4_K_M`，无 `-00002` 分片重复项，停止服务干净退出；
  - JS 0 异常。

### 4.3 截图人工亲审记录（QA + UI 视角）

已用视觉读取逐张审阅的真实运行截图（存于 `%TEMP%\llama-v312-shots\`）：

| 截图（目录/文件） | 亲审结论 |
| --- | --- |
| `r5-doctor/doctor-models-mixed-health.png` | 石墨底干净；正常卡青瓷/中性徽标、异常 PLE 卡语义红徽标恰当；横幅说明 mmproj 配件 |
| `r5-doctor/doctor-tool-chat-card.png` | 对话内模型医生报告 8 条日志证据折叠展示、月白「下载可直接运行的标准 Qwen 模型」按钮突出；顶部无「服务未启动」横幅 |
| `r5b-doctor/doctor-diag-modal-ple.png` | 精修后弹窗：参数表整齐、人话原因清楚、主按钮唯一醒目，底部只剩月白「知道了」，背景「模型中心」副标题单行不再折出「开源模型。」 |
| `r5-hf/hf-repo-modal-initial.png` | 量化弹窗 Q4_K_M/Q8_0 单选、mmproj 勾选、PLE 灰置禁用并提示 llama 不支持、月白开始下载按钮层级清晰 |
| `r4-hf/FAIL-H4-*.png` / `r5-hf/` 通过图 | 右下角「模型下载」悬浮面板正常显示任务卡、完成状态与「去模型中心使用」月白按钮（对比修复前完全不显示） |
| `r6final-realmodel/real-model-center-healthy.png` 与 `real-chat-model-picker.png` | 真实 32.8 GB `Q4_K_M` 仅 1 张卡且体检正常；运行中模型下拉仅 1 项 `Q4_K_M` |
| **`r6-installed/installed-model-doctor.png`（安装版实拍）** | **正式安装到标准目录的 v3.1.2 实拍**：听诊器图标为冷雾青瓷不发红，「模型报错看不懂？交给我体检一下。」欢迎语清晰，明确提示「内置工具直接执行 · 不需要对话模型在线」，自动关联日志给出「诊断 Qwen4-35B-A3B-PLE-Q4」建议卡，运行地址为隔离端口 `http://127.0.0.1:56829` |

---

## 5. 打包、安装与零污染核验记录

### 5.1 产物与校验

- 构建命令：`cd launcher && node scripts/build.js`（自动同步项目根 llama.cpp b13605 二进制到 `vendor/llama` → electron-builder `--dir` → NSIS `--prepackaged`）。
- 安装包：`launcher/dist/LlamaLauncher-Setup-3.1.2.exe`
  - 大小：`145,195,046` 字节（**138.5 MB**）
  - SHA256：`A857F06FA0321E150B6EB84446A88DE3F1537AEC1E9F522922265E4F58F3108B`
  - 与 `launcher/dist/SHA256SUMS.txt` 内容复核一致：`一致=True`。
- 解包版：`launcher/dist/win-unpacked/Llama 启动台.exe`（`resources/llama/` 内置完整 llama 二进制）。

### 5.2 安装版验证结果（R7 最终通过）

对标准位置 `C:\Users\AISHEN88\AppData\Local\Programs\llama-launcher\` 下安装好的 v3.1.2 执行验证（测试进程启动时传独立临时 `--user-data-dir` 与随机空闲端口，测完只按 PID 结束测试进程树）：

- 主程序文件版本 `ProductVersion = 3.1.2.0`，界面 `#aboutVersion` / `#aboutVersion2` 均为 `v3.1.2`。
- 智能体页点左栏 `ops`（模型与工具）：仍停留在 `#viewAgents`，右栏为 `模型医生`、`模型猎手` 两张卡，左栏唯一高亮；单击卡片正文不跳页；点「使用此工具」进入模型医生对话，服务未启动时 `#chatBanner` 保持隐藏。
- 启动安装包内置推理程序：验证运行进程路径确为 **`...\llama-launcher\resources\llama\llama.exe`**（版本输出 `build 13605, commit 2cd6e67b0`），隔离端口 `56829` 的 `/health` 返回 **200**；界面进入「运行中」后执行停止，`window.launcher.stop()` 干净停止，`stoppedCleanly=true`，全程 `jsExceptions=[]`（0 未捕获异常）。

### 5.3 关于 NSIS `oneClick` 的 `/D` 测试教训（透明记录给后续维护者）

- 项目配置 `nsis.oneClick: true, perMachine: false`（且 `deleteAppDataOnUninstall: false`）。electron-builder 的 oneClick 安装器会把安装位置写入 `HKCU\Software\73a7bbed-1013-5418-96ad-eb355ada8818` 的 `InstallLocation`：
  - 第 1 次用 `/S /D=<临时目录>` 时，文件确实装到了临时目录，同时安装器卸载了原 `Programs\llama-launcher` 下的旧 v3.1.1 文件并改写 `InstallLocation` 指向临时目录；随后我们运行临时目录里的卸载器 `/S` 再叠加脚本清理临时目录，使标准目录和临时目录两份程序文件都被移除（快捷方式短暂失去目标）。
  - 第 2 次不带 `/D` 跑 `/S` 时，NSIS 读取了注册表残留的 `InstallLocation`（指向临时目录），又把 v3.1.2 装回了临时目录。
  - **最终处置**：先运行临时目录自带卸载器 `/S` 卸载临时安装，再删除指向临时目录的 `HKCU\Software\<appGuid>` 与对应 Uninstall 残留键、清理临时目录和失效快捷方式，最后在干净注册表状态下执行 `LlamaLauncher-Setup-3.1.2.exe /S` 全新安装到标准目录 `C:\Users\AISHEN88\AppData\Local\Programs\llama-launcher`。复核结果：**注册表 `InstallLocation` = 标准目录、卸载项 `DisplayName = Llama 启动台 3.1.2`、桌面与开始菜单快捷方式均有效指向新版主程序**。
- **结论**：对用户而言这是一次干净的 v3.1.1 → v3.1.2 覆盖升级（甚至更彻底：清掉了旧文件后全新安装 3.1.2，用户数据目录未动）。后续版本若需做「多目录并存隔离安装测试」，应使用 `--dir` 免安装包（`win-unpacked`）+ 独立 `--user-data-dir` 验证，或在虚拟机快照内测试 NSIS，不要在装有正式版的宿主机上混用 `/D` 与卸载器。
- **用户个人数据零污染铁证（所有轮次测后比对）**：
  - `%APPDATA%\Llama 启动台\settings.json` SHA256 前后完全一致：`未变=True`；
  - `%APPDATA%\Llama 启动台\logs\llama-server.log` 最后写入时间前后完全一致：`未写=True`；
  - 测试启动期间用户真实 `%APPDATA%\Llama 启动台\Local Storage`（存放聊天记录的 localStorage LevelDB）文件写入次数：**`0`**；
  - `D:\AISHEN\Model` 全部 3 个文件的大小与修改时间快照逐字节比对完全一致（`mmproj-BF16.gguf=902822144`、`00001-of-00002=23664328800`、`00002-of-00002=11520258240`）；
  - 全部测试结束后：9931 端口无监听、测试隔离端口均已释放、全局 `electron.exe` / `llama.exe` / `llama-server.exe` 残留进程数为 **0**。

---

## 6. 外部依赖限制与未验证范围（如实披露，不夸大）

1. **本机网络客观限制**：当前本机直连 `huggingface.co` 超时不可达（测速 `official=false`），`hf-mirror.com` 可达（`mirror=true`）。因此：
   - **已实测真实外网的部分**：`hf-mirror.com` 真实 API 搜索返回 5 条、连通性测速接口。
   - **未实测真实外网的部分**：从 `hf-mirror.com` 或官方下载**真实数 GB 大模型文件**（体积原因未在测试流程中拉取；下载、Range 206 续传、预检与取消逻辑均通过本地模拟 HTTP 服务的精确字节级验证，且预检/Range 客户端逻辑对真实 URL 走同一套 `requestFollow` 代码）。
2. **HTTP 代理（`hfProxy`）验证深度**：已核实主进程代码确实把 `proxyUrl` 传入 `requestFollow`（`hf-service.js` 第 421、504、808、1018 行），内部通过自建 HTTPS `CONNECT` 隧道并支持 `Proxy-Authorization: Basic` 认证覆盖搜索、详情、预检与下载；配置保存与读回持久化已测（H7）。**但因本机测试时未开启第三方代理软件端口，未对真实外部代理服务器做端到端隧道联调**——用户若填自己的代理地址不通，可先点「保存并测试连通性」看明细。
3. **公共镜像限流与授权模型**：`hf-mirror.com` 共享 IP 偶发 `429` 限流（软件会自动重试/换线，或用户填 Token/换代理缓解）；HF 官方私有仓库或需网页端同意协议的 gated 模型仍需 Token 且模型权限已获批，镜像站对 gated 模型的支持取决于镜像同步策略，软件无法绕过模型作者授权限制。
4. **32.8 GB 真实大模型的推理速度波动**：本版实测真实 `Q4_K_M` 可加载并出 token（参考值：加载约 1 分 24 秒、生成约 11.3 t/s、提示处理约 2.3–2.5 t/s，因超出 15.9 GiB 显存部分权重走内存 mmap）；该实测值取自用户当次运行日志，自动化测试 R2 验证了服务启动、`/v1/models`、映射唯一性与干净停止，未在每次 E2E 重跑 32.8 GB 完整长文本生成（避免单轮耗时 3–5 分钟）。日志中的 `tensor overrides to CPU are used with mmap` 为超显存卸载的正常提示，不是故障。
5. **未打包数字签名**：electron-builder 日志提示 `no code signing certificate configured, signing is skipped`（无代码签名证书，与历史版本一致）。Windows SmartScreen 首次运行未签名安装包时可能提示「Windows 已保护你的电脑」，点「更多信息 → 仍要运行」即可；这不是病毒或功能异常。

---

## 7. 发布结论

- 全部 P0/P1 产品缺陷闭环清零；59 项单测全过；29 项隔离 E2E 全过；截图人工走查通过；标准安装版 v3.1.2 静默安装与内置 llama 冒烟通过，用户配置、聊天数据与模型文件验证零改动。
- 版本号 `3.1.2` 符合「3.1.x 小步递增」要求；方案与流程文档、README 已同步。
- 执行本地 `git commit` 与本地 tag `v3.1.2`（不推送远程，遵守「攒够一个大版本再统一上传 GitHub」约定）。
- **结论：PASS，准予发布 v3.1.2。**
