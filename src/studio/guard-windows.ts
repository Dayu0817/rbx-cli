import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, open, readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { AppError } from '../core/errors.js';
import { HttpClient } from '../transport/http-client.js';
import { findStudioExecutable, resolveStudioTarget, windowsStudioSystem } from './launch.js';
import { ensureInternalStudio } from './internal.js';
import { openStudioGuardConnection } from './mcp.js';
import { parseGuardLog, type GuardProcess, type GuardWindow } from './guard-model.js';
import { inspectStudioWindows, type GuardIO, type Attempts } from './guard.js';
import { showGuardToast } from './guard-toast.js';

function native<T>(action: string, input?: unknown): Promise<T> {
  const exe = fileURLToPath(new URL('./StudioGuard.exe', import.meta.url));
  if (process.platform !== 'win32' || !existsSync(exe)) {
    throw new AppError('UNSUPPORTED_PLATFORM', 'The Windows Studio guard is required. Run scripts/windows/build-studio-guard.ps1 after npm run build.');
  }
  return new Promise((resolve, reject) => {
    const child = execFile(exe, [action], { windowsHide: true, timeout: action === 'close' ? 50_000 : 15_000 }, (err, out) => {
      if (!err) try { resolve(JSON.parse(out)); return; } catch { /* invalid native response */ }
      reject(new AppError('STUDIO_NOT_FOUND', 'Studio guard operation failed.'));
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(input === undefined ? '' : JSON.stringify(input));
  });
}
async function readLog(row: GuardProcess, limit = 32 * 1024 * 1024) {
  if (!row.log) return parseGuardLog(row, Buffer.alloc(0));
  const file = await open(row.log, 'r');
  try {
    const size = (await file.stat()).size;
    if (size > limit) throw new Error('Oversized log');
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await file.read(buffer, offset, size - offset, offset);
      if (!bytesRead) throw new Error('Log changed');
      offset += bytesRead;
    }
    const last = buffer.lastIndexOf(10);
    return parseGuardLog(row, buffer.subarray(0, last + 1));
  } finally { await file.close(); }
}

export async function snapshotWindows() {
  const rows = await native<(GuardProcess & { internalFlag: boolean })[]>('snapshot');
  const windows: GuardWindow[] = [];
  for (const row of rows) {
    row.internal = row.internalFlag;
    windows.push(await readLog(row).catch(() => parseGuardLog(row, Buffer.alloc(0))));
  }
  return windows;
}

// Only correlate IDs explicitly associated with the same login GUID. File times
// and a sole settings file are not evidence of which account is signed in.
async function knownAccounts(root: string) {
  const logs = join(root, 'logs');
  const recent = (await readdir(logs)).filter(name => /_Studio_.*\.log$/i.test(name)).sort().reverse().slice(0, 24);
  const known = new Map<string, Set<string>>();
  for (const name of recent) {
    const w = await readLog({ pid: 0, title: '', started: '', internal: false, log: join(logs,name) }, 2 * 1024 * 1024).catch(() => undefined);
    if (!w?.guid || !w.account || w.accountConflict || w.phase === 'ambiguous') continue;
    const users = known.get(w.guid) ?? new Set<string>();
    users.add(w.account);
    known.set(w.guid, users);
  }
  return known;
}

export function enabledSettings(text: string): string {
  const data = JSON.parse(text.replace(/^\uFEFF/, ''));
  const obj = (x: unknown) => !!x && typeof x === 'object' && !Array.isArray(x);
  const server = data?.['mcp-server'];
  if (!obj(data) || (server !== undefined && !obj(server)) ||
      (server?.enabled !== undefined && typeof server.enabled !== 'boolean')) throw new Error('Invalid settings');
  if (server?.enabled === true) return text;
  // Retain the original spelling of all unrelated fields, including large integers.
  if (!server) return text.replace('{', '{"mcp-server":{"enabled":true}' + (Object.keys(data).length ? ',' : ''));
  if ((text.match(/"mcp-server"\s*:/g) ?? []).length !== 1) throw new Error('Ambiguous settings');
  const desired = JSON.stringify({ ...data, 'mcp-server': server.enabled === undefined
    ? { enabled: true, ...server } : { ...server, enabled: true } });
  const candidates = server.enabled === undefined
    ? [text.replace(/"mcp-server"\s*:\s*\{/, s => s + '"enabled":true' + (Object.keys(server).length ? ',' : ''))]
    : [...text.matchAll(/"enabled"\s*:\s*false/g)].map(m => text.slice(0,m.index) + m[0].replace(/false$/, 'true') + text.slice(m.index! + m[0].length));
  const valid = candidates.filter(s => JSON.stringify(JSON.parse(s.replace(/^\uFEFF/, ''))) === desired);
  if (valid.length !== 1) throw new Error('Ambiguous MCP flag');
  return valid[0]!;
}

export async function withGuard<T>(signal: AbortSignal, save: (a: Attempts) => Promise<void>, run: (io: GuardIO) => Promise<T>) {
  const system = windowsStudioSystem();
  const root = join(system.localAppData ?? '', 'Roblox');
  const http = new HttpClient({ signal, timeoutMs: 6000, retries: 0 });
  let client: Awaited<ReturnType<typeof openStudioGuardConnection>> | undefined;
  let history: ReturnType<typeof knownAccounts> | undefined;
  const settings = async (user: string) => {
    if (!/^[1-9]\d*$/.test(user)) throw new Error('Missing account');
    const path = join(root, 'AssistantSettings', user + '.json');
    const info = await lstat(path).catch(e => {
      if (e.code !== 'ENOENT') throw e;
      return undefined;
    });
    if (info && (!info.isFile() || info.size > 512 * 1024)) throw new Error('Invalid settings file');
    const before = info ? await readFile(path, 'utf8') : null;
    return { user, before, after: enabledSettings(before ?? '{}') };
  };
  const targets = new Map<string, string[]>();
  try {
    return await run({
      windows: snapshotWindows, now: Date.now, sleep: ms => delay(ms, undefined, {signal}),
      async list() {
        if (!client || client.closed) {
          client?.dispose();
          client = await openStudioGuardConnection(signal);
        }
        return client.listStudios();
      },
      probe: id => client!.inspectStudio(id),
      async identify(w) {
        if (!w.guid) return;
        const users = (await (history ??= knownAccounts(root))).get(w.guid);
        if (users?.size === 1) return [...users][0];
      },
      async prepare() {
        const stock = await findStudioExecutable(system);
        return (await ensureInternalStudio(stock)).executable;
      },
      async preflight(w) {
        if (w.file) {
          if (!(await stat(w.file)).isFile()) throw new Error('Invalid local file');
          return ['--task','EditFile','--localPlaceFile',w.file];
        }
        if (!w.placeId) throw new Error('Missing place');
        if (!targets.has(w.placeId)) {
          const t = await resolveStudioTarget(http, { place: w.placeId });
          targets.set(w.placeId, ['-task','EditPlace','-placeId',t.placeId,'-universeId',t.universeId]);
        }
        return targets.get(w.placeId)!;
      },
      close: (batch, official) => native<number[]>('close', batch.map(({pid,started,title,log,size}) =>
        ({pid,started,title,log,size,forceOfficial:official.has(pid)}))),
      notifyClosed: showGuardToast,
      async enable(user) {
        const change = await settings(user);
        if (change.before !== change.after && !await native<boolean>('enable', change)) throw new Error('Settings conflict');
        if ((await settings(user)).before !== change.after) throw new Error('Settings changed');
      },
      launch: system.launch, save,
    });
  } finally { client?.dispose(); }
}

export function inspectStudioHealth(signal = new AbortController().signal) {
  return withGuard(signal, async () => {}, inspectStudioWindows);
}
