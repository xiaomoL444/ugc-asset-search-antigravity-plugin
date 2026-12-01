import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { detectSystemLanguage, resolveLocale } from './locale.mjs';

const oss = 'https://oss.xiaomol444.xyz/ugc-tool-data';
const playerSite = 'https://tool.xiaomol444.xyz';
const checkInterval = 5 * 60_000;
const cacheSchema = 1;
const mediaSchema = 2;
const maxGuidanceBytes = 65_536;
const runtime = new URL('./runtime/', import.meta.url);
const { createAssetCatalogLoader } = await import(new URL('asset-catalog-loader.mjs', runtime));
const { getAssetDetails, getCatalogInfo, searchAssets } = await import(new URL('asset-search.mjs', runtime));

let memorySnapshot = null;
let memoryGuidance = null;
let inflightLoad = null;

function defaultCacheDir() {
  return process.env.UGC_CATALOG_CACHE_DIR || join(homedir(), '.cache', 'ugc-asset-search-v1');
}

async function readCloudJson(path, maxBytes) {
  const response = await fetch(`${oss}/${path}`, {
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`);
  let bytes = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new Error(`${path} exceeds the metadata size limit`);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/u, ''));
}

async function releaseMarker() {
  const marker = await readCloudJson(`AISearch/index.json?_t=${Date.now()}`, 65_536);
  if (typeof marker?.data !== 'string' || !marker.data.trim() || marker.data.length > 256) {
    throw new Error('Invalid AISearch release marker');
  }
  return marker.data.trim();
}

function mediaPath(value, extensions) {
  if (typeof value !== 'string' || !value || value.length > 512 || /[\\:%?#\p{Cc}]/u.test(value)) return;
  const segments = value.split('/');
  if (segments.some(segment => !segment || segment === '.' || segment === '..' || segment.trim() !== segment)) return;
  if (!extensions.includes(value.split('.').at(-1).toLowerCase())) return;
  return segments.map(encodeURIComponent).join('/');
}

async function loadPreviewMetadata() {
  const [effects, music] = await Promise.all([
    readCloudJson('EffectPlayer/data.json', 12_000_000),
    readCloudJson('BgmPlayer/data.json', 4_000_000),
  ]);
  const effectRows = effects?.effectData;
  const songs = music?.data ?? music?.musicData;
  if (!effectRows || typeof effectRows !== 'object' || Array.isArray(effectRows) || !Array.isArray(songs)) {
    throw new Error('Invalid cloud preview metadata');
  }
  const effect = {};
  for (const [id, row] of Object.entries(effectRows)) {
    if (!/^\d{1,12}$/u.test(id) || String(row?.id) !== id) continue;
    const icon = mediaPath(row.icon, ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg']);
    const video = mediaPath(row.standPath, ['webm', 'mp4']);
    const tail = mediaPath(row.tailPath, ['webm', 'mp4']);
    const audio = row.hasAudio === true ? mediaPath(row.audioPath, ['m4a', 'mp3', 'ogg', 'wav', 'aac']) : undefined;
    effect[id] = { icon, video, tail, audio };
  }
  const bgm = {};
  for (const song of songs) {
    if (!/^\d{1,12}$/u.test(String(song?.id))) continue;
    const songId = Number(song.song_id);
    const albumId = Number(song.album_id);
    if (Number.isSafeInteger(songId) && songId > 0) {
      bgm[song.id] = {
        songId,
        ...(Number.isSafeInteger(albumId) && albumId > 0 ? { albumId } : {}),
      };
    }
  }
  if (!Object.keys(effect).length || !Object.keys(bgm).length) throw new Error('Cloud preview metadata is empty');
  return { schema: mediaSchema, effect, bgm };
}

async function loadCloudCatalog() {
  const env = { ASSET_FEATURES_BASE_URL: oss };
  const options = { indexDriven: true, timeoutMs: 30_000 };
  try {
    return await createAssetCatalogLoader(options).read(env);
  } catch (error) {
    if (error.code !== 'ASSET_FEATURES_INVALID') throw error;
    const builder = new URL('build-ai-asset-catalog.cjs', runtime);
    if (!existsSync(builder)) throw error;
    const { buildIdentityCatalog, readSnapshots } = (await import(builder)).default;
    const identities = buildIdentityCatalog(await readSnapshots(oss));
    return createAssetCatalogLoader({ ...options, identities }).read(env);
  }
}

async function readCache(file) {
  try {
    const modified = (await stat(file)).mtimeMs;
    const snapshot = JSON.parse(await readFile(file, 'utf8'));
    if (snapshot.schema === cacheSchema && snapshot.release && snapshot.catalog?.assets?.length
        && snapshot.media?.effect && snapshot.media?.bgm) {
      return { snapshot, modified };
    }
  } catch (error) {
    if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error;
  }
  return null;
}

async function saveCache(directory, file, snapshot) {
  await mkdir(directory, { recursive: true });
  const pending = join(directory, `${randomUUID()}.tmp`);
  try {
    await writeFile(pending, JSON.stringify(snapshot), { flag: 'wx' });
    await rename(pending, file);
  } finally {
    await rm(pending, { force: true });
  }
}

async function loadSnapshot(directory, { offline, force }) {
  const file = join(directory, 'catalog.json');
  if (offline && memorySnapshot) return { ...memorySnapshot, status: 'offline' };
  const cached = await readCache(file);
  if (offline) {
    if (!cached) throw new Error('Local catalog cache is missing. Run prepare_catalog with network access first.');
    memorySnapshot = cached.snapshot;
    return { ...cached.snapshot, status: 'offline' };
  }
  const currentMedia = cached?.snapshot.media.schema === mediaSchema;
  if (!force && currentMedia && Date.now() - cached.modified < checkInterval) {
    memorySnapshot = cached.snapshot;
    return { ...cached.snapshot, status: 'cached' };
  }
  try {
    const release = await releaseMarker();
    if (release === cached?.snapshot.release) {
      if (!currentMedia) {
        const media = await loadPreviewMetadata();
        if (await releaseMarker() !== release) throw new Error('The cloud catalog changed during sync. Try again.');
        const next = { ...cached.snapshot, media };
        await saveCache(directory, file, next);
        memorySnapshot = next;
        return { ...next, status: 'synced' };
      }
      const checked = new Date();
      await utimes(file, checked, checked);
      memorySnapshot = cached.snapshot;
      return { ...cached.snapshot, status: 'current' };
    }
    const [snapshot, media] = await Promise.all([loadCloudCatalog(), loadPreviewMetadata()]);
    if (snapshot.featureSync.markerVersion !== release || await releaseMarker() !== release) {
      throw new Error('The cloud catalog changed during sync. Try again.');
    }
    const next = { schema: cacheSchema, release, catalog: snapshot.catalog, media };
    await saveCache(directory, file, next);
    memorySnapshot = next;
    return { ...next, status: 'synced' };
  } catch (error) {
    if (!cached) throw new Error(`Initial cloud sync failed: ${error.message}`, { cause: error });
    memorySnapshot = cached.snapshot;
    return { ...cached.snapshot, status: 'stale', syncError: error.message };
  }
}

function extractSearchGuidance(source) {
  return source
    .split(/^(?:#{1,6}[ \t]+.*(?:JSON|输出格式|运行协议).*$|必须使用 locale 指定语言简洁回复.*最终仅返回一个 JSON 对象)/imu, 1)[0]
    .replace(/\\([_\[\]])/gu, '$1')
    .trim();
}

async function loadGuidance(directory, { offline, force }) {
  const file = join(directory, 'search-guidance.json');
  let cached;
  try {
    if ((await stat(file)).size <= 3 * maxGuidanceBytes) {
      const parsed = JSON.parse(await readFile(file, 'utf8'));
      if (parsed?.schema === 1 && typeof parsed.source === 'string' && Buffer.byteLength(parsed.source) <= maxGuidanceBytes
          && typeof parsed.version === 'string' && Number.isFinite(parsed.checkedAt) && extractSearchGuidance(parsed.source)) {
        cached = parsed;
      }
    }
  } catch {
    // Prompt cache failures leave the catalog usable.
  }
  const previous = cached ? { source: cached.source, version: cached.version } : {};
  if (offline) return { ...previous, status: cached ? 'offline' : 'unavailable' };
  if (!force && cached && Date.now() - cached.checkedAt < checkInterval) return { ...previous, status: 'cached' };
  try {
    const { createSystemPromptLoader } = await import(new URL('system-prompt.mjs', runtime));
    const source = await createSystemPromptLoader({ maxBytes: maxGuidanceBytes }).read();
    if (!extractSearchGuidance(source)) throw new Error('The site prompt has no search guidance');
    const version = createHash('sha256').update(source).digest('hex');
    await saveCache(directory, file, { schema: 1, source, version, checkedAt: Date.now() });
    return { source, version, status: version === cached?.version ? 'current' : 'synced' };
  } catch (error) {
    return { ...previous, status: cached ? 'stale' : 'unavailable', syncError: error.code ?? error.message };
  }
}

async function ensureCatalog({ offline = false, force = false, withGuidance = false } = {}) {
  const run = async () => {
    const directory = defaultCacheDir();
    const [snapshot, guidance] = await Promise.all([
      loadSnapshot(directory, { offline, force }),
      withGuidance ? loadGuidance(directory, { offline, force }) : Promise.resolve(memoryGuidance),
    ]);
    if (withGuidance) memoryGuidance = guidance;
    return { snapshot, guidance };
  };
  if (inflightLoad) {
    await inflightLoad.catch(() => {});
  }
  const task = run();
  inflightLoad = task;
  try {
    return await task;
  } finally {
    if (inflightLoad === task) inflightLoad = null;
  }
}

function cloudMedia(asset, media) {
  const id = asset.resourceId.split(':')[1];
  if (asset.kind === 'sound') return { audio: `${oss}/SoundEffectPlayer/audio/${id}.mp3` };
  if (asset.kind === 'effect') {
    const row = media.effect[id];
    if (!row) return {};
    const root = `${oss}/EffectPlayer`;
    return {
      icon: row.icon && `${root}/icon/${row.icon}`,
      video: row.video && `${root}/webm/${row.video}`,
      tail: row.tail && `${root}/webm/${row.tail}`,
      audio: row.audio && `${root}/audio/${row.audio}`,
    };
  }
  const record = media.bgm[id];
  const songId = typeof record === 'number' ? record : record?.songId;
  return songId ? {
    player: `https://music.163.com/outchain/player?type=2&id=${songId}&auto=0&height=66`,
    song: `https://music.163.com/song?id=${songId}`,
    ...(record?.albumId ? { cover: `${oss}/BgmPlayer/album_pic/${record.albumId}.jpg` } : {}),
  } : {};
}

function previewLinks(asset, media) {
  return { ...asset, href: new URL(asset.href, playerSite).href, media: cloudMedia(asset, media) };
}

function createSearchEnv(snapshot) {
  return { ASSET_SEARCH_CATALOG: snapshot.catalog, RETRIEVAL_MODE: 'keyword' };
}

export async function prepareCatalog({ forceSync = false, offline = false } = {}) {
  const { snapshot, guidance } = await ensureCatalog({ offline, force: forceSync, withGuidance: true });
  const env = createSearchEnv(snapshot);
  const { source, ...guidanceMetadata } = guidance ?? {};
  const systemLanguage = detectSystemLanguage();
  return {
    release: snapshot.release,
    catalogVersion: snapshot.catalog.indexVersion,
    status: snapshot.status,
    ...(snapshot.syncError ? { syncError: snapshot.syncError } : {}),
    ...(guidance ? { guidance: guidanceMetadata } : {}),
    counts: getCatalogInfo(env).counts,
    systemLanguage,
    locale: resolveLocale(systemLanguage),
    ...(source ? { searchGuidance: extractSearchGuidance(source) } : {}),
  };
}

export async function searchCatalog(input) {
  const offline = input?.offline === true;
  const { snapshot } = await ensureCatalog({ offline: offline || Boolean(memorySnapshot), force: false, withGuidance: false });
  const env = createSearchEnv(snapshot);
  const batch = Array.isArray(input?.queries);
  const queries = batch ? input.queries : [input];
  if (!queries.length || queries.length > 8) {
    throw { code: -32602, message: 'Pass one to eight queries' };
  }
  const results = await Promise.all(queries.map(async (query) => {
    if (!query || typeof query !== 'object' || Array.isArray(query)) {
      throw { code: -32602, message: 'Expected a query object' };
    }
    const { offline: _o, ...searchQuery } = query;
    const locale = resolveLocale(searchQuery.locale ?? input?.locale);
    const { candidates, ...result } = await searchAssets({ ...searchQuery, locale }, env);
    return { ...result, locale, items: candidates.map(asset => previewLinks(asset, snapshot.media)) };
  }));
  return {
    release: snapshot.release,
    catalogVersion: snapshot.catalog.indexVersion,
    status: snapshot.status,
    ...(batch ? { results } : results[0]),
  };
}

export async function getDetails(input) {
  const { snapshot } = await ensureCatalog({ offline: Boolean(memorySnapshot), force: false, withGuidance: false });
  const env = createSearchEnv(snapshot);
  const locale = resolveLocale(input?.locale);
  const { assets, missingIds } = getAssetDetails({ ids: input?.ids, locale }, undefined, env);
  return {
    release: snapshot.release,
    catalogVersion: snapshot.catalog.indexVersion,
    locale,
    items: assets.map(asset => previewLinks(asset, snapshot.media)),
    missingIds,
  };
}

export async function getCardItems(input) {
  const { snapshot } = await ensureCatalog({ offline: Boolean(memorySnapshot), force: false, withGuidance: false });
  const env = createSearchEnv(snapshot);
  const locale = resolveLocale(input?.locale);
  const items = [];
  const missingIds = [];
  const seen = new Set();

  for (const entry of input.assets) {
    const { id, reason, matchType, audioMatch } = entry;
    if (seen.has(id)) continue;
    seen.add(id);
    const result = getAssetDetails({ ids: [id], locale }, undefined, env);
    if (!result.assets.length) {
      missingIds.push(id);
      continue;
    }
    const asset = previewLinks(result.assets[0], snapshot.media);
    const effectAudio = asset.kind === 'effect' && audioMatch === true;
    items.push({
      resourceId: asset.resourceId,
      id: asset.id,
      kind: asset.kind,
      title: asset.title,
      duration: asset.duration,
      isLoop: asset.isLoop,
      href: asset.href,
      media: asset.media,
      summary: effectAudio ? asset.audioShortDescription : asset.shortDescription,
      description: (effectAudio ? asset.audioDescription : asset.description).slice(0, 650),
      keywords: (effectAudio ? asset.audioKeywords : asset.keywords).slice(0, 8),
      suggestedUses: (effectAudio ? asset.audioSuggestedUses : asset.suggestedUses).slice(0, 6),
      ...(effectAudio ? { audioMatch: true } : {}),
      ...(matchType === 'suggestion' ? { matchType } : {}),
      ...(typeof reason === 'string' && reason.trim() ? { reason: reason.trim().slice(0, 300) } : {}),
    });
  }
  return { items, missingIds, locale };
}
