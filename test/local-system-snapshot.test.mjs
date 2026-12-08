import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {localMainConnection} from '../src/runtime/providers/local-main-connection.ts';
import {openMain} from '../src/runtime/main/main.ts';
import {resolveBudgetPolicy} from '../src/runtime/usage/main-request-budget.ts';

// Local Main folds all sections into the leading system block, so anything that changes per request
// there re-prefills the whole history. These tests pin that the block is identical within one input.
const base={model:'Qwen3.8-27B',contextWindow:32768,maxTokens:4096,reasoning:'none'};
const send=(res,value)=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(value));};
const call=(id,name,args)=>({model:base.model,usage:{prompt_tokens:100,completion_tokens:12,total_tokens:112},choices:[{
  finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[{id,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]});
const policyKey='main-request-budget-policy:conversation:snap:1';

async function fixture(t,script,{tokens=()=>100,maxCalls=12}={}){
  const generations=[];let step=0;
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if(req.url==='/apply-template')return send(res,{prompt:JSON.stringify(body)});
    if(req.url==='/tokenize')return send(res,{tokens:Array(tokens(generations.length)).fill(1)});
    generations.push(body);return send(res,script(step++));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const directory=mkdtempSync(join(tmpdir(),'mira-local-snapshot-'));
  const workspace=join(directory,'workspace');mkdirSync(workspace);
  for(const file of ['a.txt','b.txt'])writeFileSync(join(workspace,file),file+' body\n');
  const connection=localMainConnection({...base,baseUrl:`http://127.0.0.1:${server.address().port}/v1`});
  const options={directory,workId:'snap',models:connection.models,authorize:connection.authorize,
    localContextCounter:connection.localContextCounter,connectionProfile:connection.configIdentity,thinking:connection.config.reasoning,sources:[],
    grant:{id:'snap',provider:'local-openai',model:base.model,maxCalls,expiresAt:Date.now()+60000},
    workspace:{root:workspace,files:['a.txt','b.txt'],writablePaths:['a.txt'],execution:'trusted-local',
      checks:[{id:'check',description:'fixture',executable:process.execPath,args:['-e','process.exit(0)'],timeoutMs:1000}]}};
  let main;
  t.after(async()=>{await main?.close();server.closeAllConnections();await new Promise(r=>server.close(r));rmSync(directory,{recursive:true,force:true});});
  return {generations,directory,async open(){main=await openMain(options);return main;},async close(){await main?.close();main=undefined;}};
}
const saved=(directory,key)=>{const db=new DatabaseSync(join(directory,'main.sqlite'));try{
  return db.prepare('SELECT value FROM state WHERE key=?').get(key)?.value;}finally{db.close();}};
const finish=()=>({model:base.model,usage:{prompt_tokens:100,completion_tokens:12,total_tokens:112},choices:[{finish_reason:'stop',message:{role:'assistant',content:'完成'}}]});

test('new local Main keeps the leading system block and tools identical within an input',async t=>{
  // Input one: three tool rounds then finish. Input two: finish at once.
  const f=await fixture(t,step=>[call('r1','read_files',{paths:['a.txt']}),call('r2','read_resources',{}),
    call('r3','read_files',{paths:['b.txt']}),finish('f1'),finish('f2')][step]);
  const main=await f.open();
  assert.equal((await main.run('one','Read a and b, then finish.')).state,'answered');
  assert.equal(JSON.parse(saved(f.directory,policyKey)).mode,'input-snapshot-v1');
  const first=f.generations.slice(0,4);assert.equal(first.length,4);
  for(const body of first.slice(1)){
    assert.deepEqual(body.messages[0],first[0].messages[0]);
    assert.deepEqual(body.tools,first[0].tools);
  }
  const system=first[0].messages[0].content;
  assert.match(system,/<main_request_budget>[\s\S]*"remainingCalls":12[\s\S]*<\/main_request_budget>/);
  assert.match(system,/"planningThresholdReached":false/);assert.doesNotMatch(system,/observedAt|measuredAt/);
  // The live measurement stays available through read_resources.
  const resources=first[2].messages.find(m=>m.role==='tool'&&m.tool_call_id==='r2');
  assert.match(resources.content,/"context":\{"lastMeasuredInput":\d+,"hardInputCap":\d+\}/);
  assert.equal((await main.run('two','Finish.')).state,'answered');
  const second=f.generations[4].messages[0].content;
  assert.notEqual(second,system);assert.match(second,/"remainingCalls":8/);
});

test('frozen sections are stored durably under the input that first rendered them',async t=>{
  // A restart inside an input reads these records instead of re-rendering; the resume path itself is not exercised here.
  const f=await fixture(t,step=>step===0?call('r1','read_files',{paths:['a.txt']}):finish('f'+step));
  const main=await f.open();
  assert.equal((await main.run('one','Read a, then finish.')).state,'answered');
  const index=JSON.parse(saved(f.directory,'input-section:conversation:snap:1:one:context-index')).value;
  const system=f.generations[0].messages[0].content;
  assert.ok(system.includes('<context_index>\n'+index+'\n</context_index>'));
  assert.equal(new Set(f.generations.map(g=>JSON.stringify(g.messages[0]))).size,1);
});

test('a grant with no call ceiling keeps the leading block identical across inputs, so the prompt prefix is reused',async t=>{
  // Measured 2026-11-29 on the daily profile: a per-turn counter at byte 94 made every turn re-read the whole prompt.
  const f=await fixture(t,step=>finish('f'+step),{maxCalls:Number.MAX_SAFE_INTEGER});
  const main=await f.open();
  assert.equal((await main.run('one','Finish.')).state,'answered');
  assert.equal((await main.run('two','Finish again.')).state,'answered');
  assert.equal(f.generations.length,2);
  assert.deepEqual(f.generations[1].messages[0],f.generations[0].messages[0]);
  assert.deepEqual(f.generations[1].tools,f.generations[0].tools);
  assert.doesNotMatch(f.generations[0].messages[0].content,/remainingCalls|inputTokensAtStart/);
});

test('budget policy: local and claude-cli pin snapshot only for new conversations; other providers cannot continue a pinned one',()=>{
  const store=new Map(),journal={get:k=>store.get(k),fixed:(k,v)=>store.set(k,v)};
  assert.equal(resolveBudgetPolicy({journal,conversationKey:'old',newConversation:false,provider:'local-openai'}),'legacy');
  assert.equal(store.size,0);
  assert.equal(resolveBudgetPolicy({journal,conversationKey:'new',newConversation:true,provider:'local-openai'}),'input-snapshot-v1');
  assert.deepEqual(store.get('main-request-budget-policy:new'),{mode:'input-snapshot-v1'});
  assert.equal(resolveBudgetPolicy({journal,conversationKey:'new',newConversation:false,provider:'local-openai'}),'input-snapshot-v1');
  assert.equal(resolveBudgetPolicy({journal,conversationKey:'new',newConversation:false,provider:'anthropic',
    model:{compat:{supportsMidConvoSystemMessages:true,supportsMidConvoToolChanges:true}}}),'legacy');
  // The Claude CLI gateway also folds sections into one appended block; agy-cli is not covered (no cache evidence).
  assert.equal(resolveBudgetPolicy({journal,conversationKey:'cli',newConversation:true,provider:'claude-cli'}),'input-snapshot-v1');
  assert.equal(resolveBudgetPolicy({journal,conversationKey:'cli-old',newConversation:false,provider:'claude-cli'}),'legacy');
  assert.equal(store.has('main-request-budget-policy:cli-old'),false,'an existing legacy conversation is not re-pinned');
  assert.equal(resolveBudgetPolicy({journal,conversationKey:'agy',newConversation:true,provider:'agy-cli'}),'legacy');
  // Main switches inside one work revision share the conversation key.
  assert.equal(resolveBudgetPolicy({journal,conversationKey:'new',newConversation:false,provider:'claude-cli'}),'input-snapshot-v1','claude-cli continues a local-pinned conversation');
  for(const [provider,model] of [['agy-cli'],['openai-codex',{compat:{supportsMidConvoSystemMessages:true,supportsAdditionalTools:true}}],
    ['anthropic',{compat:{supportsMidConvoSystemMessages:true,supportsMidConvoToolChanges:true}}]])
    assert.equal(resolveBudgetPolicy({journal,conversationKey:'cli',newConversation:false,provider,model}),'legacy','a switch to '+provider+' continues the conversation');
  assert.equal(resolveBudgetPolicy({journal,conversationKey:'cli',newConversation:false,provider:'local-openai'}),'input-snapshot-v1','switching back restores the saved mode');
});

test('planning threshold is a latch that changes the frozen block once per input',async t=>{
  // Window 32768, output 4096: hard cap 27648, planning threshold 21504. The count for request 2 crosses it; request 3 is the first render to see it.
  const f=await fixture(t,step=>[call('r1','read_files',{paths:['a.txt']}),call('r2','read_files',{paths:['b.txt']}),
    call('r3','read_resources',{}),finish('f1')][step],{tokens:done=>done>=1?22000:100});
  const main=await f.open();
  assert.equal((await main.run('one','Read a and b, then finish.')).state,'answered');
  const systems=f.generations.map(g=>g.messages[0].content);assert.equal(systems.length,4);
  assert.equal(systems[0],systems[1]);assert.equal(systems[2],systems[3]);assert.notEqual(systems[1],systems[2]);
  assert.match(systems[1],/"planningThresholdReached":false/);assert.match(systems[2],/"planningThresholdReached":true/);
  assert.equal(new Set(f.generations.map(g=>JSON.stringify(g.tools))).size,1);
});
