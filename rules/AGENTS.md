# 千星奇域素材检索与试听规则

当用户需要查找、对比、筛选或试听原神「千星奇域（Miliastra Wonderland）」的音效、视觉特效或背景音乐，或询问缓存、版本和离线可用性时，使用 `ugc-asset-search` 提供的 MCP 工具。

## 本机缓存与离线可用性

用户询问当前缓存、目录版本、现在能否查到素材，或明确要求不同步时，**每轮先调用 `get_asset_cache_status`**，追问也要重新检查。指定游戏版本时传入实际的 `giVersion`，例如 `"7.3"`。禁止凭历史对话、上一轮卡片、五分钟内的同步记录或其他目录推断。

- `missing` 代表本机没有素材目录，`invalid` 代表校验失败，`unavailable` 代表无法确认。此时停止检索并说明未同步。仅查状态或明确要求离线时，禁止自动同步、联网预览或替换缓存。
- `ready` 时根据 `release` 和 `matchingCount` 说明本机目录和指定版本的实际覆盖。零条仅表示本机未匹配，离线时无法确认云端最新情况。
- 询问具体素材还应使用 `search_assets` 并传 `offline: true`，或使用只读的 `get_asset_details`，按详情中的 `giVersion` 核对。只查状态时不展示卡片。

## 检索与展示流程

1. **准备选材**
   - 普通选材先调用 `prepare_catalog` 获取 `locale` 和 `searchGuidance`。离线选材时先按上节确认本地可用，再为准备和搜索传 `offline: true`。禁止同时指定离线和强制同步。
   - 用户指定搜索或显示语言时按要求执行，未指定时沿用系统语言。详情和卡片使用同一显示语言。原始名称和 ID 保持原样。
   - 远端指引仅用于选词、匹配和筛选。用户要求、离线约束和本插件的工具调用流程优先。

2. **组织关键词并检索**
   - 可多次调用 `search_assets`，也可以用 `queries` 批量检索。准备后传 `offline: true`。用 `feature` 查真实特征，`suggestion` 查建议用途，`both` 同时查两者。
   - 保留用户明确要求的类型与硬条件：
     - **音效**：`scope: "sound"`、`matchOn: "audio"`、`includeEffectAudio: false`（仅当用户允许特效自带音轨时才设 `includeEffectAudio: true`）。
     - **视觉特效**：`scope: "effect"`、`matchOn: "visual"`；查找特效自身声音时用 `scope: "effect"`、`matchOn: "audio"`、`filters: { hasAudio: true }`。
     - **背景音乐**：`scope: "bgm"`、`matchOn: "audio"`。
   - 用户指定数量时按要求设置 `limit`，要求全部时按需翻页。未指定时，本轮默认推荐 **15 个不同素材**，不足时按实际匹配数量展示。追问“再来几个 / 换一批”时，用 `excludeIds` 排除已展示的 ID，或传 `cursor` 翻页。
   - 如需核对少数候选的详细描述与字段，可调用 `get_asset_details`。

3. **全部方案合并后只展示一次**
   - 先完成全部检索和详情核对，合并所有方案、阶段、类型和分页的最终推荐，按完整 ID 去重并保留首次出现的顺序。没有命中时不出卡。
   - 每轮只调用一次 `show_asset_cards`，传入一个扁平的 `assets` 数组和去重后的 `totalSelected`。三组各 5 个不同素材时，一次传入全部 15 个。禁止逐组出卡或用卡片试查候选。
   - 每项使用真实 ID、简短且有依据的 `reason` 和 `matchType`，按需在理由里标明组名。命中特效音轨时传 `audioMatch: true`。按工具实际返回数量说明结果，缺失项单独说明。
