<p align="center"><img src="apps/desktop/src-tauri/icons/128x128.png" width="96" alt="GPTBox"></p>

# GPTBox

**在 ChatGPT 输入框下方，直接看这一轮用了多少 Token、花了多久、上下文还剩多少空间。**

在 Windows 系统托盘或 Mac 菜单栏查看剩余配额和重置时间，打开 GPTBox 工作台，按模型回看 Codex 用量和 API 费用估算。

[**Windows x64 安装版**](https://github.com/pcsz3695/GPTBox/releases/download/v0.1.1/GPTBox-v0.1.1-Windows-x64-Setup.exe) · [Windows x64 免安装版](https://github.com/pcsz3695/GPTBox/releases/download/v0.1.1/GPTBox-v0.1.1-Windows-x64-Portable.zip) · [**macOS Apple Silicon 版**](https://github.com/pcsz3695/GPTBox/releases/download/v0.1.1/GPTBox-v0.1.1-macOS-arm64.zip)

[版本说明与 SHA-256](https://github.com/pcsz3695/GPTBox/releases/latest) · [提交问题](https://github.com/pcsz3695/GPTBox/issues) · [从源码构建](#从源码构建)

![ChatGPT 实机截图：输入框下方的 GPTBox 状态栏显示本轮耗时、Token 用量、缓存命中率和上下文占用](docs/images/chat-hud.png)

### 哪个模型用得最多？

在「用量」里切换近 7 天和近 30 天，查看每天的 Token 消耗。点击「按思考档」，还能比较同一模型在不同思考强度下的估算费用。

![GPTBox 工作台演示：切换统计时间范围，再按模型和思考档查看费用分布](docs/images/usage.gif)

*动图使用示例数据，橙框标出下一步点击的位置。费用按 API 费率估算，不代表订阅实际扣款。*

GPTBox is an independent desktop companion for ChatGPT and Codex on Windows x64 and Apple Silicon Macs. It provides an in-chat HUD, a tray or menu bar panel, and a local usage ledger. The interface is in Simplified Chinese.

## 快速上手

| 系统 | 安装与启动 |
| --- | --- |
| Windows x64 | 运行 `Setup.exe` 安装到当前用户。缺少 WebView2 时，安装程序会联网获取运行时。 |
| Windows x64 免安装 | 完整解压 `Portable.zip`，双击 `GPTBox` 文件夹下的 `gptbox.exe`。保留旁边的 DLL 和 `sidecar` 文件夹。电脑需要已安装 WebView2。 |
| macOS Apple Silicon | 解压 `macOS-arm64.zip`，将 `GPTBox.app` 拖入「应用程序」。 |

三个包都包含 Node.js。打开 GPTBox，在「总览」确认本地服务已连接。进入「用量」即可查看本机 Codex 历史记录。Windows 下按 `Ctrl+R` 或 `F5` 刷新，按 `Ctrl+,` 打开设置。关闭主窗口后，程序仍在系统托盘或菜单栏运行。

如需启用对话状态栏，先保存未完成的工作，再按照应用提示操作。Windows 版会在 `%LOCALAPPDATA%\Programs` 和 `%ProgramFiles%` 下查找 ChatGPT 或 Codex。商店版和自定义安装路径可能无法被识别，仍可单独查看本地用量。

Windows 版未经代码签名，已通过 Wine 环境下的原生模块和打包服务测试，安装向导、托盘交互和对话状态栏仍需在 Windows 真机验证。Mac 版采用本地临时签名，未经 Apple 公证。请从本仓库下载并与发布页的 `SHA256SUMS.txt` 核对。GPTBox 为独立项目，与 OpenAI 没有隶属关系。

## 查看和核对用量

| 想了解什么 | 操作 |
| --- | --- |
| 今天使用了多少 Token | 在「总览」查看输入、缓存、输出以及请求统计 |
| CLI 和桌面端各用了多少 | 进入「用量」，选择时间范围，再按来源筛选 |
| 某次请求的模型与费用 | 打开「查看请求明细」，按模型搜索。翻页时保留当前记录顺序，点「刷新明细」纳入新请求 |
| 导出数据 | 在「用量」中导出 JSON、汇总 CSV 或明细 CSV |
| 历史记录出现未计价 | 进入「用量 → 价格基准 → 补算未计价」，预览后确认写入。可撤回最近一次重估 |

费用按模型 API 费率折算，仅供参考。订阅实际扣款请以服务商账单为准。没有可靠费率的记录会保留 Token 数，并标记为未计价。本机历史可能包含多个账号的请求。

## 数据与连接

- GPTBox 从本机 Codex 会话记录中读取用量。在「关于」中可打开数据目录。Windows 安装版和免安装版默认共用 `%LOCALAPPDATA%\OmniBox`。目录中的 SQLite 账本和备份可能包含敏感信息。
- 状态栏需要通过本机调试连接访问 ChatGPT 窗口。界面结构或宿主版本变化可能影响显示。请勿将调试端口暴露到外网。
- 配额查询使用本机登录状态访问服务商接口。版本检查访问 GitHub，手动同步费率会访问外部价格源。配额刷新可以设为「仅手动」。
- 提交问题时请提供系统版本、GPTBox 版本和复现步骤。不要上传登录文件、会话日志、完整账本或未遮挡的账号截图。

## 从源码构建

使用 Rust 稳定版和带 npm 的 Node.js 22.x（至少 22.15）。发布包使用 Node.js 22.23.5。以下命令在仓库根目录运行，内置 Node.js 需与系统架构一致。

**Windows x64** 需要 MSVC 工具链、Visual Studio C++ 桌面开发组件和 WebView2。在 PowerShell 中运行以下命令。

```powershell
npm ci
$env:GPTBOX_NODE_BIN = (Get-Command node.exe).Source
npm --workspace @gptbox/desktop run build -- --bundles nsis
```

安装包默认生成在 `apps/desktop/src-tauri/target/release/bundle/nsis/`。发布免安装版时，请一并保留 WebView2 加载库、本地服务、Node.js 和运行时许可文件。

**macOS** 需要 Xcode 命令行工具。

```sh
npm ci
npm run integrate
GPTBOX_NODE_BIN="$(command -v node)" npm --workspace @gptbox/desktop run build -- --bundles app
```

打包需要与目标架构一致、仅依赖系统动态库的 Node.js。默认产物位于 `apps/desktop/src-tauri/target/release/bundle/macos/GPTBox.app`。如已设置 `CARGO_TARGET_DIR`，产物位于该目录下的 `release/bundle/macos/`。

| 目录 | 内容 |
| --- | --- |
| `apps/desktop` | Tauri 桌面程序、菜单栏与进程管理 |
| `apps/workbench` | React 工作台和菜单栏浮窗 |
| `packages/core` | 本机服务、SQLite 账本和计价逻辑 |
| `packages/cdp-runtime` | 桌面连接和对话状态栏 |
| `packages/shared` | 公共类型和接口约定 |

## 致谢

界面与部分用量展示参考了 [GravityBox](https://github.com/Enzoo404/gravitybox)。内置模型价格的来源列在 [价格表](packages/core/src/adapters/codex/prices.json) 中。第三方项目、商标和图标归各自权利人所有。
