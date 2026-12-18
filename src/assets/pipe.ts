import { createHmac, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Socket } from 'node:net';
import { AppError } from '../core/errors.js';

export const workerFile = fileURLToPath(new URL('./worker.js', import.meta.url));
function pipePath(path: string) {
  if (process.platform !== 'win32') return path;
  // Task Scheduler and the terminal can spell the same directory as long and 8.3 paths.
  try { return realpathSync.native(path).toLowerCase(); }
  catch { return resolve(path).toLowerCase(); }
}
export function endpoint(home: string) {
  const dir = join(process.env.LOCALAPPDATA ?? home, 'roblox-cloud-cli', 'runtime');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'toolbox.key');
  try {
    writeFileSync(path, randomBytes(32), { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  const key = readFileSync(path);
  if (key.length !== 32) throw new AppError('STORAGE_ERROR', 'Invalid local toolbox key.');
  const version = createHash('sha256')
    .update(pipePath(home))
    .update(pipePath(workerFile))
    .update(String(statSync(workerFile).mtimeMs))
    .update(key)
    .digest('hex');
  return { address: '\\\\.\\pipe\\rbx-assets-' + version, key };
}

export function sign(key: Buffer, value: string) {
  return createHmac('sha256', key).update(value).digest('hex');
}
export function matches(mac: string, expected: string) {
  return (
    typeof mac === 'string' && /^[a-f0-9]{64}$/.test(mac) && timingSafeEqual(Buffer.from(mac), Buffer.from(expected))
  );
}

export function readLine(socket: Socket, limit: number) {
  return new Promise<string>((resolve, reject) => {
    let data = '';
    function cleanup() {
      socket.off('data', receive);
      socket.off('close', fail);
      socket.off('end', fail);
    }
    function fail() {
      cleanup();
      reject(new AppError('NETWORK_ERROR', 'Toolbox disconnected. Check Studio before repeating an insertion.'));
    }
    function receive(chunk: string) {
      data += chunk;
      if (data.length > limit) return fail();
      const end = data.indexOf('\n');
      if (end >= 0) {
        cleanup();
        resolve(data.slice(0, end));
      }
    }
    if (socket.destroyed || socket.readableEnded) return fail();
    socket.setEncoding('utf8');
    socket.on('data', receive).once('close', fail).once('end', fail);
  });
}
