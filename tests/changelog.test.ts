import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { boundary, filters, input } from '../src/cli/commands/changelog.js';
import { changelogScript } from '../src/studio/changelog.js';

const who = {agent:'Codex',model:'GPT-6'};
const sample = {...who,title:'火球',request:['原话🔥\n"\\]]','第二句'],changes:[{path:'Config.Fireball',detail:'100→80'}],verify:{status:'partial',detail:'未实测'}};
test('add keeps ordered UTF-8 messages as inert data',()=>{
  const data=input('add',JSON.stringify(sample));
  assert.deepEqual(data,{record:sample});
  const first=changelogScript(data).split('\n')[0]!;
  assert.deepEqual(JSON.parse(JSON.parse(first.slice('local payload = '.length))),data);
});
test('reject malformed input and spoofed metadata',()=>{
  for(const patch of [{title:''},{request:[]},{request:['']},{user:'spoof'},{audit:{}},{time:'x'},{model:null},{changes:[{path:'x'}]},{verify:{status:'ok',detail:'x'}}])
    assert.throws(()=>input('add',JSON.stringify({...sample,...patch})));
  assert.throws(()=>input('add','{'));
});
test('dates and inclusive filters',()=>{
  assert.equal(boundary('2028-02-29',true),'2028-02-29 23:59:59');
  assert.equal(boundary('2026-12-31 23:59',true),'2026-12-31 23:59:59');
  assert.equal(filters({date:'2027-01-01'}).start,'2027-01-01 00:00:00');
  for(const date of ['2026-02-29','2026-01-01 24:00','2026-13-11']) assert.throws(()=>boundary(date));
  assert.throws(()=>filters({since:'2026-12-31',until:'2026-01-01'}));
});
test('audit requires unique valid IDs and reasons for failures',()=>{
  const a='261218-aaaaaa',b='270101-bbbbbb';
  const run=(data:object)=>input('audit',JSON.stringify({...who,...data}));
  assert.deepEqual(run({passed:[a],failed:[{id:b,summary:'原因'}]}).groups,{'2026-12-18':[a],'2027-01-01':[b]});
  for(const bad of [{},{passed:[a,a]},{passed:['260230-abcdef']},{failed:[b]},{failed:[{id:b,summary:' '}]},{passed:[a],failed:[{id:a,summary:'x'}]}])assert.throws(()=>run(bad));
});
test('instructions and changelog discovery',()=>{
  const run=(...args:string[])=>execFileSync(process.execPath,['dist/cli/main.js',...args],{encoding:'utf8'});
  assert.match(run('instructions'),/完成项目改动后，使用 .rbx changelog add. 登记改动/);
  for(const name of ['add','list','show','audit'])assert.match(run('changelog',name,'--help'),/--place/);
});
