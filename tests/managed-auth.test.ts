import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { ManagedCliAuth, planManagedGrants, requiredAccess } from '../src/auth/managed-auth.js';
import { CredentialStore, managedKeySecretStore, robloxCookieCredential } from '../src/auth/credentials.js';
import { LocalStore } from '../src/storage/store.js';

import { permissionFeatures } from '../src/auth/permissions.js';

test('managed plan covers exactly the CLI operations globally', () => {
  const plan = planManagedGrants();
  assert.ok(plan.length > 1);
  assert.equal(new Set(plan.map(g => g.scopeType)).size, plan.length);
  assert.ok(plan.every(g => !g.allowAllOperations && g.targetParts.join() === '*'));
  assert.deepEqual(plan.flatMap(g => g.operations.map(op => g.scopeType + ':' + op)).sort(),
    [...new Set(permissionFeatures().flatMap(f => f.requirements.map(r => r.scope)))].sort());
});

const skip = process.platform !== 'win32';
test('Cookie setup creates once, grants missing permissions, and rotates once on a blank installation', { skip }, async t => {
  const originalHome = await mkdtemp(join(tmpdir(), 'rbx-managed-original-'));
  const newHome = await mkdtemp(join(tmpdir(), 'rbx-managed-new-'));
  t.after(async () => {
    await rm(originalHome, { recursive: true, force: true });
    await rm(newHome, { recursive: true, force: true });
  });
  const first = new LocalStore(originalHome), second = new LocalStore(newHome);
  const remoteId = 'fixture-key-id';
  let config: Record<string, unknown> | undefined;
  let currentSecret = 'fixture-created-secret', generation = '2026-02-01T00:00:00Z';
  let creates = 0, updates = 0, rotations = 0, contacts = 0;
  const remote = () => ({ id: remoteId, ownerId: 123, lastGeneratedTime: generation, cloudAuthUserConfiguredProperties: config });
  const fetcher: typeof fetch = async (input, init) => {
    contacts++;
    const url = new URL(String(input));
    if (url.href === 'https://users.roblox.com/v1/users/authenticated') {
      return Response.json({ name: 'Tester_1', displayName: 'Nickname' });
    }
    assert.equal(url.hostname, 'apis.roblox.com');
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.pathname === '/api-keys/v1/introspect') {
      if (body.apiKey !== currentSecret) return Response.json({}, { status: 401 });
      return Response.json({ name: 'RBX_CLI', authorizedUserId: 123, enabled: true, expired: false, scopes: [] });
    }
    assert.equal(new Headers(init?.headers).get('Cookie'), '.ROBLOSECURITY=fixture-cookie');
    if (url.pathname.endsWith('/apiKeys')) return Response.json({ cloudAuthInfo: config ? [remote()] : [] });
    if (url.pathname.endsWith('/regenerate')) {
      rotations++;
      currentSecret = 'fixture-rotated-secret';
      generation = '2026-02-02T00:00:00Z';
      return Response.json({ cloudAuthInfo: remote(), apikeySecret: currentSecret });
    }
    if (url.pathname.endsWith('/apiKey') && init?.method === 'POST') {
      creates++;
      config = body.cloudAuthUserConfiguredProperties;
      return Response.json({ cloudAuthInfo: remote(), apikeySecret: currentSecret });
    }
    if (url.pathname.endsWith('/apiKey') && init?.method === 'PATCH') {
      updates++;
      assert.equal(body.cloudAuthId, remoteId);
      config = body.cloudAuthUserConfiguredProperties;
    }
    return Response.json({ cloudAuthInfo: remote() });
  };
  const options = { fetch: fetcher, retries: 0, intervalMs: 0 };
  const original = new ManagedCliAuth(first, options);
  const previousEnv = process.env.ROBLOX_API_KEY;
  t.after(() => {
    if (previousEnv === undefined) delete process.env.ROBLOX_API_KEY;
    else process.env.ROBLOX_API_KEY = previousEnv;
  });
  process.env.ROBLOX_API_KEY = 'fixture-env';
  assert.deepEqual(await original.setup('fixture-cookie'), { action: 'created', keyId: remoteId });
  const full = planManagedGrants().map(g => ({ ...g, allowAllOperations: false }));
  assert.deepEqual(config?.scopes, full);
  assert.deepEqual(config?.allowedCidrs, ['0.0.0.0/0']);
  config!.allowedCidrs = [];
  await assert.rejects(original.setup(), /repair-empty-ip-list/);
  assert.equal(updates, 0);
  assert.equal((await original.setup(undefined, true)).action, 'reused');
  assert.deepEqual(config?.allowedCidrs, ['0.0.0.0/0']);
  config!.scopes = [{ scopeType: 'universe.place', targetParts: ['123'], operations: ['read'] }];
  config!.allowedCidrs = ['192.0.2.1/32'];
  assert.deepEqual(await original.setup(undefined, true), { action: 'reused', keyId: remoteId });

  assert.deepEqual(config?.scopes, full);
  assert.deepEqual(config?.allowedCidrs, ['192.0.2.1/32']);
  config!.scopes = full.slice(1);
  const read = requiredAccess('datastore get', { universeId: '123', datastore: 'Inventory' });
  const beforePreview = contacts;
  assert.equal(await original.key(read, true), 'fixture-created-secret');
  assert.equal(contacts, beforePreview);
  assert.equal(await original.key(read), 'fixture-created-secret');
  await original.key(read);
  assert.equal(updates, 3);
  assert.deepEqual(config?.scopes, [...full.slice(1), full[0]]);
  currentSecret = 'fixture-rejected';
  await assert.rejects(original.setup(), { code: 'AUTH_INVALID' });
  assert.equal(rotations, 0);
  currentSecret = 'fixture-created-secret';

  // Even a valid environment secret must not be imported as a local credential.
  process.env.ROBLOX_API_KEY = currentSecret;
  const fresh = new ManagedCliAuth(second, options);
  await second.saveCookieUsername('OldName');
  assert.deepEqual(await fresh.setup('fixture-cookie'), { action: 'rotated', keyId: remoteId });
  assert.equal(await second.cookieUsername(), 'Tester_1');
  await second.clearCookieUsername();
  const beforeLookup = contacts;
  assert.equal(await fresh.cookieUsername(), 'Tester_1');
  assert.equal(await second.cookieUsername(), 'Tester_1');
  assert.equal(await fresh.cookieUsername(), 'Tester_1');
  assert.equal(contacts, beforeLookup + 1);
  assert.deepEqual(await fresh.setup(), { action: 'reused', keyId: remoteId });
  assert.equal(await new CredentialStore(second.home).get(), 'fixture-rotated-secret');
  assert.equal(creates, 1);
  assert.equal(rotations, 1);
  assert.equal(updates, 3);

  const fixture = join(newHome, 'managed-command-fixture.mjs');
  await writeFile(fixture, `
let settings = ${JSON.stringify(config)};
settings.scopes = [];
let updated = false;
globalThis.fetch = async (input, init) => {
  const path = new URL(input).pathname;
  const info = () => ({id:'${remoteId}', ownerId:123, cloudAuthUserConfiguredProperties:settings});
  if (path === '/cloud-authentication/v1/apiKeys') return Response.json({cloudAuthInfo:[info()]});
  if (path === '/api-keys/v1/introspect' && updated && JSON.parse(init.body).apiKey === 'fixture-rotated-secret') {
    return Response.json({name:'RBX_CLI', authorizedUserId:123, enabled:true, expired:false, scopes:[]});
  }
  if (path === '/cloud-authentication/v1/apiKey') {
    const body = JSON.parse(init.body);
    if (init.method !== 'PATCH' || body.cloudAuthId !== '${remoteId}') throw new Error('Unexpected settings update');
    settings = body.cloudAuthUserConfiguredProperties;
    updated = settings.scopes.some(grant => grant.scopeType === 'universe-datastores.objects' && JSON.stringify(grant.targetParts) === '["*"]' && grant.operations.includes('read'));
  }
  if (path.startsWith('/cloud-authentication/v1/apiKey')) return Response.json({ cloudAuthInfo: info() });
  if (path.startsWith('/datastores/v1/universes/456/') && updated && new Headers(init.headers).get('x-api-key') === 'fixture-rotated-secret') {
    return new Response(null, {status:404});
  }
  throw new Error('The business request ran before the scoped Key update');
};
`, 'utf8');
  const cli = (...args: string[]) => spawnSync(process.execPath, ['--import', pathToFileURL(fixture).href, resolve('dist/cli/main.js'),
    '--home', newHome, '--json', ...args], { encoding: 'utf8', env: { ...process.env, ROBLOX_API_KEY: 'fixture-env' } });
  const command = cli('datastore', 'get', '456', 'Receipts', 'Player_1');
  assert.equal(command.status, 0, command.stdout + command.stderr);
  assert.equal(JSON.parse(command.stdout).data.entry, null);
  const refresh = cli('auth', 'refresh');
  assert.equal(refresh.status, 0, refresh.stdout + refresh.stderr);
  assert.equal(JSON.parse(refresh.stdout).data.permissionsVerified, true);
  assert.doesNotMatch(refresh.stdout, /fixture-(env|rotated-secret|cookie)/);
  const other = managedKeySecretStore(newHome, 'other');
  await other.set('unrelated-secret');
  assert.equal(cli('auth', 'cookie', 'clear').status, 0);
  assert.equal(await second.cookieUsername(), undefined);
  assert.equal(await second.managedKeyId(), undefined);
  await assert.rejects(new CredentialStore(newHome).getStored(), { code: 'AUTH_REQUIRED' });
  for (const slot of [managedKeySecretStore(newHome, remoteId), new CredentialStore(newHome, robloxCookieCredential)]) {
    await assert.rejects(slot.get(), { code: 'AUTH_REQUIRED' });
  }
  assert.equal(await other.get(), 'unrelated-secret');
  assert.equal(cli('auth', 'refresh').status, 4);
});
