import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promisify } from 'node:util';
import { execFile, execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { repairUpdates, taskName, uninstall, updateStatus } from './install-rbx.mjs';
import { endpoint } from '../../dist/assets/pipe.js';
import { exchange } from '../../dist/assets/client.js';
import { needsMaintenance } from '../../dist/cli/daemon-health.js';

test('isolated Windows daemon starts, recovers and changes build', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rbx-daemon-test-'));
  const name = taskName(root);
  const daemon = name.replace('Update', 'Daemon');
  async function stage(build) {
    const release = join(root, 'versions', String(build));
    await mkdir(join(release,'dist','studio'), {recursive:true});
    await mkdir(join(release,'dist','assets'), {recursive:true});
    await writeFile(join(release,'rbx-release.json'),JSON.stringify({build,commit:'a'.repeat(40)}));
    for (const file of ['install-rbx.mjs','rbx-launcher.cjs'])
      await copyFile(new URL(file,import.meta.url),join(release,file));
    await copyFile(new URL('../../dist/studio/StudioGuard.exe',import.meta.url),join(release,'dist','studio','StudioGuard.exe'));
    const worker = new URL('../../dist/assets/worker.js',import.meta.url);
    await writeFile(join(release,'dist','assets','worker.js'), 'import(' + JSON.stringify(worker.href) + ');');
    await writeFile(join(root,'current'),String(build));
    await repairUpdates(root,root,0,true);
  }
  async function ready(oldPid, ms=12000) {
    const until = Date.now()+ms;
    let status;
    do {
      status = await updateStatus(root);
      if (status.healthy && status.daemon?.pid && status.daemon.pid !== oldPid) return status.daemon;
      await delay(450);
    } while (Date.now()<until);
    assert.fail(JSON.stringify(status));
  }
  try {
    await stage(1);
    const first = await ready();
    console.log('Ready',first);
    const release = join(root,'versions','1');
    assert.equal(needsMaintenance(release),false);
    const local = process.env.LOCALAPPDATA;
    let target;
    try {
      process.env.LOCALAPPDATA = root;
      target = endpoint(join(root,'ROBLOX-cloud-cli'));
    } finally { process.env.LOCALAPPDATA = local; }
    // An unsupported operation exercises the authenticated pipe without contacting Roblox.
    await assert.rejects(exchange(target,'{"op":"offline-test"}',new AbortController().signal),
      {code:'ARGUMENT_ERROR'});
    await repairUpdates(root,root,0,true);
    assert.equal((await ready()).pid,first.pid);
    process.kill(first.toolboxPid);
    await delay(1500);
    const restarted = await ready();
    assert.notEqual(restarted.toolboxPid,first.toolboxPid);
    assert.equal(restarted.pid,first.pid);
    assert.ok(restarted.lastError);
    // A stale working directory prevents Windows from launching an otherwise valid task.
    execFileSync('powershell.exe', ['-NoProfile','-NonInteractive','-Command',`
      $ErrorActionPreference = 'Stop'
      foreach ($n in '${name}', '${daemon}') {
        $a = (Get-ScheduledTask -TaskName $n).Actions[0]
        $a.WorkingDirectory = Join-Path $a.WorkingDirectory 'missing'
        Set-ScheduledTask -TaskName $n -Action $a | Out-Null
      }
    `], {windowsHide:true});
    const stale = await updateStatus(root);
    assert.equal(stale.daemon.registered,false);
    assert.equal(stale.healthy,false);
    await repairUpdates(root,root,0,true);
    assert.equal((await ready()).pid,first.pid);
    process.kill(first.pid);
    await delay(300);
    assert.equal(needsMaintenance(release),true);
    if (process.env.RBX_TEST_WAIT_FOR_TASK !== '1') await repairUpdates(root,root,0,true);
    const recovered = await ready(first.pid,100000);
    console.log('Recovered',recovered);
    await stage(2);
    const next = await ready(recovered.pid);
    assert.equal(next.build,2);
    console.log('Handoff',next);
    // Make the actual scheduled action fail, then restore the binary before direct recovery.
    const dir = join(root,'versions','2');
    const exe = join(dir,'dist','studio','StudioGuard.exe');
    process.kill(next.pid);
    await delay(500);
    await rename(exe,exe+'.held');
    const repair = promisify(execFile)(process.execPath, ['--input-type=module','-e',
      "import {repairUpdates} from './scripts/windows/install-rbx.mjs'; await repairUpdates(process.argv[1],process.argv[1],0,true)",root],
      {windowsHide:true}).catch(error => error);
    let failed;
    try {
      for (let i=0;i<8;i++) {
        failed = await updateStatus(root);
        if (failed.daemon?.lastResult === -2147024894) break;
      }
    } finally { await rename(exe+'.held',exe); }
    const result = await repair;
    if (result instanceof Error) throw result;
    assert.equal(failed.daemon.lastResult,-2147024894);
    const direct = await ready(next.pid);
    assert.equal(direct.directLaunch,true);
    assert.equal(direct.lastResult,-2147024894);
    assert.equal(JSON.parse(await readFile(join(dir,'daemon-start.json'),'utf8')).pid,direct.pid);
    await writeFile(join(root,'backup.txt'),'preserved');
    await uninstall(root);
    assert.equal(await readFile(join(root,'backup.txt'),'utf8'),'preserved');
    await assert.rejects(readFile(join(root,'versions','2','daemon.json')), {code:'ENOENT'});
    await delay(1000);
    for (const pid of [direct.pid,direct.toolboxPid]) assert.throws(() => process.kill(pid,0));
    const removed = await updateStatus(root);
    assert.equal(removed.daemon,undefined);
    assert.equal(removed.healthy,false);
  } finally {
    execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',`
      $s = New-Object -ComObject Schedule.Service
      $s.Connect()
      $f = $s.GetFolder('\\')
      foreach ($n in '${name}', '${daemon}') {
        try { $f.GetTask($n).Stop(0); $f.DeleteTask($n,0) } catch {}
      }
      exit 0`], {windowsHide:true});
    await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:200});
  }
});
