# Llama 启动台

把 llama.cpp（build 13605 · Vulkan x64）包装成可一键启动的 Windows 桌面客户端。

## 它启动了 llama.cpp 的什么？

llama.cpp 这个发行包的主入口是 `llama.exe`，它自带一个统一启动器：

- `llama.exe serve` —— 启动 HTTP API 服务（**router 模式**：监听 `127.0.0.1:9931`，自动扫描模型目录、按需加载 `.gguf` 模型，内置 Llama Chat WebUI 页面）
- `llama.exe --version` → `1.2.0-dev (build 13605, commit 2cd6e67b0)`
- 另有 `cli / download / service / bench / quantize …` 等子命令，本客户端只封装了「一键启动 serve」。

客户端做的事，等价于在 llama 目录下执行：

```
llama.exe serve --host 127.0.0.1 --port 9931 [--models-dir <模型目录>]
```

## 客户端功能

- **一键启动 / 停止服务**，状态实时显示（待机 / 启动中 / 运行中 / 停止中 / 异常）与运行计时
- 就绪后自动出现「打开 WebUI ↗」按钮，用系统默认浏览器打开 `http://127.0.0.1:9931`
- **服务端口**可改（默认 9931，1024–65535）
- **模型目录**可选：目录里的 `.gguf` 会被 llama 的 router 模式自动发现、按需加载；界面显示模型数量与首个模型名
- **llama.exe** 默认使用安装包内置的版本（`resources\llama\llama.exe`），也可以手动更换成其他位置的 llama.exe
- **运行日志**：实时展示 llama-server 的 stdout/stderr（带级别着色），并落盘到 `%APPDATA%\Llama 启动台\logs\llama-server.log`
- 停止服务使用 `taskkill /T /F` 结束整棵进程树；关闭客户端窗口时也会同步清理 llama 进程
- 设置自动保存到 `%APPDATA%\Llama 启动台\settings.json`
- 单实例运行；二次启动会聚焦已有窗口

## 使用

1. 双击桌面快捷方式 **Llama 启动台**（或安装目录下的 `Llama 启动台.exe`）
2. 点击 **一键启动**，约 1 秒内状态变为「运行中 · 服务已就绪」
3. 点击 **打开 WebUI ↗**，在浏览器里进入 llama.cpp 自带的聊天界面
4. 若要对话：先在「模型目录」里选中存放 `.gguf` 模型的文件夹（目前本机还没有模型文件，服务可以正常启动，但需要模型才能推理）

## 产物

- 安装包：`launcher\dist\LlamaLauncher-Setup-1.0.0.exe`（NSIS 一键安装，约 138 MB，内置完整 llama.cpp Vulkan 二进制）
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
│  ├─ renderer/          # index.html + style.css + app.js（无框架，深墨/月白/朱砂配色）
│  └─ assets/            # 应用图标（由 build/icon-source.png 派生的各尺寸 PNG/ICO）
├─ build/                # icon.ico、icon-source.png（打包用）
├─ scripts/
│  ├─ build.js           # 一条命令打包：同步 vendor → --dir → nsis → SHA256
│  └─ make-icon.ps1      # PNG → 多尺寸 ICO
├─ vendor/llama/         # 打包前从项目根同步来的 llama.cpp 二进制（*.exe / *.dll）
└─ dist/                 # 打包产物
```

> `launcher\node_modules` 是指向 `D:\Programs\ASHTV\node_modules` 的目录联接（复用已装好的 electron / electron-builder，零拷贝）。

## 开发与验证

```powershell
# 开发模式运行
cd D:\AISHEN\llama-b13605-bin-win-vulkan-x64\launcher
node_modules\.bin\electron.cmd .

# 自动冒烟：启动 → /health 校验 → 停止 → 再启动 → 运行中退出，全程截图
node_modules\.bin\electron.cmd . --smoke-test --smoke-shot=dist\smoke\smoke.png

# 打包（产出 dist\LlamaLauncher-Setup-<version>.exe 与 SHA256SUMS.txt）
node scripts/build.js

# 静默安装
dist\LlamaLauncher-Setup-1.0.0.exe /S
```

### 2026-12-23 验证记录

| 场景 | 结果 |
| --- | --- |
| 开发模式冒烟（`electron . --smoke-test`） | 817 ms 到 running，`/health` 200 `{"status":"ok"}`，退出无残留 |
| win-unpacked 打包版冒烟 | 通过（ExitCode 0，走 `resources\llama\llama.exe`） |
| 静默安装 `/S` | ExitCode 0，约 12 s；桌面/开始菜单快捷方式、卸载项齐全 |
| 安装版冒烟 | 通过：一键启动 → running → 停止无残留 → 运行中退出后无 llama 残留 |
| 设置生效 | 端口 9932、`--models-dir` 参数、模型列表（2 个）均正确，界面显示「2 个模型」 |