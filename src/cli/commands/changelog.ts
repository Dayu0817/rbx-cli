import { createHash } from 'node:crypto';
import type { Command } from 'commander';
import { AppError, id } from '../../core/errors.js';
import { withStudioEditSession } from '../../studio/mcp.js';
import { changelogScript } from '../../studio/changelog.js';
import { emit } from '../output.js';

function check(ok: unknown, field: string): asserts ok {
  if (!ok) throw new AppError('ARGUMENT_ERROR', 'Invalid or missing ' + field);
}
function string(value: unknown, field: string): string {
  check(typeof value === 'string' && value.trim() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\p{Cs}]/u.test(value), field);
  return value;
}
function fields(value: unknown, names: string): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value), 'object: ' + names);
  for (const key of Object.keys(value)) check(names.split(' ').includes(key), 'field ' + key);
}
function list(value: unknown, field: string): unknown[] {
  check(Array.isArray(value) && value.length, field);
  return value;
}
export function boundary(raw: string, end = false) {
  check(/^20\d\d-\d\d-\d\d( \d\d:\d\d(:\d\d)?)?$/.test(raw), 'Beijing date/time');
  const value = raw + (raw.length === 10 ? end ? ' 23:59:59' : ' 00:00:00' : raw.length === 16 ? end ? ':59' : ':00' : '');
  const iso = value.replace(' ', 'T') + '.000Z';
  check(Number.isFinite(Date.parse(iso)) && new Date(iso).toISOString() === iso, 'calendar date/time');
  return value;
}
function dayOf(key: unknown) {
  check(typeof key === 'string' && /^\d{6}-[a-f0-9]{6}$/.test(key), 'record ID');
  return boundary('20' + key.slice(0,2) + '-' + key.slice(2,4) + '-' + key.slice(4,6)).slice(0,10);
}
function group(ids: unknown[]) {
  check(ids.length && new Set(ids).size === ids.length, 'unique record IDs');
  const groups: Record<string,unknown[]> = {};
  for (const key of ids) (groups[dayOf(key)] ??= []).push(key);
  return groups;
}
export function input(action: 'add'|'audit', raw: string) {
  let data: unknown;
  try { data = JSON.parse(raw.replace(/^\uFEFF/, '')); }
  catch { throw new AppError('ARGUMENT_ERROR', 'Expected UTF-8 JSON on stdin'); }
  fields(data, action === 'add' ? 'agent model title request changes decision verify notes' : 'agent model passed failed pending');
  const agent = string(data.agent, 'agent'), model = string(data.model, 'model');
  if (action === 'add') {
    check(!/[\r\n]/.test(string(data.title, 'title')), 'single-line title');
    for (const key of ['decision','notes']) if (key in data) string(data[key], key);
    for (const line of list(data.request, 'request')) string(line, 'request[]');
    for (const change of list(data.changes, 'changes')) {
      fields(change, 'path target detail');
      for (const key of ['path','detail',...('target' in change ? ['target'] : [])]) string(change[key], key);
    }
    fields(data.verify, 'status detail');
    check(['passed','partial','failed','untested'].includes(string(data.verify.status,'verify.status')), 'verify.status');
    string(data.verify.detail, 'verify.detail');
    return { record: data };
  }
  const results: Record<string,unknown> = {};
  const ids: string[] = [];
  for (const status of ['passed','failed','pending']) {
    const rows = status in data ? data[status] : [];
    check(Array.isArray(rows), status);
    for (const row of rows) {
      if (status === 'pending') check(typeof row === 'string','pending ID');
      const item = typeof row === 'string' ? {id:row} : row;
      fields(item, 'id summary');
      const key = string(item.id, 'id');
      dayOf(key);
      if (status === 'failed' || 'summary' in item) string(item.summary, 'summary');
      results[key] = {status, summary:item.summary};
      ids.push(key);
    }
  }
  return { agent, model, results, groups:group(ids) };
}

export function filters(options: Record<string,string>) {
  const {date,since,until,search,path,user,agent,model,audit,verify,unaudited,full} = options;
  check(!date || (!since && !until && date.length === 10), '--date (exclusive with --since/--until)');
  check(!audit || (!unaudited && ['pending','passed','failed'].includes(audit)), '--audit');
  check(!verify || ['passed','partial','failed','untested'].includes(verify), '--verify');
  const start = date || since ? boundary((date || since)!) : undefined;
  const stop = date || until ? boundary((date || until)!, true) : undefined;
  check(!start || !stop || start <= stop, 'date range');
  return {start,stop,search,path,user,agent,model,audit,verify,unaudited,full};
}
type Row = {date:string,id:string,time:string,user:string,title:string,audit:{status:string}};
type Response = {rows?:Row[],message?:string,error?:string};
export function registerChangelog(program: Command, signal: AbortSignal) {
  const root = program.command('changelog').description('项目改动记录（Studio Edit，北京时间）');
  async function run(action: string, place: string, params: object) {
    const code = changelogScript({action,place:id(place),...params});
    const data = await withStudioEditSession(place,signal,session => session.execute(code,60000)) as Response;
    if (data?.error) throw new AppError('STORAGE_ERROR',data.error);
    if (data?.message) return emit(data,!!program.opts().json,data.message);
    if (!Array.isArray(data?.rows)) throw new AppError('INVALID_RESPONSE','Unknown Studio result. Check list before retrying.');
    const lines: string[] = [];
    let date = '';
    for (const row of data.rows) {
      if (row.date !== date) lines.push(date = row.date);
      lines.push('request' in row ? JSON.stringify(row) : [row.id,row.time,row.user,row.audit.status,row.title].join(' '));
    }
    emit(data,!!program.opts().json,lines.join('\n') || 'No records');
  }
  const command = (name:string, desc:string) => root.command(name).description(desc).requiredOption('--place <id>','Studio Place ID');
  for (const action of ['add','audit'] as const) {
    const write = command(action,action === 'add' ? '登记一次已完成的改动' : '独立复核，覆盖最新审计结果')
      .requiredOption('--stdin','UTF-8 JSON')
    if (action === 'add') write.option('--operation-id <key>','同一天内重试时复用唯一操作标识，避免重复登记');
    write.addHelpText('after',action === 'add' ?
        '\n一任务一条。只读、纯测试和已还原的临时修改不登记。agent/model 填实际名称和版本。request 按顺序摘录所有相关用户原话，排除闲聊和凭证。每项写完整路径或资源 ID、具体变化，target 可选。decision（重要取舍）、notes（限制或风险）可选。verify 为自测，状态 passed|partial|failed|untested，detail 写结果或未测原因。写入结果不明时先查 list。\n{"agent":"Codex","model":"GPT-6","title":"调整伤害","request":["伤害降到80"],"changes":[{"path":"ReplicatedStorage.Config.Fireball","target":"Damage","detail":"100→80"}],"verify":{"status":"passed","detail":"配置回读一致"}}' :
        '\n独立审计后提交。passed 可填 ID 或 {id,summary}，failed 必填原因，pending 填需要重新审计的 ID 数组。按日期更新，跨日失败请先回查。\n{"agent":"Codex","model":"GPT-6","passed":["261218-a8f32c"],"failed":[{"id":"261218-b7e291","summary":"第四档排期不一致"}]}')
      .action(async opts => {
        check(!process.stdin.isTTY,'stdin JSON');
        process.stdin.setEncoding('utf8');
        let raw = '';
        for await (const chunk of process.stdin) raw += chunk;
        const retryKey = opts.operationId === undefined ? undefined :
          createHash('sha256').update(string(opts.operationId,'operation-id')).digest('hex').slice(0,6);
        await run(action,opts.place,{...input(action,raw),retryKey});
      });
  }
  command('show <ids...>','按 ID 查看详情').action((ids,opts)=>run('show',opts.place,{groups:group(ids),full:true}));
  command('list','默认当天，关键词或路径搜索默认全部历史')
    .option('--date <day>','YYYY-MM-DD').option('--since <time>','YYYY-MM-DD [HH:mm:ss]，含起点')
    .option('--until <time>','含终点').option('--search <text>','全文').option('--path <text>','路径包含')
    .option('--user <name>').option('--agent <name>').option('--model <name>')
    .option('--audit <status>','pending|passed|failed').option('--verify <status>','passed|partial|failed|untested')
    .option('--unaudited','pending 或 failed').option('--full','完整记录')
    .action(opts=>run('list',opts.place,filters(opts)));
}
