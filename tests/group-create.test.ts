import test from 'node:test';
import assert from 'node:assert/strict';
import { HttpClient } from '../src/transport/http-client.js';
import { createGroupRole, checkGroupRoleCreation } from '../src/groups/create.js';

const options={name:'Playtester',rank:'10',confirmFree:true};
function fixture(owner=1,cost=0,status=200){
  const posts:unknown[]=[];
  const role={id:92,name:'Playtester',rank:10};
  const http=new HttpClient({robloxCookie:'fake',intervalMs:0,retries:0,fetch:async(url,init)=>{
    const path=new URL(String(url)).pathname;
    const cookie=new Headers(init?.headers).has('cookie');
    if(path==='/v1/users/authenticated') {assert.ok(cookie);return Response.json({id:1});}
    if(path==='/v1/groups/22'){assert.ok(!cookie);return Response.json({id:22,owner:{userId:owner}});}
    if(path==='/v1/groups/configuration/metadata'){assert.ok(!cookie);return Response.json({roleConfiguration:{cost,nameMaxLength:100,descriptionMaxLength:1000,limit:40}});}
    assert.ok(cookie);
    if(path==='/v1/groups/22/roles')return Response.json({roles:[{id:91,name:'Member',rank:1},...(posts.length && status===200?[role]:[])]});
    assert.equal(path,'/v1/groups/22/rolesets/create');
    assert.equal(init?.method,'POST');
    posts.push(JSON.parse(String(init?.body)));
    if(!status) throw new Error('timeout');
    return Response.json(role,{status});
  }});
  return {http,posts};
}
test('owner check and preview use GET only, rank and name conflicts block creation',async()=>{
  const {http,posts}=fixture();
  assert.equal((await checkGroupRoleCreation(http,'22')).permission,'owner');
  assert.equal((await createGroupRole(http,'22',{...options,dryRun:true})).state,'preview');
  assert.deepEqual((await createGroupRole(http,'22',{...options,name:'member',rank:'1'})).blockers,['NAME_TAKEN','RANK_TAKEN']);
  await assert.rejects(createGroupRole(http,'22',{...options,confirmFree:false}));
  await assert.rejects(createGroupRole(http,'22',{...options,rank:'255'}));
  assert.equal(posts.length,0);
});
test('unknown delegation differs from a rejected POST',async()=>{
  const {http,posts}=fixture(2,0,403);
  assert.equal((await createGroupRole(http,'22',options)).permission,'unknown');
  assert.equal(posts.length,0);
  assert.equal((await createGroupRole(http,'22',{...options,allowUnknown:true})).state,'denied');
  assert.equal(posts.length,1);
});
test('never submit against a positive quote',async()=>{
  const {http,posts}=fixture(1,25);
  assert.equal((await createGroupRole(http,'22',options)).state,'blocked');
  assert.equal(posts.length,0);
});
test('verify by new ID and fields, never repeat ambiguous writes',async()=>{
  for(const status of [200,201,0,500]){
    const {http,posts}=fixture(1,0,status);
    assert.equal((await createGroupRole(http,'22',options)).state,status===200?'verified':'unverified');
    assert.deepEqual(posts,[{name:'Playtester',rank:10,description:'',usingGroupFunds:false}]);
  }
});
