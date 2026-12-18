import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import type { Command } from 'commander';
import { AppError } from '../../core/errors.js';
import { emit, clean } from '../output.js';

const channel = '1583419731778469918';
const messages = 'https://discord.com/api/v10/channels/' + channel + '/messages';
const validId = (id: unknown): id is string => typeof id === 'string' && /^[1-9]\d{16,19}$/.test(id);

function secret(name: 'discord' | 'bot') {
  if (name === 'discord') {
    try {
      return readFileSync(new URL('./feedback-webhook.txt', import.meta.url), 'utf8').trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw new AppError('STORAGE_ERROR', 'Cannot read packaged feedback configuration.');
    }
  }
  try {
    const script = "$ErrorActionPreference='Stop'; $env:PSModulePath=Join-Path $PSHOME 'Modules'; $s=Get-Content -Raw -LiteralPath (Join-Path $env:LOCALAPPDATA 'roblox-cloud-cli/feedback/" + name + ".dpapi'); [Console]::Write(([System.Management.Automation.PSCredential]::new('rbx', (ConvertTo-SecureString ($s.Trim())))).GetNetworkCredential().Password)";
    return execFileSync('powershell.exe', ['-NoProfile','-NonInteractive','-Command',script],
      { encoding:'utf8', windowsHide:true, stdio:['ignore','pipe','ignore'] }).trim();
  } catch {
    throw new AppError('AUTH_REQUIRED', 'Missing local Discord ' + name + ' credential.');
  }
}

type Message = { id:string; channel_id:string; webhook_id:string; content:string; reactions?: {emoji:{name:string};me:boolean}[] };
function invalid(): never { throw new AppError('INVALID_RESPONSE','Unexpected Discord response.'); }

export async function feedback(args:string[], all:boolean, version:string, load=secret, send=fetch) {
  const [action,id] = args;
  const listing = action === 'list';
  const change = action === 'done' || action === 'reopen';
  if (!action?.trim() || args.length !== (change ? 2 : 1) || (change && !validId(id)) || (all && !listing))
    throw new AppError('ARGUMENT_ERROR','Expected a quoted description, list [--all], done <id> or reopen <id>.');
  const content = '[rbx ' + version + '] ' + action.trim();
  if (!listing && !change && (content.length > 2000 || /discord(?:app)?\.com\/api\/.*webhooks|\.ROBLOSECURITY|Bearer\s+\S+|(?:token|password|cookie|api[-_ ]?key)\s*[:=]\s*\S+|[\w-]{23,}\.[\w-]{6}\.[\w-]{25,}/i.test(content)))
    throw new AppError('ARGUMENT_ERROR','Shorten feedback or remove sensitive data.');
  const hook = load('discord');
  const webhookId = /^https:\/\/discord\.com\/api\/webhooks\/(\d+)\/[\w-]+$/.exec(hook)?.[1];
  if (!webhookId) throw new AppError('AUTH_INVALID','Invalid feedback webhook.');
  const headers: Record<string,string> = listing || change ? {Authorization:'Bot ' + load('bot')} : {'Content-Type':'application/json'};
  async function request(path:string, method='GET') {
    try {
      const response = await send(method === 'POST' ? hook + '?wait=true' : messages + path, {
        method, headers, redirect:'error', signal:AbortSignal.timeout(15000),
        body:method === 'POST' ? JSON.stringify({content, allowed_mentions:{parse:[]}}) : undefined
      });
      if (!response.ok) throw new AppError('HTTP_ERROR','Discord HTTP ' + response.status,response.status);
      return response.status === 204 ? null : await response.json();
    } catch (e) {
      if (e instanceof AppError) throw e;
      throw new AppError('NETWORK_ERROR','Discord request unconfirmed. Check before retrying.');
    }
  }
  function view(m:Message) {
    if (!validId(m?.id) || m.channel_id !== channel || m.webhook_id !== webhookId || !m.content) invalid();
    return {id:m.id, content:m.content, done:m.reactions?.some(r=>r.emoji.name === '✅' && r.me) ?? false};
  }
  if (listing) {
    const rows = [];
    let before = '';
    for (;;) {
      const page:Message[] = await request('?limit=100' + (before ? '&before=' + before : ''));
      if (!Array.isArray(page)) invalid();
      for (const m of page) {
        if (!validId(m?.id) || (before && BigInt(m.id) >= BigInt(before))) invalid();
        before = m.id;
        if (m.webhook_id !== webhookId) continue;
        const row = view(m);
        if (all || !row.done) rows.push(row);
      }
      if (page.length < 100) return rows;
    }
  }
  if (!change) return [view(await request('', 'POST'))];
  const read = async () => {
    const row = view(await request('/' + id));
    if (row.id !== id) invalid();
    return row;
  };
  const done = action === 'done';
  const current = await read();
  if (current.done === done) return [current];
  await request('/' + id + '/reactions/' + encodeURIComponent('✅') + '/@me', done ? 'PUT' : 'DELETE');
  const result = await read();
  if (result.done !== done) invalid();
  return [result];
}

export function registerFeedback(program:Command) {
  program.command('feedback <args...>').description('Send a non-sensitive description to Discord, list, done <id> or reopen <id>')
    .option('--all','Include completed feedback in list')
    .action(async (args:string[], opts:{all?:boolean}) => {
      const rows = await feedback(args,!!opts.all,program.version() ?? 'dev');
      emit(rows,!!program.opts().json,rows.map(r=>(r.done?'✅ ':'○ ') + r.id + ' ' + clean(r.content)).join('\n') || 'No feedback.');
    });
}
