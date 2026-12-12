import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {normalizeContext} from '@earendil-works/pi-ai';
import {Type} from 'typebox';
import {localMainConnection,localMainPacket} from '../src/runtime/providers/local-main-connection.ts';
import {localContextBudget,checkLocalContextCapacity} from '../src/runtime/providers/local-context-budget.ts';
import {openMain} from '../src/runtime/main/main.ts';
import {loadMainHost} from '../src/runtime/host/main-host.mjs';

const base={model:'Qwen3.8-27B',contextWindow:65536,maxTokens:4096,reasoning:'none'};
const context={systemPrompt:'Private system 原文🙂\r\n',messages:[{role:'user',content:'Private user question',timestamp:1}],
  tools:[{name:'echo',description:'Echo 私密 schema description',parameters:Type.Object({text:Type.String()})}]};
const send=(res,value,status=200)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));};
const finish=res=>send(res,{model:base.model,usage:{prompt_tokens:100,completion_tokens:12,total_tokens:112},choices:[{
  finish_reason:'stop',message:{role:'assistant',content:'完成'}}]});
async function fixture(t,{profile={},tokens=100,handler}={}){
  const packets=[];let tokenCount=tokens;
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const p={url:req.url,headers:req.headers,body:JSON.parse(Buffer.concat(chunks).toString('utf8'))};packets.push(p);
    if(handler)return handler(p,res);
    if(p.url==='/apply-template')return send(res,{prompt:JSON.stringify({messages:p.body.messages,tools:p.body.tools,
      template:p.body.chat_template_kwargs})});
    if(p.url==='/tokenize')return send(res,{tokens:Array(tokenCount).fill(1)});
    if(p.url==='/v1/chat/completions')return finish(res);
    send(res,{error:'unexpected'},404);
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const directory=mkdtempSync(join(tmpdir(),'mira-local-capacity-'));
  const connection=localMainConnection({...base,...profile,baseUrl:`http://127.0.0.1:${server.address().port}/v1`});
  const options={directory,workId:'capacity',models:connection.models,authorize:connection.authorize,
    localContextCounter:connection.localContextCounter,connectionProfile:connection.configIdentity,thinking:connection.config.reasoning,sources:[],
    grant:{id:'capacity',provider:'local-openai',model:base.model,maxCalls:4,expiresAt:Date.now()+60000}};
  let main;
  t.after(async()=>{await main?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));rmSync(directory,{recursive:true,force:true});});
  return {connection,options,packets,directory,set tokens(n){tokenCount=n;},get main(){return main;},
    async open(overrides={}){main=await openMain({...options,...overrides});return main;},
    async close(){await main?.close();main=undefined;}};
}
function saved(directory,key){const db=new DatabaseSync(join(directory,'main.sqlite'));try{
  return db.prepare('SELECT value FROM state WHERE key=?').get(key)?.value;
}finally{db.close();}}
const policyKey='context-projection-policy:conversation:capacity:1';

test('budget uses actual output reserve and total context window',()=>{
  const identity='a'.repeat(64);
  assert.deepEqual(localContextBudget(65536,4096,identity),{serializer:'local-main-packet-1',connectionProfile:identity,
    contextWindow:65536,maxTokens:4096,templateSafetyTokens:1024,targetInputTokens:49152,hardInputCap:60416});
  assert.equal(localContextBudget(32768,4096,identity).targetInputTokens,24576);
  assert.equal(localContextBudget(32768,4096,identity).hardInputCap,27648);
  assert.equal(localContextBudget(65536,16384,identity).targetInputTokens,48128);
  assert.equal(localContextBudget(65536,16384,identity).hardInputCap,48128);
  assert.throws(()=>localContextBudget(1024,1,identity),/invalid/);
});

test('sampling is counted with the submitted packet and cannot change an existing work profile',async t=>{
  const f=await fixture(t,{profile:{sampling:'qwen3.8-official-v1'}});await f.open();
  assert.equal((await f.main.run('official','回答問題')).state,'answered');
  assert.deepEqual(f.packets.map(p=>p.url),['/apply-template','/tokenize','/v1/chat/completions']);
  assert.deepEqual(f.packets[0].body,f.packets[2].body);
  assert.equal(f.packets[0].body.min_p,0);assert.equal(f.packets[0].body.presence_penalty,1.5);
  const policy=saved(f.directory,policyKey);await f.close();await f.open();
  assert.equal((await f.main.run('official','回答問題')).state,'answered');assert.equal(f.packets.length,3);
  await f.close();
  const legacy=localMainConnection({...f.connection.config,sampling:undefined});
  
  assert.equal(saved(f.directory,policyKey),policy);assert.equal(f.packets.length,3);
});

test('xhigh Main counts and submits the same native effort, and replay adds no request',async t=>{
  const f=await fixture(t,{profile:{reasoning:'xhigh',sampling:'qwen3.8-official-v1'}});await f.open();
  assert.equal((await f.main.run('xhigh','完成這個工作')).state,'answered');
  assert.equal(f.packets[0].body.reasoning_effort,'xhigh');assert.equal(f.packets[0].body.min_p,0);
  assert.deepEqual(f.packets.map(p=>p.url),['/apply-template','/tokenize','/v1/chat/completions']);
  assert.deepEqual(f.packets[0].body,f.packets[2].body);await f.close();await f.open();
  assert.equal((await f.main.run('xhigh','完成這個工作')).state,'answered');assert.equal(f.packets.length,3);
});

test('xhigh counting cannot be paired with medium Main',async t=>{
  const f=await fixture(t,{profile:{reasoning:'xhigh',sampling:'qwen3.8-official-v1'}});
  await assert.rejects(f.open({thinking:'medium'}),/local-context-budget-model-profile-mismatch/);assert.equal(f.packets.length,0);
});

test('xhigh counting rejects an ambiguous native effort map before transport',async t=>{
  const f=await fixture(t,{profile:{reasoning:'xhigh',sampling:'qwen3.8-official-v1'}});
  const native=f.connection.models.getModel('local-openai',base.model),models=new Proxy(f.connection.models,{get(target,key){
    if(key==='getModel')return (provider,id)=>provider==='local-openai'&&id===base.model?{...native,thinkingLevelMap:{medium:'medium',xhigh:'xhigh'}}:target.getModel(provider,id);
    const v=Reflect.get(target,key);return typeof v==='function'?v.bind(target):v;
  }});
  await assert.rejects(f.open({models}),/local-context-budget-model-profile-mismatch/);assert.equal(f.packets.length,0);
});

test('omitting Main effort cannot make an ambiguous local map match undefined',async t=>{
  const f=await fixture(t,{profile:{reasoning:'xhigh',sampling:'qwen3.8-official-v1'}});
  const native=f.connection.models.getModel('local-openai',base.model),models=new Proxy(f.connection.models,{get(target,key){
    if(key==='getModel')return (provider,id)=>provider==='local-openai'&&id===base.model?{...native,thinkingLevelMap:{medium:'medium',high:'high',xhigh:'xhigh'}}:target.getModel(provider,id);
    const v=Reflect.get(target,key);return typeof v==='function'?v.bind(target):v;
  }});
  await assert.rejects(f.open({models,thinking:undefined}),/local-context-budget-model-profile-mismatch/);assert.equal(f.packets.length,0);
});
test('counter renders same actual packet including system, tools, calls/results and tokenizes all rendered text',async t=>{
  const f=await fixture(t,{tokens:123});
  const messages=[...context.messages,{role:'assistant',content:[{type:'toolCall',id:'c1',name:'echo',arguments:{text:'原文'}}],timestamp:2},
    {role:'toolResult',toolCallId:'c1',toolName:'echo',content:[{type:'text',text:'Exact 🙂\r\nresult'}],isError:false,timestamp:3}];
  const ctx={...context,messages},original=structuredClone(ctx);
  const capacity=await checkLocalContextCapacity(f.connection.localContextCounter,ctx);
  const model=f.connection.models.getModel('local-openai',base.model);
  assert.equal((await f.connection.models.completeSimple(model,ctx,{...await f.connection.authorize(),reasoning:'none',maxRetries:0})).stopReason,'stop');
  assert.deepEqual(f.packets.map(p=>p.url),['/apply-template','/tokenize','/v1/chat/completions']);
  assert.deepEqual(f.packets[0].body,localMainPacket(f.connection.config,normalizeContext(ctx)));
  assert.deepEqual(f.packets[0].body,f.packets[2].body);
  assert.equal(f.packets[0].body.messages[0].content,context.systemPrompt);
  assert.equal(f.packets[0].body.tools[0].function.description,context.tools[0].description);
  assert.deepEqual(f.packets[1].body,{content:JSON.stringify({messages:f.packets[0].body.messages,tools:f.packets[0].body.tools,
    template:f.packets[0].body.chat_template_kwargs}),add_special:true,parse_special:true,with_pieces:false});
  assert.equal(capacity.inputTokens,123);assert.equal(capacity.state,'within-target');assert.equal(capacity.extraInferenceCalls,0);
  assert.doesNotMatch(JSON.stringify(capacity),/Private|原文|schema description/);
  for(const p of f.packets)assert.equal(p.headers.authorization,undefined);
  assert.deepEqual(ctx,original);
});
test('counter errors, unsupported tools, malformed templates/tokens and redirects fail without retry or inference',async t=>{
  for(const failure of ['tools','template','tokens','redirect','http']){
    const f=await fixture(t,{handler:(p,res)=>{
      if(failure==='redirect'){res.writeHead(307,{location:'http://127.0.0.1:1/tokenize'});return res.end();}
      if(failure==='http')return send(res,{error:'unavailable'},503);
      if(failure==='tools')return send(res,{error:'tools param requires --jinja flag'},500);
      if(p.url==='/apply-template')return send(res,{prompt:failure==='template'?[]:'rendered'});
      return send(res,{tokens:[1,'bad']});
    }});
    await assert.rejects(checkLocalContextCapacity(f.connection.localContextCounter,context),error=>{
      assert.equal(error.message,'local-context-counter-unavailable');assert.equal(error.capacity.inputTokens,null);return true;
    });
    assert.deepEqual(f.packets.map(p=>p.url),failure==='tokens'?['/apply-template','/tokenize']:['/apply-template']);
  }
});
test('Main hard capacity rejection settles clearly before reservation, preserves history and can reopen', {timeout:8000},async t=>{
  const f=await fixture(t,{profile:{contextWindow:32768},tokens:27649});await f.open();
  const result=await f.main.run('too-large','必要原文🙂\r\n不可截斷');
  assert.equal(result.state,'blocked');assert.match(result.message,/太長.*27649.*27648.*分成幾段/);
  assert.equal(f.main.status().calls.length,0);assert.equal(f.main.status().resources.main.remainingCalls,4);
  assert.deepEqual(f.packets.map(p=>p.url),['/apply-template','/tokenize']);
  const stats=f.main.status().contextProjection.stats;assert.equal(stats.capacity.state,'blocked');assert.equal(stats.capacity.extraInferenceCalls,0);
  const policy=JSON.parse(saved(f.directory,policyKey));assert.equal(policy.schema,5);assert.equal(policy.strategy,'turn-boundary-pressure-v1');
  assert.equal(policy.budget.serializer,'local-main-packet-1');assert.equal(policy.budget.hardInputCap,27648);
  assert.doesNotMatch(JSON.stringify(policy),/count|function|必要原文/);
  assert.ok(f.packets[0].body.messages.some(m=>m.content?.includes('必要原文🙂\r\n不可截斷')));
  await f.close();await f.open();assert.deepEqual(await f.main.run('too-large','必要原文🙂\r\n不可截斷'),result);
  assert.equal(f.packets.length,2);assert.equal(saved(f.directory,policyKey),JSON.stringify(policy));
  f.tokens=100;await f.main.amend();await f.close();await f.open();
  assert.equal((await f.main.run('recovered','縮小必要來源後繼續')).state,'answered');
  assert.equal(f.main.status().calls.length,1);
});
test('target is warning only; Main counter and generation packets match, reload keeps policy',async t=>{
  const f=await fixture(t,{profile:{contextWindow:32768},tokens:26000});
  const timeouts=[];
  const models=new Proxy(f.options.models,{get(target,key){
    if(key==='streamSimple')return (model,context,options)=>{timeouts.push(options.timeoutMs);return target.streamSimple(model,context,options);};
    const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
  }});
  await f.open({models});
  assert.equal((await f.main.run('warning','回答問題')).state,'answered');
  assert.deepEqual(timeouts,[120000]);
  assert.deepEqual(f.packets.map(p=>p.url),['/apply-template','/tokenize','/v1/chat/completions']);
  assert.deepEqual(f.packets[0].body,f.packets[2].body);
  assert.equal(f.main.status().contextProjection.stats.capacity.state,'above-target');
  assert.equal(f.main.status().calls.length,1);
  const policy=saved(f.directory,policyKey);await f.close();await f.open();assert.equal(saved(f.directory,policyKey),policy);
  assert.equal((await f.main.run('warning','回答問題')).state,'answered');assert.equal(f.packets.length,3);
  await f.close();
  const wrong={...f.connection.localContextCounter,budget:localContextBudget(32768,256,f.connection.configIdentity)};
  await assert.rejects(f.open({localContextCounter:wrong}),/budget-.*profile-mismatch/);assert.equal(saved(f.directory,policyKey),policy);
  assert.equal(saved(f.directory,policyKey),policy);
});
for(const [schema,selection] of [[2,'fixed'],[3,'full'],[3,'recent3'],[3,'recent1']])test(`Main schema ${schema} ${selection} sends exactly the selected counted packet and preserves pinned policy`,async t=>{
  let generations=0;
  const files=['a.txt','b.txt','c.txt','d.txt'];
  const f=await fixture(t,{profile:{contextWindow:32768},handler:(p,res)=>{
    if(p.url==='/apply-template')return send(res,{prompt:JSON.stringify(p.body)});
    if(p.url==='/tokenize'){
      const packet=JSON.parse(p.body.content),tools=packet.messages.filter(m=>m.role==='tool');
      const refs=tools.filter(m=>m.content.includes('"kind":"earlier-tool-output"')).length;
      const count=tools.length>=4&&selection.startsWith('recent')?(refs===0?32000:refs===1?(selection==='recent3'?24000:28000):24000):100;
      return send(res,{tokens:Array(count).fill(1)});
    }
    const file=files[generations++];if(!file)return finish(res);
    return send(res,{model:base.model,usage:{prompt_tokens:100,completion_tokens:12,total_tokens:112},choices:[{
      finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[{id:'read-'+generations,type:'function',
        function:{name:'read_files',arguments:JSON.stringify({paths:[file],maxLines:200})}}]}}]});
  }});
  const workspace=join(f.directory,'workspace');mkdirSync(workspace);
  for(const [i,file] of files.entries())writeFileSync(join(workspace,file),(`NEEDED_${i}_BODY exact Unicode🙂\r\n`).repeat(200));
  const overrides={grant:{...f.options.grant,maxCalls:6},workspace:{root:workspace,files,writablePaths:files,execution:'trusted-local',
    checks:[{id:'check',description:'fixture',executable:process.execPath,args:['-e','process.exit(0)'],timeoutMs:1000}]}};
  await f.open(overrides);await f.close();
  if(schema===2){
    const db=new DatabaseSync(join(f.directory,'main.sqlite'));try{
      db.prepare('UPDATE state SET value=? WHERE key=?').run(JSON.stringify({schema:2,recentGroups:1,budget:f.connection.localContextCounter.budget}),policyKey);
    }finally{db.close();}
  }
  const policy=saved(f.directory,policyKey);await f.open(overrides);
  assert.equal((await f.main.run('read-files','Read the four files without editing, then finish.')).state,'answered');
  assert.equal(generations,5);assert.equal(f.main.status().calls.length,5);
  let counted;
  for(const packet of f.packets){
    if(packet.url==='/apply-template')counted=packet.body;
    if(packet.url==='/v1/chat/completions')assert.deepEqual(counted,packet.body);
  }
  const final=f.packets.at(-1).body,stats=f.main.status().contextProjection.stats;
  if(schema===3&&selection==='full'){
    for(let i=0;i<4;i++)assert.match(JSON.stringify(final),new RegExp(`NEEDED_${i}_BODY`));
    assert.equal(stats.archivedOutputs,0);assert.equal(stats.pressure.selectedProjection,'full');
    assert.equal(stats.pressure.counterPreparations,1);assert.equal(stats.pressure.fullInputTokens,100);
  }else if(schema===2){
    assert.doesNotMatch(JSON.stringify(final),/NEEDED_0_BODY/);assert.ok(stats.archivedOutputs>=1);assert.equal(stats.pressure,undefined);
  }else{
    assert.equal(stats.pressure.selectedProjection,selection);assert.equal(stats.pressure.fullInputTokens,32000);
    assert.equal(stats.pressure.counterPreparations,selection==='recent3'?2:3);
    assert.equal(stats.archivedOutputs,selection==='recent3'?1:3);
    assert.doesNotMatch(JSON.stringify(final),/NEEDED_0_BODY/);assert.match(JSON.stringify(final),/NEEDED_3_BODY/);
  }
  await f.close();await f.open(overrides);assert.equal(saved(f.directory,policyKey),policy);
  const before=f.packets.length;assert.equal((await f.main.run('read-files','Read the four files without editing, then finish.')).state,'answered');
  assert.equal(f.packets.length,before);
});
test('fixed medium Main counts every actual packet including thinking/tool history without a late phase preface',async t=>{
  let generations=0;
  const f=await fixture(t,{profile:{reasoning:'medium',maxTokens:16384},handler:(p,res)=>{
    if(p.url==='/apply-template')return send(res,{prompt:JSON.stringify(p.body)});
    if(p.url==='/tokenize')return send(res,{tokens:Array(100).fill(1)});
    if(generations++===0)return send(res,{model:base.model,usage:{prompt_tokens:100,completion_tokens:12,total_tokens:112,
      completion_tokens_details:{reasoning_tokens:5}},choices:[{finish_reason:'tool_calls',message:{role:'assistant',
      content:null,reasoning_content:'需要先檢查資源🙂\r\n，再回答。',tool_calls:[{id:'resources-1',type:'function',
        function:{name:'read_resources',arguments:'{}'}}]}}]});
    return finish(res);
  }});
  const timeouts=[];
  const models=new Proxy(f.options.models,{get(target,key){
    if(key==='streamSimple')return (model,context,options)=>{timeouts.push(options.timeoutMs);return target.streamSimple(model,context,options);};
    const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
  }});
  await f.open({models});
  assert.equal((await f.main.run('thinking','先檢查資源，再回答')).state,'answered');
  assert.equal(generations,2);assert.equal(f.main.status().calls.length,2);
  assert.deepEqual(timeouts,[600000,600000]);
  assert.deepEqual(f.packets.map(p=>p.url),['/apply-template','/tokenize','/v1/chat/completions',
    '/apply-template','/tokenize','/v1/chat/completions']);
  for(const offset of [0,3]){
    const apply=f.packets[offset].body,generation=f.packets[offset+2].body;
    assert.deepEqual(apply,generation);assert.equal(apply.max_tokens,16384);
    assert.equal(apply.chat_template_kwargs.enable_thinking,true);
    assert.equal(apply.tools.some(t=>t.function.name==='prepare_next_phase'),false);
    assert.equal(apply.messages.some(m=>m.role==='system'&&m.content?.includes('Main execution preface for this request only')),false);
  }
  assert.ok(f.packets[3].body.messages.some(m=>m.role==='assistant'&&m.reasoning_content==='需要先檢查資源🙂\r\n，再回答。'));
  assert.equal(JSON.parse(saved(f.directory,policyKey)).budget.hardInputCap,48128);
});
test('new fixed medium Main rejects high or missing thinking before any counter or model call',async t=>{
  for(const thinking of ['high',undefined]){
    const f=await fixture(t,{profile:{reasoning:'medium',maxTokens:16384}});
    await assert.rejects(f.open({thinking}),/local-context-budget-model-profile-mismatch/);
    assert.equal(f.packets.length,0);assert.equal(saved(f.directory,policyKey),undefined);
    const db=new DatabaseSync(join(f.directory,'main.sqlite'));try{
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM calls').get().count,0);
    }finally{db.close();}
  }
});
test('counter unavailable settles Main with zero generation and zero calls', {timeout:8000},async t=>{
  const f=await fixture(t,{handler:(_p,res)=>send(res,{error:'tool template unavailable'},500)});await f.open();
  const result=await f.main.run('unavailable','請回答');assert.equal(result.state,'blocked');assert.match(result.message,/長度計算沒有回應/);
  assert.equal(f.main.status().calls.length,0);assert.equal(f.packets.length,1);
  assert.equal(f.main.status().contextProjection.stats.capacity.state,'unavailable');
});
test('immutable schema 1 and no-policy legacy conversations never call a supplied counter',async t=>{
  for(const legacy of ['schema1','no-policy']){
    const f=await fixture(t);await f.open({localContextCounter:undefined});
    const initial=await f.main.run('legacy','初始問題');assert.equal(initial.state,'answered');await f.close();
    if(legacy==='no-policy'){
      const db=new DatabaseSync(join(f.directory,'main.sqlite'));try{db.prepare('DELETE FROM state WHERE key=?').run(policyKey);}finally{db.close();}
    }
    const policy=saved(f.directory,policyKey),before=f.packets.length;
    await f.open({localContextCounter:{get budget(){throw Error('legacy-read-counter');},count(){throw Error('legacy-counter-called');}}});
    assert.equal((await f.main.run('second','第二問題')).state,'answered');
    assert.equal(f.packets.length,before+1);assert.equal(f.packets.at(-1).url,'/v1/chat/completions');
    assert.equal(saved(f.directory,policyKey),policy);
  }
});
test('loadMainHost injects a passive counter outside JSON profile',async t=>{
  const f=await fixture(t),path=join(f.directory,'host.json');
  writeFileSync(path,JSON.stringify({directory:join(f.directory,'state'),workId:'host',grant:f.options.grant,
    thinking:'none',sources:[],localMain:f.connection.config}));
  const host=await loadMainHost(path,{inspectRenewal:true});
  assert.equal(typeof host.options.localContextCounter.count,'function');
  assert.equal(host.options.localContextCounter.budget.connectionProfile,host.options.connectionProfile);
  assert.equal(f.packets.length,0);
});

test('the old mainToolProtocol key is accepted and ignored: no profile is refused for it',async t=>{
  const f=await fixture(t);await f.open();await f.main.run('legacy','請回答');await f.close();
  for(const overrides of [{mainToolProtocol:'latest'},{mainToolProtocol:'qwen3.8-available-v1'},{mainToolProtocol:'qwen3.8-available-v1',localContextCounter:undefined}]){
    await f.open(overrides);await f.close();
  }
});
