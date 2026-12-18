import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** Fast path only. The installer checks the real executable, start time and task definitions. */
export function needsMaintenance(release: string): boolean {
  try {
    const elapsed = Date.now() - statSync(join(release, 'tasks-verified')).mtimeMs;
    if (elapsed < 0 || elapsed >= 60_000) return true;
    const state = JSON.parse(readFileSync(join(release, 'daemon.json'), 'utf8'));
    for (const pid of [state.pid, state.toolboxPid]) {
      if (!Number.isSafeInteger(pid) || pid <= 0) return true;
      process.kill(pid, 0);
    }
    return false;
  } catch { return true; }
}
