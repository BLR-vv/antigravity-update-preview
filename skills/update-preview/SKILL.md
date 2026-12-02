---
name: update-preview
description: Manage the Antigravity Update Preview confirmation plugin, inspect pending desktop app updates and official release notes, translate new releases into Chinese and persist them into the local popup cache, or check/restart/uninstall the background helper daemon.
---

# Antigravity 更新预览确认助手

本技能用于配合 `antigravity-update-preview` 插件，帮助用户查看 Antigravity 桌面端待更新版本的官方更新内容、为新版本生成并保存中文译文缓存，以及管理后台服务与前端弹窗挂载（插件内置零依赖 CDP 注入器，无需额外安装其他补丁；若本机已安装 `theme-patch` 也会自动无缝兼容）。

> **路径约定**：插件根目录 `<plugin-root>` 为本 `SKILL.md` 所在目录的上两级目录（通常位于 `~/.gemini/config/plugins/antigravity-update-preview`）。执行下方命令时，请先切换到 `<plugin-root>` 或将相对路径替换为实际的 `<plugin-root>` 路径。

## 1. 查询当前更新状态与最新更新日志

在 `<plugin-root>` 目录下运行：

```bash
node runtime/install.mjs status
node runtime/install.mjs info --force
```

- 若服务尚未启动，可先执行 `node runtime/install.mjs start`。
- 若 `status` 返回了 `nextStep`（例如独立模式下当前运行的 Antigravity 未携带 `--remote-debugging-port` 启动），可按提示引导用户重启客户端或运行 `node runtime/install.mjs relaunch`。

## 2. 将新版本的中文翻译写入弹窗缓存

本地服务会按优先级合并：内置 `runtime/default-translations.json` → 云端仓库同步译文 → 用户本地 `cache/translations.json`（若配置了 `AG_TRANSLATE_API_KEY` 也会自动调用 LLM 翻译并写入缓存）。

当检测到官方发布了尚无中文译文的新版本（返回数据中某版本缺少 `zh` 字段）或需要 AI 精修译文时：

1. 读取 `info --force` 中该版本的英文 `headline`、`summary`、`improvements`、`fixes`（及 `otherSections`）。
2. 将其翻译为自然、准确的简体中文，保持条目一一对应。
3. **优先通过本机接口保存译文**（无需手动定位文件，自动写入 `<plugin-root>/cache/translations.json` 并立即热生效）：

```bash
# POST http://127.0.0.1:47621/api/save-translation
# Content-Type: application/json
{
  "version": "2.37.0",
  "translation": {
    "headline": "中文主标题",
    "summary": "中文版本概述",
    "improvements": ["改进 1", "改进 2"],
    "fixes": ["修复 1", "修复 2"]
  }
}
```

也可直接编辑 `<plugin-root>/cache/translations.json`（以版本号为键，会与插件内置译文自动合并，用户译文优先）。保存后无需重启客户端或服务，再次点击更新按钮（或按 `Ctrl + Shift + U`）弹窗会立即显示中文，并支持一键切换英文原文。

## 3. 安装、重启与卸载

在 `<plugin-root>` 目录下运行：

```bash
# 首次安装或修复快捷方式参数、开机自启（Windows）并启动后台服务
node runtime/install.mjs install

# 独立模式下立即以 --remote-debugging-port=0 重启 Antigravity 并挂载弹窗
node runtime/install.mjs relaunch

# 仅重启后台服务
node runtime/install.mjs restart

# 完整卸载（移除实时注入弹窗、停止服务、取消开机自启、还原快捷方式参数与自定义注入块）
node runtime/install.mjs uninstall
```
