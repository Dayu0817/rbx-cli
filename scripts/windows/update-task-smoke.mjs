import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, mkdir, writeFile, rm, readFile, readdir, rmdir, symlink } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { ensureSharedDirectories, installLatest, repairUpdates, taskName, updateStatus, runUpdate } from './install-rbx.mjs';

test('new installation and Toolbox directories are visible outside the packaged terminal', async () => {
  const local = process.env.LOCALAPPDATA;
  const prefix = 'roblox-cloud-cli-test-' + randomUUID();
  const names = [prefix + '-install', prefix];
  try {
    await ensureSharedDirectories(names);
    await ensureSharedDirectories(names);
    for (const name of names) {
      const path = join(local, name);
      const expected = join(realpathSync.native(local), name);
      assert.equal(realpathSync.native(path), expected);
      const stage = await mkdtemp(join(path, '.stage-'));
      try { assert.equal(realpathSync.native(stage), join(expected, basename(stage))); }
      finally { await rmdir(stage); }
    }
  } finally {
    for (const name of names) await rmdir(join(local, name)).catch(e => { if (e.code !== 'ENOENT') throw e; });
  }
});

test('private copies stop setup, update and repair before downloads or writes', async () => {
  const local = process.env.LOCALAPPDATA;
  const temp = await mkdtemp(join(tmpdir(), 'rbx-private-'));
  const root = join(temp, 'roblox-cloud-cli-install');
  const shadow = join(temp, 'LocalCache', 'Local', 'roblox-cloud-cli-install');
  try {
    await mkdir(shadow, { recursive: true });
    await symlink(shadow, root, 'junction');
    process.env.LOCALAPPDATA = temp;
    const fetch = () => assert.fail('unexpected download');
    await assert.rejects(installLatest(root, fetch), /Redirected RBX directory/);
    await assert.rejects(runUpdate(root, 'manual', fetch), /Redirected RBX directory/);
    await assert.rejects(repairUpdates(root), /Redirected RBX directory/);
    await assert.rejects(runUpdate(shadow, 'scheduled', fetch), /private LocalCache/);
    assert.deepEqual(await readdir(shadow), []);
  } finally {
    process.env.LOCALAPPDATA = local;
    await rm(temp, { recursive: true, force: true });
  }
});

test('Windows scheduler repairs an isolated installation and retains diagnostics', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rbx-task-test-'));
  const release = join(root, 'versions', '1');
  const name = taskName(root);
  function scheduler(command) {
    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
      $ErrorActionPreference = 'Stop'
      $service = New-Object -ComObject Schedule.Service
      $service.Connect()
      $folder = $service.GetFolder('\\')
      $name = '${name}'
      ${command}
    `], { windowsHide: true, encoding: 'utf8', env: { ...process.env, TEST_ROOT: root } });
  }
  try {
    await mkdir(release, { recursive: true });
    await writeFile(join(root, 'current'), '1');
    for (const file of ['install-rbx.mjs', 'rbx-launcher.cjs']) {
      await copyFile(new URL(file, import.meta.url), join(release, file));
    }
    // Keep the actual scheduled entry point, substituting only GitHub's reply.
    const installer = join(release, 'install-rbx.mjs');
    await writeFile(installer, `globalThis.fetch = async () => Response.json({ tag_name: 'rbx-build-1' });\n` +
      await readFile(installer, 'utf8'));
    const link = join(root, 'Roblox Cloud CLI Update.lnk');
    scheduler(`
      $path = Join-Path $env:TEST_ROOT 'Roblox Cloud CLI Update.lnk'
      $link = (New-Object -ComObject WScript.Shell).CreateShortcut($path)
      $link.TargetPath = (Get-Command node.exe).Source
      $link.Arguments = '"' + (Join-Path $env:TEST_ROOT 'update-rbx.mjs') + '" launch "' + $path + '"'
      $link.Save()
    `);
    assert.equal((await updateStatus(root)).healthy, false);
    assert.ok((await repairUpdates(root, root)).healthy);
    await assert.rejects(readFile(link), { code: 'ENOENT' });
    const initial = await updateStatus(root);
    assert.ok(initial.healthy && initial.workerPresent);
    assert.equal((await repairUpdates(root, root)).nextRun, initial.nextRun);
    scheduler('$folder.DeleteTask($name, 0)');
    assert.ok((await repairUpdates(root, root)).healthy);
    await assert.rejects(runUpdate(root, 'scheduled', async () => { throw new Error('offline'); }), /offline/);
    scheduler('$null = $folder.GetTask($name).Run($null)');
    for (let attempt = 0; attempt < 60; attempt++) {
      const events = JSON.parse(await readFile(join(root, 'update-history.json'), 'utf8'));
      if (events[0].status === 'up_to_date') break;
      await delay(250);
    }
    const state = await updateStatus(root);
    assert.equal(state.lastFailure.error, 'offline');
    assert.equal(state.lastCheck.status, 'up_to_date');
    assert.ok(state.lastSuccess);
  } finally {
    scheduler('try { $folder.DeleteTask($name, 0) } catch { if ($_.Exception.HResult -ne -2147024894) { throw } }');
    await rm(root, { recursive: true, force: true });
  }
});
