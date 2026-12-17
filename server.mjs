import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { getAssetCacheStatus, getCardItems, getDetails, prepareCatalog, searchCatalog } from './catalog-service.mjs';

const { version } = JSON.parse(await readFile(new URL('plugin.json', import.meta.url), 'utf8'));
const mimeType = 'text/html;profile=mcp-app';
const sampleUri = 'ui://ugc-asset-search/sound-50419.html';
const resultsUri = 'ui://ugc-asset-search/results-v2.html';
const previousResultsUri = 'ui://ugc-asset-search/results-v1.html';
const ossOrigin = 'https://oss.xiaomol444.xyz';
const musicOrigin = 'https://music.163.com';
const assetOrigin = 'https://tool.xiaomol444.xyz';
const assetIdPattern = '^(sound|effect|bgm):[0-9]{1,12}$';
const assetId = new RegExp(assetIdPattern, 'u');
const locales = ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ru-RU'];
const audioUrl = `${ossOrigin}/ugc-tool-data/SoundEffectPlayer/audio/50419.mp3`;

const [sampleTemplate, resultsTemplate, styles, script] = await Promise.all(
  ['card.html', 'results.html', 'dist/results.css', 'dist/results.js'].map(name => readFile(new URL(name, import.meta.url), 'utf8')),
);
const sampleHtml = sampleTemplate.replace('AUDIO_URL_PLACEHOLDER', audioUrl);
const resultsHtml = resultsTemplate.replace('/* RESULTS_STYLE */', () => styles)
  .replace('/* RESULTS_SCRIPT */', () => script.replace(/<\/script/giu, '<\\/script'));

function readOnlyTool(descriptor) {
  return {
    ...descriptor,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  };
}

function inlineTool(uri, descriptor) {
  return {
    ...readOnlyTool(descriptor),
    _meta: {
      ui: { resourceUri: uri },
      'openai/ui': { preferredModelDisplayMode: 'inline' },
      'openai/outputTemplate': uri,
    },
  };
}

const singleQueryProperties = {
  query: { type: 'string', description: 'Short descriptive keywords, asset name, or resource ID.' },
  scope: { enum: ['all', 'sound', 'effect', 'bgm'], description: 'Asset category scope.' },
  matchOn: { enum: ['any', 'audio', 'visual'], description: 'Evidence source: audio for sound/BGM or effect audio tracks, visual for effects.' },
  includeEffectAudio: { type: 'boolean', description: 'When scope is sound, whether to include effects with audio tracks. Default false.' },
  searchType: { enum: ['both', 'feature', 'suggestion'], description: 'Use feature for acoustic/visual traits, suggestion for uses or both for all evidence. Enter a name or ID directly in query.' },
  filters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      hasAudio: { type: 'boolean' },
      isLoop: { type: 'boolean' },
      minDuration: { type: 'number', minimum: 0 },
      maxDuration: { type: 'number', minimum: 0 },
    },
  },
  excludeIds: { type: 'array', items: { type: 'string', pattern: assetIdPattern } },
  cursor: { type: 'string' },
  limit: { type: 'integer', minimum: 1 },
  locale: { enum: locales },
};

const statusTool = readOnlyTool({
  name: 'get_asset_cache_status',
  title: '检查千星奇域本机素材缓存',
  description: 'Always call again this turn to check current cache state, catalog version or offline availability. Pass giVersion for game-version questions. Reads only the on-disk catalog and probes one ID. Never syncs or opens cards. 询问现在不同步能否查到某版本的素材时，每轮重新检查。',
  inputSchema: {
    type: 'object', additionalProperties: false,
    properties: { giVersion: { type: 'string', pattern: '^\\d+(?:\\.\\d+)+$', description: 'Exact game version such as 7.3' } },
  },
});

const prepareTool = readOnlyTool({
  name: 'prepare_catalog',
  title: '准备千星奇域素材目录',
  description: 'Prepare locale and guidance for new recommendations. Checks OSS by default. For current cache, local versions or offline availability call get_asset_cache_status first. Set offline=true if synchronization is prohibited.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      forceSync: { type: 'boolean', description: 'Force refresh catalog and guidance from cloud OSS.' },
      offline: { type: 'boolean', description: 'Use local cached catalog only without network access.' },
    },
  },
});

const searchTool = readOnlyTool({
  name: 'search_assets',
  title: '检索千星奇域素材',
  description: 'Search Miliastra assets by sound, visual features, use, name or ID. Supports queries[] and multiple calls. Use offline=true after preparing or when sync is prohibited. Select 15 distinct assets across the turn unless asked otherwise. Show all final selections together via show_asset_cards.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      ...singleQueryProperties,
      offline: { type: 'boolean' },
      queries: {
        type: 'array',
        minItems: 1,
        description: 'Batch multiple queries with different keyword angles.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: singleQueryProperties,
        },
      },
    },
  },
});

const detailsTool = readOnlyTool({
  name: 'get_asset_details',
  title: '读取千星奇域素材详情',
  description: 'Fetch full localized metadata and preview links for candidate resource IDs returned by search_assets.',
  inputSchema: {
    type: 'object',
    required: ['ids'],
    additionalProperties: false,
    properties: {
      ids: { type: 'array', minItems: 1, items: { type: 'string', pattern: assetIdPattern } },
      locale: { enum: locales },
    },
  },
});

const resultsTool = inlineTool(resultsUri, {
  name: 'show_asset_cards',
  title: '展示千星奇域素材卡片',
  description: 'Call exactly once per user turn after all searches and checks. Merge all chosen sounds, effects and BGM across all groups and pages into one flat array in recommendation order. Deduplicate by full resource ID. Never use cards to check candidates or call separately per group.',
  inputSchema: {
    type: 'object', required: ['totalSelected', 'assets'], additionalProperties: false,
    properties: {
      totalSelected: { type: 'integer', minimum: 1, description: 'Total number of distinct IDs across the complete selection for this turn.' },
      assets: {
        type: 'array', minItems: 1,
        items: {
          type: 'object', required: ['id'], additionalProperties: false,
          properties: {
            id: { type: 'string', pattern: assetIdPattern },
            reason: { type: 'string' },
            matchType: { enum: ['feature', 'suggestion'] },
            audioMatch: { type: 'boolean' },
          },
        },
      },
      locale: { enum: locales, description: 'Language for asset metadata and card controls. Defaults to the computer language.' },
    },
  },
  outputSchema: {
    type: 'object', required: ['items', 'missingIds'],
    properties: {
      items: { type: 'array', items: { type: 'object' } },
      missingIds: { type: 'array', items: { type: 'string' } },
      locale: { enum: locales },
    },
  },
});

const sampleTool = inlineTool(resultsUri, {
  name: 'show_audio_50419',
  title: '播放千星奇域音效 50419',
  description: 'Run the single-asset sound:50419 playback self-test. For normal search results, use show_asset_cards.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
});

function validateCardsInput(input) {
  const assets = input?.assets;
  if (!Array.isArray(assets) || !assets.length
    || assets.some(item => typeof item?.id !== 'string' || !assetId.test(item.id))
    || (input.locale !== undefined && !locales.includes(input.locale))) {
    throw { code: -32602, message: 'Expected at least one valid resource ID and a supported locale' };
  }
  const unique = new Map();
  for (const item of assets) if (!unique.has(item.id)) unique.set(item.id, item);
  // Older sessions may still have the 0.4.0 schema without totalSelected.
  if (Object.hasOwn(input, 'totalSelected') && input.totalSelected !== unique.size) {
    throw { code: -32602, message: 'Incomplete card selection. Submit all groups in one call. totalSelected must equal the number of distinct IDs.' };
  }
  return {
    assets: Array.from(unique.values(), ({ id, reason, matchType, audioMatch }) => ({
      id,
      reason: typeof reason === 'string' ? reason : undefined,
      matchType: matchType === 'suggestion' ? matchType : undefined,
      audioMatch: audioMatch === true,
    })),
    locale: input.locale,
  };
}

function readResource(uri) {
  const isResults = uri === resultsUri || uri === previousResultsUri;
  if (!isResults && uri !== sampleUri) throw { code: -32002, message: 'Resource not found' };
  return { contents: [{
    uri, mimeType, text: isResults ? resultsHtml : sampleHtml,
    _meta: {
      ui: { csp: {
        resourceDomains: [ossOrigin],
        ...(isResults ? { connectDomains: [ossOrigin], frameDomains: [musicOrigin] } : {}),
      } },
      'openai/ui': isResults
        ? { availableDisplayModes: ['inline', 'fullscreen'], preferredDisplayMode: 'inline' }
        : { availableDisplayModes: ['inline'] },
      'openai/widgetCSP': {
        resource_domains: [ossOrigin],
        ...(isResults ? { connect_domains: [ossOrigin], frame_domains: [musicOrigin], redirect_domains: [assetOrigin, musicOrigin] } : {}),
      },
    },
  }] };
}

async function responseFor(method, params) {
  switch (method) {
    case 'initialize': {
      const supported = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'];
      return {
        protocolVersion: supported.includes(params.protocolVersion) ? params.protocolVersion : '2025-11-25',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'ugc-asset-search', version },
        instructions: 'Check current Miliastra cache and version availability afresh with get_asset_cache_status. Never sync when asked to stay offline. For recommendations, combine all final IDs in one show_asset_cards call.',
      };
    }
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: [prepareTool, searchTool, detailsTool, resultsTool, sampleTool, statusTool] };
    case 'resources/list':
      return { resources: [
        { uri: resultsUri, name: 'asset-results', mimeType },
        { uri: sampleUri, name: 'sound-50419', mimeType },
      ] };
    case 'resources/templates/list':
      return { resourceTemplates: [] };
    case 'resources/read':
      return readResource(params.uri);
    case 'tools/call': {
      if (params.name === statusTool.name) {
        const data = await getAssetCacheStatus(params.arguments ?? {});
        return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
      }
      if (params.name === prepareTool.name) {
        const data = await prepareCatalog(params.arguments ?? {});
        return {
          content: [{ type: 'text', text: JSON.stringify(data) }],
          structuredContent: data,
        };
      }
      if (params.name === searchTool.name) {
        const data = await searchCatalog(params.arguments ?? {});
        return {
          content: [{ type: 'text', text: JSON.stringify(data) }],
          structuredContent: data,
        };
      }
      if (params.name === detailsTool.name) {
        const args = params.arguments ?? {};
        if (!Array.isArray(args.ids) || !args.ids.length) {
          throw { code: -32602, message: 'Expected at least one valid resource ID' };
        }
        const data = await getDetails(args);
        return {
          content: [{ type: 'text', text: JSON.stringify(data) }],
          structuredContent: data,
        };
      }
      if (params.name === resultsTool.name) {
        const result = await getCardItems(validateCardsInput(params.arguments));
        return {
          content: [{
            type: 'text', text: `已准备 ${result.items.length} 张素材卡片。${result.missingIds.length ? ` 本地目录未找到 ${result.missingIds.join('、')}。` : ''}`,
          }],
          structuredContent: result,
        };
      }
      if (params.name !== sampleTool.name || Object.keys(params.arguments ?? {}).length) {
        throw { code: -32602, message: 'Expected show_audio_50419 with no arguments' };
      }
      const result = await getCardItems({ assets: [{ id: 'sound:50419' }] });
      return {
        content: [{ type: 'text', text: '音效 sound:50419 · 场景物件_碰撞反馈_金属_02' }],
        structuredContent: { ...result, resourceId: 'sound:50419', audioUrl },
      };
    }
    default:
      throw { code: -32601, message: 'Method not found' };
  }
}

function write(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    write({ id: null, error: { code: -32700, message: 'Parse error' } });
    continue;
  }
  if (request?.id == null) continue;
  try {
    const result = await responseFor(request.method, request.params ?? {});
    write({ id: request.id, result });
  } catch (error) {
    write({ id: request.id, error: { code: error.code ?? -32603, message: error.message } });
  }
}
