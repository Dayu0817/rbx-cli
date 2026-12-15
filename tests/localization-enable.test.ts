import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enableLocalization, localizationStatus } from '../src/localization/enable.js';
import { HttpClient } from '../src/transport/http-client.js';

function fixture(ignore = false, timeout = false) {
  const writes: string[] = [];
  let source = 'zh-hans';
  const supported = new Set([source, 'extra']);
  const automatic = new Set(['fr']);
  const table = {
    autoLocalizationTableId: 'table', isAutolocalizationEnabled: false, shouldUseLocalizationTable: false,
    isAutomaticEntriesSettingEnabled: true, isAutomaticEntriesDeletionEnabled: true,
    shouldUseImageLocalizationTable: true, isAutoLocalizationForImageEnabled: false,
  };
  const http = new HttpClient({ apiKey: 'fake', intervalMs: 0, retries: 0, fetch: async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (init?.method !== 'GET') writes.push(path);
    if (path.endsWith('/autolocalizationtable')) return Response.json(table);
    if (path.endsWith('/settings')) {
      const body = JSON.parse(String(init?.body));
      if (!ignore) Object.assign(table, body, { isAutomaticEntriesDeletionEnabled: body.isAutomaticEntriesDeletionsEnabled });
      return Response.json({});
    }
    if (path.includes('/source-language/')) {
      if (init?.method === 'PATCH') { source = 'en'; supported.add(source); }
      return Response.json({ languageCode: source });
    }
    if (init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body));
      if (path.includes('/languages/')) {
        if (body === true) automatic.add(path.split('/').at(-2)!);
      } else {
        for (const row of body) supported.add(row.languageCode);
        if (timeout) return Response.json({}, { status: 504 });
      }
    }
    return Response.json({ data: [...supported].map(languageCode => ({
      languageCodeType: 'Language', languageCode, isAutomaticTranslationEnabled: automatic.has(languageCode),
    })) });
  } });
  return { http, writes };
}

test('504 after adding languages is reconciled by readback without replaying PATCH', async t => {
  const { http, writes } = fixture(false, true);
  const backupDirectory = await mkdtemp(join(tmpdir(), 'localization-'));
  t.after(() => rm(backupDirectory, { recursive: true, force: true }));
  const result = await enableLocalization(http, '1', { backupDirectory });
  assert.equal(result.state, 'verified');
  assert.match(result.notes.join(' '), /504/);
  assert.equal(writes.filter(path => path.endsWith('/supported-languages/games/1')).length, 1);
});

test('status and preview never get-or-create a table or mutate languages', async () => {
  const { http, writes } = fixture();
  assert.equal((await localizationStatus(http, '1')).settings, null);
  const plan = await enableLocalization(http, '1', { dryRun: true });
  assert.equal(plan.state, 'needs_changes');
  assert.deepEqual(writes, []);
});

for (const ignore of [false, true]) test('enable checks settings readback, ignored=' + ignore, async t => {
  const { http, writes } = fixture(ignore);
  const backupDirectory = await mkdtemp(join(tmpdir(), 'localization-'));
  t.after(() => rm(backupDirectory, { recursive: true, force: true }));
  const result = await enableLocalization(http, '1', { backupDirectory });
  assert.equal(result.state, ignore ? 'unverified' : 'verified');
  assert.ok('settings' in result && result.settings);
  assert.equal(result.settings.shouldUseImageLocalizationTable, true);
  assert.equal(result.supportedCount, 18);
  assert.equal(result.automaticCount, 17);
  assert.ok(result.supported.includes('extra'));
  assert.ok(!writes.some(path => path.includes('/languages/fr/')));
  const snapshot = JSON.parse(await readFile(result.backups![1]!, 'utf8'));
  assert.equal(snapshot.before.source, 'zh-hans');
  assert.equal(snapshot.before.settings.isAutomaticEntriesSettingEnabled, true);
  if (!ignore) {
    writes.length = 0;
    assert.equal((await localizationStatus(http, '1')).state, 'unknown');
    assert.equal((await enableLocalization(http, '1', { backupDirectory })).state, 'verified');
    assert.equal(writes.length, 1);
    assert.match(writes[0]!, /autolocalizationtable$/);
  }
});
