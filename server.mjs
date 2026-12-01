import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { getCardItems, getDetails, prepareCatalog, searchCatalog } from './catalog-service.mjs';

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
  searchType: { enum: ['both', 'feature', 'name'], description: 'Use feature for acoustic/visual traits, both for gameplay use + features, name for exact title matching.' },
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
  limit: { type: 'integer', minimum: 1, maximum: 50 },
  locale: { enum: locales },
};

const prepareTool = readOnlyTool({
  name: 'prepare_catalog',
  title: '准备千星奇域素材目录',
  description: 'Check or sync the local Miliastra Wonderland asset catalog and return system locale, asset counts, and searchGuidance rules. Call this first on a new asset search.',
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
  description: 'Search the local Miliastra Wonderland catalog by sound, visual features, gameplay use, name, or ID. Supports either a single query or a batch of up to 8 queries via queries[].',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      ...singleQueryProperties,
      offline: { type: 'boolean' },
      queries: {
        type: 'array',
        minItems: 1,
        maxItems: 8,
        description: 'Batch 1 to 8 parallel queries with different keyword angles.',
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
  description: 'Fetch full localized metadata and preview links for 1 to 20 candidate resource IDs returned by search_assets.',
  inputSchema: {
    type: 'object',
    required: ['ids'],
    additionalProperties: false,
    properties: {
      ids: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', pattern: assetIdPattern } },
      locale: { enum: locales },
    },
  },
});

const resultsTool = inlineTool(resultsUri, {
  name: 'show_asset_cards',
  title: '展示千星奇域素材卡片',
  description: 'Render ordered asset results from search_assets as inline sound, effect and BGM preview cards. Supply actual resource IDs found in this session.',
  inputSchema: {
    type: 'object', required: ['assets'], additionalProperties: false,
    properties: {
      assets: {
        type: 'array', minItems: 1, maxItems: 50,
        items: {
          type: 'object', required: ['id'], additionalProperties: false,
          properties: {
            id: { type: 'string', pattern: assetIdPattern },
            reason: { type: 'string', maxLength: 300 },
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
  if (!Array.isArray(assets) || !assets.length || assets.length > 50
    || assets.some(item => typeof item?.id !== 'string' || !assetId.test(item.id))
    || (input.locale !== undefined && !locales.includes(input.locale))) {
    throw { code: -32602, message: 'Expected one to fifty valid resource IDs and a supported locale' };
  }
  return {
    assets: assets.map(({ id, reason, matchType, audioMatch }) => ({
      id,
      reason: typeof reason === 'string' ? reason.slice(0, 300) : undefined,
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
      };
    }
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: [prepareTool, searchTool, detailsTool, resultsTool, sampleTool] };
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
        if (!Array.isArray(args.ids) || !args.ids.length || args.ids.length > 20) {
          throw { code: -32602, message: 'Expected 1 to 20 valid resource IDs' };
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
