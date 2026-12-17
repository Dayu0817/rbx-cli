import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { CredentialStore, robloxCookieCredential } from '../src/auth/credentials.js';
import { ApiKeyManager } from '../src/auth/managed-keys.js';
import { planManagedGrants } from '../src/auth/managed-auth.js';
import { RobloxApi } from '../src/roblox/api.js';
import { defaultHome } from '../src/storage/store.js';
import { HttpClient } from '../src/transport/http-client.js';
import { AppError } from '../src/core/errors.js';

// Only read grants are active. Test full settings with the temporary Key disabled.
if (process.env.RBX_LIVE_MANAGED_AUTH !== '1') throw new Error('Set RBX_LIVE_MANAGED_AUTH=1 to create a temporary personal Key.');
const robloxCookie = await new CredentialStore(defaultHome(), robloxCookieCredential).get();
const manager = new ApiKeyManager(new HttpClient({ robloxCookie }));
const name = 'CLI_TEST_' + randomUUID().slice(0, 12);
let secret = '';
try {
  const created = await manager.create({
    name, expiresAt: new Date(Date.now() + 600_000).toISOString(),
    scopes: [{ scopeType: 'universe', targetParts: ['*'], operations: ['read'] }],
  }, { saveSecret: async (_, value) => { secret = value; } });
  assert.equal(created.state, 'verified');
  const id = created.keyId!;
  const api = new RobloxApi(new HttpClient(), secret);
  const check = async () => {
    try {
      const identity = await api.identity();
      assert.ok(identity.userId === created.readback?.ownerId);
      assert.ok(identity.keyName === name);
      return 'verified';
    } catch (error) {
      if (error instanceof AppError && error.httpStatus === 401) return '401';
      throw error;
    }
  };
  const initial = await check();
  console.log({ initial });
  const read = planManagedGrants().filter(g => ['universe', 'universe.place'].includes(g.scopeType))
    .map(g => ({ ...g, operations: ['read'] }));
  assert.equal((await manager.ensureGrants(id, read, name)).state, 'verified');
  const expanded = await check();
  console.log({ expanded });
  assert.equal((await manager.update(id, { allowedCidrs: ['0.0.0.0/0'] })).state, 'verified');
  const ipv4 = await check();
  console.log({ ipv4 });
  assert.equal((await manager.update(id, { allowedCidrs: [] })).state, 'verified');
  console.log({ reverted: await check() });
  assert.equal((await manager.update(id, { enabled: false })).state, 'verified');
  assert.equal((await manager.update(id, { scopes: planManagedGrants() })).state, 'verified');
  console.log('Disabled full plan verified');
  assert.equal(ipv4, 'verified');
} finally {
  const matches = (await manager.list()).filter(key => key.settings.name === name);
  if (matches.length === 1) {
    assert.equal((await manager.delete(matches[0]!.id)).state, 'verified');
    console.log('Temporary Key deletion verified');
  } else if (matches.length || secret) throw new Error('Check temporary Key cleanup: ' + name);
}
