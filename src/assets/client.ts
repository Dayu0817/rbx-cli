import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { AppError } from '../core/errors.js';
import { endpoint, workerFile, sign, matches, readLine } from './pipe.js';
import { executeToolbox, type ToolboxRequest, type ToolboxResults } from './runtime.js';

export async function exchange(target: ReturnType<typeof endpoint>, body: string, signal: AbortSignal) {
  const socket = createConnection(target.address);
  socket.on('error', () => socket.destroy());
  const cancel = () => socket.destroy();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    socket.setTimeout(4000, cancel);
    let greeting;
    try {
      greeting = await readLine(socket, 256);
    } catch {
      // No request bytes sent yet.
      return undefined;
    }
    const [nonce, proof] = greeting.split(' ');
    if (!nonce || !proof || !matches(proof, sign(target.key, 'server:' + nonce)))
      throw new AppError('NETWORK_ERROR', 'Toolbox service identity check failed.');
    if (signal.aborted) throw new AppError('CANCELLED', 'Operation cancelled.');
    // Do not put a total deadline on large inserts. Each remote call has its own timeout.
    socket.setTimeout(0);
    socket.write(sign(target.key, nonce + ':' + body) + ' ' + body + '\n');
    // Never retry or fall back once a request has been transmitted.
    const reply = JSON.parse(await readLine(socket, 64 * 1024 * 1024));
    if (reply.error) throw new AppError(reply.error.code, reply.error.message, reply.error.httpStatus);
    if (reply.result === undefined) throw new AppError('INVALID_RESPONSE', 'Missing toolbox result.');
    return reply.result;
  } finally {
    signal.removeEventListener('abort', cancel);
    socket.destroy();
  }
}

export async function toolbox<T extends ToolboxRequest>(
  home: string,
  request: T,
  signal: AbortSignal,
): Promise<ToolboxResults[T['op']]> {
  const direct = () => executeToolbox(request, signal) as Promise<ToolboxResults[T['op']]>;
  if (process.platform !== 'win32' || !existsSync(workerFile) || process.env.RBX_TOOLBOX_DIRECT === '1')
    return direct();
  const body = JSON.stringify(request);
  if (body.length > 1000000) return direct();
  let target: ReturnType<typeof endpoint>;
  try {
    target = endpoint(home);
  } catch {
    return direct();
  }
  let child: ReturnType<typeof spawn> | undefined;
  for (let attempt = 0; attempt < 40; attempt++) {
    if (signal.aborted) throw new AppError('CANCELLED', 'Operation cancelled.');
    const result = await exchange(target, body, signal);
    if (result !== undefined) return result;
    if (!child) {
      // Public reads and Studio MCP need no account credentials.
      const allowed =
        /^(systemroot|windir|comspec|path|pathext|appdata|localappdata|userprofile|programfiles(?:\(x86\))?|programdata|temp|tmp|https?_proxy|no_proxy|node_extra_ca_certs|node_use_env_proxy)$/i;
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => allowed.test(name)));
      child = spawn(process.execPath, [workerFile, home], { windowsHide: true, detached: true, stdio: 'ignore', env });
      child.on('error', () => {});
      child.unref();
    }
    if (child.exitCode !== null && child.exitCode !== 2) break;
    await delay(40, undefined, { signal });
  }
  return direct();
}
