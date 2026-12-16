import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { AudioLibrary, ids, load, query } from '../src/audio/library.js';
import { audioRequest } from '../src/audio/client.js';
import { AppError } from '../src/core/errors.js';
import { HttpClient } from '../src/transport/http-client.js';
import { readAssetAudio } from '../src/assets/download.js';
import { requiredAccess } from '../src/auth/managed-auth.js';

test('batch IDs are normalized, deduplicated and validated before launch', async () => {
  assert.deepEqual(ids(['12,13，14', 'rbxassetid://12\n15']), ['12', '13', '14', '15']);
  await assert.rejects(audioRequest('unused', { op: 'preview', args: ['12', '../13'] }), { code: 'ARGUMENT_ERROR' });
  assert.deepEqual(requiredAccess('audio preview'), requiredAccess('asset download'));
  assert.deepEqual(requiredAccess('audio retry'), requiredAccess('asset download'));
});

test('delivery body with 403 is a denial even for HTTP 200', async () => {
  const http = new HttpClient({ apiKey: 'fake', fetch: async () => Response.json({ errors: [{ code: 403 }] }) });
  await assert.rejects(readAssetAudio(http, '11'), { code: 'FORBIDDEN' });
});

test('membership is independent of the shared favorite, alias and cached record', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rbx-library-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let calls = 0;
  const lib = new AudioLibrary(
    root,
    async () => {
      calls++;
      throw new AppError('FORBIDDEN', 'denied');
    },
    () => {},
  );
  const change = (op: string, ...args: string[]) => lib.change({ op, args });
  lib.change({ op: 'preview', args: ['11', '12'], group: 'A' });
  lib.change({ op: 'preview', args: ['11'], group: 'B' });
  await setImmediate();
  assert.equal(calls, 2);
  assert.equal(lib.data.tracks[0]?.error, 'FORBIDDEN');
  change('favorite add', '11');
  change('rename', '11', '别名');
  change('group rename', 'A', 'C');
  assert.throws(() => change('group rename', 'C', 'B'));
  assert.throws(() => change('remove', '11', '333'));
  assert.throws(() => change('cache clear', ','));
  change('group delete', 'C');
  const saved = load(root);
  assert.equal(saved.tracks.length, 2);
  assert.deepEqual(saved.tracks[0]?.groups, ['B']);
  assert.equal(saved.tracks[0]?.favorite, true);
  assert.equal(saved.tracks[0]?.alias, '别名');
  lib.change({ op: 'retry', args: [], failed: true, group: 'B' });
  await setImmediate();
  assert.equal(calls, 3);
  change('cache clear', '11');
  assert.equal(load(root).tracks[0]?.state, 'uncached');
  change('remove', '12');
  assert.deepEqual(query(lib.data, { op: 'group list', args: [] }), [{ name: 'B', count: 1 }]);
});

test('removal cancels pending records and downloads use at most four concurrent workers', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rbx-queue-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let calls = 0,
    release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const lib = new AudioLibrary(
    root,
    async () => {
      calls++;
      await wait;
      throw new Error();
    },
    () => {},
  );
  lib.change({ op: 'preview', args: ['11 12 13 14 15'] });
  assert.equal(calls, 4);
  lib.change({ op: 'remove', args: ['11'] });
  lib.change({ op: 'cache clear', args: ['12'] });
  release();
  await setImmediate();
  assert.equal(calls, 5);
  assert.deepEqual(
    load(root).tracks.map((t) => t.state),
    ['uncached', 'failed', 'failed', 'failed'],
  );
});
