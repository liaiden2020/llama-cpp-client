# llama.cpp 智能体工具平台 · Llama 启动台（v3.1.2）

基于 llama.cpp b13605（Vulkan ×64）的 Windows 桌面智能体工具平台：一键拉起本地 `llama.exe serve` 推理服务（router 模式，默认 `127.0.0.1:9931`），提供参考 ChatGPT 的对话工作区、领域类目化智能体、内置免服务可用的「模型医生（报错根因体检）」与「模型猎手 + Hugging Face 在线模型库一键下载（镜像/代理/Token、预检、断点续传）」。

当前版本：`v3.1.2`（小步慢迭代：`3.1.1 → 3.1.2 → 3.1.3`，只升末位补丁号，攒大版本再统一推 GitHub）。

- 方案与四方（QA / UI / 前端 / 后端）协同流程：[`launcher/docs/v3.1.2-智能体工具平台方案与四方协同流程.md`](launcher/docs/v3.1.2-智能体工具平台方案与四方协同流程.md)
- QA 测试报告：[`launcher/docs/QA测试报告-v3.1.2.md`](launcher/docs/QA测试报告-v3.1.2.md)
- 打包安装包：`launcher/dist/LlamaLauncher-Setup-3.1.2.exe`（哈希见同目录 `SHA256SUMS.txt`，安装包不入 git）

## 目录

```
llama-b13605-bin-win-vulkan-x64/
├─ llama.exe / *.dll …     llama.cpp b13605 发行二进制（不入 git，上游 zip 可重新解压）
└─ launcher/               Llama 启动台 Electron 客户端（源码 / 资源 / 构建脚本，入 git）
   ├─ src/                 主进程、preload、渲染界面（无框架 HTML/CSS/JS）
   ├─ scripts/             build.js（一条命令打包）、make-icon.ps1
   ├─ build/               应用图标源文件与 icon.ico
   ├─ vendor/llama/        打包前自动同步的 llama 二进制副本（不入 git）
   └─ dist/                打包产物：NSIS 安装包、win-unpacked（不入 git）
```

## 使用与构建

详见 [launcher/README.md](launcher/README.md)。

- 一键打包：`cd launcher && node scripts/build.js` → `dist\LlamaLauncher-Setup-<version>.exe`
- 安装：双击安装包（或 `LlamaLauncher-Setup-<version>.exe /S` 静默安装），桌面生成「Llama 启动台」快捷方式；注意当前 NSIS 为 `oneClick` 模式，不支持 `/D` 自定义目录（会沿用注册表 `InstallLocation` 中的安装位置）
- 依赖：`launcher\node_modules` 通过目录联接复用 `D:\Programs\ASHTV\node_modules`（electron 45.6.1 / electron-builder 26.18.0）