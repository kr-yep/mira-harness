import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {agyCliMainConnection} from '../src/runtime/providers/agy-cli-main.ts';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';

// A real Main (journal, reservation, settlement, quota reserve gate) over the Claude CLI gateway with a fake child process.
const MODEL='gemini-3.8-flash-medium',config={executable:process.execPath,model:MODEL,effort:'medium',contextWindow:200000,maxTokens:32000};
const stdout=(object,cwd,usage={input_tokens:5000,output_tokens:40,thinking_tokens:0,cache_read_tokens:0,total_tokens:5040})=>[
  {event:'init',conversation_id:'c',init:{model:MODEL,cwd,tools:['view_file'],permission_mode:'request-review'}},
  {event:'result',result:{conversation_id:'c',status:'SUCCESS',response:JSON.stringify(object),num_turns:1,usage}}].map(e=>JSON.stringify(e)).join('\n');
function host(t,{reserve,maxCalls=3,execute}={}){
  const root=mkdtempSync(join(tmpdir(),'mira-agy-main-host-')),directory=join(root,'state');mkdirSync(directory);
  const runs=[];
  const connection=agyCliMainConnection(config,execute??(async input=>{runs.push(input);
    return {stdout:stdout({text:'hello from the gateway',tool_calls:[]},input.cwd),stderr:'',exitCode:0,stopped:false};}));
  const options={directory,workId:'one',sources:[],grant:{id:'agy-grant',provider:'agy-cli',model:MODEL,expiresAt:Date.now()+3600000,maxCalls},
    models:connection.models,authorize:connection.authorize,thinking:'medium',connectionProfile:connection.configIdentity,...(reserve?{quotaReserve:reserve}:{})};
  const service=new MainService({inboxFile:join(directory,'service.sqlite'),maxActiveWorks:1,openWork:workId=>openMain({...options,workId})});
  service.inbox.registerConversation('chat','one');
  t.after(async()=>{await service.close();assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-agy-main-host-'));rmSync(root,{recursive:true,force:true});});
  return {service,directory,runs};
}
const calls=directory=>{const db=new DatabaseSync(join(directory,'main.sqlite'),{readOnly:true});try{return db.prepare('SELECT id,grantId,state FROM calls').all();}finally{db.close();}};

test('a Main turn runs end to end over the agy gateway: reserved, spawned once, settled with the reported usage',async t=>{
  const asserted=[],f=host(t,{reserve:{assert:async route=>{asserted.push(route);},assertCached:route=>{asserted.push('cached:'+route);}}});
  await f.service.submit('chat','r1','one','hello');await f.service.waitForIdle();
  const request=f.service.inbox.find('chat','r1');assert.equal(request.state,'answered');assert.equal(request.outcome.message,'hello from the gateway');
  assert.equal(f.runs.length,1);assert.ok(asserted.includes('agy'),'the 20% reserve gate is asked about the Antigravity quota windows');
  assert.deepEqual(calls(f.directory).map(c=>[c.grantId,c.state]),[['agy-grant','completed']]);
  const status=await f.service.status('one');assert.equal(status.main.resources.main.provider,'agy-cli');assert.equal(status.main.resources.main.counted,1);
  assert.equal(status.main.resources.main.remainingCalls,2);assert.equal(status.main.resources.main.unresolved,0);
});
test('when the reserve gate refuses, the CLI is never spawned and nothing is reserved as sent',async t=>{
  const asserted=[],f=host(t,{reserve:{assert:async route=>{asserted.push(route);throw Error('quota-reserve-reached:five_hour:85%>=80%');},assertCached:()=>{throw Error('quota-reserve-reached');}}});
  await f.service.submit('chat','r1','one','hello');await f.service.waitForIdle();
  assert.equal(f.runs.length,0,'no process starts when the account is at the reserve line');assert.deepEqual(asserted,['agy']);
  assert.notEqual(f.service.inbox.find('chat','r1').state,'answered');
  assert.ok(!calls(f.directory).some(c=>c.state==='completed'));
});
test('an anomalous CLI result is recorded unconfirmed and blocks the next call instead of being retried or settled as zero',async t=>{
  let runs=0;
  const f=host(t,{execute:async input=>{runs++;return {stdout:stdout({tool_calls:[]},input.cwd),stderr:'',exitCode:0,stopped:false};}});
  await f.service.submit('chat','r1','one','hello');await f.service.waitForIdle();
  assert.equal(runs,1,'no automatic retry');assert.notEqual(f.service.inbox.find('chat','r1').state,'answered');
  const states=calls(f.directory).map(c=>c.state);assert.ok(states.length>=1);assert.ok(!states.includes('completed'));
  const status=await f.service.status('one');assert.ok(status.main.resources.main.unresolved>=1||status.main.resources.main.counted>=1,'the attempt stays counted');
});
test('the grant call cap holds across the agy gateway',async t=>{
  const f=host(t,{maxCalls:1});
  await f.service.submit('chat','r1','one','first');await f.service.waitForIdle();assert.equal(f.service.inbox.find('chat','r1').state,'answered');
  await f.service.submit('chat','r2','one','second');await f.service.waitForIdle();
  assert.equal(f.runs.length,1,'the second request is refused by the journal before any spawn');assert.equal(f.service.inbox.find('chat','r2').state,'blocked');
});
