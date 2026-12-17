# 千星奇域素材搜索 · Antigravity 插件 (`ugc-asset-search`)

面向 **Google Antigravity** 的一体化纯插件（无需额外安装 Skill，无需 `npm install` 依赖）。内置云端目录同步、本机极速检索以及对话内联试听卡片，支持搜索原神「千星奇域（Miliastra Wonderland）」的音效、视觉特效与背景音乐（BGM）。

> **同系列仓库**
> - Codex 版：[xiaomoL444/ugc-asset-search-codex-skill](https://github.com/xiaomoL444/ugc-asset-search-codex-skill)
> - DeepSeek Harness (DSH) 版：[xiaomoL444/ugc-asset-search-dsh-plugin](https://github.com/xiaomoL444/ugc-asset-search-dsh-plugin)
> - 在线网页版：[https://tool.xiaomol444.xyz/AISearch](https://tool.xiaomol444.xyz/AISearch)

---

## 运行前提

- **Node.js 22+**（需确保系统 `PATH` 中的 `node -v` >= 22）
- 首次搜索需联网访问公开 OSS（`https://oss.xiaomol444.xyz`）同步目录索引与检索指引，之后自动缓存在本机 `~/.cache/ugc-asset-search-v1/`（与 Codex / DSH 版共用缓存，无需重复下载）。

---

## 安装方式

### 方式 1：在 Antigravity 中通过 URL 一键安装
1. 打开 **Antigravity → Customizations → Plugins**。
2. 选择 **Install from URL**，粘贴本仓库地址：
   ```text
   https://github.com/xiaomoL444/ugc-asset-search-antigravity-plugin
   ```

### 方式 2：通过 `agy` CLI 安装
```bash
agy plugin install https://github.com/xiaomoL444/ugc-asset-search-antigravity-plugin
```

更新时可以重新执行这条命令，从 GitHub 拉取当前版本。用 `agy plugin list --json` 核对插件版本和启用状态。插件更新与素材目录同步各自独立。

### 方式 3：手动下载放置
1. 下载本仓库（或 Releases 中的压缩包），将文件夹放到 Antigravity 插件目录：
   - **Windows**：`%USERPROFILE%\.gemini\config\plugins\ugc-asset-search\`
   - **macOS / Linux**：`~/.gemini/config/plugins/ugc-asset-search/`
2. 重启或刷新 Antigravity（若之前装过旧版 `ugc-audio-card` 或旧版 `ugc-asset-search` Skill，请先删除或禁用旧版本避免冲突）。

---

## 使用方式

无需输入斜杠命令，新开对话后直接用自然语言提问即可（[rules/AGENTS.md](./rules/AGENTS.md) 会在启用插件后自动生效）：

- 「帮我找几个适合按键提示的清脆 UI 音效」
- 「找一些带火焰爆炸声的战斗特效」
- 「推荐几首适合主城日常的轻松背景音乐」
- 连续追问：「再来几个」「换一批」「要更短促一点的」「只要独立音效不要特效音轨」
- 「现在不同步资产，能查到 7.3 的素材吗？」每次重新检查本机目录，保持离线。

默认每轮推荐 15 个不同素材，可以指定数量。多个方案可分次检索，最终推荐在一次卡片调用中合并展示。

---

## 内置 MCP 工具（`server.mjs`）

| 工具名 | 用途 |
| :--- | :--- |
| `get_asset_cache_status` | 只读检查本地目录，传 `giVersion` 可核对指定版本的数量 |
| `prepare_catalog` | 检查或同步云端目录与检索指引，返回系统语言及资产统计 |
| `search_assets` | 按特征词、用途、名称或 ID 检索（支持 `queries` 批量查询） |
| `get_asset_details` | 获取指定素材 ID 的完整本地化元数据与预览链接 |
| `show_asset_cards` | 接收去重后的完整列表与 `totalSelected`，在对话中一次展示可展开、可分页的试听和预览卡片 |
| `show_audio_50419` | 单条音效 `sound:50419` 播放自测 |
