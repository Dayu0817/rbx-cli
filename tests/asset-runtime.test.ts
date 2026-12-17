import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { exchange } from '../src/assets/client.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { matches, sign } from '../src/assets/pipe.js';
import { StudioPool, executeToolbox, type ToolboxRequest } from '../src/assets/runtime.js';
import { type StudioEditSession } from '../src/studio/mcp.js';

const session: StudioEditSession = {
  execute: async () => assert.fail(),
  save: async () => assert.fail(),
  insert: async () => assert.fail(),
};

test('shared Studio transport serializes requests and resolves the target again on every call', async () => {
  const places: string[] = [];
  let opened = 0,
    closed = 0,
    running = false;
  const pool = new StudioPool(async (signal) => {
    opened++;
    return {
      get closed() {
        return signal.aborted;
      },
      dispose() {
        closed++;
      },
      async run(place, fn) {
        assert.equal(running, false);
        running = true;
        places.push(place);
        try {
          return await fn(session);
        } finally {
          running = false;
        }
      },
    };
  });
  const controller = new AbortController();
  const a = pool.connect('11', controller.signal, async () => {
    await setImmediate();
    return 'a';
  });
  const b = pool.connect('22', controller.signal, async () => 'b');
  assert.deepEqual(await Promise.all([a, b]), ['a', 'b']);
  assert.deepEqual(places, ['11', '22']);
  assert.equal(opened, 1);
  pool.dispose();
  assert.equal(closed, 1);
});

test('cancellation never repeats an in-flight insert and the next command opens a fresh transport', async () => {
  let opened = 0,
    writes = 0;
  const pool = new StudioPool(async (signal) => {
    opened++;
    return {
      get closed() {
        return signal.aborted;
      },
      dispose() {},
      async run(_, fn) {
        return fn(session);
      },
    };
  });
  const controller = new AbortController();
  await assert.rejects(
    pool.connect('11', controller.signal, async () => {
      writes++;
      controller.abort();
      throw Error('unknown receipt');
    }),
    /unknown receipt/,
  );
  await assert.rejects(
    pool.connect('22', controller.signal, async () => assert.fail()),
    { code: 'CANCELLED' },
  );
  await pool.connect('33', new AbortController().signal, async () => true);
  assert.equal(writes, 1);
  assert.equal(opened, 2);
  pool.dispose();
});

test('toolbox pipe proof binds the nonce and exact payload', () => {
  const key = Buffer.alloc(32, 2);
  const mac = sign(key, 'nonce:request');
  assert.ok(matches(mac, sign(key, 'nonce:request')));
  assert.ok(!matches(mac, sign(key, 'new:request')));
  assert.ok(!matches(mac, sign(key, 'nonce:other')));
  assert.ok(!matches(mac, sign(Buffer.alloc(32, 3), 'nonce:request')));
  assert.ok(!matches('bad', mac));
});

test('background protocol cannot forward arbitrary tools or authenticated commands', async () => {
  for (const op of ['execute_luau', 'save', 'upload', 'grant', 'publish']) {
    await assert.rejects(executeToolbox({ op } as unknown as ToolboxRequest, new AbortController().signal), {
      code: 'ARGUMENT_ERROR',
    });
  }
});

test('a lost pipe receipt after sending never signals safe fallback', async (t) => {
  const address =
    process.platform === 'win32' ? '\\\\.\\pipe\\rbx-test-' + randomUUID() : join(tmpdir(), 'rbx-' + randomUUID());
  const key = Buffer.alloc(32, 42);
  let requests = 0;
  const server = createServer((socket) => {
    socket.write('abc ' + sign(key, 'server:abc') + '\n');
    socket.once('data', () => {
      requests++;
      socket.end();
    });
  });
  server.listen(address);
  await once(server, 'listening');
  t.after(() => server.close());
  await assert.rejects(exchange({ address, key }, '{"op":"insert"}', new AbortController().signal), {
    code: 'NETWORK_ERROR',
  });
  assert.equal(requests, 1);
});

test('untrusted local listener receives no command', async (t) => {
  const address =
    process.platform === 'win32' ? '\\\\.\\pipe\\rbx-test-' + randomUUID() : join(tmpdir(), 'rbx-' + randomUUID());
  let received = 0;
  const server = createServer((socket) => {
    socket.on('data', (chunk) => (received += chunk.length));
    socket.end('bad proof\n');
  });
  server.listen(address);
  await once(server, 'listening');
  t.after(() => server.close());
  await assert.rejects(
    exchange({ address, key: Buffer.alloc(32) }, '{}', new AbortController().signal),
    /identity check/,
  );
  assert.equal(received, 0);
});
