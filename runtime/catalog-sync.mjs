/** Shared by the three local clients. Only the public release marker controls refresh. */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const schema = 1;
const kinds = ['sound', 'effect', 'bgm'];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const facets = new Set(['feature', 'suggestion', 'audio', 'audioSuggestion']);

async function fetchJson(oss, path, maxBytes) {
  const response = await fetch(oss + '/' + path + '?_t=' + Date.now(), {
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok || !response.body) throw new Error(path + ' returned HTTP ' + response.status);
  if (Number(response.headers.get('content-length')) > maxBytes) throw new Error(path + ' exceeds its size limit');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error(path + ' exceeds its size limit');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  return { value: JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u, '')), hash: sha256(bytes) };
}

async function marker(oss) {
  const { value } = await fetchJson(oss, 'AISearch/index.json', 65_536);
  if (typeof value?.data !== 'string' || !value.data.trim() || value.data.length > 256) throw new Error('Invalid AISearch release marker');
  return value.data.trim();
}

export async function saveCache(directory, file, snapshot) {
  await mkdir(directory, { recursive: true });
  const pending = join(directory, randomUUID() + '.tmp');
  try {
    await writeFile(pending, JSON.stringify(snapshot), { flag: 'wx' });
    await rename(pending, file);
  } finally {
    await rm(pending, { force: true });
  }
}

// 0.3.6 could serialize an empty, entirely excluded identity shard. Never discard
// an active shard. A cache with missing project data must be downloaded again.
export function usableShards(lexical) {
  if (lexical?.format !== 'sharded-uint32-base64-v1') return [{ lexical }];
  const shards = lexical.shards;
  if (Array.isArray(shards) && shards.length === 4 && shards[0]?.lexical == null
      && Array.isArray(shards[0]?.excludeKinds) && kinds.every(kind => shards[0].excludeKinds.includes(kind))
      && kinds.every((kind, i) => {
        const docs = shards[i + 1]?.lexical?.docs;
        return Array.isArray(docs) && docs.some(doc => typeof doc?.[0] === 'string' && doc[0].startsWith(kind + ':'));
      })) {
    return shards.slice(1);
  }
  return shards;
}

export function usableCache(catalog) {
  if (!Array.isArray(catalog?.assets) || !catalog.assets.length || typeof catalog.indexVersion !== 'string') return false;
  const shards = usableShards(catalog.lexical);
  if (!Array.isArray(shards) || !shards.length) return false;
  const known = new Map();
  for (const row of catalog.assets) {
    if (!kinds.includes(row?.kind) || !/^\d{1,12}$/u.test(row.id)
        || row.resourceId !== row.kind + ':' + row.id || known.has(row.resourceId)) return false;
    known.set(row.resourceId, row.kind);
  }
  const remaining = new Set(known.keys());
  for (const shard of shards) {
    const index = shard?.lexical;
    if (index?.format !== 'uint32-base64-v1' || !Array.isArray(index.docs)
        || !index.postings || typeof index.postings !== 'object' || Array.isArray(index.postings)
        || !Object.keys(index.postings).length || (shard.excludeKinds != null && !Array.isArray(shard.excludeKinds))) return false;
    for (const doc of index.docs) {
      if (!Array.isArray(doc) || !known.has(doc[0]) || !facets.has(doc[1])
          || !Number.isInteger(doc[2]) || doc[2] < 1) return false;
      if (doc[1] === 'feature' && !shard.excludeKinds?.includes(known.get(doc[0]))) remaining.delete(doc[0]);
    }
  }
  if (remaining.size) return false;
  if (catalog.lexical.shards) catalog.lexical.shards = shards;
  return true;
}

async function readCache(file) {
  try {
    const modified = (await stat(file)).mtimeMs;
    const snapshot = JSON.parse(await readFile(file, 'utf8'));
    const oldShards = snapshot?.catalog?.lexical?.shards;
    if (snapshot?.schema === schema && typeof snapshot.release === 'string' && snapshot.release
        && snapshot.media?.effect && snapshot.media?.bgm && usableCache(snapshot.catalog)) {
      return { snapshot, modified, repaired: oldShards !== snapshot.catalog.lexical.shards };
    }
  } catch (error) {
    if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error;
  }
  return null;
}

async function download({ oss, runtime, builder, preview }) {
  const { buildIdentityCatalog, dictionary, SOURCES, LOCALES } = (await import(builder)).default;
  const { verifyAssetFeatureSidecar, normalizeAssetFeatureResources, computeAssetFeatureSourceHash,
    computeAssetCatalogVersion } = await import(new URL('asset-features.mjs', runtime));
  const { compileLexicalIndex, searchAssets } = await import('./asset-search.mjs');
  const snapshots = [], translations = new Map();
  // Each of the 15 dictionaries is shared by the titles and the feature metadata.
  for (const source of SOURCES) {
    const base = source.project + '/';
    const { value: data } = await fetchJson(oss, base + 'data.json', 16_000_000);
    const files = await Promise.all(LOCALES.map(async locale => {
      const lang = locale.toLowerCase();
      return [lang, await fetchJson(oss, base + 'i18n/' + lang + '.json', 12_000_000)];
    }));
    const table = Object.fromEntries(files);
    translations.set(source.kind, table);
    const dictionaries = Object.fromEntries(LOCALES.map(locale =>
      [locale, dictionary(table[locale.toLowerCase()].value, source.namespace)]));
    snapshots.push({ ...source, data, dictionaries });
  }
  const identities = buildIdentityCatalog(snapshots);
  const data = Object.fromEntries(snapshots.map(row => [row.kind, row.data]));
  const media = preview(data.effect, data.bgm);
  const hashes = {}, shards = [], assets = [];
  const coverage = identities.coverage;
  coverage.describedAssetCount = coverage.describedAudioAssetCount = 0;
  for (const { kind, project } of SOURCES) {
    const { value: raw, hash } = await fetchJson(oss, project + '/features.json', 48_000_000);
    const files = Object.entries(translations.get(kind));
    const dictionaries = Object.fromEntries(files.map(([lang, file]) => [lang, file.value]));
    const dictionaryHashes = Object.fromEntries(files.map(([lang, file]) => [lang, file.hash]));
    const matching = raw?.baseIndexVersion === identities.indexVersion;
    const precompiled = raw?.lexical != null;
    // Verify the publisher's hashes, compiled header, references and every ID first.
    // For a different source generation, use only the verified descriptions. Never
    // attach its precompiled postings to the new identity table.
    const sidecar = await verifyAssetFeatureSidecar(raw, {
      project, kind, dictionaries, requireCompiled: precompiled,
      identities: matching ? identities : identities.assets,
    });
    hashes[kind] = sidecar.i18nSource === 'project-i18n-v1'
      ? await computeAssetFeatureSourceHash(hash, dictionaryHashes) : hash;
    const rows = normalizeAssetFeatureResources(sidecar, identities);
    const lexical = matching && precompiled ? sidecar.lexical : compileLexicalIndex({ assets: rows });
    shards.push({ lexical });
    for (const asset of rows) {
      const described = Object.keys(asset.description).length > 0;
      const audio = Object.keys(asset.audio.description).length > 0 || Object.keys(asset.audio.detailedDescription).length > 0;
      if (described) { coverage.descriptions[kind]++; coverage.describedAssetCount++; }
      if (audio) coverage.audioDescriptions++;
      if (kind === 'effect' ? audio : described) coverage.describedAudioAssetCount++;
      if (Object.keys(asset.detailedDescription).length) coverage.detailedDescriptions++;
      for (const locale of LOCALES) if (asset.description[locale]) coverage.descriptionLocales[locale]++;
      assets.push(asset);
    }
    translations.delete(kind);
  }
  // The three project shards already cover every kind, including title-only rows.
  const catalog = { ...identities, assets, baseIndexVersion: identities.indexVersion,
    indexVersion: await computeAssetCatalogVersion(identities.indexVersion, hashes),
    lexical: { format: 'sharded-uint32-base64-v1', shards } };
  if (!usableCache(catalog)) throw new Error('Incomplete local search index');
  const env = { ASSET_SEARCH_CATALOG: catalog, RETRIEVAL_MODE: 'keyword' };
  for (const kind of kinds) {
    // Numeric IDs have a separate fast path and cannot test posting lists.
    const example = assets.find(a => a.kind === kind && /\p{L}/u.test(a.titles['zh-CN']));
    if (!example) continue;
    const result = await searchAssets({ scope: kind, query: example.titles['zh-CN'], includeEffectAudio: false, limit: 1 }, env);
    if (!result.candidates.length) throw new Error('Empty keyword index for ' + kind);
  }
  return { catalog, media };
}

export function createCatalogSync(options) {
  const { oss, mediaSchema, checkInterval } = options;
  return async (directory, { offline, force }) => {
    const file = join(directory, 'catalog.json');
    let cached = await readCache(file);
    if (offline) {
      if (!cached) throw new Error('Run sync with network access before searching offline');
      return { ...cached.snapshot, status: 'offline' };
    }
    // Check the surviving project shards before persisting a legacy repair.
    // This runs once on migration, never on the normal offline search path.
    if (cached?.repaired) {
      const { computeLexicalIndexHash } = await import(new URL('asset-features.mjs', options.runtime));
      for (const { lexical } of cached.snapshot.catalog.lexical.shards) {
        if (!lexical.integrityHash || await computeLexicalIndexHash(lexical) !== lexical.integrityHash) {
          cached = null;
          break;
        }
      }
    }
    const currentMedia = cached?.snapshot.media.schema === mediaSchema;
    if (!force && currentMedia && !cached.repaired && Date.now() - cached.modified < checkInterval) {
      return { ...cached.snapshot, status: 'cached' };
    }
    try {
      const release = await marker(oss);
      if (currentMedia && release === cached.snapshot.release) {
        if (cached.repaired) await saveCache(directory, file, cached.snapshot);
        else {
          const checked = new Date();
          await utimes(file, checked, checked);
        }
        return { ...cached.snapshot, status: 'current' };
      }
      const next = { schema, release, ...await download(options) };
      if (await marker(oss) !== release) throw new Error('The cloud catalog changed during sync. Try syncing again.');
      await saveCache(directory, file, next);
      return { ...next, status: 'synced' };
    } catch (error) {
      if (!cached) throw new Error('Initial cloud sync failed: ' + error.message, { cause: error });
      return { ...cached.snapshot, status: 'stale', syncError: error.message };
    }
  };
}
