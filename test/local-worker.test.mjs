import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {SubscriptionWorker} from '../src/runtime/delegation/subscription-worker.ts';
import {localMainConnection} from '../src/runtime/providers/local-main-connection.ts';
import {LocalWorker} from '../src/runtime/delegation/local-worker.ts';
import {localWorkerTools} from '../src/runtime/delegation/local-worker-tools.ts';

async function fixture(t,{tokens=30,mode='ok',reasoning='xhigh',transform=value=>value}={}){
  const requests=[];let completes=0;const sockets=new Set();
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks));requests.push({path:req.url,body});
    res.setHeader('Content-Type','application/json');
    if(req.url==='/apply-template')return res.end(JSON.stringify({prompt:JSON.stringify(body)}));
    if(req.url==='/tokenize')return res.end(JSON.stringify({tokens:Array(tokens).fill(1)}));
    completes++;
    if(mode==='hang')return;
    if(mode==='http-error'){res.statusCode=500;return res.end('{}');}
    res.end(JSON.stringify(transform({id:'receipt-'+completes,model:'Qwen3.8-27B',choices:[{finish_reason:'stop',message:{role:'assistant',
      content:'{"changes":[],"creates":[]}',...(reasoning==='none'?{}:{reasoning_content:'retained reasoning '+completes})}}],
      usage:{prompt_tokens:30,completion_tokens:10,total_tokens:40,prompt_tokens_details:{cached_tokens:2},completion_tokens_details:{reasoning_tokens:4}}},completes)));
  });
  server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const dir=mkdtempSync(join(tmpdir(),'mira-local-worker-')),file=join(dir,'workers.sqlite');
  const authority=new WorkAuthority(join(dir,'authority.sqlite'));authority.create('work');authority.create('other');authority.create('rt:c');
  authority.bind('rt:c',{workId:'rt:c',revision:1});
  const config={baseUrl:`http://127.0.0.1:${server.address().port}/v1`,model:'Qwen3.8-27B',contextWindow:4096,maxTokens:512,reasoning,sampling:'qwen3.8-official-v1'};
  const connection=localMainConnection(config),grant={id:'local-test',expiresAt:Date.now()+60000,maxCalls:8,timeoutMs:600000,maxConcurrent:1};
  const build=(g=grant,c=connection)=>new LocalWorker(file,authority,g,()=>true,c);
  let worker=build();
  t.after(async()=>{await worker.shutdown();authority.close();for(const s of sockets)s.destroy();await new Promise(r=>server.close(r));rmSync(dir,{recursive:true,force:true});});
  return {requests,authority,connection,grant,file,build,get worker(){return worker;},get completes(){return completes;},
    attempt:(id,extra={})=>({id,binding:{workId:'work',revision:1},model:config.model,thinking:reasoning==='none'?'off':reasoning,prompt:'bounded task',...extra}),
    async reopen(){await worker.shutdown();worker=build();}};
}
test('actual local Models envelope counts full packet, pins reasoning, retains thinking and replays across reopen',async t=>{
  const f=await fixture(t);const result=await f.worker.dispatch(f.attempt('first'));
  assert.equal(result.state,'completed');assert.equal(result.reportedModel,'Qwen3.8-27B');assert.equal(result.usage.totalTokens,40);
  assert.equal(result.usage.cacheRead,2);assert.equal(f.worker.resources().accountQuota,'not-observed');
  await f.worker.dispatch(f.attempt('second',{previousRequestId:'first',prompt:'repair'}));
  const packets=f.requests.filter(r=>r.path==='/v1/chat/completions');const counted=f.requests.filter(r=>r.path==='/apply-template');
  assert.equal(packets.length,2);assert.deepEqual(counted.map(r=>r.body),packets.map(r=>r.body));
  assert.equal(packets[1].body.messages.length,3);assert.equal(packets[1].body.messages[1].reasoning_content,'retained reasoning 1');
  assert.equal(packets[0].body.reasoning_effort,'xhigh');assert.equal(packets[0].body.chat_template_kwargs.preserve_thinking,true);
  assert.equal(packets[0].body.tools,undefined);assert.equal(f.worker.inspect('second').result.usage.totalTokens,80);
  const receipt=f.worker.inspect('second').result.requestContext;
  assert.equal(receipt.messageCount,3);assert.equal(receipt.historyMessageCount,2);assert.equal(receipt.thinkingMessageCount,1);
  assert.equal(receipt.preserveThinking,true);assert.equal(receipt.inputTokens,30);assert.deepEqual(receipt.roles,{user:2,assistant:1});
  assert.equal(receipt.packetHash,createHash('sha256').update(JSON.stringify(packets[1].body)).digest('hex'));
  await f.reopen();await f.worker.dispatch(f.attempt('second',{previousRequestId:'first',prompt:'repair'}));assert.equal(f.completes,2);
  assert.throws(()=>f.worker.launch(f.attempt('second',{prompt:'changed'})),/conflict/);
  assert.throws(()=>f.worker.launch(f.attempt('bad',{thinking:'medium'})),/effort-not-granted/);
  assert.throws(()=>f.worker.launch(f.attempt('cross',{previousRequestId:'second',binding:{workId:'other',revision:1}})),/continuation/);
});
test('capacity failure sends no inference and consumes a counted attempt',async t=>{
  const f=await fixture(t,{tokens:3000});
  const result=await f.worker.dispatch(f.attempt('first'));assert.equal(result.state,'not-started');assert.equal(result.reason,'local-context-capacity-exceeded');
  assert.equal(f.completes,0);assert.equal(f.worker.attempts().length,1);
  assert.equal(f.requests.filter(r=>r.path==='/apply-template').length,1);
});
test('unavailable count fails closed without completing a model request',async t=>{
  const f=await fixture(t,{tokens:0});
  const result=await f.worker.dispatch(f.attempt('first'));assert.equal(result.state,'not-started');
  assert.equal(result.reason,'local-context-counter-unavailable');assert.equal(f.completes,0);
});
test('sent errors hold pool across reopen, including a different grant',async t=>{
  const f=await fixture(t,{mode:'http-error'});assert.equal((await f.worker.dispatch(f.attempt('lost'))).state,'unconfirmed');
  await f.reopen();assert.equal(f.worker.launch(f.attempt('lost')).state,'unconfirmed');
  assert.throws(()=>f.worker.launch(f.attempt('other')),/needs-reconciliation/);
  const another=f.build({...f.grant,id:'another'});try{assert.throws(()=>another.launch(f.attempt('other')),/needs-reconciliation/);}finally{another.close();}
  assert.equal(f.completes,1);
});
test('cancel and timeout retain uncertainty and current revision fences collect',async t=>{
  const f=await fixture(t,{mode:'hang'});f.worker.launch(f.attempt('cancel'));
  while(!f.completes)await new Promise(r=>setTimeout(r,5));
  assert.equal((await f.worker.cancel('cancel',{workId:'work',revision:1})).state,'unconfirmed');
  f.authority.amend('work',1);assert.throws(()=>f.worker.ticket('cancel',{workId:'work',revision:1}),/stale/);
  const g=await fixture(t,{mode:'hang'});
  const result=await g.worker.dispatch(g.attempt('timeout',{timeoutMs:100,timeoutReason:'test bounded deadline'}));
  assert.equal(result.state,'unconfirmed');assert.equal(g.completes,1);
});
test('profile/grant fences are durable; legacy validators stay narrow',async t=>{
  const f=await fixture(t);
  assert.throws(()=>f.build({...f.grant,maxConcurrent:2}),/invalid-local-worker-grant/);
  assert.throws(()=>f.build(f.grant,{...f.connection,configIdentity:'0'.repeat(64)}),/profile-mismatch/);
  const changed=localMainConnection({...f.connection.config,reasoning:'medium'});
  f.build(f.grant,changed).close();
  const legacy={id:'legacy',expiresAt:Date.now()+60000,maxCalls:1,timeoutMs:600000,models:{'gpt-6-sol':'openai-codex'}};
  assert.throws(()=>new SubscriptionWorker(f.file,f.authority,legacy,()=>true,async()=>{}),/invalid-agy-grant/);
  assert.throws(()=>new SubscriptionWorker(f.file,f.authority,{...legacy,timeoutMs:1000,models:{'Qwen3.8-27B':'local-openai'}},()=>true,async()=>{}),/invalid-agy-grant/);
});
test('fixed local 96K/32K profile admits 30-minute grant only; legacy timeout and durable identity remain fenced',async t=>{
  const f=await fixture(t);
  const connection=localMainConnection({...f.connection.config,contextWindow:98304,maxTokens:32768});
  const grant={...f.grant,id:'local-long-output',timeoutMs:1800000};
  const worker=f.build(grant,connection);
  try{
    assert.equal(worker.config.contextWindow,98304);assert.equal(worker.config.maxTokens,32768);
    assert.equal(worker.resources().maximumTimeoutMs,1800000);assert.equal(worker.resources().maxConcurrent,1);
    assert.equal(worker.attempts().length,0);assert.equal(f.completes,0);
    assert.throws(()=>f.build({...grant,timeoutMs:1800001},connection),/invalid-agy-grant/);
  }finally{worker.close();}
  const reopened=f.build(grant,connection);reopened.close();assert.equal(f.completes,0);
  const legacy={id:'legacy-long-timeout',expiresAt:Date.now()+60000,maxCalls:1,models:{'gpt-6-sol':'openai-codex'}};
  const old=new SubscriptionWorker(f.file,f.authority,{...legacy,timeoutMs:180000},()=>true,async()=>{});old.close();
  for(const timeoutMs of [180001,1800000])assert.throws(()=>new SubscriptionWorker(f.file,f.authority,{...legacy,timeoutMs},()=>true,async()=>{}),/invalid-agy-grant/);
});
test('local tools freeze sources in distinct namespace and fixed effort',async t=>{
  const f=await fixture(t,{reasoning:'none'});const packets=new Map();let reads=0;
  const content='source text';const {createHash}=await import('node:crypto');const hash=createHash('sha256').update(content).digest('hex');
  const extension=localWorkerTools({runtimeId:'rt',authority:f.authority,worker:f.worker,subPolicy:'read-only',
    sourceJournal:{get:k=>packets.get(k),claim:(k,v)=>{if(packets.has(k))return false;packets.set(k,v);return true;}},
    readWorkspaceFile:path=>{reads++;return {path,content,hash};}});
  const tools=extension.tools;assert.deepEqual(tools.map(t=>t.name),['start_local','collect_local','cancel_local']);
  const args={brief:'candidate',files:['a.ts']},api={conversationId:'c',taskId:'task'};
  const receipt=await tools[0].execute(args,api,{});const id=JSON.parse(receipt.output[0].text).requestId;
  await f.worker.collect(id,{workId:'rt:c',revision:1},1000);await tools[0].execute(args,api,{});
  assert.equal(reads,1);assert.equal(f.completes,1);assert.equal([...packets.keys()][0],`local-source-packet:rt:${id}`);
  assert.equal(f.requests.find(r=>r.path==='/v1/chat/completions').body.chat_template_kwargs.enable_thinking,false);
});

for(const text of [null,'partial candidate'])test(`confirmed length stop (${text===null?'thinking only':'partial text'}) is counted failed, releases pool and never resends`,async t=>{
  const f=await fixture(t,{transform:(v,n)=>{
    if(n===1){v.choices[0].finish_reason='length';v.choices[0].message.content=text;}return v;
  }});
  const result=await f.worker.dispatch(f.attempt('truncated'));
  assert.equal(result.state,'failed');assert.equal(result.reason,'local-worker-output-truncated');assert.equal(result.reportedModel,'Qwen3.8-27B');
  assert.equal(result.response,text??'');assert.equal(result.usage.totalTokens,40);assert.equal(result.history.length,2);
  assert.equal(result.history[1].content[0].type,'thinking');assert.equal(result.requestContext.inputTokens,30);
  assert.equal(f.worker.resources().totalHeld,0);assert.equal(f.worker.resources().pools['local-openai'].held,0);
  assert.equal(f.worker.resources().counted,1);assert.equal(f.worker.usageRecords('work','local-openai')[0].state,'failed');
  assert.deepEqual(await f.worker.dispatch(f.attempt('truncated')),result);assert.equal(f.completes,1);
  await f.reopen();assert.deepEqual(await f.worker.dispatch(f.attempt('truncated')),result);assert.equal(f.worker.launch(f.attempt('truncated')).state,'failed');
  assert.equal(f.completes,1);assert.equal(f.worker.resources().totalHeld,0);
  assert.throws(()=>f.worker.launch(f.attempt('continuation',{previousRequestId:'truncated'})),/invalid-agy-continuation/);
  assert.equal((await f.worker.dispatch(f.attempt('fresh',{prompt:'fresh explicitly approved bounded request'}))).state,'completed');
  assert.equal(f.completes,2);assert.equal(f.requests.filter(r=>r.path==='/v1/chat/completions')[1].body.messages.length,1);
  assert.equal(f.worker.resources().counted,2);
});

for(const defect of ['identity','missing-usage','invalid-usage'])test(`length with ${defect} remains uncertain and holds pool after reopen`,async t=>{
  const f=await fixture(t,{transform:v=>{v.choices[0].finish_reason='length';v.choices[0].message.content=null;
    if(defect==='identity')v.model='other-model';else if(defect==='missing-usage')delete v.usage;else v.usage.total_tokens=999;return v;}});
  assert.equal((await f.worker.dispatch(f.attempt('unknown'))).state,'unconfirmed');assert.equal(f.worker.resources().totalHeld,1);
  await f.reopen();assert.throws(()=>f.worker.launch(f.attempt('fresh')),/needs-reconciliation/);assert.equal(f.completes,1);
});

test('local source tooling refuses a failed length parent without successor inference',async t=>{
  const f=await fixture(t,{transform:v=>{v.choices[0].finish_reason='length';return v;}});const packets=new Map();
  const extension=localWorkerTools({runtimeId:'rt',authority:f.authority,worker:f.worker,subPolicy:'read-only',
    sourceJournal:{get:k=>packets.get(k),claim:(k,v)=>{if(packets.has(k))return false;packets.set(k,v);return true;}}});
  const start=extension.tools[0];const receipt=await start.execute({brief:'first'}, {conversationId:'c',taskId:'first'},{});
  const id=JSON.parse(receipt.output[0].text).requestId;assert.equal((await f.worker.collect(id,{workId:'rt:c',revision:1},1000)).state,'failed');
  await assert.rejects(start.execute({brief:'follow incomplete',previousRequestId:id},{conversationId:'c',taskId:'second'},{}),/invalid-local-source-parent/);
  assert.equal(f.completes,1);assert.equal(f.worker.attempts().length,1);
});

test('legacy lifecycle cannot release uncertain usage using the local failed state',async t=>{
  const f=await fixture(t);const worker=new SubscriptionWorker(f.file,f.authority,{id:'legacy-failed',expiresAt:Date.now()+60000,maxCalls:2,
    timeoutMs:1000,models:{'gpt-6-sol':'openai-codex'}},()=>true,async()=>({state:'failed',reason:'local-worker-output-truncated',wallMs:1,stdout:'',stderr:'',exitCode:null}));
  try{const attempt={id:'legacy-failed-call',binding:{workId:'work',revision:1},model:'gpt-6-sol',prompt:'task'};
    assert.equal((await worker.dispatch(attempt)).state,'unconfirmed');assert.equal(worker.resources().totalHeld,1);
    assert.throws(()=>worker.launch({...attempt,id:'legacy-fresh'}),/needs-reconciliation/);
  }finally{worker.close();}
});
