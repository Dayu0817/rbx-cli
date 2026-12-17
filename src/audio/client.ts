import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { ids, invalid } from './library.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { AppError } from '../core/errors.js';
import { load, queries, query, type Request } from './library.js';

export function pipe(root: string) {
  const token = join(root, 'session.key');
  if (!existsSync(token)) {
    try {
      writeFileSync(token, randomUUID(), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  return (
    '\\\\.\\pipe\\rbx-audio-' +
    createHash('sha256').update(root.toLowerCase()).update(readFileSync(token)).digest('hex')
  );
}

function exchange(path: string, request: Request) {
  return new Promise<unknown>((resolve, reject) => {
    let data = '',
      connected = false;
    const socket = createConnection(path, () => {
      connected = true;
      socket.write(JSON.stringify(request) + '\n');
    });
    socket
      .setEncoding('utf8')
      .setTimeout(25000, () => socket.destroy(new AppError('TIMEOUT', 'Player did not respond.')));
    socket.on('data', (chunk) => {
      data += chunk;
    });
    socket.on('error', (e: NodeJS.ErrnoException) => {
      if (!connected && ['ENOENT', 'ECONNREFUSED'].includes(e.code!)) resolve(undefined);
      else reject(e);
    });
    socket.on('end', () => {
      try {
        const result = JSON.parse(data);
        if (result.error) reject(new AppError(result.error.code, result.error.message));
        else resolve(result.value);
      } catch {
        reject(new AppError('INVALID_RESPONSE', 'Player closed without a response.'));
      }
    });
  });
}

export async function audioRequest(home: string, request: Request) {
  if (request.op === 'preview' && !ids(request.args).length) invalid('Enter at least one audio ID.');
  const root = join(home, 'asset-preview');
  if (process.platform === 'win32') {
    mkdirSync(root, { recursive: true });
    const path = pipe(root);
    const result = await exchange(path, request);
    if (result !== undefined) return result;
  }
  if (request.op === 'close') return { open: false };
  if (queries.includes(request.op)) {
    const lib = load(root);
    return request.op === 'status' ? { open: false, ...lib, playback: { state: 'stopped' } } : query(lib, request);
  }
  if (process.platform !== 'win32') throw new AppError('UNSUPPORTED_PLATFORM', 'The audio window requires Windows.');
  const host = fileURLToPath(new URL('./viewer/Audio.exe', import.meta.url));
  if (!existsSync(host))
    throw new AppError(
      'UNSUPPORTED_PLATFORM',
      'Build with npm run build and scripts/windows/build-audio.ps1 or use the Windows release.',
    );
  const service = fileURLToPath(new URL('./service.js', import.meta.url));
  const child = spawn(process.execPath, [service, home], { stdio: 'ignore', detached: true, windowsHide: true });
  child.unref();
  for (let i = 0; i < 100; i++) {
    await sleep(100);
    const result = await exchange(pipe(root), request);
    if (result !== undefined) return result;
    if (child.exitCode !== null && child.exitCode !== 2) break;
  }
  throw new AppError('TIMEOUT', 'Could not open audio window. Check Microsoft Edge WebView2 Runtime.');
}
