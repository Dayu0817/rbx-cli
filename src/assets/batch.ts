import { createHash } from 'node:crypto';
import { stat, readFile, readdir } from 'node:fs/promises';
import { resolve, parse } from 'node:path';
import { AppError, errorInfo, id } from '../core/errors.js';
import type { HttpClient } from '../transport/http-client.js';
import { audioFormat, parseAssetId } from './download.js';
import { submitAssetUpload, createAssetUrl } from './operations.js';
import { uploadAssetImage, type AssetUploadOptions } from './upload.js';
import { grantAssetUse } from './grant.js';

export type BatchUploadOptions = Omit<AssetUploadOptions, 'type' | 'name'> & {
  type?: 'image' | 'decal' | 'audio';
  name?: string;
};
const audioMime = { mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac' } as const;

async function uploadOne(http: HttpClient, path: string, o: BatchUploadOptions) {
  const name = (o.name ?? parse(path).name).trim();
  const type = o.type ?? (/\.(mp3|wav|ogg|flac)$/i.test(path) ? 'audio' : 'image');
  if (type !== 'audio') return uploadAssetImage(http, path, { ...o, type, name });
  const { creator, description = '' } = o;
  if (!name || description.length > 1000 || !['User', 'Group'].includes(creator.type))
    throw new AppError('ARGUMENT_ERROR', 'Invalid audio name, description or creator.');
  const creatorId = id(creator.id);
  const file = await stat(path);
  if (!file.isFile() || file.size > 20_000_000) throw new AppError('ARGUMENT_ERROR', 'Expected audio up to 20 MB.');
  const bytes = await readFile(path);
  const format = bytes.toString('ascii', 0, 4) === 'fLaC' ? 'flac' : audioFormat(bytes);
  if (!format || bytes.length < 32 || bytes.length > 20_000_000)
    throw new AppError('ARGUMENT_ERROR', 'Expected MP3, OGG, WAV or FLAC.');
  const metadata = {
    assetType: 'Audio',
    displayName: name,
    description,
    creationContext: { creator: creator.type === 'User' ? { userId: creatorId } : { groupId: creatorId } },
  };
  const audio = { path, format, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  return submitAssetUpload(
    http,
    {
      metadata,
      bytes,
      mimeType: audioMime[format],
      filename: 'audio.' + format,
      backupLabel: 'audio-' + creator.type + '-' + creatorId,
    },
    {
      universeId: '',
      state: 'planned',
      request: { method: 'POST', url: createAssetUrl, body: { ...metadata, audio } },
    },
    o,
    (assetId, moderationState) => ({ assetId, assetUri: 'rbxassetid://' + assetId, moderationState }),
  );
}

export async function uploadAssets(http: HttpClient, inputs: string[], o: BatchUploadOptions) {
  const paths = new Set<string>();
  for (const input of inputs) {
    const path = resolve(input);
    const file = await stat(path).catch(() => null);
    if (!file) throw new AppError('ARGUMENT_ERROR', 'Cannot access ' + path);
    if (!file.isDirectory()) paths.add(path);
    else
      for (const entry of await readdir(path, { withFileTypes: true }))
        if (entry.isFile() && /\.(png|jpe?g|mp3|wav|ogg|flac)$/i.test(entry.name)) paths.add(resolve(path, entry.name));
  }
  if (!paths.size || (o.name !== undefined && paths.size > 1))
    throw new AppError('ARGUMENT_ERROR', 'Provide supported files and use --name only for a single file.');
  const results = [];
  for (const path of paths) {
    if (o.signal?.aborted) {
      results.push({ path, state: 'skipped' as const, error: { code: 'CANCELLED', message: 'Upload cancelled.' } });
      continue;
    }
    try {
      results.push({ path, ...(await uploadOne(http, path, o)) });
    } catch (e) {
      if (paths.size === 1) throw e;
      results.push({ path, state: 'failed' as const, error: errorInfo(e) });
    }
  }
  return results;
}

export async function grantAssets(
  http: HttpClient,
  inputs: string[],
  universes: string[],
  dryRun = false,
  signal?: AbortSignal,
) {
  const ids = [...new Set(inputs.map(parseAssetId))];
  const targets = [...new Set(universes.map(id))];
  if (!ids.length || !targets.length) throw new AppError('ARGUMENT_ERROR', 'Supply assets and targets.');
  const results = [];
  for (const universeId of targets)
    for (let i = 0; i < ids.length; i += 50) {
      const assetIds = ids.slice(i, i + 50);
      if (signal?.aborted) {
        results.push({
          universeId,
          assetIds,
          state: 'skipped' as const,
          error: { code: 'CANCELLED', message: 'Grant cancelled.' },
        });
        continue;
      }
      try {
        results.push(await grantAssetUse(http, { universeId, assetIds, dryRun, signal }));
      } catch (e) {
        if (targets.length === 1 && ids.length <= 50) throw e;
        results.push({ universeId, assetIds, state: 'failed' as const, error: errorInfo(e) });
      }
    }
  return results;
}
