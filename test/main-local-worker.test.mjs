import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {localMainConnection} from '../src/runtime/providers/local-main-connection.ts';
import {digest} from '../src/runtime/main/main-journal.ts';
import {createHash} from 'node:crypto';
const artifactHash=content=>createHash('sha256').update(content,'utf8').digest('hex');

const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const finish=(message='reviewed',evidence=[])=>fauxAssistantMessage(message);
const last=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text);
async function setup(t,responses,{draft='# Candidate\r\nsource value: 42\r\n',hang=false}={}){
  const dir=mkdtempSync(join(tmpdir(),'mira-main-local-'));writeFileSync(join(dir,'source.md'),'WORKER_ONLY_SOURCE_731: value 42\r\n');
  writeFileSync(join(dir,'second.md'),'second dependency');
  const faux=fauxProvider({api:'main-local-test',tokensPerSecond:Infinity});faux.setResponses(responses);
  const models=createModels();models.setProvider(faux.provider);
  const raw=localMainConnection({baseUrl:'http://127.0.0.1:19876/v1',model:'Qwen3.8-27B',contextWindow:8192,maxTokens:512,reasoning:'xhigh',sampling:'qwen3.8-official-v1'});
  const calls=[],counts=[];let auths=0,checks=0;
  const localModels=new Proxy(raw.models,{get(target,key){
    if(key==='completeSimple')return async(model,context,options)=>{
      calls.push({model,context:structuredClone(context),options});
      assert.deepEqual(context,counts.at(-1));
      if(hang)return new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(Error('test abort')),{once:true}));
      return {...fauxAssistantMessage([{type:'thinking',thinking:'local reasoning retained'},{type:'text',text:draft}]),
        provider:'local-openai',model:model.id,responseModel:model.id,usage:{input:30,output:10,cacheRead:2,cacheWrite:0,totalTokens:42,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
    };const value=target[key];return typeof value==='function'?value.bind(target):value;
  }});
  const connection={...raw,models:localModels,authorize:async signal=>{signal?.throwIfAborted();auths++;return {apiKey:'local-no-secret'};},
    localContextCounter:{budget:raw.localContextCounter.budget,count:async context=>{counts.push(structuredClone(context));return 200;}}};
  const options={directory:dir,workId:'work',models,authorize:async()=>({apiKey:'main-test'}),sources:[],isolatedConversationStorage:true,
    grant:{id:'main-test',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:30},
    localWorker:{connection,grant:{id:'local-test',expiresAt:Date.now()+60000,maxCalls:5,maxConcurrent:1,timeoutMs:600000}},approveLocalWorker:()=>true,
    workspace:{root:dir,files:['source.md','second.md','guide.md'],writablePaths:['guide.md'],execution:'trusted-local',
      checks:[{id:'format',description:'required admitted check',executable:process.execPath,args:['--version'],timeoutMs:1000}]},
    checkRunner:async()=>{checks++;return {state:'passed',exitCode:0,stdout:'pass',stderr:'',wallMs:1};}};
  let main=await openMain(options);
  t.after(async()=>{await main.close();rmSync(dir,{recursive:true,force:true});});
  return {dir,options,faux,calls,counts,get checks(){return checks;},get auths(){return auths;},get main(){return main;},
    async reopen(){await main.close();main=await openMain(options);}};
}

test('installed local tools expose resources/results and source-bound full-file writes through the checks, and replay',async t=>{
  let id,sourceHash;const draft='# Candidate\r\nsource value: 42\r\n';
  const f=await setup(t,[call('read_resources',{}),c=>{
    const r=last(c);assert.equal(r.workers.local.model,'Qwen3.8-27B');assert.equal(r.workers.local.reasoning,'xhigh');
    assert.equal(r.workers.local.accountQuota,'not-observed');assert.equal(r.workers.local.maxConcurrent,1);
    assert.ok(r.tools.includes('start_local'));assert.ok(r.tools.includes('collect_local'));assert.ok(!r.tools.includes('start_pi'));
    assert.ok(!JSON.stringify(c).includes('WORKER_ONLY_SOURCE_731'));return call('start_local',{brief:'Return a complete guide only',files:['source.md']});
  },c=>{const r=last(c);id=r.requestId;sourceHash=r.sources[0].hash;assert.match(id,/^local-/);
    assert.ok(!JSON.stringify(c).includes('WORKER_ONLY_SOURCE_731'));return call('collect_local',{requestId:id,waitMs:1000});
  },c=>{assert.equal(last(c).state,'completed');assert.equal(last(c).response,draft);return call('list_worker_results',{});},
  c=>{const r=last(c);assert.equal(r.total,1);assert.equal(r.items[0].route,'local-openai');assert.equal(r.items[0].thinking,'xhigh');
    assert.equal(r.items[0].historical,false);assert.ok(!JSON.stringify(r).includes(draft));return call('read_worker_result',{requestId:id});},
  c=>{const r=last(c);assert.equal(r.text,draft);assert.equal(r.sources[0].hash,sourceHash);assert.equal(r.responseHash,undefined);
    assert.ok(!JSON.stringify(r).includes('local reasoning retained'));assert.equal(f.checks,0);return call('write_files',{files:[{path:'guide.md',content:r.text}]});},
  c=>{assert.deepEqual(last(c).written,['guide.md']);return finish('delivered');}],{draft});
  assert.equal((await f.main.run('one','Make a source-grounded guide')).message,'delivered');
  assert.equal(readFileSync(join(f.dir,'guide.md'),'utf8'),draft);assert.equal(f.checks,1);assert.equal(f.calls.length,1);assert.equal(f.auths,1);
  assert.match(JSON.stringify(f.calls[0].context),/WORKER_ONLY_SOURCE_731/);assert.match(JSON.stringify(f.calls[0].context),/Mira sub policy/);
  assert.equal(f.calls[0].context.tools,undefined);assert.equal(f.calls[0].options.reasoning,'xhigh');assert.equal(f.calls[0].options.maxRetries,0);
  assert.equal(f.main.status().workers[0].state,'completed');
  assert.equal(f.main.usage().groups.find(g=>g.route==='local-openai').model,'Qwen3.8-27B');
  const usage=f.main.usage();await f.reopen();await f.main.run('one','Make a source-grounded guide');
  assert.deepEqual(f.main.usage(),usage);assert.equal(f.calls.length,1);assert.equal(f.checks,1);
});

test('revision recovers local candidate metadata, fences old evidence and and fences old evidence',async t=>{
  let id,receipt;
  const f=await setup(t,[call('start_local',{brief:'Complete candidate',files:['source.md']}),c=>{id=last(c).requestId;return call('collect_local',{requestId:id,waitMs:1000});},()=>finish('saved',[id]),
    call('list_worker_results',{}),c=>{assert.equal(last(c).items[0].historical,true);return call('read_worker_result',{requestId:id});},
    c=>{const r=last(c);receipt=r.receiptId;assert.equal(r.historical,true);assert.equal(r.sources.length,1);return finish('old evidence',[id]);},
    c=>{assert.match(JSON.stringify(c.messages.at(-1)),/worker-not-completed-for-current-work/);return finish('review requires fresh sources',[receipt]);}]);
  await f.main.run('one','save');await f.main.amend();await f.reopen();
  assert.equal((await f.main.run('two','Review the old candidate')).state,'answered');assert.equal(f.calls.length,1);assert.equal(f.checks,0);
});

test('Main stop aborts local send; uncertainty survives reopen and blocks new local work after correction',async t=>{
  const f=await setup(t,[call('start_local',{brief:'candidate'}),fauxAssistantMessage('pause'),
    call('start_local',{brief:'corrected candidate'}),c=>{assert.match(JSON.stringify(c.messages.at(-1)),/needs-reconciliation/);return fauxAssistantMessage('unknown local send');}],{hang:true});
  await f.main.run('one','candidate');assert.equal(f.calls.length,1);await f.main.stop();
  assert.equal(f.main.status().workers[0].state,'unconfirmed');await f.main.amend();await f.reopen();
  assert.equal(f.main.status().workers[0].state,'unconfirmed');assert.equal((await f.main.run('two','correct it')).state,'answered');assert.equal(f.calls.length,1);
});

test('local followups preserve source dependencies across reopen; reattachment supersedes only the latest explicit source',async t=>{
  let parent,followup,latest,firstHash,secondHash;
  const f=await setup(t,[call('start_local',{brief:'full draft',files:['source.md','second.md']}),c=>{parent=last(c).requestId;return call('collect_local',{requestId:parent,waitMs:1000});},
    c=>{firstHash=last(c).sources[0].hash;secondHash=last(c).sources[1].hash;return call('start_local',{brief:'refine without new sources',previousRequestId:parent});},
    c=>{followup=last(c).requestId;assert.deepEqual(last(c).sources,[{path:'source.md',hash:firstHash},{path:'second.md',hash:secondHash}]);return call('collect_local',{requestId:followup,waitMs:1000});},
    c=>{assert.equal(last(c).requestContext.historyMessageCount,2);assert.equal(last(c).requestContext.thinkingMessageCount,1);return finish('followup saved',[followup]);},
    ()=>call('read_worker_result',{requestId:followup}),c=>{
      assert.deepEqual(last(c).sources,[{path:'source.md',hash:firstHash},{path:'second.md',hash:secondHash}]);
      writeFileSync(join(f.dir,'source.md'),'latest source: 99');return call('start_local',{brief:'update using latest source',previousRequestId:followup,files:['source.md']});},
    c=>{latest=last(c).requestId;const s=last(c).sources;assert.equal(s.length,2);assert.equal(s[0].hash,artifactHash('latest source: 99'));assert.equal(s[1].hash,secondHash);
      return call('collect_local',{requestId:latest,waitMs:1000});},
    c=>{assert.equal(last(c).requestContext.historyMessageCount,4);assert.equal(last(c).requestContext.thinkingMessageCount,2);
      return finish('latest reviewed',[latest]);}]);
  await f.main.run('one','Draft and refine');assert.equal(f.calls.length,2);await f.reopen();await f.main.run('one','Draft and refine');assert.equal(f.calls.length,2);
  assert.equal((await f.main.run('two','Review and update')).state,'answered');assert.equal(f.calls.length,3);assert.equal(f.checks,0);
  assert.equal(f.calls[2].context.messages.length,5);assert.equal(f.calls[2].context.messages.filter(m=>m.role==='assistant'&&m.content.some(c=>c.type==='thinking')).length,2);
  assert.match(f.calls[2].context.messages.at(-1).content,/latest source: 99/);
});

test('local source continuation rejects missing or unfinished parent before any successor model dispatch',async t=>{
  let parent;const f=await setup(t,[call('start_local',{brief:'invalid continuation',previousRequestId:'missing'}),
    c=>{assert.match(JSON.stringify(c.messages.at(-1)),/unknown-agy-attempt/);return call('start_local',{brief:'busy parent',files:['source.md']});},
    c=>{parent=last(c).requestId;return call('start_local',{brief:'unsafe followup',previousRequestId:parent});},
    c=>{assert.match(JSON.stringify(c.messages.at(-1)),/invalid-local-source-parent/);return call('cancel_local',{requestId:parent});},
    ()=>fauxAssistantMessage('partial parent unavailable')],{hang:true});
  assert.equal((await f.main.run('one','test parent fences')).state,'answered');assert.equal(f.calls.length,1);assert.equal(f.counts.length,1);
});

test('foreign work cannot seed a local continuation source packet',async t=>{
  let parent;const f=await setup(t,[call('start_local',{brief:'source draft',files:['source.md']}),
    c=>{parent=last(c).requestId;return call('collect_local',{requestId:parent,waitMs:1000});},()=>finish('saved',[parent]),
    ()=>call('start_local',{brief:'foreign continuation',previousRequestId:parent}),
    c=>{assert.match(JSON.stringify(c.messages.at(-1)),/invalid-local-source-parent/);return fauxAssistantMessage('foreign parent denied');}]);
  await f.main.run('one','draft');f.options.workId='foreign';await f.reopen();
  assert.equal((await f.main.run('foreign','continue')).state,'answered');assert.equal(f.calls.length,1);assert.equal(f.counts.length,1);
});
