import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { installLatest, writeCommand, taskName, updateStatus } from './install-rbx.mjs';

function fixtureRelease(build, archive, digest = createHash('sha256').update(archive).digest('hex')) {
  let downloads = 0;
  return {
    downloads: () => downloads,
    async fetch(url) {
      if (url.endsWith('/releases/latest')) {
        return Response.json({
          tag_name: `rbx-build-${build}`,
          assets: [{ name: 'rbx-windows.zip', state: 'uploaded', digest: `sha256:${digest}` }],
        });
      }
      assert.ok(url.endsWith(`/rbx-build-${build}/rbx-windows.zip`), url);
      downloads += 1;
      return new Response(archive);
    },
  };
}

function mockLatestBuild(archivePath, checkOnly) {
  const preload = `
    import { strict as assert } from 'node:assert';
    import { createHash } from 'node:crypto';
    import { readFile } from 'node:fs/promises';
    ${fixtureRelease.toString()}
    const fixture = fixtureRelease(2, await readFile(${JSON.stringify(archivePath)}));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (url, options) => {
      const endpoint = String(url);
      if (endpoint.endsWith('/releases/latest')) return fixture.fetch(endpoint);
      if (endpoint.endsWith('/rbx-build-2/rbx-windows.zip')) {
        assert.ok(!${checkOnly}, 'Check mode must not download an archive.');
        return fixture.fetch(endpoint);
      }
      return originalFetch(url, options);
    };
  `;
  return `--import=data:text/javascript;base64,${Buffer.from(preload).toString('base64')}`;
}

test('Windows CLI installs, rejects a corrupt update, and activates the next build', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rbx-upgrade-'));
  try {
    const archives = resolve(process.env.RBX_UPGRADE_TEST_DIR ?? 'upgrade-test');
    const oldArchive = await readFile(join(archives, 'old.zip'));
    const newArchivePath = join(archives, 'new.zip');
    const newArchive = await readFile(newArchivePath);
    const old = fixtureRelease(1, oldArchive);
    assert.equal((await installLatest(root, old.fetch)).currentBuild, 1);
    const bin = await writeCommand(root);
    const rbx = (args, nodeOptions = process.env.NODE_OPTIONS) => execFileSync(process.env.ComSpec, ['/d', '/c', 'rbx.cmd', ...args], {
      cwd: bin, encoding: 'utf8', windowsHide: true, env: { ...process.env, NODE_OPTIONS: nodeOptions },
    }).trim();
    assert.match(rbx(['--version']), /\+build\.1$/);
    assert.equal((await installLatest(root, old.fetch)).status, 'up_to_date');
    assert.equal(old.downloads(), 1);

    const corrupt = fixtureRelease(2, newArchive, '0'.repeat(64));
    await assert.rejects(installLatest(root, corrupt.fetch), /SHA-256 verification/);
    assert.match(rbx(['--version']), /\+build\.1$/);

    const checkOnly = mockLatestBuild(newArchivePath, true);
    assert.deepEqual(JSON.parse(rbx(['--json', 'update', '--check'], checkOnly)).data, {
      status: 'update_available', currentBuild: 1, latestBuild: 2,
    });
    assert.match(rbx(['--version']), /\+build\.1$/);
    assert.deepEqual(JSON.parse(rbx(['--json', 'update'], mockLatestBuild(newArchivePath, false))).data, {
      status: 'updated', previousBuild: 1, currentBuild: 2, latestBuild: 2,
    });
    assert.match(rbx(['--version']), /\+build\.2$/);
    await waitForTask(root);
    removeTestTask(root);
    assert.equal(JSON.parse(rbx(['--json', 'update', '--status'])).data.healthy, false);
    assert.match(rbx(['--help']), /Usage: rbx/);
    await waitForTask(root);
    assert.match(rbx(['update', '--check'], checkOnly), /up to date \(build 2\)/);
    assert.match(rbx(['update'], checkOnly), /up to date \(build 2\)/);
    const health = JSON.parse(rbx(['--json', 'update', '--status'])).data;
    assert.ok(health.healthy && health.workerPresent);
    assert.equal(health.currentBuild, 2);
    assert.equal(health.lastCheck.status, 'up_to_date');
    assert.equal((await installLatest(root, old.fetch)).status, 'up_to_date');
    assert.equal(await readFile(join(root, 'current'), 'utf8'), '2');
  } finally {
    removeTestTask(root);
    await rm(root, { recursive: true, force: true });
  }
});

async function waitForTask(root) {
  for (let i = 0; i < 10; i++) {
    if ((await updateStatus(root)).healthy) return;
    await delay(250);
  }
  assert.fail('Expected a healthy update task');
}

function removeTestTask(root) {
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $service = New-Object -ComObject Schedule.Service
    $service.Connect()
    try { $service.GetFolder('\\').DeleteTask('${taskName(root)}', 0) }
    catch { if ($_.Exception.HResult -ne -2147024894) { throw } }
  `], { windowsHide: true });
}

test('legacy activation migrates without a subsequent CLI command', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rbx-legacy-test-'));
  try {
    const archive = await readFile(resolve(process.env.RBX_UPGRADE_TEST_DIR ?? 'upgrade-test', 'new.zip'));
    await writeFile(join(root, 'current'), '1');
    await writeFile(join(root, 'update-rbx.mjs'), '// legacy updater');
    // installLatest uses the legacy sequence: probe versions/2, then replace current.
    await installLatest(root, fixtureRelease(2, archive).fetch);
    await waitForTask(root);
  } finally {
    removeTestTask(root);
    await rm(root, { recursive: true, force: true });
  }
});
