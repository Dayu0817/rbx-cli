import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { parseGuardLog, assessWindow, type GuardWindow, type GuardStudio } from '../src/studio/guard-model.js';
import { inspectStudioWindows, repairStudioWindows, type GuardIO, type Attempts } from '../src/studio/guard.js';
import { enabledSettings } from '../src/studio/guard-windows.js';
import { guardToastText } from '../src/studio/guard-toast.js';

test('Windows native guard preserves concurrent edits and backs up only the target account',
  { skip: process.platform !== 'win32' }, async () => {
    const dir = await mkdtemp(join(tmpdir(),'rbx-guard-test-'));
    try {
      const exe = join(dir,'Fixture.exe');
      execFileSync(join(process.env.WINDIR!,'Microsoft.NET','Framework64','v4.0.30319','csc.exe'),
        ['/nologo','/codepage:65001','/platform:x64','/main:StudioGuardFixture','/out:'+exe,
          '/reference:System.Web.Extensions.dll','/reference:System.Windows.Forms.dll','/reference:System.Management.dll',
          join('scripts','windows','StudioGuard.cs'),join('tests','fixtures','StudioGuardFixture.cs')],{windowsHide:true,stdio:'inherit'});
      execFileSync(exe,[dir],{windowsHide:true,timeout:10000});
    } finally { await rm(dir,{recursive:true,force:true}); }
  });

const row = {pid:1,started:'100',title:'Sample - Roblox Studio',internal:false,log:'studio.log'};
const log = (...messages: string[]) => Buffer.from(messages.map((msg,i) =>
  '2026-01-01T00:00:00.' + String(i).padStart(3,'0') + 'Z,1.00,aa,6,Info [FLog::' + msg + '\r\n').join(''));
const sequence = (target: string) => [
  'StudioKeyEvents] open place (identifier = ' + target + ') [start]',
  'DMListenerBridge] registerDataModel dm=0x1, gst=StudioGameStateType_Edit, dmId=1, isOriginalDM=true',
  'DMListenerBridge] setCurrentGameStateTypeAndDmId currentGst=StudioGameStateType_Edit, currentDmId=1',
  'PlaceSessionTaskRegister] Start to process OpenPlaceSuccess tasks.',
];
const end = 'DMListenerBridge] deregisterDataModelForDMId dm=0x1, gst=StudioGameStateType_Edit, dmId=1';
const w = (pid = 1, internal = false): GuardWindow => ({
  ...parseGuardLog({...row,pid,internal},log(...sequence(String(pid)))),account:'22',
});
test('Studio log requires completed open and matching original Edit DM, detects a project switch', () => {
  assert.equal(parseGuardLog(row,log(...sequence('1').slice(0,3))).phase,'loading');
  assert.equal(parseGuardLog(row,log(...sequence('1'),end)).phase,'unknown');
  const local = parseGuardLog(row,log(...sequence('1'),end,...sequence('C:/中文 目录/a.rbxlx')));
  assert.equal(local.phase,'edit');
  assert.equal(local.file,'C:\\中文 目录\\a.rbxlx');
  assert.equal(local.placeId,undefined);
  assert.equal(parseGuardLog(row,log(...sequence('1'),...sequence('2'))).phase,'ambiguous');
  for (const target of ['0','Place1','relative.rbxl','https://example.org/a.rbxl','\\\\server\\game.rbxl']) {
    assert.notEqual(parseGuardLog(row,log(...sequence(target))).phase,'edit');
  }
  assert.equal(parseGuardLog(row,log('Output] [FLog::StudioKeyEvents] open place (identifier = 7) [start]',...sequence('0').slice(1))).placeId,undefined);
});
test('Play and Team Test override Edit, including the transition back before cleanup', () => {
  const solo = ['PlaySoloManager] initiatePlaySolo: PlaceStateTransitionStatus becomes StartingPlayTest',
    'DMListenerBridge] registerDataModel dm=0x2, gst=StudioGameStateType_PlayClient, dmId=2, isOriginalDM=false',
    'StudioKeyEvents] end play test'];
  for (let i=1;i<=3;i++) assert.equal(parseGuardLog(row,log(...sequence('1'),...solo.slice(0,i))).phase,'play');
  assert.equal(parseGuardLog(row,log(...sequence('1'),...solo,
    'DMListenerBridge] deregisterDataModelForDMId dm=0x2, gst=StudioGameStateType_PlayClient, dmId=2')).phase,'edit');
  assert.equal(parseGuardLog({...row,teamTest:true},log(...sequence('1'))).phase,'play');
  assert.equal(parseGuardLog(row,log(...sequence('1'),'StudioKeyEvents] start local server/player test')).phase,'play');
});
test('local MCP filenames must resolve uniquely on both sides', async () => {
  const a = parseGuardLog(row,log(...sequence('C:/A/same.rbxl')));
  const b = parseGuardLog({...row,pid:2},log(...sequence('C:/B/SAME.rbxl')));
  const session = {id:'x',mode:'Edit',file:'same.rbxl'};
  const probe = async () => ({edit:true,place:'0',name:'same.rbxl'});
  assert.equal(await assessWindow(a,[a,b],[session],probe),'ambiguous');
  assert.equal(await assessWindow(a,[a],[session,session],probe),'ambiguous');
  assert.equal(await assessWindow(a,[a],[session],probe),'official');
  assert.equal(await assessWindow(a,[a],[session],async () => ({edit:true,name:'other.rbxl'})),'unverified');
});
test('only the account MCP flag changes and numeric spelling is preserved', () => {
  const before = '\uFEFF{"id":9007199254740995,"other":{"enabled":false},"mcp-server":{"enabled" : false, "x":1}}';
  assert.equal(enabledSettings(before),before.replace(': false',': true'));
  assert.equal(enabledSettings(enabledSettings(before)),enabledSettings(before));
  for (const input of ['{}','{"mcp-server":{}}','{"mcp-server":{"role":"read"}}','{"x":1}']) {
    assert.equal(JSON.parse(enabledSettings(input))['mcp-server'].enabled,true);
  }
  for (const input of ['[]','{','null','{"mcp-server":false}','{"mcp-server":{"enabled":"false"}}']) {
    assert.throws(() => enabledSettings(input));
  }
});

function mock(initial: GuardWindow[]) {
  let now = 0;
  const events: string[] = [];
  let windows = structuredClone(initial);
  const off = new Set<number>();
  const attempts: Attempts = {};
  const io: GuardIO = {
    windows: async () => structuredClone(windows),
    list: async () => windows.filter(x => !off.has(x.pid)).map(x => ({id:String(x.pid),placeId:x.placeId,mode:'Edit'})),
    probe: async id => ({edit:true,user:'22',place:windows.find(n => String(n.pid) === id)?.placeId}),
    now: () => now, sleep: async ms => {now+=ms;},
    identify: async () => undefined,
    prepare: async () => {events.push('prepare');return 'Internal';},
    preflight: async x => [x.placeId!],
    close: async batch => {
      const pids = batch.map(x => x.pid);
      events.push('close '+pids.join(','));
      windows = windows.filter(x => !pids.includes(x.pid));
      return pids;
    },
    enable: async id => {events.push('enable '+id);},
    launch: async (exe,args) => {
      const id = Number(args[0]);
      windows.push({...w(id,true),pid:id+100});
      events.push('launch '+exe+' '+id);
      return id+100;
    },
    save: async () => {},
  };
  return {io,events,off,attempts,repair: (ids=[0]) => repairStudioWindows(io,ids,attempts)};
}
test('diagnostic path has no write operations and respects official vs Internal', async () => {
  const m = mock([w(),w(2,true)]);
  assert.deepEqual((await inspectStudioWindows(m.io)).map(r => r.state),['official','healthy']);
  assert.deepEqual(m.events,[]);
});
test('one batch repairs official plus disabled only, shared account write and verified new PIDs', async () => {
  const m = mock([w(),w(2,true),w(3,true)]);
  m.off.add(2);
  const results = await m.repair();
  assert.deepEqual(m.events,['prepare','close 1,2','enable 22','launch Internal 1','launch Internal 2']);
  assert.deepEqual(results.map(r => [r.state,r.pid]),[['healthy',101],['healthy',102],['healthy',3]]);
  assert.deepEqual(m.attempts,{});
});
test('events are scoped to the selected PID and repeated notifications do not close again', async () => {
  const m = mock([w(),w(2)]);
  m.io.close = async batch => {m.events.push('prompt '+batch[0]!.pid);return [];};
  assert.equal((await m.repair([2]))[0]?.state,'pending');
  assert.equal((await m.repair([2]))[0]?.state,'suppressed');
  assert.deepEqual(m.events,['prepare','prompt 2']);
});
test('loading, incomplete lists and Unavailable never trigger a premature repair', async () => {
  const m = mock([w(1,true)]);
  const responses: GuardStudio[][] = [[],[{}],[{mode:'Edit',placeId:'1',state:'Unavailable'}]];
  const list = m.io.list;
  m.io.list = async () => responses.shift() ?? list();
  assert.equal((await m.repair())[0]?.state,'healthy');
  assert.deepEqual(m.events,[]);
  m.io.list = async () => { throw new Error('transport'); };
  assert.equal((await m.repair())[0]?.state,'unverified');
  assert.deepEqual(m.events,[]);
});
test('preflight, stale process identity and Play fail closed', async () => {
  for (const change of [{started:'200'},{phase:'play' as const},{placeId:'2'},{generation:'new'}]) {
    const m = mock([w()]);
    m.io.prepare = async () => {m.io.windows = async () => [{...w(),...change}];return 'exe';};
    assert.equal((await m.repair())[0]?.state,'changed');
    assert.deepEqual(m.events,[]);
  }
  const m = mock([{...w(),account:undefined}]);
  m.off.add(1);
  assert.equal((await m.repair())[0]?.state,'healthy');
  assert.deepEqual(m.events,['prepare','close 1','launch Internal 1']);
  const bad = mock([w()]);
  bad.io.preflight = async () => {throw new Error('file removed');};
  assert.equal((await bad.repair())[0]?.state,'blocked');
  assert.deepEqual(bad.events,[]);
});
test('settings conflicts restore the project once, missing verification cannot loop', async () => {
  const m = mock([w()]);
  m.io.enable = async () => {throw new Error('concurrent edit');};
  m.off.add(101);
  assert.equal((await m.repair())[0]?.reason,'settings_conflict');
  assert.equal((await m.repair())[0]?.state,'suppressed');
  assert.equal(m.events.filter(s => s.startsWith('launch')).length,1);
});
test('only the same login GUID can supply a missing user ID and conflicting evidence blocks writes', async () => {
  const login = 'UserLoginTracker] Logged in User GUID is 00000001-0002-4003-8004-000000000005';
  const a = parseGuardLog(row,log(login,...sequence('1')));
  const b = parseGuardLog({...row,pid:2,internal:true},log(login,
    'StudioEmbeddedBrowserWebView2] WebView2 created with user profile ID: 22',...sequence('2')));
  const m = mock([a,b]);
  m.off.add(1);
  assert.equal((await m.repair([1]))[0]?.state,'healthy');
  assert.ok(m.events.includes('enable 22'));
  const other = mock([a,{...b,guid:'other'}]);
  other.off.add(1);
  assert.equal((await other.repair([1]))[0]?.reason,'settings_skipped');
  assert.ok(!other.events.includes('enable 22'));
  const conflict = mock([a,b,{...w(3),guid:a.guid,account:'33'}]);
  conflict.off.add(1);
  assert.equal((await conflict.repair([1]))[0]?.state,'healthy');
  assert.deepEqual(conflict.events,['prepare','close 1','launch Internal 1']);
});
test('a disconnected replacement stays suppressed after five minutes', async () => {
  const m = mock([w()]);
  m.off.add(101);
  assert.equal((await m.repair())[0]?.state,'reopened');
  await m.io.sleep(600_000);
  assert.equal((await m.repair())[0]?.state,'suppressed');
  assert.equal(m.events.filter(e => e.startsWith('close')).length,1);
});
test('a partial batch restores only the process confirmed to have exited', async () => {
  const m = mock([w(),w(2)]);
  const close = m.io.close;
  m.io.close = (batch, official) => close(batch.slice(0,1), official);
  const result = await m.repair();
  assert.deepEqual(result.map(r => r.state),['healthy','pending']);
  assert.deepEqual(m.events,['prepare','close 1','enable 22','launch Internal 1']);
});

test('a manual reopen of the same project bypasses a recent failed close, including PID reuse', async () => {
  for (const pid of [1, 2]) {
    const m = mock([w()]);
    m.io.close = async () => [];
    assert.equal((await m.repair())[0]?.state,'pending');
    m.io.windows = async () => [{...w(),pid,started:'200'}];
    assert.equal((await m.repair())[0]?.state,'pending');
    assert.equal((await m.repair())[0]?.state,'suppressed');
    assert.deepEqual(m.events,['prepare','prepare']);
  }
});

test('a late Internal launch is protected by its PID without blocking a manual reopen', async () => {
  const m = mock([w()]);
  m.io.launch = async () => 101;
  assert.equal((await m.repair())[0]?.state,'reopened');
  m.io.windows = async () => [{...w(1,true),pid:101}];
  assert.equal((await m.repair())[0]?.state,'suppressed');
  m.io.windows = async () => [{...w(1,true),pid:102}];
  m.io.close = async () => [];
  assert.equal((await m.repair())[0]?.state,'pending');
});

test('stock editors are force closed even on a full scan after hours, Internal stays soft', async () => {
  for (const ids of [[0],[1,2]]) {
    const m = mock([w(),w(2,true)]);
    m.off.add(1);
    m.off.add(2);
    await m.io.sleep(3600000);
    m.io.prepare = async () => { await m.io.sleep(30000); return 'exe'; };
    m.io.close = async (batch, force) => {
      assert.deepEqual(batch.map(n => n.pid),[1,2]);
      assert.deepEqual([...force],[1]);
      return [];
    };
    assert.deepEqual((await m.repair(ids)).map(r=>r.state),['pending','pending']);
  }
});

test('legacy pending soft close permits one force attempt for stock only', async () => {
  const m = mock([w(),w(2,true)]);
  m.off.add(2);
  m.io.close = async () => [];
  await m.repair();
  for (const attempt of Object.values(m.attempts)) delete attempt.forceOfficial;
  assert.deepEqual((await m.repair()).map(r=>r.state),['pending','suppressed']);
  assert.deepEqual((await m.repair()).map(r=>r.state),['suppressed','suppressed']);
});

test('a new stock editor skips registration delay even without account evidence', async () => {
  const now = Date.parse('2026-01-01T00:00:02Z');
  const ticks = (ms: number) => String((BigInt(ms) + 11644473600000n) * 10000n);
  const m = mock([{...w(),started:ticks(now-5000),account:undefined}]);
  await m.io.sleep(now);
  const list = m.io.list;
  m.io.list = async () => m.io.now() < now + 1800 ? [] : list();
  m.io.close = async (_, official) => {
    assert.ok(official.has(1));
    return [];
  };
  const result = await repairStudioWindows(m.io,[1],{});
  assert.equal(result[0]?.state,'pending');
  assert.equal(m.io.now(),now);
});

test('official does not probe unrelated windows for a login', async () => {
  const now = Date.parse('2026-01-01T00:00:02Z');
  const ticks = (ms: number) => String((BigInt(ms) + 11644473600000n) * 10000n);
  const m = mock([{...w(),started:ticks(now-5000),account:undefined,guid:'same'},
    {...w(2,true),account:undefined,guid:'other'}, {...w(3,true),account:undefined,guid:'same'}]);
  await m.io.sleep(now);
  m.off.add(1);
  const probes: string[] = [];
  const probe = m.io.probe;
  m.io.probe = id => { probes.push(id); return probe(id); };
  m.io.close = async () => [];
  const result = await repairStudioWindows(m.io,[1],{});
  assert.equal(result[0]?.state,'pending');
  assert.deepEqual(probes,[]);
});

test('local files reopen without a user ID or access to login history', async () => {
  const local = parseGuardLog(row,log(...sequence('C:/example/test.rbxl')));
  const m = mock([{...local,guid:'login'}]);
  m.io.identify = async () => { throw new Error('history unavailable'); };
  m.io.preflight = async target => [target.file!];
  m.io.list = async () => (await m.io.windows()).filter(n => n.internal)
    .map(n => ({id:String(n.pid),mode:'Edit',file:n.file}));
  m.io.probe = async () => ({edit:true,name:'test.rbxl'});
  m.io.launch = async (_, args) => {
    assert.deepEqual(args,[local.file]);
    m.io.windows = async () => [{...local,pid:101,internal:true}];
    return 101;
  };
  const [r] = await m.repair();
  assert.equal(r?.state,'healthy');
  assert.equal(r?.reason,'settings_skipped');
  assert.deepEqual(m.events,['prepare','close 1']);
});

test('different probe users do not prevent takeover or cause a settings write', async () => {
  const m = mock([w()]);
  m.io.probe = async () => ({edit:true,user:'44',place:'1'});
  assert.equal((await m.repair())[0]?.state,'healthy');
  assert.deepEqual(m.events,['prepare','close 1','launch Internal 1']);
});

test('force-close toast names only confirmed stock exits and cannot block recovery', async () => {
  const m = mock([w(),w(2,true),w(3)]);
  m.off.add(2);
  const close = m.io.close;
  m.io.close = (batch,force) => close(batch.slice(0,2),force);
  const notifications: string[] = [];
  m.io.notifyClosed = async message => {
    notifications.push(message.title + message.body);
    throw new Error('notifications disabled');
  };
  assert.deepEqual((await m.repair()).map(r=>r.state),['healthy','healthy','pending']);
  assert.equal(notifications.length,1);
  assert.match(notifications[0]!,/Place 1.*官方版.*Internal/);
  assert.doesNotMatch(notifications[0]!,/Place [23]|个项目/);
});

test('no toast for soft closes or when an official process is still running', async () => {
  const m = mock([w(),w(2,true)]);
  m.off.add(2);
  const close = m.io.close;
  m.io.close = (batch,force) => close(batch.slice(1),force);
  let count = 0;
  m.io.notifyClosed = async () => { count++; };
  await m.repair();
  assert.equal(count,0);
});

test('one notification per batch, with basename only and no account details', () => {
  const file = {...w(),file:'C:/private/目录/测试 & Demo.rbxl',account:'987654321'};
  const message = guardToastText([file,w(2),w(3,true)])!;
  assert.equal(message.title,'2 个 Studio 项目');
  assert.equal(guardToastText([file])?.title,'测试 & Demo.rbxl');
  assert.doesNotMatch(message.body,/private|目录|987654321/);
});
