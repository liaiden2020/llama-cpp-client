# llama.cpp 一键启动客户端 · Llama 启动台

基于 llama.cpp b13605（Vulkan ×64）的 Windows 桌面客户端：一键拉起本地 `llama.exe serve` 推理服务（router 模式，默认 `127.0.0.1:9931`，自带 WebUI），支持停止服务、端口设置、模型目录选择与实时日志。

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
- 安装：双击安装包（或 `LlamaLauncher-Setup-<version>.exe /S` 静默安装），桌面生成「Llama 启动台」快捷方式
- 依赖：`launcher\node_modules` 通过目录联接复用 `D:\Programs\ASHTV\node_modules`（electron 45.6.1 / electron-builder 26.18.0）