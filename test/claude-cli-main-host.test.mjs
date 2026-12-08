import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {claudeCliMainConnection} from '../src/runtime/providers/claude-cli-main.ts';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';

// A real Main (journal, reservation, settlement, quota reserve gate) over the Claude CLI gateway with a fake child process.
const MODEL='claude-opus-5-5',config={executable:process.execPath,model:MODEL,effort:'medium',contextWindow:200000,maxTokens:32000};
const stdout=(structured,usage={input_tokens:5,cache_creation_input_tokens:900,cache_read_input_tokens:100,output_tokens:40})=>[
  {type:'system',subtype:'init',tools:['StructuredOutput'],mcp_servers:[],skills:[],slash_commands:[],apiKeySource:'none',model:MODEL},
  {type:'result',subtype:'success',is_error:false,stop_reason:'tool_use',uuid:'u',num_turns:2,usage,
    modelUsage:{[MODEL]:{inputTokens:usage.input_tokens,outputTokens:usage.output_tokens,cacheReadInputTokens:usage.cache_read_input_tokens,cacheCreationInputTokens:usage.cache_creation_input_tokens}},
    structured_output:structured}].map(e=>JSON.stringify(e)).join('\n');
function host(t,{reserve,maxCalls=3,execute}={}){
  const root=mkdtempSync(join(tmpdir(),'mira-claude-main-host-')),directory=join(root,'state');mkdirSync(directory);
  const runs=[];
  const connection=claudeCliMainConnection(config,execute??(async input=>{runs.push(input);
    return {stdout:stdout({text:'hello from the gateway',tool_calls:[]}),stderr:'',exitCode:0,stopped:false};}));
  const options={directory,workId:'one',sources:[],grant:{id:'cli-grant',provider:'claude-cli',model:MODEL,expiresAt:Date.now()+3600000,maxCalls},
    models:connection.models,authorize:connection.authorize,thinking:'medium',connectionProfile:connection.configIdentity,...(reserve?{quotaReserve:reserve}:{})};
  const service=new MainService({inboxFile:join(directory,'service.sqlite'),maxActiveWorks:1,openWork:workId=>openMain({...options,workId})});
  service.inbox.registerConversation('chat','one');
  t.after(async()=>{await service.close();assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-claude-main-host-'));rmSync(root,{recursive:true,force:true});});
  return {service,directory,runs};
}
const calls=directory=>{const db=new DatabaseSync(join(directory,'main.sqlite'),{readOnly:true});try{return db.prepare('SELECT id,grantId,state FROM calls').all();}finally{db.close();}};

test('a Main turn runs end to end over the CLI gateway: reserved, spawned once, settled with the reported usage',async t=>{
  const asserted=[],f=host(t,{reserve:{assert:async route=>{asserted.push(route);},assertCached:route=>{asserted.push('cached:'+route);}}});
  await f.service.submit('chat','r1','one','hello');await f.service.waitForIdle();
  const request=f.service.inbox.find('chat','r1');assert.equal(request.state,'answered');assert.equal(request.outcome.message,'hello from the gateway');
  assert.equal(f.runs.length,1);assert.ok(asserted.includes('claudeCli'),'the 20% reserve gate is asked about the Claude CLI quota windows');
  assert.deepEqual(calls(f.directory).map(c=>[c.grantId,c.state]),[['cli-grant','completed']]);
  const status=await f.service.status('one');assert.equal(status.main.resources.main.provider,'claude-cli');assert.equal(status.main.resources.main.counted,1);
  assert.equal(status.main.resources.main.remainingCalls,2);assert.equal(status.main.resources.main.unresolved,0);
});
test('when the reserve gate refuses, the CLI is never spawned and nothing is reserved as sent',async t=>{
  const asserted=[],f=host(t,{reserve:{assert:async route=>{asserted.push(route);throw Error('quota-reserve-reached:five_hour:85%>=80%');},assertCached:()=>{throw Error('quota-reserve-reached');}}});
  await f.service.submit('chat','r1','one','hello');await f.service.waitForIdle();
  assert.equal(f.runs.length,0,'no process starts when the account is at the reserve line');assert.deepEqual(asserted,['claudeCli']);
  const refused=f.service.inbox.find('chat','r1');assert.notEqual(refused.state,'answered');
  assert.match(refused.outcome.message,/Claude 的5 小時訂閱額度已經用了 85%，碰到保留給你的 20%/,'the stop says the reserve did it');
  assert.doesNotMatch(refused.outcome.message,/登入|連線/);
  assert.ok(!calls(f.directory).some(c=>c.state==='completed'));
});
test('an anomalous CLI result is recorded unconfirmed and blocks the next call instead of being retried or settled as zero',async t=>{
  let runs=0;
  const f=host(t,{execute:async()=>{runs++;return {stdout:stdout({tool_calls:[]}),stderr:'',exitCode:0,stopped:false};}});
  await f.service.submit('chat','r1','one','hello');await f.service.waitForIdle();
  assert.equal(runs,1,'no automatic retry');assert.notEqual(f.service.inbox.find('chat','r1').state,'answered');
  const states=calls(f.directory).map(c=>c.state);assert.ok(states.length>=1);assert.ok(!states.includes('completed'));
  const status=await f.service.status('one');assert.ok(status.main.resources.main.unresolved>=1||status.main.resources.main.counted>=1,'the attempt stays counted');
});
test('a new CLI conversation sends a byte-identical system prompt on every call of one input',async t=>{
  // The CLI appends the whole system text as one block; a per-call budget or index change would rewrite the cache every call.
  // Real cache read-back is measured in the pilot c2 arm, not here.
  const systems=[],stdins=[],script=[{name:'read_resources',arguments:{}},{name:'read_resources',arguments:{}},
    null];let step=0;
  const f=host(t,{maxCalls:6,execute:async input=>{
    const file=input.args[input.args.indexOf('--append-system-prompt-file')+1];systems.push(readFileSync(file,'utf8'));stdins.push(input.stdin);
    const call=script[Math.min(step++,script.length-1)];
    return {stdout:stdout(call?{tool_calls:[call]}:{text:'done',tool_calls:[]}),stderr:'',exitCode:0,stopped:false};}});
  await f.service.submit('chat','r1','one','look, then finish');await f.service.waitForIdle();
  assert.equal(f.service.inbox.find('chat','r1').state,'answered');
  assert.equal(systems.length,3);assert.equal(new Set(systems).size,1,'identical system prompt on every call of the input');
  assert.match(systems[0],/<main_request_budget>[^<]*"remainingCalls":6[^<]*<\/main_request_budget>/);
  // Live values still come back through read_resources while the frozen text keeps the input-start count.
  const conversation=JSON.parse(stdins[2]).message.content[0].text;
  const live=[...conversation.matchAll(/\\"remainingCalls\\":(\d+)/g)].map(m=>Number(m[1]));
  assert.ok(live.length&&live.every(n=>n<6),'read_resources results report the live remaining calls: '+live);
  const db=new DatabaseSync(join(f.directory,'main.sqlite'),{readOnly:true});
  try{assert.deepEqual(JSON.parse(db.prepare("SELECT value FROM state WHERE key LIKE 'main-request-budget-policy:%'").get().value),{mode:'input-snapshot-v1'});}finally{db.close();}
  // The next input renders a fresh observation.
  step=script.length-1;await f.service.submit('chat','r2','one','finish');await f.service.waitForIdle();
  assert.equal(systems.length,4);assert.notEqual(systems[3],systems[0]);assert.match(systems[3],/"remainingCalls":3/);
});
test('the grant call cap holds across the CLI gateway',async t=>{
  const f=host(t,{maxCalls:1});
  await f.service.submit('chat','r1','one','first');await f.service.waitForIdle();assert.equal(f.service.inbox.find('chat','r1').state,'answered');
  await f.service.submit('chat','r2','one','second');await f.service.waitForIdle();
  assert.equal(f.runs.length,1,'the second request is refused by the journal before any spawn');assert.equal(f.service.inbox.find('chat','r2').state,'blocked');
});
