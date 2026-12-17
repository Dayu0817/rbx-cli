import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { HttpClient } from '../src/transport/http-client.js';
import { searchAssets, getAssets } from '../src/assets/search.js';
import { uploadAssets, grantAssets } from '../src/assets/batch.js';
import { insertAssets } from '../src/assets/insert.js';
import type { StudioEditSession, withStudioEditSession } from '../src/studio/mcp.js';
import { createSandboxUniverse } from '../src/universes/sandbox.js';

test('public search maps aliases, creator and duration filters, returns a cursor and sends no credentials', async () => {
  const urls: URL[] = [];
  const http = new HttpClient({
    intervalMs: 0,
    apiKey: 'unused',
    fetch: async (url, init) => {
      urls.push(new URL(String(url)));
      assert.equal(new Headers(init?.headers).has('x-api-key'), false);
      return Response.json({
        creatorStoreAssets: [{ asset: { id: 11, name: 'Sample', assetTypeId: 3, durationSeconds: 2 } }],
        nextPageToken: 'abc=',
      });
    },
  });
  const result = await searchAssets(http, 'bell', { type: 'audio', maxDuration: 3, roblox: true });
  assert.equal(result.assets[0]?.assetId, '11');
  assert.equal(urls[0]?.searchParams.get('userId'), '1');
  assert.equal(urls[0]?.searchParams.get('audioMaxDurationSeconds'), '3');
  await searchAssets(http, 'star', { type: 'image', pageToken: result.nextPageToken });
  assert.equal(urls[1]?.searchParams.get('searchCategoryType'), 'Decal');
  assert.equal(urls[1]?.searchParams.get('pageToken'), 'abc=');
  await searchAssets(http, 'fire', { type: 'particle' });
  assert.match(urls[2]!.searchParams.get('query')!, /particle effect/);
  await assert.rejects(searchAssets(http, 'bad', { type: 'audio', minDuration: 5, maxDuration: 1 }));
  await assert.rejects(searchAssets(http, 'bad', { type: 'model', limit: 101 }));
  assert.equal(urls.length, 3);
});

test('creator uses CreatorTargetId and mismatched details are isolated', async () => {
  const http = new HttpClient({
    intervalMs: 0,
    fetch: async () =>
      Response.json({
        AssetId: 11,
        Name: 'Item',
        AssetTypeId: 3,
        Creator: { Id: 19, CreatorType: 'Group', CreatorTargetId: 42, Name: 'Example' },
      }),
  });
  const rows = await getAssets(http, ['11', 'rbxassetid://11', '12']);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.creator?.id, '42');
  assert.equal(rows[1]?.error?.code, 'INVALID_RESPONSE');
});

test('mixed upload folder is shallow, unique and preserves names in offline plans', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rbx-toolbox-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'inside'));
  const bytes = Buffer.alloc(48);
  bytes.write('RIFF');
  bytes.write('WAVE', 8);
  bytes.write('fmt ', 12);
  bytes.write('data', 36);
  await writeFile(join(dir, 'Tone.wav'), bytes);
  await writeFile(join(dir, 'inside', 'Hidden.wav'), bytes);
  await writeFile(join(dir, 'skip.txt'), 'skip');
  await sharp({ create: { width: 5, height: 5, channels: 3, background: 'red' } })
    .png()
    .toFile(join(dir, 'Tile.png'));
  const http = new HttpClient();
  const o = { creator: { type: 'User' as const, id: '51' }, dryRun: true };
  const rows = await uploadAssets(http, [dir, join(dir, 'Tone.wav')], o);
  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map((r) => r.state),
    ['planned', 'planned'],
  );
  assert.match(JSON.stringify(rows), /"assetType":"Audio","displayName":"Tone"/);
  await assert.rejects(uploadAssets(http, [dir], { ...o, name: 'same' }));
  await assert.rejects(uploadAssets(http, [join(dir, 'Tile.png')], { ...o, type: 'audio' }));
});

test('grant prevalidates targets, deduplicates and splits 51 items for each game', async () => {
  const ids = Array.from({ length: 51 }, (_, i) => String(i + 1));
  const http = new HttpClient();
  const result = await grantAssets(http, ids, ['10', '11', '10'], true);
  assert.deepEqual(
    result.map((r) => r.universeId),
    ['10', '10', '11', '11'],
  );
  await assert.rejects(grantAssets(http, ids, ['10', '0'], true));
});

test('Studio insertion matches Place, checks parent, avoids resending uncertain writes', async () => {
  let writes = 0;
  const connect: typeof withStudioEditSession = async (place, _, run) => {
    assert.equal(place, '77');
    const session: StudioEditSession = {
      execute: async (code) => {
        assert.match(code, /ServerStorage/);
        return { ok: true };
      },
      insert: async (asset, parent) => {
        writes++;
        assert.equal(parent, 'game.ServerStorage');
        assert.equal(asset, '11');
        throw Error('lost');
      },
      save: async () => assert.fail(),
    };
    return run(session);
  };
  const rows = await insertAssets(['11', '12'], { place: '77' }, connect, async () => []);
  assert.deepEqual(
    rows.map((r) => r.state),
    ['unverified', 'skipped'],
  );
  assert.equal(writes, 1);
  await assert.rejects(insertAssets(['11'], { place: '77', parent: 'bad";' }, connect, async () => []));
});

test('test universe route rejects arbitrary templates without contacting Roblox', async () => {
  const http = new HttpClient({ fetch: async () => assert.fail() });
  await assert.rejects(
    http.request('https://apis.roblox.com/universes/v1/universes/create', {
      cookieAuth: true,
      method: 'POST',
      body: { templatePlaceId: 22 },
    }),
    { code: 'ARGUMENT_ERROR' },
  );
  await assert.rejects(createSandboxUniverse(http), { code: 'AUTH_REQUIRED' });
});

test('standalone image uses exactly one Decal creation and checks the returned texture before naming', async () => {
  let writes = 0;
  const connect: typeof withStudioEditSession = async (_, __, run) =>
    run({
      execute: async (code) => {
        if (code.includes('Instance.new')) {
          writes++;
          assert.match(code, /rbxassetid:\/\/11/);
          return { created: true };
        }
        if (code.includes('GetFullName')) {
          assert.match(code, /item.Texture=="rbxassetid:\/\/11"/);
          return { path: 'game.ServerStorage.Icon', className: 'Decal' };
        }
        return { ok: true };
      },
      insert: async () => assert.fail(),
      save: async () => assert.fail(),
    });
  const rows = await insertAssets(['11'], { place: '77', name: 'Icon' }, connect, async () => [
    { assetId: '11', typeId: 1, creator: null, name: 'Test' },
  ]);
  assert.equal(rows[0]?.state, 'verified');
  assert.equal(writes, 1);
});

test('audio upload keeps original WAV bytes, MIME and operation state', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rbx-wav-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'Bell.wav');
  const bytes = Buffer.alloc(46);
  bytes.write('RIFF');
  bytes.writeUInt32LE(38, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(16000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(2, 40);
  await writeFile(path, bytes);
  let calls = 0;
  const http = new HttpClient({
    apiKey: 'fixture',
    fetch: async (_, init) => {
      calls++;
      const form = init?.body as FormData;
      const file = form.get('fileContent') as File;
      assert.equal(file.type, 'audio/wav');
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
      assert.deepEqual(JSON.parse(String(form.get('request'))).creationContext.creator, { groupId: '51' });
      return Response.json({ done: true, path: 'operations/abc', response: { assetId: '43' } });
    },
  });
  const result = await uploadAssets(http, [path], { creator: { type: 'Group', id: '51' }, backupDirectory: dir });
  assert.equal(result[0]?.state, 'verified');
  assert.equal(calls, 1);
});
