import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';
import { AppError } from '../../core/errors.js';
import { clean, emit } from '../output.js';
import { needsMaintenance } from '../daemon-health.js';

interface UpdateResult {
  status: 'up_to_date' | 'update_available' | 'updated';
  currentBuild: number;
  latestBuild: number;
  previousBuild?: number;
}

interface UpdateHealth {
  currentBuild: number;
  taskName: string;
  healthy: boolean;
  workerPresent: boolean;
  daemon?: {
    healthy: boolean;
    build: number;
    lastRun?: string | null;
    lastResult?: number | null;
    pid: number | null;
    toolboxPid: number | null;
    directLaunch?: boolean;
    error: string | null;
    lastError: string | null;
  };
  lastRun?: string | null;
  nextRun?: string;
  lastResult?: number;
  lastCheck: { at: string; status: string } | null;
  lastSuccess: string | null;
  lastFailure: { at: string; error: string } | null;
  error?: string;
}

interface WindowsUpdater {
  updateStatus(root: string): Promise<UpdateHealth>;
  checkLatest(root: string, fetchRelease: typeof fetch, signal: AbortSignal): Promise<UpdateResult>;
  runUpdate(root: string, source: string, fetchRelease: typeof fetch, signal: AbortSignal): Promise<UpdateResult | undefined>;
}

function renderUpdate(result: UpdateResult): string {
  if (result.status === 'update_available') {
    return `Build ${result.currentBuild} installed. Build ${result.latestBuild} is available. Run rbx update to install it.`;
  }
  if (result.status === 'updated') {
    return `Updated from build ${result.previousBuild} to build ${result.currentBuild}. The next rbx command will use it.`;
  }
  return `rbx is up to date (build ${result.currentBuild}).`;
}

export function registerUpdate(program: Command, json: () => boolean, signal: AbortSignal): void {
  const packageDirectory = new URL('../../../', import.meta.url);
  const release = fileURLToPath(packageDirectory);
  const versions = dirname(release);
  const root = dirname(versions);
  const moduleUrl = new URL('install-rbx.mjs', packageDirectory);
  const managed = basename(versions) === 'versions' && /^[1-9]\d*$/.test(basename(release));
  const args = process.argv.slice(2);
  const updateCommand = args.filter((arg, i) => args[i - 1] !== '--home' && !arg.startsWith('-'))[0] === 'update';
  const guardDiagnostic = args.includes('studio') && args.includes('list') && args.includes('--health');
  if (process.platform === 'win32' && managed && !updateCommand && !guardDiagnostic) {
    try {
      const active = readFileSync(join(root, 'current'), 'utf8').trim();
      // Legacy installers run the final --version probe just before switching current.
      const migrating = args.length === 1 && args[0] === '--version' &&
        Number(active) < Number(basename(release)) && existsSync(join(root, 'update-rbx.mjs')) &&
        !existsSync(join(root, 'scheduled-rbx.mjs'));
      if ((active === basename(release) && needsMaintenance(release)) || migrating) {
        const child = spawn(process.execPath, [fileURLToPath(moduleUrl), 'repair'], {
          detached: true, windowsHide: true, stdio: 'ignore',
        });
        child.on('error', () => {}).unref();
      }
    } catch { /* Maintenance must not prevent use of the CLI. */ }
  }
  program.command('update')
    .description('Check for and install the latest Windows CLI build')
    .option('--check', 'Check for a new build without downloading or installing it')
    .option('--status', 'Show local automatic update health and recent results')
    .action(async ({ check, status }: { check?: boolean; status?: boolean }) => {
      if (check && status) throw new AppError('ARGUMENT_ERROR', 'Choose --check or --status.');
      if (process.platform !== 'win32') {
        throw new AppError('UNSUPPORTED_PLATFORM', 'rbx update requires the managed Windows installation.');
      }
      if (!managed) {
        throw new AppError('ARGUMENT_ERROR', 'rbx update requires installation with install-rbx.mjs.');
      }
      try {
        await access(moduleUrl);
      } catch {
        throw new AppError('ARGUMENT_ERROR', 'rbx update requires installation with install-rbx.mjs.');
      }

      let result: UpdateResult | undefined;
      try {
        const updater: WindowsUpdater = await import(moduleUrl.href);
        if (status) {
          const health = await updater.updateStatus(root);
          const daemon = health.daemon;
          emit(health, json(), [
            `Build ${health.currentBuild} | ${health.taskName}: ${health.healthy ? 'ready' : 'needs repair'}`,
            daemon && `Daemon: ${daemon.healthy ? 'ready' : 'needs attention'} | build ${daemon.build} | PID ${daemon.pid ?? '-'} | toolbox PID ${daemon.toolboxPid ?? '-'}`,
            daemon && `Daemon task last run: ${daemon.lastRun ?? 'unknown'} | result: ${daemon.lastResult ?? 'unknown'}`,
            daemon?.directLaunch && 'Daemon started directly after a scheduled launch failure.',
            daemon?.error && clean(daemon.error),
            daemon?.lastError && `Last daemon error: ${clean(daemon.lastError)}`,
            `Update task last run: ${health.lastRun ?? 'unknown'}`,
            `Next scheduled check: ${health.nextRun ?? 'unknown'}`,
            health.lastResult !== undefined && `Windows task result: ${health.lastResult}`,
            `Last check: ${health.lastCheck ? health.lastCheck.at + ' ' + health.lastCheck.status : 'unknown'}`,
            `Last success: ${health.lastSuccess ?? 'unknown'}`,
            `Last failure: ${health.lastFailure ? health.lastFailure.at + ' ' + clean(health.lastFailure.error) : 'none recorded'}`,
            health.error && clean(health.error),
          ].filter(Boolean).join('\n'));
          return;
        }
        result = check
          ? await updater.checkLatest(root, fetch, signal)
          : await updater.runUpdate(root, 'manual', fetch, signal);
      } catch (error) {
        if (signal.aborted) throw new AppError('CANCELLED', 'Update cancelled.');
        const detail = error instanceof Error ? clean(error.message) : 'Unknown error.';
        throw new AppError('UPDATE_FAILED', `Could not ${status ? 'read update status' : check ? 'check for updates' : 'update rbx'}. ${detail}`);
      }
      if (!result) throw new AppError('STORAGE_LOCKED', 'An rbx update is already running. Try again when it finishes.');
      emit(result, json(), renderUpdate(result));
    });
}
