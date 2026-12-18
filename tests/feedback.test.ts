import test from 'node:test';
import assert from 'node:assert/strict';
import { Command } from 'commander';
import { feedback, registerFeedback } from '../src/cli/commands/feedback.js';

test('feedback help explains reproduction and redaction offline', () => {
  let output = '';
  const program = new Command().name('rbx').configureOutput({writeOut: text => { output += text; }});
  registerFeedback(program);
  assert.match(program.helpInformation(), /rbx feedback --help/);
  program.commands[0]!.outputHelp();
  for (const phrase of ['最小复现步骤', '预期结果', '实际结果', '关键报错原文', '改进建议', 'Roblox 用户名', 'Cookie', 'reopen <id>'])
    assert.ok(output.includes(phrase), phrase);
});

const webhook_id='123456789012345678';
const row={id:'123456789012345679',channel_id:'1583419731778469918',webhook_id,content:'sample'};
const load=(name:string)=>name==='bot'?'local':'https://discord.com/api/webhooks/'+webhook_id+'/mock';

test('send only via webhook, no mentions or bot token',async()=>{
  let request:RequestInit|undefined;
  await feedback(['sample'],false,'dev',load,async(url,init)=>{
    assert.equal(url,load('discord')+'?wait=true');
    request=init;
    return Response.json(row);
  });
  assert.equal(request?.method,'POST');
  assert.equal(new Headers(request?.headers).has('Authorization'),false);
  assert.deepEqual(JSON.parse(String(request?.body)),{content:'[rbx dev] sample',allowed_mentions:{parse:[]}});
});

test('list paginates and uses only the bot reaction and configured webhook',async()=>{
  const page=Array.from({length:100},(_,i)=>({...row,id:String(BigInt(row.id)+100n-BigInt(i)),reactions:[{me:true,emoji:{name:'✅'}}]}));
  const rows=await feedback(['list'],false,'dev',load,async(url,init)=>{
    assert.equal(new Headers(init?.headers).get('Authorization'),'Bot local');
    return Response.json(String(url).includes('before=')?[row,{...row,id:webhook_id,webhook_id:'other'}]:page);
  });
  assert.deepEqual(rows,[{id:row.id,content:'sample',done:false}]);
});

test('done/reopen read back and skip duplicate operations',async()=>{
  let me=false;
  const writes:string[]=[];
  const send:typeof fetch=async(url,init)=>{
    if(init?.method==='GET')return Response.json({...row,reactions:[{me,emoji:{name:'✅'}}]});
    writes.push(init!.method!);
    me=init?.method==='PUT';
    return new Response(null,{status:204});
  };
  for(const action of ['done','done','reopen'])await feedback([action,row.id],false,'dev',load,send);
  assert.deepEqual(writes,['PUT','DELETE']);
});

test('invalid arguments and obvious secrets rejected before credential access', async()=>{
  for(const args of [['done','bad'],['cookie=abc'],['hello','world']])
    await assert.rejects(feedback(args,false,'dev',()=>{throw Error('unexpected load')}),{code:'ARGUMENT_ERROR'});
});

test('feedback uses Roblox username only and keeps login failures reportable', async () => {
  let available = true;
  const readUsername = async () => available ? 'Tester_1' : undefined;
  const sent:string[] = [];
  const send:typeof fetch = async (_,init) => {
    assert.equal(new Headers(init?.headers).has('cookie'), false);
    sent.push(JSON.parse(String(init?.body)).content);
    return Response.json(row);
  };
  await feedback(['sample'],false,'dev',load,send,readUsername);
  await assert.rejects(feedback(['x'.repeat(1985)],false,'dev',load,send,readUsername),{code:'ARGUMENT_ERROR'});
  available = false;
  await feedback(['sample'],false,'dev',load,send,readUsername);
  assert.deepEqual(sent,['[rbx dev] [@Tester_1] sample','[rbx dev] sample']);
});
