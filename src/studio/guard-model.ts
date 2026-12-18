import { win32 } from 'node:path';

export interface GuardProcess {
  pid: number;
  started: string;
  title: string;
  internal: boolean;
  log?: string;
  teamTest?: boolean;
}
export interface GuardWindow extends GuardProcess {
  size: number;
  generation?: string;
  firstEditAt?: number;
  placeId?: string;
  file?: string;
  guid?: string;
  account?: string;
  accountConflict?: boolean;
  phase: 'unknown' | 'loading' | 'play' | 'edit' | 'ambiguous';
}
export interface GuardStudio {
  id?: string;
  placeId?: string | number;
  name?: string;
  file?: string;
  mode?: string;
  state?: string;
}
export interface GuardCheck {
  place?: string;
  name?: string;
  edit?: boolean;
  user?: string;
}
export type GuardState = GuardWindow['phase'] | 'waiting' | 'missing' | 'unverified' | 'healthy' | 'official'
  | 'blocked' | 'pending' | 'reopened' | 'failed' | 'suppressed' | 'changed';

const prefix = /^\d{4}-\d\d-\d\dT[\d:.]+Z,[\d.]+,[\da-fA-F]+,\d+(?:,\w+)? \[([^\]]+)\] (.*)$/;
const positive = /^[1-9]\d*$/;
export function parseGuardLog(proc: GuardProcess, bytes: Buffer): GuardWindow {
  const w: GuardWindow = { ...proc, size: bytes.length, phase: 'unknown' };
  const active = new Set<string>(), accounts = new Set<string>(), guids = new Set<string>();
  let original = '', current = '', loading = false, solo = false, team = false, unsafe = false;
  let opens = 0, tested = false;
  for (const line of bytes.toString('utf8').split(/\r?\n/)) {
    const parts = prefix.exec(line);
    if (!parts) continue;
    const kind = parts[1], msg = parts[2]!;
    if (kind === 'FLog::UserLoginTracker') {
      const guid = /^Logged in User GUID is ([a-f0-9-]{36})$/i.exec(msg)?.[1];
      if (guid) guids.add(guid.toLowerCase());
    } else if (kind === 'FLog::StudioEmbeddedBrowserWebView2' || kind === 'DFLog::HttpTraceError') {
      const user = kind === 'DFLog::HttpTraceError'
        ? /https:\/\/apis\.roblox\.com\/studio-safety-policy-service\/scriptwatch\/v1\/watch-status\?devUserId=([1-9]\d*)\b/.exec(msg)?.[1]
        : /^WebView2 created with user profile ID: ([1-9]\d*)$/.exec(msg)?.[1];
      if (user) accounts.add(user);
    } else if (kind === 'FLog::StudioKeyEvents') {
      if (msg.startsWith('open place ')) {
        opens++;
        if (original || loading) unsafe = true;
        w.generation = line.split(',')[0];
        w.placeId = w.file = undefined;
        loading = true;
        const target = /^open place \(identifier = (.+)\) \[start\]$/.exec(msg)?.[1] ?? '';
        if (positive.test(target)) w.placeId = target;
        else if (/^[a-z]:[\\/][^:*?"<>|\x00-\x1f]+\.rbxlx?$/i.test(target)) w.file = win32.normalize(target);
      }
      if (msg === 'start local server/player test') tested = team = true;
      if (msg === 'cleanup test players and servers') team = false;
      if (msg === 'end play test') solo = false;
      if (/^(exit LifecycleManager UserSession|logout)/i.test(msg)) unsafe = true;
    } else if (kind === 'FLog::PlaceSessionTaskRegister') {
      if (msg.startsWith('Start to process OpenPlaceSuccess tasks')) {
        if (opens === 1 && loading) w.firstEditAt = Date.parse(line.split(',')[0]!);
        loading = false;
      }
      if (msg.endsWith('reset in StopPlaySolo')) solo = false;
    } else if (kind === 'FLog::PlaySoloManager' && msg.includes('StartingPlayTest')) tested = solo = true;
    else if (kind === 'FLog::DMListenerBridge') {
      const dm = /gst=StudioGameStateType_(\w+), dmId=(\d+)/.exec(msg);
      if (dm && msg.startsWith('registerDataModel ')) {
        if (dm[1] === 'Edit' && msg.endsWith('isOriginalDM=true')) {
          if (original) unsafe = true;
          original = dm[2]!;
        } else active.add(dm[2]!);
      } else if (dm && msg.startsWith('deregisterDataModelForDMId ')) {
        active.delete(dm[2]!);
        if (original === dm[2]) {
          original = current = '';
          w.placeId = w.file = undefined;
        }
      } else if (msg.startsWith('setCurrentGameStateTypeAndDmId ')) {
        current = /currentGst=StudioGameStateType_Edit, currentDmId=(\d+)/.exec(msg)?.[1] ?? '';
      }
    }
  }
  if (opens !== 1 || tested) delete w.firstEditAt;
  if (guids.size === 1) w.guid = [...guids][0];
  if (accounts.size === 1) w.account = [...accounts][0];
  const pathTitle = w.title.replace(/ - Roblox Studio(?:\s*\[Internal\])?$/, '');
  const titleMismatch = w.file && win32.isAbsolute(pathTitle) && win32.normalize(pathTitle).toLowerCase() !== w.file.toLowerCase();
  if (guids.size > 1 || accounts.size > 1) w.accountConflict = true;
  if (unsafe || titleMismatch) w.phase = 'ambiguous';
  else if (proc.teamTest || solo || team || active.size) w.phase = 'play';
  else if (loading) w.phase = 'loading';
  else if (w.log && (w.file || w.placeId) && original && original === current && / - Roblox Studio(?:\s*\[Internal\])?$/.test(w.title)) w.phase = 'edit';
  return w;
}

export function guardKey(w: GuardWindow) {
  return w.placeId ? 'p:' + w.placeId : w.file ? 'f:' + w.file.toLowerCase() : '';
}
export function sameWindow(a: GuardWindow, b: GuardWindow) {
  return a.pid === b.pid && a.started === b.started && a.log === b.log && a.generation === b.generation &&
    a.internal === b.internal && a.title === b.title && guardKey(a) === guardKey(b);
}
function filename(path?: string) { return path && win32.basename(path).toLowerCase(); }
export function matchesStudio(w: GuardWindow, s: GuardStudio) {
  return w.file ? filename(s.file || s.name) === filename(w.file) : String(s.placeId) === w.placeId;
}

export async function assessWindow(w: GuardWindow, all: GuardWindow[], studios: GuardStudio[],
  probe: (id: string) => Promise<GuardCheck>): Promise<GuardState> {
  if (w.phase !== 'edit') return w.phase;
  if (all.some(other => other !== w && (w.file ? filename(other.file) === filename(w.file) : other.placeId === w.placeId))) return 'ambiguous';
  const match = studios.filter(s => matchesStudio(w, s));
  if (match.length > 1) return 'ambiguous';
  const s = match[0];
  if (!s) {
    if (studios.some(row => !row?.id || !row.mode || /unavailable/i.test(row.state ?? '') ||
        (!row.placeId && !row.file && !row.name))) return 'waiting';
    return 'missing';
  }
  if (!s.id || !s.mode || /unavailable/i.test(s.state ?? '') || /unavailable/i.test(s.mode)) return 'waiting';
  if (s.mode !== 'Edit') return 'play';
  const check = await probe(s.id);
  if (check.edit === false) return 'play';
  if (check.edit !== true || (w.file ? filename(check.name) !== filename(w.file) : check.place !== w.placeId)) return 'unverified';
  if (check.user && positive.test(check.user)) {
    if (w.account && w.account !== check.user) w.accountConflict = true;
    w.account = check.user;
  }
  return w.internal ? 'healthy' : 'official';
}
