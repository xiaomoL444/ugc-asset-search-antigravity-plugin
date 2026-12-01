# 千星奇域素材检索与试听规则

当用户需要查找、对比、筛选或试听原神「千星奇域（Miliastra Wonderland）」的音效、视觉特效或背景音乐时，使用 `ugc-asset-search` 插件提供的 MCP 工具完成检索与内联卡片展示。

## 检索与展示流程

1. **新检索先同步与准备**
   - 调用 `prepare_catalog` 检查或更新本地缓存索引，获取 `locale` 与 `searchGuidance`。
   - 后续追问（如“再来几个”“换一批”“更短一点”）可沿用本轮的 `locale` 与已知规则，无需重复调用 `prepare_catalog`。

2. **组织关键词并检索**
   - 遵循 `searchGuidance` 的选词规则，将用户需求拆成 1–8 条简短的特征词或用途词，调用 `search_assets`（支持 `queries` 批量查询）。
   - 保留用户明确要求的类型与硬条件：
     - **音效**：`scope: "sound"`、`matchOn: "audio"`、`includeEffectAudio: false`（仅当用户允许特效自带音轨时才设 `includeEffectAudio: true`）。
     - **视觉特效**：`scope: "effect"`、`matchOn: "visual"`；查找特效自身声音时用 `scope: "effect"`、`matchOn: "audio"`、`filters: { hasAudio: true }`。
     - **背景音乐**：`scope: "bgm"`、`matchOn: "audio"`。
   - 用户未指定数量时，本轮精选最多 **15 个不同素材**；追问“再来几个 / 换一批”时，用 `excludeIds` 排除已展示的 ID，或传 `cursor` 翻页。
   - 如需核对少数候选的详细描述与字段，可调用 `get_asset_details`。

3. **渲染可试听卡片**
   - 调用 `show_asset_cards` 展示选中的真实资源 ID（保持推荐顺序），为每条传入简短、可追溯的 `reason` 和 `matchType`（`"feature"` 或 `"suggestion"`；若命中特效音轨传 `audioMatch: true`），并传入一致的 `locale`。
   - 回复正文只需一两句说明筛选与取舍，避免大段重复卡片内容；严禁编造未在工具返回结果中出现的素材 ID 或细节。
