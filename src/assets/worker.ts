import { Agent, setGlobalDispatcher } from 'undici';
import { createServer, type Socket } from 'node:net';
import { randomUUID } from 'node:crypto';
import { errorInfo } from '../core/errors.js';
import { endpoint, sign, matches, readLine } from './pipe.js';
import { executeToolbox, StudioPool } from './runtime.js';

const { address, key } = endpoint(process.argv[2]!);
const pool = new StudioPool();
const http = new Agent({ connections: 4, keepAliveTimeout: 60_000, keepAliveMaxTimeout: 60_000 });
setGlobalDispatcher(http);
let active = 0;
let timer: NodeJS.Timeout | undefined;
function idle() {
  if (active) return;
  timer = setTimeout(() => {
    server.close();
    pool.dispose();
    void http.close();
  }, 120_000);
}
async function handle(socket: Socket) {
  const controller = new AbortController();
  socket.on('error', () => socket.destroy()).on('close', () => controller.abort());
  socket.setTimeout(5000, () => socket.destroy());
  const nonce = randomUUID();
  socket.write(nonce + ' ' + sign(key, 'server:' + nonce) + '\n');
  const line = await readLine(socket, 1024 * 1024);
  const body = line.slice(65);
  if (!matches(line.slice(0, 64), sign(key, nonce + ':' + body))) return socket.destroy();
  socket.setTimeout(0);
  try {
    const result = await executeToolbox(JSON.parse(body), controller.signal, pool);
    socket.end(JSON.stringify({ result }) + '\n');
  } catch (e) {
    socket.end(JSON.stringify({ error: errorInfo(e) }) + '\n');
  }
}
const server = createServer((socket) => {
  clearTimeout(timer);
  active++;
  void handle(socket)
    .catch(() => socket.destroy())
    .finally(() => {
      active--;
      idle();
    });
});
server.on('error', (e: NodeJS.ErrnoException) => process.exit(e.code === 'EADDRINUSE' ? 2 : 1));
server.listen(address, idle);
