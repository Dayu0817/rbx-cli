import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const repository = 'Hollower233/rbx-cli';
const archiveName = 'rbx-windows.zip';
const node = process.execPath;
const npm = join(dirname(node), 'node_modules', 'npm', 'bin', 'npm-cli.js');

function run(executable, args, options = {}) {
  const result = spawnSync(executable, args, {
    encoding: 'utf8', windowsHide: true, timeout: 5 * 60 * 1000, ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${executable} failed (${result.status}): ${result.stderr.trim().slice(-1500)}`);
  }
  return result.stdout;
}

async function withLock(root, name, action, retries = 0) {
  const hash = createHash('sha256').update(resolve(root).toLowerCase()).digest('hex');
  const pipe = `\\\\.\\pipe\\roblox-cloud-cli-${name}-${hash}`;
  const server = createServer((socket) => socket.destroy());
  try {
    await new Promise((ready, reject) => {
      server.once('error', reject);
      server.listen(pipe, ready);
    });
  } catch (error) {
    if (error.code === 'EADDRINUSE') {
      if (!retries) return;
      await delay(200);
      return withLock(root, name, action, retries - 1);
    }
    throw error;
  }
  try {
    return await action();
  } finally {
    server.close();
  }
}

async function currentBuild(root) {
  try {
    const build = (await readFile(join(root, 'current'), 'utf8')).trim();
    if (!/^[1-9]\d*$/.test(build)) throw new Error('Invalid installed build number.');
    return Number(build);
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
}

async function request(url, fetchRelease, signal) {
  const timeout = AbortSignal.timeout(90_000);
  const response = await fetchRelease(url, {
    headers: { 'User-Agent': 'rbx-cli-updater' },
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });
  if (!response.ok) throw new Error(`GitHub request failed with HTTP ${response.status}.`);
  return response;
}

async function latestRelease(fetchRelease, signal) {
  const release = await (await request(`https://api.github.com/repos/${repository}/releases/latest`, fetchRelease, signal)).json();
  const match = /^rbx-build-([1-9]\d*)$/.exec(release.tag_name);
  if (!match) throw new Error('Unrecognized rbx release tag.');
  const build = Number(match[1]);
  if (!Number.isSafeInteger(build)) throw new Error('Invalid release build number.');
  return { build, tag: release.tag_name, assets: release.assets };
}

function archiveDigest(release) {
  const asset = release.assets?.find((entry) => entry.name === archiveName && entry.state === 'uploaded');
  const digest = /^sha256:([0-9a-f]{64})$/i.exec(asset?.digest);
  if (!digest) throw new Error('The Windows archive is missing its SHA-256 digest.');
  return digest[1].toLowerCase();
}

export async function checkLatest(root, fetchRelease = fetch, signal) {
  const release = await latestRelease(fetchRelease, signal);
  const installed = await currentBuild(root);
  if (release.build > installed) {
    archiveDigest(release);
    return { status: 'update_available', currentBuild: installed, latestBuild: release.build };
  }
  return { status: 'up_to_date', currentBuild: installed, latestBuild: release.build };
}

// Packaged terminals can redirect new LocalAppData directories to their private
// LocalCache. The scheduler and Toolbox must see the same files as the CLI.
function createSharedDirectories(names) {
  const code = names.map(name =>
    `[void][IO.Directory]::CreateDirectory((Join-Path $env:LOCALAPPDATA '${name}'))`
  ).join('\n');
  const encoded = Buffer.from("$ErrorActionPreference='Stop'\n" + code, 'utf16le').toString('base64');
  const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  run(shell, ['-NoProfile', '-NonInteractive', '-Command', String.raw`
$ErrorActionPreference = 'Stop'
$service = New-Object -ComObject Schedule.Service
$service.Connect()
$folder = $service.GetFolder('\')
$id = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$name = 'RBX CLI Setup ' + [guid]::NewGuid()
$d = $service.NewTask(0)
$d.Principal.UserId = $id
$d.Principal.LogonType = 3
$d.Principal.RunLevel = 0
$d.Settings.DisallowStartIfOnBatteries = $false
$d.Settings.StopIfGoingOnBatteries = $false
$d.Settings.ExecutionTimeLimit = 'PT1M'
$a = $d.Actions.Create(0)
$a.Path = Join-Path $PSHOME 'powershell.exe'
$a.Arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${encoded}'
$task = $folder.RegisterTaskDefinition($name, $d, 2, $id, $null, 3)
try {
    $instance = $task.Run($null)
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    do {
        Start-Sleep -Milliseconds 150
        $task = $folder.GetTask($name)
        if ($task.State -eq 3 -and $task.LastTaskResult -eq 0) { return }
        if ($task.State -eq 3 -and $task.LastTaskResult -ne 267011) { break }
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "Shared directory setup failed ($($task.LastTaskResult)). Run the installer from Windows Terminal."
} finally { $folder.DeleteTask($name, 0) }
`], { timeout: 30_000 });
}

export async function ensureSharedDirectories(names) {
  const local = process.env.LOCALAPPDATA;
  const physical = realpathSync.native(local);
  const shared = path => realpathSync.native(path).toLowerCase() === join(physical, basename(path)).toLowerCase();
  const missing = [];
  for (const name of names) {
    if (!/^roblox-cloud-cli[a-z0-9-]*$/.test(name)) throw new Error('Invalid RBX directory name');
    const path = join(local, name);
    if (!existsSync(path)) missing.push(name);
    else if (!shared(path)) {
      throw new Error(`Redirected RBX directory: ${path} -> ${realpathSync.native(path)}. Back up and reconcile the two locations before installing or upgrading. No files were migrated.`);
    }
  }
  if (!missing.length) return;
  const probe = await mkdtemp(join(local, 'rbx-path-check-'));
  let redirected;
  try { redirected = !shared(probe); } finally { await rmdir(probe); }
  if (redirected) createSharedDirectories(missing);
  else for (const name of missing) await mkdir(join(local, name), { recursive: true });
  for (const name of missing) {
    const path = join(local, name);
    if (!existsSync(path) || !shared(path)) throw new Error(`Cannot verify shared RBX directory: ${path}. Run the installer from Windows Terminal.`);
  }
}

async function prepareInstall(root) {
  const local = process.env.LOCALAPPDATA;
  if (process.platform !== 'win32' || !local) return;
  const expected = join(local, 'roblox-cloud-cli-install');
  if (resolve(root).toLowerCase() === expected.toLowerCase()) {
    await ensureSharedDirectories(['roblox-cloud-cli-install', 'roblox-cloud-cli']);
  } else if (basename(root).toLowerCase() === 'roblox-cloud-cli-install' &&
             /[\\/]LocalCache[\\/]Local[\\/]/i.test(root)) {
    throw new Error('Cannot upgrade a private LocalCache installation. Back up and reconcile it with the standard LocalAppData installation first.');
  }
}

export async function installLatest(root, fetchRelease = fetch, signal) {
  await prepareInstall(root);
  await mkdir(root, { recursive: true });
  return withLock(root, 'install', async () => {
    const release = await latestRelease(fetchRelease, signal);
    const build = release.build;
    const previousBuild = await currentBuild(root);
    if (build <= previousBuild) {
      return { status: 'up_to_date', currentBuild: previousBuild, latestBuild: build };
    }
    const digest = archiveDigest(release);
    const url = `https://github.com/${repository}/releases/download/${release.tag}/${archiveName}`;
    const bytes = Buffer.from(await (await request(url, fetchRelease, signal)).arrayBuffer());
    if (createHash('sha256').update(bytes).digest('hex') !== digest) {
      throw new Error('The rbx update archive failed SHA-256 verification.');
    }

    const versions = join(root, 'versions');
    await mkdir(versions, { recursive: true });
    const stage = await mkdtemp(join(versions, '.stage-'));
    try {
      const archive = join(stage, archiveName);
      const unpacked = join(stage, 'package');
      await writeFile(archive, bytes);
      await mkdir(unpacked);
      run(join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', archive, '-C', unpacked]);
      const metadata = JSON.parse(await readFile(join(unpacked, 'rbx-release.json'), 'utf8'));
      if (metadata.build !== build || !/^[0-9a-f]{40}$/.test(metadata.commit)) {
        throw new Error('The rbx archive metadata does not match the release.');
      }

      const installed = join(versions, String(build));
      if (!existsSync(installed)) {
        run(node, [npm, 'ci', '--omit=dev', '--no-audit', '--no-fund'], { cwd: unpacked });
        run(node, [join(unpacked, 'dist', 'cli', 'main.js'), '--version']);
        await rename(unpacked, installed);
      }
      // The target may already exist if a previous run stopped before activating it.
      run(node, [join(installed, 'dist', 'cli', 'main.js'), '--version']);
      const launcher = join(root, 'rbx-launcher.cjs');
      if (!existsSync(launcher)) await copyFile(join(installed, 'rbx-launcher.cjs'), launcher);

      const pointer = join(stage, 'current');
      await writeFile(pointer, String(build));
      signal?.throwIfAborted();
      await rename(pointer, join(root, 'current'));
      return { status: 'updated', previousBuild, currentBuild: build, latestBuild: build };
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  });
}

export async function writeCommand(root) {
  const bin = join(root, 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'rbx.cmd'), '@echo off\r\nnode "%~dp0..\\rbx-launcher.cjs" %*\r\n');
  return bin;
}

const configureWindowsScript = String.raw`
$ErrorActionPreference = 'Stop'
if ($env:RBX_INSTALL_BIN) {
    $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
    try {
        $userPath = $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        if (($userPath -split ';') -notcontains $env:RBX_INSTALL_BIN) {
            $newPath = (@($env:RBX_INSTALL_BIN, $userPath) | Where-Object { $_ }) -join ';'
            $kind = if ($null -ne $key.GetValue('Path')) { $key.GetValueKind('Path') } else { 'ExpandString' }
            [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
            $key.SetValue('Path', $newPath, $kind)
        }
    } finally {
        $key.Dispose()
    }
}
`;

function configurePath(bin) {
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  run(powershell, ['-NoProfile', '-NonInteractive', '-Command', configureWindowsScript], {
    env: { ...process.env, RBX_INSTALL_BIN: bin },
  });
}

// Use an interactive, least-privilege task. No stored password or elevation.
const schedulerScript = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$service = New-Object -ComObject Schedule.Service
$service.Connect()
$folder = $service.GetFolder('\')
$id = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$name = $env:RBX_TASK_NAME
$arguments = '"' + $env:RBX_INSTALL_WORKER + '" scheduled'
function Get-LastRun($task) {
    if ($task -and $task.LastRunTime.Year -gt 1900) { return $task.LastRunTime.ToUniversalTime().ToString('o') }
}
function Read-UpdateTask {
    try { $task = $folder.GetTask($name) }
    catch { if ($_.Exception.HResult -eq -2147024894) { return $null }; throw }
    $def = $task.Definition
    $action = $def.Actions.Item(1)
    $valid = $task.Enabled -and $def.Settings.StartWhenAvailable -and
        !$def.Settings.DisallowStartIfOnBatteries -and !$def.Settings.StopIfGoingOnBatteries -and
        $def.Settings.MultipleInstances -eq 2 -and !$def.Settings.WakeToRun -and
        $def.Actions.Count -eq 1 -and $action.Path -eq $env:RBX_INSTALL_NODE -and
        $action.WorkingDirectory -eq $env:RBX_INSTALL_ROOT -and $action.Arguments -ceq $arguments -and $def.Triggers.Count -eq 2 -and
        $def.Principal.LogonType -eq 3 -and $def.Principal.RunLevel -eq 0
    $hourly = $false
    $login = $false
    foreach ($trigger in $def.Triggers) {
        if (!$trigger.Enabled -or $trigger.EndBoundary) { continue }
        if ($trigger.Type -eq 1 -and $trigger.Repetition.Interval -in 'PT1H','PT60M' -and !$trigger.Repetition.Duration) { $hourly = $true }
        if ($trigger.Type -eq 9) { $login = $true }
    }
    [pscustomobject]@{ healthy = ($valid -and $hourly -and $login); enabled = $task.Enabled
        lastRun = Get-LastRun $task; lastResult = $task.LastTaskResult; nextRun = $task.NextRunTime.ToUniversalTime().ToString('o') }
}
$state = Read-UpdateTask
if ($env:RBX_TASK_REPAIR -eq '1' -and !$state.healthy) {
    $def = $service.NewTask(0)
    $def.Principal.UserId = $id
    $def.Principal.LogonType = 3
    $def.Principal.RunLevel = 0
    $def.Settings.StartWhenAvailable = $true
    $def.Settings.WakeToRun = $false
    $def.Settings.DisallowStartIfOnBatteries = $false
    $def.Settings.StopIfGoingOnBatteries = $false
    $def.Settings.ExecutionTimeLimit = 'PT30M'
    $def.Settings.MultipleInstances = 2
    $login = $def.Triggers.Create(9)
    $login.UserId = $id
    $timer = $def.Triggers.Create(1)
    $timer.StartBoundary = (Get-Date).AddHours(1).ToString('yyyy-MM-ddTHH:mm:ss')
    $timer.Repetition.Interval = 'PT1H'
    $action = $def.Actions.Create(0)
    $action.Path = $env:RBX_INSTALL_NODE
    $action.Arguments = $arguments
    $action.WorkingDirectory = $env:RBX_INSTALL_ROOT
    $null = $folder.RegisterTaskDefinition($name, $def, 6, $id, $null, 3)
    $state = Read-UpdateTask
    if (!$state.healthy) { throw 'Task verification failed' }
}
if (!$state) { $state = @{ healthy = $false; enabled = $false } }
if ($state.healthy -and $env:RBX_TASK_REPAIR -eq '1') {
    $startup = if ($env:RBX_STARTUP_DIR) { $env:RBX_STARTUP_DIR } else { [Environment]::GetFolderPath('Startup') }
    $path = Join-Path $startup 'Roblox Cloud CLI Update.lnk'
    if (Test-Path -LiteralPath $path) {
        $link = (New-Object -ComObject WScript.Shell).CreateShortcut($path)
        if ($link.Arguments.StartsWith('"' + (Join-Path $env:RBX_INSTALL_ROOT 'update-rbx.mjs') + '" launch "', [StringComparison]::OrdinalIgnoreCase)) {
            Remove-Item -LiteralPath $path
        }
    }
}
$daemonName = $name.Replace('RBX CLI Update ', 'RBX CLI Daemon ')
function Read-DaemonTask {
    try { return $folder.GetTask($daemonName) }
    catch { if ($_.Exception.HResult -ne -2147024894) { throw } }
}
function Test-DaemonTask($task) {
    if (!$task -or !$task.Enabled) { return $false }
    $d = $task.Definition
    if ($d.Triggers.Count -ne 2 -or $d.Actions.Count -ne 1) { return $false }
    $a = $d.Actions.Item(1)
    $t = $d.Triggers.Item(1)
    $timer = $d.Triggers.Item(2)
    return $d.Actions.Count -eq 1 -and $a.Path -eq $hostExe -and $a.WorkingDirectory -eq $release -and $a.Arguments -ceq $hostArgs -and
        $d.Principal.LogonType -eq 3 -and $d.Principal.RunLevel -eq 0 -and
        $t.Enabled -and $t.Type -eq 9 -and !$t.EndBoundary -and
        $timer.Enabled -and $timer.Type -eq 1 -and !$timer.EndBoundary -and
        $timer.Repetition.Interval -in 'PT1M','PT60S' -and !$timer.Repetition.Duration -and
        $d.Settings.ExecutionTimeLimit -eq 'PT0S' -and $d.Settings.MultipleInstances -eq 2 -and
        !$d.Settings.DisallowStartIfOnBatteries -and !$d.Settings.StopIfGoingOnBatteries
}
function Get-DaemonHealth {
    $root = $env:RBX_INSTALL_ROOT
    $build = [IO.File]::ReadAllText((Join-Path $root 'current')).Trim()
    if ($build -notmatch '^[1-9][0-9]*$') { throw 'Invalid background build' }
    $release = Join-Path $root "versions\$build"
    $hostExe = Join-Path $release 'dist\studio\StudioGuard.exe'
    $hostArgs = 'daemon "' + $env:RBX_INSTALL_NODE + '"'
    $task = Read-DaemonTask
    $valid = Test-DaemonTask $task
    $repair = $env:RBX_TASK_REPAIR -eq '1'
    if ($repair -and !$valid) {
        if (!(Test-Path -LiteralPath $hostExe -PathType Leaf)) { throw 'Background host missing' }
        $d = $service.NewTask(0)
        $d.Principal.UserId = $id
        $d.Principal.LogonType = 3
        $d.Principal.RunLevel = 0
        $d.Settings.ExecutionTimeLimit = 'PT0S'
        $d.Settings.MultipleInstances = 2
        $d.Settings.StartWhenAvailable = $true
        $d.Settings.DisallowStartIfOnBatteries = $false
        $d.Settings.StopIfGoingOnBatteries = $false
        $t = $d.Triggers.Create(9)
        $t.UserId = $id
        $timer = $d.Triggers.Create(1)
        $timer.StartBoundary = (Get-Date).AddMinutes(1).ToString('yyyy-MM-ddTHH:mm:ss')
        $timer.Repetition.Interval = 'PT1M'
        $a = $d.Actions.Create(0)
        $a.Path = $hostExe
        $a.Arguments = $hostArgs
        $a.WorkingDirectory = $release
        $null = $folder.RegisterTaskDefinition($daemonName, $d, 6, $id, $null, 3)
        $task = Read-DaemonTask
        $valid = Test-DaemonTask $task
        if (!$valid) { throw 'Background task verification failed' }
    }
    $file = Join-Path $release 'daemon.json'
    $until = [DateTime]::UtcNow.AddSeconds(12)
    $direct = $null
    $hr = 'none'
    $attempts = 0
    $retryAt = [DateTime]::MinValue
    do {
        $running = $false
        $ready = $false
        $info = $null
        $phase = "host-state"
        try {
            $info = [IO.File]::ReadAllText($file) | ConvertFrom-Json
            $phase = "host-identity"
            $proc = Get-Process -Id $info.pid -ErrorAction Stop
            $running = $proc.Path -eq $hostExe -and $proc.StartTime.ToUniversalTime().ToString('o') -eq $info.startedAt
            if ($running -and $info.toolboxPid) {
                $child = Get-Process -Id $info.toolboxPid -ErrorAction Stop
                $ready = $child.Path -eq $env:RBX_INSTALL_NODE -and $child.StartTime -ge $proc.StartTime
            }
        } catch {}
        if (!$repair -or $ready) { break }
        # Run() may succeed while Windows later reports ERROR_FILE_NOT_FOUND.
        if ($direct -and $direct.HasExited -and !$running) {
            $phase = "host-exit-$($direct.ExitCode)"; break
        }
        if (!$running -and !$direct -and $attempts -gt 0 -and $task.State -eq 3 -and
            ($task.LastTaskResult -eq -2147024894 -or $hr -eq -2147024894) -and [DateTime]::UtcNow -ge $retryAt) {
            $phase = 'host-file'
            if (![IO.File]::Exists($hostExe)) { break }
            $phase = 'node-file'
            if (![IO.File]::Exists($env:RBX_INSTALL_NODE)) { break }
            $phase = 'direct-start'
            try {
                $direct = Start-Process -FilePath $hostExe -ArgumentList ('daemon-direct "' + $env:RBX_INSTALL_NODE + '"') -WorkingDirectory $release -WindowStyle Hidden -PassThru
            } catch { $hr = $_.Exception.GetBaseException().HResult; break }
        }
        # An old instance can still be exiting during a build handoff.
        if (!$direct -and !$running -and $task.State -eq 3 -and $attempts -lt 2 -and [DateTime]::UtcNow -ge $retryAt) {
            $attempts++
            try { $null = $task.Run($null) }
            catch {
                $hr = $_.Exception.GetBaseException().HResult
                $phase = 'task-run'
                if ($hr -ne -2147024894) { break }
            }
            $retryAt = [DateTime]::UtcNow.AddSeconds(3)
        }
        Start-Sleep -Milliseconds 200
        $task = Read-DaemonTask
    } while ([DateTime]::UtcNow -lt $until)
    if ($repair -and !$running) {
        if ($hr -eq 'none' -and $task.LastTaskResult -lt 0) { $hr = $task.LastTaskResult }
        $last = Get-LastRun $task
        [Console]::Error.WriteLine("Background host failed to start: phase=$phase direct=$([bool]$direct) attempts=$attempts state=$($task.State) result=$($task.LastTaskResult) lastRun=$last hresult=$hr cwd=<install>/versions/$build")
        exit 1
    }
    if ($repair -and $running -and !$env:RBX_STARTUP_DIR) {
        $old = Join-Path ([Environment]::GetFolderPath('Startup')) 'RBX CLI Studio Guard.lnk'
        if (Test-Path -LiteralPath $old) {
            $link = (New-Object -ComObject WScript.Shell).CreateShortcut($old)
            if ($link.TargetPath.StartsWith((Join-Path $root 'versions\'), [StringComparison]::OrdinalIgnoreCase) -and
                $link.TargetPath.EndsWith('\dist\studio\StudioGuard.exe', [StringComparison]::OrdinalIgnoreCase) -and
                $link.Arguments.StartsWith('watch "')) { Remove-Item -LiteralPath $old }
        }
    }
    return [pscustomobject]@{taskName=$daemonName; lastRun=Get-LastRun $task; lastResult=$task.LastTaskResult; registered=$valid; directLaunch=($running -and $info.directLaunch); running=$running; healthy=($valid -and $running -and $ready)
        build=[int]$build; pid=if($running){$info.pid}else{$null}; startedAt=if($running){$info.startedAt}else{$null};
        toolboxPid=if($ready){$info.toolboxPid}else{$null}; restarts=$info.restarts; lastError=$info.lastError
        error=if(!$valid){'Login task missing or outdated'}elseif(!$running){'Host stopped'}elseif(!$ready){'Toolbox not ready'}else{$null} }
}
$real = $env:RBX_INSTALL_ROOT -eq (Join-Path $env:LOCALAPPDATA 'roblox-cloud-cli-install')
if (($real -and !$env:RBX_STARTUP_DIR) -or $env:RBX_TEST_DAEMON -eq '1' -or (!$real -and (Read-DaemonTask))) {
    $health = Get-DaemonHealth
    $state | Add-Member NoteProperty daemon $health
}
$state | ConvertTo-Json -Compress
`;

export function taskName(root) {
  return 'RBX CLI Update ' + createHash('sha256').update(resolve(root).toLowerCase()).digest('hex').slice(0, 16);
}

// Never remove the whole install directory. It can contain user backups.
export async function uninstall(root) {
  const actual = join(process.env.LOCALAPPDATA, 'roblox-cloud-cli-install');
  const real = resolve(root).toLowerCase() === resolve(actual).toLowerCase();
  const done = await withLock(root, 'install', () => withLock(root, 'maintenance', async () => {
    const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    run(powershell, ['-NoProfile', '-NonInteractive', '-Command', String.raw`
$ErrorActionPreference = 'Stop'
$root = $env:RBX_INSTALL_ROOT
$s = New-Object -ComObject Schedule.Service
$s.Connect()
$folder = $s.GetFolder('\')
$name = $env:RBX_TASK_NAME
foreach ($n in $name, $name.Replace('Update','Daemon')) {
    try { $task = $folder.GetTask($n) }
    catch { if ($_.Exception.HResult -eq -2147024894) { continue }; throw }
    $action = $task.Definition.Actions.Item(1)
    if ($n -eq $name) {
        if ($action.Arguments -ne ('"' + (Join-Path $root 'scheduled-rbx.mjs') + '" scheduled')) { throw 'Unexpected update task' }
    } elseif (!$action.Path.StartsWith((Join-Path $root 'versions\'),[StringComparison]::OrdinalIgnoreCase) -or
        !$action.Path.EndsWith('\dist\studio\StudioGuard.exe',[StringComparison]::OrdinalIgnoreCase)) { throw 'Unexpected daemon task' }
    $task.Enabled = $false
    if ($task.State -eq 4 -or $task.GetInstances(0).Count) { $task.Stop(0) }
    $folder.DeleteTask($n,0)
}
# A directly started host is outside the scheduler job. Verify identity before stopping it.
$build = Get-Content -LiteralPath (Join-Path $root 'current') -ErrorAction SilentlyContinue
if ($build -match '^[1-9][0-9]*$') {
    $release = Join-Path $root "versions\$build"
    $file = Join-Path $release 'daemon.json'
    if ([IO.File]::Exists($file)) {
        try { $info = [IO.File]::ReadAllText($file) | ConvertFrom-Json } catch { $info = $null }
        $proc = if ($info.directLaunch -and $info.pid -gt 0) { Get-Process -Id $info.pid -ErrorAction SilentlyContinue }
        if ($proc -and $proc.Path -eq (Join-Path $release 'dist\studio\StudioGuard.exe') -and
            $proc.StartTime.ToUniversalTime().ToString('o') -eq $info.startedAt) {
            $proc.Kill()
            $null = $proc.WaitForExit(5000)
        }
    }
}
if ($env:RBX_REAL_INSTALL -eq '1') {
    $bin = Join-Path $root 'bin'
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$true)
    try {
        $path = $key.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        if (($path -split ';') -contains $bin) {
            $new = (($path -split ';') | Where-Object { $_ -ne $bin }) -join ';'
            $key.SetValue('Path',$new,$key.GetValueKind('Path'))
        }
    } finally { $key.Dispose() }
    $old = Join-Path ([Environment]::GetFolderPath('Startup')) 'RBX CLI Studio Guard.lnk'
    if (Test-Path -LiteralPath $old) {
        $link = (New-Object -ComObject WScript.Shell).CreateShortcut($old)
        if ($link.TargetPath.StartsWith((Join-Path $root 'versions\'),[StringComparison]::OrdinalIgnoreCase) -and
            $link.TargetPath.EndsWith('\dist\studio\StudioGuard.exe',[StringComparison]::OrdinalIgnoreCase) -and
            $link.Arguments.StartsWith('watch "')) { Remove-Item -LiteralPath $old }
    }
}
exit 0`], { env: { ...process.env, RBX_INSTALL_ROOT: root, RBX_TASK_NAME: taskName(root), RBX_REAL_INSTALL: real ? '1' : '0' } });
    for (const file of ['current', 'bin/rbx.cmd', 'rbx-launcher.cjs', 'scheduled-rbx.mjs', 'update-rbx.mjs']) {
      await rm(join(root, file), { force: true });
    }
    const versions = join(root, 'versions');
    if (existsSync(versions)) for (const item of await readdir(versions, { withFileTypes: true })) {
      if (!item.isDirectory() || !/^[1-9]\d*$/.test(item.name)) continue;
      const dir = join(versions, item.name);
      const meta = await readFile(join(dir, 'rbx-release.json'), 'utf8').then(JSON.parse).catch(() => null);
      if (meta?.build === Number(item.name) && /^[a-f0-9]{40}$/.test(meta.commit)) {
        await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      }
    }
    return true;
  }, 15));
  if (!done) throw new Error('Installation or maintenance in progress. Try again later.');
}

function taskState(root, repair, startupDir = '', testDaemon = false) {
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return JSON.parse(run(powershell, ['-NoProfile', '-NonInteractive', '-Command', schedulerScript], {
    timeout: 30_000,
    env: { ...process.env, RBX_TASK_NAME: taskName(root), RBX_TASK_REPAIR: repair ? '1' : '0',
      RBX_INSTALL_ROOT: root, RBX_INSTALL_NODE: node, RBX_INSTALL_WORKER: join(root, 'scheduled-rbx.mjs'),
      RBX_TEST_DAEMON: testDaemon && startupDir === root ? '1' : '0', RBX_STARTUP_DIR: startupDir },
  }));
}

async function replaceFile(source, destination) {
  const bytes = await readFile(source);
  if (existsSync(destination) && bytes.equals(await readFile(destination))) return;
  const temp = destination + '.' + process.pid + '.tmp';
  try {
    await writeFile(temp, bytes);
    await rename(temp, destination);
  } finally {
    await rm(temp, { force: true });
  }
}

async function history(root) {
  try {
    const events = JSON.parse(await readFile(join(root, 'update-history.json'), 'utf8'));
    return Array.isArray(events) ? events.filter(event => event?.at && event.status) : [];
  } catch { return []; }
}

async function record(root, event) {
  await withLock(root, 'history', async () => {
    const events = await history(root);
    const path = join(root, 'update-history.json');
    await writeFile(path + '.tmp', JSON.stringify([{ at: new Date().toISOString(), ...event }, ...events].slice(0, 100)));
    await rename(path + '.tmp', path);
  }, 5).catch(() => {}); // Diagnostics must never block activation or recovery.
}

function message(error) {
  return String(error.message).split(/\r?\n/)[0].slice(0, 300);
}

export async function repairUpdates(root, startupDir = '', retries = 0, testDaemon = false) {
  await prepareInstall(root);
  return withLock(root, 'maintenance', async () => {
    try {
      const release = join(root, 'versions', String(await currentBuild(root)));
      await replaceFile(join(release, 'rbx-launcher.cjs'), join(root, 'rbx-launcher.cjs'));
      await replaceFile(join(release, 'install-rbx.mjs'), join(root, 'scheduled-rbx.mjs'));
      const state = taskState(root, true, startupDir, testDaemon);
      if (state.healthy && state.daemon?.healthy) await writeFile(join(release, 'tasks-verified'), '');
      return state;
    } catch (error) {
      await record(root, { source: 'maintenance', status: 'failed', error: message(error) });
      throw error;
    }
  }, retries);
}

export async function updateStatus(root) {
  const events = await history(root);
  let task;
  try { task = taskState(root, false); }
  catch (error) { task = { healthy: false, error: message(error) }; }
  const checks = events.filter(e => e.source !== 'maintenance');
  const workerPresent = existsSync(join(root, 'scheduled-rbx.mjs'));
  return { currentBuild: await currentBuild(root), taskName: taskName(root), ...task,
    workerPresent, healthy: task.healthy && workerPresent && (task.daemon?.healthy ?? true),
    lastCheck: checks[0] ?? null,
    lastSuccess: checks.find(e => ['updated', 'up_to_date'].includes(e.status))?.at ?? null,
    lastFailure: events.find(e => e.status === 'failed') ?? null };
}

export async function runUpdate(root, source, fetchRelease = fetch, signal) {
  // Reject private copies before writing history or invoking legacy maintenance.
  await prepareInstall(root);
  let result;
  try {
    result = await installLatest(root, fetchRelease, signal);
    if (result) await record(root, { source, ...result });
    return result;
  } catch (error) {
    await record(root, { source, status: 'failed', error: message(error) });
    throw error;
  } finally {
    if (source === 'manual' || result?.status === 'updated') {
      // Apply the active build's task definition even when this process started on an older build.
      await maintainActiveBuild(root).catch(() => {}); // Report separately via --status.
    }
  }
}

async function maintainActiveBuild(root) {
  const path = join(root, 'versions', String(await currentBuild(root)), 'install-rbx.mjs');
  const updater = await import(pathToFileURL(path).href);
  const state = await updater.repairUpdates(root, '', 15);
  if (!state) throw new Error('Update task maintenance is busy.');
  return state;
}

async function main() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (process.platform !== 'win32' || major < 22 || (major === 22 && minor < 13) || !existsSync(npm)) {
    throw new Error('The Windows installer requires Node.js 22.13 or later with npm.');
  }

  const script = fileURLToPath(import.meta.url);
  const [mode] = process.argv.slice(2);
  if (mode === 'uninstall') {
    await uninstall(join(process.env.LOCALAPPDATA, 'roblox-cloud-cli-install'));
    console.log('rbx uninstalled. Credentials and backups retained.');
    return;
  }
  if (mode === 'scheduled') {
    await runUpdate(dirname(script), 'scheduled');
    return;
  }
  if (mode === 'repair') {
    const release = dirname(script);
    const root = dirname(dirname(release));
    if (basename(dirname(release)) !== 'versions' || !/^[1-9]\d*$/.test(basename(release))) {
      throw new Error('Expected an installed release.');
    }
    // A legacy updater may still be running its final launch check. Only migrate
    // once the pointer has committed this exact build.
    for (let attempt = 0; attempt < 60; attempt++) {
      const active = await currentBuild(root);
      if (active === Number(basename(release))) {
        await repairUpdates(root);
        return;
      }
      if (active > Number(basename(release))) return;
      await delay(250);
    }
    return;
  }
  if (mode) throw new Error('Usage: node install-rbx.mjs');

  const root = join(process.env.LOCALAPPDATA, 'roblox-cloud-cli-install');
  const result = await installLatest(root);
  if (!result) throw new Error('Another installation is running. Try again once it finishes.');
  await record(root, { source: 'installation', ...result });
  const bin = await writeCommand(root);
  configurePath(bin);
  await maintainActiveBuild(root);
  console.log('rbx installed with hourly updates. Open a new terminal and run rbx --version.');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
