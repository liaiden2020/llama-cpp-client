# Llama 启动台 v3.1.1 QA 测试报告

> 结论：**PASS（允许发布）**。
> 版本：`3.1.0 → 3.1.1`（补丁位 +1，仅修复用户反馈的两个问题，不夹带 v3.2.0 功能）
> 配套文档：`v3.1.1-体验补丁方案.md`（四方流程与验收口径）、`v3.1-升级方案与四方协同流程.md`（总流程）。
> 测试时间：2026-12-23；环境：Windows · Node v22.23.2 · Electron 45.6.1 · 1280×820 渲染视口。

---

## 1. 需求与结论对照

| 用户反馈 | 验收口径 | 结果 |
| --- | --- | --- |
| 界面配色「干扰、很廉价」 | 主界面 5 张截图（空态 / 智能体 / 模型 / 设置 / 弹窗）无暖米白+朱砂红大色块；无红绿环境光、同心圆环、明显噪点；主按钮为中性反白 CTA；错误/危险仍为语义红 | **PASS**（R3 + R4 两轮截图评审） |
| 智能体页点左侧类目/智能体直接跳对话 | 在智能体页点 `.agent-list-item` 后：`body[data-view]` 仍为 `agents`、`#viewChat` 仍 hidden、右侧 6 张卡片保留、对应 `.agent-card` 高亮并滚入视口；点右侧卡片「开始对话」才切到 chat | **PASS**（R2 自动化 + 截图） |
| 版本不要跳到 3.2.0 | `package.json` / 关于页 / 安装包文件名 / git tag 均为 `3.1.1`，未新增 v3.2.0 入口或协议 | **PASS** |
| 先把想法整理成专业流程 | `docs/v3.1.1-体验补丁方案.md` 含四方职责、色板规范、交互状态机、QA 门槛 | **PASS** |

---

## 2. 测试轮次与证据

### R1 单元测试

| 用例集 | 结果 |
| --- | --- |
| `node scripts/test-chat-core.js` | **15 / 15 PASS** |
| `node scripts/test-agent-core.js` | **18 / 18 PASS** |

### R2 / R4 mock 协议端到端

命令：`node scripts/test-e2e-mock.js`（mock 服务 :9931 + Electron CDP :9333）。

- 最终回归：**E2E-MOCK PASS**，exit 0，`leftover llama.exe=false`。
- 原有 9 段 + v3.1 的 9.5–9.13 全部回归通过（会话重命名、搜索、侧栏折叠、重新生成、回到底部、智能体下拉、附件注入、筛选、设置分区、关于页版本 `v3.1.1`）。
- 本轮新增用例结果（日志原文）：

```text
agents left-click focus (v3.1.1):
{"view":"agents","chatHidden":true,"cards":6,"search":"","focusedCard":true,
 "focusedItem":true,"activeItem":"general","inView":true,"chip":"通用助手"}

agents card start after focus: {"view":"chat","chip":"会议纪要"}

back to agents after start:
{"view":"agents","cards":6,"focused":0,"active":"general"}
```

覆盖点：搜索无结果空态 → 点左侧「会议纪要」→ 自动清搜索并保留 6 卡 → 左右同步高亮 → 未改写 `activeAgentId` → 点右卡「开始对话」才进入 chat 并切换 → 返回智能体页焦点清空、恢复通用助手。流式中禁止切智能体的旧用例仍 PASS。

### R3 / R4 开发版冒烟与截图评审

命令：`node node_modules\electron\cli.js . --smoke-test --smoke-shot=dist\smoke\v311-dev.png`

- exit 0：`agentsView cards=6 sidebarItems=6`、弹窗 8 图标、ready/stop 正常、`leftover llama.exe=false`、`QUIT_WITH_RUNNING`。
- 评审截图：`v311-dev-idle.png`、`v311-dev-agents.png`、`v311-dev-models.png`、`v311-dev-settings.png`、`v311-dev-agent-modal.png`、`v311-dev-running.png`、`v311-dev-stopped.png`。
- 交互证据截图：`dist\smoke\v3-mock-v311-agents-focus.png`（左侧「会议纪要」高亮 + 右侧对应卡片高亮 + 仍停留智能体页）。
- 评审结论：背景纯中性石墨；无红/绿光斑与圆环；按钮/气泡/导航选中态均无朱砂大色块；运行中为低饱和竹青、错误与「目录不存在」为小面积语义红。

### R5 打包版 / 安装版

| 项目 | 结果 |
| --- | --- |
| `node scripts/build.js` | exit 0，`dist\LlamaLauncher-Setup-3.1.1.exe`，145,132,669 字节（138.4 MB），SHA256 `59A71BB40F944FAB37B18AFCF521AC672A505185E40F05CCDEA5004BAC0DD8B0` |
| 静默安装 `/S` | exit 0；安装位置 `%LOCALAPPDATA%\Programs\llama-launcher\Llama 启动台.exe`，FileVersion `3.1.1`，ProductVersion `3.1.1.0` |
| 打包版冒烟 | exit 0；ready 816 ms、stop 312 ms；`QUIT_WITH_RUNNING`；无残留 `llama.exe` |
| 安装版冒烟 | exit 0；ready 828 ms、stop 310 ms；`QUIT_WITH_RUNNING`；无残留 `llama.exe` |
| 安装版截图 | `v311-installed-agents.png` 等确认已安装新版主题（非旧 3.1.0 残留） |

---

## 3. 缺陷台账

| ID | 级别 | 问题 | 根因 | 处理 | 状态 |
| --- | --- | --- | --- | --- | --- |
| V311-01 | **S2 / P0** | 智能体页点左侧智能体直接跳进对话，右侧候选无法继续浏览 | `els.agentList` click 无差别调用 `startWithAgent()` → `switchView('chat')` | agents 视图改为 `focusAgentInWorkspace()`：仅设置焦点、同步左侧 `is-focused` 与右侧卡片 `is-focused`、滚入视口；点卡片「开始对话」才进入 chat；非 agents 视图保留原逻辑兼容流式守卫 | 已关闭（E2E + 截图复测） |
| V311-02 | **S3 / P1** | 配色暖、干扰、廉价：朱砂红大面积出现 + 暖米白文字 + 红绿环境光 + 同心圆环 + 胶片颗粒 | v2 主题「深墨 / 月白 / 朱砂」在 v3.1 大量控件上沿用，强调色泛滥 | 全量样式替换暖色字面量为中性石墨 + 冷雾白 + 低饱和青瓷；隐藏圆环、移除彩色环境光、噪点 0.045→0.016；主按钮/发送按钮反白；用户气泡改中性灰 | 已关闭（两轮截图评审） |
| V311-03 | **S4 / P2** | 全局换色后部分语义红被误替换为青瓷（`msg-error`、`model-card[data-status=failed]`、`btn.is-danger`、`top-status error`、`m-status.is-failed` 等） | 旧 CSS 红色字面量同时承担强调与错误两种语义 | 代码走查阶段提前发现；v3.1.1 覆盖层用 `--danger #e0705c` 显式恢复错误/失败/删除/关闭窗口语义红 | 已关闭（截图确认） |
| V311-04 | **S3 / P2** | 智能体卡片提示词预览区像一块近纯黑贴片，在浅一档的卡片上显得突兀 | `.ac-prompt` 背景为 `rgba(8,9,11,.4)` | 改为轻抬升中性底 `rgba(232,235,238,.035)` + 细边，降低黑块压迫感 | 已关闭（R3 评审后修复，R4 截图复测） |
| V311-05 | 测试基建 | mock E2E 首次运行因本地残留「上一会话当前智能体」导致默认通用助手断言失败 | 测试启动时未清 localStorage，只靠结束清理 | 测试入口在 CDP 连接后先 `localStorage.clear()` 并 `Page.reload()` 实现测试隔离 | 已关闭（重跑全 PASS） |

> 无未关闭 S1/S2；无 S3 遗留。

---

## 4. 观察项（S4，带入后续版本池，不影响本次发布）

- 智能体工作区左侧栏顶部同时出现「新对话」与「新建智能体」两个同尺寸按钮，视觉层级略重复；属于 v3.1 既有布局，本轮为避免扩大补丁范围未改，建议在 v3.2.0 或下一体验补丁统一左栏工具栏层级。
- 应用图标源图仍保留旧朱砂耳点，在标题栏 28px 尺寸下仅占极小像素，不造成干扰；若后续统一品牌资产可一并换为青瓷耳点。

---

## 5. 未执行项与风险

- 真实 `.gguf` 模型端到端未在本轮执行（本机无测试模型）；v3.1.1 未改请求协议、SSE 解析、模型加载链路，回归风险低，沿用 v3.1.0 的真实链路结论。
- 打包为无代码签名本地安装包（与历史版本一致）。

---

## 6. 发布判断

**通过**：满足 `v3.1.1-体验补丁方案.md` 全部 DoD；可打附注 tag `v3.1.1` 并交付 `LlamaLauncher-Setup-3.1.1.exe`。