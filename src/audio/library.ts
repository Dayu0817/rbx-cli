import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseAssetId, readAssetAudio } from '../assets/download.js';
import { AppError } from '../core/errors.js';
import { HttpClient } from '../transport/http-client.js';

export type Request = { op: string; args: string[]; group?: string; failed?: boolean };
export type Track = {
  id: string;
  name: string;
  alias: string;
  favorite: boolean;
  groups: string[];
  state: 'queued' | 'loading' | 'ready' | 'failed' | 'uncached';
  error?: string;
  bytes?: number;
  duration?: number;
  format?: string;
};
type Library = {
  tracks: Track[];
  groups: string[];
  group: string;
  favorites: boolean;
  selected?: string;
  volume: number;
  loop: boolean;
};
export function invalid(reason: string): never {
  throw new AppError('ARGUMENT_ERROR', reason);
}
function label(value = '') {
  if (!value.trim() || value.length > 128 || /[\x00-\x1f]/.test(value)) invalid('Expected a name of 1–128 characters.');
  return value.trim();
}
export function ids(values: string[]) {
  return [
    ...new Set(
      values
        .flatMap((v) => v.split(/[\s,，;；]+/))
        .filter(Boolean)
        .map(parseAssetId),
    ),
  ];
}
export function load(root: string): Library {
  const file = join(root, 'library.json');
  if (!existsSync(file)) return { tracks: [], groups: [], group: '', favorites: false, volume: 75, loop: false };
  const data: Library = JSON.parse(readFileSync(file, 'utf8'));
  for (const t of data.tracks) {
    if (parseAssetId(t.id) !== t.id) invalid('Invalid stored audio ID.');
    if (t.state === 'loading') t.state = 'queued';
    if (t.state === 'ready' && !existsSync(join(root, 'cache', t.id))) t.state = 'uncached';
  }
  return data;
}
export function query(lib: Library, { op, args, group }: Request) {
  if (group && !lib.groups.includes(group)) invalid('Unknown group.');
  if (op === 'get') parseAssetId(args[0]!);
  const tracks = lib.tracks.filter((t) => !group || t.groups.includes(group));
  switch (op) {
    case 'get':
      return tracks.find((t) => t.id === parseAssetId(args[0]!)) ?? invalid('Unknown audio ID.');
    case 'list':
      return tracks;
    case 'favorite list':
      return tracks.filter((t) => t.favorite);
    case 'group list':
      return lib.groups.map((name) => ({ name, count: tracks.filter((t) => t.groups.includes(name)).length }));
    case 'cache status': {
      const cached = tracks.filter((t) => t.state === 'ready');
      return { count: cached.length, bytes: cached.reduce((sum, t) => sum + (t.bytes ?? 0), 0) };
    }
    default:
      return lib;
  }
}
export const queries = ['list', 'get', 'group list', 'favorite list', 'cache status', 'status'];

export class AudioLibrary {
  data: Library;
  private active = 0;
  private cache: string;
  constructor(
    private root: string,
    private client: () => Promise<HttpClient>,
    private notify: () => void,
  ) {
    this.cache = join(root, 'cache');
    mkdirSync(this.cache, { recursive: true });
    this.data = load(root);
  }

  save() {
    const file = join(this.root, 'library.json');
    writeFileSync(file + '.tmp', JSON.stringify(this.data));
    renameSync(file + '.tmp', file);
    this.pump();
    this.notify();
  }

  private pump() {
    while (this.active < 4) {
      const t = this.data.tracks.find((t) => t.state === 'queued');
      if (!t) break;
      t.state = 'loading';
      this.active++;
      void this.download(t).finally(() => {
        this.active--;
        this.save();
      });
    }
  }

  private metadata = new HttpClient({ retries: 1, timeoutMs: 7000 });
  private naming = new Set<string>();
  refreshNames() {
    for (const track of this.data.tracks) {
      if (track.name || track.state !== 'ready' || this.naming.has(track.id)) continue;
      this.naming.add(track.id);
      void this.metadata
        .request<{ Name?: string }>('https://economy.roblox.com/v2/assets/' + track.id + '/details')
        .then((details) => {
          if (typeof details?.Name === 'string' && this.data.tracks.includes(track)) {
            track.name = details.Name;
            this.save();
          }
        })
        .catch(() => {})
        .finally(() => this.naming.delete(track.id));
    }
  }

  private async download(t: Track) {
    const current = () => this.data.tracks.includes(t) && t.state === 'loading';
    try {
      const http = await this.client();
      const { data, info } = await readAssetAudio(http, t.id);
      if (!current()) return;
      const path = join(this.cache, t.id);
      writeFileSync(path + '.tmp', data);
      renameSync(path + '.tmp', path);
      Object.assign(t, { state: 'ready', format: info.format, bytes: data.length });
      this.refreshNames();
    } catch (err) {
      if (!current()) return;
      t.state = 'failed';
      t.error = err instanceof AppError ? err.code : 'DOWNLOAD_FAILED';
    }
  }

  change({ op, args, group, failed }: Request) {
    const d = this.data;
    const [a, b] = args;
    const checkGroup = (name: string) => (d.groups.includes(name) ? name : invalid('Unknown group.'));
    const addGroup = (name: string) => {
      if (d.groups.includes(name)) invalid('Duplicate group.');
      d.groups.push(name);
    };
    const view = (name: string) => {
      d.group = name;
      d.favorites = false;
    };
    const lookup = (id: string) => d.tracks.find((t) => t.id === id) ?? invalid('Unknown audio ID: ' + id);
    const values = ids(
      ['group add', 'group remove'].includes(op)
        ? args.slice(1)
        : ['preview', 'remove', 'retry', 'cache clear', 'favorite add', 'favorite remove'].includes(op)
          ? args
          : [],
    );
    if (op !== 'preview' && group) checkGroup(group);
    if (group && op === 'retry' && values.some((id) => !lookup(id).groups.includes(group)))
      invalid('Track is outside the selected group.');
    if (op === 'retry' && args.length && !values.length) invalid('Invalid IDs.');
    const targets =
      op === 'preview'
        ? []
        : values.length
          ? values.map(lookup)
          : d.tracks.filter((t) => !group || t.groups.includes(group));
    switch (op) {
      case 'preview': {
        if (!values.length) invalid('Enter at least one audio ID.');
        const name = group === undefined ? '' : label(group);
        if (name && !d.groups.includes(name)) addGroup(name);
        view(name);
        for (const id of values) {
          let t = d.tracks.find((t) => t.id === id);
          if (!t) {
            t = { id, name: '', alias: '', favorite: false, groups: [], state: 'queued' };
            d.tracks.push(t);
          }
          if (name && !t.groups.includes(name)) t.groups.push(name);
          if (['failed', 'uncached'].includes(t.state)) {
            t.state = 'queued';
            delete t.error;
          }
        }
        break;
      }
      case 'group create': {
        const name = label(a);
        addGroup(name);
        view(name);
        break;
      }
      case 'group show':
        view(checkGroup(a!));
        break;
      case 'show':
        view('');
        d.favorites = a === 'favorites';
        break;
      case 'group rename':
      case 'group delete': {
        const old = checkGroup(a!),
          name = op === 'group rename' ? label(b) : '';
        if (name && d.groups.includes(name)) invalid('Duplicate group.');
        const replace = (names: string[]) => names.map((n) => (n === old ? name : n)).filter(Boolean);
        d.groups = replace(d.groups);
        for (const t of d.tracks) t.groups = replace(t.groups);
        if (d.group === old) view(name);
        break;
      }
      case 'group add':
      case 'group remove':
        checkGroup(a!);
        if (!values.length) invalid('Missing IDs.');
        for (const t of targets) {
          if (op === 'group add') t.groups = [...new Set([...t.groups, a!])];
          else t.groups = t.groups.filter((n) => n !== a);
        }
        break;
      case 'favorite add':
      case 'favorite remove':
        if (!values.length) invalid('Missing IDs.');
        for (const t of targets) t.favorite = op === 'favorite add';
        break;
      case 'rename':
        lookup(parseAssetId(a!)).alias = b ? label(b) : '';
        break;
      case 'select': {
        const t = lookup(parseAssetId(a!));
        if ((d.group && !t.groups.includes(d.group)) || (d.favorites && !t.favorite)) view('');
        d.selected = t.id;
        break;
      }
      case 'volume':
        if (!a || !Number.isFinite(+a) || +a < 0 || +a > 100) invalid('Volume must be 0–100.');
        d.volume = +a;
        break;
      case 'loop':
        if (a !== 'on' && a !== 'off') invalid('Use on or off.');
        d.loop = a === 'on';
        break;
      case 'retry':
        if (!values.length && !failed && !group) invalid('Specify IDs, --failed or --group.');
        for (const t of targets)
          if (t.state === 'failed' || (!failed && t.state === 'uncached')) {
            t.state = 'queued';
            delete t.error;
          }
        break;
      case 'remove':
      case 'cache clear':
        if (!values.length && (op === 'remove' || args.length)) invalid('Missing IDs.');
        for (const t of targets) {
          rmSync(join(this.cache, t.id), { force: true });
          const index = d.tracks.indexOf(t);
          if (op === 'remove') {
            d.tracks.splice(index, 1);
            if (d.selected === t.id) delete d.selected;
          } else d.tracks[index] = { ...t, state: 'uncached', bytes: 0, error: undefined };
        }
        break;
      default:
        invalid('Unknown audio action.');
    }
    this.save();
  }
}
