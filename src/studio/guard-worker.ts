import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repairStudioWindows, type Attempts, type GuardReport } from './guard.js';
import { withGuard } from './guard-windows.js';

async function main() {
  const ids = process.argv.slice(2).map(Number);
  if (!ids.length || ids.some(id => !Number.isSafeInteger(id) || id < 0)) return;
  const release = fileURLToPath(new URL('../../', import.meta.url));
  const root = dirname(dirname(release));
  if (!process.env.LOCALAPPDATA || resolve(root).toLowerCase() !== join(process.env.LOCALAPPDATA, 'roblox-cloud-cli-install').toLowerCase()
      || (await readFile(join(root,'current'),'utf8')).trim() !== basename(release)) return;

  const lock = createServer(socket => socket.destroy());
  await new Promise<void>((ok, fail) => {
    lock.once('error', fail);
    lock.listen('\\\\.\\pipe\\rbx-studio-guard-' + (process.env.SESSIONNAME || 'default'), ok);
  });
  try {
    const dir = join(root,'studio-guard');
    await mkdir(dir,{ recursive: true });
    const path = join(dir,'attempts.json');
    let stored = await readFile(path, 'utf8').catch(e => {
      if (e.code !== 'ENOENT') throw e;
      return '{}';
    });
    const attempts: Attempts = JSON.parse(stored);
    const save = async (data: Attempts) => {
      const next = JSON.stringify(data);
      if (next === stored) return;
      await writeFile(path + '.tmp', next);
      await rename(path + '.tmp',path);
      stored = next;
    };
    const record = async (rows: GuardReport[]) => {
      const reports = rows.map(({pid, previousPid, internal, state, reason}) => ({pid, previousPid, internal, state, reason}));
      await writeFile(join(dir, 'last.json'), JSON.stringify({at: new Date().toISOString(), reports}));
    };
    try {
      await withGuard(new AbortController().signal, save, async io => {
        const initial = await io.windows();
        const batch = await repairStudioWindows(io, ids, attempts, initial, process.env.RBX_GUARD_STARTED);
        for (const r of batch) {
          const w = initial.find(row => row.pid === r.pid);
          if (w?.log && w.size && ['loading','play','unknown'].includes(r.state) && (!w.teamTest || w.file || w.placeId)) {
            process.stdout.write(JSON.stringify({pid:w.pid,name:basename(w.log),size:w.size}) + '\n');
          }
        }
        await record(batch);
      });
    } catch {
      await record([{pid:0, internal:false, state:'failed', reason:'guard_error'}]);
      process.exitCode = 1;
    }
  } finally { lock.close(); }
}

main().catch(() => { process.exitCode = 1; });
