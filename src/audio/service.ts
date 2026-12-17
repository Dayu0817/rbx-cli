import { searchAssets } from '../assets/search.js';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { ManagedCliAuth, requiredAccess } from '../auth/managed-auth.js';
import { AppError, errorInfo } from '../core/errors.js';
import { LocalStore } from '../storage/store.js';
import { HttpClient } from '../transport/http-client.js';
import { pipe } from './client.js';
import { AudioLibrary, invalid, queries, query, type Request, type Track } from './library.js';

const home = process.argv[2]!,
  root = join(home, 'asset-preview');
const server = createServer();
server.on('error', (e: NodeJS.ErrnoException) => process.exit(e.code === 'EADDRINUSE' ? 2 : 1));
server.listen(pipe(root), start);

function start() {
  let client: Promise<HttpClient> | undefined;
  function connect() {
    if (!client) {
      client = new ManagedCliAuth(new LocalStore(home))
        .key(requiredAccess('asset preview'))
        .then((apiKey) => new HttpClient({ apiKey, intervalMs: 250 }))
        .catch((e) => {
          client = undefined;
          throw e;
        });
    }
    return client;
  }
  const library = new AudioLibrary(root, connect, () => send({ library: library.data }));
  const lib = library.data;
  const host = spawn(fileURLToPath(new URL('./viewer/Audio.exe', import.meta.url)), [root], {
    windowsHide: false,
    env: {
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      LOCALAPPDATA: process.env.LOCALAPPDATA,
      USERPROFILE: process.env.USERPROFILE,
      PATH: process.env.PATH,
      ProgramFiles: process.env.ProgramFiles,
      'ProgramFiles(x86)': process.env['ProgramFiles(x86)'],
    },
  });
  host.on('exit', () => process.exit(0));
  host.on('error', () => process.exit(1));
  host.stdin.on('error', () => process.exit(1));
  host.stderr.resume();
  const send = (data: unknown) => host.stdin.write(JSON.stringify(data) + '\n');
  let playback: { state: string; id?: string } = { state: 'stopped' };
  let ready!: () => void;
  let chain = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const timeout = setTimeout(() => {
    host.kill();
    process.exit(1);
  }, 18000);
  let serial = 0;
  const replies = new Map<number, (error?: string) => void>();
  function control(op: string, value?: string) {
    return new Promise<void>((resolve, reject) => {
      const seq = ++serial;
      const timer = setTimeout(() => {
        replies.delete(seq);
        reject(new AppError('TIMEOUT', 'Playback not confirmed.'));
      }, 8000);
      replies.set(seq, (error) => {
        clearTimeout(timer);
        replies.delete(seq);
        if (error) reject(new AppError('INVALID_RESPONSE', error));
        else resolve();
      });
      send({ seq, op, value });
    });
  }
  const status = () => ({ open: true, pid: host.pid, ...lib, playback });
  async function run(r: Request, gui = false) {
    const { op, args } = r;
    if (gui && op === 'search') {
      const [query, type, token] = args;
      if (!query || (type !== 'audio' && type !== 'image')) invalid('Choose audio or image.');
      const result = await searchAssets(new HttpClient(), query, { type, limit: 20, pageToken: token });
      if (!result.assets.length) invalid('未找到素材');
      const group = (type === 'image' ? '图片 · ' : '音频 · ') + query;
      library.change({ op: 'preview', args: result.assets.map((a) => a.assetId), group, items: result.assets });
      send({ page: { query, type, group, token: result.nextPageToken } });
      return;
    }
    if (op === 'status') return status();
    if (queries.includes(op)) return query(lib, r);
    if (op === 'close') {
      server.close();
      host.stdin.write('close\n');
      return { open: false };
    }
    if (!gui && ['open', 'preview', 'select', 'play', 'group show', 'show'].includes(op)) host.stdin.write('focus\n');
    if (op === 'open') {
      library.refreshNames();
      return status();
    }
    if (op === 'show' && args[0] !== 'all') invalid('Use all.');
    if (op === 'seek' && (!Number.isFinite(Number(args[0])) || Number(args[0]) < 0))
      invalid('Expected positive seconds or zero.');
    if (['play', 'next', 'prev'].includes(op)) {
      const visible = lib.tracks.filter(
        (t) => t.kind !== 'image' && t.state === 'ready' && (!lib.group || t.groups.includes(lib.group)),
      );
      const index = visible.findIndex((t) => t.id === (playback.id ?? lib.selected));
      const n = op === 'next' ? index + 1 : index < 0 ? visible.length - 1 : index - 1;
      const t =
        op === 'play' ? (query(lib, { op: 'get', args }) as Track) : visible[(n + visible.length) % visible.length];
      if (!t || t.kind === 'image' || t.state !== 'ready')
        invalid('Audio unavailable. Check download status or retry.');
      library.change({ op: 'select', args: [t.id] });
      await control('play', t.id);
    } else if (['pause', 'stop', 'resume', 'seek'].includes(op)) await control(op, args[0]);
    else {
      if (op === 'retry') client = undefined;
      if (op === 'preview') library.refreshNames();
      library.change(r);
      if (playback.id && !lib.tracks.some((t) => t.id === playback.id && t.state === 'ready')) await control('stop');
      if (op === 'select') send({ reveal: lib.selected });
    }
    return status();
  }
  createInterface({ input: host.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.ready) {
      clearTimeout(timeout);
      library.save();
      library.refreshNames();
      ready();
    }
    if (msg.playback) playback = msg.playback;
    if (msg.seq) replies.get(msg.seq)?.(msg.error);
    if (msg.meta) {
      const t = lib.tracks.find((t) => t.id === msg.meta && t.state === 'ready');
      if (t && msg.duration > 0 && t.duration !== msg.duration) {
        t.duration = msg.duration;
        library.save();
      }
      if (t && msg.failed) {
        t.state = 'failed';
        t.error = 'DECODE_FAILED';
        library.save();
      }
    }
    if (msg.op)
      chain = chain.then(async () => {
        try {
          await run(msg, true);
        } catch (e) {
          send({ error: errorInfo(e).message });
        }
      });
  });
  server.on('connection', (socket) => {
    socket.on('error', () => {}).setTimeout(30000, () => socket.destroy());
    createInterface({ input: socket }).once('line', (line) => {
      chain = chain.then(async () => {
        try {
          socket.end(JSON.stringify({ value: await run(JSON.parse(line)) }));
        } catch (e) {
          socket.end(JSON.stringify({ error: errorInfo(e) }));
        }
      });
    });
  });
}
