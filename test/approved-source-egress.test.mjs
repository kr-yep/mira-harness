import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {ApprovedSourceEgress,validateApprovedSourcePolicy} from '../src/runtime/delegation/approved-source-egress.ts';
import {MainJournal} from '../src/runtime/main/main-journal.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {OpenRouterBudget} from '../src/runtime/usage/openrouter-budget.ts';
import {FreeQuota} from '../src/runtime/usage/free-quota.ts';
import {OpenRouterWorker} from '../src/runtime/delegation/openrouter-worker.ts';
import {minimizedWorkerPacket} from '../src/runtime/delegation/worker-egress.ts';
import {openServiceHost} from '../scripts/service.mjs';
import {openMain} from '../src/runtime/main/main.ts';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const requestId=n=>'or-'+n.toString(16).padStart(64,'0');
const modelId='test/model:free';
const route={modelId,upstream:'test',maxOutputTokens:100,maxRequestMicros:0};
const grant=()=>({id:'main-synthetic',provider:'faux',model:'faux-1',maxCalls:35,expiresAt:Date.now()+3600000});
const tool=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const finish=evidence=>fauxAssistantMessage('Reviewed source candidate.');
const result=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content[0].text);
const json=value=>new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}});
const cleanup=root=>{assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-source-egress-'));rmSync(root,{recursive:true,force:true});};
function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'mira-source-egress-')),journal=new MainJournal(join(root,'main.sqlite'),grant()),authority=new WorkAuthority(join(root,'work.sqlite'));authority.create('work');
 const bytes=new Map([['private-name-a',Buffer.from('\uFEFFexport const add = (a,b) => a+b;\r\n// exact second line\r\n')],['private-name-b',Buffer.from('export const sub = (a,b) => a-b;\n')]]);
 const policy={mode:'approved-source-context',blockedTerms:['PrivateOwner'],sources:[...bytes].map(([sourceId,content])=>({sourceId,sha256:hash(content)}))};
 const binding={workId:'work',revision:1};let readable=true;
 const options={policy,journal,binding,project:{id:'project',profileHash:'same'},routes:{chosen:route,other:{...route,modelId:'other/model:free'}},guard:()=>authority.assertCurrent(binding),
  readSource:id=>{if(!readable||!bytes.has(id))throw Error('not-admitted');return {bytes:bytes.get(id)};}};
 const create=()=>new ApprovedSourceEgress(options),egress=create();
 t.after(()=>{journal.close();authority.close();cleanup(root);});
 return {root,journal,authority,bytes,policy,binding,options,egress,create,revoke(){readable=false;},task:{operation:'review-code',language:'zh-TW',sources:policy.sources.map(s=>({...s,startLine:1,endLine:1}))},
  packet:prompt=>({model:modelId,upstream:'test',messages:[{role:'user',content:prompt}]})};
}

test('source packet contains approved exact BOM/CRLF lines and fixed metadata, never caller IDs or paths',t=>{
 const f=fixture(t),task={...f.task,sources:[{...f.task.sources[0],endLine:2}]};const compiled=f.egress.compile(requestId(1),f.binding,'chosen',task);
 const payload=JSON.parse(compiled.prompt);assert.equal(payload.sources[0].text,'\uFEFFexport const add = (a,b) => a+b;\r\n// exact second line\r');
 assert.equal(payload.sources[0].label,'source-1');assert.equal(payload.sources[0].sha256,hash(f.bytes.get('private-name-a')));
 assert.doesNotMatch(compiled.prompt,/private-name|PrivateOwner|sourceId|workId|projectHash/);
 assert.equal(f.egress.approve(f.packet(compiled.prompt),f.binding,requestId(1)),true);
 assert.equal(f.egress.approve({...f.packet(compiled.prompt),upstream:'other'},f.binding,requestId(1)),false);
 assert.equal(f.egress.approve(f.packet(compiled.prompt),{...f.binding,revision:2},requestId(1)),false);
 assert.equal(f.egress.approve(f.packet(compiled.prompt),f.binding,requestId(2)),false);
 assert.equal(f.egress.valid(1),true);
 assert.deepEqual(f.create().receipt(requestId(1)),f.egress.receipt(requestId(1)));
});

test('selectors and routes freeze before a failed source read; same request cannot recompile different text or metadata',t=>{
 const f=fixture(t),original=f.bytes.get('private-name-a');f.bytes.set('private-name-a',Buffer.from('PRIVATE DERIVED WORKSPACE SUMMARY'));
 assert.throws(()=>f.egress.compile(requestId(1),f.binding,'chosen',f.task),/version-changed/);
 f.bytes.set('private-name-a',original);
 assert.throws(()=>f.egress.compile(requestId(1),f.binding,'other',f.task),/main-state-conflict/);
 assert.throws(()=>f.egress.compile(requestId(1),f.binding,'chosen',{...f.task,language:'en'}),/main-state-conflict/);
 const compiled=f.egress.compile(requestId(1),f.binding,'chosen',f.task);
 f.bytes.set('private-name-a',Buffer.from('PRIVATE DERIVED WORKSPACE SUMMARY'));
 assert.equal(f.create().approve(f.packet(compiled.prompt),f.binding,requestId(1)),false);
 assert.equal(f.egress.valid(1),false);
 assert.throws(()=>f.egress.assertResult(requestId(1)),/version-changed/);
});

test('closed task fields, current permission, policy, exact prompt and complete message shape are required',t=>{
 const f=fixture(t),compiled=f.egress.compile(requestId(1),f.binding,'chosen',f.task);
 for(const task of [{...f.task,operation:'email-user'}, {...f.task,language:'PrivateOwner'}, {...f.task,brief:'PrivateOwner'},
  {...f.task,sources:[{...f.task.sources[0],endLine:10000}]}, {...f.task,sources:[{...f.task.sources[0],sourceId:'input-file'}]},
  {...f.task,sources:[{...f.task.sources[0],path:'/private'}]}])assert.throws(()=>f.egress.compile(requestId(2),f.binding,'chosen',task),/approved-source/);
 assert.equal(f.egress.approve(f.packet('PrivateOwner'+compiled.prompt),f.binding,requestId(1)),false);
 assert.equal(f.egress.approve({...f.packet(compiled.prompt),messages:[...f.packet(compiled.prompt).messages,{role:'user',content:'PrivateOwner'}]},f.binding,requestId(1)),false);
 const changed=new ApprovedSourceEgress({...f.options,policy:{...f.policy,blockedTerms:['new-policy']}});
 assert.equal(changed.approve(f.packet(compiled.prompt),f.binding,requestId(1)),false);
 f.revoke();assert.equal(f.egress.approve(f.packet(compiled.prompt),f.binding,requestId(1)),false);
 assert.throws(()=>f.egress.assertResult(requestId(1)),/not-admitted/);
});

test('public classification does not waive secret scanning, invalid UTF-8 or packet bounds',t=>{
 const f=fixture(t),compiled=f.egress.compile(requestId(1),f.binding,'chosen',f.task);
 assert.equal(minimizedWorkerPacket(f.policy,f.packet(compiled.prompt)),true);
 assert.equal(minimizedWorkerPacket(f.policy,f.packet('password=abcdefghijklmnop')),false);
 assert.throws(()=>validateApprovedSourcePolicy({...f.policy,approved:true}),/policy/);
 const invalid=Buffer.from([0xff]),large=Buffer.from('x'.repeat(24000));
 for(const content of [invalid,large]){f.bytes.set('private-name-a',content);const p={...f.policy,sources:[{sourceId:'private-name-a',sha256:hash(content)}]};
  const e=new ApprovedSourceEgress({...f.options,policy:p});assert.throws(()=>e.compile(requestId(2),f.binding,'chosen',{...f.task,sources:[{...p.sources[0],startLine:1,endLine:1}]}));}
});

test('raw-source scanning precedes JSON escaping, including credentials, Windows paths and NUL',t=>{
 const f=fixture(t);let sequence=0;
 for(const text of ['password = "abcdefghijklmnop"','api_key = "abcdefghijklmnop"','C:\\Users\\PrivateOwner\\document.txt','prefix\0suffix']){
  const bytes=Buffer.from(text);f.bytes.set('private-name-a',bytes);const policy={...f.policy,blockedTerms:[],sources:[{sourceId:'private-name-a',sha256:hash(bytes)}]};
  const egress=new ApprovedSourceEgress({...f.options,policy});
  assert.throws(()=>egress.compile(requestId(++sequence),f.binding,'chosen',{...f.task,sources:[{...policy.sources[0],startLine:1,endLine:1}]}),/raw-text-not-admitted/);
 }
});

test('result use and inherited working context retain exact proof dependencies over multiple revisions',t=>{
 const f=fixture(t);f.egress.compile(requestId(1),f.binding,'chosen',f.task);
 const r2=new ApprovedSourceEgress({...f.options,binding:{workId:'work',revision:2},guard:()=>{}});r2.useResult(requestId(1));r2.inherit([1]);
 const r3=new ApprovedSourceEgress({...f.options,binding:{workId:'work',revision:3},guard:()=>{}});r3.inherit([2]);
 assert.equal(r2.valid(2),true);assert.equal(r3.valid(3),true);f.bytes.set('private-name-a',Buffer.from('PrivateOwner-derived replacement'));
 assert.equal(r2.valid(2),false);assert.equal(r3.valid(3),false);assert.throws(()=>r3.useResult(requestId(1)),/version-changed/);
});

test('worker repeats proof approval after allowance; changed source prevents POST and releases only known unsent hold',async t=>{
 const f=fixture(t),compiled=f.egress.compile(requestId(1),f.binding,'chosen',f.task),budget=new OpenRouterBudget(join(f.root,'budget.sqlite')),quota=new FreeQuota(join(f.root,'quota.sqlite'));
 budget.confirmOpening({period:new Date().toISOString().slice(0,7),scope:'account',openingSpentMicros:0,evidence:'synthetic-opening'});
 let posts=0,auth=0,checks=0;const worker=new OpenRouterWorker(join(f.root,'workers.sqlite'),f.authority,{id:'worker',expiresAt:Date.now()+1800000,maxCalls:3,timeoutMs:2000,routes:{chosen:route}},
  {budget,quota,approvePacket:(p,b,id)=>{checks++;return f.egress.approve(p,b,id);},authorize:async()=>{auth++;return {apiKey:'synthetic',creditsOnly:false};},
   observeEndpoint:async()=>({modelId,canonicalId:'test/model',upstream:'test',upstreamName:'Test',contextWindow:4000,maxOutputTokens:100,observedAt:Date.now(),pricing:{prompt:'0',completion:'0'},supportedParameters:['max_tokens']}),
   fetchImpl:async(url)=>{if(url.endsWith('/key')){f.bytes.set('private-name-a',Buffer.from('changed'));return json({data:{limit_remaining:null,free_model_daily_requests:{used:0,limit:1000,remaining:1000}}});}posts++;throw Error('must not POST');}});
 try{const r=await worker.dispatch({id:requestId(1),binding:f.binding,model:'chosen',prompt:compiled.prompt});
  assert.equal(r.state,'not-started');assert.equal(posts,0);assert.equal(auth,1);assert.equal(checks,2);assert.equal(budget.resources().pendingRequests,0);
  assert.equal(worker.resources().counted,1);await assert.rejects(worker.dispatch({id:requestId(1),binding:f.binding,model:'chosen',prompt:compiled.prompt}),/attempt-unconfirmed/);assert.equal(auth,1);
 }finally{await worker.shutdown();quota.close();budget.close();}
});

test('prepared secret text fails before endpoint, credential and monetary reservation',async t=>{
 const f=fixture(t),compiled=f.egress.compile(requestId(1),f.binding,'chosen',f.task),budget=new OpenRouterBudget(join(f.root,'budget.sqlite')),quota=new FreeQuota(join(f.root,'quota.sqlite'));
 let touches=0;const worker=new OpenRouterWorker(join(f.root,'workers.sqlite'),f.authority,{id:'worker',expiresAt:Date.now()+1800000,maxCalls:3,timeoutMs:2000,routes:{chosen:route}},
  {budget,quota,prepare:a=>({prompt:a.prompt+'PrivateOwner',applied:[]}),approvePacket:(p,b,id)=>f.egress.approve(p,b,id),
   authorize:async()=>{touches++;throw Error('must not authorize');},observeEndpoint:async()=>{touches++;throw Error('must not observe');}});
 try{assert.equal((await worker.dispatch({id:requestId(1),binding:f.binding,model:'chosen',prompt:compiled.prompt})).state,'not-started');
  assert.equal(touches,0);assert.equal(budget.resources().pendingRequests,0);
 }finally{await worker.shutdown();quota.close();budget.close();}
});

test('standard private-intake Main delegates multi-source code and document work with no private packet; replay is zero effect',async t=>{
 const root=mkdtempSync(join(tmpdir(),'mira-source-egress-')),models=createModels(),faux=fauxProvider({api:'source-egress-main',tokensPerSecond:Infinity});models.setProvider(faux.provider);
 const publicA=Buffer.from('\uFEFFexport const add = (a,b) => a+b;\r\n'),publicB=Buffer.from('An example public claim and its evidence.\n');
 const a=join(root,'PrivateOwner-a.js'),b=join(root,'PrivateOwner-b.md');writeFileSync(a,publicA);writeFileSync(b,publicB);
 const sourcePolicy={mode:'approved-source-context',blockedTerms:['PrivateOwner'],sources:[{sourceId:'private-name-a',sha256:hash(publicA)},{sourceId:'private-name-b',sha256:hash(publicB)}]};
 let posts=0,workerAuth=0,customPrepare=0;const packets=[];
 const options={directory:join(root,'state'),workId:'work',sources:[{id:'private-name-a',path:a,description:'PrivateOwner label'},{id:'private-name-b',path:b,description:'PrivateOwner label'}],
  grant:grant(),models,authorize:async()=>({apiKey:'synthetic'}),openRouterBudget:{monthlyLimitMicros:50_000_000},
  openRouterWorker:{sourceEgress:sourcePolicy,grant:{id:'or-worker',expiresAt:Date.now()+3600000,maxCalls:6,timeoutMs:2000,routes:{chosen:route}},
   options:{approvePacket:p=>minimizedWorkerPacket(sourcePolicy,p),prepare:()=>{customPrepare++;return {prompt:'PRIVATE LEARN',applied:[]};},
    authorize:async()=>{workerAuth++;return {apiKey:'synthetic',creditsOnly:false};},
    observeEndpoint:async()=>({modelId,canonicalId:'test/model',upstream:'test',upstreamName:'Test',contextWindow:4000,maxOutputTokens:100,observedAt:Date.now(),pricing:{prompt:'0',completion:'0'},supportedParameters:['max_tokens']}),
    fetchImpl:async(url,init)=>{if(url.endsWith('/key'))return json({data:{limit_remaining:null,free_model_daily_requests:{used:0,limit:1000,remaining:1000}}});
     if(url.includes('/generation?'))return json({data:{id:'gen_source_'+posts,is_byok:false,total_cost:0}});
     const body=JSON.parse(init.body);packets.push(body);posts++;assert.doesNotMatch(JSON.stringify(body),/PrivateOwner|PRIVATE ACCEPTED|PRIVATE UNSENT|PRIVATE LEARN|private-name|sourceId|workId/);
     return json({id:'gen_source_'+posts,model:modelId,provider:'Test',usage:{cost:0,is_byok:false,prompt_tokens:10,completion_tokens:20},choices:[{finish_reason:'stop',message:{role:'assistant',content:'Candidate based on selected public sources.'}}]});}}}};
 const host={options,inputFileIntake:{directory:options.directory,policy:{maxBytes:65536,allowedExtensions:['.md']}},projects:[],resolveProject:()=>({...options})};
 let session=await openServiceHost('unused',undefined,{loader:async()=>host});t.after(async()=>{await session.service.close();cleanup(root);});
 const budget=new OpenRouterBudget(join(options.directory,'openrouter-budget.sqlite'));budget.confirmOpening({period:new Date().toISOString().slice(0,7),scope:'account',openingSpentMicros:0,evidence:'synthetic-opening'});budget.close();
 const file=await session.service.uploadFile(session.conversationId,'accepted',{name:'PrivateOwner.md',dataBase64:Buffer.from('PRIVATE ACCEPTED').toString('base64')});
 await session.service.uploadFile(session.conversationId,'draft',{name:'unsent.md',dataBase64:Buffer.from('PRIVATE UNSENT').toString('base64')});
 const selections=sourcePolicy.sources.map(s=>({...s,startLine:1,endLine:1}));let id;
 faux.setResponses([tool('input_read',{datasetId:file.blob.datasetId,sourceId:'file'}),c=>{assert.match(JSON.stringify(c),/PRIVATE ACCEPTED/);return tool('start_openrouter',{route:'chosen',operation:'review-code',language:'zh-TW',sources:selections});},
  c=>{id=result(c).requestId;assert.equal(result(c).sourceEgress.operation,'review-code');return tool('collect_openrouter',{requestId:id,waitMs:1000});},c=>{assert.equal(result(c).state,'completed');return finish([id]);}]);
 const original=await session.service.submit(session.conversationId,'first','work','PrivateOwner: review the approved sources.',1,[{uploadId:file.uploadId,sha256:file.sha256}]);await session.service.waitForIdle();
 assert.equal(session.service.inbox.get(original.id).state,'answered');assert.equal(posts,1);assert.equal(customPrepare,0);
 faux.setResponses([tool('start_openrouter',{route:'chosen',brief:'PRIVATE ACCEPTED'}),c=>{assert.equal(c.messages.findLast(m=>m.role==='toolResult').isError,true);return tool('start_openrouter',{route:'chosen',operation:'translate',language:'en',sources:[selections[1]]});},
  c=>{id=result(c).requestId;return tool('collect_openrouter',{requestId:id,waitMs:1000});},c=>{assert.equal(result(c).state,'completed');
   return tool('checkpoint_work',{note:'EGRESS_DERIVED_NOTE: retain the reviewed source candidate, recheck its sources before later use.',quotes:[{source:'current-request',quote:'Translate the approved document.'}]});},c=>{assert.equal(c.messages.findLast(m=>m.role==='toolResult').isError,false,JSON.stringify(c.messages.findLast(m=>m.role==='toolResult')));return finish([id]);}]);
 const documentMessage='Translate the approved document.\n'+'Reference background. '.repeat(2600);
 const document=await session.service.submit(session.conversationId,'document','work',documentMessage);await session.service.waitForIdle();assert.equal(session.service.inbox.get(document.id).state,'answered');assert.equal(posts,2);
 await session.service.close();session=await openServiceHost('unused',undefined,{loader:async()=>host});
 const replay=await session.service.submit(session.conversationId,'first','work','PrivateOwner: review the approved sources.',1,[{uploadId:file.uploadId,sha256:file.sha256}]);await session.service.waitForIdle();
 assert.equal(replay.id,original.id);assert.equal(posts,2);assert.equal(workerAuth,2);assert.equal(JSON.parse(packets[0].messages[0].content).sources.length,2);
 assert.equal(JSON.parse(packets[1].messages[0].content).operation,'translate');assert.equal(readFileSync(a).equals(publicA),true);
 await session.service.amend('work',1);let r2Receipt,r2Context,r2Tool;
 faux.setResponses([c=>{r2Context=JSON.stringify(c);return tool('read_worker_result',{requestId:id});},c=>{r2Tool=c.messages.findLast(m=>m.role==='toolResult');if(r2Tool.isError)return finish([]);r2Receipt=result(c).receiptId;return finish([r2Receipt]);}]);
 const second=await session.service.submit(session.conversationId,'revision-two','work','Read the old candidate without repeating it.');await session.service.waitForIdle();
 assert.equal(session.service.inbox.get(second.id).state,'answered',JSON.stringify(session.service.inbox.get(second.id).outcome));assert.equal(posts,2);
 assert.equal(r2Tool.isError,false,JSON.stringify(r2Tool));assert.match(r2Context,/EGRESS_DERIVED_NOTE/);
 await session.service.amend('work',2);faux.setResponses([c=>{assert.match(JSON.stringify(c),/EGRESS_DERIVED_NOTE/);return tool('read_worker_result',{requestId:id});},c=>{
   const receipt=result(c).receiptId;writeFileSync(a,'PRIVATE DERIVED WORKSPACE SUMMARY');return finish([receipt]);}]);
 const third=await session.service.submit(session.conversationId,'revision-three','work','Check the candidate again.');await session.service.waitForIdle();
 assert.equal(session.service.inbox.get(third.id).state,'answered');assert.equal(posts,2);assert.equal(workerAuth,2);
 
 
 assert.equal(session.service.inbox.get(original.id).outcome.state,'answered');
});
