import type { Command } from 'commander';
import { join } from 'node:path';
import { AppError, errorInfo } from '../../core/errors.js';
import { enableLocalization, localizationStatus } from '../../localization/enable.js';
import type { CommandContext } from '../context.js';
import { clean, emit } from '../output.js';

type Result = Awaited<ReturnType<typeof localizationStatus> | ReturnType<typeof enableLocalization>>;

function render(result: Result) {
  const lines = ['Universe ' + result.universeId + '  ' + result.state];
  if ('notes' in result) lines.push(...result.notes);
  if ('source' in result) {
    lines.push('Source: ' + result.source,
      'Languages: ' + result.supportedCount + '/' + result.languageCount + '  Missing: ' + (result.missing.join(', ') || '-'),
      'Automatic: ' + result.automaticCount + '/' + result.targetCount + '  Off or unknown: ' + (result.pending.join(', ') || '-'));
    for (const [key, target] of Object.entries(result.desired)) {
      lines.push(key + ': ' + (result.settings?.[key as keyof typeof result.desired] ?? 'unknown') + ' (target ' + target + ')');
    }
    if (result.settings) lines.push('Legacy isAutolocalizationEnabled (informational): ' + (result.settings.isAutolocalizationEnabled ?? 'unknown'));
    else lines.push('Table settings require get-or-create. Run rbx localization enable ' + result.universeId + ' to apply and verify.');
  }
  if ('backups' in result && result.backups) lines.push('Changes: ' + (result.changes.join(', ') || '-'), 'Backups: ' + result.backups.join(', '));
  return lines.map(clean).join('\n');
}

export function registerLocalization(parent: Command, context: CommandContext, json: () => boolean) {
  for (const mode of ['status', 'enable']) {
    const command = parent.command(mode + ' <games...>').description(mode === 'status'
      ? 'Check languages and automatic translation without creating a table'
      : 'Set source to English, enable supported languages and translation, disable capture and deletion');
    if (mode === 'enable') command.option('--dry-run', 'Preview without changing permissions or creating a table');
    command.action(async (inputs: string[], options) => {
      const results = [], lines: string[] = [], warnings = [];
      const seen = new Set<string>();
      for (const input of inputs) {
        try {
          const { local, universeId, http } = await context.universe(input);
          if (seen.has(universeId)) continue;
          seen.add(universeId);
          const result = mode === 'status' ? await localizationStatus(http, universeId)
            : await enableLocalization(http, universeId, options.dryRun ? { dryRun: true } : { backupDirectory: join(local.home, 'localization-backups') });
          results.push(result);
          lines.push(render(result));
          if ('failures' in result && result.failures) {
            for (const { step, error } of result.failures) warnings.push({ ...error, message: step + ': ' + error.message, resource: universeId });
            if (!result.failures.length && result.state !== 'verified') warnings.push({ code: 'UNVERIFIED', resource: universeId, message: 'Readback differs from expected configuration.' });
          }
        } catch (error) {
          if (error instanceof AppError && error.code === 'CANCELLED') throw error;
          const info = errorInfo(error);
          results.push({ input, state: 'error', error: info });
          warnings.push({ ...info, resource: input });
        }
      }
      emit(results, json(), lines.join('\n\n'), warnings);
    });
  }
}
