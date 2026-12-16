import { AppError, id } from '../core/errors.js';
import type { HttpClient } from '../transport/http-client.js';

const base = 'https://groups.roblox.com/v1/groups/';
type Role = { id: number; name: string; rank: number; description?: string | null };
type Config = { cost: number; nameMaxLength: number; descriptionMaxLength: number; limit: number };
export interface CreateGroupRoleOptions {
  name: string; rank: string; description?: string; dryRun?: boolean; confirmFree?: boolean; allowUnknown?: boolean;
}

export async function checkGroupRoleCreation(http: HttpClient, input: string) {
  const groupId = id(input);
  const user = await http.request<{ id: number }>('https://users.roblox.com/v1/users/authenticated', { cookieAuth: true });
  const userId = id(String(user?.id));
  const group = await http.request<{ id: number; owner?: {userId: number} | null }>(base + groupId);
  if (String(group?.id) !== groupId) throw new AppError('INVALID_RESPONSE', 'Group ID mismatch.');
  const owner = String(group.owner?.userId) === userId;
  return { groupId, userId, permission: owner ? 'owner' : 'unknown', writeVerified: false,
    reason: owner ? 'Group owner. Roblox still validates the request.' : 'Delegated role creation rights cannot be inferred from membership or rank.' };
}

export async function createGroupRole(http: HttpClient, input: string, options: CreateGroupRoleOptions) {
  const groupId = id(input), name = options.name.trim(), description = options.description ?? '';
  const rank = Number(id(options.rank));
  if (!name || rank > 254) throw new AppError('ARGUMENT_ERROR', 'Supply a non-empty name and rank 1–254.');
  if (!options.dryRun && !options.confirmFree) throw new AppError('ARGUMENT_ERROR', 'Preview with --dry-run or explicitly use --confirm-free. Roblox cannot lock the quoted price.');
  const check = await checkGroupRoleCreation(http, groupId);
  const list = async () => {
    const data = await http.request<{ roles: Role[] }>(base + groupId + '/roles', { cookieAuth: true });
    if (!Array.isArray(data?.roles) || !data.roles.length || data.roles.some(r => !Number.isSafeInteger(r?.id) || typeof r.name !== 'string' || !Number.isInteger(r.rank)))
      throw new AppError('INVALID_RESPONSE', 'Invalid role list.');
    return data.roles;
  };
  const roles = await list();
  const cfg = (await http.request<{ roleConfiguration: Config }>(base + 'configuration/metadata'))?.roleConfiguration;
  if (![cfg?.cost,cfg?.nameMaxLength,cfg?.descriptionMaxLength,cfg?.limit].every(n => Number.isSafeInteger(n) && n >= 0))
    throw new AppError('INVALID_RESPONSE','Cannot verify role pricing and limits.');
  const blockers: string[] = [];
  if (cfg.cost !== 0) blockers.push('NONZERO_COST');
  if (name.length > cfg.nameMaxLength || description.length > cfg.descriptionMaxLength) blockers.push('TEXT_TOO_LONG');
  if (roles.some(r => r.name.toLowerCase() === name.toLowerCase())) blockers.push('NAME_TAKEN');
  if (roles.some(r => r.rank === rank)) blockers.push('RANK_TAKEN');
  if (check.permission === 'unknown' && !options.allowUnknown) blockers.push('PERMISSION_UNKNOWN');
  const body = { name, description, rank, usingGroupFunds: false };
  const plan = { ...check, body, costRobux: cfg.cost, roleLimit: cfg.limit, visibleRoles: roles.length, blockers };
  if (options.dryRun || blockers.length) return { ...plan, state: options.dryRun ? 'preview' : 'blocked' };
  let created: Role;
  try {
    created = await http.request<Role>(base + groupId + '/rolesets/create', {cookieAuth:true,method:'POST',body});
  } catch (e) {
    if (e instanceof AppError && e.httpStatus && e.httpStatus >= 400 && e.httpStatus < 500 && e.httpStatus !== 408) {
      if (e.httpStatus === 403) return {...plan,state:'denied',permission:'denied',reason:'Roblox rejected the create request (403). Check session challenges and role permissions.'};
      throw e;
    }
    return {...plan,state:'unverified',reason:'Unknown POST outcome. Check roles before retrying.'};
  }
  const roleId = Number.isSafeInteger(created?.id) && created.id > 0 ? String(created.id) : undefined;
  try {
    const match = (await list()).find(r => String(r.id) === roleId);
    if (match && !roles.some(r=>r.id===match.id) && match.name===name && match.rank===rank && (match.description??'')===description)
      return {...plan,state:'verified',roleId,permission:'allowed',writeVerified:true,reason:'New role verified by ID and fields.'};
  } catch { /* The POST may have succeeded. Never repeat it. */ }
  return {...plan,state:'unverified',roleId,reason:'Readback not confirmed. Check roles before retrying.'};
}
