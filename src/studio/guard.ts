import { createHash } from 'node:crypto';
import { assessWindow, guardKey, sameWindow, matchesStudio, type GuardStudio, type GuardCheck, type GuardState, type GuardWindow } from './guard-model.js';

export interface GuardReport {
  pid: number;
  internal: boolean;
  placeId?: string;
  file?: string;
  state: GuardState;
  previousPid?: number;
  reason?: string;
}
export type Attempts = Record<string, { process: string; at: number; replacement?: string; launchedPid?: number }>;
export interface GuardIO {
  windows(): Promise<GuardWindow[]>;
  list(): Promise<GuardStudio[]>;
  probe(id: string): Promise<GuardCheck>;
  now(): number;
  sleep(ms: number): Promise<void>;
  identify(w: GuardWindow): Promise<string | undefined>;
  prepare(): Promise<string>;
  preflight(w: GuardWindow): Promise<string[]>;
  close(batch: GuardWindow[], forceStartup: Set<number>): Promise<number[]>;
  enable(user: string): Promise<void>;
  launch(executable: string, args: string[]): Promise<number>;
  save(attempts: Attempts): Promise<void>;
}
function report(w: GuardWindow, state: GuardState, reason?: string): GuardReport {
  return { pid: w.pid, internal: w.internal, placeId: w.placeId, file: w.file, state, reason };
}
function hash(w: GuardWindow) {
  return createHash('sha256').update(guardKey(w)).digest('hex');
}
function identity(w: GuardWindow) { return w.pid + '-' + w.started + '-' + w.generation; }

function freshOfficial(w: GuardWindow, now: number, listener?: string) {
  if (w.internal || w.phase !== 'edit' || !w.firstEditAt || !listener || !/^\d+$/.test(listener) || !/^\d+$/.test(w.started)) return false;
  const start = Number(BigInt(w.started) / 10000n) - 11644473600000;
  return BigInt(listener) > 0n && BigInt(w.started) >= BigInt(listener) && start <= w.firstEditAt &&
    w.firstEditAt <= now && now - start <= 20000 && now - w.firstEditAt <= 8000;
}

async function inspect(io: GuardIO, windows: GuardWindow[], selected: GuardWindow[], waitMs: number, startup = new Set<number>()) {
  const states = new Map<GuardWindow, GuardState>();
  const misses = new Map<GuardWindow, number>();
  const started = io.now(), deadline = started + waitMs;
  let pending = selected.slice(), interval = 350;
  while (pending.length) {
    let studios: GuardStudio[] | undefined;
    if (pending.some(w => w.phase === 'edit')) studios = await io.list().catch(() => undefined);
    for (const w of pending) {
      const state = w.phase !== 'edit' ? w.phase : !studios ? 'unverified'
        : await assessWindow(w, windows, studios, id => io.probe(id)).catch(() => 'unverified' as const);
      // A missing MCP entry cannot change the executable identity of a newly opened stock editor.
      // Without an account, let MCP register before falling back to the login history.
      if (state === 'missing' && startup.has(w.pid) && waitMs && w.guid && !w.account && studios) {
        for (const other of windows) {
          if (other === w || other.guid !== w.guid || other.phase !== 'edit' || other.account) continue;
          await assessWindow(other, windows, studios, id => io.probe(id)).catch(() => undefined);
        }
      }
      const fast = startup.has(w.pid) && (!waitMs || w.account ||
        (w.guid && windows.some(o => o.guid === w.guid && o.account)) || io.now() - started >= 6000);
      states.set(w, state === 'missing' && fast ? 'official' : state);
      misses.set(w, state === 'missing' ? (misses.get(w) ?? 0) + 1 : 0);
    }
    pending = pending.filter(w => ['waiting','missing','unverified'].includes(states.get(w)!));
    if (!pending.length || io.now() >= deadline) break;
    await io.sleep(Math.min(interval, deadline - io.now()));
    interval = Math.min(pending.some(w => startup.has(w.pid)) ? 600 : 3000, interval * 2);
  }
  for (const [w,count] of misses) {
    if (waitMs && count && count < 3 && !startup.has(w.pid)) states.set(w, 'waiting');
  }
  return states;
}

function accountFor(w: GuardWindow, windows: GuardWindow[]) {
  if (!w.guid) return w.account;
  const known = new Set(windows.filter(o => o.guid === w.guid && o.account).map(o => o.account!));
  if (known.size > 1) throw new Error('Conflicting account evidence');
  return [...known][0];
}

export async function inspectStudioWindows(io: GuardIO): Promise<GuardReport[]> {
  const windows = await io.windows();
  const states = await inspect(io, windows, windows, 2500);
  return windows.map(w => report(w, states.get(w)!));
}

/** Only the single-instance Windows event worker invokes this write path. */
export async function repairStudioWindows(io: GuardIO, ids: number[], attempts: Attempts, initial?: GuardWindow[], listener?: string): Promise<GuardReport[]> {
  const windows = initial ?? await io.windows();
  const selected = windows.filter(w => ids.includes(0) || ids.includes(w.pid));
  const startup = new Set(selected.filter(w => !ids.includes(0) && freshOfficial(w, io.now(), listener)).map(w => w.pid));
  const states = await inspect(io, windows, selected, 30_000, startup);
  const results = new Map<GuardWindow, GuardReport>();
  const candidates = new Map<GuardWindow, string[]>();
  for (const w of selected) {
    const state = states.get(w)!;
    results.set(w, report(w, state));
    const attempt = attempts[hash(w)];
    if (state === 'healthy') {
      if (attempt) delete attempts[hash(w)];
      continue;
    }
    if (state !== 'official' && state !== 'missing') continue;
    if (attempt && (attempt.process === identity(w) || attempt.replacement === identity(w) ||
        (!attempt.replacement && attempt.launchedPid === w.pid && w.internal && io.now() - attempt.at < 300_000))) {
      results.set(w, report(w, 'suppressed'));
      continue;
    }
    try {
      w.account = accountFor(w, windows) ?? await io.identify(w);
      if (!w.account) { results.set(w, report(w, 'account_unknown')); continue; }
      candidates.set(w, await io.preflight(w));
    } catch { results.set(w, report(w, 'blocked', 'preflight')); }
  }
  for (const [key, value] of Object.entries(attempts)) {
    if (io.now() - value.at > 300_000 && !windows.some(w => hash(w) === key)) delete attempts[key];
  }
  if (!candidates.size) { await io.save(attempts); return [...results.values()]; }
  let exe: string;
  try { exe = await io.prepare(); }
  catch {
    for (const w of candidates.keys()) results.set(w, report(w, 'blocked', 'internal_unavailable'));
    return [...results.values()];
  }

  // Re-resolve ownership and the MCP selection after all potentially slow preparation.
  const fresh = await io.windows();
  const batch: GuardWindow[] = [];
  const originals = new Map<GuardWindow, GuardWindow>();
  const checks = await inspect(io, fresh, fresh.filter(n => [...candidates.keys()].some(w => sameWindow(w,n))), 0, startup);
  for (const w of candidates.keys()) {
    const next = fresh.find(n => sameWindow(w,n));
    if (!next || checks.get(next) !== states.get(w) || next.account && next.account !== w.account ||
        (startup.has(w.pid) && !freshOfficial(next, io.now(), listener))) {
      results.set(w, report(w, 'changed'));
      continue;
    }
    try {
      const account = accountFor(next, fresh);
      if (account && account !== w.account) throw new Error();
      next.account = w.account;
      if (JSON.stringify(await io.preflight(next)) !== JSON.stringify(candidates.get(w))) throw new Error();
    } catch { results.set(w, report(w, 'changed')); continue; }
    batch.push(next);
    originals.set(next, w);
    attempts[hash(w)] = { process: identity(w), at: io.now() };
  }
  if (!batch.length) return [...results.values()];
  await io.save(attempts);
  const exited = await io.close(batch, startup);
  const closed = batch.filter(w => exited.includes(w.pid));
  for (const w of batch) if (!exited.includes(w.pid)) results.set(originals.get(w)!, report(w, 'pending'));
  if (!closed.length) return [...results.values()];

  const enabled = new Map<string, boolean>();
  for (const user of new Set(closed.map(w => w.account!))) {
    enabled.set(user, await io.enable(user).then(() => true, () => false));
  }
  // Even if a settings writer won a race, restore the user's closed project once.
  const live = await io.windows().catch(() => io.windows()).catch(() => undefined);
  const launched = new Map<GuardWindow, number>();
  await Promise.all(closed.map(async w => {
    const old = originals.get(w)!;
    if (!live || live.some(n => guardKey(n) === guardKey(w))) {
      results.set(old, report(w, 'changed', 'inventory_changed'));
      return;
    }
    try {
      const pid = await io.launch(exe, candidates.get(old)!);
      launched.set(old, pid);
      attempts[hash(old)]!.launchedPid = pid;
      results.set(old, { ...report(w, 'reopened', enabled.get(w.account!) ? 'verification_pending' : 'settings_conflict'),
        pid, previousPid: w.pid, internal: true });
    } catch { results.set(old, report(w, 'failed', 'launch')); }
  }));

  // Persist the launch before waiting for the replacement to expose its project and session identity.
  if (launched.size) await io.save(attempts);
  const deadline = io.now() + 90_000;
  while (launched.size && io.now() < deadline) {
    await io.sleep(1500);
    const studios = await io.list().catch(() => []);
    if (!studios.some(s => s?.mode === 'Edit' && [...launched.keys()].some(w => matchesStudio(w, s)))) continue;
    const after = await io.windows().catch(() => []);
    const ready = after.filter(w => w.phase === 'edit' && w.internal &&
      [...launched].some(([old,pid]) => w.pid === pid && guardKey(old) === guardKey(w)));
    const verified = await inspect({ ...io, list: async () => studios }, after, ready, 0);
    for (const [old,pid] of launched) {
      const w = ready.find(n => n.pid === pid && guardKey(n) === guardKey(old));
      if (!w) continue;
      const attempt = attempts[hash(old)]!;
      attempt.replacement = identity(w);
      if (verified.get(w) !== 'healthy' || w.account !== old.account) continue;
      const issue = enabled.get(old.account!) ? undefined : 'settings_conflict';
      results.set(old, { ...report(w, 'healthy', issue), previousPid: old.pid });
      launched.delete(old);
      delete attempts[hash(old)];
    }
  }
  if (launched.size) {
    const final = await io.windows().catch(() => []);
    for (const [old,pid] of launched) {
      const replacement = final.find(n => n.pid === pid && guardKey(n) === guardKey(old));
      if (replacement) attempts[hash(old)]!.replacement = identity(replacement);
    }
  }
  await io.save(attempts);
  return [...results.values()];
}
