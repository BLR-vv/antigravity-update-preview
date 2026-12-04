<div align="center">
  <img src="assets/logo.svg" alt="Antigravity Update Preview Logo" width="84" height="84" />
  <h1>Antigravity 更新预览确认</h1>
  <p><strong>点击「更新」前先看清改了什么 —— 拦截 Antigravity 桌面端直接重启，弹窗预览中英双语官方更新日志，二次确认后再安装。</strong></p>
  <p>
    <img src="https://img.shields.io/badge/Antigravity-Desktop%20Plugin-8C2D23?style=flat-square" alt="Antigravity Plugin" />
    <img src="https://img.shields.io/badge/Node.js-%3E%3D18-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 18" />
    <img src="https://img.shields.io/badge/Dependencies-Zero-0EA5E9?style=flat-square" alt="Zero Dependencies" />
    <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-6366F1?style=flat-square" alt="Cross Platform" />
    <img src="https://img.shields.io/badge/License-MIT-D97757?style=flat-square" alt="MIT License" />
  </p>
</div>

---

## 效果预览

点击 Antigravity 左下角 **「Update Available / 重启以更新」** 按钮（或随时按 `Ctrl + Shift + U`），自动暂缓重启并弹出更新预览确认框：

<p align="center">
  <img src="assets/preview-light.png" alt="浅色模式 · 中文更新预览与二次确认弹窗" width="820" />
  <br />
  <sub>▲ 浅色模式实机效果：自动识别当前与待更新版本、安装包就绪大小、分点展示改进与修复，二次确认后再放行重启</sub>
</p>

| 深色模式 · 中文译文 | 深色模式 · 一键切换官方原文 |
| :---: | :---: |
| ![深色模式中文译文预览](assets/preview-dark.png) | ![深色模式英文原文切换预览](assets/preview-en.png) |

---

## 为什么需要它？

- **防止手滑误点直接重启**：原生点击「更新」会立刻关闭窗口并覆盖安装，长任务跑到一半或装了定制配置时经常踩坑。
- **不用再切浏览器翻英文日志**：弹窗自动拉取官方 `changelog.md`，跨多版本时自动聚合展示，并支持「中文 / 原文」一键切换。
- **开箱即用、零外部依赖**：无需安装任何第三方插件，零 `npm install`，不修改客户端 `.asar` 与签名。

## 核心特性

- **防误触二次确认**：在前端捕获阶段拦截「Update Available / 发现可用更新 / Restart to Update / 重启以更新」等按钮点击（兼容宽屏文案与窄屏纯图标），点击「确认重启并更新」才放行原生重启流程。
- **自带零依赖前端挂载**：内置轻量 CDP 注入器（[cdp-injector.mjs](runtime/cdp-injector.mjs)），通过 Electron 原生 `--remote-debugging-port=0` 与 `DevToolsActivePort` 非侵入式挂载弹窗与样式；严格校验宿主页指纹，绝不注入内置浏览器标签页。
- **自动兼容 `theme-patch`**：如果本机已经安装了 `chuanban-antigravity-theme-patch`，安装脚本会自动检测并无冲突复用其 `user/custom.js` 与 `custom.css` 热重载通道，卸载时无损还原原有自定义内容。
- **官方日志自动聚合**：本地轻量服务自动读取当前版本与待更新版本，拉取并解析官方 `https://antigravity.google/docs/changelog.md` 中的 `Antigravity App` 章节，跨多版本时自动聚合展示。
- **双通道稳定实时翻译（彻底告别限流失效）**：
  - **云端零配置自动维护**：仓库内置 GitHub Actions 定时任务（使用免费的 GitHub Models `gpt-4o-mini` 每 2 小时自动巡检官网并提交新版中文译文），客户端自动通过 **GitHub Raw + jsDelivr 双镜像**拉取同步；
  - **弹窗可视化本地直翻**：右上角点击「译文设置」即可一键选择 DeepSeek / 硅基流动 / Gemini / OpenAI / 本地 Ollama，配置仅保存在本地 `cache/config.json`，新版本发布秒级直翻并永久缓存；也支持无 Key 时一键复制指令让 Antigravity 写入。
- **浅色 / 深色双主题自适应**：自动跟随 Antigravity 桌面端当前主题切换配色，随时按 `Ctrl + Shift + U` 手动预览，按 `Esc` 或点击遮罩关闭。

## 环境要求

- **Node.js**：`>= 18`（仅使用 Node 内置模块，无需 `npm install`）
- **无需任何其他插件或前置依赖**

## 快速开始（1 分钟上手）

### 方式一：终端一键安装（推荐）

将仓库克隆到 Antigravity 全局插件目录，执行一键安装即可：

**Windows (PowerShell)**

```powershell
git clone https://github.com/BLR-vv/antigravity-update-preview.git "$env:USERPROFILE\.gemini\config\plugins\antigravity-update-preview"
cd "$env:USERPROFILE\.gemini\config\plugins\antigravity-update-preview"
node runtime/install.mjs install
```

**macOS / Linux**

```bash
git clone https://github.com/BLR-vv/antigravity-update-preview.git ~/.gemini/config/plugins/antigravity-update-preview
cd ~/.gemini/config/plugins/antigravity-update-preview
node runtime/install.mjs install
```

> **首次生效提示**：
> - `install` 会自动为桌面/开始菜单中的 Antigravity 快捷方式补加 `--remote-debugging-port=0`（Windows/Linux）并启动本地后台服务（Windows 自动注册开机自启）。
> - 如果执行安装时 Antigravity 已经打开且此前未带 `--remote-debugging-port` 参数，**下次重启 Antigravity 即可自动生效**；如果想立刻体验，直接执行：
>   ```bash
>   node runtime/install.mjs relaunch
>   ```
> - 按 `Ctrl + Shift + U` 即可立即弹出当前更新内容预览框。

### 方式二：让 Antigravity Agent 帮你安装

直接把本仓库地址发给 Antigravity，输入：
> 帮我把 `https://github.com/BLR-vv/antigravity-update-preview` 克隆到 `~/.gemini/config/plugins/antigravity-update-preview` 并运行 `node runtime/install.mjs install` 完成安装。

## 日常使用与翻译新版本

- **查看更新预览**：点击 Antigravity 左下角「Update Available / 发现可用更新」按钮，或随时按 `Ctrl + Shift + U`。
- **新版本一键翻译入库**：在 Antigravity 中直接说：
  - `查看 Antigravity 最新版本的更新内容并翻译成中文`
  - `把最新待更新版本的中文更新说明写入更新预览插件缓存`
  内置 `update-preview` 技能会自动调用本地接口将译文保存到 `cache/translations.json` 并即时生效。

## 常用管理命令

在插件根目录下执行：

```bash
# 查看后台服务、前端注入模式与挂载状态
node runtime/install.mjs status

# 查看当前抓取到的版本与更新日志 JSON（加 --force 强制刷新官网日志）
node runtime/install.mjs info --force

# 安装 / 修复快捷方式参数、开机自启（Windows）并启动后台服务
node runtime/install.mjs install

# 一键以 --remote-debugging-port=0 重启 Antigravity 并立即挂载弹窗
node runtime/install.mjs relaunch

# 启动 / 停止 / 重启后台服务
node runtime/install.mjs start
node runtime/install.mjs stop
node runtime/install.mjs restart

# 完整卸载（移除实时注入弹窗、停止服务、取消开机自启、还原快捷方式参数与自定义块）
node runtime/install.mjs uninstall
```

## 可选环境变量

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `AG_UPDATE_PREVIEW_PORT` | `47621` | 自定义本地回环服务端口（修改后请重新执行 `node runtime/install.mjs install`） |
| `AG_UPDATE_PREVIEW_TRANSLATIONS_URL` | GitHub 仓库 `default-translations.json` | 云端精校译文同步地址（设为 `off` 可关闭自动同步） |
| `AG_TRANSLATE_API_KEY` | 空（可选） | 配置后发现未缓存新版本时自动调用 OpenAI 兼容 API 翻译并写入本地缓存 |
| `AG_TRANSLATE_API_BASE` | `https://api.openai.com/v1` | 可选，自定义 OpenAI 兼容接口地址（如 DeepSeek / 硅基流动 / 本地 Ollama） |
| `AG_TRANSLATE_MODEL` | `gpt-4o-mini` | 可选，配合 `AG_TRANSLATE_API_KEY` 使用的模型名称 |
| `AG_UPDATE_PREVIEW_MODE` | `auto` | 挂载模式：`auto`（默认自动选择）、`standalone`（强制使用内置 CDP 注入器）、`theme-patch`（强制复用 `theme-patch`） |
| `AG_THEME_PATCH_USER_DIR` | `~/.gemini/antigravity/theme-patch/user` | 自定义 `theme-patch` 用户目录路径（仅在 `theme-patch` 模式下使用） |

## 目录结构

```text
antigravity-update-preview/
├── plugin.json                        # Antigravity 插件清单
├── assets/
│   ├── logo.svg                       # 插件图标
│   ├── preview-light.png              # 浅色模式实机预览图
│   ├── preview-dark.png               # 深色模式中文预览图
│   └── preview-en.png                 # 深色模式原文切换预览图
├── skills/update-preview/SKILL.md     # 配套 Agent 技能（查询、翻译入库、生命周期管理）
└── runtime/
    ├── install.mjs                    # 一键安装 / 重启客户端 / 启停 / 卸载 CLI
    ├── server.mjs                     # 127.0.0.1 本地轻量更新日志服务
    ├── sync-translations.mjs          # GitHub Actions 定时自动同步并翻译脚本
    ├── cdp-injector.mjs               # 内置零依赖 CDP 前端注入器（兼容 Node 18+）
    ├── frontend-module.js             # 桌面前端拦截与二次确认弹窗模块
    ├── frontend-style.css             # 弹窗浅色 / 深色双主题样式
    └── default-translations.json      # 内置中文译文基线
```

> 运行时生成的缓存、日志、PID、启动脚本与快捷方式还原记录均存放在 `cache/` 目录（已被 `.gitignore` 忽略），不会污染源码目录。

## 隐私与安全说明

- 后台服务仅绑定 `127.0.0.1` 回环地址，并严格校验请求 `Origin` 仅允许本地回环来源。
- 内置 CDP 注入器仅连接本机 `127.0.0.1` 的 Antigravity 主窗口，严格跳过内置浏览器标签页和外部网页。
- 网络请求仅访问官方公开更新日志 `https://antigravity.google/docs/changelog.md` 与可选云端译文 JSON，不收集或上报任何本地数据。
