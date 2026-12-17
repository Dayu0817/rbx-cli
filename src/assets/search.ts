import { AppError, errorInfo, id } from '../core/errors.js';
import type { HttpClient } from '../transport/http-client.js';
import { parseAssetId } from './download.js';

export const searchTypes = {
  audio: 'Audio',
  image: 'Decal',
  decal: 'Decal',
  model: 'Model',
  particle: 'Model',
  vfx: 'Model',
  plugin: 'Plugin',
  meshpart: 'MeshPart',
  video: 'Video',
  font: 'FontFamily',
} as const;
export const searchSorts = [
  'Relevance',
  'Trending',
  'Top',
  'AudioDuration',
  'CreateTime',
  'UpdatedTime',
  'Ratings',
] as const;
export interface AssetSearchOptions {
  type: keyof typeof searchTypes;
  limit?: number;
  pageToken?: string;
  sort?: (typeof searchSorts)[number];
  minDuration?: number;
  maxDuration?: number;
  user?: string;
  groupId?: string;
  roblox?: boolean;
}

type Entry = {
  asset: { id: number; name: string; assetTypeId: number; durationSeconds?: number };
  creator?: { creator?: string; name?: string };
};
export async function searchAssets(http: HttpClient, query: string, options: AssetSearchOptions) {
  const { type, limit = 25, minDuration, maxDuration, sort = 'Relevance' } = options;
  if (
    !Object.hasOwn(searchTypes, type) ||
    !searchSorts.includes(sort) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    throw new AppError('ARGUMENT_ERROR', 'Choose a supported type, sort and limit of 1–100.');
  if ([options.user, options.groupId, options.roblox].filter(Boolean).length > 1)
    throw new AppError('ARGUMENT_ERROR', 'Choose one creator filter.');
  if (
    [minDuration, maxDuration].some(
      (v) => v !== undefined && (type !== 'audio' || !Number.isSafeInteger(v) || v < 0),
    ) ||
    (minDuration ?? 0) > (maxDuration ?? Infinity) ||
    (type !== 'audio' && sort === 'AudioDuration')
  )
    throw new AppError('ARGUMENT_ERROR', 'Duration requires audio and ordered non-negative whole seconds.');
  const suffix = type === 'particle' ? ' particle effect' : type === 'vfx' ? ' VFX' : '';
  const params = new URLSearchParams({
    searchCategoryType: searchTypes[type],
    query: (query + suffix).trim(),
    maxPageSize: String(limit),
    sortCategory: sort,
    searchView: 'Full',
  });
  if (options.pageToken) params.set('pageToken', options.pageToken);
  if (options.user || options.roblox) params.set('userId', options.roblox ? '1' : id(options.user!));
  if (options.groupId) params.set('groupId', id(options.groupId));
  if (minDuration !== undefined) params.set('audioMinDurationSeconds', String(minDuration));
  if (maxDuration !== undefined) params.set('audioMaxDurationSeconds', String(maxDuration));
  const data = await http.request<{ creatorStoreAssets: Entry[]; nextPageToken?: string }>(
    'https://apis.roblox.com/toolbox-service/v2/assets:search?' + params,
  );
  if (!Array.isArray(data?.creatorStoreAssets))
    throw new AppError('INVALID_RESPONSE', 'Missing Creator Store results.');
  const assets = data.creatorStoreAssets.map(({ asset, creator }) => {
    if (typeof asset?.name !== 'string') throw new AppError('INVALID_RESPONSE', 'Invalid Creator Store asset.');
    return {
      assetId: id(String(asset.id)),
      name: asset.name,
      typeId: asset.assetTypeId,
      creator: creator?.creator,
      creatorName: creator?.name,
      durationSeconds: asset.durationSeconds,
    };
  });
  return { assets, nextPageToken: data.nextPageToken || undefined };
}

export async function getAssets(http: HttpClient, inputs: string[]) {
  const results = [];
  for (const assetId of new Set(inputs.map(parseAssetId))) {
    try {
      const data = await http.request<{
        AssetId: number;
        Name: string;
        AssetTypeId: number;
        Creator?: {
          CreatorType: string;
          CreatorTargetId: number;
          Name: string;
        };
      }>('https://economy.roblox.com/v2/assets/' + assetId + '/details');
      if (String(data?.AssetId) !== assetId || typeof data.Name !== 'string')
        throw new AppError('INVALID_RESPONSE', 'Unexpected asset details.');
      const c = data.Creator;
      results.push({
        assetId,
        name: data.Name,
        typeId: data.AssetTypeId,
        creator: c?.CreatorTargetId ? { type: c.CreatorType, id: id(String(c.CreatorTargetId)), name: c.Name } : null,
      });
    } catch (e) {
      results.push({ assetId, error: errorInfo(e) });
    }
  }
  return results;
}
