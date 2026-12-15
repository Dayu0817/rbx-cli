import { backup, nonempty, object } from '../cloud/common.js';
import { setTimeout as wait } from 'node:timers/promises';
import { AppError, errorInfo, id } from '../core/errors.js';
import type { HttpClient } from '../transport/http-client.js';
import { SUPPORTED_LANGUAGE_CODES as languages } from './languages.js';

const publicBase = 'https://gameinternationalization.roblox.com/v1';
const intl = 'https://apis.roblox.com/legacy-game-internationalization/v1';
const tables = 'https://apis.roblox.com/legacy-localization-tables/v1/autolocalization/games/';
const targets = languages.filter(code => code !== 'en');
const desired = {
  // Dashboard's Use Translated Content toggle. The legacy flag is reported separately.
  shouldUseLocalizationTable: true,
  isAutomaticEntriesSettingEnabled: false, isAutomaticEntriesDeletionEnabled: false,
};
const keys = Object.keys(desired) as (keyof typeof desired)[];

function flag(value: unknown) {
  if (typeof value !== 'boolean') throw new AppError('INVALID_RESPONSE', 'Invalid localization flag.');
  return value;
}
function rows(response: unknown) {
  const { data } = object(response, true);
  if (!Array.isArray(data)) throw new AppError('INVALID_RESPONSE', 'Missing language list.');
  return data.map(row => object(row, true)).filter(row => row.languageCodeType === 'Language');
}
function parseSettings(response: unknown) {
  const d = object(response, true);
  return {
    tableId: nonempty(d.autoLocalizationTableId, true),
    isAutolocalizationEnabled: d.isAutolocalizationEnabled == null ? null : flag(d.isAutolocalizationEnabled),
    shouldUseLocalizationTable: flag(d.shouldUseLocalizationTable),
    isAutomaticEntriesSettingEnabled: flag(d.isAutomaticEntriesSettingEnabled),
    isAutomaticEntriesDeletionEnabled: flag(d.isAutomaticEntriesDeletionEnabled),
    shouldUseImageLocalizationTable: flag(d.shouldUseImageLocalizationTable),
    isAutoLocalizationForImageEnabled: flag(d.isAutoLocalizationForImageEnabled),
  };
}

export async function localizationStatus(http: HttpClient, input: string) {
  const universeId = id(input);
  const path = '/supported-languages/games/' + universeId;
  const source = nonempty(object(await http.request(publicBase + '/source-language/games/' + universeId), true).languageCode, true);
  const supported = rows(await http.request(publicBase + path)).map(row => nonempty(row.languageCode, true));
  const automatic = Object.fromEntries(rows(await http.request(intl + path + '/automatic-translation-status', { auth: true }))
    .map(row => [nonempty(row.languageCode, true), flag(row.isAutomaticTranslationEnabled)] as const));
  const missing = languages.filter(code => !supported.includes(code));
  const pending = targets.filter(code => automatic[code] !== true);
  const needsChanges = source !== 'en' || missing.length > 0 || pending.length > 0;
  return {
    universeId, source, supported, automatic, missing, pending, needsChanges,
    supportedCount: languages.length - missing.length, languageCount: languages.length,
    automaticCount: targets.length - pending.length, targetCount: targets.length,
    settings: null, desired, state: needsChanges ? 'needs_changes' : 'unknown',
  };
}

export async function enableLocalization(http: HttpClient, input: string, options: { dryRun: true } | { dryRun?: false; backupDirectory: string }) {
  const before = await localizationStatus(http, input);
  const { universeId } = before;
  const notes = before.source === 'en' ? [] : ['Source ' + before.source + ' -> en. Review existing translations.'];
  if (options.dryRun) return { ...before, notes, dryRun: true };
  if (!options.backupDirectory) throw new AppError('ARGUMENT_ERROR', 'Backup directory required.');
  const tableUrl = tables + universeId + '/autolocalizationtable';
  const settingsUrl = tables + universeId + '/settings';
  const path = intl + '/supported-languages/games/' + universeId;
  const failures: { step: string; error: ReturnType<typeof errorInfo> }[] = [];
  const changes: string[] = [];
  const backups = [await backup(options.backupDirectory, universeId, { method: 'POST', url: tableUrl }, before)];
  // Roblox's get-or-create endpoint can create a table. Never call it for a preview.
  const settings = async () => parseSettings(await http.request(tableUrl, { method: 'POST', auth: true }));
  const original = await settings();
  backups.push(await backup(options.backupDirectory, universeId, { method: 'PATCH', url: settingsUrl, body: desired }, { ...before, settings: original }));
  const patch = async (step: string, url: string, body?: unknown) => {
    try {
      await http.request(url, { auth: true, method: 'PATCH', body });
      changes.push(step);
    } catch (error) {
      if (error instanceof AppError && error.code === 'CANCELLED') throw error;
      failures.push({ step, error: errorInfo(error) });
    }
  };
  // Public language lists may lag behind the write. Only poll GETs.
  const readUntil = async (ready: (value: Awaited<ReturnType<typeof localizationStatus>>) => boolean) => {
    let value = await localizationStatus(http, universeId);
    for (const delay of [500, 1500, 3000]) {
      if (ready(value)) break;
      await wait(delay);
      value = await localizationStatus(http, universeId);
    }
    return value;
  };
  try {
    if (before.source !== 'en') await patch('source', intl + '/source-language/games/' + universeId + '?languageCode=en');
    const current = before.source === 'en' ? before : await readUntil(v => v.source === 'en');
    if (current.source !== 'en') throw new AppError('INVALID_RESPONSE', 'English source not confirmed.');
    if (current.missing.length) await patch('languages', path, current.missing.map(languageCode => ({ languageCodeType: 'Language', languageCode, delete: false })));
    const active = current.missing.length ? await readUntil(v => !v.missing.length) : current;
    for (const code of active.pending) {
      if (!active.missing.includes(code)) await patch('automatic ' + code, path + '/languages/' + code + '/automatic-translation-status', true);
    }
    if (keys.some(key => original[key] !== desired[key])) {
      // The PATCH field uses plural Deletions, the response uses singular Deletion.
      const { isAutomaticEntriesDeletionEnabled, ...other } = desired;
      await patch('settings', settingsUrl, { ...other, isAutomaticEntriesDeletionsEnabled: isAutomaticEntriesDeletionEnabled });
    }
    const after = await readUntil(v => !v.needsChanges);
    const verified = changes.length || failures.length ? await settings() : original;
    const ok = !after.needsChanges && keys.every(key => verified[key] === desired[key])
      && verified.tableId === original.tableId
      && verified.shouldUseImageLocalizationTable === original.shouldUseImageLocalizationTable
      && verified.isAutoLocalizationForImageEnabled === original.isAutoLocalizationForImageEnabled
      && before.supported.every(code => after.supported.includes(code));
    if (ok) {
      for (const { step, error } of failures) notes.push(step + ' returned ' + (error.httpStatus ?? error.code) + ', verified by readback.');
    }
    return { ...after, settings: verified, needsChanges: !ok, changes, notes, backups,
      failures: ok ? [] : failures, state: ok ? 'verified' : 'unverified' };
  } catch (error) {
    if (error instanceof AppError && error.code === 'CANCELLED') throw error;
    failures.push({ step: 'readback', error: errorInfo(error) });
    return { universeId, changes, notes, backups, failures, state: 'unverified' };
  }
}
