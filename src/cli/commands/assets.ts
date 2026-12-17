import { toolbox } from '../../assets/client.js';
import { emit, clean } from '../output.js';
import { join } from 'node:path';
import { grantAssets, uploadAssets } from '../../assets/batch.js';
import { searchTypes, searchSorts, type AssetSearchOptions } from '../../assets/search.js';
import type { InsertOptions } from '../../assets/insert.js';
import { LocalStore, defaultHome } from '../../storage/store.js';
import { audioRequest } from '../../audio/client.js';
import { Option, type Command } from 'commander';
import { groupAssetTypes, listGroupAssets, type GroupAssetType } from '../../assets/list.js';
import { getAssetOperation, type AssetUploadOptions } from '../../assets/upload.js';
import { AppError, id } from '../../core/errors.js';
import { HttpClient } from '../../transport/http-client.js';
import type { CommandContext } from '../context.js';

interface UploadFlags {
  type: AssetUploadOptions['type'] | 'audio';
  name?: string;
  description?: string;
  group?: string;
  user?: string;
  dryRun?: boolean;
}

export function registerAssetUploads(
  asset: Command,
  context: CommandContext,
  store: () => LocalStore = () => new LocalStore(defaultHome()),
): void {
  asset
    .command('list')
    .description('List published assets of one type owned by a Roblox group')
    .requiredOption('--group <id>', 'Creator group ID', id)
    .addOption(new Option('--type <type>', 'Asset type').choices(Object.keys(groupAssetTypes)).makeOptionMandatory())
    .option('--archived', 'List archived assets')
    .action(async (flags: { group: string; type: GroupAssetType; archived?: boolean }) => {
      const { http } = await context.connection('cookie');
      const archived = flags.archived ?? false;
      const assets = await listGroupAssets(http, {
        groupId: flags.group,
        type: flags.type,
        archived,
        signal: context.signal,
      });
      context.output({ groupId: flags.group, type: flags.type, archived, count: assets.length, assets });
    });

  function output(data: unknown, partial: boolean) {
    if (!partial) return context.output(data);
    emit(data, Boolean(asset.optsWithGlobals().json), JSON.stringify(data, null, 2).split('\n').map(clean).join('\n'), [
      { code: 'PARTIAL', message: 'Inspect individual results before retrying.' },
    ]);
  }
  const preview = (args: string[], group?: string) => audioRequest(store().home, { op: 'preview', args, group });
  const publicHttp = () => new HttpClient({ signal: context.signal });
  asset
    .command('search [query]')
    .description('Search public Creator Store. Use --preview for audio or images.')
    .addOption(new Option('--type <type>').choices(Object.keys(searchTypes)).makeOptionMandatory())
    .option('--limit <n>', 'Results per page (1–100)', Number)
    .option('--page-token <token>', 'Continue with nextPageToken')
    .addOption(new Option('--sort <sort>').choices(searchSorts))
    .option('--min-duration <s>', 'Minimum audio duration', Number)
    .option('--max-duration <s>', 'Maximum audio duration', Number)
    .option('--roblox', 'Roblox user only')
    .option('--user <id>', 'Creator user ID', id)
    .option('--group-id <id>', 'Creator group ID', id)
    .option('--preview', 'Open results in Windows preview')
    .option('--group <name>', 'Local preview group')
    .action(async (query: string | undefined, o: AssetSearchOptions & { preview?: boolean; group?: string }) => {
      if ((o.preview && !['audio', 'image', 'decal'].includes(o.type)) || (o.group && !o.preview))
        throw new AppError('ARGUMENT_ERROR', '--group requires --preview, which supports audio, image and decal.');
      const result = await toolbox(store().home, { op: 'search', query: query ?? '', options: o }, context.signal);
      if (o.preview && result.assets.length)
        await audioRequest(store().home, {
          op: 'preview',
          args: result.assets.map((a) => a.assetId),
          group: o.group ?? (query?.trim() || o.type),
          items: result.assets,
        });
      context.output(result);
    });
  asset
    .command('get <ids...>')
    .description('Read public asset details and creator (does not verify grant authority)')
    .action(async (ids: string[]) => {
      const results = await toolbox(store().home, { op: 'get', ids }, context.signal);
      output(
        results,
        results.some((r) => !!r.error),
      );
    });
  asset
    .command('preview [ids...]')
    .description('Windows audio/image viewer. Supply IDs or open, status, close, clear (clears cache).')
    .option('--group <name>', 'Append IDs to a local group')
    .action(async (ids: string[], o: { group?: string }) => {
      const op = ids[0] ?? 'open';
      if (['open', 'status', 'close', 'clear'].includes(op)) {
        if (ids.length > 1 || o.group) throw new AppError('ARGUMENT_ERROR', 'Pass one action or a list of IDs.');
        context.output(await audioRequest(store().home, { op: op === 'clear' ? 'cache clear' : op, args: [] }));
      } else context.output(await preview(ids, o.group));
    });
  asset
    .command('insert <ids...>')
    .description('Insert into an open Studio Edit session. Inspect scripts before use. Does not save or publish.')
    .requiredOption('--place <id>', 'Target Place', id)
    .option('--parent <path>', 'Existing parent', 'ServerStorage')
    .option('--name <name>', 'Instance name for one asset')
    .action(async (ids: string[], o: InsertOptions) => {
      const results = await toolbox(store().home, { op: 'insert', ids, options: o }, context.signal);
      output(
        results,
        results.some((r) => r.state !== 'verified'),
      );
    });
  asset
    .command('grant <asset-ids...>')
    .description('Permanently grant experiences Use permission')
    .requiredOption('--universe <games...>', 'Target IDs or local game names')
    .option('--dry-run', 'Resolve targets locally without granting permissions')
    .action(async (assetIds: string[], o: { universe: string[]; dryRun?: boolean }) => {
      const targets = await Promise.all(
        o.universe.map(async (input) => (await context.universe(input, 'none')).universeId),
      );
      const http = o.dryRun ? publicHttp() : (await context.connection()).http;
      const results = await grantAssets(http, assetIds, targets, o.dryRun, context.signal);
      report(results);
    });
  function report(results: Awaited<ReturnType<typeof grantAssets>> | Awaited<ReturnType<typeof uploadAssets>>) {
    const first = results[0];
    if (results.length === 1 && first && 'request' in first && first.request) context.receipt(first);
    else output(results, context.signal.aborted || results.some((r) => !['planned', 'verified'].includes(r.state)));
  }

  asset
    .command('upload <paths...>')
    .description('Upload PNG/JPEG, MP3/OGG/WAV/FLAC or folders (one level)')
    .addOption(new Option('--type <type>', 'Asset type').choices(['image', 'decal', 'audio']))
    .option('--name <text>', 'Single file name (default: filename stem)')
    .option('--description <text>', 'Roblox asset description')
    .option('--group <id>', 'Creator group ID', id)
    .option('--user <id>', 'Creator user ID', id)
    .option('--dry-run', 'Validate and preview locally without uploading')
    .action(async (paths: string[], flags: UploadFlags) => {
      const creator = flags.group
        ? { type: 'Group' as const, id: flags.group }
        : flags.user
          ? { type: 'User' as const, id: flags.user }
          : undefined;
      if (!creator || (flags.group && flags.user))
        throw new AppError('ARGUMENT_ERROR', 'Choose exactly one of --user or --group.');
      const options = {
        creator,
        type: flags.type,
        name: flags.name,
        description: flags.description,
        signal: context.signal,
      };
      const conn = flags.dryRun ? undefined : await context.connection();
      report(
        await uploadAssets(conn?.http ?? publicHttp(), paths, {
          ...options,
          dryRun: flags.dryRun,
          backupDirectory: conn ? join(conn.local.home, 'asset-backups') : undefined,
        }),
      );
    });

  asset
    .command('operation <operation-id>')
    .description('Read the result of an asset upload without uploading again')
    .action(async (operationId: string) => {
      const { http } = await context.connection();
      context.receipt(await getAssetOperation(http, operationId));
    });
}
