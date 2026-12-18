import { AppError } from '../core/errors.js';
import { RobloxApi } from '../roblox/api.js';
import type { LocalStore } from '../storage/store.js';
import { HttpClient, type HttpOptions } from '../transport/http-client.js';
import { CredentialStore, managedKeySecretStore, robloxCookieCredential } from './credentials.js';
import { ApiKeyManager, type ApiKeyGrant, type ApiKeyWriteResult, type ManagedApiKey } from './managed-keys.js';
import { permissionFeatures } from './permissions.js';

export const managedCliKeyName = 'RBX_CLI';
export interface ManagedTarget { universeId?: string; datastore?: string }
export interface ManagedAccess extends ManagedTarget { feature?: string }

export function requiredAccess(command: string, target: ManagedTarget = {}): ManagedAccess[] {
  return permissionFeatures().filter(feature => feature.requirements.length && feature.commands.includes(command))
    .map(feature => ({ feature: feature.id, ...target }));
}

export function planManagedGrants(): ApiKeyGrant[] {
  const plan = new Map<string, ApiKeyGrant>();
  for (const feature of permissionFeatures()) {
    for (const { scope, operation } of feature.requirements) {
      const scopeType = scope.slice(0, scope.lastIndexOf(':'));
      const grant: ApiKeyGrant = plan.get(scopeType) ?? { scopeType, targetParts: ['*'], operations: [] };
      if (!grant.operations.includes(operation)) grant.operations.push(operation);
      plan.set(scopeType, grant);
    }
  }
  return [...plan.values()];
}

function checked(result: ApiKeyWriteResult): string {
  if (result.state !== 'verified' || !result.keyId) {
    throw new AppError('MANAGED_KEY_UNVERIFIED', result.error?.message ?? 'Roblox did not verify the managed API Key change.');
  }
  return result.keyId;
}

export class ManagedCliAuth {
  constructor(private local: LocalStore, private httpOptions: HttpOptions = {}) {}

  private active() { return new CredentialStore(this.local.home); }

  private async manager(cookie?: string) {
    const robloxCookie = cookie ?? await new CredentialStore(this.local.home, robloxCookieCredential).get();
    return new ApiKeyManager(new HttpClient({ ...this.httpOptions, robloxCookie }));
  }

  async cookieUsername(): Promise<string | undefined> {
    const cached = await this.local.cookieUsername();
    if (cached) return cached;
    return this.local.locked(async () => {
      const existing = await this.local.cookieUsername();
      if (existing) return existing;
      const cookie = await new CredentialStore(this.local.home, robloxCookieCredential).get();
      return this.cacheUsername(cookie);
    });
  }

  private async cacheUsername(robloxCookie: string): Promise<string | undefined> {
    const identity = await new HttpClient({ ...this.httpOptions, robloxCookie, retries: 0, timeoutMs: 5000 })
      .request<{ name?: unknown }>('https://users.roblox.com/v1/users/authenticated', { cookieAuth: true })
      .catch(() => undefined);
    if (typeof identity?.name !== 'string' || !/^[A-Za-z0-9_]{1,20}$/.test(identity.name)) return undefined;
    await this.local.saveCookieUsername(identity.name);
    return identity.name;
  }

  /** Called explicitly during setup; routine commands never rotate a credential. */
  async setup(cookie?: string, repairEmptyIpList = false): Promise<{ action: 'created' | 'reused' | 'rotated'; keyId?: string }> {
    return this.local.locked(async () => {
      const credentials = new CredentialStore(this.local.home, robloxCookieCredential);
      const robloxCookie = cookie ?? await credentials.get();
      const api = await this.manager(robloxCookie);
      const matches = (await api.list()).filter(key => key.settings.name === managedCliKeyName);
      // Invalidate before replacing the Cookie so a failed lookup cannot credit the previous account.
      if (cookie !== undefined) {
        await this.local.clearCookieUsername();
        await credentials.set(cookie);
      }
      await this.cacheUsername(robloxCookie);
      if (matches.length > 1) throw new AppError('ARGUMENT_ERROR', 'More than one personal Key is named RBX_CLI. Keep one exact match and rerun rbx auth refresh.');
      let issuedSecret: string | undefined;
      const saveSecret = async (id: string, secret: string) => {
        await managedKeySecretStore(this.local.home, id).set(secret);
        issuedSecret = secret;
      };
      const current = matches[0];
      if (!current) {
        const created = await api.create({ name: managedCliKeyName, allowedCidrs: ['0.0.0.0/0'],
          scopes: planManagedGrants() }, { saveSecret });
        const keyId = await this.verifyIssued(created, issuedSecret!);
        await this.activate(keyId, issuedSecret!);
        return { action: 'created', keyId };
      }
      const detail = await api.get(current.id);
      if (detail.settings.name !== managedCliKeyName) throw new AppError('AUTH_INVALID', 'Managed Key name changed.');
      const { enabled, expiresAt, allowedCidrs } = detail.settings;
      const emptyIpList = !allowedCidrs?.length;
      if (emptyIpList && !repairEmptyIpList) {
        throw new AppError('AUTH_INVALID', 'RBX_CLI has an empty IP list. Set a trusted IP in Dashboard or run rbx auth refresh --repair-empty-ip-list to allow any IPv4 address.');
      }
      const expired = !!expiresAt && Date.parse(expiresAt) <= Date.now();
      if (enabled === false || expired || emptyIpList) {
        checked(await api.update(current.id, { ...(emptyIpList ? { allowedCidrs: ['0.0.0.0/0'] } : {}),
          ...(enabled === false ? { enabled: true } : {}), ...(expired ? { expiresAt: null } : {}) }));
      }
      checked(await api.ensureGrants(current.id, planManagedGrants(), managedCliKeyName));
      const reusable = await this.findLocalSecret(detail);
      if (reusable) {
        await this.activate(current.id, reusable);
        return { action: 'reused', keyId: current.id };
      }
      const keyId = await this.verifyIssued(await api.rotate(current.id, { saveSecret }), issuedSecret!);
      await this.activate(keyId, issuedSecret!);
      return { action: 'rotated', keyId };
    });
  }

  async key(access: ManagedAccess[] = [], readOnly = false): Promise<string> {
    const get = async () => {
      try { return await this.active().get(); }
      catch (error) {
        if (!(error instanceof AppError) || error.code !== 'AUTH_REQUIRED') throw error;
        throw new AppError('AUTH_REQUIRED', 'Run rbx auth cookie set or rbx auth refresh with a saved Cookie.');
      }
    };
    if (readOnly || !access.length || !await this.local.managedKeyId()) return get();
    return this.local.locked(async () => {
      const secret = await get(), keyId = await this.local.managedKeyId();
      if (!keyId) return secret;
      const desired = planManagedGrants();
      if (desired.length) checked(await (await this.manager()).ensureGrants(keyId, desired, managedCliKeyName));
      return secret;
    });
  }

  private async verifyIssued(result: ApiKeyWriteResult, secret: string) {
    const id = checked(result);
    const key = result.readback;
    const identity = await new RobloxApi(new HttpClient(this.httpOptions), secret).identity();
    if (!key?.ownerId || identity.userId !== key.ownerId || identity.keyName !== managedCliKeyName) {
      throw new AppError('MANAGED_KEY_UNVERIFIED', 'Could not confirm the issued RBX_CLI Key name and owner.');
    }
    return id;
  }

  private async activate(keyId: string, secret: string): Promise<void> {
    await this.local.clearManagedKeyId();
    await this.active().set(secret);
    await this.local.saveManagedKeyId(keyId);
  }

  private async findLocalSecret(key: ManagedApiKey): Promise<string | undefined> {
    const stored = managedKeySecretStore(this.local.home, key.id);
    for (const slot of [stored, this.active()]) {
      try {
        const secret = await slot.getStored();
        const identity = await new RobloxApi(new HttpClient(this.httpOptions), secret).inspectKey();
        if (identity.enabled && !identity.expired && identity.keyName === managedCliKeyName && identity.userId === key.ownerId) return secret;
      } catch (error) {
        if ((slot === stored || await this.local.managedKeyId() === key.id) && error instanceof AppError && [400, 401, 403].includes(error.httpStatus ?? 0)) {
          throw new AppError('AUTH_INVALID', 'RBX_CLI authentication rejected. Check IP restrictions and the saved Key. No automatic rotation.', error.httpStatus);
        }
        if (!(error instanceof AppError) || (!['AUTH_REQUIRED', 'AUTH_INVALID'].includes(error.code)
          && ![400, 401, 403, 404].includes(error.httpStatus ?? 0))) throw error;
      }
    }
  }
}
