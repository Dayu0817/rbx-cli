import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import type { Command } from 'commander';
import { AppError } from '../../core/errors.js';
type ReadUsername = () => Promise<string | undefined>;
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

export async function feedback(args:string[], all:boolean, version:string, load=secret, send=fetch, readUsername?:ReadUsername) {
  const [action,id] = args;
  const listing = action === 'list';
  const change = action === 'done' || action === 'reopen';
  if (!action?.trim() || args.length !== (change ? 2 : 1) || (change && !validId(id)) || (all && !listing))
    throw new AppError('ARGUMENT_ERROR','Expected a quoted description, list [--all], done <id> or reopen <id>.');
  let content = '[rbx ' + version + '] ' + action.trim();
  if (!listing && !change && (content.length > 2000 || /discord(?:app)?\.com\/api\/.*webhooks|\.ROBLOSECURITY|Bearer\s+\S+|(?:token|password|cookie|api[-_ ]?key)\s*[:=]\s*\S+|[\w-]{23,}\.[\w-]{6}\.[\w-]{25,}/i.test(content)))
    throw new AppError('ARGUMENT_ERROR','Shorten feedback or remove sensitive data.');
  const hook = load('discord');
  const webhookId = /^https:\/\/discord\.com\/api\/webhooks\/(\d+)\/[\w-]+$/.exec(hook)?.[1];
  if (!webhookId) throw new AppError('AUTH_INVALID','Invalid feedback webhook.');
  if (!listing && !change && readUsername) {
    const name = await readUsername().catch(() => undefined);
    if (name) {
      content = `[rbx ${version}] [@${name}] ${action.trim()}`;
      if (content.length > 2000) throw new AppError('ARGUMENT_ERROR','Shorten feedback including the username prefix.');
    }
  }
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

export function registerFeedback(program:Command, readUsername?:ReadUsername) {
  program.command('feedback <args...>').description('向 Discord 提交或管理反馈，提交前请查看 rbx feedback --help')
    .option('--all','列出反馈时包含已完成项')
    .addHelpText('after', `
用法
  rbx feedback "<描述>"      将整段描述作为一个参数发送到 Discord
  rbx feedback list [--all]  默认只列出待处理反馈
  rbx feedback done <id>     标记完成
  rbx feedback reopen <id>   重新打开

问题反馈
  写明触发条件、脱敏后的命令和最小复现步骤，说明预期结果与实际结果。
  保留错误码和关键报错原文。已知时附上构建编号、相关环境或 Studio 模式。
  补充已做的排查和对照结果。推测的原因请单独标明，无需为复现而重复写入。

改进建议
  说明使用场景、遇到的困难和期望行为。

示例
  rbx feedback "单人 Play 时运行 rbx changelog list --place <id>，预期读到当天记录，实际报 STUDIO_NOT_FOUND。同一时间 rbx studio list 能列出该编辑会话。"

请合并重复问题。CLI 自动向 Discord 发送版本号和本地缓存的 Roblox 用户名（配置 Cookie 或 auth refresh 时更新，无缓存时用已保存的 Cookie 补查并缓存，失败时省略用户名），含前缀最多 2000 个 UTF-16 代码单元。
发送前移除密钥、Cookie、Token、个人信息和项目敏感内容。`)
    .action(async (args:string[], opts:{all?:boolean}) => {
      const rows = await feedback(args,!!opts.all,program.version() ?? 'dev',secret,fetch,readUsername);
      emit(rows,!!program.opts().json,rows.map(r=>(r.done?'✅ ':'○ ') + r.id + ' ' + clean(r.content)).join('\n') || 'No feedback.');
    });
}


